# Phase 1 Master Plan — Social Network Microservices (8 Đợt)

| Field | Value |
| --- | --- |
| Tài liệu | Master plan 8 đợt (Phase 1 → Phase 3) của dự án mạng xã hội `social-test` |
| Work item | `issue-1796369063455819339` (source: local, external ID: none) |
| Bound repository | <https://github.com/nhatnam201104/social-test> (PUBLIC) |
| Base branch | `main` |
| Runtime | Node.js 20 / 22 (ESM thuần), npm workspaces |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) |
| Trạng thái | Đợt 0 đóng qua SOP 6 bước; Đợt 1 → Đợt 7 chưa bắt đầu |
| Version | `v1.0` — ghi lại plan tổng đã được chủ dự án duyệt |

---

## 1. Kiến trúc & stack

| Lớp | Công nghệ | Ghi chú |
| --- | --- | --- |
| Runtime | Node.js 20.x / 22.x | native ESM, `node:test` built-in |
| Ngôn ngữ | TypeScript strict ESM | `module/moduleResolution: NodeNext`, `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` (`tsconfig.base.json`) |
| HTTP framework | **Fastify 5** | mỗi service một app factory dùng chung |
| Validation / config | **Zod** | schema là **source of truth**, config đọc & validate khi boot |
| Monorepo | **npm workspaces** (`packages/*`, `services/*`) | `packages/*` = thư viện dùng chung, `services/*` = deployable |
| Database | **PostgreSQL 16** (alpine) | **Database-per-Service** + role riêng từng service |
| Cache / bus | **Redis 7** (alpine) | cache, rate limit, event bus qua **Redis Streams** |
| Orchestration (local) | **Docker Compose** (`infra/docker-compose.yml`) | PostgreSQL + Redis, healthcheck cho cả hai |
| API contract | **OpenAPI 3.1** | sinh từ Zod schema của từng service |
| CI | GitHub Actions | Node 20/22 matrix, lint/typecheck/build/test, validate compose, gitleaks, compose runtime |
| Bảo mật | **gitleaks** (OSS 8.24.2) | quét toàn bộ lịch sử + working tree, 0 secret trong repo PUBLIC |

Cấu trúc thư mục mục tiêu:

```
packages/common        # @social/common: logger (pino + redact), errors, health, config (Zod)
services/api-gateway   # :3000
services/auth-user-service        # :3001
services/social-graph-service     # :3002
services/post-feed-service        # :3003
services/interaction-service      # :3004
services/notification-service     # :3005 (Phase 2)
services/media-service            # :3006 (Phase 2)
infra/docker-compose.yml
infra/postgres/init-dbs.sh
docs/plan/phase-1-plan.md
sops/social-test-delivery-sop.md
scripts/verify-foundation.sh
```

---

## 2. Bảng service & port

Port khớp `.env.example`; `3005` / `3006` sẽ được bổ sung vào `.env.example` ở **Đợt 5 / Đợt 6** (Đợt 0 chỉ khai báo `3000`–`3004`).

| # | Service (workspace) | Port | Database | Redis | Pha | Ghi chú |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `api-gateway` | `3000` | — (không sở hữu DB) | rate limit + cache response | 1 | điểm vào duy nhất, verify JWT, request-id |
| 2 | `auth-user-service` | `3001` | `auth_db` | cache session / refresh deny-list | 1 | đăng ký / đăng nhập / refresh, hồ sơ user |
| 3 | `social-graph-service` | `3002` | `graph_db` | cache follower count | 1 | follow / unfollow, followers / following |
| 4 | `post-feed-service` | `3003` | `post_db` | cache timeline | 1 | post CRUD, timeline (fan-out-on-read MVP) |
| 5 | `interaction-service` | `3004` | `interact_db` | like count + **Streams** phát event | 1 | like / unlike / comment, event `post.interaction.*` |
| 6 | `notification-service` | `3005` | — (consume Streams) | **Streams consumer** + fan-out | 2 | SSE tới client |
| 7 | `media-service` | `3006` | — | cache metadata | 2 | upload ảnh, lưu **MinIO** (S3-compatible) |

