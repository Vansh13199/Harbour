import { createSHA256 } from "hash-wasm";
import { partSize } from "../../../packages/shared";
export async function api(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  const r = await fetch("/api/" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + sessionStorage.token,
    },
    body: JSON.stringify(body),
  });
  if (r.status === 401 && sessionStorage.token) {
    sessionStorage.clear();
    location.reload();
  }
  const data = await r.json().catch(() => {
    throw Object.assign(Error("Service unavailable. Retry shortly."), {
      status: r.status,
    });
  });
  if (!r.ok)
    throw Object.assign(Error(data.error || "Request failed"), {
      status: r.status,
    });
  return data;
}
type Progress = (s: string, n: number) => void;
async function retry<T>(fn: () => Promise<T>) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (
        i >= 3 ||
        (status && status < 500 && status !== 429 && status !== 409)
      )
        throw e;
      await new Promise((r) => setTimeout(r, Math.random() * 600 * 2 ** i));
    }
  }
}
export async function upload(
  file: File,
  parent: string,
  progress: Progress,
  target?: string,
) {
  const h = await createSHA256();
  h.init();
  const count = Math.max(1, Math.ceil(file.size / partSize));
  const slice = (i: number) => file.slice(i * partSize, (i + 1) * partSize);
  for (let i = 0; i < count; i++) {
    progress("Hashing " + file.name, (100 * i) / count);
    h.update(new Uint8Array(await slice(i).arrayBuffer()));
  }
  const sha = h.digest("hex");
  const key = JSON.stringify([
    sessionStorage.email,
    parent,
    file.name,
    sha,
    target,
  ]);
  const id = localStorage[key] || crypto.randomUUID();
  localStorage[key] = id;
  const state = await retry(() =>
    api("uploads", {
      id,
      name: file.name,
      size: file.size,
      mime: file.type,
      parent,
      target,
      sha,
    }),
  );
  const sent = Array.from({ length: count }, (_, i) =>
    state.parts.includes(i + 1) ? slice(i).size : 0,
  );
  if (state.state === "open") {
    let cursor = 0;
    async function run() {
      while (cursor < count) {
        const i = cursor++;
        if (sent[i]) continue;
        await retry(async () => {
          const [url] = await api("uploads/" + id + "/parts", [i + 1]);
          await new Promise<void>((resolve, reject) => {
            const req = new XMLHttpRequest();
            req.open("PUT", url);
            req.timeout = 300000;
            req.upload.onprogress = (e) => {
              sent[i] = e.loaded;
              progress(
                "Uploading " + file.name,
                (100 * sent.reduce((a, b) => a + b, 0)) / (file.size || 1),
              );
            };
            req.onload = () =>
              req.status < 300
                ? resolve()
                : reject(Error("Storage rejected part"));
            req.onerror = req.ontimeout = () =>
              reject(
                Error(
                  "Connection interrupted. Select the same file to resume.",
                ),
              );
            req.send(slice(i));
          });
        });
      }
    }
    await Promise.all([run(), run(), run(), run()]);
  }
  progress("Verifying " + file.name, 100);
  for (;;) {
    const result = await retry(() => api("uploads/" + id + "/complete", {}));
    if (!result.verifying) break;
  }
  localStorage.removeItem(key);
}
export async function receive(
  info: any,
  progress: Progress,
  sink?: FileSystemWritableFileStream,
) {
  const response = await fetch(info.url);
  if (!response.ok || !response.body) throw Error("Download unavailable");
  const reader = response.body.getReader(),
    h = await createSHA256(),
    chunks: BlobPart[] = [];
  h.init();
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    h.update(value);
    if (sink) await sink.write(value.slice());
    else chunks.push(value.slice());
    n += value.length;
    progress("Downloading " + info.name, (100 * n) / info.size);
  }
  if (h.digest("hex") !== info.sha)
    throw Error("Download failed integrity check");
  if (sink) await sink.close();
  return new Blob(chunks);
}
export function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export async function dropped(items: DataTransferItemList) {
  const result: { file?: File; path: string }[] = [];
  async function walk(e: any, path: string): Promise<void> {
    if (e.isFile) {
      result.push({
        file: await new Promise((resolve, reject) => e.file(resolve, reject)),
        path,
      });
      return;
    }
    const reader = e.createReader();
    path += e.name + "/";
    result.push({ path });
    while (true) {
      const batch: any[] = await new Promise((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) break;
      for (const child of batch) await walk(child, path);
    }
  }
  const entries = Array.from(items, (i) => i.webkitGetAsEntry());
  for (const e of entries) if (e) await walk(e, "");
  return result;
}
