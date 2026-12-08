# Minh chứng kiểm chứng — Đợt song song #2 (ADR · Runbook · Gate vệ sinh 0-dependency)

Tệp này là **minh chứng kiểm chứng** (evidence) cho Đợt song song #2, được bổ sung theo yêu cầu
của chủ dự án tại Cổng duyệt trước merge: *"cho tôi thêm 1 file minh chứng trước khi merge"*.
Nội dung ghi lại **kết quả thật** (lệnh + exit code + tóm tắt output) của lần chạy cuối cùng trên
nhánh làm việc, không phải mô tả mong muốn.

| Field | Value |
| --- | --- |
| Work item | `issue-1796625526748757889` (source: local, external ID: none) |
| Repo (PUBLIC) | `nhatnam201104/social-test` |
| Nhánh làm việc | `feature/requirement-7-20261207-1433` |
| Nhánh đích | `main` — baseline `7af1962` (không bị thay đổi) |
| Commit triển khai của đợt | `8a4827b` — `feat(docs): add ADR suite, ops runbooks and 0-dependency repo hygiene gate` |
| Commit minh chứng | commit **nối tiếp** trên cùng nhánh, chứa chính tệp này (`docs(runbooks): add verification evidence for parallel batch #2`); SHA đầy đủ xem `git log -1` / báo cáo Bước 5 |
| Thời điểm đo | 2026-12-08 11:00 (+07:00, `Asia/Ho_Chi_Minh`) |
| Người thực hiện | Microservice Engineer (Bước 3–4 của SOP v3) |
| Trạng thái | Toàn bộ gate khả dụng **exit 0**; Docker daemon **SKIP** (xem §6) |

---

## 1. Môi trường đo

| Thành phần | Giá trị thực đo | Ghi chú |
| --- | --- | --- |
| Node.js (matrix 1) | `v20.20.2` (npm `10.8.2`) | Tải binary chính thức, chạy local |
| Node.js (matrix 2) | `v22.23.5` (npm `10.9.9`) | Runtime mặc định của sandbox |
| `gitleaks` | `8.24.2` | Có sẵn local ⇒ **không** còn SKIP ở mục secret scan |
| Docker CLI / daemon | **không có** | `docker compose config` = SKIP, CI là authoritative (§6) |
| Hệ điều hành sandbox | Linux x64 | Không dựng `dockerd` trong `/tmp` theo SOP §5.2/§5.4 |

---

## 2. Kết quả từng lệnh kiểm chứng (exit code thật)

Chạy tuần tự trong `social-test/` trên **cả hai** phiên bản Node:

| # | Lệnh | Node 20.20.2 | Node 22.23.5 | Tóm tắt output |
| --- | --- | --- | --- | --- |
| 1 | `npm ci` | **0** | **0** | `added 126 packages` — không sửa `package-lock.json` |
| 2 | `npm run lint` | **0** | **0** | `eslint --no-error-on-unmatched-pattern packages services` — 0 error |
| 3 | `npm run typecheck` | **0** | **0** | `@social/common` → `tsc -p tsconfig.json --noEmit` |
| 4 | `npm run build` | **0** | **0** | `@social/common` → `tsc -p tsconfig.build.json` |
| 5 | `npm run test:all` | **0** | **0** | `# tests 55 / # pass 55 / # fail 0` + workspaces `# tests 21 / # pass 21 / # fail 0` |
| 6 | `npm audit --audit-level=high` | **0** | **0** | `found 0 vulnerabilities` |
| 7 | `node scripts/verify-repo-hygiene.mjs` | **0** | **0** | 4/4 check `PASS` → `HYGIENE: PASS` |
| 8 | `bash scripts/verify-foundation.sh` | **0** | **0** | `=== SUMMARY: 25 passed, 0 failed, 2 skipped ===` → `RESULT: GREEN` |

Chi tiết gate #7 (`node scripts/verify-repo-hygiene.mjs`) — phạm vi quét + từng check:

```text
scope: git ls-files (41 file(s) considered)

--- ADR suite (docs/adr) ---
PASS  ADR suite (docs/adr)

--- Runbooks vs infra/docker-compose.yml ---
PASS  Runbooks vs infra/docker-compose.yml

--- Environment file hygiene ---
PASS  Environment file hygiene

--- Secret pattern hygiene ---
PASS  Secret pattern hygiene

HYGIENE: PASS
```

