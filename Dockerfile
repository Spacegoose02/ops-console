# syntax=docker/dockerfile:1
FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    DATA_DIR=/data

# git: shallow clones of GitHub wikis for the Live Wiki (no other use).
RUN apk add --no-cache git

WORKDIR /app
# git reads the local clones in /code (read-only; nothing is fetched or written).
RUN apk add --no-cache git
# No npm install: the app has zero runtime dependencies.
COPY package.json ./
COPY server ./server
COPY public ./public
# The server runs the same project scan as the PCs do.
COPY bridge/ops-projects.mjs ./bridge/ops-projects.mjs

# The container starts as root only long enough to make /data writable, then
# the app drops to PUID:PGID (Unraid default nobody:users = 99:100) itself.
RUN mkdir -p /data
ENV PUID=99 PGID=100

VOLUME ["/data"]
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

# node:sqlite (Antigravity reader) is still flagged experimental in Node 22.
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.mjs"]
