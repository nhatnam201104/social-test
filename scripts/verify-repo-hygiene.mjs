#!/usr/bin/env node
/**
 * verify-repo-hygiene.mjs — 0-dependency architecture/security hygiene gate.
 *
 * Scope (Đợt song song #2):
 *   1. ADR suite  — `docs/adr/README.md` + ADR-0001..0004 must exist, be non-empty,
 *                   expose the four mandatory sections (Status / Context / Decision /
 *                   Consequences) and every relative link in the ADR index must resolve.
 *   2. Runbooks   — the two files under `docs/runbooks/` must exist, be non-empty and
 *                   agree 100% with `infra/docker-compose.yml`: the four database/user
 *                   pairs plus the infrastructure ports are parsed from the compose file
 *                   at run time (never hardcoded), while the five Phase-1 service ports
 *                   (3000-3004) are asserted against the constants below, which mirror
 *                   `docs/plan/phase-1-plan.md` §2 and `.env.example`.
 *   3. Security   — no real `.env` file is tracked (only the allow-listed templates),
 *                   `.gitignore` keeps ignoring `.env`, and no real secret / private key
 *                   material appears in the repository text files.
 *
 * Design rules:
 *   - Pure Node ESM (>= 20), zero external dependencies, no network access.
 *   - Every check is exported as a pure function taking strings / plain maps, so the unit
 *     tests in `test/repo-hygiene.test.js` can exercise positive AND negative cases fully
 *     in memory (no `/tmp` directory, no git, no docker).
 *   - Secret patterns are assembled from concatenated fragments at run time so that this
 *     script never embeds a literal credential-shaped string (`gitleaks` stays green).
 *   - `git ls-files` is only invoked when a `.git` directory exists; otherwise the
 *     filesystem walk is used as a fail-safe fallback.
 *
 * Usage:
 *   node scripts/verify-repo-hygiene.mjs
 *   node scripts/verify-repo-hygiene.mjs --quiet
 *
 * Contract: prints PASS/FAIL per check, then `HYGIENE: PASS|FAIL`; exits 0 only when
 * every check passed (exit 1 otherwise). Nothing is ever written to disk.
 */

