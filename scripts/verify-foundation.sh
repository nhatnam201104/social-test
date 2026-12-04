#!/usr/bin/env bash
#
# verify-foundation.sh — re-run the Đợt 0 (foundation) Finish Conditions locally.
#
# Finish Condition coverage:
#   FC1 — npm ci && npm run lint && npm run typecheck && npm run build && npm run test:all
#   FC2 — docker compose config (-q) + optional runtime proof (up -d --wait -> 4 DBs -> down -v)
#   FC3 — this script itself: repo invariants (frozen files, append-only docs, scope guards)
#   FC4 — gitleaks secret scan (history + working tree), SKIP when gitleaks is unavailable
#
# Contract:
#   * prints PASS / FAIL / SKIP for every individual check
#   * prints "=== SUMMARY: x passed, y failed, z skipped ===" and "RESULT: GREEN|RED"
#   * exits 0 only when failed == 0 (SKIP never fails the gate)
#   * never downloads anything and never needs a credential
#
# Two different git reference points are used on purpose:
#   BASELINE_REF — commit right BEFORE the foundation code landed; used for the four frozen
#                  files and for the "README.md is append-only" check.
#   BASE_REF     — the PR base branch (origin/main), used for the "package.json only adds lines"
#                  check. Comparing package.json against BASELINE_REF would report 21 1 because
#                  the foundation code already added keys there, so that would fail incorrectly.
#
# Usage:
#   bash scripts/verify-foundation.sh
#   npm run verify:foundation
#   BASELINE_REF=<sha> BASE_REF=<ref> bash scripts/verify-foundation.sh   # override the anchors
#
# Re-exec under bash when invoked as `sh scripts/verify-foundation.sh`. This MUST stay above the
# first bash-only construct (`set -o pipefail`, arrays): Dash executes incrementally, so it reaches
# this guard before it ever parses the lines below.
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

BASELINE_REF="${BASELINE_REF:-869e7449acc7b0d63749047e0bffb5b461ddde1e}"
BASE_REF="${BASE_REF:-origin/main}"
COMPOSE_FILE="infra/docker-compose.yml"

FROZEN_FILES=(
  "src/health.js"
  "test/health.test.js"
  ".github/workflows/ci.yml"
  "sops/social-test-cicd-sop.md"
)

REQUIRED_FILES=(
  "docs/plan/phase-1-plan.md"
  "sops/social-test-delivery-sop.md"
  "scripts/verify-foundation.sh"
  ".env.example"
)

SERVICE_DATABASES=(auth_db graph_db post_db interact_db)

CI_JOB_NAMES=(
  "Workspaces (Node"
  "Validate Docker Compose"
  "Secret Scan (gitleaks)"
  "Compose Runtime (PostgreSQL + Redis)"
)

PASS=0
FAIL=0
SKIP=0

pass() {
  PASS=$((PASS + 1))
  printf 'PASS  %s\n' "$1"
}

fail() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s\n' "$1"
  if [ -n "${2:-}" ]; then
    printf '      %s\n' "$2"
  fi
}

skip() {
  SKIP=$((SKIP + 1))
  printf 'SKIP  %s\n' "$1"
  if [ -n "${2:-}" ]; then
    printf '      %s\n' "$2"
  fi
}

section() {
  printf '\n--- %s ---\n' "$1"
}

# run_check <label> <command...> — PASS when the command exits 0, FAIL otherwise.
run_check() {
  local label="$1"
  shift
  local output
  output="$("$@" 2>&1)"
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    pass "$label"
  else
    fail "$label" "exit $rc: $(printf '%s' "$output" | tail -n 5 | tr '\n' ' ')"
  fi
  return 0
}

# ---------------------------------------------------------------- preconditions
section "Preconditions"

if [ ! -d "$REPO_ROOT/.git" ]; then
  fail "repository root detected" "$REPO_ROOT is not a git checkout"
  printf '\n=== SUMMARY: %d passed, %d failed, %d skipped ===\n' "$PASS" "$FAIL" "$SKIP"
  printf 'RESULT: RED\n'
  exit 1
fi
pass "repository root detected ($REPO_ROOT)"

cd "$REPO_ROOT" || {
  fail "enter repository root" "cannot cd into $REPO_ROOT"
  printf '\n=== SUMMARY: %d passed, %d failed, %d skipped ===\n' "$PASS" "$FAIL" "$SKIP"
  printf 'RESULT: RED\n'
  exit 1
}

