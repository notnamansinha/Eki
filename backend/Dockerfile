FROM node:26.13.1-alpine3.23@sha256:39d8c143e60e99ae98f014bebea1e72fc96d3c9bdf9504bc3a27af5c05bfa39f AS builder

WORKDIR /app

# Build from the repository root so npm can enforce the committed workspace
# lockfile. Invoke with: docker build -f backend/Dockerfile .
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY frontend/package.json ./frontend/package.json
COPY tools/next-lint-glob ./tools/next-lint-glob
RUN npm ci --workspace=backend --include-workspace-root=false

COPY backend ./backend
RUN npm run build --workspace=backend
# Pruning uses the dependencies fetched above; it must not require another
# registry round trip or install other workspaces while removing build tools.
RUN --network=none npm prune --workspace=backend --include-workspace-root=false \
    --omit=dev --omit=optional --offline --ignore-scripts --no-audit --no-fund


FROM node:26.13.1-alpine3.23@sha256:39d8c143e60e99ae98f014bebea1e72fc96d3c9bdf9504bc3a27af5c05bfa39f AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/backend/dist ./dist
COPY --from=builder /app/backend/package.json ./package.json

# The pinned base still ships OpenSSL 3.5.9-r0 (CVE-2026-107494, CVE-2026-124709,
# QUIC denial of service) and BusyBox 1.37.0-r30 (CVE-2026-140044, information
# disclosure); Alpine publishes the fixes in 3.5.10-r0 and 1.37.0-r31. Upgrade
# only these packages until the pinned node base image ships the fixes, then
# drop this line.
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh

# The server starts with node directly. Exclude the base image's bundled npm
# toolchain from the runtime image; it is unused there and adds vulnerable
# transitive packages that are not part of the application dependency tree.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# The pinned base image predates Alpine's fixes for busybox/ssl_client
# (CVE-2026-140044, fixed in 1.37.0-r31) and OpenSSL libcrypto3/libssl3
# (CVE-2026-107494, CVE-2026-124709, fixed in 3.5.10-r0). Take the patched
# packages until a rebuilt node:26.13.1-alpine3.23 digest replaces the pin.
RUN apk upgrade --no-cache busybox ssl_client libcrypto3 libssl3

# Run with no root privileges and no writable application source directory.
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001 -G nodejs
USER nodejs

EXPOSE 8080

# The commit this image was built from, reported by the admin-only /api/health
# (issue #504). Declared last so a new commit does not invalidate earlier layers.
ARG EKI_SOURCE_SHA=""
ENV EKI_SOURCE_SHA=${EKI_SOURCE_SHA}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/live || exit 1

CMD ["node", "dist/bootstrap.js"]