/* global console, process -- Node built-ins; this file is outside the ESLint `packages services` scope. */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { posix, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// --------------------------------------------------------------------------- constants

export const ADR_INDEX_PATH = 'docs/adr/README.md';

export const ADR_ENTRIES = [
  {
    id: 'ADR-0001',
    path: 'docs/adr/0001-database-per-service-postgres.md',
    title: 'Database-per-Service trên PostgreSQL',
  },
  {
    id: 'ADR-0002',
    path: 'docs/adr/0002-gateway-jwt-and-trusted-headers.md',
    title: 'Xác thực JWT và header tin cậy tại api-gateway',
  },
  {
    id: 'ADR-0003',
    path: 'docs/adr/0003-redis-rate-limit-and-streams.md',
    title: 'Redis cho rate limit và Redis Streams làm event bus',
  },
  {
    id: 'ADR-0004',
    path: 'docs/adr/0004-public-repo-security-and-redaction.md',
    title: 'Chính sách bảo mật cho repo PUBLIC và redaction log',
  },
];

/** Headings are English on purpose so the gate stays machine-checkable (Q4-A). */
export const REQUIRED_ADR_SECTIONS = ['Status', 'Context', 'Decision', 'Consequences'];

export const ADR_REQUIRED_STATUS = 'Accepted';

export const RUNBOOK_REQUIREMENTS = [
  {
    path: 'docs/runbooks/local-dev-and-incident-playbook.md',
    name: 'Local dev & incident playbook',
    minChars: 1000,
    requiresServicePorts: true,
    requiresServiceNames: true,
    requiresDatabases: true,
    requiresInfraPorts: true,
    extraTokens: [],
  },
  {
    path: 'docs/runbooks/observability-and-slo.md',
    name: 'Observability & SLO',
    minChars: 1000,
    requiresServicePorts: true,
    requiresServiceNames: true,
    requiresDatabases: false,
    requiresInfraPorts: false,
    extraTokens: [
      'requestId',
      'service',
      'level',
      'msg',
      'redact',
      'password',
      'passwordHash',
      'authorization',
      'cookie',
      'token',
      'refreshToken',
      'secret',
      'SLO',
      'SLI',
      'p95',
      '429',
      'availability',
      '/health',
      '/ready',
    ],
  },
];

/**
 * Phase-1 service ports. These are intentionally NOT read from `infra/docker-compose.yml`
 * (compose only publishes the infrastructure ports) — they mirror
 * `docs/plan/phase-1-plan.md` §2 and `.env.example` (`API_GATEWAY_PORT` .. `INTERACT_SERVICE_PORT`).
 */
export const SERVICE_PORTS = [
  { service: 'api-gateway', port: 3000, node: 'API_GATEWAY_PORT' },
  { service: 'auth-user-service', port: 3001, node: 'AUTH_SERVICE_PORT' },
  { service: 'social-graph-service', port: 3002, node: 'GRAPH_SERVICE_PORT' },
  { service: 'post-feed-service', port: 3003, node: 'POST_SERVICE_PORT' },
  { service: 'interaction-service', port: 3004, node: 'INTERACT_SERVICE_PORT' },
];

export const COMPOSE_PATH = 'infra/docker-compose.yml';

export const GITIGNORE_PATH = '.gitignore';

/** Templates that are allowed to live in the repository (placeholders only). */
export const ENV_FILE_ALLOWLIST = ['.env.example', '.env.sample', '.env.template'];

/** Directories skipped by the repository walk (Q3-A). */
export const SCAN_IGNORED_DIRECTORIES = [
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  'coverage',
];

const SCANNABLE_EXTENSIONS = [
  '.md',
  '.mjs',
  '.cjs',
  '.js',
  '.ts',
  '.tsx',
  '.json',
  '.yml',
  '.yaml',
  '.sh',
  '.txt',
  '.env',
  '.example',
];

const MAX_SCAN_BYTES = 512 * 1024;

export const ADR_MIN_CHARS = 500;

/** Five dashes, assembled at run time so no key marker is written literally. */
const DASH5 = '-'.repeat(5);

const PRIVATE_KEY_BLOCK = new RegExp(
  `${DASH5}BEGIN[ A-Z0-9_-]{0,60}PRIVATE KEY(${DASH5}| BLOCK${DASH5})`,
);

/**
 * Credential-shaped patterns. Each fragment is concatenated at run time so this file
 * itself contains no literal credential marker (keeps `gitleaks detect` green).
 */
export const SECRET_PATTERNS = [
  { id: 'private-key-block', regex: PRIVATE_KEY_BLOCK },
  {
    id: 'aws-access-key-id',
    regex: new RegExp(['AK', 'IA[0-9A-Z]{16}'].join('')),
  },
  {
    id: 'github-token',
    regex: new RegExp(['g', 'hp_[A-Za-z0-9]{36}'].join('')),
  },
  {
    id: 'slack-token',
    regex: new RegExp(['xo', 'x[baprs]-[A-Za-z0-9-]{10,}'].join('')),
  },
  {
    id: 'openai-style-key',
    regex: new RegExp(['s', 'k-[A-Za-z0-9]{20,}'].join('')),
  },
  {
    id: 'jwt-value',
    regex: new RegExp(
      ['e', 'yJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}'].join(''),
    ),
  },
  {
    // The captured value must start with an alphanumeric character so that shell/Docker
    // default-value syntax (`${VAR:-local_dev_pass}`) or YAML padding never matches.
    id: 'secret-assignment',
    regex: new RegExp(
      '(?:password|passwd|secret|api_?key|token|access_?key)\\s*[:=]\\s*["\']?' +
        '([A-Za-z0-9+][A-Za-z0-9+/=_-]{23,})',
      'gi',
    ),
    valueGroup: 1,
  },
];

/** Placeholder values that must never be reported by the `secret-assignment` pattern. */
const PLACEHOLDER_VALUE = /^(?:local_dev|change-me|change_me|placeholder|example|redacted|your|\$|<)/i;

// ------------------------------------------------------------------------ small helpers

export function toPosixPath(value) {
  return value.split(sep).join('/');
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact token match: `5432` must not match inside `15432`, `auth_db` not inside `xauth_db`. */
export function containsToken(haystack, token) {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(String(token))}(?![A-Za-z0-9_])`).test(haystack);
}

function stripFencedCode(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
}

function stripInlineCode(markdown) {
  return markdown.replace(/`[^`\n]*`/g, '');
}

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;

/**
 * Split a markdown document into a map of `lowercased heading -> { title, level, body }`.
 * A section body runs until the next heading of the same or a higher level.
 */
export function extractSections(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const headings = [];
  let inFence = false;

  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) {
      return;
    }
    const match = HEADING_RE.exec(line);
    if (match) {
      headings.push({
        level: match[1].length,
        title: match[2].replace(/#+\s*$/, '').trim(),
        line: index,
      });
    }
  });

  const sections = new Map();
  headings.forEach((heading, position) => {
    const next = headings
      .slice(position + 1)
      .find((candidate) => candidate.level <= heading.level);
    const endLine = next ? next.line : lines.length;
    const body = lines.slice(heading.line + 1, endLine).join('\n').trim();
    const key = heading.title.toLowerCase();
    if (!sections.has(key)) {
      sections.set(key, { title: heading.title, level: heading.level, body, line: heading.line });
    }
  });

  return sections;
}

