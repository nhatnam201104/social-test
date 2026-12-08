/**
 * Unit tests for the Phase 1 contract checker (`scripts/verify-contracts.mjs`).
 *
 * Two directions are covered on purpose:
 *   1. the REAL files of this repository must pass every check (a green gate),
 *   2. each individual check must REPORT the drift when a contract is broken
 *      (missing event, wrong database, wrong port, non-idempotent DDL, missing SOP step, secret).
 *
 * Everything runs through `node:test` + `node:assert/strict` (Node >= 20 builtins, zero
 * dependencies) and therefore executes automatically through the untouched `scripts.test =
 * "node --test"`. No file is written and no temporary directory is used: the negative cases mutate
 * in-memory strings, which keeps the SOP v3 "/tmp sandbox forbidden" rule intact.
 */

import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';

import {
  CONTRACT_PATHS,
  ENVELOPE_FIELDS,
  EVENT_NAMES,
  EXPECTED_SERVICES,
  SOP_V3_STEP_NUMBERS,
  checkApprovedBaseline,
  checkDdlFile,
  checkDdlSet,
  checkEventSchema,
  checkServiceContracts,
  checkSopV3,
  findSecretPatterns,
  loadContractBundle,
  parseServiceContractTable,
  readComposeValue,
  readEnvValue,
  renderReport,
  verifyContracts,
} from '../scripts/verify-contracts.mjs';

/** The real repository content, loaded once from `import.meta.url` (never `process.cwd()`). */
let bundle;

before(async () => {
  bundle = await loadContractBundle();
});

/** Errors of a named check, or an empty array when the check is absent. */
function errorsOf(result, predicate) {
  return result.checks.filter(predicate).flatMap((check) => check.errors);
}

/**
 * Assemble a synthetic credential fixture at runtime.
 *
 * This repository is PUBLIC, so it must not contain literal secret-shaped strings even when they are
 * obviously fake: they train copy/paste habits and they make secret scanners (and future custom
 * rules) noisy. The negative tests still need inputs that match the detector patterns, so the
 * fragments are concatenated while the test runs and never appear in the source file.
 */
function fakeCredential(...fragments) {
  return fragments.join('');
}

/** Reusable fake credentials used by the negative cases below. */
const FAKE_CREDENTIALS = Object.freeze({
  sqlPasswordClause: fakeCredential('ALTER ROLE app PASS', "WORD 'hun", "ter2';"),
  dsnWithPassword: fakeCredential('postgr', 'es://postgr', 'es:hun', 'ter2@localhost:5432/db'),
  awsAccessKeyId: fakeCredential('AKI', 'AIOSFODNN7EXAMPL', 'E'),
  privateKeyHeader: fakeCredential('-----BEGIN ', 'RSA PRIVATE ', 'KEY-----'),
  githubToken: fakeCredential('const token = "gh', 'p_abcdefghijklmnopqrstuvwxyz0123";'),
});

describe('contracts — the real repository is GREEN', () => {
  it('loads every contract artefact that the checker needs', () => {
    assert.ok(bundle.schemaText.length > 0, `${CONTRACT_PATHS.schema} must not be empty`);
    assert.ok(bundle.contractsDocText.length > 0, `${CONTRACT_PATHS.serviceContracts} must not be empty`);
    assert.ok(bundle.composeText.length > 0, `${CONTRACT_PATHS.compose} must not be empty`);
    assert.ok(bundle.envExampleText.length > 0, `${CONTRACT_PATHS.envExample} must not be empty`);
    assert.ok(bundle.sopV3Text.length > 0, `${CONTRACT_PATHS.sopV3} must not be empty`);
    assert.equal(bundle.sqlFiles.length, EXPECTED_SERVICES.length);
    for (const sqlFile of bundle.sqlFiles) {
      assert.ok(sqlFile.text.length > 0, `${sqlFile.path} must not be empty`);
    }
  });

  it('passes all checks with zero errors', () => {
    const result = verifyContracts(bundle);

    assert.deepEqual(result.errors, []);
    assert.equal(result.ok, true);
    assert.ok(result.checks.length >= 7, 'expected C1, C2, C3, three DDL checks and C5');
    for (const check of result.checks) {
      assert.equal(check.ok, true, `${check.id} failed: ${check.errors.join('; ')}`);
    }
  });

  it('renders a report that ends with RESULT: GREEN', () => {
    const report = renderReport(verifyContracts(bundle));
    const lines = report.trimEnd().split('\n');

    assert.equal(lines.at(-1), 'RESULT: GREEN');
    assert.match(report, /=== SUMMARY: 7 passed, 0 failed ===/);
    assert.doesNotMatch(report, /FAIL {2}/);
  });
});