Port map của Đợt 0 (đã có trong `.env.example`):

| Biến | Giá trị |
| --- | --- |
| `API_GATEWAY_PORT` | `3000` |
| `AUTH_SERVICE_PORT` | `3001` |
| `GRAPH_SERVICE_PORT` | `3002` |
| `POST_SERVICE_PORT` | `3003` |
| `INTERACT_SERVICE_PORT` | `3004` |

---

## 3. Database-per-Service (Đợt 0 đã dựng)

`infra/postgres/init-dbs.sh` tạo **4 database** + **4 role** riêng, mỗi role chỉ có quyền trên DB của mình (`REVOKE ALL … FROM PUBLIC` + `GRANT ALL … TO <role>`). Script dùng `format(%I/%L)` + `\gexec` để chống SQL injection qua biến môi trường.

| Database | Role | Dùng bởi | Port nội bộ |
| --- | --- | --- | --- |
| `auth_db` | `auth_svc` | `auth-user-service` | `5432` |
| `graph_db` | `graph_svc` | `social-graph-service` | `5432` |
| `post_db` | `post_svc` | `post-feed-service` | `5432` |
| `interact_db` | `interact_svc` | `interaction-service` | `5432` |
| `postgres` (admin) | `social_admin` | quản trị local | `5432` |

Redis: `localhost:6379`, `--appendonly yes`, healthcheck `redis-cli ping`.

> Mật khẩu trong `.env.example` và trong compose chỉ là **placeholder `local_dev_*`** dùng cho máy local. Không có secret thật trong repo PUBLIC.

---

## 4. Bảng 8 đợt

| Đợt | Tên | Deliverable chính | Service / Port | Finish Condition chính |
| --- | --- | --- | --- | --- |
| **0** | **Nền tảng monorepo + Docker Compose + gitleaks/CI** | npm workspaces (`packages/*`, `services/*`), `@social/common` + unit test, `infra/docker-compose.yml` (PostgreSQL 4 DB + Redis, healthcheck), CI gồm gitleaks, plan + delivery SOP + verify script | — (không có service) | `npm ci && lint && typecheck && build && test:all` exit 0; compose config + runtime healthy; gitleaks no leaks; 4 file nền không đổi |
| **1** | **`api-gateway` + `auth-user-service`** (kèm **toolkit dùng chung**) | **Toolkit gộp vào đợt này**: Fastify app factory, Zod config factory theo service, error handler dùng `@social/common`, health routes, request-id, OpenAPI scaffolding (`@fastify/swagger`). `auth-user-service`: `auth_db` + migration, register/login/refresh, hash mật khẩu, JWT access/refresh, OpenAPI auth. `api-gateway`: routing, JWT guard, rate limit Redis, request-id propagation | `api-gateway:3000`, `auth-user-service:3001` | 2 service boot được, OpenAPI của 2 service sinh ra được, auth flow E2E tay qua gateway, test + lint + typecheck xanh; **xử lý nợ zod** |
| **2** | **`social-graph-service`** | `graph_db` + migration, follow/unfollow **idempotent**, followers/following phân trang, OpenAPI | `social-graph-service:3002` | test idempotency + phân trang xanh; OpenAPI cập nhật; gateway route mới |
| **3** | **`post-feed-service`** | `post_db` + migration, post CRUD, user timeline, kiểm tra quyền qua header do gateway truyền, OpenAPI | `post-feed-service:3003` | CRUD + timeline test xanh; ownership check; OpenAPI |
| **4** | **`interaction-service` + chốt E2E MVP Pha 1** | `interact_db` + migration, like/unlike (unique constraint), comment, counter cache Redis, phát event qua **Streams**, OpenAPI. **Chốt**: E2E full 5 service chạy trong CI, contract test OpenAPI, checklist release Pha 1 | `interaction-service:3004` | E2E 5 service xanh trong CI; 0 contract lệch; checklist Pha 1 ký |
| **5** | **`notification-service`** (Pha 2) | Consume Redis Streams từ `interaction-service`, fan-out, **SSE** đẩy tới client, OpenAPI | `notification-service:3005` | SSE E2E: like → nhận event; stream consumer không mất event khi restart |
| **6** | **`media-service`** (Pha 2) | Upload ảnh, validate MIME/size, lưu **MinIO**, trả URL gắn với post, OpenAPI | `media-service:3006` | Upload/download E2E qua MinIO trong CI; giới hạn dung lượng |
| **7** | **Web UI demo** (Pha 3) | UI tối giản (login, feed, post, like, notification) gọi qua `api-gateway` | — (dùng `api-gateway:3000`) | Demo chạy full stack local; không phát sinh secret |

