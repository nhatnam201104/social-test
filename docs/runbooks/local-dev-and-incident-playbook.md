# Runbook — Local dev & Incident playbook (Pha 1)

| Field | Value |
| --- | --- |
| Áp dụng cho | 5 service Pha 1: `api-gateway` (`:3000`), `auth-user-service` (`:3001`), `social-graph-service` (`:3002`), `post-feed-service` (`:3003`), `interaction-service` (`:3004`) |
| Hạ tầng | [`infra/docker-compose.yml`](../../infra/docker-compose.yml) — PostgreSQL 16 (`:5432`), Redis 7 (`:6379`) |
| Đối tượng | Microservice Engineer (dev), Release Manager (on-call Pha 1) |
| Quy trình gốc | [`sops/social-test-delivery-sop.md`](../../sops/social-test-delivery-sop.md) (6 bước) |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) — ghi mốc thời gian sự cố theo múi này |
| Trạng thái | Active |

---

## 1. Dựng môi trường local

### 1.1 Chuẩn bị

```bash
cd social-test
npm ci                       # cài dependency theo package-lock (không dùng npm install để sửa lock)
cp .env.example .env         # .env KHÔNG BAO GIỜ được commit
```

`.env` chỉ chứa **placeholder** (`local_dev_*`); nếu cần giá trị riêng cho máy mình thì sửa `.env`
local, **không** sửa `.env.example` và **không** commit `.env`.

### 1.2 Dựng PostgreSQL + Redis

```bash
npm run docker:up            # docker compose -f infra/docker-compose.yml up -d --wait
docker compose -f infra/docker-compose.yml ps          # cả 2 container phải "healthy"
npm run docker:down          # tắt, giữ volume
npm run docker:reset         # tắt + xoá volume (dựng lại từ init-dbs.sh)
```

`infra/postgres/init-dbs.sh` chỉ chạy khi volume còn trống — nó tạo **4 database + 4 role**:

| Database | Role | Service sở hữu | Port |
| --- | --- | --- | --- |
| `auth_db` | `auth_svc` | `auth-user-service` (`:3001`) | `5432` |
| `graph_db` | `graph_svc` | `social-graph-service` (`:3002`) | `5432` |
| `post_db` | `post_svc` | `post-feed-service` (`:3003`) | `5432` |
| `interact_db` | `interact_svc` | `interaction-service` (`:3004`) | `5432` |

Admin local: role `social_admin` trên database `postgres` — **không** dùng cho runtime service.
Redis: `localhost:6379`, `--appendonly yes`, healthcheck `redis-cli ping` → `PONG`.

### 1.3 Chạy service

| Service | Port | Biến port (`.env.example`) | Database |
| --- | --- | --- | --- |
| `api-gateway` | `3000` | `API_GATEWAY_PORT` | — (không sở hữu DB) |
| `auth-user-service` | `3001` | `AUTH_SERVICE_PORT` | `auth_db` |
| `social-graph-service` | `3002` | `GRAPH_SERVICE_PORT` | `graph_db` |
| `post-feed-service` | `3003` | `POST_SERVICE_PORT` | `post_db` |
| `interaction-service` | `3004` | `INTERACT_SERVICE_PORT` | `interact_db` |

Service nội bộ (`3001`–`3004`) **không** expose ra Internet; chỉ `api-gateway` (`:3000`) là điểm vào.

## 2. Checklist `/health` và `/ready`

Chạy sau mỗi lần boot, sau `docker:reset`, và trước khi mở PR:

```bash
for port in 3000 3001 3002 3003 3004; do
  printf 'health :%s -> ' "$port"; curl -fsS "http://localhost:${port}/health" || echo "FAIL"
  printf 'ready  :%s -> ' "$port"; curl -fsS "http://localhost:${port}/ready"  || echo "FAIL"
done
```

| Endpoint | Ý nghĩa | Kỳ vọng |
| --- | --- | --- |
| `/health` | Liveness — process còn sống | `200`, `{"service":"<tên>","status":"ok","timestamp":"..."}`; **không** kiểm tra dependency |
| `/ready` | Readiness — sẵn sàng nhận traffic | `200` khi mọi check `up`; `503` + `status:"degraded"` khi PostgreSQL/Redis `down` |

