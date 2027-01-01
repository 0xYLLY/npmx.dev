# Build with the default Docker BuildKit driver. See deploy/airgap/README.md
# for preparing and transporting the two inputs for a disconnected build.
ARG BUILDER=prepared
ARG RUNTIME=node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

# Only this stage needs access to public dependency registries. Keep the
# compiler, source and pnpm together for offline builds.
FROM node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255 AS prepared
WORKDIR /app
ENV NPMX_AIRGAP=true NPMX_AIRGAP_OFFLINE=true NUXT_TELEMETRY_DISABLED=1
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@12.23.0 && printf '%s\n' '@jsr:registry=https://npm.jsr.io' > .npmrc
COPY . .
RUN pnpm install --frozen-lockfile

FROM ${BUILDER} AS build
ARG NPMX_AIRGAP_INDEX
ENV NODE_OPTIONS=--max-old-space-size=6144
RUN --network=none pnpm run build

FROM ${RUNTIME}
WORKDIR /app
COPY --from=build /app/.output ./.output
# OpenShift assigns an arbitrary UID in group 0. Only the cache needs writes.
RUN --network=none mkdir -p .cache && chmod 0770 .cache
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
USER 1001:0
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
