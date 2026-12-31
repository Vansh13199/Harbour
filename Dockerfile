FROM node:24-bookworm-slim AS build
WORKDIR /code
RUN npm install -g pnpm@11.1.2
COPY . .
RUN pnpm install --frozen-lockfile
ENV NEXT_TELEMETRY_DISABLED=1
ARG API_INTERNAL=http://127.0.0.1:4000
ENV API_INTERNAL=$API_INTERNAL
RUN pnpm build
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /code
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /code /code
USER node
CMD ["node","dist/api.mjs"]