Phân ranh pha (chống scope-creep):

| Pha | Đợt | Nội dung |
| --- | --- | --- |
| **Pha 1** | Đợt 0 → Đợt 4 | 5 service lõi **backend** + OpenAPI 3.1 + E2E |
| **Pha 2** | Đợt 5 – Đợt 6 | `notification-service` (SSE) + `media-service` (MinIO) |
| **Pha 3** | Đợt 7 | **Web UI demo** |

---

## 5. Năm quyết định đã chốt

- **D1 — Stack**: Node.js + TypeScript + **Fastify 5** + **Zod** (schema là source of truth), ESM thuần.
- **D2 — Monorepo npm workspaces**: `packages/*` = thư viện dùng chung, `services/*` = deployable; **không** cross-import giữa các service.
- **D3 — Database-per-Service**: một PostgreSQL 16 local, mỗi service **một DB + một role riêng**; cấm join/đọc DB của service khác, chỉ giao tiếp HTTP/event.
- **D4 — Redis 7**: cache + rate limit + **event bus (Streams)**; **không** thêm MQ ngoài (Kafka/RabbitMQ) trong Pha 1.
- **D5 — Pha 1 chỉ backend**: 5 service lõi + OpenAPI 3.1 + E2E; Web UI ở Pha 3; gate phải **máy kiểm chứng** (CI); 0 secret trong repo; 4 file nền Đợt 0 **bất biến**.

---

## 6. File nền bất biến (Đợt 0)

Bốn file sau **không được sửa** trong bất kỳ đợt nào (so blob hash với baseline `869e744`):

| # | Path |
| --- | --- |
| 1 | `src/health.js` |
| 2 | `test/health.test.js` |
| 3 | `.github/workflows/ci.yml` |
| 4 | `sops/social-test-cicd-sop.md` |

`README.md` chỉ được **thêm** dòng (0 dòng xoá). `package.json` chỉ được **thêm** script/key mới, **giữ nguyên** `scripts.test = "node --test"`.

---

## 7. Definition of Done (áp dụng cho mọi đợt)

Một đợt chỉ được coi là xong khi **tất cả** điều sau đúng:

1. `npm ci && npm run lint && npm run typecheck && npm run build && npm run test:all` → exit `0`.
2. `bash scripts/verify-foundation.sh` (hoặc `npm run verify:foundation`) → `RESULT: GREEN`, exit `0`.
3. `docker compose -f infra/docker-compose.yml config -q` → exit `0`; nếu có Docker thì `up -d --wait` healthy + đủ 4 DB + `down -v` sạch.
4. `gitleaks detect` toàn bộ lịch sử → `no leaks found`, exit `0`.
5. PR đi qua **SOP 6 bước** ([`sops/social-test-delivery-sop.md`](../../sops/social-test-delivery-sop.md)); **Release Manager** chỉ merge khi toàn bộ check xanh.
6. Sau merge: run CI trên commit merge của `main` xanh.
7. 4 file nền không đổi; `README.md` 0 dòng xoá; `scripts.test` không đổi.

---

