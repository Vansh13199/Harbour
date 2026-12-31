import "dotenv/config";
export const env = process.env,
  local = env.MODE === "local",
  region = local ? env.AWS_REGION || "us-east-1" : env.HARBOR_REGION!;
export const primary = "ap-south-1",
  recovery = "ap-southeast-1";
if (!local && env.MODE !== "aws") throw Error("Set MODE=local or aws");
if (local && env.AWS_EXECUTION_ENV) throw Error("Local mode prohibited on AWS");
if (
  local &&
  (!env.LOCAL_KEY ||
    !env.LOCAL_SECRET ||
    !env.S3_ENDPOINT ||
    !env.PUBLIC_S3 ||
    !env.DYNAMO_ENDPOINT)
)
  throw Error("Set local endpoints and development keys in .env");
if (!env.TABLE || !env.BUCKET) throw Error("Storage configuration required");
if (
  !local &&
  (![primary, recovery].includes(region) ||
    !env.ORIGIN_HASH ||
    !env.CONTROL ||
    !env.EMAIL_FROM ||
    !env.TICK_HASH ||
    !env.ORIGIN ||
    env.BUCKET !== `${env.TABLE}-${env.ACCOUNT_ID}-${region}`)
)
  throw Error("Invalid regional configuration");
export const config = {
  region,
  maxAttempts: 5,
  ...(local
    ? {
        credentials: {
          accessKeyId: env.LOCAL_KEY!,
          secretAccessKey: env.LOCAL_SECRET!,
        },
      }
    : {}),
};
export const quota = Number(env.QUOTA || 10737418240);
export function check(
  ok: unknown,
  status = 400,
  message = "Invalid request",
): asserts ok {
  if (!ok) throw Object.assign(new Error(message), { status });
}
