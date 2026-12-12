# Offline advisory snapshots

An air-gapped server can check resolved npm versions against a local JSON file.
Without a readable, valid snapshot, advisory coverage is **unknown**. Package
resolution and registry deprecation warnings still work. Neither dependency
analysis endpoint contacts OSV in air-gapped mode.

## Prepare and import a snapshot

Export a UTF-8 JSON file from a trusted advisory source. The following example
uses fictional data.

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-01-01T00:00:00Z",
  "packages": [
    {
      "name": "@sample/widget",
      "advisories": [
        {
          "id": "EXAMPLE-001",
          "range": ">=1.0.0 <1.2.3 || >=2.0.0 <2.0.1",
          "severity": "high",
          "summary": "Example advisory"
        }
      ]
    },
    { "name": "sample-helper", "advisories": [] }
  ]
}
```

- Use the source data's ISO timestamp for `updatedAt`. Future dates are invalid.
  After seven days the dashboard marks the data stale and still shows matches.
- List each covered package once. Include every known advisory for that package.
  An empty list explicitly records zero advisories. Omit a package if its
  coverage is unknown.
- Use one ID per package and combine affected ranges with `||`. Ranges use npm
  semver matching, including the usual prerelease exclusions. Use an explicit
  prerelease comparator to include prereleases. Severity is `critical`, `high`,
  `moderate`, `low`, or `unknown`. A plain-text `summary` and exact `fixedIn`
  version are optional. Omit `fixedIn` when fixes vary by release line.
- The file limit is 16 MiB. Each package can contain up to 100 advisories.
  IDs can contain letters, digits, dots, underscores and hyphens and must start
  with a letter or digit. IDs, ranges and summaries are limited to 100, 256 and
  500 characters respectively. Unknown fields or invalid entries invalidate
  the whole file.

Transfer the file through your approved offline process, verify its provenance
and mount it read-only outside the public directory. Set the server's
`NUXT_AIRGAP_ADVISORY_PATH` to its local path. No import service or network
access is required. To refresh it, atomically rename a complete replacement
into place. The dashboard checks for a changed file on each request. An
unreadable or invalid replacement shows as unavailable.

## Check coverage

Open `/airgap` and refresh the status. The registry ping can be unsupported or
anonymous. A readable cache means the server could perform a cache lookup.
Check a known local package to verify metadata access. A cached result can
outlive a registry outage. A registry that masks permission failures as HTTP
404 will appear to have missing packages.

The dashboard calls `GET /api/airgap/status` and `POST /api/airgap/coverage`.
The POST body accepts `packageName` and an optional `version` (exact version or
tag, default `latest`). The same check is available on package pages.
It walks runtime and optional dependencies, including npm aliases, up to 120
requests including the root, four at a time, and 12 dependency levels. A
partial scan is flagged. Each resolved version is expanded once. This checks
metadata availability only. It does not verify tarballs, lockfiles, peer or
development dependencies, or platform compatibility.

Review unresolved requests and unknown versions alongside any matches. A
missing version means metadata was available but the requested tag or range
could not be resolved. A zero match count applies only to the covered versions
in that snapshot.
