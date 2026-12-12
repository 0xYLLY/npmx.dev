#!/bin/sh
# Use Bash or Alpine ash (GitLab Docker CLI image) with pipefail.
set -eu -o pipefail
tag=$1
revision=$2
image="npmx-airgap:$tag"
archive="npmx-airgap-$tag.tar.gz"

docker save "$image" | gzip > "$archive"
docker image inspect --format \
  "{\"image\":\"$image\",\"id\":\"{{.Id}}\",\"platform\":\"{{.Os}}/{{.Architecture}}\",\"revision\":\"$revision\",\"archive\":\"$archive\"}" \
  "$image" > manifest.json
sha256sum "$archive" manifest.json > SHA256SUMS