## 8. Provenance

Bảng 8 đợt ở §4 là **plan tổng đã được chủ dự án duyệt** (nguồn: work item `issue-1796369063455819339`). Tài liệu này **ghi lại** plan đã duyệt để repo PUBLIC có nguồn tham chiếu; **không** phải bản đề xuất mới. Mọi thay đổi so với plan đã duyệt phải qua **Bước 2 — Duyệt** của SOP, không được tự ý thêm/bớt đợt.

---

## 9. Nợ kỹ thuật có chủ

| ID | Nợ | Phát hiện | Ảnh hưởng | Chủ sở hữu / hạn xử lý | Quyết định Đợt 0 |
| --- | --- | --- | --- | --- | --- |
| **TD-1** | `zod` **3.25.76** dính **GHSA-mrhx-c7xc-m3w5** ("Zod can exhaust memory while validating oversized constrained collections", CWE-770, CVSS 7.5, range **`<4.6.6`**) | `npm audit` (1 high, `isDirect: true`, `node_modules/zod`) | Chỉ khai thác được khi có endpoint validate payload lớn; **Đợt 0 chưa có endpoint nào của service** ⇒ rủi ro thực tế ~0 | **Đợt 1** — người implement toolkit + `auth-user-service` nâng `zod` lên `^4.6.7` và cập nhật `packages/common` (`config.ts` dùng Zod API) cùng lockfile | **ĐÃ ĐÓNG Ở Đợt 1a**: `packages/common` đã nâng `zod` lên `^4.6.7`, xử lý `issue.path` dạng `PropertyKey[]` (gồm `symbol`) và `npm audit --audit-level=high` = 0 lỗ hổng; phần toolkit + `auth-user-service` chuyển sang **Đợt 1b**. Trước đó **KHÔNG nâng ở Đợt 0** vì fix là **semver-major** (`4.6.7`, `isSemVerMajor: true`), sẽ đổi API `packages/common` + `package-lock.json`; Đợt 0 cam kết FC1 (`npm ci` reproducible) và **không** đổi dependency graph |
| **TD-2** | `main` chưa có branch protection | GitHub API: `rulesets` = `[]` | Có thể merge sớm nếu người vận hành bỏ qua bước | **Chủ dự án** — quyết định ngoài phạm vi các đợt | **Ngoài phạm vi Đợt 0**: không đổi settings; bù bằng **gate Release Manager** ở Bước 5 của SOP (chỉ merge khi mọi check `completed/success`) |

---

## 10. Change log

| Date (Asia/Ho_Chi_Minh) | Change | Author |
| --- | --- | --- |
| 2026-12-04 15:05 +07:00 | Tạo tài liệu: ghi lại plan 8 đợt đã duyệt, bảng service/port, DB-per-service, 5 quyết định, DoD, nợ TD-1/TD-2 | Microservice Engineer |
| 2026-12-07 10:30 +07:00 | Đợt 1b-i: thêm toolkit dùng chung `packages/service-kit` (Fastify 5 factory, request-id, log redaction, error handler, `/health` `/ready` `/openapi.json`) và `services/auth-user-service` (:3001, `auth_db`: migration idempotent, scrypt, JWT rotation/revocation/reuse detection) — không sửa bảng 8 đợt, không đụng `api-gateway` (thuộc 1b-ii) | Microservice Engineer |
| 2026-12-09 10:35 +07:00 | Đợt 1b-ii: thêm `services/api-gateway` (:3000 — strip `x-user-*`/`x-internal-*` theo ADR-0002, JWT guard `scope=access`, Redis Lua rate limit `429` theo ADR-0003, reverse proxy sang `auth-user-service`, `/health` `/ready` `/openapi.json`), cập nhật `.env.example`, `scripts/e2e-gateway.mjs`, `scripts/record-e2e-video.sh` và job CI `e2e-gateway` (xuất artifact video bằng chứng `e2e-gateway-evidence.mp4`) | Microservice Engineer |
