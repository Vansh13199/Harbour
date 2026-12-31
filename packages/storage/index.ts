import {
  S3,
  UploadPartCommand,
  GetObjectCommand,
  Part,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash } from "node:crypto";
import { createSHA256 } from "hash-wasm";
import { env, local, config, check, region } from "../shared/config";
import { partSize } from "../shared";
const options = {
  ...config,
  forcePathStyle: local,
  requestChecksumCalculation: "WHEN_REQUIRED" as const,
};
export const Bucket = env.BUCKET!,
  s3 = new S3({ ...options, endpoint: local ? env.S3_ENDPOINT : undefined });
const signer = local ? new S3({ ...options, endpoint: env.PUBLIC_S3 }) : s3;
export async function initStore() {
  if (!local) return;
  try {
    await s3.headBucket({ Bucket });
  } catch {
    await s3.createBucket({ Bucket });
  }
  await s3
    .putBucketCors({
      Bucket,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: [env.ORIGIN!],
            AllowedMethods: ["GET", "PUT", "HEAD"],
            AllowedHeaders: ["*"],
            ExposeHeaders: ["ETag", "Content-Length"],
          },
        ],
      },
    })
    .catch((e) => {
      if (e.$metadata?.httpStatusCode !== 501) throw e;
    });
}
type Session = {
  key: string;
  upload: string;
  size: number;
  sha: string;
  bucket?: string;
  region?: string;
};
const location = (u: Session) => {
  check(
    !u.region || u.region === region,
    409,
    "Resume this multipart upload in its original region",
  );
  check(
    !u.bucket || u.bucket === Bucket,
    409,
    "Upload belongs to a different regional bucket",
  );
  return { Bucket, Key: u.key };
};
const params = (u: Session) => ({ ...location(u), UploadId: u.upload });
export async function start(Key: string) {
  return (
    await s3.createMultipartUpload({
      Bucket,
      Key,
      ContentType: "application/octet-stream",
      ContentDisposition: "attachment",
      StorageClass: "STANDARD",
    })
  ).UploadId!;
}
export const sign = (u: Session, PartNumber: number) =>
  getSignedUrl(
    signer,
    new UploadPartCommand({
      ...params(u),
      PartNumber,
      ContentLength: Math.min(partSize, u.size - (PartNumber - 1) * partSize),
    }),
    { expiresIn: 900 },
  );
export async function download(Key: string, expiresIn = 300) {
  if (!local)
    await s3
      .headObject({ Bucket, Key })
      .catch(() => check(false, 503, "File replica unavailable. Retry later."));
  return getSignedUrl(signer, new GetObjectCommand({ Bucket, Key }), {
    expiresIn,
  });
}
export async function parts(u: Session) {
  let marker: string | undefined;
  const list: Part[] = [];
  do {
    const r = await s3.listParts({ ...params(u), PartNumberMarker: marker });
    list.push(...(r.Parts || []));
    marker = r.IsTruncated ? r.NextPartNumberMarker : undefined;
  } while (marker);
  return list;
}
export async function finish(
  u: Session & { offset?: number; hashState?: string; etag?: string },
  windowBytes = local ? Infinity : 32 * 1024 * 1024,
) {
  location(u);
  try {
    await s3.headObject({ Bucket, Key: u.key });
  } catch (e: any) {
    if (e.$metadata?.httpStatusCode !== 404) throw e;
    const list = await parts(u);
    check(
      list.length === Math.max(1, Math.ceil(u.size / partSize)) &&
        list.every(
          (p, i) =>
            p.PartNumber === i + 1 &&
            p.Size === Math.min(partSize, u.size - i * partSize),
        ),
      409,
      "Incomplete upload",
    );
    await s3.completeMultipartUpload({
      ...params(u),
      MultipartUpload: {
        Parts: list.map(({ ETag, PartNumber }) => ({ ETag, PartNumber })),
      },
    });
  }
  // Bound each SSR invocation. A revision guard persists the incremental
  // digest, and IfMatch binds every range to the object we began verifying.
  if (u.size > windowBytes || u.offset) {
    const start = u.offset || 0,
      end = Math.min(start + windowBytes, u.size);
    const obj = await s3.getObject({
      Bucket,
      Key: u.key,
      Range: `bytes=${start}-${end - 1}`,
      IfMatch: u.etag,
    });
    check(
      obj.ContentRange === `bytes ${start}-${end - 1}/${u.size}` && obj.ETag,
      422,
      "Range mismatch",
    );
    const hash = await createSHA256();
    hash.init();
    if (u.hashState) hash.load(Buffer.from(u.hashState, "base64"));
    let read = 0;
    for await (const chunk of obj.Body as any) {
      hash.update(chunk);
      read += chunk.length;
    }
    check(read === end - start, 503, "Incomplete verification range");
    if (end < u.size)
      return {
        offset: end,
        hashState: Buffer.from(hash.save()).toString("base64"),
        etag: obj.ETag,
      };
    check(hash.digest("hex") === u.sha, 422, "Integrity check failed");
    return;
  }
  const obj = await s3.getObject({ Bucket, Key: u.key });
  const hash = createHash("sha256");
  for await (const chunk of obj.Body as any) hash.update(chunk);
  check(
    obj.ContentLength === u.size && hash.digest("hex") === u.sha,
    422,
    "Integrity check failed",
  );
}
export const remove = (Key: string) => s3.deleteObject({ Bucket, Key });
export async function discard(u: Session) {
  try {
    await s3.abortMultipartUpload(params(u));
  } catch (e: any) {
    if (e.name !== "NoSuchUpload") throw e;
  }
  await remove(u.key);
}