if git rev-parse --verify --quiet "$BASELINE_REF^{commit}" >/dev/null; then
  pass "baseline ref resolves ($BASELINE_REF)"
else
  fail "baseline ref resolves" "git rev-parse $BASELINE_REF failed — pass BASELINE_REF=<sha> explicitly"
fi

BASE_REF_OK=0
if git rev-parse --verify --quiet "$BASE_REF^{commit}" >/dev/null; then
  pass "base ref resolves ($BASE_REF)"
  BASE_REF_OK=1
else
  skip "base ref resolves ($BASE_REF)" "not available (shallow clone?) — the package.json diff check will be skipped"
fi

# ---------------------------------------------------------------------------- FC1
section "FC1 — install, lint, typecheck, build, tests"

run_check "FC1/1 npm ci" npm ci
run_check "FC1/2 npm run lint" npm run lint
run_check "FC1/3 npm run typecheck" npm run typecheck
run_check "FC1/4 npm run build" npm run build
run_check "FC1/5 npm run test:all" npm run test:all

# ---------------------------------------------------------------------------- FC2
section "FC2 — Docker Compose (PostgreSQL + Redis)"

if ! command -v docker >/dev/null 2>&1; then
  skip "FC2/1 docker compose config -q" "docker CLI not installed — CI job 'Validate Docker Compose' is authoritative"
  skip "FC2/2 compose runtime (2 healthy + 4 databases + clean down)" "docker CLI not installed — CI job 'Compose Runtime (PostgreSQL + Redis)' is authoritative"
elif ! docker info >/dev/null 2>&1; then
  skip "FC2/1 docker compose config -q" "docker daemon unreachable — CI job 'Validate Docker Compose' is authoritative"
  skip "FC2/2 compose runtime (2 healthy + 4 databases + clean down)" "docker daemon unreachable — CI job 'Compose Runtime (PostgreSQL + Redis)' is authoritative"
else
  run_check "FC2/1 docker compose config -q" docker compose -f "$COMPOSE_FILE" config -q

  compose_up_ok=1
  if docker compose -f "$COMPOSE_FILE" up -d --wait >/dev/null 2>&1; then
    pass "FC2/2a docker compose up -d --wait"
  else
    compose_up_ok=0
    fail "FC2/2a docker compose up -d --wait" "containers did not become healthy in time"
  fi

  if [ "$compose_up_ok" -eq 1 ]; then
    health_ok=1
    for container in social-test-postgres social-test-redis; do
      status="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || echo "unknown")"
      if [ "$status" != "healthy" ]; then
        health_ok=0
        fail "FC2/2b $container reports healthy" "health status was '$status'"
      fi
    done
    if [ "$health_ok" -eq 1 ]; then
      pass "FC2/2b postgres and redis report healthy"
    fi

    databases="$(docker compose -f "$COMPOSE_FILE" exec -T postgres \
      sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT datname FROM pg_database"' 2>/dev/null)"
    missing=""
    for db in "${SERVICE_DATABASES[@]}"; do
      case "$databases" in
        *"$db"*) ;;
        *) missing="$missing $db" ;;
      esac
    done
    if [ -z "$missing" ]; then
      pass "FC2/2c PostgreSQL exposes auth_db, graph_db, post_db, interact_db"
    else
      fail "FC2/2c PostgreSQL exposes the four service databases" "missing:$missing"
    fi
  else
    skip "FC2/2b postgres and redis report healthy" "compose up failed"
    skip "FC2/2c PostgreSQL exposes the four service databases" "compose up failed"
    docker compose -f "$COMPOSE_FILE" logs --no-color --tail 100 2>/dev/null || true
  fi

  if docker compose -f "$COMPOSE_FILE" down -v >/dev/null 2>&1; then
    pass "FC2/2d docker compose down -v"
  else
    fail "FC2/2d docker compose down -v" "teardown returned non-zero"
  fi

  leftover="$(docker compose -f "$COMPOSE_FILE" ps -a -q 2>/dev/null)"
  if [ -z "$leftover" ]; then
    pass "FC2/2e no container left behind after down -v"
  else
    fail "FC2/2e no container left behind after down -v" "still running: $leftover"
  fi
fi

# ---------------------------------------------------------------------------- FC3
section "FC3 — repository invariants"

# The four frozen foundation files must be byte-identical to the baseline.
for frozen in "${FROZEN_FILES[@]}"; do
  if [ ! -f "$frozen" ]; then
    fail "FC3/frozen $frozen exists" "file is missing"
    continue
  fi
  if git diff --quiet "$BASELINE_REF" -- "$frozen" 2>/dev/null; then
    pass "FC3/frozen $frozen unchanged vs baseline"
  else
    fail "FC3/frozen $frozen unchanged vs baseline" "diff vs $BASELINE_REF is not empty"
  fi