`/ready` dùng `runReadinessChecks()` của `@social/common` (timeout mỗi check 2000 ms) nên payload có
`checks.<dependency>.{status,latencyMs,error}`. Checklist:

- [ ] Cả 5 cổng `3000`–`3004` trả `/health` `200`.
- [ ] Cả 5 cổng trả `/ready` `200` (không có `degraded`).
- [ ] Log có `requestId` cho mỗi request (xem [`observability-and-slo.md`](./observability-and-slo.md)).
- [ ] `docker compose ... ps` báo `healthy` cho PostgreSQL và Redis.

## 3. Playbook sự cố

### 3.1 PostgreSQL không khởi tạo hoặc service không kết nối được

**Triệu chứng**: `/ready` = `503`, `checks.postgres.status = "down"`, log có
`password authentication failed for user "auth_svc"` hoặc `database "auth_db" does not exist`.

1. `docker compose -f infra/docker-compose.yml ps` — container `social-test-postgres` phải `healthy`;
   nếu `starting` quá 60 s → `docker compose logs postgres --tail 200`.
2. Kiểm tra 4 DB tồn tại:
   `docker compose -f infra/docker-compose.yml exec -T postgres psql -U social_admin -d postgres -Atc "SELECT datname FROM pg_database"`.
3. **Nguyên nhân thường gặp**: volume cũ được tạo trước khi `init-dbs.sh` thay đổi ⇒ script không
   chạy lại. Xử lý: `npm run docker:reset` rồi `npm run docker:up` (mất dữ liệu local — chấp nhận
   được ở dev; **không** làm trên môi trường có dữ liệu thật).
4. Nếu sai mật khẩu/role: đối chiếu `AUTH_DB_USER`/`AUTH_DB_PASSWORD` với `POSTGRES_*` trong `.env`
   local; sửa `.env` (không sửa compose trong PR tài liệu).
5. Migration lỗi: chạy lại migration của service (idempotent — xem
   [`docs/adr/0001-database-per-service-postgres.md`](../adr/0001-database-per-service-postgres.md));
   nếu vẫn lỗi, dừng service đó, **không** để service nhận traffic với schema nửa vời.

### 3.2 Redis gián đoạn hoặc `429` tăng vọt

**Triệu chứng**: `/ready` `503` ở service dùng Redis; log `ECONNREFUSED 127.0.0.1:6379`; tỉ lệ
`429` tăng đột biến dù traffic không tăng.

1. `docker compose -f infra/docker-compose.yml ps redis` và
   `docker compose -f infra/docker-compose.yml exec -T redis redis-cli ping` → phải là `PONG`.
2. Nếu `429` tăng vọt: kiểm tra khoá `ratelimit:*` (scope `ip`/`user`). Nguyên nhân thường gặp:
   client sau NAT/proxy dùng chung IP ⇒ rate limit theo `ip` đánh trúng cả nhóm; hoặc một client
   retry dồn dập. Xử lý: xác định `identifier` bị chặn, xác nhận đúng chính sách rồi mới nới ngưỡng
   (thay đổi ngưỡng phải qua PR, không chỉnh tay trên production).
3. Redis **không** là nguồn sự thật: khi Redis mất, gateway fail-open có kiểm soát (log `warn`),
   nghiệp vụ vẫn chạy; sau khi Redis trở lại phải kiểm tra `XPENDING` của stream để chắc consumer
   không bỏ sót sự kiện (xem [`docs/adr/0003-redis-rate-limit-and-streams.md`](../adr/0003-redis-rate-limit-and-streams.md)).
4. Nếu stream phình bộ nhớ: kiểm `XLEN`/`XINFO STREAM`, xác nhận `MAXLEN ~` còn hiệu lực và
   DLQ (`interaction:events:dlq`) không tăng liên tục.

### 3.3 Cảnh báo reuse refresh token

**Triệu chứng**: log/metric của `auth-user-service` ghi nhận **refresh token đã dùng** được dùng
lại, hoặc một `refreshToken` xuất hiện cho hai phiên khác nhau ⇒ dấu hiệu token bị đánh cắp.

1. Coi đây là **sự cố bảo mật**, không phải lỗi chức năng. Ghi mốc thời gian (Asia/Ho_Chi_Minh),
   `requestId`, `userId` liên quan.
