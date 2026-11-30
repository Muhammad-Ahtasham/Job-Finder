# syntax=docker/dockerfile:1.7
#
# One file, four images:  docker build --target <api|worker|web|migrate> -t jobfinder-<target> .
#
#   build    compiles every package (the only stage that has dev dependencies and source)
#   api      NestJS HTTP API              (port 4000)
#   worker   BullMQ consumers + scheduler (no port)
#   web      Next.js standalone server    (port 3000)
#   migrate  one-shot `prisma migrate deploy`
#
# Runtime images contain production dependencies and compiled code only, run as an unprivileged
# user, and carry the build's version in SERVICE_VERSION (reported by logs and Sentry).

ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV CI=true NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@12.23.0 && npm cache clean --force
WORKDIR /repo

# ---------------------------------------------------------------- build
FROM base AS build
# Where the browser-facing server finds the API INSIDE the network. Next bakes rewrites into the
# build, so this is a build argument; the default matches docker-compose.prod.yml.
ARG API_INTERNAL_URL=http://api:4000
ENV API_INTERNAL_URL=${API_INTERNAL_URL} NEXT_STANDALONE=1
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm build
# What a runtime image needs from each workspace package: its manifest and compiled output.
RUN set -eux; \
    mkdir -p /prod; \
    cp package.json pnpm-lock.yaml pnpm-workspace.yaml /prod/; \
    for d in apps/api apps/worker packages/*; do \
      mkdir -p "/prod/$d"; \
      cp "$d/package.json" "/prod/$d/"; \
      if [ -d "$d/dist" ]; then cp -r "$d/dist" "/prod/$d/dist"; fi; \
    done; \
    cp -r packages/database/prisma packages/database/prisma.config.ts /prod/packages/database/; \
    mkdir -p /prod/apps/web && cp apps/web/package.json /prod/apps/web/

# ---------------------------------------------------------------- shared runtime
FROM base AS runtime
ARG SERVICE_VERSION=dev
ENV NODE_ENV=production SERVICE_VERSION=${SERVICE_VERSION}
COPY --from=build /prod /repo

# ---------------------------------------------------------------- api
FROM runtime AS api
RUN pnpm install --prod --frozen-lockfile --filter "@jobfinder/api..." && pnpm store prune
USER node
WORKDIR /repo/apps/api
ENV API_HOST=0.0.0.0 API_PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- worker
FROM runtime AS worker
RUN pnpm install --prod --frozen-lockfile --filter "@jobfinder/worker..." && pnpm store prune
COPY docker/worker-healthcheck.cjs /repo/apps/worker/healthcheck.cjs
USER node
WORKDIR /repo/apps/worker
HEALTHCHECK --interval=20s --timeout=6s --start-period=40s --retries=3 \
  CMD node healthcheck.cjs
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- migrate
FROM runtime AS migrate
RUN pnpm install --prod --frozen-lockfile --filter "@jobfinder/database..." && pnpm store prune
USER node
WORKDIR /repo/packages/database
# Applies every pending migration and exits. Safe to run on every deploy (it is idempotent).
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

# ---------------------------------------------------------------- web
FROM base AS web
ARG SERVICE_VERSION=dev
ENV NODE_ENV=production SERVICE_VERSION=${SERVICE_VERSION} PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build /repo/apps/web/.next/standalone /repo
COPY --from=build /repo/apps/web/.next/static /repo/apps/web/.next/static
USER node
WORKDIR /repo/apps/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
