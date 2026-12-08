#!/usr/bin/env node
/**
 * verify-contracts.mjs — zero-dependency checker for the Phase 1 inter-service contracts.
 *
 * It proves that the contract documents added for Đợt 2–Đợt 4 (`social-graph-service`,
 * `post-feed-service`, `interaction-service`) are present, parseable and *consistent with the
 * infrastructure source of truth*:
 *
 *   C1  docs/contracts/events-v1.schema.json  — valid JSON, JSON Schema Draft 2020-12, exactly the
 *       six core events, the seven mandatory envelope fields, and the same seven fields required
 *       by the shared `$defs/envelope` used by every event.
 *   C2  docs/contracts/phase-1-service-contracts.md — the machine-readable service table must match
 *       `infra/docker-compose.yml` (database + role) and `.env.example` (port), 100 %.
 *   C3  the approved trio `graph_db/graph_svc:3002`, `post_db/post_svc:3003`,
 *       `interact_db/interact_svc:3004` must still be what the infrastructure declares.
 *   C4  docs/contracts/sql/{graph,post,interact}_db.sql — present, non-empty, idempotent
 *       (`CREATE TABLE IF NOT EXISTS`), no bare `CREATE TABLE`, no cross-database reference,
 *       no secret/credential pattern.
 *   C5  sops/social-test-delivery-sop-v3.md — present, non-empty, the eight-step table is complete
 *       and the mandatory SOP v3 rules are documented.
 *
 * Design rules (they make the checker testable without touching the filesystem):
 *   * every check is a PURE function that takes strings in and returns a result object;
 *   * only `main()` does I/O, and it resolves paths from `import.meta.url` (never `process.cwd()`);
 *   * zero runtime dependencies — Node >= 20 builtins only;
 *   * no temporary directory is ever created (SOP v3 forbids `/tmp/*` sandboxes).
 *
 * Usage:
 *   node scripts/verify-contracts.mjs          # prints PASS/FAIL lines then RESULT: GREEN|RED
 *   node --test test/contracts.test.js         # exercises the pure functions + a negative case each
 *
 * Exit codes: 0 = every check passed (GREEN), 1 = at least one check failed (RED).
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/* --------------------------------------------------------------------------------------------
 * Constants — the approved contract surface. Anything here is a decision, not an inference.
 * ------------------------------------------------------------------------------------------ */

/** Envelope schema version covered by this checker. */
export const CONTRACT_VERSION = 1;

/** Exactly six core events are allowed in Phase 1 — no more, no fewer. */
export const EVENT_NAMES = Object.freeze([
  'user.followed',
  'user.unfollowed',
  'post.created',
  'post.deleted',
  'post.liked',
  'post.commented',
]);

/** The seven mandatory envelope fields (events-v1.schema.json root `required`). */
export const ENVELOPE_FIELDS = Object.freeze([
  'eventId',
  'eventType',
  'version',
  'occurredAt',
  'requestId',
  'producer',
  'payload',
]);

/** Producers allowed in Phase 1 (one owner per event, D2). */
export const PRODUCERS = Object.freeze([
  'social-graph-service',
  'post-feed-service',
  'interaction-service',
]);

/**
 * Approved service identity table. `database` / `role` are cross-checked against
 * `infra/docker-compose.yml` and `port` against `.env.example` — this constant only records what
 * the approved plan says, so drift in either direction is reported.
 */
