# SOP — Social Test — CI/CD Pipeline & SOP Git Sync

| Field | Value |
| --- | --- |
| SOP ID | `social-test-cicd-sop` |
| Work item | `issue-1796358620319320533` (source: local, external ID: none) |
| Bound repository | <https://github.com/nhatnam201104/social-test.git> |
| Provider / host | GitHub / `github.com` |
| Base branch | `main` |
| Work branch | `feature/requirement-1-20261204-1130` |
| Workspace directory | `./social-test` (first-level checkout directory) |
| Runtime | Node.js >= 20 (native ESM, built-in `node:test`) |
| Dependencies | none (zero runtime + zero dev dependencies) |
| Owner | Social Test Builder (Tech Lead CI/CD Engineer) |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) |
| Status | Steps 1–3 complete: scaffold green locally, 0-token CI gate green, `main` pushed and CI green on GitHub |

---

## 1. Purpose and scope

This SOP defines how the `social-test` service is bootstrapped, verified and synced to GitHub.
It covers three execution steps:

| Step | Name | Owner node | Output |
| --- | --- | --- | --- |
| 1 | Repository bootstrap & scaffold | Social Test Builder | README, package.json, `src/health.js`, `test/health.test.js`, CI workflow, this SOP |
| 2 | 0-token CI Gate | CI Gate Script node | `node --test` exit `0` + all 6 required files present & non-empty |
| 3 | Commit & Git sync (push / PR) | Git Releaser node | Clean commit pushed to `main` (empty repo) or PR against `main` |

In scope: the minimal Node.js health service, its unit tests, the GitHub Actions CI workflow,
and the SOP documentation itself.

Out of scope: deployment, secret provisioning, package publishing, database or network access.
The service is intentionally pure so the pipeline can be verified with **zero credentials**
beyond the Git remote.

---

## 2. Required deliverables (the "6 required files")

The 0-token CI gate treats this list as the acceptance contract. Every file must exist and be
non-empty at the repository root of `./social-test`:

| # | Path | Purpose | Non-empty check |
| --- | --- | --- | --- |
| 1 | `README.md` | Overview, how to run tests and CI | contains `social-test`, `node --test` |
| 2 | `package.json` | `"name": "social-test"`, `"type": "module"`, `"test": "node --test"` | valid JSON |
| 3 | `src/health.js` | Exports `getHealthStatus()`, `formatPostSummary()` | exports both symbols |
| 4 | `test/health.test.js` | Real `node:test` + `node:assert/strict` assertions, no mocks | at least one `test`/`it` |
| 5 | `.github/workflows/ci.yml` | GitHub Actions running `node --test` on `push` + `pull_request` | valid YAML, has `on` + `jobs` |
| 6 | `sops/social-test-cicd-sop.md` | This SOP document | non-empty |

---

## 3. Step 1 — Repository bootstrap & scaffold

### 3.1 Preconditions

- The workspace is `/workspace`; the bound repository lives at `/workspace/social-test`.
- `origin` must resolve to `https://github.com/nhatnam201104/social-test.git`.
- Credentials are never written to disk or logged. When a token is needed, it is read into the
  process memory only:

```bash
printf 'protocol=https\nhost=github.com\n\n' | git credential fill
# -> protocol=..., host=..., username=<present>, password=<present, never echo>
```

### 3.2 Procedure

1. Verify the checkout and remote:

   ```bash
   cd social-test
   git status -sb
   git remote -v          # origin must be https://github.com/nhatnam201104/social-test.git
   git fetch origin
   ```

2. Create (or check out) the work branch from the frozen baseline `main`. Never push to
   `main` directly from the feature work branch:

   ```bash
   git checkout main
   git checkout -b feature/requirement-1-20261204-1130
   ```

3. Write the six deliverables listed in section 2. Keep them dependency-free:
   `src/health.js` uses only language built-ins, `test/health.test.js` uses only
   `node:test` and `node:assert/strict`.

