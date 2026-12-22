# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY shared ./shared
COPY web ./web
COPY local/extension/vega-chrome ./local/extension/vega-chrome
COPY scripts/build-client-web.mjs ./scripts/build-client-web.mjs
RUN node scripts/build-client-web.mjs

FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS clients
WORKDIR /src
COPY local/go.mod local/go.sum ./
RUN go mod download
COPY local/*.go local/*.js local/*.syso local/*.ico local/VERSION ./
COPY --from=web-build /app/local/resources/web ./resources/web
COPY local/extension ./extension
RUN set -eu; mkdir -p /out; \
    for target in windows/amd64 linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do \
        os="${target%/*}"; arch="${target#*/}"; \
        flags="-s -w"; suffix=""; \
        if [ "$os" = windows ]; then flags="$flags -H=windowsgui"; suffix=".exe"; fi; \
        CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags="$flags" \
            -o "/out/vega-local-$os-$arch$suffix" .; \
    done

FROM node:24-bookworm-slim AS build
# Build-stage only. Do not change the runtime heap or local debug builds.
ARG VEGA_BUILD_HEAP_MB=1536
ENV VEGA_CONTAINER_BUILD=1 NODE_OPTIONS="--max-old-space-size=${VEGA_BUILD_HEAP_MB}"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY nitro.config.ts tsconfig.json ./
COPY server ./server
COPY shared ./shared
COPY web ./web
COPY local/extension/vega-chrome ./local/extension/vega-chrome
COPY scripts/client-manifest.mjs ./scripts/client-manifest.mjs
COPY local/VERSION ./local/VERSION
COPY --from=clients /out ./web/public/clients
RUN node scripts/client-manifest.mjs web/public/clients
RUN npm run build

FROM golang:1.26-bookworm AS policy-build
COPY docker/cloud-allowlist.c docker/cloud-metadata.h /src/
RUN cc -std=c11 -O2 -Wall -Wextra -Werror -o /vega-cloud-allowlist /src/cloud-allowlist.c

FROM node:24-bookworm-slim AS runtime
COPY --from=policy-build /vega-cloud-allowlist /usr/local/libexec/vega-cloud-allowlist
COPY --from=golang:1.26-bookworm /usr/local/go /usr/local/go
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates chromium chromium-sandbox git openssh-client ripgrep tini util-linux passwd python3 python3-pip python3-venv \
        curl jq wget unzip zip procps file dnsutils ffmpeg \
        fontconfig fonts-liberation fonts-croscore fonts-crosextra-carlito \
        fonts-crosextra-caladea fonts-dejavu-core fonts-noto-core fonts-noto-mono \
        fonts-noto-cjk fonts-wqy-microhei fonts-wqy-zenhei \
        fonts-noto-color-emoji fonts-symbola \
    && rm -rf /var/lib/apt/lists/* \
    && printf '[global]\nbreak-system-packages = true\n' > /etc/pip.conf \
    && ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/ \
    && go version \
    && python3 --version \
    && python3 -m pip --version \
    && ffmpeg -version \
    && install -d -o root -g root -m 0555 /opt/vega-policy-check/workspace /opt/vega-policy-check/home /opt/vega-policy-check/tmp \
    && install -d -o root -g root -m 0711 /opt/vega-tmp \
    && install -d -o root -g node -m 0710 /opt/vega-ipc \
    && mkdir -p /data/chromium /data/downloads /workspace \
    && chown -R node:node /data /workspace
ENV NODE_ENV=production \
    NITRO_HOST=0.0.0.0 \
    NITRO_PORT=8080 \
    VEGA_DB=/data/vega.db \
    VEGA_SKILL_CACHE=/data/skill-cache \
    VEGA_CLOUD_ISOLATION=1 \
    VEGA_CHROMIUM_NO_SANDBOX=0
COPY local/extension/vega-chrome /app/extension
COPY docker /app/docker
COPY shared/cloud-wire.mjs shared/headless-downloads.mjs /app/shared/
COPY docker/chromium-policy.json /etc/chromium/policies/managed/vega.json
COPY docker/fonts.conf /etc/fonts/local.conf
RUN fc-cache -f

# The runtime target also exercises the shipping broker/helper without cross-building five clients.
FROM runtime AS production
COPY --from=build /app/.output /app/.output
USER root
WORKDIR /workspace
VOLUME ["/data", "/workspace"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=75s --retries=3 \
    CMD ["node", "/app/docker/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/docker/cloud-supervisor.mjs"]