export const EXPECTED_SERVICES = Object.freeze([
  Object.freeze({
    service: 'social-graph-service',
    envPrefix: 'GRAPH',
    port: '3002',
    portEnvVar: 'GRAPH_SERVICE_PORT',
    database: 'graph_db',
    databaseEnvVar: 'GRAPH_DB_NAME',
    role: 'graph_svc',
    roleEnvVar: 'GRAPH_DB_USER',
    passwordEnvVar: 'GRAPH_DB_PASSWORD',
    ddlPath: 'docs/contracts/sql/graph_db.sql',
  }),
  Object.freeze({
    service: 'post-feed-service',
    envPrefix: 'POST',
    port: '3003',
    portEnvVar: 'POST_SERVICE_PORT',
    database: 'post_db',
    databaseEnvVar: 'POST_DB_NAME',
    role: 'post_svc',
    roleEnvVar: 'POST_DB_USER',
    passwordEnvVar: 'POST_DB_PASSWORD',
    ddlPath: 'docs/contracts/sql/post_db.sql',
  }),
  Object.freeze({
    service: 'interaction-service',
    envPrefix: 'INTERACT',
    port: '3004',
    portEnvVar: 'INTERACT_SERVICE_PORT',
    database: 'interact_db',
    databaseEnvVar: 'INTERACT_DB_NAME',
    role: 'interact_svc',
    roleEnvVar: 'INTERACT_DB_USER',
    passwordEnvVar: 'INTERACT_DB_PASSWORD',
    ddlPath: 'docs/contracts/sql/interact_db.sql',
  }),
]);

/** Relative paths owned by this contract set. */
export const CONTRACT_PATHS = Object.freeze({
  schema: 'docs/contracts/events-v1.schema.json',
  serviceContracts: 'docs/contracts/phase-1-service-contracts.md',
  sopV3: 'sops/social-test-delivery-sop-v3.md',
  compose: 'infra/docker-compose.yml',
  envExample: '.env.example',
});

/** Columns the machine-readable service table must expose (order-insensitive match by substring). */
export const SERVICE_TABLE_HEADERS = Object.freeze([
  'Service (workspace)',
  'Port (env var)',
  'Database',
  'Role (user)',
  'Password env var',
]);

/** Eight steps of SOP v3 — the step table must contain exactly these numbers. */
export const SOP_V3_STEP_NUMBERS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]);

/** Mandatory SOP v3 concepts: [label, RegExp]. Losing one means the SOP regressed. */
export const SOP_V3_REQUIRED_RULES = Object.freeze([
  ['tool-call budget (<= ~40)', /40\s*tool\s*calls?/i],
  ['forbidden /tmp sandbox', /\/tmp/i],
  ['Cổng 2 human gate', /Cổng\s*2/],
  ['Cổng 6 human gate', /Cổng\s*6/],
  ['Cổng 8 human gate', /Cổng\s*8/],
  ['no merge at step 5', /c[ẤA]M\s*merge|kh[ÔO]NG\s*merge/i],
  ['gate result contract', /RESULT:\s*GREEN/],
  ['secret scan (gitleaks)', /gitleaks/i],
  ['working-tree secret scan', /--no-git/],
  ['path-disjoint parallel work', /path[- ]disjoint|song song/i],
  ['forbidden zones table', /v[ÙU]NG\s*C[ẤA]M/i],
]);

