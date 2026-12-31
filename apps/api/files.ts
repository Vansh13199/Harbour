import {
  get,
  rows,
  put,
  write,
  del,
  retry,
  Row,
} from "../../packages/database";
import { Entry } from "../../packages/shared";
import { quota, check, region, env, local } from "../../packages/shared/config";
import * as store from "../../packages/storage";
export const tree = async (pk: string) => (await rows(pk, "N#")) as Entry[];
export const account = async (pk: string) =>
  (await get(pk, "ACCOUNT")) || { used: 0, reserved: 0 };
export const node = async (pk: string, id: string) => {
  const n = await get(pk, "N#" + id);
  check(n, 404, "Item missing");
  return n;
};
export async function live(pk: string, id: string) {
  const n = await node(pk, id);
  check(!n.deleted, 404, "Item unavailable");
  let ancestor = n.parent;
  const seen = new Set([id]);
  while (ancestor) {
    check(!seen.has(ancestor), 409, "Invalid hierarchy");
    seen.add(ancestor);
    const folder = await node(pk, ancestor);
    check(folder.folder && !folder.deleted, 404, "Item unavailable");
    ancestor = folder.parent;
  }
  return n;
}
async function parent(pk: string, id: string, exclude?: string) {
  const seen = new Set([exclude]);
  while (id) {
    check(!seen.has(id), 409, "Invalid destination");
    seen.add(id);
    const n = await node(pk, id);
    check(n.folder && !n.deleted, 409, "Folder unavailable");
    id = n.parent;
  }
}
export async function folder(
  pk: string,
  id: string,
  name: string,
  dest: string,
) {
  return retry(async () => {
    const a = await account(pk),
      old = await get(pk, "N#" + id);
    if (old) {
      check(old.folder && old.name === name && old.parent === dest, 409);
      return old;
    }
    await parent(pk, dest);
    const n = {
      id,
      name,
      parent: dest,
      folder: true,
      size: 0,
      modified: Date.now(),
    };
    await write(
      pk,
      "Created folder",
      name,
      put(pk, "ACCOUNT", a, a.rev),
      put(pk, "N#" + id, n),
    );
    return n;
  });
}
export async function change(pk: string, id: string, patch: Row) {
  return retry(async () => {
    const a = await account(pk),
      n = await node(pk, id);
    if (!patch.restore) await live(pk, id);
    if (patch.parent !== undefined) await parent(pk, patch.parent, id);
    if (patch.restore) {
      check(!n.purging, 409);
      await parent(pk, n.parent);
      delete n.deleted;
    } else check(!n.deleted, 409);
    if (patch.trash) n.deleted = Date.now();
    if (patch.version) {
      const v = await get(pk, "V#" + id + "#" + patch.version);
      check(v, 404);
      Object.assign(n, meta(v));
    }
    for (const k of ["name", "parent", "star"]) if (k in patch) n[k] = patch[k];
    n.modified = Date.now();
    await write(
      pk,
      Object.keys(patch).join(", "),
      n.name,
      put(pk, "ACCOUNT", a, a.rev),
      put(pk, n.sk, n, n.rev),
    );
    return n;
  });
}
const meta = (v: Row) => ({
  version: v.version,
  size: v.size,
  sha: v.sha,
  mime: v.mime,
});
export async function reserve(pk: string, b: Row): Promise<Row> {
  const sk = "U#" + b.id,
    existing = await get(pk, sk);
  if (existing) {
    check(
      existing.sha === b.sha &&
        existing.size === b.size &&
        existing.mime === b.mime &&
        existing.name === b.name &&
        existing.parent === b.parent &&
        existing.target === b.target,
      409,
    );
    if (existing.state === "done") return existing;
    check(
      existing.state !== "cancelled" && existing.expires > Date.now(),
      409,
      "Upload expired or cancelled",
    );
    if (existing.region && existing.region !== region) {
      // Multipart IDs never replicate. Retain the one reservation and file ID,
      // but start a fresh object to isolate late PUTs and delayed CRR.
      const key = pk + "/" + crypto.randomUUID();
      const next = {
        ...existing,
        offset: undefined,
        hashState: undefined,
        etag: undefined,
        key,
        region,
        bucket: env.BUCKET,
        upload: await store.start(key),
        state: "open",
      };
      await write(
        pk,
        "Restarted regional upload",
        b.name,
        put(pk, sk, next, existing.rev),
      );
      return next;
    }
    return existing;
  }
  check(b.size <= quota, 413, "Storage quota exceeded");
  const key = pk + "/" + crypto.randomUUID(),
    upload = await store.start(key);
  const u = {
    ...b,
    region,
    bucket: env.BUCKET,
    key,
    upload,
    file: b.target || crypto.randomUUID(),
    expires: Date.now() + 86400000,
    state: "open",
  };
  try {
    return await retry(async () => {
      const a = await account(pk);
      const old = await get(pk, sk);
      if (old) {
        check(old.key === key, 409);
        return old;
      }
      await parent(pk, b.parent);
      if (b.target) check(!(await live(pk, b.target)).folder);
      a.reserved += b.size;
      check(a.used + a.reserved <= quota, 413, "Storage quota exceeded");
      await write(
        pk,
        "Reserved",
        b.name,
        put(pk, "ACCOUNT", a, a.rev),
        put(pk, sk, u),
      );
      return u;
    });
  } catch (e) {
    if (local && (await get(pk, sk))?.key !== key)
      await store.discard(u as any);
    throw e;
  }
}
export async function session(pk: string, id: string) {
  const u = await get(pk, "U#" + id);
  check(u, 404, "Session missing");
  return u;
}
export async function complete(pk: string, id: string) {
  const u = await retry(async () => {
    const u = await session(pk, id);
    check(
      u.state === "done" || !u.region || u.region === region,
      409,
      "Select the same file to restart in the active region",
    );
    if (u.state === "open") {
      u.state = "finishing";
      await write(pk, "Verifying", u.name, put(pk, u.sk, u, u.rev));
    }
    return u;
  });
  if (u.state === "done") return u.file;
  check(u.state === "finishing", 409);
  try {
    const progress = await store.finish(u as any);
    if (progress) {
      const latest = await session(pk, id);
      if (latest.state === "done") return latest.file;
      check(latest.state === "finishing" && latest.key === u.key, 409);
      if ((latest.offset || 0) < progress.offset)
        await write(
          pk,
          "Verified range",
          u.name,
          put(pk, u.sk, { ...latest, ...progress }, latest.rev),
        );
      return null;
    }
  } catch (e: any) {
    if (e.status === 422) {
      if (!local)
        await write(
          "OPS",
          "Integrity mismatch",
          id,
          put("OPS", `INTEGRITY#${Date.now()}#${id}`, {
            region,
            time: Date.now(),
          }),
        );
      await cancel(pk, id, true);
    }
    if (e.status === 409) {
      const latest = await session(pk, id);
      if (latest.state === "finishing")
        await write(
          pk,
          "Awaiting parts",
          latest.name,
          put(pk, latest.sk, { ...latest, state: "open" }, latest.rev),
        );
    }
    throw e;
  }
  return retry(async () => {
    const a = await account(pk),
      s = await session(pk, id);
    if (s.state === "done") return s.file;
    check(s.state === "finishing" && s.key === u.key, 409);
    const old = s.target ? await live(pk, s.target) : undefined;
    if (!old) await parent(pk, s.parent);
    const time = Date.now(),
      v = {
        ...meta(s),
        version: id,
        key: s.key,
        time,
        region: s.region,
        bucket: s.bucket,
      };
    const n = {
      id: s.file,
      name: s.name,
      parent: s.parent,
      folder: false,
      ...old,
      ...meta(v),
      modified: time,
    };
    a.reserved -= s.size;
    a.used += s.size;
    s.state = "done";
    delete s.hashState;
    await write(
      pk,
      "Uploaded",
      n.name,
      put(pk, "ACCOUNT", a, a.rev),
      put(pk, s.sk, s, s.rev),
      put(pk, "N#" + s.file, n, old?.rev),
      put(pk, "V#" + s.file + "#" + id, v),
    );
    return s.file;
  });
}
export async function cancel(pk: string, id: string, force = false) {
  await retry(async () => {
    const a = await account(pk),
      s = await session(pk, id);
    if (s.state === "cancelled") return;
    check(s.state === "open" || (force && s.state === "finishing"), 409);
    a.reserved -= s.size;
    s.state = "cancelled";
    await write(
      pk,
      "Cancelled",
      s.name,
      put(pk, "ACCOUNT", a, a.rev),
      put(pk, s.sk, s, s.rev),
    );
  });
  const s = await session(pk, id);
  if (!s.region || s.region === region) await store.discard(s as any);
  await write(pk, "Cleaned up", s.name, del(s));
}