done

# README.md may only gain lines: the deletion column of --numstat must stay 0.
if [ -f README.md ]; then
  readme_stat="$(git diff --numstat "$BASELINE_REF" -- README.md 2>/dev/null)"
  readme_deleted="$(printf '%s' "$readme_stat" | awk '{print $2}')"
  readme_deleted="${readme_deleted:-0}"
  if [ "$readme_deleted" = "0" ]; then
    pass "FC3/README.md is append-only (0 deleted lines)"
  else
    fail "FC3/README.md is append-only" "$readme_deleted deleted line(s) vs $BASELINE_REF"
  fi
else
  fail "FC3/README.md exists" "file is missing"
fi

# package.json keeps every baseline key/value; `scripts` may only gain keys and scripts.test
# must stay "node --test".
baseline_pkg="$(git show "$BASELINE_REF:package.json" 2>/dev/null)"
if [ -z "$baseline_pkg" ]; then
  fail "FC3/package.json semantics preserved" "cannot read package.json at $BASELINE_REF"
else
  pkg_report="$(
    BASELINE_PKG="$baseline_pkg" node -e '
      const fs = require("node:fs");
      const baseline = JSON.parse(process.env.BASELINE_PKG);
      let current;
      try {
        current = JSON.parse(fs.readFileSync("package.json", "utf8"));
      } catch (error) {
        console.log("current package.json is not valid JSON: " + error.message);
        process.exit(0);
      }
      const problems = [];
      const walk = (base, cur, path) => {
        if (Array.isArray(base)) {
          if (!Array.isArray(cur)) { problems.push(`${path} is no longer an array`); return; }
          const baseStr = JSON.stringify(base);
          const curStr = JSON.stringify(cur);
          if (!curStr.startsWith(baseStr.slice(0, -1))) {
            problems.push(`${path} no longer starts with the baseline entries`);
          }
          return;
        }
        if (base && typeof base === "object") {
          if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
            problems.push(`${path} is no longer an object`);
            return;
          }
          for (const key of Object.keys(base)) {
            if (!(key in cur)) { problems.push(`${path}.${key} was removed`); continue; }
            walk(base[key], cur[key], `${path}.${key}`);
          }
          return;
        }
        if (base !== cur) problems.push(`${path} changed`);
      };
      for (const key of Object.keys(baseline)) {
        if (!(key in current)) { problems.push(`top-level key "${key}" was removed`); continue; }
        if (key === "scripts") continue;
        walk(baseline[key], current[key], key);
      }
      if (!current.scripts || typeof current.scripts !== "object") {
        problems.push("scripts is missing");
      } else {
        for (const [name, value] of Object.entries(baseline.scripts ?? {})) {
          if (current.scripts[name] !== value) problems.push(`scripts.${name} changed`);
        }
      }
      if ((current.scripts ?? {}).test !== "node --test") {
        problems.push("scripts.test must stay \"node --test\"");
      }
      console.log(problems.length === 0 ? "OK" : problems.join("; "));
    ' 2>&1
  )"
  if [ "$pkg_report" = "OK" ]; then
    pass "FC3/package.json keeps baseline semantics and scripts.test"
  else
    fail "FC3/package.json keeps baseline semantics and scripts.test" "$pkg_report"
  fi
fi

# The foundation PR only ADDS one line to package.json. Measured against the PR base branch
# (origin/main), not against BASELINE_REF — see the header comment.
if [ "$BASE_REF_OK" -eq 1 ]; then
  pkg_numstat="$(git diff --numstat "$BASE_REF" -- package.json 2>/dev/null)"
  if [ -z "$pkg_numstat" ]; then
    pass "FC3/package.json adds no deletion vs $BASE_REF"
  else
    pkg_deleted="$(printf '%s' "$pkg_numstat" | awk '{print $2}')"
    if [ "${pkg_deleted:-0}" = "0" ]; then
      pass "FC3/package.json adds no deletion vs $BASE_REF"
    else
      fail "FC3/package.json adds no deletion vs $BASE_REF" "$pkg_deleted deleted line(s)"
    fi
  fi
else
  skip "FC3/package.json adds no deletion vs $BASE_REF" "base ref unavailable"
fi