4. Run the tests locally (see step 2.3) before handing over to the gate node.

5. **Do not push in step 1.** The working tree is handed to the 0-token CI Gate node, which
   verifies first and only then allows the sync step.

6. Optionally prove that write credentials work **without pushing**, using a dry-run that
   contacts the remote but creates nothing:

   ```bash
   cd social-test
   git push --dry-run origin HEAD:refs/heads/feature/requirement-1-20261204-1130
   git push --dry-run origin HEAD:refs/heads/main
   # Both must exit 0 and print:
   #   * [new branch]      HEAD -> <branch>      (repository is still empty)
   #   ! [rejected] ... non-fast-forward          (main already has history)
   ```

   A dry-run exit code of `0` confirms the HTTPS PAT has `Contents: write` on the bound repo.
   It performs no Git write, so it is safe inside Step 1 / Step 2.

### 3.3 Public API contract (`src/health.js`)

```js
getHealthStatus()                    // { service: "social-test", status: "ok", timestamp: "<ISO-8601 UTC>" }
formatPostSummary(title, author)     // "<title> by <author>"
```

Rules enforced by the implementation and covered by tests:

- `getHealthStatus()` always returns exactly the three keys `service`, `status`, `timestamp`;
  `service === "social-test"`, `status === "ok"`, `timestamp` is a fresh `new Date().toISOString()`.
- Each call returns a new object (mutation of a previous result cannot affect the next call).
- `formatPostSummary` trims both arguments.
- A missing, `null` or blank author falls back to `Unknown author`.
- A non-string / empty / whitespace-only `title` throws `TypeError`.
- A non-string, non-null `author` throws `TypeError`.
- Unicode titles and authors are preserved verbatim.

---

## 4. Step 2 — 0-token CI Gate

The gate is credential-free: it only runs Node.js locally and inspects the working tree. It must
be green before any Git write operation.

### 4.1 Gate: unit tests

```bash
cd social-test
node --test        # equivalently: npm test
```

**Pass condition:** exit code `0` and the TAP summary reports `# fail 0`.

### 4.2 Gate: required files present & non-empty

```bash
cd social-test
for f in README.md package.json src/health.js test/health.test.js \
         .github/workflows/ci.yml sops/social-test-cicd-sop.md; do
  if [ ! -s "$f" ]; then echo "MISSING/EMPTY: $f"; exit 1; fi
  echo "OK $f"
done
```

**Pass condition:** exit code `0`, all six `OK` lines printed.

### 4.3 Gate: contract smoke check

```bash
cd social-test
node --input-type=module -e "
  import assert from 'node:assert/strict';
  import { getHealthStatus, formatPostSummary } from './src/health.js';
  const h = getHealthStatus();
  assert.equal(h.service, 'social-test');
  assert.equal(h.status, 'ok');
  assert.ok(!Number.isNaN(Date.parse(h.timestamp)));
  assert.equal(formatPostSummary('Hello world', 'Alice'), 'Hello world by Alice');
  assert.equal(formatPostSummary('Hello world', ''), 'Hello world by Unknown author');
  console.log('contract OK');
"
```

**Pass condition:** prints `contract OK` and exits `0`.

### 4.4 Gate rules (all must hold)