describe('checkEventSchema()', () => {
  it('accepts the real schema and reports the six approved events', () => {
    const result = checkEventSchema(bundle.schemaText);

    assert.equal(result.ok, true, result.errors.join('; '));
    assert.deepEqual([...result.events].sort(), [...EVENT_NAMES].sort());
    assert.equal(result.version, 1);
  });

  it('rejects a missing core event (user.unfollowed removed from the enum)', () => {
    const schema = JSON.parse(bundle.schemaText);
    schema.properties.eventType.enum = schema.properties.eventType.enum.filter(
      (name) => name !== 'user.unfollowed',
    );

    const result = checkEventSchema(JSON.stringify(schema));

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((message) => message.includes('user.unfollowed')),
      `expected a missing-event error, got: ${result.errors.join(' | ')}`,
    );
  });

  it('rejects a dropped event definition even when the enum still lists it', () => {
    const schema = JSON.parse(bundle.schemaText);
    delete schema.$defs['post.liked'];

    const result = checkEventSchema(JSON.stringify(schema));

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('post.liked')));
  });

  it('rejects an event outside the approved Phase 1 set', () => {
    const schema = JSON.parse(bundle.schemaText);
    schema.properties.eventType.enum.push('post.updated');

    const result = checkEventSchema(JSON.stringify(schema));

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('post.updated')));
  });

  it('rejects a missing mandatory envelope field (requestId removed from required)', () => {
    const schema = JSON.parse(bundle.schemaText);
    schema.required = schema.required.filter((field) => field !== 'requestId');

    const result = checkEventSchema(JSON.stringify(schema));

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('requestId')));
    assert.ok(ENVELOPE_FIELDS.includes('requestId'));
  });

  it('rejects a wrong envelope version', () => {
    const schema = JSON.parse(bundle.schemaText);
    schema.properties.version.const = 2;

    const result = checkEventSchema(JSON.stringify(schema));

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('version.const')));
  });

  it('rejects a schema that is not Draft 2020-12', () => {
    const schema = JSON.parse(bundle.schemaText);
    schema.$schema = 'http://json-schema.org/draft-07/schema#';

    assert.equal(checkEventSchema(JSON.stringify(schema)).ok, false);
  });

  it('rejects malformed JSON and an empty document', () => {
    const malformed = checkEventSchema('{ "not": "json" ');
    assert.equal(malformed.ok, false);
    assert.ok(malformed.errors.some((message) => message.includes('not valid JSON')));

    const empty = checkEventSchema('');
    assert.equal(empty.ok, false);
    assert.deepEqual(empty.events, []);
  });
});

describe('readComposeValue() / readEnvValue()', () => {
  it('reads a docker-compose ${KEY:-default} interpolation', () => {
    assert.equal(readComposeValue(bundle.composeText, 'GRAPH_DB_NAME'), 'graph_db');
    assert.equal(readComposeValue(bundle.composeText, 'POST_DB_USER'), 'post_svc');
    assert.equal(readComposeValue(bundle.composeText, 'INTERACT_DB_NAME'), 'interact_db');
  });

  it('returns null for an unknown key or empty input', () => {
    assert.equal(readComposeValue(bundle.composeText, 'DOES_NOT_EXIST_DB_NAME'), null);
    assert.equal(readComposeValue('', 'GRAPH_DB_NAME'), null);
  });

  it('reads a dotenv assignment and strips quotes', () => {
    assert.equal(readEnvValue(bundle.envExampleText, 'GRAPH_SERVICE_PORT'), '3002');
    assert.equal(readEnvValue(bundle.envExampleText, 'POST_SERVICE_PORT'), '3003');
    assert.equal(readEnvValue(bundle.envExampleText, 'INTERACT_SERVICE_PORT'), '3004');
    assert.equal(readEnvValue('MISSING_KEY_REMOVED=abc', 'GRAPH_SERVICE_PORT'), null);
    assert.equal(readEnvValue('QUOTED="value"', 'QUOTED'), 'value');
  });
});