# Required foundation deliverables must exist and be non-empty.
for required in "${REQUIRED_FILES[@]}"; do
  if [ -s "$required" ]; then
    pass "FC3/required $required present and non-empty"
  else
    fail "FC3/required $required present and non-empty" "missing or empty"
  fi
done

# The verify script itself must stay executable.
if [ -x "scripts/verify-foundation.sh" ]; then
  pass "FC3/scripts/verify-foundation.sh is executable"
else
  fail "FC3/scripts/verify-foundation.sh is executable" "not executable (chmod +x it)"
fi

# Compose must still declare the four service databases and redis.
if [ -f "$COMPOSE_FILE" ]; then
  compose_missing=""
  for db in "${SERVICE_DATABASES[@]}"; do
    grep -q "$db" "$COMPOSE_FILE" || compose_missing="$compose_missing $db"
  done
  grep -q "redis:" "$COMPOSE_FILE" || compose_missing="$compose_missing redis"
  if [ -z "$compose_missing" ]; then
    pass "FC3/$COMPOSE_FILE declares 4 databases + redis"
  else
    fail "FC3/$COMPOSE_FILE declares 4 databases + redis" "missing:$compose_missing"
  fi
else
  fail "FC3/$COMPOSE_FILE exists" "file is missing"
fi

# .env must never be tracked (repo is PUBLIC).
if git ls-files --error-unmatch .env >/dev/null 2>&1; then
  fail "FC3/.env is not tracked" ".env is tracked by git"
else
  pass "FC3/.env is not tracked"
fi

# CI job names are a contract: renaming or deleting an existing job is a regression.
CI_WORKFLOW=".github/workflows/ci-workspaces.yml"
if [ -f "$CI_WORKFLOW" ]; then
  jobs_missing=""
  for job_name in "${CI_JOB_NAMES[@]}"; do
    grep -Fq "$job_name" "$CI_WORKFLOW" || jobs_missing="$jobs_missing |$job_name|"
  done
  if [ -z "$jobs_missing" ]; then
    pass "FC3/$CI_WORKFLOW keeps all 4 job names"
  else
    fail "FC3/$CI_WORKFLOW keeps all 4 job names" "missing:$jobs_missing"
  fi
else
  fail "FC3/$CI_WORKFLOW exists" "file is missing"
fi

# ---------------------------------------------------------------------------- FC4
section "FC4 — secret scan (gitleaks)"

# Resolution order: $GITLEAKS_BIN override -> gitleaks on PATH -> SKIP.
gitleaks_cmd=""
if [ -n "${GITLEAKS_BIN:-}" ]; then
  if command -v "${GITLEAKS_BIN}" >/dev/null 2>&1; then
    gitleaks_cmd="$(command -v "${GITLEAKS_BIN}")"
  elif [ -x "${GITLEAKS_BIN}" ]; then
    gitleaks_cmd="${GITLEAKS_BIN}"
  fi
elif command -v gitleaks >/dev/null 2>&1; then
  gitleaks_cmd="$(command -v gitleaks)"
fi

if [ -z "$gitleaks_cmd" ]; then
  skip "FC4/1 gitleaks detect (git history)" "gitleaks not installed — CI job 'Secret Scan (gitleaks)' is authoritative"
  skip "FC4/2 gitleaks detect --no-git (working tree)" "gitleaks not installed — CI job 'Secret Scan (gitleaks)' is authoritative"
else
  if "$gitleaks_cmd" detect --source . --verbose --redact >/tmp/verify-foundation-gitleaks-git.log 2>&1; then
    pass "FC4/1 gitleaks detect (git history) found no leaks"
  else
    fail "FC4/1 gitleaks detect (git history)" "$(tail -n 5 /tmp/verify-foundation-gitleaks-git.log | tr '\n' ' ')"
  fi

  if "$gitleaks_cmd" detect --source . --no-git --verbose --redact >/tmp/verify-foundation-gitleaks-worktree.log 2>&1; then
    pass "FC4/2 gitleaks detect --no-git (working tree) found no leaks"
  else
    fail "FC4/2 gitleaks detect --no-git (working tree)" "$(tail -n 5 /tmp/verify-foundation-gitleaks-worktree.log | tr '\n' ' ')"
  fi
fi

# -------------------------------------------------------------------------- summary
printf '\n=== SUMMARY: %d passed, %d failed, %d skipped ===\n' "$PASS" "$FAIL" "$SKIP"

if [ "$FAIL" -gt 0 ]; then
  printf 'RESULT: RED\n'
  exit 1
fi

printf 'RESULT: GREEN\n'
exit 0