/** Secret / credential patterns that must never appear in the SQL reference files. */
export const SECRET_PATTERNS = Object.freeze([
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['inline DSN password', /\bpostgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/i],
  ['SQL PASSWORD literal', /\bPASSWORD\s+'[^']*'/i],
  ['SQL IDENTIFIED BY literal', /\bIDENTIFIED\s+BY\s+['"]?[^\s'"]+/i],
  ['local dev placeholder secret', /\blocal_dev_[a-z0-9_]*pass(?:word)?\b/i],
  ['assigned password literal', /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"\s]{6,}['"]/i],
]);

/* --------------------------------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------------------------------ */

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toCheck(id, label, errors) {
  const list = errors.filter((entry) => isNonEmptyString(entry));
  return { id, label, ok: list.length === 0, errors: list };
}

/** First backticked token of a Markdown cell, e.g. "`3002` (`GRAPH_SERVICE_PORT`)" -> "3002". */
function firstBackticked(cell) {
  const match = /`([^`]+)`/.exec(cell ?? '');
  return match ? match[1].trim() : null;
}

/** All backticked tokens of a Markdown cell. */
function allBackticked(cell) {
  const tokens = [];
  const pattern = /`([^`]+)`/g;
  let match = pattern.exec(cell ?? '');
  while (match !== null) {
    tokens.push(match[1].trim());
    match = pattern.exec(cell ?? '');
  }
  return tokens;
}

/** Split a Markdown table row into trimmed cells (drops the leading/trailing empties). */
function splitTableRow(line) {
  const cells = line.split('|').map((cell) => cell.trim());
  if (cells.length > 0 && cells[0] === '') cells.shift();
  if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/* --------------------------------------------------------------------------------------------
 * C1 — events-v1.schema.json
 * ------------------------------------------------------------------------------------------ */

/**
 * Validate the event schema document (already-parsed or raw text).
 * @param {string} schemaText raw JSON text
 * @returns {{id:string,label:string,ok:boolean,errors:string[],events:string[],version:unknown}}
 */
export function checkEventSchema(schemaText) {
  const id = 'C1';
  const label = `${CONTRACT_PATHS.schema} defines envelope v1 + the 6 core events`;

  if (!isNonEmptyString(schemaText)) {
    return { ...toCheck(id, label, ['schema text is empty']), events: [], version: null };
  }

  let schema;
  try {
    schema = JSON.parse(schemaText);
  } catch (error) {
    return {
      ...toCheck(id, label, [`schema is not valid JSON: ${error.message}`]),
      events: [],
      version: null,
    };
  }

  const errors = [];

  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return { ...toCheck(id, label, ['schema root must be a JSON object']), events: [], version: null };
  }

  if (typeof schema.$schema !== 'string' || !schema.$schema.includes('2020-12')) {
    errors.push(`$schema must declare JSON Schema Draft 2020-12, got ${JSON.stringify(schema.$schema)}`);
  }

  // --- the seven mandatory envelope fields at the root ------------------------
  const rootRequired = Array.isArray(schema.required) ? schema.required : [];
  for (const field of ENVELOPE_FIELDS) {
    if (!rootRequired.includes(field)) {
      errors.push(`root "required" is missing envelope field "${field}"`);
    }
  }

  const properties = schema.properties;
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    errors.push('root "properties" must be an object');
  } else {
    for (const field of ENVELOPE_FIELDS) {
      if (!(field in properties)) {
        errors.push(`root "properties" is missing envelope field "${field}"`);
      }
    }
  }

  // --- envelope version -------------------------------------------------------
  const versionConst = properties?.version?.const;
  if (versionConst !== CONTRACT_VERSION) {
    errors.push(
      `properties.version.const must be ${CONTRACT_VERSION}, got ${JSON.stringify(versionConst)}`,
    );
  }

  // --- exactly the six core events in the enum --------------------------------
  const enumValues = Array.isArray(properties?.eventType?.enum) ? properties.eventType.enum : [];
  const events = enumValues.filter((value) => typeof value === 'string');
  for (const eventName of EVENT_NAMES) {
    if (!events.includes(eventName)) {
      errors.push(`eventType.enum is missing the core event "${eventName}"`);
    }
  }
  for (const eventName of events) {
    if (!EVENT_NAMES.includes(eventName)) {
      errors.push(`eventType.enum contains an event outside the approved set: "${eventName}"`);
    }
  }
  if (events.length !== EVENT_NAMES.length) {
    errors.push(`eventType.enum must list exactly ${EVENT_NAMES.length} events, found ${events.length}`);
  }

  // --- producers --------------------------------------------------------------
  const producerEnum = Array.isArray(properties?.producer?.enum) ? properties.producer.enum : [];
  for (const producer of PRODUCERS) {
    if (!producerEnum.includes(producer)) {
      errors.push(`producer.enum is missing "${producer}"`);
    }
  }

  // --- oneOf wiring -----------------------------------------------------------
  const oneOfRefs = Array.isArray(schema.oneOf)
    ? schema.oneOf.map((entry) => (typeof entry?.$ref === 'string' ? entry.$ref : null)).filter(Boolean)
    : [];
  if (oneOfRefs.length !== EVENT_NAMES.length) {
    errors.push(`root "oneOf" must reference ${EVENT_NAMES.length} event definitions, found ${oneOfRefs.length}`);
  }

  // --- per-event definitions --------------------------------------------------
  const defs = schema.$defs;
  if (typeof defs !== 'object' || defs === null || Array.isArray(defs)) {
    errors.push('"$defs" must be an object holding the shared envelope and the 6 event definitions');
  } else {
    const sharedRequired = Array.isArray(defs.envelope?.required) ? defs.envelope.required : [];
    for (const field of ENVELOPE_FIELDS) {
      if (!sharedRequired.includes(field)) {
        errors.push(`$defs.envelope.required is missing envelope field "${field}"`);
      }
    }

    for (const eventName of EVENT_NAMES) {
      const definition = defs[eventName];
      if (definition === undefined) {
        errors.push(`$defs is missing the definition for "${eventName}"`);
        continue;
      }
      const serialized = JSON.stringify(definition);
      if (!serialized.includes('#/$defs/envelope')) {
        errors.push(`$defs["${eventName}"] must compose the shared "#/$defs/envelope"`);
      }
      if (!serialized.includes(`"${eventName}"`)) {
        errors.push(`$defs["${eventName}"] must pin its own eventType`);
      }
    }
  }

  return { ...toCheck(id, label, errors), events, version: versionConst ?? null };
}

