# Air-gapped npmx image. Build it where the internet is reachable; the resulting
# image needs only the private npm registry at runtime.
#
#   docker build -t npmx-airgap .
#   docker run -p 3000:3000 \
#     -e NUXT_AIRGAP_REGISTRY_URL=https://<registry-host>/artifactory/api/npm/npm \
#     -e NUXT_SESSION_PASSWORD=<random> -e NUXT_IMAGE_PROXY_SECRET=<random> \
#     npmx-airgap

# The full image provides git (called by the build scripts) and the Python and
# C++ toolchain that native dependencies such as better-sqlite3 compile with.
FROM node:24 AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
ENV NPMX_AIRGAP=true
RUN pnpm run build

FROM node:24-slim
WORKDIR /app
COPY --from=build /app/.output ./.output
# OpenShift runs containers with an arbitrary UID in the root group, so the
# on-disk cache directory must be group-writable.
RUN mkdir -p .cache && chgrp -R 0 /app && chmod -R g=u /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
USER 1001
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
