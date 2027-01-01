import { useState } from "react";
import { ArrowRight, LockKeyhole, Eye, EyeOff } from "lucide-react";
import { Button } from "../../../packages/ui/button";
import { api, receive, save } from "./transfer";
export function Logo() {
  return (
    <div className="brand">
      <svg width="34" height="34" viewBox="0 0 36 36" fill="currentColor">
        <path d="M2 19 16 3v16zm18 0V5l14 14zM1 22h34l-6 8H8z" />
      </svg>
      Harbor
    </div>
  );
}
function Landscape() {
  return (
    <svg
      className="landscape"
      viewBox="0 0 700 880"
      preserveAspectRatio="xMidYMid slice"
    >
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="#072d37" />
          <stop offset=".48" stopColor="#337e81" />
          <stop offset=".7" stopColor="#edcea4" />
          <stop offset="1" stopColor="#1b6065" />
        </linearGradient>
        <linearGradient id="sea" x2="0" y2="1">
          <stop stopColor="#79b6aa" />
          <stop offset="1" stopColor="#052d3b" />
        </linearGradient>
        <filter id="grain">
          <feTurbulence
            baseFrequency=".6"
            numOctaves="3"
            stitchTiles="stitch"
          />
        </filter>
      </defs>
      <path fill="url(#sky)" d="M0 0h700v880H0z" />
      <circle fill="#ffdfab" cx="431" cy="494" r="78" />
      {["#589495", "#30787b", "#155860", "#093c48"].map((fill, j) => (
        <path
          key={j}
          fill={fill}
          d={
            "M0 640 " +
            Array.from({ length: 142 }, (_, i) => {
              const x = i * 5;
              return (
                "L" +
                x +
                " " +
                (440 +
                  j * 44 +
                  Math.sin(i / 17 + j) * 40 +
                  Math.sin(i / 7) * 8 +
                  Math.cos(i * 32) * 3 +
                  Math.exp(-(((x - 421) / 165) ** 2)) * 125)
              );
            }).join(" ") +
            "V650H0Z"
          }
        />
      ))}
      <path fill="url(#sea)" d="M0 597h700v283H0z" />
      {Array.from({ length: 170 }, (_, i) => (
        <path
          key={i}
          stroke={i % 3 ? "#b5dfcf" : "#124a57"}
          opacity=".32"
          d={
            "M" +
            ((i * 367) % 700) +
            " " +
            (597 + i * 1.67) +
            "h" +
            (10 + (i % 65))
          }
        />
      ))}
      {Array.from({ length: 57 }, (_, i) => (
        <path
          key={i}
          stroke="#ffe3a9"
          opacity={1 - i / 58}
          strokeWidth="2"
          d={
            "M" +
            (390 + Math.sin(23 * i) * 32) +
            " " +
            (598 + i * 3) +
            "h" +
            (20 + 60 * Math.abs(Math.cos(i)))
          }
        />
      ))}
      <path
        fill="#083540"
        d="M0 529q60 10 145 78l76 25H0zM700 540l-127 64-88 13h215zM0 703l140 38 45 37 104 35 60 67H0zM700 694l-80 31-62 77-125 78h267z"
      />
      <path fill="#082f39" d="M334 674h73l-13 11h-47zM370 670v-92l-37 92z" />
      <path fill="#fff1cd" d="M375 670v-80l29 80z" />
      <path filter="url(#grain)" opacity=".13" d="M0 0H700V880H0z" />
    </svg>
  );
}
export default function Login({
  share,
  enter,
}: {
  share: string;
  enter: () => void;
}) {
  const [mode, set] = useState("login"),
    [error, err] = useState(""),
    [busy, wait] = useState(false),
    [show, toggle] = useState(false);
  return (
    <main className="login">
      <section>
        <Logo />
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const b = Object.fromEntries(new FormData(e.currentTarget));
            wait(true);
            err("");
            try {
              if (share) {
                const info = await api("public", {
                  token: share,
                  password: b.password,
                });
                save(await receive(info, () => {}), info.name);
                return;
              }
              const r = await api("auth", { ...b, mode });
              if (r.confirm) {
                set("confirm");
                return;
              }
              if (r.confirmed) {
                const signed = await api("auth", {
                  mode: "login",
                  email: b.email,
                  password: b.password,
                });
                sessionStorage.token = signed.token;
                sessionStorage.email = b.email;
                enter();
                return;
              }
              sessionStorage.token = r.token;
              sessionStorage.email = b.email;
              enter();
            } catch (e: any) {
              err(e.message);
            } finally {
              wait(false);
            }
          }}
        >
          <h1>
            {share
              ? "Shared file"
              : mode === "login"
                ? "Welcome back"
                : mode === "register"
                  ? "Create account"
                  : "Verify your email"}
          </h1>
          <p>
            {share
              ? "Enter the link password to download securely."
              : mode === "login"
                ? "Sign in to your Harbor workspace."
                : mode === "register"
                  ? "Get started with your private workspace."
                  : "Enter the code sent to your email."}
          </p>
          {!share && (
            <label>
              Email address
              <input
                type="email"
                autoComplete="email"
                required
                name="email"
                placeholder="you@example.com"
              />
            </label>
          )}
          <label>
            Password
            <div className="relative">
              <input
                type={show ? "text" : "password"}
                required
                minLength={8}
                name="password"
                placeholder={
                  mode === "register"
                    ? "At least 8 characters"
                    : "Enter your password"
                }
              />
              <button
                type="button"
                aria-label="Toggle password"
                onClick={() => toggle(!show)}
              >
                {show ? <EyeOff /> : <Eye />}
              </button>
            </div>
          </label>
          {mode === "confirm" && (
            <label>
              Confirmation code
              <input
                required
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{8}"
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <Button disabled={busy} className="w-full">
            {busy
              ? "Please wait…"
              : share
                ? "Download"
                : mode === "login"
                  ? "Sign in"
                  : mode === "register"
                    ? "Create account"
                    : "Confirm"}
            <ArrowRight />
          </Button>
          {!share && (
            <p className="text-center">
              {mode === "login"
                ? "New to Harbor? "
                : "Already have an account? "}
              <button
                type="button"
                onClick={() => {
                  set(mode === "login" ? "register" : "login");
                  err("");
                }}
              >
                {mode === "login" ? "Create account" : "Sign in"}
              </button>
            </p>
          )}
        </form>
        <small>
          <LockKeyhole size={14} /> Private file storage
        </small>
      </section>
      <aside>
        <Landscape />
        <div>
          <h2>
            All your files.
            <br />
            One safe harbor.
          </h2>
          <p>Organize, access, and share your work from anywhere.</p>
        </div>
      </aside>
    </main>
  );
}
