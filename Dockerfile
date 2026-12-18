# Multi-stage production image for the Horizon Control Plane + Workbench UI
FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps

# Preserve root ownership while allowing the runtime user to read private checkouts.
RUN chmod -R a+rX apps packages package*.json \
  && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -m -u 10001 horizon \
  && mkdir -p /data \
  && chown -R horizon:horizon /data

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps ./apps

ENV NODE_ENV=production \
    HORIZON_HOST=0.0.0.0 \
    HORIZON_PORT=4310 \
    HORIZON_DATA_DIR=/data \
    GIT_TERMINAL_PROMPT=0 \
    GCM_INTERACTIVE=never

VOLUME ["/data"]
EXPOSE 4310

USER horizon

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HORIZON_PORT||4310)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "packages/cli/dist/cli.js", "start"]