/* --------------------------------------------------------------------------------------------
 * C2 / C3 — service identity table vs infra/docker-compose.yml + .env.example
 * ------------------------------------------------------------------------------------------ */

/**
 * Read `KEY: ${KEY:-default}` (or a plain YAML scalar) out of a docker-compose document.
 * @returns {string|null}
 */
export function readComposeValue(composeText, key) {
  if (!isNonEmptyString(composeText) || !isNonEmptyString(key)) return null;
  const escaped = escapeRegExp(key);

  const braced = new RegExp(`^\\s*${escaped}:\\s*\\$\\{${escaped}:?-([^}]*)\\}`, 'm').exec(composeText);
  if (braced) return braced[1].trim();

  const interpolated = new RegExp(`^\\s*${escaped}:\\s*"\\$\\{${escaped}:?-([^}]*)\\}"`, 'm').exec(composeText);
  if (interpolated) return interpolated[1].trim();

  const plain = new RegExp(`^\\s*${escaped}:\\s*['"]?([^'"\\s#]+)['"]?\\s*$`, 'm').exec(composeText);
  return plain ? plain[1].trim() : null;
}

/** Read `KEY=value` out of a dotenv-style document. @returns {string|null} */
export function readEnvValue(envText, key) {
  if (!isNonEmptyString(envText) || !isNonEmptyString(key)) return null;
  const escaped = escapeRegExp(key);
  const match = new RegExp(`^\\s*${escaped}\\s*=\\s*(.*)$`, 'm').exec(envText);
  if (!match) return null;
  return match[1].trim().replace(/^['"]|['"]$/g, '');
}

/**
 * Parse the "machine-readable" service table from the contract document.
 * @returns {{ok:boolean,error:string|null,rows:Array<object>}}
 */
export function parseServiceContractTable(docText) {
  if (!isNonEmptyString(docText)) {
    return { ok: false, error: 'service contracts document is empty', rows: [] };
  }

  const lines = docText.split(/\r?\n/);
  let headerIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim().startsWith('|')) continue;
    const missing = SERVICE_TABLE_HEADERS.filter((header) => !line.includes(header));
    if (missing.length === 0) {
      headerIndex = index;
      break;
    }
  }

  if (headerIndex === -1) {
    return {
      ok: false,
      error: `no service table whose header contains: ${SERVICE_TABLE_HEADERS.join(' | ')}`,
      rows: [],
    };
  }

  const rows = [];
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim().startsWith('|')) break;
    const cells = splitTableRow(line);
    if (isSeparatorRow(cells)) continue;
    if (cells.length < 5) {
      return { ok: false, error: `malformed service table row: ${line.trim()}`, rows: [] };
    }

    const serviceCell = cells[0];
    const portCell = cells[1];
    const portMatch = /\b(\d{4,5})\b/.exec(portCell);

    rows.push({
      service: firstBackticked(serviceCell),
      port: portMatch ? portMatch[1] : null,
      portEnvVar: allBackticked(portCell)[1] ?? allBackticked(portCell)[0] ?? null,
      database: firstBackticked(cells[2]),
      role: firstBackticked(cells[3]),
      passwordEnvVar: firstBackticked(cells[4]),
      raw: line.trim(),
    });
  }

  if (rows.length === 0) {
    return { ok: false, error: 'service table has no data rows', rows: [] };
  }

  return { ok: true, error: null, rows };
}

