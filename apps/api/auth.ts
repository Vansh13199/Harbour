import {
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { promisify } from "node:util";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { get, put, write, del } from "../../packages/database";
import { env, local, config, check, primary } from "../../packages/shared/config";

// Mail stays in Mumbai even when the storage writer is promoted to Singapore.
const ses = new SESv2Client({ ...config, region: primary });
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const password = async (
  value: string,
  salt = randomBytes(16).toString("hex"),
) =>
  salt +
  "." +
  ((await promisify(scrypt)(value, salt, 64)) as Buffer).toString("hex");
export async function verify(value: string, encoded: string) {
  const [salt, expected] = encoded.split(".");
  if (!salt || !expected) return false;
  const actual = await password(value, salt);
  const left = Buffer.from(actual);
  const right = Buffer.from(encoded);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function session(email: string) {
  const pk = digest(email),
    token = randomBytes(32).toString("hex");
  await write(
    pk,
    "Signed in",
    email,
    put("SESSION", digest(token), {
      owner: pk,
      email,
      expires: Date.now() + 86400000,
    }),
  );
  return { token };
}

export async function authenticate(
  mode: string,
  email: string,
  pass: string,
  code?: string,
) {
  const pk = digest(email);
  if (mode === "register") {
    check(!(await get(pk, "AUTH")), 409, "Account exists");
    const hash = await password(pass);
    if (local) {
      await write(pk, "Registered", email, put(pk, "AUTH", { email, hash }));
      return session(email);
    }
    check(env.EMAIL_FROM, 503, "Email confirmation is not configured");
    const previous = await get(pk, "VERIFY");
    check(
      !previous || Date.now() - previous.time > 60000,
      429,
      "Try again in a minute",
    );
    const confirmation = String(randomInt(10000000, 100000000));
    await write(
      pk,
      "Registration requested",
      email,
      put(
        pk,
        "VERIFY",
        {
          email,
          hash,
          time: Date.now(),
          codeHash: await password(confirmation),
          expires: Date.now() + 15 * 60_000,
        },
        previous?.rev,
      ),
    );
    try {
      await ses.send(
        new SendEmailCommand({
          FromEmailAddress: env.EMAIL_FROM,
          Destination: { ToAddresses: [email] },
          Content: {
            Simple: {
              Subject: { Data: "Harbor confirmation code" },
              Body: {
                Text: {
                  Data: `Your Harbor confirmation code is ${confirmation}. It expires in 15 minutes.`,
                },
              },
            },
          },
        }),
      );
    } catch (error) {
      console.error("SES verification failed", (error as Error).name);
      check(
        false,
        503,
        "Verification email could not be sent. Try again in a minute.",
      );
    }
    return { confirm: true };
  }
  if (mode === "confirm") {
    const pending = await get(pk, "VERIFY");
    check(
      !local &&
        pending &&
        pending.expires > Date.now() &&
        code &&
        (await verify(code, pending.codeHash)) &&
        (await verify(pass, pending.hash)),
      401,
      "Confirmation code is invalid or expired",
    );
    await write(
      pk,
      "Registered",
      email,
      put(pk, "AUTH", { email, hash: pending.hash }),
      del(pending),
    );
    return { confirmed: true };
  }
  const user = await get(pk, "AUTH");
  check(user && (await verify(pass, user.hash)), 401, "Invalid credentials");
  return session(email);
}

export async function identity(token: string) {
  const user = await get("SESSION", digest(token));
  check(user && user.expires > Date.now(), 401);
  const admins = ((local ? env.DEV_ADMIN : env.ADMIN_EMAILS) || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  return {
    pk: user.owner as string,
    admin: admins.includes(String(user.email).toLowerCase()),
  };
}
