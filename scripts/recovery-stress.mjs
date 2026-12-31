// Exercise two independent API processes against the running local services.
// Only the test processes use the fault relay. Leave the user's drive online.
import "dotenv/config";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

const host = "127.0.0.1";
const { env } = process;
assert.equal(env.MODE, "local");
for (const key of ["DYNAMO_ENDPOINT", "S3_ENDPOINT", "PUBLIC_S3"])
  assert.equal(new URL(env[key]).hostname, host);
if (process.argv.includes("--replica")) {
  const { app } = await import("../dist/api.mjs");
  const server = app.listen(0, host, () => process.send(server.address().port));
  process.on("disconnect", () => process.exit());
} else await run();

async function run() {
  const replicas = new Set(),
    sockets = new Set();
  let offline = false;
  const relay = createServer((client) => {
    if (offline) return client.destroy();
    const upstream = connect(+new URL(env.S3_ENDPOINT).port, host);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  relay.listen(0, host);
  await once(relay, "listening");
  const endpoint = "http://" + host + ":" + relay.address().port;
  async function replica() {
    const child = fork(new URL(import.meta.url), ["--replica"], {
      env: {
        ...env,
        NODE_ENV: "test",
        S3_ENDPOINT: endpoint,
        PUBLIC_S3: endpoint,
      },
    });
    replicas.add(child);
    const [port] = await once(child, "message", {
      signal: AbortSignal.timeout(15000),
    });
    return { child, url: "http://" + host + ":" + port + "/api/" };
  }
  async function call(server, path, token = "", body) {
    return fetch(server.url + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  }
  async function api(...args) {
    const r = await call(...args);
    if (!r.ok) throw Error(args[1] + " " + r.status);
    return r.json();
  }
  const chunk = Buffer.alloc(8388608, 42);
  const sha = createHash("sha256")
    .update(chunk)
    .update(chunk)
    .update(chunk)
    .update(chunk)
    .digest("hex");
  async function send(url) {
    assert.equal(new URL(url).origin, endpoint);
    return fetch(url, {
      method: "PUT",
      body: chunk,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  }
  const start = Date.now();
  try {
    const [a, b] = await Promise.all([replica(), replica()]);
    const users = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const { token } = await api(a, "auth", "", {
          mode: "register",
          email: randomUUID() + "@example.test",
          password: randomUUID(),
        });
        const descriptor = {
          id: randomUUID(),
          name: "tenant-" + i + ".bin",
          size: chunk.length * 4,
          sha,
          mime: "application/octet-stream",
          parent: "",
        };
        await api(a, "uploads", token, descriptor);
        const path = "uploads/" + descriptor.id;
        const urls = await api(a, path + "/parts", token, [1, 2]);
        assert.ok((await send(urls[0])).ok);
        return { token, descriptor, path, pending: urls[1] };
      }),
    );
    console.log("8 tenants, 8 reservations and 8 durable first parts");
    offline = true;
    for (const s of sockets) s.destroy();
    const stopped = once(a.child, "exit");
    a.child.kill();
    await stopped;
    const outage = Date.now();
    let probes = 0;
    while (Date.now() - outage < 120000) {
      const user = users[probes % users.length];
      const drive = await api(b, "drive", user.token);
      assert.equal(drive.used, 0);
      assert.equal(drive.reserved, user.descriptor.size);
      assert.equal(drive.nodes.length, 0);
      await assert.rejects(
        () => send(user.pending),
        (e) => e.name === "TypeError" && !!e.cause,
      );
      probes++;
      if (probes % 6 === 0) console.log("Outage probes passed", probes);
      await wait(Math.max(1, Math.min(5000, 120000 - (Date.now() - outage))));
    }
    offline = false;
    console.log(
      "MinIO network interruption ms",
      Date.now() - outage,
      "failed PUT probes",
      probes,
    );
    const c = await replica();
    await Promise.all(
      users.map(async ({ token, path, descriptor }) => {
        const resumed = await api(b, "uploads", token, descriptor);
        assert.deepEqual(resumed.parts, [1]);
        const urls = await api(c, path + "/parts", token, [2, 3, 4]);
        for (const url of urls) assert.ok((await send(url)).ok);
        const first = await api(b, path + "/complete", token, {});
        assert.deepEqual(await api(c, path + "/complete", token, {}), first);
        const drive = await api(c, "drive", token);
        assert.equal(drive.used, descriptor.size);
        assert.equal(drive.reserved, 0);
        assert.equal(drive.nodes.length, 1);
        const data = await api(c, "nodes/" + first.id + "/download", token);
        assert.equal(new URL(data.url).origin, endpoint);
        const r = await fetch(data.url, { redirect: "error" });
        assert.ok(r.ok);
        const digest = createHash("sha256");
        for await (const bytes of r.body) digest.update(bytes);
        assert.equal(digest.digest("hex"), sha);
      }),
    );
    console.log(
      "8/8 verified, idempotent and quota-correct",
      Date.now() - start,
      "ms",
    );
    const timings = [];
    const responses = new Map();
    const t = Date.now();
    // Push each independent limiter past its 600 requests per minute.
    await Promise.all(
      [b, c].map(async (server) => {
        let cursor = 0;
        await Promise.all(
          Array.from({ length: 10 }, async () => {
            while (cursor < 650) {
              const user = users[cursor++ % users.length];
              const begin = Date.now();
              const r = await call(server, "drive", user.token);
              const data = await r.text();
              if (r.ok) {
                assert.equal(
                  JSON.parse(data).nodes[0].name,
                  user.descriptor.name,
                );
                timings.push(Date.now() - begin);
              }
              responses.set(r.status, (responses.get(r.status) || 0) + 1);
            }
          }),
        );
      }),
    );
    timings.sort((a, b) => a - b);
    console.log({
      requests: 1300,
      concurrency: 20,
      status: Object.fromEntries(responses),
      elapsedMs: Date.now() - t,
      p50: timings[Math.floor(timings.length * 0.5)],
      p95: timings[Math.floor(timings.length * 0.95)],
      p99: timings[Math.floor(timings.length * 0.99)],
    });
    assert.equal(responses.size, 2);
    assert(responses.get(429) > 0 && responses.get(200) > 600);
    await wait(61000);
    for (const server of [b, c])
      assert.equal((await call(server, "drive", users[0].token)).status, 200);
    console.log("Both API rate limit windows recovered");
  } finally {
    for (const child of replicas)
      if (child.exitCode === null && !child.killed) child.kill();
    for (const s of sockets) s.destroy();
    relay.close();
  }
}
