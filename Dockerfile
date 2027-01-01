# Release builds supply a named context with the same panel and modules as GitHub.
ARG PANEL_SOURCE=source-panel

# ---------- 1. Build stage: install dependencies and build frontend/backend ----------
FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@10.28.1

RUN apk add --no-cache bash python3 make g++ curl ca-certificates

COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile --prod=false

COPY . .
RUN pnpm build

# ---------- 1b. Agent/runtime assets ----------
FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS agent-assets
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
COPY . .
RUN bash scripts/build-agent-release.sh

FROM builder AS source-panel
COPY --from=agent-assets /app/dist/agent /app/dist/agent

FROM ${PANEL_SOURCE} AS panel

# ---------- 2. Production dependencies ----------
FROM node:22-alpine AS prod-deps
WORKDIR /app
RUN npm install -g pnpm@10.28.1
RUN apk add --no-cache python3 make g++ git
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile --prod

# ---------- 3. Runtime image ----------
FROM node:22-alpine AS runner
WORKDIR /app
ARG FORWARDX_VERSION=unknown
ENV NODE_ENV=production \
    PORT=3000 \
    FORWARDX_PORT_MANAGEMENT=docker \
    DATABASE_CONFIG_PATH=/data/database.json \
    SQLITE_PATH=/data/forwardx.db \
    MYSQL_CONFIG_PATH=/data/mysql.json \
    FORWARDX_IMAGE_VERSION=$FORWARDX_VERSION
LABEL org.opencontainers.image.version=$FORWARDX_VERSION \
      org.forwardx.version=$FORWARDX_VERSION

RUN apk add --no-cache tini git curl openssl docker-cli docker-cli-compose && mkdir -p /data
VOLUME ["/data"]

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=panel /app/dist ./dist
COPY --from=panel /app/client/dist ./client/dist
COPY THIRD_PARTY_NOTICES.md package.json ./
COPY drizzle ./drizzle

EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