/** Return the required sections that are missing or carry an empty body. */
export function missingRequiredSections(markdown, requiredSections = REQUIRED_ADR_SECTIONS) {
  const sections = extractSections(markdown);
  const missing = [];

  for (const required of requiredSections) {
    const section = sections.get(required.toLowerCase());
    if (!section) {
      missing.push(required);
      continue;
    }
    const body = section.body.replace(/<!--[\s\S]*?-->/g, '').trim();
    if (body.length === 0) {
      missing.push(`${required} (empty body)`);
    }
  }

  return missing;
}

/** Collect relative markdown link targets (absolute URLs and pure anchors are skipped). */
export function extractRelativeLinks(markdown) {
  const withoutCode = stripInlineCode(stripFencedCode(String(markdown ?? '')));
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;

  while ((match = linkRe.exec(withoutCode)) !== null) {
    const target = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || target.startsWith('#')) {
      continue;
    }
    links.push(target);
  }

  return links;
}

/** Resolve a markdown link target to a repository-relative posix path. */
export function resolveRelativeLink(fromPath, target) {
  const [pathPart] = String(target).split('#');
  const normalized = posix.normalize(posix.join(posix.dirname(fromPath), pathPart));
  return normalized.replace(/^\.\//, '');
}

// --------------------------------------------------------------------------- ADR suite

/**
 * @param {object} options
 * @param {Record<string, string>} options.contents repo-relative path -> file content
 * @param {Iterable<string>} [options.existingPaths] repo-relative paths that exist
 */
export function checkAdrSuite({
  contents,
  existingPaths,
  entries = ADR_ENTRIES,
  requiredSections = REQUIRED_ADR_SECTIONS,
  minimumChars = ADR_MIN_CHARS,
  indexContent,
} = {}) {
  const failures = [];
  const files = contents ?? {};
  const existing = new Set(existingPaths ?? Object.keys(files));

  const index = indexContent ?? files[ADR_INDEX_PATH] ?? '';
  if (index.trim().length === 0) {
    failures.push(`${ADR_INDEX_PATH}: missing or empty ADR index`);
  } else {
    for (const entry of entries) {
      if (!containsToken(index, entry.id)) {
        failures.push(`${ADR_INDEX_PATH}: index does not reference ${entry.id}`);
      }
      const linksToEntry = extractRelativeLinks(index).some(
        (target) => resolveRelativeLink(ADR_INDEX_PATH, target) === entry.path,
      );
      if (!linksToEntry) {
        failures.push(`${ADR_INDEX_PATH}: missing relative link to ${entry.path}`);
      }
    }

    for (const target of extractRelativeLinks(index)) {
      const resolved = resolveRelativeLink(ADR_INDEX_PATH, target);
      if (!existing.has(resolved)) {
        failures.push(`${ADR_INDEX_PATH}: broken relative link "${target}" -> ${resolved}`);
      }
    }
  }

  for (const entry of entries) {
    const content = files[entry.path];
    if (typeof content !== 'string' || content.trim().length === 0) {
      failures.push(`${entry.path}: ADR file is missing or empty`);
      continue;
    }
    if (content.trim().length < minimumChars) {
      failures.push(`${entry.path}: ADR is shorter than ${minimumChars} characters`);
    }
    if (!containsToken(content, entry.id)) {
      failures.push(`${entry.path}: ADR does not declare its identifier ${entry.id}`);
    }

    const missing = missingRequiredSections(content, requiredSections);
    for (const section of missing) {
      failures.push(`${entry.path}: missing required section "${section}"`);
    }

    const statusSection = extractSections(content).get('status');
    if (statusSection && !containsToken(statusSection.body, ADR_REQUIRED_STATUS)) {
      failures.push(`${entry.path}: Status must be "${ADR_REQUIRED_STATUS}"`);
    }
  }

  return { ok: failures.length === 0, failures };
}

// ----------------------------------------------------------------------- compose parser

/**
 * Parse `infra/docker-compose.yml` (default env values only) into the infrastructure
 * contract: the database/user pairs and the published infrastructure ports.
 */
export function parseComposeContract(composeContent) {
  const text = String(composeContent ?? '');
  const defaults = new Map();
  const defaultRe = /^\s*([A-Z][A-Z0-9_]*):\s*\$\{\1:-([^}]*)\}\s*$/gm;
  let match;

  while ((match = defaultRe.exec(text)) !== null) {
    defaults.set(match[1], match[2]);
  }

  const databases = [];
  for (const [key, value] of defaults) {
    if (!key.endsWith('_DB_NAME')) {
      continue;
    }
    const prefix = key.slice(0, -'_DB_NAME'.length);
    const user = defaults.get(`${prefix}_DB_USER`);
    if (typeof user === 'string' && user.length > 0 && value.length > 0) {
      databases.push({ prefix, name: value, user });
    }
  }

  const ports = {};
  const portRe = /^\s*-\s*"\$\{([A-Z][A-Z0-9_]*)_PORT:-(\d+)\}:(\d+)"/gm;
  while ((match = portRe.exec(text)) !== null) {
    ports[match[1]] = Number(match[2]);
  }

  return { defaults, databases, ports };
}