/**
 * C2 — the documented DB/role must equal what docker-compose declares and the documented port must
 * equal what `.env.example` declares.
 */
export function checkServiceContracts(docText, composeText, envExampleText) {
  const id = 'C2';
  const label = `${CONTRACT_PATHS.serviceContracts} matches docker-compose (db/role) and .env.example (port)`;
  const errors = [];

  if (!isNonEmptyString(composeText)) errors.push(`${CONTRACT_PATHS.compose} is empty or unreadable`);
  if (!isNonEmptyString(envExampleText)) errors.push(`${CONTRACT_PATHS.envExample} is empty or unreadable`);
  if (errors.length > 0) return { ...toCheck(id, label, errors), rows: [] };

  const parsed = parseServiceContractTable(docText);
  if (!parsed.ok) {
    return { ...toCheck(id, label, [parsed.error ?? 'service table could not be parsed']), rows: [] };
  }

  for (const expected of EXPECTED_SERVICES) {
    const row = parsed.rows.find((candidate) => candidate.service === expected.service);
    if (row === undefined) {
      errors.push(`service table is missing the row for "${expected.service}"`);
      continue;
    }

    const composeDatabase = readComposeValue(composeText, expected.databaseEnvVar);
    const composeRole = readComposeValue(composeText, expected.roleEnvVar);
    const envPort = readEnvValue(envExampleText, expected.portEnvVar);

    if (composeDatabase === null) {
      errors.push(`${CONTRACT_PATHS.compose} does not declare ${expected.databaseEnvVar}`);
    } else if (composeDatabase !== expected.database) {
      errors.push(
        `${CONTRACT_PATHS.compose} declares ${expected.databaseEnvVar}=${composeDatabase} but the approved database is ${expected.database}`,
      );
    }

    if (composeRole === null) {
      errors.push(`${CONTRACT_PATHS.compose} does not declare ${expected.roleEnvVar}`);
    } else if (composeRole !== expected.role) {
      errors.push(
        `${CONTRACT_PATHS.compose} declares ${expected.roleEnvVar}=${composeRole} but the approved role is ${expected.role}`,
      );
    }

    if (envPort === null) {
      errors.push(`${CONTRACT_PATHS.envExample} does not declare ${expected.portEnvVar}`);
    } else if (envPort !== expected.port) {
      errors.push(
        `${CONTRACT_PATHS.envExample} declares ${expected.portEnvVar}=${envPort} but the approved port is ${expected.port}`,
      );
    }

    if (row.database !== expected.database) {
      errors.push(
        `${expected.service}: documented database is ${JSON.stringify(row.database)}, expected ${expected.database}`,
      );
    }
    if (row.role !== expected.role) {
      errors.push(`${expected.service}: documented role is ${JSON.stringify(row.role)}, expected ${expected.role}`);
    }
    if (row.port !== expected.port) {
      errors.push(`${expected.service}: documented port is ${JSON.stringify(row.port)}, expected ${expected.port}`);
    }
    if (row.portEnvVar !== expected.portEnvVar) {
      errors.push(
        `${expected.service}: documented port env var is ${JSON.stringify(row.portEnvVar)}, expected ${expected.portEnvVar}`,
      );
    }
    if (row.passwordEnvVar !== expected.passwordEnvVar) {
      errors.push(
        `${expected.service}: documented password env var is ${JSON.stringify(row.passwordEnvVar)}, expected ${expected.passwordEnvVar}`,
      );
    }
  }

  for (const row of parsed.rows) {
    if (!EXPECTED_SERVICES.some((expected) => expected.service === row.service)) {
      errors.push(`service table contains an unknown service row: ${JSON.stringify(row.service)}`);
    }
  }

  return { ...toCheck(id, label, errors), rows: parsed.rows };
}

