# social-test

Minimal, dependency-free Node.js service used to bootstrap the **social-test CI/CD pipeline**
and its SOP Git sync. It exposes two pure functions that the rest of the platform can import:

| Export | Contract |
| --- | --- |
| `getHealthStatus()` | `{ service: "social-test", status: "ok", timestamp: "<ISO-8601 UTC>" }` |
| `formatPostSummary(title, author)` | `"<title> by <author>"` (trims input, falls back to `Unknown author`, throws `TypeError` on invalid input) |

## Requirements

- Node.js >= 20 (built-in test runner, native ESM). No `npm install` step — the package has
  **zero runtime and dev dependencies**.

## Run the tests

```bash
node --test          # same as: npm test
```

Expected result: all tests pass, exit code `0`.

Quick manual smoke check:

```bash
node --input-type=module -e "import { getHealthStatus, formatPostSummary } from './src/health.js'; console.log(getHealthStatus(), formatPostSummary('Hello world', 'Alice'));"
```

## Layout

```
.
├── .github/workflows/ci.yml        # GitHub Actions: node --test on push + pull_request
├── package.json                    # name=social-test, type=module, scripts.test=node --test
├── src/health.js                   # getHealthStatus(), formatPostSummary()
├── test/health.test.js             # node:test + node:assert/strict unit tests
├── sops/social-test-cicd-sop.md    # SOP: CI/CD pipeline & SOP Git sync
└── README.md
```

## CI

`.github/workflows/ci.yml` runs on every `push` and `pull_request` (and `workflow_dispatch`):

1. `actions/checkout` + `actions/setup-node` (Node 20.x and 22.x matrix).
2. Guard: all six required scaffold files must exist and be non-empty.
3. `npm test` → `node --test`.
4. Health-service smoke check (Node 22.x leg).

The workflow only needs `contents: read`; no secrets, no publishing, no external services.

## SOP

The operational runbook for this pipeline lives in
[`sops/social-test-cicd-sop.md`](sops/social-test-cicd-sop.md): scope, the three execution
steps (bootstrap → 0-token CI gate → commit/PR sync), gate rules, and verification commands
for the bound repository <https://github.com/nhatnam201104/social-test.git>.

## License

UNLICENSED — internal MSW Team Server project.
