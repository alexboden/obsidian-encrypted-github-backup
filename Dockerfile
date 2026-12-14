FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/plugin/package.json packages/plugin/
COPY packages/cli/package.json packages/cli/

RUN npm ci --ignore-scripts

COPY packages/core packages/core
COPY packages/server packages/server
COPY packages/web packages/web

RUN rm -rf packages/core/dist packages/server/dist packages/web/dist \
 && npm run build -w @oegb/core \
 && npm run build -w @oegb/server \
 && npm run build -w @oegb/web

FROM node:22-alpine AS runtime
RUN apk add --no-cache git openssh-client
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/plugin/package.json packages/plugin/
COPY packages/cli/package.json packages/cli/

RUN npm ci --omit=dev --ignore-scripts --workspace=@oegb/core --workspace=@oegb/server

COPY --from=builder /app/packages/core/dist packages/core/dist
COPY --from=builder /app/packages/server/dist packages/server/dist
COPY --from=builder /app/packages/web/dist packages/web/dist

# Keep /app owned by root:root (read-only to runtime user `node`); only /data is writable.
RUN mkdir -p /data && chown node:node /data
USER node

ENV HOME=/data \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    STATIC_DIR=/app/packages/web/dist \
    GIT_BRANCH=main

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/server/dist/index.js"]