// ------------------------------------------------------------------------- runbook suite

function collectTokens(content, regex) {
  const found = new Set();
  let match;
  const matcher = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  while ((match = matcher.exec(content)) !== null) {
    found.add(match[0]);
    if (match[0].length === 0) {
      matcher.lastIndex += 1;
    }
  }
  return found;
}

/**
 * @param {object} options
 * @param {Record<string, string>} options.contents runbook path -> content
 * @param {string} options.composeContent raw `infra/docker-compose.yml`
 * @param {Array} [options.requirements]
 * @param {Array} [options.servicePorts]
 */
export function checkRunbookDocuments({
  contents,
  composeContent,
  requirements = RUNBOOK_REQUIREMENTS,
  servicePorts = SERVICE_PORTS,
} = {}) {
  const failures = [];
  const files = contents ?? {};
  const contract = parseComposeContract(composeContent);

  if (contract.databases.length === 0) {
    failures.push(
      `${COMPOSE_PATH}: cannot parse any "<PREFIX>_DB_NAME/<PREFIX>_DB_USER" default pair`,
    );
  }
  if (Object.keys(contract.ports).length === 0) {
    failures.push(`${COMPOSE_PATH}: cannot parse any "<NAME>_PORT" published port`);
  }

  const databaseNames = contract.databases.map((entry) => entry.name);
  const databaseUsers = contract.databases.map((entry) => entry.user);

  for (const requirement of requirements) {
    const content = files[requirement.path];
    const label = requirement.name ? `${requirement.name} (${requirement.path})` : requirement.path;

    if (typeof content !== 'string' || content.trim().length === 0) {
      failures.push(`${label}: runbook is missing or empty`);
      continue;
    }
    if (content.trim().length < requirement.minChars) {
      failures.push(`${label}: runbook is shorter than ${requirement.minChars} characters`);
    }

    if (requirement.requiresDatabases) {
      for (const name of databaseNames) {
        if (!containsToken(content, name)) {
          failures.push(`${label}: missing database "${name}" declared by ${COMPOSE_PATH}`);
        }
      }
      for (const user of databaseUsers) {
        if (!containsToken(content, user)) {
          failures.push(`${label}: missing database role "${user}" declared by ${COMPOSE_PATH}`);
        }
      }

      const strayDatabases = [...collectTokens(content, /\b[a-z][a-z0-9]*_db\b/g)].filter(
        (token) => !databaseNames.includes(token),
      );
      for (const stray of strayDatabases) {
        failures.push(`${label}: database "${stray}" does not exist in ${COMPOSE_PATH}`);
      }

      const strayUsers = [...collectTokens(content, /\b[a-z][a-z0-9]*_svc\b/g)].filter(
        (token) => !databaseUsers.includes(token),
      );
      for (const stray of strayUsers) {
        failures.push(`${label}: database role "${stray}" does not exist in ${COMPOSE_PATH}`);
      }
    }

    if (requirement.requiresInfraPorts) {
      for (const [name, port] of Object.entries(contract.ports)) {
        if (!containsToken(content, port)) {
          failures.push(`${label}: missing infrastructure port ${port} (${name}_PORT)`);
        }
      }
    }

    if (requirement.requiresServicePorts) {
      for (const entry of servicePorts) {
        if (!containsToken(content, entry.port)) {
          failures.push(`${label}: missing service port ${entry.port} (${entry.service})`);
        }
      }
    }

    if (requirement.requiresServiceNames) {
      for (const entry of servicePorts) {
        if (!containsToken(content, entry.service)) {
          failures.push(`${label}: missing service name "${entry.service}"`);
        }
      }
    }

    for (const token of requirement.extraTokens ?? []) {
      if (!containsToken(content, token)) {
        failures.push(`${label}: missing required token "${token}"`);
      }
    }
  }

  return { ok: failures.length === 0, failures, contract };
}

