# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: Build the TypeScript backend on the build host (arch-independent JS)
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:26-alpine AS backend

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY server/ ./server/
COPY shared/ ./shared/
COPY scripts/ ./scripts/
COPY Dockerfile docker-entrypoint.sh ./
RUN npm run build:server
# Describe what this image provides to in-app updates (Node.js, system setup,
# launcher, and production packages). Releases built for another runtime need a new image.
RUN node scripts/release-bundle.mjs runtime runtime.json

# ---------------------------------------------------------------------------
# Stage 2: Production dependencies for the target platform (native Argon2 binary)
# ---------------------------------------------------------------------------
FROM node:26-alpine AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# ---------------------------------------------------------------------------
# Stage 3: Build the React + TypeScript frontend on the build host
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:26-alpine AS frontend

WORKDIR /app/frontend

# Install dependencies first (separate layer for better caching).
# npm ci uses package-lock.json for a reproducible install and includes
# devDependencies (needed for the `tsc --noEmit` type-check in the build).
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

# Copy the frontend source and build the production bundle.
# vite.config.ts sets outDir to "../static" (emptyOutDir: true), so the
# compiled app lands in /app/static inside this stage.
COPY frontend/ ./
COPY shared/ /app/shared/
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 4: Runtime — Node.js backend + the compiled frontend
# ---------------------------------------------------------------------------
FROM node:26-alpine

WORKDIR /app

# Refresh runtime libraries, remove package-manager tooling that the application
# does not use, and run with the unprivileged user provided by the Node image.
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY package.json ./
COPY --from=backend /app/runtime.json ./runtime.json
COPY --from=backend /app/dist ./dist
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=frontend /app/static ./static
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Windows checkouts can contain CRLF; Linux requires an LF-only shebang.
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh

# Config, encryption key and cache live in /app/data (mount a volume here to persist).
ENV DATA_DIR=/app/data
RUN mkdir -p /app/data && chown node:node /app/data

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const p=process.env.PORT||'8080';fetch('http://127.0.0.1:'+p+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# The launcher runs the built-in app, or a newer one installed in-app under
# /app/data/app-updates, and restarts it when an update is applied.
CMD ["node", "dist/server/launcher.js"]
