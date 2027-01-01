"""One-time, non-destructive migration. Use the operator runbook, never application credentials."""
import argparse
import json
import time
from pathlib import Path

import boto3

PRIMARY = "ap-south-1"
SECONDARY = "ap-southeast-1"
KEY = {"pk": "CONTROL", "sk": "STATE"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def scan(table):
    args = {"ConsistentRead": True}
    result = {}
    while True:
        page = table.scan(**args)
        for item in page["Items"]:
            result[item["pk"], item["sk"]] = item
        if not page.get("LastEvaluatedKey"):
            return result
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def transform(rows):
    old = rows["CONTROL", "STATE"]
    require(old["writer"] == PRIMARY and old["frozen"] is False
            and not old.get("failedAt") and not old.get("drillAt"), "Unstable source writer")
    require(all(k == ("CONTROL", "STATE") or k[0] == "HISTORY" for k in rows),
            "Drain pending operations and review any unknown records first")
    expected = {k: row for k, row in rows.items() if k[0] == "HISTORY"}
    expected["MIGRATION", "LEGACY_STATE"] = {
        "pk": "MIGRATION", "sk": "LEGACY_STATE", "snapshot": old}
    expected["CONTROL", "STATE"] = {
        **KEY, "epoch": 1, "writer": PRIMARY, "frozen": False,
        **({"lastEvent": old["lastEvent"]} if "lastEvent" in old else {})}
    return expected


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--table", required=True, choices=["harbor-production", "harbor-staging"])
    parser.add_argument("--account", required=True)
    parser.add_argument("--backups", type=Path, required=True)
    parser.add_argument("--commit", action="store_true")
    args = parser.parse_args()
    name = args.table
    legacy = name + "-control"
    require(boto3.client("sts", region_name=PRIMARY).get_caller_identity()["Account"] == args.account,
            "Wrong AWS account")
    needed = {(PRIMARY, name), (SECONDARY, name), (SECONDARY, legacy)}
    for region, arn in json.loads(args.backups.read_text()):
        backup = boto3.client("dynamodb", region_name=region).describe_backup(
            BackupArn=arn)["BackupDescription"]
        table = backup["SourceTableDetails"]["TableName"]
        require(backup["BackupDetails"]["BackupStatus"] == "AVAILABLE"
                and backup["SourceTableDetails"]["TableArn"] ==
                f"arn:aws:dynamodb:{region}:{args.account}:table/{table}", "Invalid backup")
        needed.discard((region, table))
    require(not needed, "Missing backups")
    clients = [boto3.resource("dynamodb", region_name=r) for r in (PRIMARY, SECONDARY)]
    source = clients[1].Table(legacy)
    a, b = [client.Table(name) for client in clients]
    before = scan(source)
    expected = transform(before)
    original = scan(a)
    require(original == scan(b), "Metadata copies differ")
    for k, row in expected.items():
        require(k not in original or original[k] == row, "Destination conflict")
    print("Verified backups and source records", len(before), "target records", len(expected))
    if not args.commit:
        return
    scheduler = boto3.client("scheduler", region_name=SECONDARY)
    for task in ["tick", "maintenance"]:
        require(scheduler.get_schedule(Name=name + "-" + task)["State"] == "DISABLED",
                "Pause legacy schedules before migration")
    # Write history and the archive first. The fence is always the final item.
    for k, row in expected.items():
        if k not in original:
            if k == ("CONTROL", "STATE"):
                require(scan(source) == before, "Source changed")
            a.put_item(Item=row, ConditionExpression="attribute_not_exists(pk)")
    for _ in range(60):
        if scan(a) == scan(b) == {**original, **expected}:
            require(scan(source) == before, "Legacy records changed")
            print("Verified both replicas and all original data. Legacy table retained.")
            return
        time.sleep(2)
    raise RuntimeError("Replication did not converge. Do not cut over.")


if __name__ == "__main__":
    run()
