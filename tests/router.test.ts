import test from "node:test";
import assert from "node:assert/strict";
import { createRouter } from "../infrastructure/cloudflare/worker";

const base = "https://harbour.dev-vansh.in";
const sg = "https://main.d1k8mlbz6gs5pm.amplifyapp.com";
const now = () => 100000;

test("writer routing preserves a POST and never replays it after failure", async () => {
  const calls: Request[] = [];
  const handle = createRouter(async (input, init) => {
    const req = new Request(input, init);
    calls.push(req);
    if (req.method === "POST") throw new Error("interrupted");
    if (!req.url.startsWith(sg)) return new Response(null, { status: 503 });
    return Response.json({
      ok: true,
      mode: "manual",
      epoch: 2,
      time: now(),
      region: "ap-southeast-1",
    });
  }, now);
  const response = await handle(
    new Request(base + "/api/folders?q=1", {
      method: "POST",
      body: "{}",
      headers: {
        authorization: "Bearer test",
        "x-harbor-tick": "spoof",
        cookie: "private",
      },
    }),
  );
  assert.equal(response.status, 503);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "GET", "POST"],
  );
  assert.equal(calls[2].url, sg + "/api/folders?q=1");
  assert.equal(await calls[2].text(), "{}");
  assert.equal(calls[2].headers.get("authorization"), "Bearer test");
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.equal(calls[2].headers.get("cookie"), null);
  assert.equal(calls[2].headers.get("x-harbor-tick"), null);
});

test("stale or mismatched health blocks API admission", async () => {
  let probes = 0;
  const handle = createRouter(async () => {
    probes++;
    return Response.json({
      ok: true,
      mode: "manual",
      epoch: 2,
      time: 1,
      region: "ap-south-1",
    });
  }, now);
  assert.equal((await handle(new Request(base + "/api/drive"))).status, 503);
  assert.equal(
    (await handle(new Request(base + "/api/internal/tick"))).status,
    403,
  );
  assert.equal(probes, 2);
});

test("static fallback keeps the upstream fixed and strips credentials", async () => {
  const calls: Request[] = [];
  const handle = createRouter(async (input, init) => {
    calls.push(new Request(input, init));
    return calls.length === 1
      ? Response.redirect("https://example.org")
      : new Response("ok");
  });
  const res = await handle(
    new Request(base + "//example.org/a", {
      headers: { authorization: "Bearer test" },
    }),
  );
  assert.equal(await res.text(), "ok");
  assert.equal(calls[1].url, sg + "//example.org/a");
  assert.equal(calls[1].headers.has("authorization"), false);
});

test("Mumbai serves normal requests without probing an unavailable Singapore", async () => {
  const paths: string[] = [];
  const handle = createRouter(async (input) => {
    const url = new URL(String(input));
    paths.push(url.host);
    if (url.origin === sg) throw new Error("Singapore unavailable");
    return Response.json({
      ok: true,
      mode: "manual",
      epoch: 1,
      region: "ap-south-1",
      time: now(),
    });
  }, now);
  const res = await handle(new Request(base + "/api/drive"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-harbour-region"), "ap-south-1");
  assert.equal(paths.length, 2);
  assert.equal(new Set(paths).size, 1);
});
