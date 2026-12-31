import path from "node:path";
export default {
  devIndicators: false,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          {
            key: "Content-Security-Policy",
            value:
              "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
  outputFileTracingRoot: path.resolve(import.meta.dirname, "../.."),
  // Node resolves the module-sync exports when Express loads these modules.
  // The default trace only includes their legacy CommonJS entry points.
  outputFileTracingIncludes: {
    "/api/**": [
      "../../node_modules/async-function/*.mjs",
      "../../node_modules/async-generator-function/*.mjs",
      "../../node_modules/generator-function/*.mjs",
    ],
  },
  serverExternalPackages: ["express", "serverless-http", "express-rate-limit"],
  generateBuildId: async () => process.env.AWS_COMMIT_ID || null,
  async rewrites() {
    return process.env.MODE === "aws"
      ? []
      : {
          beforeFiles: [
            {
              source: "/api/:path*",
              destination:
                (process.env.API_INTERNAL || "http://127.0.0.1:4000") +
                "/api/:path*",
            },
          ],
        };
  },
};
