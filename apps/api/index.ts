import { admin } from "./admin";
import { sharing, publicLinks } from "./share";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { env, local, quota, check, region } from "../../packages/shared/config";
import { admitted } from "../../packages/database/fence";
import { tick, checkpoint } from "./regional";
import { partSize } from "../../packages/shared";
import { get, initDB, rows, write, del } from "../../packages/database";
import * as store from "../../packages/storage";
import * as files from "./files";
import { authenticate, identity, digest } from "./auth";
export const app = express();
app.use(
  (_req, res, next) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    next();
  },
  helmet(),
  cors({ origin: env.ORIGIN }),
  express.json({ limit: "32kb" }),
  // The SSR bridge supplies a completed IncomingMessage with a buffered body.
  // Express's stream parser skips completed messages.
  (req, _res, next) => {
    if (Buffer.isBuffer(req.body) && req.body.length) {
      check(req.is("application/json"), 415, "Expected JSON");
      try {
        req.body = JSON.parse(req.body.toString("utf8"));
      } catch {
        check(false, 400);
      }
    }
    next();
  },
);
app.get("/health", (_req, res) => res.json({ ok: true }));
const api = express.Router();
app.use("/api", api);
api.get("/health", async (req, res) => {
  await Promise.all([
    get("OPS", "HEALTH"),
    store.s3.headBucket({ Bucket: store.Bucket }),
  ]);
  if (!local && req.get("x-harbor-active-region")) await admitted();
  res.json({ ok: true, region, time: Date.now() });
});
api.post("/internal/tick", async (req, res) => {
  check(
    !local && digest(req.get("x-harbor-tick") || "") === env.TICK_HASH,
    403,
  );
  await tick();
  res.json({ ok: true });
});
api.use(async (req, res, next) => {
  if (local) return next();
  if (digest(req.get("x-harbor-origin-token") || "") !== env.ORIGIN_HASH) {
    res.status(403).json({ error: "Use the Harbor CloudFront endpoint" });
    return;
  }
  if (req.get("x-harbor-active-region") !== region) {
    res.status(503).json({ error: "This region is not active" });
    return;
  }
  await admitted();
  next();
});
api.post("/internal/maintenance", async (req, res) => {
  check(
    !local && digest(req.get("x-harbor-tick") || "") === env.TICK_HASH,
    403,
  );
  const { handler } = await import("../worker");
  await checkpoint();
  const result = await handler();
  res.status(result.failed ? 503 : 200).json(result);
});
api.use(rateLimit({ windowMs: 60000, limit: 600 }));
const uuid = z.uuid(),
  parent = z.union([uuid, z.literal("")]),
  name = z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^/\\\x00-\x1f]+$/);
