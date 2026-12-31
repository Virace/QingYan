FROM postgres:18.7@sha256:9f4fd4aa918f52ae3d6f3b687f1de90d8f867cd4d520021545a9a50c120eae3b AS pgtools

FROM node:26-trixie-slim AS base

WORKDIR /app

FROM base AS deps
ARG QINGYAN_APT_MAIN_MIRROR=http://deb.debian.org/debian
# 旧版独立更新器首次构建新镜像时仍使用原参数传入镜像源。
ARG QINGYAN_PNPM_REGISTRY=https://registry.npmjs.org
ARG QINGYAN_AUBE_REGISTRY=${QINGYAN_PNPM_REGISTRY}

RUN sed -i "s|^URIs: http://deb.debian.org/debian$|URIs: ${QINGYAN_APT_MAIN_MIRROR}|" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g --allow-scripts=@endevco/aube --no-audit --no-fund \
    --registry="$QINGYAN_AUBE_REGISTRY" @endevco/aube@2.13.0
COPY package.json aube-lock.yaml aube-workspace.yaml ./
COPY patches ./patches

FROM deps AS build

RUN aube install --frozen-lockfile --disable-global-virtual-store --registry="$QINGYAN_AUBE_REGISTRY"
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY apps/admin ./apps/admin
RUN aube run build

FROM deps AS prod-deps

RUN aube install --prod --frozen-lockfile --disable-global-virtual-store --registry="$QINGYAN_AUBE_REGISTRY"

FROM base AS runtime
ARG QINGYAN_APT_MAIN_MIRROR=http://deb.debian.org/debian
# PostgreSQL 18 客户端与 trixie 运行库保持同一 ABI，安全更新仍使用 Debian 官方源。
RUN sed -i "s|^URIs: http://deb.debian.org/debian$|URIs: ${QINGYAN_APT_MAIN_MIRROR}|" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends libpq5 liblz4-1 libzstd1 libreadline8t64 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=pgtools /usr/lib/postgresql/18/bin/pg_dump /usr/local/bin/pg_dump
COPY --from=pgtools /usr/lib/postgresql/18/bin/pg_restore /usr/local/bin/pg_restore
COPY --from=pgtools /usr/lib/postgresql/18/bin/psql /usr/local/bin/psql
COPY --from=pgtools /usr/lib/x86_64-linux-gnu/libpq.so.5* /usr/lib/x86_64-linux-gnu/

ENV NODE_ENV=production
ENV TZ=Asia/Shanghai

COPY package.json aube-lock.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules

COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY docs/openapi.yaml ./docs/openapi.yaml
COPY config/qingyan.example.yml ./config/qingyan.example.yml
COPY scripts/container-health.cjs ./scripts/

RUN printf '#!/bin/sh\nexec node /app/dist/cli/main.js "$@"\n' > /usr/local/bin/qyctl \
	&& chmod +x /usr/local/bin/qyctl \
	&& cp /usr/local/bin/qyctl /usr/local/bin/qingyanctl

RUN mkdir -p /app/data /app/config /app/docs /app/logs

EXPOSE 4401

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "/app/scripts/container-health.cjs"]

CMD ["node", "dist/server.js"]