describe('parseServiceContractTable()', () => {
  it('parses the three approved services from the contract document', () => {
    const parsed = parseServiceContractTable(bundle.contractsDocText);

    assert.equal(parsed.ok, true, parsed.error ?? '');
    assert.equal(parsed.rows.length, EXPECTED_SERVICES.length);

    for (const expected of EXPECTED_SERVICES) {
      const row = parsed.rows.find((candidate) => candidate.service === expected.service);
      assert.ok(row, `missing row for ${expected.service}`);
      assert.equal(row.database, expected.database);
      assert.equal(row.role, expected.role);
      assert.equal(row.port, expected.port);
      assert.equal(row.portEnvVar, expected.portEnvVar);
      assert.equal(row.passwordEnvVar, expected.passwordEnvVar);
    }
  });

  it('reports an empty document instead of throwing', () => {
    const parsed = parseServiceContractTable('');

    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.rows, []);
    assert.match(parsed.error, /empty/);
  });

  it('reports a document without the service table', () => {
    const parsed = parseServiceContractTable('# Contract\n\nNo table here.\n');

    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /no service table/);
  });
});

describe('checkServiceContracts() — DB / role / port drift is caught', () => {
  it('accepts the real document against the real infrastructure files', () => {
    const result = checkServiceContracts(
      bundle.contractsDocText,
      bundle.composeText,
      bundle.envExampleText,
    );

    assert.equal(result.ok, true, result.errors.join('; '));
    assert.equal(result.rows.length, EXPECTED_SERVICES.length);
  });

  it('rejects a wrong database name in the document (graph_db -> graphdb)', () => {
    const drifted = bundle.contractsDocText.replace(
      '| `graph_db` | `graph_svc` |',
      '| `graphdb` | `graph_svc` |',
    );
    assert.notEqual(drifted, bundle.contractsDocText, 'the fixture mutation must apply');

    const result = checkServiceContracts(drifted, bundle.composeText, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((message) => message.includes('graphdb')),
      `expected a database-drift error, got: ${result.errors.join(' | ')}`,
    );
  });

  it('rejects a wrong role in the document (post_svc -> post_service)', () => {
    const drifted = bundle.contractsDocText.replace(
      '| `post_db` | `post_svc` |',
      '| `post_db` | `post_service` |',
    );
    assert.notEqual(drifted, bundle.contractsDocText);

    const result = checkServiceContracts(drifted, bundle.composeText, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('post_service')));
  });

  it('rejects a wrong port in the document (3002 -> 3012)', () => {
    const drifted = bundle.contractsDocText.replace(
      '| `3002` (`GRAPH_SERVICE_PORT`) |',
      '| `3012` (`GRAPH_SERVICE_PORT`) |',
    );
    assert.notEqual(drifted, bundle.contractsDocText);

    const result = checkServiceContracts(drifted, bundle.composeText, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('3012')));
  });

  it('rejects a port drift coming from .env.example instead of the document', () => {
    const driftedEnv = bundle.envExampleText.replace(
      'INTERACT_SERVICE_PORT=3004',
      'INTERACT_SERVICE_PORT=3014',
    );
    assert.notEqual(driftedEnv, bundle.envExampleText);

    const result = checkServiceContracts(bundle.contractsDocText, bundle.composeText, driftedEnv);

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some(
        (message) => message.includes('INTERACT_SERVICE_PORT') && message.includes('3014'),
      ),
      `expected an env drift error, got: ${result.errors.join(' | ')}`,
    );
  });

  it('rejects a database drift coming from infra/docker-compose.yml', () => {
    const driftedCompose = bundle.composeText.replace(
      'GRAPH_DB_NAME: ${GRAPH_DB_NAME:-graph_db}',
      'GRAPH_DB_NAME: ${GRAPH_DB_NAME:-graphdb}',
    );
    assert.notEqual(driftedCompose, bundle.composeText);

    const result = checkServiceContracts(bundle.contractsDocText, driftedCompose, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('GRAPH_DB_NAME')));
  });

  it('rejects a service that disappears from the document', () => {
    const withoutInteraction = bundle.contractsDocText
      .split('\n')
      .filter((line) => !line.includes('`interaction-service` | `3004`'))
      .join('\n');
    assert.notEqual(withoutInteraction, bundle.contractsDocText);

    const result = checkServiceContracts(withoutInteraction, bundle.composeText, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('interaction-service')));
  });
});