api.post(
  "/auth",
  rateLimit({ windowMs: 60000, limit: 20 }),
  async (req, res) => {
    const b = z
      .object({
        mode: z.enum(["register", "login", "confirm"]),
        email: z.email().toLowerCase(),
        password: z.string().min(8).max(128),
        code: z.string().optional(),
      })
      .parse(req.body);
    res.json(await authenticate(b.mode, b.email, b.password, b.code));
  },
);
api.use(publicLinks);
api.use(async (req, res, next) => {
  try {
    res.locals.user = await identity(
      req.headers.authorization?.replace(/^Bearer /, "") || "",
    );
    next();
  } catch (e: any) {
    if (e.status !== 401) throw e;
    res.status(401).json({ error: "Please sign in again" });
  }
});
api.post("/logout", async (req, res) => {
  const hash = digest(req.headers.authorization!.replace(/^Bearer /, ""));
  const session = await get("SESSION", hash);
  check(session, 401);
  await write(session.owner, "Signed out", "Session", del(session));
  res.json({ ok: true });
});
api.use(admin, sharing);
api.get("/drive", async (_req, res) => {
  const { pk, admin } = res.locals.user;
  const [nodes, a] = await Promise.all([files.tree(pk), files.account(pk)]);
  res.json({ nodes, used: a.used, reserved: a.reserved, quota, admin, local });
});
api.get("/activity", async (_req, res) =>
  res.json((await rows(res.locals.user.pk, "A#")).slice(-100).reverse()),
);
api.post("/folders", async (req, res) => {
  const b = z.object({ id: uuid, name, parent }).parse(req.body);
  res.json(await files.folder(res.locals.user.pk, b.id, b.name, b.parent));
});
api.patch("/nodes/:id", async (req, res) => {
  const patch = z
    .strictObject({
      name,
      parent,
      trash: z.literal(true),
      restore: z.literal(true),
      version: uuid,
      star: z.boolean(),
    })
    .partial()
    .refine((b) => Object.keys(b).length === 1)
    .parse(req.body);
  res.json(
    await files.change(res.locals.user.pk, uuid.parse(req.params.id), patch),
  );
});
api.get("/nodes/:id/versions", async (req, res) => {
  const pk = res.locals.user.pk,
    id = uuid.parse(req.params.id);
  await files.live(pk, id);
  res.json(
    (await rows(pk, "V#" + id + "#"))
      .map(({ time, version, size, sha }) => ({ time, version, size, sha }))
      .sort((a, b) => b.time - a.time),
  );
});
api.get("/nodes/:id/download", async (req, res) => {
  const pk = res.locals.user.pk,
    n = await files.live(pk, uuid.parse(req.params.id));
  check(!n.folder);
  const v = await get(pk, "V#" + n.id + "#" + n.version);
  check(v, 404);
  await write(pk, "Download issued", n.name);
  res.json({
    url: await store.download(v.key),
    sha: v.sha,
    size: v.size,
    name: n.name,
  });
});
api.post("/uploads", async (req, res) => {
  const b = z
    .object({
      id: uuid,
      parent,
      name,
      size: z
        .int()
        .min(0)
        .max(10000 * partSize),
      sha: z.string().regex(/^[a-f0-9]{64}$/),
      mime: z.string().max(150),
      target: uuid.optional(),
    })
    .parse(req.body);
  const u = await files.reserve(res.locals.user.pk, b);
  res.json({
    id: b.id,
    state: u.state,
    parts:
      u.state === "open"
        ? (await store.parts(u as any)).map((p) => p.PartNumber)
        : [],
  });
});
api.post("/uploads/:id/parts", async (req, res) => {
  const s = await files.session(res.locals.user.pk, uuid.parse(req.params.id));
  check(s.state === "open" && s.expires > Date.now(), 409);
  const numbers = z
    .array(
      z
        .int()
        .min(1)
        .max(Math.max(1, Math.ceil(s.size / partSize))),
    )
    .min(1)
    .max(32)
    .parse(req.body);
  res.json(await Promise.all(numbers.map((i) => store.sign(s as any, i))));
});
api.post("/uploads/:id/complete", async (req, res) => {
  const id = await files.complete(
    res.locals.user.pk,
    uuid.parse(req.params.id),
  );
  if (id) res.json({ id });
  else res.status(202).json({ verifying: true });
});
api.delete("/uploads/:id", async (req, res) => {
  await files.cancel(res.locals.user.pk, uuid.parse(req.params.id));
  res.json({ ok: true });
});
const errors: express.ErrorRequestHandler = (e, _req, res, _next) => {
  const code =
    e instanceof z.ZodError
      ? 400
      : [
            "TransactionCanceledException",
            "ConditionalCheckFailedException",
          ].includes(e.name)
        ? 409
        : e.status || 500;
  if (code >= 500) console.error(e.name, e.$metadata?.requestId);
  res.status(code).json({
    error:
      code === 400
        ? "Invalid input"
        : code >= 500 && !e.status
          ? "Service unavailable"
          : e.status
            ? e.message
            : "Concurrent update. Retry.",
  });
};
app.use(errors);
export async function initialize() {
  await initDB();
  await store.initStore();
}