| Rule | Threshold | On failure |
| --- | --- | --- |
| `node --test` exit code | `0` | Gate fails, route back to Step 1 |
| Failing tests | `0` | Gate fails, route back to Step 1 |
| Required files (#1–#6) | all present and non-empty | Gate fails, route back to Step 1 |
| `package.json` contract | `name=social-test`, `type=module`, `scripts.test=node --test` | Gate fails, route back to Step 1 |
| External network / npm registry calls | `0` (must not be required) | Gate fails, scaffold must stay dependency-free |
| Secrets in the tree | `0` (no tokens, no `.env`, no credentials) | Gate fails, remove and re-run |
| Hidden git writes in the gate | `0` (gate must not push) | Gate fails |

---

## 5. Step 3 — Commit & Git sync

Executed only after the Step-2 gate is green.

1. Stage exactly the intended files:

   ```bash
   cd social-test
   git add README.md package.json src/health.js test/health.test.js \
           .github/workflows/ci.yml sops/social-test-cicd-sop.md
   git status --short
   ```

2. Commit with a conventional, descriptive message:

   ```bash
   git commit -m "feat: bootstrap social-test CI/CD pipeline, health service, tests and SOP"
   ```

3. Push according to the remote state:

   - **Remote `main` empty / absent features:** push the baseline and the work branch, then
     fast-forward `main`:

     ```bash
     git push -u origin feature/requirement-1-20261204-1130
     git push origin HEAD:main      # only when the remote main is empty/unset
     ```

   - **Remote `main` already exists with history:** push the work branch and open a pull
     request targeting `main`:

     ```bash
     git push -u origin feature/requirement-1-20261204-1130
     # open a PR: base=main  head=feature/requirement-1-20261204-1130
     ```

4. Verify the sync:

   ```bash
   git ls-remote --heads origin
   git log --oneline -3
   git status -sb           # working tree clean, branch in sync
   ```

The target remote is always <https://github.com/nhatnam201104/social-test.git>; `origin` must
point there and must never be replaced with a fork or a mirror.

### 5.1 Handoff contract (Step 1 → Step 2 → Step 3)

| Handoff | Producer | Consumer | Guarantee |
| --- | --- | --- | --- |
| Working tree | Social Test Builder (Step 1) | CI Gate Script (Step 2) | Branch `feature/requirement-1-20261204-1130` (baseline `main` @ `a7e9516`, scaffold commit `80dda8e`), clean tree, 6 files, `node --test` exit `0` |
| Green gate | CI Gate Script (Step 2) | Git Releaser (Step 3) | `node --test` exit `0`, `# fail 0`, all 6 files non-empty |
| Push | Git Releaser (Step 3) | GitHub remote | Pushed: remote went from **0 branches** to `main` @ the verified tree (see §5.3) |

**Ownership rule:** Step 1 never pushes. The 0-token CI Gate never pushes. Only the Git Releaser
step performs the write, and only after the gate is green. This keeps every credential-bearing
operation in a single, auditable node.

### 5.2 Verified state at handoff (2026-12-04, Asia/Ho_Chi_Minh)

| Verification | Command | Result |
| --- | --- | --- |
| Remote identity | `git remote get-url origin` | `https://github.com/nhatnam201104/social-test.git` |
| Remote branches | `git ls-remote --heads origin` | *(empty — 0 branches, repository is brand new)* |
| Local branches | `git branch` | `main`, `feature/requirement-1-20261204-1130` |
| Working tree | `git status --short` | clean |
| Unit tests | `node --test` | exit `0` — `# tests 13`, `# pass 13`, `# fail 0` |
| Required files | non-empty loop (§4.2) | 6/6 `OK` |
| Package contract | `node -p` (§6) | `social-test|module|node --test` |
| External deps | `package.json` | no `dependencies`, no `devDependencies` |
| Secrets in tree | regex scan | none (only a redacted example in this SOP) |
| Write credential | `git push --dry-run origin HEAD:refs/heads/main` | exit `0` → `* [new branch]` (PAT has `Contents: write`) |

### 5.3 Release result (Step 3 executed, 2026-12-04, Asia/Ho_Chi_Minh)

Because Step 2.1 showed **0 remote branches**, the empty-repository path of §5 step 3 was taken:
local `main` was fast-forwarded onto the verified work branch and pushed directly.

| Verification | Command | Result |
| --- | --- | --- |
| Push | `git push -u origin main` | exit `0` — `* [new branch] main -> main` |
| Remote branches | `git ls-remote --heads origin` | `refs/heads/main` only |
| Remote head | `git ls-remote --heads origin main` | matches local `HEAD` |
| Working tree | `git status` | `nothing to commit, working tree clean` |
| Upstream tracking | `git status -sb` | `## main...origin/main` (in sync) |
| Required files on GitHub | Contents API `GET /repos/nhatnam201104/social-test/contents/<path>?ref=main` | HTTP `200` for all 6 paths, byte sizes identical to local |
| CI on the released SHA | GitHub Actions → **CI** workflow | `completed / success`; both `Unit tests (node --test) (20.x)` and `(22.x)` legs green |

The released tree is the commit that the **CI** workflow run `47268898362`
(<https://github.com/nhatnam201104/social-test/actions/runs/47268898362>) executed against.
That run ID — not a hard-coded SHA — is the stable release identifier, because later
documentation-only commits legitimately move the head of `main`. Resolve the current head with
`git -C social-test rev-parse HEAD` instead of pinning a SHA in this document.


---

## 6. Verification command reference

| Check | Command | Expected |
| --- | --- | --- |
| Remote identity | `git -C social-test remote get-url origin` | `https://github.com/nhatnam201104/social-test.git` |
| Current branch | `git -C social-test rev-parse --abbrev-ref HEAD` | `main` (post-release; work branch `feature/requirement-1-20261204-1130` before the push) |
| Working tree | `git -C social-test status --short` | clean after commit |
| Tests | `cd social-test && node --test` | exit `0`, `# fail 0` |
| Required files | loop from section 4.2 | six `OK` lines |
| Package contract | `node -p "const p=require('./social-test/package.json'); [p.name,p.type,p.scripts.test].join('|')"` | `social-test|module|node --test` |
| CI workflow parses | `node -e "process.stdout.write(require('fs').readFileSync('social-test/.github/workflows/ci.yml','utf8').length + '\n')"` | a positive byte count |
| Remote branches | `git -C social-test ls-remote --heads origin` | lists the pushed branch |
| CI result | GitHub → Actions → **CI** workflow for the pushed SHA | green (Node 20.x + 22.x legs) |

---

## 7. Failure handling and escalation

| Symptom | Diagnosis | Action |
| --- | --- | --- |
| `node --test` non-zero | Logic or assertion regression in `src/health.js` / tests | Fix only the failing item, re-run step 2.1 |
| Missing/empty deliverable | Step 1 not completed | Re-create the file, re-run step 2.2 |
| `remote: Permission ... denied` / HTTP 403 | Git token invalid, expired, or lacking repo permission | Stop; the responsible person must set a valid HTTPS token for host `github.com` in *Personal settings → Git access tokens* and confirm repo permission. Never reuse credentials from another host |
| `origin` mismatch | Wrong checkout or remote | Restore `origin` to `https://github.com/nhatnam201104/social-test.git`; never push to a different remote |
| CI red on GitHub only | Matrix-only issue (e.g. Node 20 vs 22) | Reproduce with the same Node major locally (`node --test`), fix, push again |
| Secret detected in diff | Token/credential accidentally staged | Remove from the file, amend the commit, rotate the token |

**Hard stops:** never force-push `main`, never rewrite published history, never commit
credentials, and never bypass a red gate.

---

## 8. Change log

| Date (Asia/Ho_Chi_Minh) | Change | Author |
| --- | --- | --- |
| 2026-12-04 11:30 +07:00 | Initial SOP: bootstrap, 0-token CI gate and Git sync for `nhatnam201104/social-test` | Social Test Builder |
| 2026-12-04 11:42 +07:00 | Clarified node ownership (Git Releaser performs the push, not the gate); added §3.2.6 credential dry-run, §5.1 handoff contract and §5.2 verified handoff state | Social Test Builder |
| 2026-12-04 11:46 +07:00 | Step 3 executed: `main` pushed to GitHub, all 6 files verified live via the Contents API, CI run `47268898362` green on Node 20.x + 22.x; added §5.3 release result and updated status | Git Releaser |
