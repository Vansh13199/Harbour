import runpy
import unittest
from pathlib import Path

migration = runpy.run_path(str(Path(__file__).parents[1] / "scripts/migrate-control.py"))
transform = migration["transform"]
key = ("CONTROL", "STATE")


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.state = {"pk": "CONTROL", "sk": "STATE", "writer": "ap-south-1",
                      "frozen": False, "armedAt": 10, "lastEvent": "F#1"}
        self.rows = {key: self.state, ("HISTORY", "F#1"): {"pk": "HISTORY", "sk": "F#1"}}

    def test_archive_and_history(self):
        result = transform(self.rows)
        self.assertEqual(result["MIGRATION", "LEGACY_STATE"]["snapshot"], self.state)
        self.assertEqual(result["HISTORY", "F#1"], self.rows["HISTORY", "F#1"])
        self.assertEqual(result[key]["epoch"], 1)
        self.assertNotIn("armedAt", result[key])

    def test_unstable_source(self):
        for field, value in [("frozen", True), ("writer", "ap-southeast-1"),
                             ("failedAt", 100), ("drillAt", 123)]:
            with self.assertRaises(RuntimeError):
                transform({**self.rows, key: {**self.state, field: value}})

    def test_unknown_records(self):
        for partition in ["PENDING", "UNKNOWN"]:
            with self.assertRaises(RuntimeError):
                transform({**self.rows, (partition, "key"): {}})


if __name__ == "__main__":
    unittest.main()