describe('checkApprovedBaseline() — infrastructure drift is caught', () => {
  it('accepts the real infrastructure files', () => {
    const result = checkApprovedBaseline(bundle.composeText, bundle.envExampleText);

    assert.equal(result.ok, true, result.errors.join('; '));
  });

  it('rejects a port drift inside .env.example', () => {
    const driftedEnv = bundle.envExampleText.replace(
      'GRAPH_SERVICE_PORT=3002',
      'GRAPH_SERVICE_PORT=3007',
    );

    const result = checkApprovedBaseline(bundle.composeText, driftedEnv);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('GRAPH_SERVICE_PORT')));
  });

  it('rejects a role drift inside docker-compose.yml', () => {
    const driftedCompose = bundle.composeText.replace(
      'POST_DB_USER: ${POST_DB_USER:-post_svc}',
      'POST_DB_USER: ${POST_DB_USER:-post_owner}',
    );

    const result = checkApprovedBaseline(driftedCompose, bundle.envExampleText);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('POST_DB_USER')));
  });
});

describe('checkDdlFile() / checkDdlSet()', () => {
  const graphDdl = () => bundle.sqlFiles.find((file) => file.path.endsWith('graph_db.sql')).text;
  const graphOptions = () => ({ path: 'docs/contracts/sql/graph_db.sql', database: 'graph_db' });

  it('accepts every real reference DDL file', () => {
    const checks = checkDdlSet(bundle.sqlFiles);

    assert.equal(checks.length, EXPECTED_SERVICES.length);
    for (const check of checks) {
      assert.equal(check.ok, true, `${check.id} failed: ${check.errors.join('; ')}`);
    }
  });

  it('rejects DDL that is not idempotent (IF NOT EXISTS removed)', () => {
    const broken = graphDdl().replace(
      'CREATE TABLE IF NOT EXISTS follows',
      'CREATE TABLE follows',
    );
    assert.notEqual(broken, graphDdl(), 'the fixture mutation must apply');

    const result = checkDdlFile(broken, graphOptions());

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((message) => message.includes('IF NOT EXISTS')),
      `expected an idempotency error, got: ${result.errors.join(' | ')}`,
    );
  });

  it('rejects DDL that uses DROP / TRUNCATE / DELETE', () => {
    const withDrop = `${graphDdl()}\nDROP TABLE IF EXISTS follows;\n`;

    const result = checkDdlFile(withDrop, graphOptions());

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('destructive')));
  });

  it('rejects DDL that creates roles/databases or grants privileges', () => {
    const withGrant = `${graphDdl()}\nGRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO graph_svc;\n`;

    const result = checkDdlFile(withGrant, graphOptions());

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('grant privileges')));
  });

  it('rejects a cross-database statement (post_db.posts referenced from graph_db)', () => {
    const crossDb = `${graphDdl()}\nSELECT id FROM post_db.posts;\n`;

    const result = checkDdlFile(crossDb, graphOptions());

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('post_db')));
  });

  it('does NOT flag prose that merely mentions another database in a comment', () => {
    const prose = '-- never join into post_db.posts from here\n';
    const result = checkDdlFile(`${prose}${graphDdl()}`, graphOptions());

    assert.equal(result.ok, true, result.errors.join('; '));
  });

  it('rejects DDL containing a real-looking credential', () => {
    const withSecret = `${graphDdl()}\n-- ${FAKE_CREDENTIALS.sqlPasswordClause}\n`;
    const result = checkDdlFile(withSecret, graphOptions());

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('secret/credential pattern')));
  });

  it('rejects an inline DSN password in the DDL comments', () => {
    const graphText = bundle.sqlFiles.find((file) => file.path.endsWith('graph_db.sql')).text;
    const withDsn = `${graphText}\n-- ${FAKE_CREDENTIALS.dsnWithPassword}\n`;

    const result = checkDdlFile(withDsn, {
      path: 'docs/contracts/sql/graph_db.sql',
      database: 'graph_db',
    });

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('inline DSN password')));
  });

  it('rejects an empty or missing DDL file', () => {
    const empty = checkDdlFile('', graphOptions());
    assert.equal(empty.ok, false);
    assert.ok(empty.errors.some((message) => message.includes('missing or empty')));
  });

  it('reports a missing DDL file in the set and an unexpected extra file', () => {
    const withoutInteract = bundle.sqlFiles.filter((file) => !file.path.endsWith('interact_db.sql'));
    const missing = checkDdlSet(withoutInteract);

    assert.equal(missing.length, EXPECTED_SERVICES.length);
    assert.equal(missing.filter((check) => check.ok).length, EXPECTED_SERVICES.length - 1);
    assert.ok(
      missing.some((check) => check.errors.some((message) => message.includes('interact_db.sql'))),
    );

    const withExtra = checkDdlSet([
      ...bundle.sqlFiles,
      { path: 'docs/contracts/sql/extra_db.sql', text: 'CREATE TABLE IF NOT EXISTS x (id uuid);\n' },
    ]);
    assert.ok(withExtra.some((check) => check.ok === false));
  });
});

