import serverless from "serverless-http";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
let handler: ReturnType<typeof serverless> | undefined;

async function dispatch(request: Request) {
  if (!handler) {
    const { app, initialize } = await import("../../../../api/index");
    await initialize();
    handler = serverless(app);
  }
  const url = new URL(request.url);
  const { viewer } = await import("../../../../api/relay");
  const incoming = new Headers(request.headers);
  incoming.delete("x-forwarded-for");
  incoming.delete("forwarded");
  const body = request.body ? await request.arrayBuffer() : undefined;
  if (body && body.byteLength > 32768)
    return Response.json(
      { error: "Request too large" },
      { status: 413, headers: { "cache-control": "private, no-store" } },
    );
  const result = (await handler(
    {
      version: "2.0",
      rawPath: url.pathname,
      rawQueryString: url.search.slice(1),
      headers: Object.fromEntries(incoming.entries()),
      body: body ? Buffer.from(body).toString("base64") : undefined,
      isBase64Encoded: Boolean(body),
      requestContext: {
        http: {
          method: request.method,
          path: url.pathname,
          protocol: "HTTP/1.1",
          sourceIp: viewer(request.headers),
        },
      },
    } as any,
    {},
  )) as {
    headers: HeadersInit;
    body: string;
    statusCode: number;
    isBase64Encoded: boolean;
  };
  const headers = new Headers(result.headers);
  headers.set("Cache-Control", "private, no-store, max-age=0");
  for (const key of ["connection", "transfer-encoding", "content-length"])
    headers.delete(key);
  return new Response(
    result.body && request.method !== "HEAD" && result.statusCode !== 204
      ? result.isBase64Encoded
        ? Buffer.from(result.body, "base64")
        : result.body
      : null,
    { status: result.statusCode || 200, headers },
  );
}

export const GET = dispatch;
export const HEAD = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const PATCH = dispatch;
export const DELETE = dispatch;
export const OPTIONS = dispatch;