2. **Thu hồi toàn bộ** refresh token của user đó (xoá trong Redis deny-list + đánh dấu token family
   bị compromise), buộc đăng nhập lại.
3. Rotate `JWT_REFRESH_SECRET` nếu nghi secret bị lộ (mọi phiên bị đăng xuất — chấp nhận được).
4. Kiểm tra log/`gitleaks` xem token có bị log ra không; nếu có ⇒ bật lại redaction
   (`refreshToken` **phải** nằm trong danh sách redact) rồi mới đóng sự cố.
5. Ghi biên bản + mở issue follow-up (thêm test phát hiện reuse, siết rate limit endpoint refresh).

### 3.4 Rollback / hotfix theo SOP v3

| Tình huống | Hành động |
| --- | --- |
| PR chưa merge, phát hiện lỗi | Sửa trên **cùng nhánh**, push thêm commit (không force push), để CI chạy lại |
| Đã merge, `main` đỏ hoặc lỗi nghiêm trọng | Mở **revert PR** base `main` (không `git reset`/force push `main`), chờ toàn bộ check xanh mới merge |
| Cần sửa gấp (hotfix) | Nhánh `hotfix/<mô-tả>` từ `main`, phạm vi **tối thiểu**, đủ 6 bước SOP: Plan ngắn → duyệt → implement → gate local → PR → merge khi xanh |
| Migration đã chạy lỗi | Rollback theo script rollback của chính migration đó; nếu chưa có thì **dừng**, viết rollback trước khi tiếp tục |
| Không thể xanh CI do lỗi hạ tầng CI | Ghi rõ trong PR, báo Release Manager; **không** merge khi đỏ, **không** bypass check |

Nguyên tắc bất biến: **không** force push, **không** merge khi CI đỏ, **không** sửa 4 file nền
(`src/health.js`, `test/health.test.js`, `.github/workflows/ci.yml`, `sops/social-test-cicd-sop.md`).

### 3.5 Nghi lộ secret trên repo PUBLIC

Repo là **PUBLIC** ⇒ mọi commit đã push đều coi như đã công khai. Quy trình (chi tiết chính sách ở
[`docs/adr/0004-public-repo-security-and-redaction.md`](../adr/0004-public-repo-security-and-redaction.md)):

1. **Xoay vòng trước, điều tra sau**: revoke credential nghi lộ, tạo giá trị mới ở nơi lưu trữ
   thật (không đưa giá trị mới vào repo).
2. Vô hiệu hoá phiên liên quan: rotate `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET`, xoá refresh token
   trong Redis, thu hồi token tích hợp.
3. **Không** rewrite lịch sử `main`/force push khi chưa có quyết định của chủ dự án: mặc định thêm
   commit loại bỏ và coi giá trị cũ **đã lộ vĩnh viễn**.
4. Chạy lại gate: `docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.24.2 detect --source=/repo --verbose --redact`
   (hoặc để CI job `Secret Scan (gitleaks)` làm căn cứ) + `node scripts/verify-repo-hygiene.mjs`.
5. Ghi biên bản sự cố (phát hiện / phạm vi / hành động / người thực hiện / thời điểm +07:00) và mở
   issue follow-up nếu cần thêm gate.

## 4. Kiểm chứng trước khi mở PR

```bash
npm ci && npm run lint && npm run typecheck && npm run build && npm run test:all
node scripts/verify-repo-hygiene.mjs          # phải in "HYGIENE: PASS"
bash scripts/verify-foundation.sh             # phải in "RESULT: GREEN"
npm audit --audit-level=high                  # phải exit 0
docker compose -f infra/docker-compose.yml config --quiet   # nếu máy có Docker CLI
```

Nếu sandbox **không** có Docker daemon hoặc `gitleaks`: ghi rõ `SKIP` trong báo cáo và để CI GitHub
Actions làm căn cứ authoritative (job `Validate Docker Compose`, `Compose Runtime`, `Secret Scan`).

## 5. Liên hệ & escalation

- Lỗi nghiệp vụ trong đợt hiện tại → Microservice Engineer phụ trách đợt đó.
- Merge/release và quyết định rollback production → Release Manager.
- Nghi lộ secret, mất dữ liệu, sự cố bảo mật → báo **ngay** chủ dự án (không chờ hết ca), kèm biên
  bản sự cố sơ bộ trong 24 h.
