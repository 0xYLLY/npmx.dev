# Registry inventory for air-gapped search

Set `NUXT_AIRGAP_INVENTORY_PATH` on the running server to the path of a UTF-8 JSON file. Mount the containing directory read-only in the application and replace the file from the exporting system. Keep the directory outside public assets and source control. Anyone with search access can discover the package names, descriptions and maintainer names in this file. Include only packages visible to the whole audience.

## Schema version 1

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-01-01T00:00:00Z",
  "packages": [
    {
      "name": "@example/widget",
      "version": "1.1.0",
      "versions": ["1.0.0", "1.1.0"],
      "modified": "2025-12-30T12:00:00Z",
      "description": "Widget utilities",
      "keywords": ["ui"],
      "maintainers": ["example"]
    }
  ]
}
```

All three top-level fields are required. Use an ISO timestamp with timezone for `updatedAt` (the snapshot date) and optional `modified` (the publication date of the displayed version). An empty `packages` array is valid. Each package needs a unique, case-insensitive npm `name` and a `version` string for its current release. Optional `versions` contains available release strings. Supply keywords and maintainer usernames as arrays of strings. Unknown fields are ignored.

Search matches names, descriptions and keywords. Try `@example`, `scope:example`, `maintainer:example`, `~example`, `keywords:ui`, `version:1.0.0` or `@example/widget@1.0.0`. Version filters match the current release or a listed release. Results display the current release. Scope and user suggestions come from the inventory.

## Import a registry export

From a checkout with dependencies and Node.js 24, pipe newline-delimited JSON into the importer. Each line should contain one complete npm packument with a name, a latest tag and the matching manifest in `versions`. The importer reads standard input and makes no network requests.

```sh
node scripts/import-airgap-inventory.ts /inventory/catalog.json < packuments.ndjson
```

The destination directory must exist. The importer sets `updatedAt` to the import time, retains release names and search metadata, and omits contact emails, tarball URLs and manifests. It validates the whole export before renaming the completed file over the previous one. Empty input, invalid records or duplicate names fail the import. Ensure the server account can read the resulting file.

## Refresh and fallback

A configured inventory is authoritative for search. Search and health requests check for file changes. A failed refresh marks the previous snapshot `stale` and displays its date. A server with no valid snapshot reports `unavailable` and returns HTTP 503 on search. The last valid copy lives in memory and does not survive a restart. Package detail requests still use the registry.

With no inventory configured, search checks candidates from the bundled public index and exact names against the configured registry. It cannot enumerate other private packages or reliably search by maintainer. Public popularity only influences ranking. A positive lookup is cached for 24 hours and a 404 for five minutes. Other errors propagate. Protect the cache directory as registry data.

The v3 cache uses 65,536 shared slots per registry with at most 8 KiB each (512 MiB of data plus filesystem overhead). New answers reuse slots by name hash. A collision discards a cached answer and triggers a fresh lookup, never a match for a different name. Larger answers stay in memory only. Use a separate volume for each registry. Retire old cache directories after all replicas using them have stopped.

Each fallback request checks up to 60 uncached packages and examines up to 600 candidates. The server runs at most eight registry checks concurrently per process. `total` counts confirmed packages so far. When `catalog.continuation` is present, repeat the same query with that value as the `continuation` parameter and set `from` to the number of results already consumed. Continue even after an empty batch. The search page offers **Check more packages** until the scan finishes.
