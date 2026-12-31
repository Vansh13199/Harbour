import {
  sweep,
  get,
  del,
  put,
  rows,
  retry,
  write,
  Row,
} from "../../packages/database";
import { remove } from "../../packages/storage";
import { cancel, complete, account } from "../api/files";
import { region, local } from "../../packages/shared/config";

async function purge(pk: string, id: string) {
  const n = await retry(async () => {
    const a = await account(pk),
      item = await get(pk, "N#" + id);
    if (!item || item.purging) return item;
    if (!item.deleted || item.deleted > Date.now() - 30 * 86400000) return;
    item.purging = true;
    await write(
      pk,
      "Purging",
      item.name,
      put(pk, "ACCOUNT", a, a.rev),
      put(pk, item.sk, item, item.rev),
    );
    return get(pk, item.sk);
  });
  if (!n) return;
  if (n.folder) {
    for (const child of (await rows(pk, "N#")).filter((c) => c.parent === id)) {
      await retry(async () => {
        const a = await account(pk),
          c = await get(pk, child.sk);
        if (!c || c.parent !== id || c.purging) return;
        await write(
          pk,
          "Expired with parent",
          c.name,
          put(pk, "ACCOUNT", a, a.rev),
          put(pk, c.sk, { ...c, deleted: n.deleted }, c.rev),
        );
      });
      await purge(pk, child.id);
    }
  }
  for (const v of await rows(pk, "V#" + id + "#")) {
    await remove(v.key);
    await retry(async () => {
      const a = await account(pk);
      if (!(await get(pk, v.sk))) return;
      a.used -= v.size;
      await write(
        pk,
        "Released version",
        n.name,
        put(pk, "ACCOUNT", a, a.rev),
        del(v),
      );
    });
  }
  await write(pk, "Purged", n.name, del(n));
}

export async function processRow(r: Row) {
  const { pk, id, sk } = r;
  if (sk.startsWith("N#")) return purge(pk, id);
  const s = await get(pk, sk);
  if (!s) return;
  if (s.state === "done") {
    if (s.expires < Date.now())
      await write(pk, "Session expired", s.name, del(s));
    return;
  }
  if (s.state === "cancelled" || s.expires < Date.now())
    return cancel(pk, id, true);
  if (s.state === "finishing" && (!s.region || s.region === region))
    await complete(pk, id);
}

export async function handler() {
  let processed = 0,
    failed = 0;
  const started = Date.now();
  for await (const r of sweep()) {
    if (
      r.deleted > Date.now() - 30 * 86400000 ||
      (r.state !== "finishing" &&
        r.state !== "cancelled" &&
        r.expires > Date.now())
    )
      continue;
    try {
      await processRow(r);
      processed++;
    } catch (e: any) {
      console.error("Reconciliation", e.name);
      failed++;
    }
    if (!local && Date.now() - started > 3000) break;
  }
  return { processed, failed };
}

if (process.env.MODE === "local" && process.env.NODE_ENV !== "test") {
  const loop = async () => {
    try {
      await handler();
    } catch (e: any) {
      console.error("Reconciliation", e.name);
    }
    setTimeout(loop, 60000);
  };
  void loop();
}
