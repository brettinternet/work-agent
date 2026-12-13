# syntax=docker/dockerfile:1.7

FROM oven/bun:1.4.5-slim AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-slim AS runtime
ARG VCS_REF="unknown"
ARG VERSION="dev"
LABEL org.opencontainers.image.title="Work Agent" \
      org.opencontainers.image.description="A Slack interface for a constrained Pi coding agent" \
      org.opencontainers.image.source="https://github.com/brettinternet/work-agent" \
      org.opencontainers.image.revision="$VCS_REF" \
      org.opencontainers.image.version="$VERSION"

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates git gh ripgrep fd-find \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && apt-get clean \
    && mkdir -p /config/pi-agent /var/lib/work-agent/sessions /workspace \
    && chown -R bun:bun /config/pi-agent /var/lib/work-agent /workspace

WORKDIR /app
COPY --from=dependencies --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun patches ./patches
COPY --chown=bun:bun src ./src

ENV NODE_ENV=production \
    HOME=/home/bun \
    PI_CODING_AGENT_DIR=/config/pi-agent \
    WORK_AGENT_BACKEND=pi \
    WORK_AGENT_CWD=/workspace \
    WORK_AGENT_HEALTH_HOST=0.0.0.0 \
    WORK_AGENT_HEALTH_PORT=3210 \
    WORK_AGENT_SESSION_DIR=/var/lib/work-agent/sessions \
    WORK_AGENT_SOCKET_PATH=/var/lib/work-agent/control.sock

USER bun
RUN bun -e "await import('./src/index.ts')"
EXPOSE 3210
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 \
  CMD ["bun", "src/healthcheck.ts"]
CMD ["bun", "src/index.ts"]
