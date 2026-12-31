import { writeFileSync } from "node:fs";
// Never copy credentials or the build environment wholesale into SSR artifacts.
const keys =
  "MODE STAGE HARBOR_REGION BUCKET TABLE CONTROL ACCOUNT_ID ORIGIN EMAIL_FROM ADMIN_EMAILS ALLOW_SIMULATION ORIGIN_HASH TICK_HASH KVS_ARN MUMBAI_URL SINGAPORE_URL".split(
    " ",
  );
const lines = keys.map((key) => {
  const value = process.env[key];
  if (value == null || /[\r\n$"\\]/.test(value)) throw Error("Invalid " + key);
  return `${key}="${value}"`;
});
writeFileSync("apps/web/.env.production", lines.join("\n") + "\n");
