import { get, put, write } from "../../packages/database";
import { s3, Bucket } from "../../packages/storage";
import { createHash } from "node:crypto";
import { state } from "../../packages/database/fence";
import {
  check,
  env,
  primary,
  recovery,
  region,
  local,
} from "../../packages/shared/config";

export const origins = {
  [primary]: env.MUMBAI_URL,
  [recovery]: env.SINGAPORE_URL,
};
export async function probe(
  url: string | undefined,
  expected: string,
  active = false,
) {
  const start = Date.now();
  try {
    const res = await fetch(
      new URL(active ? "/api/health?active=1" : "/api/health", url),
      {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(2300),
      },
    );
    const health = res.ok && (await res.json());
    if (
      health?.ok &&
      health.region === expected &&
      Math.abs(Date.now() - health.time) < 10000
    )
      return {
        region: expected,
        healthy: true,
        ms: Date.now() - start,
        at: start,
      };
  } catch {
    /* fail closed */
  }
  return {
    region: expected,
    healthy: false,
    ms: Date.now() - start,
    at: start,
  };
}
export const probes = () =>
  Promise.all(Object.entries(origins).map(([r, url]) => probe(url, r)));
const hash = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export async function checkpoint() {
  const time = Date.now(),
    Key = `_probe/${region}/${time}`,
    Body = Buffer.from(crypto.randomUUID());
  await s3.putObject({ Bucket, Key, Body });
  const sk = "CHECK#" + region;
  const prev = await get("OPS", sk);
  await write(
    "OPS",
    "Recovery checkpoint",
    region,
    put("OPS", sk, { time, key: Key, sha: hash(Body) }, prev?.rev),
  );
}
// Health sampling is read-only. Only the operator tool can change the writer.
export async function tick() {
  check(!local && region === recovery, 403);
  const current = await state();
  check(!current.frozen, 503, "Writer frozen");
  const health = await probe(
    origins[current.writer as keyof typeof origins],
    current.writer,
    true,
  );
  check(health.healthy, 503, "Writer unreachable");
}