describe('findSecretPatterns()', () => {
  it('finds nothing in the real DDL files', () => {
    for (const sqlFile of bundle.sqlFiles) {
      assert.deepEqual(findSecretPatterns(sqlFile.text), [], `${sqlFile.path} must be secret-free`);
    }
  });

  it('detects the common credential shapes', () => {
    assert.ok(findSecretPatterns(FAKE_CREDENTIALS.dsnWithPassword).length > 0);
    assert.ok(findSecretPatterns(FAKE_CREDENTIALS.sqlPasswordClause).length > 0);
    assert.ok(findSecretPatterns(FAKE_CREDENTIALS.awsAccessKeyId).length > 0);
    assert.ok(findSecretPatterns(FAKE_CREDENTIALS.privateKeyHeader).length > 0);
    assert.ok(findSecretPatterns(FAKE_CREDENTIALS.githubToken).length > 0);
  });

  it('does not flag environment variable names or placeholders', () => {
    assert.deepEqual(findSecretPatterns('GRAPH_DB_PASSWORD=<set-in-local-env>'), []);
    assert.deepEqual(findSecretPatterns('-- password comes from the environment'), []);
  });
});

describe('checkSopV3()', () => {
  it('accepts the real SOP v3 with all eight steps', () => {
    const result = checkSopV3(bundle.sopV3Text);

    assert.equal(result.ok, true, result.errors.join('; '));
    assert.deepEqual(result.steps, [...SOP_V3_STEP_NUMBERS]);
  });

  it('rejects a SOP that lost a step (step 6 removed)', () => {
    const withoutStep6 = bundle.sopV3Text
      .split('\n')
      .filter((line) => !line.startsWith('| 6 | **Cổng 6'))
      .join('\n');
    assert.notEqual(withoutStep6, bundle.sopV3Text, 'the fixture mutation must apply');

    const result = checkSopV3(withoutStep6);

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('step 6')));
    assert.ok(result.errors.some((message) => message.includes('exactly 8 steps')));
    assert.equal(result.steps.includes(6), false);
    assert.deepEqual(
      result.steps,
      SOP_V3_STEP_NUMBERS.filter((step) => step !== 6),
    );
  });

  it('rejects a SOP that no longer forbids merging at step 5', () => {
    // Strip every spelling of the prohibition so the rule regex cannot match by accident.
    const softened = bundle.sopV3Text
      .split('\n')
      .filter((line) => !/c[ẤA]M\s*merge|kh[ÔO]NG\s*merge/i.test(line))
      .join('\n');
    assert.notEqual(softened, bundle.sopV3Text, 'the fixture mutation must apply');
    assert.equal(/c[ẤA]M\s*merge|kh[ÔO]NG\s*merge/i.test(softened), false);

    const result = checkSopV3(softened);

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((message) => message.includes('no merge at step 5')),
      `expected a missing-rule error, got: ${result.errors.join(' | ')}`,
    );
  });

  it('rejects a SOP that dropped the tool-call budget or the working-tree secret scan', () => {
    const withoutBudget = bundle.sopV3Text.replace(/40\s*tool\s*calls?/gi, 'many tool calls');

    const result = checkSopV3(withoutBudget);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('tool-call budget')));

    const withoutWorktreeScan = bundle.sopV3Text.replace(/--no-git/g, '--worktree');

    const result2 = checkSopV3(withoutWorktreeScan);
    assert.equal(result2.ok, false);
    assert.ok(result2.errors.some((message) => message.includes('working-tree secret scan')));
  });

  it('rejects an empty SOP document', () => {
    const result = checkSopV3('');

    assert.equal(result.ok, false);
    assert.deepEqual(result.steps, []);
  });
});

