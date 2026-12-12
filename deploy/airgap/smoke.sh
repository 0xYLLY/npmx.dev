#!/bin/sh
set -eu

# Run both the fixture registry and the real Nitro server in one isolated
# network namespace. Never pull a replacement image or expose a host port.
docker run --rm --pull=never --network=none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --user 10001:0 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --tmpfs /app/.cache:rw,nosuid,nodev,mode=0770 \
  --mount "type=bind,source=$PWD/test/airgap,target=/smoke,readonly" \
  "${1:?pass the local image tag}" node /smoke/smoke.mjs
