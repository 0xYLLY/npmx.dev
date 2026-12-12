# Build with the default Docker BuildKit driver. See deploy/airgap/README.md
# for preparing and transporting the two inputs for a disconnected build.
ARG BUILDER=prepared
ARG RUNTIME=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

# Only this stage needs access to public dependency registries. Keep the
# compiler, source and Corepack cache together for offline builds.
FROM node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS prepared
WORKDIR /app
ENV NPMX_AIRGAP=true NPMX_AIRGAP_OFFLINE=true NUXT_TELEMETRY_DISABLED=1
RUN corepack enable && printf '%s\n' '@jsr:registry=https://npm.jsr.io' > .npmrc
COPY . .
RUN pnpm install --frozen-lockfile

FROM ${BUILDER} AS build
ARG NPMX_AIRGAP_INDEX
ENV COREPACK_ENABLE_NETWORK=0 NODE_OPTIONS=--max-old-space-size=6144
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
