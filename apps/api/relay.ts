import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { RequestHandler } from "express";
import { check, env, region, local } from "../../packages/shared/config";
import { admission, state } from "../../packages/database/fence";
import { origins } from "./regional";

// Only the peer's signed IP can override the address supplied by Hosting.
const signature = (ip: string) =>
  createHmac("sha256", env.ORIGIN_HASH!).update(ip).digest("hex");
export function viewer(headers: Headers) {
  const peer = headers.get("x-harbor-viewer");
  if (
    !local &&
    peer &&
    isIP(peer) &&
    headers.get("x-harbor-relay") === signature(peer)
  )
    return peer;
  const client = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return client && isIP(client) ? client : "127.0.0.1";
}

// Only forward to the configured writer. Never follow a redirect or retry a write.
export const routeToWriter: RequestHandler = async (req, res, next) => {
  if (local) return next();
  const current = await state();
  check(!current.frozen, 503, "Regional transition in progress");
  if (current.writer === region)
    return admission.run(current.epoch, () => next());
  check(!req.get("x-harbor-relay"), 503, "Writer changed. Retry shortly.");
  const origin = origins[current.writer as keyof typeof origins];
  check(
    origin && /^https:\/\/main\.[a-z0-9]+\.amplifyapp\.com$/.test(origin),
    503,
  );
  const url = new URL(req.originalUrl, origin);
  check(url.origin === origin && url.pathname.startsWith("/api/"), 400);
  const ip = req.ip || "127.0.0.1";
  const headers = new Headers({
    "x-harbor-relay": signature(ip),
    "x-harbor-viewer": ip,
    "content-type": "application/json",
  });
  if (req.headers.authorization)
    headers.set("authorization", req.headers.authorization);
  if (req.path === "/internal/maintenance" && req.get("x-harbor-tick"))
    headers.set("x-harbor-tick", req.get("x-harbor-tick")!);
  const response = await fetch(url, {
    method: req.method,
    headers,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(26000),
    body: ["GET", "HEAD"].includes(req.method)
      ? undefined
      : JSON.stringify(req.body),
  }).catch(() => null);
  check(response, 503, "Active region unavailable. Retry shortly.");
  res
    .status(response.status)
    .type("application/json")
    .send(Buffer.from(await response.arrayBuffer()));
};
