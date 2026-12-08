/**
 * test/repo-hygiene.test.js — gate vệ sinh kiến trúc & bảo mật (0 dependency).
 *
 * Chạy tự động cùng `npm test` / `npm run test:all` (discovery `node --test`), không cần
 * sửa `package.json`. Toàn bộ ca âm tính chạy **in-memory** (không `/tmp`, không git,
 * không mạng, không Docker) — chỉ ca dương tính đọc repo thật theo `import.meta.url`.
 *
 * Lưu ý: mọi chuỗi dạng credential trong tệp này được **ghép động** từ các mảnh rời để
 * `gitleaks` luôn sạch trên repo PUBLIC.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADR_ENTRIES,
  ADR_INDEX_PATH,
  COMPOSE_PATH,
  RUNBOOK_REQUIREMENTS,
  SECRET_PATTERNS,
  SERVICE_PORTS,
  checkAdrSuite,
  checkEnvHygiene,
  checkRunbookDocuments,
  checkSecretHygiene,
  containsToken,
  extractRelativeLinks,
  extractSections,
  findSecretMatches,
  isRealEnvFile,
  listRepositoryFiles,
  missingRequiredSections,
  parseComposeContract,
  resolveRelativeLink,
  runHygiene,
} from '../scripts/verify-repo-hygiene.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ADR_0001 = 'docs/adr/0001-database-per-service-postgres.md';

const COMPOSE_FIXTURE = [
  'services:',
  '  postgres:',
  '    environment:',
  '      POSTGRES_USER: ${POSTGRES_USER:-social_admin}',
  '      AUTH_DB_NAME: ${AUTH_DB_NAME:-auth_db}',
  '      AUTH_DB_USER: ${AUTH_DB_USER:-auth_svc}',
  '      GRAPH_DB_NAME: ${GRAPH_DB_NAME:-graph_db}',
  '      GRAPH_DB_USER: ${GRAPH_DB_USER:-graph_svc}',
  '      POST_DB_NAME: ${POST_DB_NAME:-post_db}',
  '      POST_DB_USER: ${POST_DB_USER:-post_svc}',
  '      INTERACT_DB_NAME: ${INTERACT_DB_NAME:-interact_db}',
  '      INTERACT_DB_USER: ${INTERACT_DB_USER:-interact_svc}',
  '    ports:',
  '      - "${POSTGRES_PORT:-5432}:5432"',
  '  redis:',
  '    ports:',
  '      - "${REDIS_PORT:-6379}:6379"',
  '',
].join('\n');

function adrFixture(id, { status = 'Accepted', skipSection = null } = {}) {
  const body = [
    `# ${id} — Quyết định mẫu`,
    '',
    `- Status: ${status}`,
    '- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)',
    '',
    '## Status',
    '',
    skipSection === 'Status' ? '' : `${status} — hiệu lực cho Pha 1.`,
    '',
    '## Context',
    '',
    skipSection === 'Context' ? '' : 'Bối cảnh đủ dài để vượt ngưỡng độ dài tối thiểu của ADR.',
    '',
    '## Decision',
    '',
    skipSection === 'Decision' ? '' : 'Quyết định mẫu, viết ở thể khẳng định và có quy tắc rõ ràng.',
    '',
    '## Consequences',
    '',
    skipSection === 'Consequences'
      ? ''
      : 'Hệ quả tích cực, hệ quả tiêu cực và cách kiểm chứng quyết định này.',
    '',
    `Chi tiết bổ sung: quyết định này áp dụng cho 5 service Pha 1 của dự án mạng xã hội, ` +
      `bao gồm api-gateway, auth-user-service, social-graph-service, post-feed-service và ` +
      `interaction-service; mọi thay đổi phải đi qua quy trình 6 bước của SOP v3. Mã ${id} ` +
      'được dẫn chiếu trong chỉ mục ADR và trong các ADR liên quan. Đây là đoạn văn đủ dài để ' +
      'thỏa ngưỡng độ dài tối thiểu của một bản ghi quyết định kiến trúc.',
    '',
  ];
  return body.join('\n');
}

function adrIndexFixture({ linkOverrides = {} } = {}) {
  const rows = ADR_ENTRIES.map((entry) => {
    const target = linkOverrides[entry.id] ?? `./${entry.path.split('/').pop()}`;
    return `| ${entry.id} | [${entry.title}](${target}) | Accepted |`;
  });
  return [
    '# Architecture Decision Records',
    '',
    'Chỉ mục ADR của dự án.',
    '',
    '| ID | Tiêu đề | Trạng thái |',
    '| --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}

function validAdrContents({ linkOverrides } = {}) {
  const contents = { [ADR_INDEX_PATH]: adrIndexFixture({ linkOverrides }) };
  for (const entry of ADR_ENTRIES) {
    contents[entry.path] = adrFixture(entry.id);
  }
  return contents;
}

function runbookFixture(requirement, { omit = [] } = {}) {
  const lines = [
    `# ${requirement.name}`,
    '',
    'Tài liệu vận hành mẫu cho 5 service Pha 1 của dự án mạng xã hội social-test, dùng để kiểm',
    'thử in-memory cho script vệ sinh kiến trúc. Tài liệu liệt kê các service, cổng, database,',
    'role và port hạ tầng đúng như infra/docker-compose.yml khai báo.',
    '',
    '| Service | Port |',
    '| --- | --- |',
    ...SERVICE_PORTS.map((entry) => `| ${entry.service} | ${entry.port} |`),
    '',
    '| Database | Role | Port hạ tầng |',
    '| --- | --- | --- |',
    '| auth_db | auth_svc | 5432 |',
    '| graph_db | graph_svc | 5432 |',
    '| post_db | post_svc | 5432 |',
    '| interact_db | interact_svc | 5432 |',
    '',
    'Redis: localhost:6379 — port 6379 dùng cho cache, rate limit và Redis Streams.',
    '',
    'Endpoint: /health cho liveness và /ready cho readiness; log JSON có requestId, service,',
    'level, msg; redact: password, passwordHash, authorization, cookie, token, refreshToken,',
    'secret. Mục tiêu SLO/SLI tham chiếu: availability, p95 latency, error rate và 429.',
    '',
    'Quy trình kiểm chứng: chạy `npm ci && npm run lint && npm run typecheck && npm run build',
    '&& npm run test:all`, sau đó `node scripts/verify-repo-hygiene.mjs` phải in HYGIENE: PASS',
    'và `bash scripts/verify-foundation.sh` phải in RESULT: GREEN. Nếu máy không có Docker',
    'daemon hoặc gitleaks thì ghi rõ SKIP và để CI GitHub Actions làm căn cứ authoritative',
    'theo job Validate Docker Compose, Compose Runtime (PostgreSQL + Redis) và Secret Scan.',
    '',
    'Playbook sự cố: PostgreSQL không khởi tạo → kiểm tra volume cũ và chạy docker:reset;',
    'Redis gián đoạn hoặc 429 tăng vọt → kiểm tra khoá ratelimit:* và XPENDING của stream;',
    'cảnh báo reuse refresh token → thu hồi toàn bộ refresh token của user và rotate secret;',
    'rollback/hotfix → revert PR, không force push, không merge khi CI đỏ.',
    '',
  ].join('\n');

  return omit.reduce(
    (acc, token) => acc.split(String(token)).join(''),
    lines,
  );
}

function validRunbookContents(options = {}) {
  const contents = {};
  for (const requirement of RUNBOOK_REQUIREMENTS) {
    contents[requirement.path] = runbookFixture(requirement, options[requirement.path]);
  }
  return contents;
}

// ---------------------------------------------------------------- helpers (pure functions)

describe('pure helpers', () => {
  it('containsToken() matches whole tokens only', () => {
    assert.equal(containsToken('port 5432 ok', 5432), true);
    assert.equal(containsToken('port 15432 ok', 5432), false);
    assert.equal(containsToken('auth_db and graph_db', 'auth_db'), true);
    assert.equal(containsToken('xauth_db', 'auth_db'), false);
    assert.equal(containsToken('auth_svc2', 'auth_svc'), false);
  });

  it('extractSections() ignores headings inside fenced code blocks', () => {
    const markdown = [
      '## Status',
      'Accepted',
      '```markdown',
      '## Decision',
      '```',
      '## Context',
      'real context',
    ].join('\n');
    const sections = extractSections(markdown);

    // Only two real headings exist: the "## Decision" inside the fence is not a section,
    // so "Decision" must be reported as missing by the section contract.
    assert.equal(sections.size, 2);
    assert.equal(sections.has('decision'), false);
    assert.equal(sections.get('context')?.body, 'real context');
    assert.deepEqual(missingRequiredSections(markdown), ['Decision', 'Consequences']);
  });

  it('extractRelativeLinks() drops absolute URLs, anchors and code spans', () => {
    const markdown = [
      '[a](./0001-one.md)',
      '[b](https://example.com/x)',
      '[c](#section)',
      '`[d](./in-code.md)`',
      '[e](../runbooks/x.md#anchor)',
    ].join('\n');
    assert.deepEqual(extractRelativeLinks(markdown), ['./0001-one.md', '../runbooks/x.md#anchor']);
  });

  it('resolveRelativeLink() normalises against the document directory', () => {
    assert.equal(resolveRelativeLink(ADR_INDEX_PATH, './0001-x.md'), 'docs/adr/0001-x.md');
    assert.equal(resolveRelativeLink(ADR_INDEX_PATH, '../plan/phase-1-plan.md'), 'docs/plan/phase-1-plan.md');
    assert.equal(resolveRelativeLink(ADR_INDEX_PATH, './0001-x.md#status'), 'docs/adr/0001-x.md');
    assert.equal(
      resolveRelativeLink(ADR_INDEX_PATH, './0001-database-per-service-postgres.md'),
      ADR_0001,
    );
  });

  it('missingRequiredSections() reports absent and empty sections', () => {
    const markdown = ['## Status', '', '## Context', 'text'].join('\n');
    const missing = missingRequiredSections(markdown);

    assert.deepEqual(missing, ['Status (empty body)', 'Decision', 'Consequences']);
  });

  it('isRealEnvFile() allow-lists templates only', () => {
    assert.equal(isRealEnvFile('.env'), true);
    assert.equal(isRealEnvFile('.env.local'), true);
    assert.equal(isRealEnvFile('services/api-gateway/.env'), true);
    assert.equal(isRealEnvFile('.env.example'), false);
    assert.equal(isRealEnvFile('.env.sample'), false);
    assert.equal(isRealEnvFile('docs/runbooks/.env.template'), false);
    assert.equal(isRealEnvFile('README.md'), false);
  });
});

// --------------------------------------------------------------------------- ADR suite

describe('checkAdrSuite()', () => {
  it('passes on a complete, well-linked ADR set', () => {
    const result = checkAdrSuite({ contents: validAdrContents() });
    assert.equal(result.ok, true, result.failures.join('; '));
    assert.deepEqual(result.failures, []);
  });

  it('fails when an ADR misses a mandatory section (Decision)', () => {
    const contents = validAdrContents();
    contents[ADR_0001] = adrFixture('ADR-0001', { skipSection: 'Decision' });

    const result = checkAdrSuite({ contents });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((failure) => failure.includes(ADR_0001) && failure.includes('Decision')),
      result.failures.join('; '),
    );
  });

  it('fails when an ADR file is missing or empty', () => {
    const contents = validAdrContents();
    delete contents[ADR_0001];

    const missing = checkAdrSuite({ contents });
    assert.equal(missing.ok, false);
    assert.ok(missing.failures.some((failure) => failure.includes('missing or empty')));

    contents[ADR_0001] = '   \n\n';
    const empty = checkAdrSuite({ contents });
    assert.equal(empty.ok, false);
  });

  it('fails when the ADR status is not Accepted', () => {
    const contents = validAdrContents();
    contents[ADR_0001] = adrFixture('ADR-0001', { status: 'Proposed' });

    const result = checkAdrSuite({ contents });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('Status must be "Accepted"')));
  });

  it('fails when the index has a broken relative link', () => {
    const contents = validAdrContents();
    contents[ADR_INDEX_PATH] = adrIndexFixture({ linkOverrides: { 'ADR-0002': './0002-does-not-exist.md' } });

    const result = checkAdrSuite({ contents });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('broken relative link')));
  });

  it('fails when the index does not link an ADR entry at all', () => {
    const contents = validAdrContents();
    contents[ADR_INDEX_PATH] = [
      '# ADR',
      '',
      ...ADR_ENTRIES.map((entry) => `- ${entry.id}`),
      '',
    ].join('\n');

    const result = checkAdrSuite({ contents });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing relative link')));
  });

  it('fails when the index is missing entirely', () => {
    const contents = validAdrContents();
    delete contents[ADR_INDEX_PATH];

    const result = checkAdrSuite({ contents });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes(`${ADR_INDEX_PATH}: missing or empty`)));
  });
});

// ----------------------------------------------------------------------- compose contract

describe('parseComposeContract()', () => {
  it('extracts database/user pairs and infrastructure ports from compose defaults', () => {
    const contract = parseComposeContract(COMPOSE_FIXTURE);

    assert.deepEqual(contract.databases, [
      { prefix: 'AUTH', name: 'auth_db', user: 'auth_svc' },
      { prefix: 'GRAPH', name: 'graph_db', user: 'graph_svc' },
      { prefix: 'POST', name: 'post_db', user: 'post_svc' },
      { prefix: 'INTERACT', name: 'interact_db', user: 'interact_svc' },
    ]);
    assert.deepEqual(contract.ports, { POSTGRES: 5432, REDIS: 6379 });
  });

  it('returns empty results for content without compose defaults', () => {
    const contract = parseComposeContract('services: {}\n');
    assert.deepEqual(contract.databases, []);
    assert.deepEqual(contract.ports, {});
  });
});

// ---------------------------------------------------------------------------- runbooks

describe('checkRunbookDocuments()', () => {
  it('passes when both runbooks agree with the compose contract', () => {
    const result = checkRunbookDocuments({
      contents: validRunbookContents(),
      composeContent: COMPOSE_FIXTURE,
    });
    assert.equal(result.ok, true, result.failures.join('; '));
  });

  it('fails when a runbook is missing or empty', () => {
    const contents = validRunbookContents();
    delete contents[RUNBOOK_REQUIREMENTS[0].path];

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing or empty')));
  });

  it('fails when a database name drifts from infra/docker-compose.yml', () => {
    const contents = validRunbookContents({
      [RUNBOOK_REQUIREMENTS[0].path]: { omit: ['graph_db'] },
    });

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing database "graph_db"')));
  });

  it('fails when a database role drifts from infra/docker-compose.yml', () => {
    const contents = validRunbookContents({
      [RUNBOOK_REQUIREMENTS[0].path]: { omit: ['interact_svc'] },
    });

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing database role "interact_svc"')));
  });

  it('fails when a runbook invents a database that compose does not declare', () => {
    const contents = validRunbookContents();
    contents[RUNBOOK_REQUIREMENTS[0].path] += '\n| media_db | media_svc | 5432 |\n';

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('database "media_db"')));
    assert.ok(result.failures.some((failure) => failure.includes('database role "media_svc"')));
  });

  it('fails when an infrastructure port drifts from infra/docker-compose.yml', () => {
    const compose = COMPOSE_FIXTURE.replace('${POSTGRES_PORT:-5432}', '${POSTGRES_PORT:-15432}');
    const result = checkRunbookDocuments({ contents: validRunbookContents(), composeContent: compose });

    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing infrastructure port 15432')));
  });

  it('fails when a service port (3000-3004) is missing', () => {
    const contents = validRunbookContents({
      [RUNBOOK_REQUIREMENTS[1].path]: { omit: ['3004'] },
    });

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing service port 3004')));
  });

  it('fails when a service name is missing', () => {
    const contents = validRunbookContents({
      [RUNBOOK_REQUIREMENTS[1].path]: { omit: ['interaction-service'] },
    });

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing service name "interaction-service"')));
  });

  it('fails when a required observability token is missing (redaction list)', () => {
    const contents = validRunbookContents({
      [RUNBOOK_REQUIREMENTS[1].path]: { omit: ['refreshToken', 'p95'] },
    });

    const result = checkRunbookDocuments({ contents, composeContent: COMPOSE_FIXTURE });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('missing required token "refreshToken"')));
    assert.ok(result.failures.some((failure) => failure.includes('missing required token "p95"')));
  });

  it('fails when compose declares no database at all', () => {
    const result = checkRunbookDocuments({ contents: validRunbookContents(), composeContent: 'services: {}\n' });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes(`${COMPOSE_PATH}: cannot parse`)));
  });
});

// ------------------------------------------------------------------------- secret hygiene

// Credential-shaped fixtures are assembled at run time on purpose (repo PUBLIC, gitleaks).
const FAKE_PEM_MARKER = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const FAKE_AWS_KEY = ['AK', 'IA', 'IOSFODNN', '7EXAMPLE'].join('');
const FAKE_GITHUB_TOKEN = ['g', 'hp_', 'a'.repeat(36)].join('');
const FAKE_PASSWORD_ASSIGNMENT = [
  'password',
  '= "',
  'Zx9Qw2Lm5Rt8Yb3Vn6Kd1Pa4Sf7Gh0',
  '"',
].join('');
const PLACEHOLDER_PASSWORD_ASSIGNMENT = ['password', '=', 'local_dev_admin_pass'].join('');
const SHELL_DEFAULT_PASSWORD = ['AUTH_DB_PASSWORD:', ' ${AUTH_DB_PASSWORD:-', 'local_dev_auth_pass}'].join('');

describe('findSecretMatches() / checkSecretHygiene()', () => {
  it('exposes every secret pattern as a RegExp assembled at run time', () => {
    for (const pattern of SECRET_PATTERNS) {
      assert.ok(pattern.regex instanceof RegExp, `${pattern.id} must be a RegExp`);
      assert.equal(typeof pattern.id, 'string');
    }
  });

  it('detects a private key block without echoing the value', () => {
    const text = ['line 1', 'key:', FAKE_PEM_MARKER, 'MIIEow'].join('\n');
    const findings = findSecretMatches(text, 'docs/bad.md');

    assert.equal(findings.length, 1);
    assert.equal(findings[0].pattern, 'private-key-block');
    assert.equal(findings[0].line, 3, 'report the 1-based line of the key marker');
    assert.equal(JSON.stringify(findings).includes('MIIEow'), false);
  });

  it('detects an access-key-shaped value, a token-shaped value and a long assignment', () => {
    const text = [
      `aws: ${FAKE_AWS_KEY}`,
      `oauth: ${FAKE_GITHUB_TOKEN}`,
      FAKE_PASSWORD_ASSIGNMENT,
    ].join('\n');
    const ids = findSecretMatches(text, 'scripts/bad.mjs').map((finding) => finding.pattern);

    assert.ok(ids.includes('aws-access-key-id'), ids.join(','));
    assert.ok(ids.includes('github-token'), ids.join(','));
    assert.ok(ids.includes('secret-assignment'), ids.join(','));
  });

  it('accepts placeholders and shell/YAML default-value syntax', () => {
    const text = [PLACEHOLDER_PASSWORD_ASSIGNMENT, SHELL_DEFAULT_PASSWORD, 'token: <your-token>'].join('\n');
    assert.deepEqual(findSecretMatches(text, 'infra/docker-compose.yml'), []);
  });

  it('returns no findings for ordinary documentation', () => {
    const result = checkSecretHygiene({
      contents: {
        'docs/adr/README.md': '# ADR\n\nRedact: password, token, secret.\n',
      },
    });
    assert.equal(result.ok, true);
  });

  it('fails the aggregate check and names the offending file', () => {
    const result = checkSecretHygiene({
      contents: {
        'docs/adr/README.md': '# ADR\n',
        'scripts/leak.mjs': `const k = "${FAKE_AWS_KEY}";\n`,
      },
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures[0].startsWith('scripts/leak.mjs:1:'));
    assert.equal(result.failures.join(' ').includes(FAKE_AWS_KEY), false);
  });
});

// ----------------------------------------------------------------------- environment files

describe('checkEnvHygiene()', () => {
  const GITIGNORE = ['node_modules/', '.env', '.env.*', '!.env.example'].join('\n');

  it('passes when only the template is tracked and .gitignore keeps the rule', () => {
    const result = checkEnvHygiene({
      trackedFiles: ['.env.example', 'README.md', 'package.json'],
      gitignoreContent: GITIGNORE,
    });
    assert.equal(result.ok, true, result.failures.join('; '));
  });

  it('fails when a real .env file is tracked', () => {
    const result = checkEnvHygiene({
      trackedFiles: ['.env', '.env.example'],
      gitignoreContent: GITIGNORE,
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('.env: real environment file is tracked')));
  });

  it('fails when a nested .env file is tracked', () => {
    const result = checkEnvHygiene({
      trackedFiles: ['services/api-gateway/.env.local'],
      gitignoreContent: GITIGNORE,
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('services/api-gateway/.env.local')));
  });

  it('falls back to the working tree when git is unavailable', () => {
    const result = checkEnvHygiene({
      trackedFiles: null,
      worktreeFiles: ['.env', '.env.example'],
      gitignoreContent: GITIGNORE,
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('present in the working tree')));
  });

  it('fails when .gitignore dropped the .env rule', () => {
    const result = checkEnvHygiene({
      trackedFiles: ['.env.example'],
      gitignoreContent: ['node_modules/', 'dist/'].join('\n'),
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures.some((failure) => failure.includes('no rule ignoring ".env"')));
  });

  it('fails when .gitignore is missing', () => {
    const result = checkEnvHygiene({ trackedFiles: [], gitignoreContent: '' });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures, ['.gitignore: missing or empty']);
  });
});

// ------------------------------------------------------------------- positive repo checks

describe('repository hygiene (positive, real checkout)', () => {
  it('runHygiene() passes on the current repository', () => {
    const report = runHygiene({ rootDir: REPO_ROOT });

    assert.equal(report.ok, true, JSON.stringify(report.checks, null, 2));
    assert.equal(report.checks.length, 4);
    for (const check of report.checks) {
      assert.equal(check.ok, true, `${check.name}: ${(check.failures ?? []).join('; ')}`);
    }
  });

  it('runHygiene() reports the scan scope it used', () => {
    const report = runHygiene({ rootDir: REPO_ROOT });
    assert.ok(['git ls-files', 'filesystem walk (no .git)'].includes(report.scope));
    assert.ok(report.scopedFiles > 0);
  });

  it('the real ADR suite exists on disk and satisfies the contract', () => {
    const contents = { [ADR_INDEX_PATH]: readFileSync(resolve(REPO_ROOT, ADR_INDEX_PATH), 'utf8') };
    for (const entry of ADR_ENTRIES) {
      contents[entry.path] = readFileSync(resolve(REPO_ROOT, entry.path), 'utf8');
    }

    const result = checkAdrSuite({
      contents,
      existingPaths: listRepositoryFiles(REPO_ROOT),
    });
    assert.equal(result.ok, true, result.failures.join('; '));
  });

  it('the real runbooks agree with the real infra/docker-compose.yml', () => {
    const contents = {};
    for (const requirement of RUNBOOK_REQUIREMENTS) {
      contents[requirement.path] = readFileSync(resolve(REPO_ROOT, requirement.path), 'utf8');
    }

    const result = checkRunbookDocuments({
      contents,
      composeContent: readFileSync(resolve(REPO_ROOT, COMPOSE_PATH), 'utf8'),
    });
    assert.equal(result.ok, true, result.failures.join('; '));
  });

  it('the real compose file publishes the parsable infrastructure ports', () => {
    const contract = parseComposeContract(readFileSync(resolve(REPO_ROOT, COMPOSE_PATH), 'utf8'));
    assert.deepEqual(contract.ports, { POSTGRES: 5432, REDIS: 6379 });
    assert.deepEqual(
      contract.databases.map((entry) => `${entry.name}/${entry.user}`),
      ['auth_db/auth_svc', 'graph_db/graph_svc', 'post_db/post_svc', 'interact_db/interact_svc'],
    );
  });
});
