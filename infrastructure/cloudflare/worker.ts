const host = "harbour.dev-vansh.in";
const regions = [
  { name: "ap-south-1", origin: "https://main.d1kbddie8mrjif.amplifyapp.com" },
  {
    name: "ap-southeast-1",
    origin: "https://main.d1k8mlbz6gs5pm.amplifyapp.com",
  },
];

function unavailable() {
  return Response.json(
    { error: "Regional service unavailable. Retry shortly." },
    {
      status: 503,
      headers: { "retry-after": "5", "cache-control": "no-store" },
    },
  );
}

export function createRouter(send: typeof fetch, now = Date.now) {
  // This hint only decides where to send a request. The API still fences writes.
  let hint = 0;
  let until = 0;
  let pending: Promise<number> | undefined;

  async function choose() {
    for (const index of [hint, 1 - hint]) {
      const { name, origin } = regions[index];
      try {
        const res = await send(origin + "/api/health?active=1", {
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(3500),
        });
        if (res.status !== 200) continue;
        const data = (await res.json()) as {
          ok: boolean;
          region: string;
          time: number;
          mode: string;
          epoch: number;
        };
        if (
          data.ok === true &&
          data.region === name &&
          data.mode === "manual" &&
          Number.isSafeInteger(data.epoch) &&
          data.epoch > 0 &&
          Math.abs(now() - data.time) < 15000
        ) {
          hint = index;
          until = now() + 5000;
          return index;
        }
      } catch {
        /* try the other health endpoint */
      }
    }
    return -1;
  }

  return async (request: Request) => {
    const url = new URL(request.url);
    if (url.hostname !== host) return new Response(null, { status: 404 });
    if (url.protocol !== "https:") {
      url.protocol = "https:";
      return Response.redirect(url.href, 308);
    }
    if (/^\/api\/internal(?:\/|$)/i.test(url.pathname))
      return new Response(null, { status: 403 });
    const api = /^\/api(?:\/|$)/i.test(url.pathname);
    const safe = request.method === "GET" || request.method === "HEAD";
    if (!safe && !api) return new Response(null, { status: 405 });
    if (
      api &&
      !safe &&
      request.headers.has("origin") &&
      request.headers.get("origin") !== url.origin
    )
      return new Response(null, { status: 403 });

    let index = hint;
    if (api && now() >= until) {
      pending ??= choose().finally(() => {
        pending = undefined;
      });
      index = await pending;
      if (index < 0) return unavailable();
    }
    // Only static reads may be retried. Never resend a request to an API.
    const headers = new Headers(request.headers);
    for (const key of [
      "host",
      "cookie",
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-harbor-viewer",
      "x-harbor-relay",
      "x-harbor-tick",
    ])
      headers.delete(key);
    if (!api) headers.delete("authorization");
    for (const i of api ? [index] : [index, 1 - index]) {
      try {
        const dest = new URL(regions[i].origin);
        dest.pathname = url.pathname;
        dest.search = url.search;
        const res = await send(dest.href, {
          method: request.method,
          headers,
          redirect: "manual",
          ...(api ? { cache: "no-store" as const } : {}),
          ...(!safe ? { body: request.body, duplex: "half" } : {}),
          signal: AbortSignal.timeout(30000),
        });
        if (res.status >= 500) {
          until = 0;
          if (!api && i === index) continue;
        }
        if (res.status >= 300 && res.status < 400 && res.status !== 304) {
          if (!api && i === index) continue;
          return unavailable();
        }
        const out = new Response(res.body, res);
        out.headers.delete("set-cookie");
        out.headers.set("x-harbour-region", regions[i].name);
        if (api) out.headers.set("cache-control", "private, no-store");
        return out;
      } catch {
        until = 0;
      }
    }
    return unavailable();
  };
}
export default { fetch: createRouter((url, init) => fetch(url, init)) };