// ------------------------------------------------------------------------ secret hygiene

function lineNumberAt(text, index) {
  let line = 1;
  for (let position = 0; position < index; position += 1) {
    if (text[position] === '\n') {
      line += 1;
    }
  }
  return line;
}

/**
 * Find credential-shaped material in a single file. The matched value is never echoed:
 * only the pattern id and the line number are reported (log redaction discipline).
 */
export function findSecretMatches(text, filePath = '<memory>') {
  const content = String(text ?? '');
  const findings = [];

  for (const pattern of SECRET_PATTERNS) {
    const matcher = new RegExp(
      pattern.regex.source,
      pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`,
    );
    let match;
    while ((match = matcher.exec(content)) !== null) {
      if (match[0].length === 0) {
        matcher.lastIndex += 1;
        continue;
      }
      if (pattern.valueGroup) {
        const value = match[pattern.valueGroup] ?? '';
        if (value.length === 0 || PLACEHOLDER_VALUE.test(value)) {
          continue;
        }
      }
      findings.push({
        path: filePath,
        pattern: pattern.id,
        line: lineNumberAt(content, match.index),
      });
    }
  }

  return findings;
}

/** @param {{contents: Record<string, string>}} options repo-relative path -> content */
export function checkSecretHygiene({ contents } = {}) {
  const failures = [];
  for (const [path, content] of Object.entries(contents ?? {})) {
    for (const finding of findSecretMatches(content, path)) {
      failures.push(`${finding.path}:${finding.line}: credential-shaped value (${finding.pattern})`);
    }
  }
  return { ok: failures.length === 0, failures };
}

const ENV_FILE_NAME = /^\.env(\..+)?$/;

/** True when a repository path is a real environment file (templates allow-listed). */
export function isRealEnvFile(repoPath) {
  const base = posix.basename(toPosixPath(repoPath));
  if (!ENV_FILE_NAME.test(base)) {
    return false;
  }
  return !ENV_FILE_ALLOWLIST.includes(base);
}

/**
 * @param {object} options
 * @param {string[]|null} [options.trackedFiles] `git ls-files` output, null when no git
 * @param {string[]} [options.worktreeFiles] filesystem walk fallback
 * @param {string} [options.gitignoreContent]
 */
export function checkEnvHygiene({ trackedFiles, worktreeFiles, gitignoreContent } = {}) {
  const failures = [];
  const scoped = Array.isArray(trackedFiles) ? trackedFiles : (worktreeFiles ?? []);
  const scopeLabel = Array.isArray(trackedFiles) ? 'tracked' : 'present in the working tree';

  for (const path of scoped) {
    if (isRealEnvFile(path)) {
      failures.push(`${path}: real environment file is ${scopeLabel} (only templates are allowed)`);
    }
  }

  const gitignore = String(gitignoreContent ?? '');
  if (gitignore.trim().length === 0) {
    failures.push(`${GITIGNORE_PATH}: missing or empty`);
    return { ok: false, failures };
  }

  const rules = gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  const ignoresEnv = rules.some((rule) => ['.env', '/.env', '.env*', '*/.env'].includes(rule));
  if (!ignoresEnv) {
    failures.push(`${GITIGNORE_PATH}: no rule ignoring ".env"`);
  }
  if (!rules.includes('!.env.example')) {
    failures.push(`${GITIGNORE_PATH}: ".env.example" template is not re-included ("!.env.example")`);
  }

  return { ok: failures.length === 0, failures };
}

// -------------------------------------------------------------------- filesystem reader

export function listRepositoryFiles(rootDir, options = {}) {
  const ignored = new Set(options.ignoredDirectories ?? SCAN_IGNORED_DIRECTORIES);
  const collected = [];

  const walk = (currentDir, prefix) => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (ignored.has(entry.name)) {
          continue;
        }
        walk(join(currentDir, entry.name), nextPrefix);
        continue;
      }
      if (entry.isFile()) {
        collected.push(nextPrefix);
      }
    }
  };

  walk(rootDir, '');
  return collected.sort();
}

export function listTrackedFiles(rootDir) {
  try {
    const output = execFileSync('git', ['ls-files', '-z'], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output
      .split('\0')
      .filter((entry) => entry.length > 0)
      .map(toPosixPath)
      .sort();
  } catch {
    return null;
  }
}

function isScannableFile(repoPath) {
  const base = posix.basename(repoPath);
  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') {
    return false;
  }
  return SCANNABLE_EXTENSIONS.some((extension) => base.endsWith(extension));
}

function readTextFile(rootDir, repoPath) {
  try {
    const absolute = join(rootDir, repoPath);
    const stats = statSync(absolute);
    if (!stats.isFile()) {
      return null;
    }
    return readFileSync(absolute, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------- aggregate

/**
 * Run every hygiene check against a repository checkout.
 * @param {{rootDir?: string, quiet?: boolean}} [options]
 */
export function runHygiene({ rootDir = process.cwd() } = {}) {
  const hasGit = existsSync(join(rootDir, '.git'));
  const worktreeFiles = listRepositoryFiles(rootDir);
  const trackedFiles = hasGit ? listTrackedFiles(rootDir) : null;

  const existingPaths = new Set([...worktreeFiles, ...(trackedFiles ?? [])]);
  const readOrEmpty = (repoPath) => readTextFile(rootDir, repoPath) ?? '';

  const adrContents = {};
  for (const entry of ADR_ENTRIES) {
    const content = readTextFile(rootDir, entry.path);
    if (content !== null) {
      adrContents[entry.path] = content;
    }
  }
  const adrIndexContent = readOrEmpty(ADR_INDEX_PATH);
  if (adrIndexContent.length > 0) {
    adrContents[ADR_INDEX_PATH] = adrIndexContent;
  }

  const runbookContents = {};
  for (const requirement of RUNBOOK_REQUIREMENTS) {
    const content = readTextFile(rootDir, requirement.path);
    if (content !== null) {
      runbookContents[requirement.path] = content;
    }
  }

  const secretContents = {};
  for (const repoPath of worktreeFiles) {
    if (!isScannableFile(repoPath)) {
      continue;
    }
    const content = readTextFile(rootDir, repoPath);
    if (content === null) {
      continue;
    }
    if (content.length > MAX_SCAN_BYTES) {
      continue;
    }
    secretContents[repoPath] = content;
  }

  const checks = [
    {
      name: 'ADR suite (docs/adr)',
      ...checkAdrSuite({ contents: adrContents, existingPaths, indexContent: adrIndexContent }),
    },
    {
      name: 'Runbooks vs infra/docker-compose.yml',
      ...checkRunbookDocuments({
        contents: runbookContents,
        composeContent: readOrEmpty(COMPOSE_PATH),
      }),
    },
    {
      name: 'Environment file hygiene',
      ...checkEnvHygiene({
        trackedFiles,
        worktreeFiles,
        gitignoreContent: readOrEmpty(GITIGNORE_PATH),
      }),
    },
    {
      name: 'Secret pattern hygiene',
      ...checkSecretHygiene({ contents: secretContents }),
    },
  ];

  return {
    ok: checks.every((check) => check.ok),
    hasGit,
    scopedFiles: trackedFiles ? trackedFiles.length : worktreeFiles.length,
    scope: trackedFiles ? 'git ls-files' : 'filesystem walk (no .git)',
    checks,
  };
}

// ----------------------------------------------------------------------------------- CLI

function printReport(report) {
  const lines = [];
  lines.push(`scope: ${report.scope} (${report.scopedFiles} file(s) considered)`);
  for (const check of report.checks) {
    lines.push('');
    lines.push(`--- ${check.name} ---`);
    if (check.ok) {
      lines.push(`PASS  ${check.name}`);
      continue;
    }
    for (const failure of check.failures) {
      lines.push(`FAIL  ${failure}`);
    }
  }
  lines.push('');
  lines.push(`HYGIENE: ${report.ok ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const quiet = process.argv.includes('--quiet');
  const report = runHygiene({ rootDir: process.cwd() });

  if (!quiet) {
    console.log(printReport(report));
  } else {
    console.log(`HYGIENE: ${report.ok ? 'PASS' : 'FAIL'}`);
  }

  process.exit(report.ok ? 0 : 1);
}