/**
 * C3 — the approved trio is what the infrastructure itself resolves to. This catches drift inside
 * `infra/docker-compose.yml` / `.env.example` (the contract would silently "match" a wrong value).
 */
export function checkApprovedBaseline(composeText, envExampleText) {
  const id = 'C3';
  const label = 'approved trio graph_db/graph_svc:3002, post_db/post_svc:3003, interact_db/interact_svc:3004 is still declared';
  const errors = [];

  if (!isNonEmptyString(composeText) && !isNonEmptyString(envExampleText)) {
    return toCheck(id, label, ['docker-compose.yml and .env.example are both empty or unreadable']);
  }

  for (const expected of EXPECTED_SERVICES) {
    const composeDatabase = readComposeValue(composeText, expected.databaseEnvVar);
    const composeRole = readComposeValue(composeText, expected.roleEnvVar);
    const envPort = readEnvValue(envExampleText, expected.portEnvVar);

    if (composeDatabase !== null && composeDatabase !== expected.database) {
      errors.push(`${expected.databaseEnvVar} drifted: ${composeDatabase} !== ${expected.database}`);
    }
    if (composeRole !== null && composeRole !== expected.role) {
      errors.push(`${expected.roleEnvVar} drifted: ${composeRole} !== ${expected.role}`);
    }
    if (envPort !== null && envPort !== expected.port) {
      errors.push(`${expected.portEnvVar} drifted: ${envPort} !== ${expected.port}`);
    }
  }

  return toCheck(id, label, errors);
}

/* --------------------------------------------------------------------------------------------
 * C4 — reference DDL files
 * ------------------------------------------------------------------------------------------ */

/** Locate every secret/credential pattern in a text. @returns {string[]} */
export function findSecretPatterns(text) {
  if (!isNonEmptyString(text)) return [];
  const hits = [];
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) hits.push(label);
  }
  return hits;
}

/**
 * Validate one reference DDL file. Pure: the text is passed in, nothing is read from disk.
 * @param {string} ddlText
 * @param {{path:string, database:string}} options
 */
export function checkDdlFile(ddlText, options) {
  const path = options?.path ?? 'docs/contracts/sql/<unknown>.sql';
  const database = options?.database ?? null;
  const id = `C4:${path.split('/').pop() ?? path}`;
  const label = `${path} is a non-empty, idempotent, secret-free reference DDL`;

  if (!isNonEmptyString(ddlText)) {
    return toCheck(id, label, [`${path} is missing or empty`]);
  }

  const errors = [];
  const statements = ddlText
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, '').trim())
    .join('\n');

  if (!/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(statements)) {
    errors.push(`${path} must use "CREATE TABLE IF NOT EXISTS" (idempotent DDL)`);
  }

  const bareCreate = /CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i.exec(statements);
  if (bareCreate !== null) {
    const lineNumber = statements.slice(0, bareCreate.index).split('\n').length;
    errors.push(`${path} contains a non-idempotent "CREATE TABLE" without "IF NOT EXISTS" (line ${lineNumber})`);
  }

  if (/DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM/i.test(statements)) {
    errors.push(`${path} must not contain destructive statements (DROP/TRUNCATE/DELETE)`);
  }

  if (/CREATE\s+ROLE|CREATE\s+USER|CREATE\s+DATABASE|GRANT\s+/i.test(statements)) {
    errors.push(`${path} must not create roles/databases or grant privileges (infra/postgres/init-dbs.sh owns that)`);
  }

  // Database-per-Service: a statement may only qualify a table with its own database name.
  // Run over the comment-stripped body so prose that merely *mentions* another database
  // (e.g. "never join into post_db") is not reported as a violation.
  const dbReferences = /\b([a-z][a-z0-9_]*_db)\s*\./g;
  let match = dbReferences.exec(statements);
  while (match !== null) {
    if (database !== null && match[1] !== database) {
      errors.push(`${path} references another service database ("${match[1]}.") — cross-DB joins are forbidden`);
    }
    match = dbReferences.exec(statements);
  }

  const secrets = findSecretPatterns(ddlText);
  for (const secret of secrets) {
    errors.push(`${path} contains a secret/credential pattern: ${secret}`);
  }

  return toCheck(id, label, errors);
}

