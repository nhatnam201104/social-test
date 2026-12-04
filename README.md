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

---

## Monorepo & Local Development (Microservices Foundation)

This repository is organized as an `npm workspaces` monorepo (`packages/*`, `services/*`) while
preserving the zero-dependency root health baseline above.

### Workspace Layout

- `packages/common` (`@social/common`) — shared structured logger (`pino` with automatic redaction),
  standardized `AppError` / HTTP error envelope, liveness & readiness healthcheck helpers, and
  Zod-based configuration loader.
- `services/` — microservices added incrementally from Phase 1 onward.
- `infra/docker-compose.yml` — local PostgreSQL 16 (Database-per-Service: `auth_db`, `graph_db`,
  `post_db`, `interact_db` with isolated roles via `infra/postgres/init-dbs.sh`) and Redis 7.
- `.github/workflows/ci-workspaces.yml` — runs `lint`, `typecheck`, `build`, `test:all`,
  Docker Compose config validation, and `gitleaks` secret scanning on every push & PR.

### Local Setup

1. Copy the placeholder environment file (never commit `.env`):

   ```bash
   cp .env.example .env
   ```

2. Install dependencies and verify all workspaces:

   ```bash
   npm install
   npm run lint
   npm run typecheck
   npm run build
   npm run test:all
   ```

3. Start local PostgreSQL & Redis (and wait until healthy):

   ```bash
   npm run docker:up
   ```

4. Stop local infrastructure (add `:reset` to wipe volumes):

   ```bash
   npm run docker:down
   ```

5. Run local secret scan with `gitleaks` via Docker (no license required):

   ```bash
   docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.24.2 detect --source=/repo --verbose --redact
   ```

## Verify the Foundation

Đợt 0 (monorepo foundation) ships a single local gate that re-runs the foundation Finish
Conditions and exits non-zero on the first red step. Use it before opening a PR:

```bash
bash scripts/verify-foundation.sh     # or: npm run verify:foundation
docker compose -f infra/docker-compose.yml config -q
```

The script covers `npm ci` → `lint` → `typecheck` → `build` → `test:all`, the Docker Compose
config/runtime proof, the repository invariants (frozen foundation files, append-only docs,
scope guards) and `gitleaks`. Steps that cannot run locally (no Docker daemon, no `gitleaks`)
are reported as `SKIP` — the corresponding GitHub Actions jobs are authoritative for those.

Reference documents:

- [`docs/plan/phase-1-plan.md`](docs/plan/phase-1-plan.md) — the approved 8-đợt master plan
  (services & ports, database-per-service, the five locked decisions, technical debt).
- [`sops/social-test-delivery-sop.md`](sops/social-test-delivery-sop.md) — the 6-step delivery
  SOP (Plan → Duyệt → Implement → Gate 0-token → PR/Merge → Xác nhận) with the forbidden zone
  and the Release Manager merge gate.
