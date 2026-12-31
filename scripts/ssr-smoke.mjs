// Run the Amplify-style Next build against the local database and MinIO.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import "dotenv/config";
import next from "next";
import { readFileSync } from "node:fs";
assert.equal(process.env.MODE, "local");
// Running inside the checkout can hide missing files in the SSR package.
const trace = JSON.parse(
  readFileSync("apps/web/.next/server/app/api/[...path]/route.js.nft.json", "utf8"),
);
for (const name of ["async-function", "async-generator-function", "generator-function"]) {
  for (const file of ["index.mjs", "require.mjs"]) {
    assert.ok(
      trace.files.some((path) => path.replaceAll("\\", "/").endsWith(`/${name}/${file}`)),
      `Missing SSR dependency: ${name}/${file}`,
    );
  }
}
assert.equal(
  JSON.parse(readFileSync("apps/web/.next/routes-manifest.json")).rewrites
    .beforeFiles.length,
  0,
  "Build with MODE=aws first",
);
const app = next({ dir: "apps/web", dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler()).listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const origin = `http://127.0.0.1:${server.address().port}`;
  let token = "";
  async function request(
    path,
    body,
    method = body ? "POST" : "GET",
    status = 200,
  ) {
    const res = await fetch(origin + "/api/" + path, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status, path);
    assert.match(res.headers.get("cache-control"), /no-store/);
    return res.json();
  }
  await request("health");
  token = (
    await request("auth", {
      mode: "register",
      email: crypto.randomUUID() + "@example.test",
      password: "LocalPass123!",
    })
  ).token;
  const id = crypto.randomUUID();
  await request("folders", { parent: "", id, name: "Sample" });
  await request("nodes/" + id, { name: "Changed" }, "PATCH");
  assert.equal((await request("drive")).nodes[0].name, "Changed");
  await request("logout", {});
  await request("drive", undefined, "GET", 401);
  console.log("Next production SSR requests passed");
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await app.close();
}