/**
 * Validate every reference DDL file of the contract set.
 * @param {Array<{path:string,text:string}>} sqlFiles
 */
export function checkDdlSet(sqlFiles) {
  const checks = [];
  const provided = Array.isArray(sqlFiles) ? sqlFiles : [];

  for (const expected of EXPECTED_SERVICES) {
    const entry = provided.find((candidate) => candidate?.path === expected.ddlPath);
    const text = entry?.text ?? '';
    checks.push(
      entry === undefined
        ? toCheck(
            `C4:${expected.ddlPath.split('/').pop()}`,
            `${expected.ddlPath} is a non-empty, idempotent, secret-free reference DDL`,
            [`${expected.ddlPath} is missing from the contract set`],
          )
        : checkDdlFile(text, { path: expected.ddlPath, database: expected.database }),
    );
  }

  for (const entry of provided) {
    if (typeof entry?.path === 'string' && !EXPECTED_SERVICES.some((s) => s.ddlPath === entry.path)) {
      checks.push(
        toCheck(
          `C4:${entry.path}`,
          `${entry.path} is an unexpected DDL file`,
          [`${entry.path} is not part of the approved contract set`],
        ),
      );
    }
  }

  return checks;
}

/* --------------------------------------------------------------------------------------------
 * C5 — SOP v3
 * ------------------------------------------------------------------------------------------ */

/**
 * Validate `sops/social-test-delivery-sop-v3.md`: eight documented steps + mandatory rules.
 * @returns {{id:string,label:string,ok:boolean,errors:string[],steps:number[]}}
 */
export function checkSopV3(sopText) {
  const id = 'C5';
  const label = `${CONTRACT_PATHS.sopV3} documents the eight SOP v3 steps and mandatory rules`;

  if (!isNonEmptyString(sopText)) {
    return { ...toCheck(id, label, [`${CONTRACT_PATHS.sopV3} is missing or empty`]), steps: [] };
  }

  const errors = [];
  const lines = sopText.split(/\r?\n/);

  let headerIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim().startsWith('|')) continue;
    const cells = splitTableRow(line);
    if (cells.length < 2) continue;
    if (cells[0] === 'Bước' && cells[1] === 'Tên') {
      headerIndex = index;
      break;
    }
  }

  const steps = [];
  if (headerIndex === -1) {
    errors.push('no step table whose header is "| Bước | Tên | ..." was found');
  } else {
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim().startsWith('|')) break;
      const cells = splitTableRow(line);
      if (isSeparatorRow(cells)) continue;
      const stepNumber = Number.parseInt(cells[0], 10);
      if (!Number.isInteger(stepNumber)) {
        errors.push(`step table row has a non-numeric step number: ${JSON.stringify(cells[0])}`);
        continue;
      }
      steps.push(stepNumber);
    }
  }

  if (steps.length !== SOP_V3_STEP_NUMBERS.length) {
    errors.push(
      `the SOP v3 step table must contain exactly ${SOP_V3_STEP_NUMBERS.length} steps, found ${steps.length}`,
    );
  }
  for (const expectedStep of SOP_V3_STEP_NUMBERS) {
    if (!steps.includes(expectedStep)) {
      errors.push(`the SOP v3 step table is missing step ${expectedStep}`);
    }
  }

  for (const [concept, pattern] of SOP_V3_REQUIRED_RULES) {
    if (!pattern.test(sopText)) {
      errors.push(`${CONTRACT_PATHS.sopV3} no longer documents: ${concept}`);
    }
  }

  return { ...toCheck(id, label, errors), steps };
}

