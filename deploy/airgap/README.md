# Transfer and run an offline npmx image

## Download a build

On GitHub, open **Actions → Airgap image** and choose the push to
`airgap/registry-proxy` for the desired commit. Download the
`npmx-airgap-<full commit SHA>` artifact within 14 days. The workflow runs
on every push to that branch only. It builds for Linux amd64 without
registry credentials or a registry push. It uploads **before** the isolated
smoke test, so check the run result before approving the image for use.

GitLab keeps its existing manual merge request job and publishing rules
for default-branch and tag pipelines. Its artifact and local image tag use
the short SHA.

Unzip the job artifact in a clean directory. Compare the revision, image
tag and platform in `manifest.json` with the trusted build record. Verify
the checksums before transfer and again after crossing the boundary.
Checksums detect corruption. Authenticate the bundle separately using
your site's transfer process.

```sh
sha256sum -c SHA256SUMS
cat manifest.json
tag='replace-with-artifact-sha'
docker load --input "npmx-airgap-$tag.tar.gz"
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "npmx-airgap:$tag"
```

Compare the image ID and platform with the manifest. The compressed file
is a Docker save archive. Load it directly, without extracting its layers.
For OpenShift, import the verified image into an approved internal image
registry under the same unique tag. The npm package registry is a
separate service.

## Build without a network after preparation

Use a clean checkout of the intended revision on a connected Linux amd64
builder with Docker BuildKit. The `prepared` stage installs the frozen
workspace, including native dependencies and the pinned version of pnpm.
Only public dependencies are needed. Never put runtime credentials or
private snapshots in the checkout. A normal `docker build -t npmx-airgap:local .`
also runs the Nuxt compilation step with networking disabled.

To move compilation into the disconnected environment, prepare **both**
images and the build instructions. Use the default Docker driver so it can
see locally loaded tags. Run these commands at the repository root.

```sh
set -eu
revision=$(git rev-parse HEAD)
runtime=$(sed -n 's/^ARG RUNTIME=//p' Dockerfile)
docker build --platform linux/amd64 --target prepared -t "npmx-prepared:$revision" .
docker pull --platform linux/amd64 "$runtime"
docker tag "$runtime" "npmx-runtime:$revision"
docker save -o inputs.tar "npmx-prepared:$revision" "npmx-runtime:$revision"
git archive -o recipe.tar "$revision" Dockerfile .dockerignore deploy/airgap test/airgap
printf '%s\n' "$revision" > REVISION
sha256sum inputs.tar recipe.tar REVISION > INPUTS.sha256
```

Transfer those four files using the same integrity and approval process.
The prepared image contains source and build tooling. Keep it out of
the runtime deployment. Repeat preparation when the revision or target
architecture changes. Run the following in an empty directory containing
the four transferred files on the disconnected host.

```sh
set -eu
sha256sum -c INPUTS.sha256
revision=$(cat REVISION)
docker load -i inputs.tar
tar -xf recipe.tar
docker build --pull=false --network=none \
  --build-arg BUILDER="npmx-prepared:$revision" \
  --build-arg RUNTIME="npmx-runtime:$revision" \
  -t "npmx-airgap:$revision" .
bash deploy/airgap/smoke.sh "npmx-airgap:$revision"
bash deploy/airgap/export.sh "$revision" "$revision"
```

The build uses `NPMX_AIRGAP=true` and `NPMX_AIRGAP_OFFLINE=true`. The
default search candidates come from the lockfile's `npm-high-impact`
names. No external index or online fonts are needed. Version data comes
from the configured registry. Image digests and package versions are
pinned, but generated timestamps can change the final image ID.

For a custom **public** search index, derive a prepared image with
`COPY search-index.json /app/search-index.json` in a separate, minimal
build context. Pass its tag as `BUILDER` and add
`--build-arg NPMX_AIRGAP_INDEX=/app/search-index.json`. The file must be
a JSON array of [SearchIndexEntry](../../modules/runtime/airgap/search.ts)
objects. It is embedded in the image. Keep site-specific inventory and
advisories in runtime mounts. The supplied smoke test expects the default
candidate names.

## Verify the runtime

From the matching source root or extracted recipe, run
`bash deploy/airgap/smoke.sh "npmx-airgap:$tag"`. It runs the production
server as a non-root UID on a read-only filesystem with only loopback
networking. A local registry serves synthetic authenticated metadata and
archives under a path prefix. The test checks probes, sparse search pages,
cached misses across a restart, scoped versions, README, file tree,
highlighted source and downloaded bytes. No host ports or credentials are
needed. For a quick fixture-only check in a prepared development checkout,
run `node --test --test-concurrency=1 test/airgap/registry.test.mjs`.

## OpenShift

1. Copy [the template](../openshift/npmx.yaml) and replace the storage
   class, internal image reference, npm registry URL and fixed registry
   destination IP. Use HTTPS with the correct base path, no embedded
   credentials, and a read-only registry account. Confirm the injected
   trusted CA bundle includes its issuer. For Artifactory npm endpoints
   (`/artifactory/api/npm/<repo>`), the package header opens the resolved
   version in JFrog, even when the npmx URL omits the version.
   To override the package link in the header and command palette, set
   `NUXT_REGISTRY_WEB_URL` to a base URL or a template such as
   `https://packages.example/ui/packages/npm:%2F%2F{encodedName}/{version}`.
   For `@corp/ui`, `{encodedName}` expands to `@corp%2Fui` and `{name}`
   expands to `@corp/ui`. Search and downloads still use `NUXT_REGISTRY_URL`.

2. Provision Secret `npmx` through the cluster's secret manager. Supply
   independent random values of at least 32 bytes each for
   `NUXT_SESSION_PASSWORD` and `NUXT_IMAGE_PROXY_SECRET`. For authenticated
   reads add `NUXT_REGISTRY_TOKEN` as the raw bearer token. Keep secrets
   out of manifests, shell history, build arguments and artifacts.
3. Optionally mount Secret `npmx-inputs` with `inventory.json` and/or
   `advisories.json`. Uncomment the matching `NUXT_AIRGAP_INVENTORY_PATH`
   and `NUXT_AIRGAP_ADVISORY_PATH` entries. For larger snapshots use a
   read-only volume at `/inputs`. Restart the deployment after changes.
   Keep the writable `NUXT_AVAILABILITY_DIR` volume separate per registry
   and authorization scope. It can contain private package metadata.
4. Verify the CNI enforces egress policy. The template allows cluster DNS
   and one registry IP on TCP 443. Check DNS labels, ports and service
   address translation for your cluster. For an in-cluster registry use
   namespace and pod selectors with the actual destination port. Review
   other policies because their grants add together. Enforce the same
   boundary at the network firewall and restrict DNS forwarding to the
   approved internal zones. Limit access to the Route to authorized users.
5. Apply the edited template with `oc apply -f npmx.yaml`. Check
   `oc rollout status deployment/npmx`, then verify `/_airgap/live` and
   `/_airgap/ready` and open a known package. Test a scoped package and
   file download against the intended registry. Confirm the namespace
   cannot reach public services using cluster policy and flow logs.