describe('verifyContracts() — aggregate gate behaviour', () => {  it('turns RED as soon as one contract artefact is broken', () => {
    const result = verifyContracts({
      ...bundle,
      schemaText: JSON.stringify({
        ...JSON.parse(bundle.schemaText),
        required: ['eventId'],
      }),
      sopV3Text: bundle.sopV3Text.split('\n')
        .filter((line) => !line.startsWith('| 8 | **Cổng 8'))
        .join('\n'),
    });

    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(errorsOf(result, (check) => check.id === 'C1').length > 0);
    assert.ok(errorsOf(result, (check) => check.id === 'C5').length > 0);
    assert.match(renderReport(result), /RESULT: RED$/);
  });

  it('reports a missing file as a RED result instead of throwing', () => {
    const result = verifyContracts({});

    assert.equal(result.ok, false);
    assert.match(renderReport(result), /RESULT: RED$/);
    assert.ok(result.errors.length >= 7);
  });

  it('catches every drift class the approved plan lists, one fixture per class', () => {
    const graphSql = bundle.sqlFiles.find((file) => file.path.endsWith('graph_db.sql'));
    const postSql = bundle.sqlFiles.find((file) => file.path.endsWith('post_db.sql'));

    const scenarios = [
      {
        name: 'missing core event',
        build: () => {
          const schema = JSON.parse(bundle.schemaText);
          schema.properties.eventType.enum = schema.properties.eventType.enum.filter(
            (name) => name !== 'user.unfollowed',
          );
          return { ...bundle, schemaText: JSON.stringify(schema) };
        },
        expectIn: '[C1]',
      },
      {
        name: 'wrong database (graph_db -> graphdb)',
        build: () => ({
          ...bundle,
          contractsDocText: bundle.contractsDocText.replace(
            '| `graph_db` | `graph_svc` |',
            '| `graphdb` | `graph_svc` |',
          ),
        }),
        expectIn: '[C2]',
      },
      {
        name: 'wrong port (3002 -> 3012)',
        build: () => ({
          ...bundle,
          contractsDocText: bundle.contractsDocText.replace(
            '| `3002` (`GRAPH_SERVICE_PORT`) |',
            '| `3012` (`GRAPH_SERVICE_PORT`) |',
          ),
        }),
        expectIn: '[C2]',
      },
      {
        name: 'non-idempotent DDL (IF NOT EXISTS removed)',
        build: () => ({
          ...bundle,
          sqlFiles: bundle.sqlFiles.map((file) =>
            file.path === graphSql.path
              ? { ...file, text: file.text.replace('CREATE TABLE IF NOT EXISTS follows', 'CREATE TABLE follows') }
              : file,
          ),
        }),
        expectIn: '[C4:graph_db.sql]',
      },
      {
        name: 'secret inside a DDL file',
        build: () => ({
          ...bundle,
          sqlFiles: bundle.sqlFiles.map((file) =>
            file.path === postSql.path
              ? { ...file, text: `${file.text}\n-- ${FAKE_CREDENTIALS.sqlPasswordClause}\n` }
              : file,
          ),
        }),
        expectIn: '[C4:post_db.sql]',
      },
      {
        name: 'missing SOP v3 step',
        build: () => ({
          ...bundle,
          sopV3Text: bundle.sopV3Text
            .split('\n')
            .filter((line) => !line.startsWith('| 7 | **Merge + xác nhận'))
            .join('\n'),
        }),
        expectIn: '[C5]',
      },
    ];

    for (const scenario of scenarios) {
      const result = verifyContracts(scenario.build());
      assert.equal(result.ok, false, `${scenario.name} must turn the gate RED`);
      assert.ok(
        result.errors.some((message) => message.startsWith(scenario.expectIn)),
        `${scenario.name} must be reported by ${scenario.expectIn}, got: ${result.errors.join(' | ')}`,
      );
    }
  });
});

// probe: aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