/* --------------------------------------------------------------------------------------------
 * Aggregate
 * ------------------------------------------------------------------------------------------ */

/**
 * Run every check against an in-memory bundle of file contents.
 * @param {{schemaText?:string, contractsDocText?:string, composeText?:string, envExampleText?:string,
 *          sqlFiles?:Array<{path:string,text:string}>, sopV3Text?:string}} bundle
 * @returns {{ok:boolean, checks:Array<object>, errors:string[]}}
 */
export function verifyContracts(bundle) {
  const input = bundle ?? {};
  const checks = [
    checkEventSchema(input.schemaText),
    checkServiceContracts(input.contractsDocText, input.composeText, input.envExampleText),
    checkApprovedBaseline(input.composeText, input.envExampleText),
    ...checkDdlSet(input.sqlFiles),
    checkSopV3(input.sopV3Text),
  ];

  const errors = [];
  for (const check of checks) {
    for (const message of check.errors) {
      errors.push(`[${check.id}] ${message}`);
    }
  }

  return { ok: checks.every((check) => check.ok), checks, errors };
}

/**
 * Render a human-readable report. The last line is always `RESULT: GREEN` or `RESULT: RED`.
 * @param {{ok:boolean, checks:Array<object>, errors:string[]}} result
 */
export function renderReport(result) {
  const lines = [];
  lines.push('Contract verification — Phase 1 (social-graph / post-feed / interaction)');
  lines.push('');

  for (const check of result.checks) {
    lines.push(`${check.ok ? 'PASS' : 'FAIL'}  ${check.id}  ${check.label}`);
    for (const message of check.errors) {
      lines.push(`        ${message}`);
    }
  }

  const passed = result.checks.filter((check) => check.ok).length;
  const failed = result.checks.length - passed;

  lines.push('');
  lines.push(`=== SUMMARY: ${passed} passed, ${failed} failed ===`);
  lines.push(result.ok ? 'RESULT: GREEN' : 'RESULT: RED');
  return lines.join('\n');
}

/* --------------------------------------------------------------------------------------------
 * CLI — the only part that touches the filesystem
 * ------------------------------------------------------------------------------------------ */

/** Absolute path of the repository root, derived from this module's URL (never process.cwd()). */
export function repoRootFromModuleUrl(moduleUrl = import.meta.url) {
  return fileURLToPath(new URL('..', moduleUrl));
}

async function readOptionalText(absolutePath) {
  try {
    return await readFile(absolutePath, 'utf8');
  } catch {
    return '';
  }
}

/** Read the whole contract bundle from disk. */
export async function loadContractBundle(rootDirectory = repoRootFromModuleUrl()) {
  const read = (relativePath) => readOptionalText(`${rootDirectory}/${relativePath}`);

  const sqlFiles = [];
  for (const expected of EXPECTED_SERVICES) {
    sqlFiles.push({ path: expected.ddlPath, text: await read(expected.ddlPath) });
  }

  return {
    schemaText: await read(CONTRACT_PATHS.schema),
    contractsDocText: await read(CONTRACT_PATHS.serviceContracts),
    composeText: await read(CONTRACT_PATHS.compose),
    envExampleText: await read(CONTRACT_PATHS.envExample),
    sqlFiles,
    sopV3Text: await read(CONTRACT_PATHS.sopV3),
  };
}

/**
 * CLI entry point. Prints the report and returns the process exit code
 * (0 = GREEN, 1 = RED) so tests can call it without spawning a process.
 */
export async function main() {
  const bundle = await loadContractBundle();
  const result = verifyContracts(bundle);
  process.stdout.write(`${renderReport(result)}\n`);
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (invokedDirectly) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`verify-contracts: unexpected failure: ${error?.message ?? error}\n`);
      process.exitCode = 1;
    });
}
