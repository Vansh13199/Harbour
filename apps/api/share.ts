import { Router } from "express";
import { createConnection } from "node:net";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { local, env, check } from "../../packages/shared/config";
import { get, put, write } from "../../packages/database";
import { Bucket, s3, download } from "../../packages/storage";
import { password, verify, digest } from "./auth";
import { live } from "./files";
async function clean(Key: string, size: number) {
  if (!local) {
    const tags = await s3.getObjectTagging({ Bucket, Key }).catch(() => null);
    check(tags, 503, "File replica or scan status unavailable. Retry later.");
    return tags.TagSet?.some(
      (t) =>
        t.Key === "GuardDutyMalwareScanStatus" &&
        t.Value === "NO_THREATS_FOUND",
    );
  }
  check(env.CLAM_HOST, 503, "Start ClamAV to share");
  check(size <= 25 * 1024 * 1024, 413, "Local scan limit is 25 MiB");
  const socket = createConnection(3310, env.CLAM_HOST);
  socket.setTimeout(60000, () => socket.destroy(Error("Scanner timeout")));
  try {
    await once(socket, "connect");
    let reply = "";
    socket.on("data", (b) => (reply += b.toString()));
    const ended = once(socket, "end");
    ended.catch(() => {});
    socket.write("zINSTREAM\0");
    const obj = await s3.getObject({ Bucket, Key });
    for await (const chunk of obj.Body as any) {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(chunk.length);
      socket.write(length);
      if (!socket.write(chunk)) await once(socket, "drain");
    }
    socket.write(Buffer.alloc(4));
    await ended;
    return reply === "stream: OK\0";
  } finally {
    socket.destroy();
  }
}
export const sharing = Router(),
  publicLinks = Router();
sharing.post("/nodes/:id/share", async (req, res) => {
  const pk = res.locals.user.pk,
    id = z.uuid().parse(req.params.id);
  const b = z
    .object({
      password: z.string().min(8).max(128),
      hours: z.int().min(1).max(720),
    })
    .parse(req.body);
  const n = await live(pk, id),
    v = await get(pk, "V#" + id + "#" + n.version);
  check(v, 404);
  check(
    await clean(v.key, v.size),
    409,
    "Clean scan required. Scan pending or file blocked.",
  );
  const token = randomBytes(32).toString("hex");
  await write(
    pk,
    "Shared",
    n.name,
    put("LINK#" + digest(token), "ACCESS", {
      owner: pk,
      id,
      version: n.version,
      hash: await password(b.password),
      expires: Date.now() + b.hours * 3600000,
    }),
  );
  res.json({ token });
});
publicLinks.post(
  "/public",
  rateLimit({ windowMs: 60000, limit: 10 }),
  async (req, res) => {
    const b = z
      .object({ token: z.string().length(64), password: z.string().max(128) })
      .parse(req.body);
    const item = await get("LINK#" + digest(b.token), "ACCESS");
    check(
      item &&
        item.expires > Date.now() &&
        (await verify(b.password, item.hash)),
      403,
      "Link or password invalid",
    );
    const n = await live(item.owner, item.id);
    const v = await get(item.owner, "V#" + item.id + "#" + item.version);
    check(v, 404);
    if (!local)
      check(await clean(v.key, v.size), 409, "Clean replica scan required");
    await write(item.owner, "Shared download issued", n.name);
    res.json({
      name: n.name,
      size: v.size,
      sha: v.sha,
      url: await download(
        v.key,
        Math.min(
          300,
          Math.max(1, Math.floor((item.expires - Date.now()) / 1000)),
        ),
      ),
    });
  },
);