Hai mục `SKIP` của gate #8 là do sandbox **không có Docker daemon** (không phải lỗi của đợt này):

```text
SKIP  FC2/1 docker compose config -q
SKIP  FC2/2 compose runtime (2 healthy + 4 databases + clean down)
```

Phần gitleaks của gate #8 chạy **thật** và `PASS` (trước đây từng SKIP khi thiếu binary):

```text
--- FC4 — secret scan (gitleaks) ---
PASS  FC4/1 gitleaks detect (git history) found no leaks
PASS  FC4/2 gitleaks detect --no-git (working tree) found no leaks
```

---

## 3. `gitleaks` 8.24.2 — quét trực tiếp (history + working tree)

| Lệnh | Exit | Output rút gọn |
| --- | --- | --- |
| `gitleaks detect --source=. --verbose --redact` | **0** | `10 commits scanned.` · `scanned ~294318 bytes` · `no leaks found` |
| `gitleaks detect --source=. --no-git --verbose --redact` | **0** | `scanned ~350492 bytes` · `no leaks found` |

Quy ước chống false positive: mọi chuỗi có hình dạng credential trong `scripts/verify-repo-hygiene.mjs`
và `test/repo-hygiene.test.js` được **ghép động** lúc chạy (ví dụ `['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')`)
nên không tồn tại literal credential nào trong repo.

---

## 4. Danh sách tệp thay đổi (`origin/main...HEAD`)

`git diff --name-only origin/main...HEAD`:

```text
docs/adr/0001-database-per-service-postgres.md
docs/adr/0002-gateway-jwt-and-trusted-headers.md
docs/adr/0003-redis-rate-limit-and-streams.md
docs/adr/0004-public-repo-security-and-redaction.md
docs/adr/README.md
docs/runbooks/local-dev-and-incident-playbook.md
docs/runbooks/observability-and-slo.md
docs/runbooks/verification-evidence-batch-2.md
scripts/verify-repo-hygiene.mjs
test/repo-hygiene.test.js
```

`git diff --numstat origin/main...HEAD`:

| # | Tệp | +add | -del | Loại |
| --- | --- | --- | --- | --- |
| 1 | `docs/adr/0001-database-per-service-postgres.md` | +89 | -0 | A (new) |
| 2 | `docs/adr/0002-gateway-jwt-and-trusted-headers.md` | +71 | -0 | A (new) |
| 3 | `docs/adr/0003-redis-rate-limit-and-streams.md` | +87 | -0 | A (new) |
| 4 | `docs/adr/0004-public-repo-security-and-redaction.md` | +83 | -0 | A (new) |
| 5 | `docs/adr/README.md` | +96 | -0 | A (new) |
| 6 | `docs/runbooks/local-dev-and-incident-playbook.md` | +182 | -0 | A (new) |
| 7 | `docs/runbooks/observability-and-slo.md` | +132 | -0 | A (new) |
| 8 | `docs/runbooks/verification-evidence-batch-2.md` | +222 | -0 | A (new — tệp minh chứng bổ sung tại Cổng 6) |
| 9 | `scripts/verify-repo-hygiene.mjs` | +864 | -0 | A (new, mode `100755`) |
| 10 | `test/repo-hygiene.test.js` | +630 | -0 | A (new) |

**Tổng: 10 files changed, 2456 insertions(+), 0 deletions(-)** — 0 tệp bị sửa, 0 tệp
bị xoá, 0 dependency mới; `package.json` / `package-lock.json` giữ nguyên 100%.

> Ghi chú: 9 tệp đầu là phạm vi Đợt song song #2 đã duyệt tại Cổng 2; tệp thứ 10 là **minh chứng
> bổ sung** theo yêu cầu trực tiếp của chủ dự án trước khi merge, đặt trong `docs/runbooks/` để
> không phát sinh đường dẫn ngoài phạm vi FC5.

Kiểm tra vùng cấm (kỳ vọng: **rỗng**):

```bash
git diff --name-only origin/main...HEAD -- \
  src/health.js test/health.test.js .github/workflows/ci.yml sops/social-test-cicd-sop.md \
  package.json package-lock.json README.md .env.example .gitignore docs/plan \
  packages services infra .github docs/contracts sops \
  scripts/verify-foundation.sh scripts/verify-contracts.mjs test/contracts.test.js
# (không có output)
```

---

## 5. Đối chiếu quyết định Q&A của chủ dự án (Cổng 1 & Cổng 2)

| # | Quyết định đã duyệt | Cách thực hiện | Bằng chứng trong lần chạy này |
| --- | --- | --- | --- |
| **Q1** | **A** — `infra/docker-compose.yml` là nguồn sự thật cho 4 cặp DB/user + port hạ tầng; 5 port service `3000–3004` assert theo hằng số khớp plan §2/`.env.example` | `parseComposeContract()` đọc compose lúc chạy (không hardcode DB/user/port hạ tầng); `SERVICE_PORTS` là hằng số `3000–3004`; 2 runbook liệt kê đúng bảng | Gate #7 `PASS Runbooks vs infra/docker-compose.yml`; test `parseComposeContract()` (2 ca) + `checkRunbookDocuments()` (10 ca: 1 dương + 9 âm — lệch DB name / lệch role / DB tự bịa / lệch port hạ tầng / thiếu port service / thiếu service name / thiếu token) |
| **Q2** | **B** — **không** sửa `.github/workflows/*`, **mở issue riêng ngay** cho job CI hygiene | 0 thay đổi trong `.github/workflows/`; issue **[#6](https://github.com/nhatnam201104/social-test/issues/6)** đã mở (`state=open`) cho job `Verify repo hygiene` | `git diff --name-only origin/main...HEAD -- .github/` → rỗng; gate hygiene hiện phủ qua `npm run test:all` (test tự được `node --test` nhặt) |
| **Q3** | **A** — quét toàn repo (bỏ `node_modules`, `.git`, `dist*`, `coverage`), **chỉ** gọi `git ls-files` khi có `.git` | `runHygiene()` chọn `git ls-files` khi tồn tại `.git`, fallback duyệt filesystem; `.env` allow-list chỉ `.env.example` | Gate #7 in `scope: git ls-files (41 file(s) considered)`; test `checkEnvHygiene()` (6 ca) + `findSecretMatches()`/`checkSecretHygiene()` (6 ca) + `checkAdrSuite()` (7 ca), toàn bộ ca âm chạy **in-memory** (không `/tmp`, không mạng, không git) |
| **Q4** | **A** — nội dung tiếng Việt, heading tiếng Anh bắt buộc `Status`/`Context`/`Decision`/`Consequences`, tất cả `Accepted` | 4 ADR đủ 4 heading tiếng Anh, `Status: Accepted`, ngày `+07:00` | Gate #7 `PASS ADR suite (docs/adr)` (kiểm cả 4 heading, `Accepted`, và mọi liên kết tương đối trong `docs/adr/README.md`) |
| **Bổ sung** | *"cho tôi thêm 1 file minh chứng trước khi merge"* | Chính tệp này — `docs/runbooks/verification-evidence-batch-2.md` — nằm trong đường dẫn đã duyệt `docs/runbooks/*` nên FC5 vẫn thoả | `git diff --name-only origin/main...HEAD` ở §4 có đúng 1 tệp minh chứng mới, không phát sinh đường dẫn ngoài phạm vi |

---

## 6. Đối chiếu từng Finish Condition

| FC | Yêu cầu | Kết quả thực đo | Kết luận |
| --- | --- | --- | --- |
| **FC1** | `node scripts/verify-repo-hygiene.mjs` exit `0` | `HYGIENE: PASS`, exit **0** trên Node 20.20.2 và 22.23.5 | ✅ |
| **FC2** | `npm ci` → `lint` → `typecheck` → `build` → `test:all` exit `0` trên Node 20.x **và** 22.x | Cả 8 lệnh exit **0** trên **cả hai** runtime; `npm test` `55/55 pass`, workspaces `21/21 pass` | ✅ |
| **FC3** | `npm audit --audit-level=high` exit `0` | `found 0 vulnerabilities`, exit **0** | ✅ |
| **FC4** | `bash scripts/verify-foundation.sh` → `RESULT: GREEN`; `gitleaks` sạch | `25 passed, 0 failed, 2 skipped` → `RESULT: GREEN`; gitleaks 8.24.2 chạy **thật**: history `no leaks found` + worktree `no leaks found` | ✅ |
| **FC5** | `git diff --name-only origin/main...HEAD` chỉ gồm tệp mới thuộc `docs/adr/*`, `docs/runbooks/*`, `scripts/verify-repo-hygiene.mjs`, `test/repo-hygiene.test.js` | Xem §4: 9 tệp của đợt + 1 tệp minh chứng trong `docs/runbooks/`, **0** tệp ngoài phạm vi, **0** deletion, **0** trùng Issue #4/#5/#6 và 4 file nền | ✅ |
| **FC6** | Toàn bộ job CI trên PR và `main` đều `success` | Tại commit `8a4827b`: PR #7 **7/7** check `completed/success` và `main` **7/7** `success` (chi tiết §7). Commit minh chứng (nối tiếp) kích hoạt CI chạy lại trên cùng PR — cần xanh lại trước khi merge | ⏳ chờ CI cho commit mới |

---

## 7. Bằng chứng CI (authoritative) tại commit `8a4827b`

| # | Workflow | Job / Check | Trạng thái |
| --- | --- | --- | --- |
| 1 | CI | `Unit tests (node --test) (20.x)` | ✅ `completed/success` |
| 2 | CI | `Unit tests (node --test) (22.x)` | ✅ `completed/success` |
| 3 | CI Workspaces & Security | `Workspaces (Node 20.x)` | ✅ `completed/success` |
| 4 | CI Workspaces & Security | `Workspaces (Node 22.x)` | ✅ `completed/success` |
| 5 | CI Workspaces & Security | `Validate Docker Compose` | ✅ `completed/success` (authoritative cho `docker compose config`) |
| 6 | CI Workspaces & Security | `Secret Scan (gitleaks)` | ✅ `completed/success` (authoritative cho secret scan trên CI) |
| 7 | CI Workspaces & Security | `Compose Runtime (PostgreSQL + Redis)` | ✅ `completed/success` (authoritative cho compose runtime) |

| Mục | Giá trị |
| --- | --- |
| PR | <https://github.com/nhatnam201104/social-test/pull/7> — `state=open`, `merged=false`, `mergeable_state=clean` |
| Head SHA tại thời điểm đo | `8a4827b9958d34fbbb7b83fb861d8264d44aa67f` |
| Base SHA | `7af196292c7812c9a8df8a7d31c5a078126301ec` |
| `changed_files` / `+add` / `-del` (API) | `9` / `2234` / `0` (trước khi thêm tệp minh chứng này) |
| Workflow run `pull_request` | <https://github.com/nhatnam201104/social-test/actions/runs/47980364401> · <https://github.com/nhatnam201104/social-test/actions/runs/47980364333> |
| Workflow run `push` (`main`) | <https://github.com/nhatnam201104/social-test/actions/runs/47979993158> · <https://github.com/nhatnam201104/social-test/actions/runs/47979993224> |

---

## 8. Mục SKIP và căn cứ thay thế

| Mục | Lý do SKIP | Căn cứ authoritative |
| --- | --- | --- |
| `docker compose -f infra/docker-compose.yml config` | Sandbox **không có Docker CLI/daemon**; theo SOP §5.2/§5.4 **không** dựng `dockerd` trong `/tmp` | CI job `Validate Docker Compose` = `success` |
| Compose runtime (PostgreSQL + Redis + 4 DB) | Cùng lý do trên | CI job `Compose Runtime (PostgreSQL + Redis)` = `success` |
| CI chạy lại cho commit minh chứng | CI chỉ chạy sau khi push — Bước 5 (PR Publisher) thực hiện | Bước 5 push commit nối tiếp và theo dõi CI trên đúng PR #7 |

---

## 9. Cam kết bảo mật của tệp này

- Tệp này **không** chứa secret, token, mật khẩu hay private key thật; chỉ nêu **tên trường** cần
  redact (`password`, `passwordHash`, `authorization`, `cookie`, `token`, `refreshToken`, `secret`).
- Không có giá trị `.env` thật; `git ls-files` chỉ chứa `.env.example` (placeholder `local_dev_*`).
- Không `force push`, không merge, không sửa `main`, không đụng project khác.

---

## 10. Change log

| Ngày (Asia/Ho_Chi_Minh) | Thay đổi | Tác giả |
| --- | --- | --- |
| 2026-12-08 11:00 +07:00 | Tạo tệp minh chứng theo yêu cầu của chủ dự án trước khi merge: bảng lệnh + exit code trên Node 20/22, gitleaks 8.24.2, danh sách tệp, đối chiếu Q&A và Finish Condition | Microservice Engineer |
