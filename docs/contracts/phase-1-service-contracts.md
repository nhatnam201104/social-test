# Hợp đồng liên dịch vụ Pha 1 — `social-graph-service` · `post-feed-service` · `interaction-service`

| Field | Value |
| --- | --- |
| Tài liệu | Đặc tả hợp đồng API · Event · DB cho **Đợt 2, 3, 4** (Pha 1) |
| Work item | `issue-1796624335820913891` (source: local, external ID: none) |
| Bound repository | <https://github.com/nhatnam201104/social-test> (PUBLIC) |
| Base branch | `main` · Work branch `feature/requirement-6-20261207-1433` |
| Phạm vi | Hợp đồng tham chiếu — **không** chứa code service, **không** chứa secret |
| Trạng thái | `v1` — chốt tại Đợt song song 1c, dùng làm đầu vào cho Đợt 2–4 |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) |
| Ngày lập | 2026-12-07 14:33 +07:00 |

Tài liệu này là **nguồn sự thật duy nhất** cho 3 service tiếp theo. Đợt 2–4 implement theo đây;
mọi lệch hướng phải sửa tài liệu này trước (và cập nhật `scripts/verify-contracts.mjs`).

---

## 1. Bảng service — port · database · role · Redis

Nguồn đối chiếu: `infra/docker-compose.yml` (DB + user) và `.env.example` (port).
`scripts/verify-contracts.mjs` kiểm tra **tự động** bảng này khớp 100% với hai file trên.

| Service (workspace) | Port (env var) | Database | Role (user) | Password env var | Redis | Đợt |
| --- | --- | --- | --- | --- | --- | --- |
| `social-graph-service` | `3002` (`GRAPH_SERVICE_PORT`) | `graph_db` | `graph_svc` | `GRAPH_DB_PASSWORD` | cache follower/following count | **2** |
| `post-feed-service` | `3003` (`POST_SERVICE_PORT`) | `post_db` | `post_svc` | `POST_DB_PASSWORD` | cache timeline page | **3** |
| `interaction-service` | `3004` (`INTERACT_SERVICE_PORT`) | `interact_db` | `interact_svc` | `INTERACT_DB_PASSWORD` | counter like/comment + **Streams producer** | **4** |

Quy ước bắt buộc:

- **Database-per-Service (D3)**: mỗi service **chỉ** kết nối DB của mình qua `*_DATABASE_URL`.
  **CẤM** cross-DB join, **CẤM** `SELECT ... FROM other_db.table`, **CẤM** dùng chung role.
  Dữ liệu chéo service chỉ đến qua **HTTP** hoặc **event**.
- **Không** service nào tự tạo DB/role — `infra/postgres/init-dbs.sh` (Đợt 0) đã tạo sẵn 4 DB + 4 role.
- Migration của từng service nằm trong `services/<name>/migrations/` và **chỉ** chạm DB của mình.
- Mật khẩu **chỉ** đọc từ biến môi trường (`GRAPH_DB_PASSWORD`, …). Không hardcode, không log,
  không commit. Placeholder `local_dev_*` trong `.env.example` chỉ dùng cho máy local.

### 1.1 Header danh tính nội bộ do `api-gateway` set (bắt buộc Pha 1)

`api-gateway` (`:3000`) là điểm vào duy nhất và **luôn** set các header sau trước khi proxy:

| Header | Kiểu | Bắt buộc | Ý nghĩa |
| --- | --- | --- | --- |
| `x-request-id` | string `^[A-Za-z0-9._-]{1,128}$` | **có** | ID truy vết end-to-end. Gateway tái dùng giá trị client gửi nếu hợp lệ, ngược lại sinh `randomUUID()`. Downstream **phải** giữ nguyên, **không** sinh lại. Hằng số: `REQUEST_ID_HEADER` / `REQUEST_ID_PATTERN` (`@social/common`). |
| `x-user-id` | UUID | có (route cần auth) | User đã xác thực từ JWT access token. Service **tin** header này và **không** verify JWT lần nữa (gateway đã verify). |
| `x-user-roles` | CSV (`user,admin`) | có (route cần auth) | Danh sách role, phân tách bằng dấu phẩy, lowercase. Rỗng ⇒ không có role. |
| `x-internal-signature` | hex HMAC-SHA256 | **chưa enforce Pha 1** | HMAC của `${x-request-id}.${x-user-id}` với `INTERNAL_AUTH_SECRET`. Đặc tả sẵn; **enforce ở Đợt 4 (hardening)**. Pha 1: service **bỏ qua** nếu thiếu, nhưng **không** được từ chối request chỉ vì thiếu header này. |

Quy tắc:

1. Service **bỏ qua** `x-user-id` / `x-user-roles` do client gửi trực tiếp: chỉ tin khi request đến từ
   gateway (deploy private network, không expose port service ra ngoài).
2. Route không cần auth (health, OpenAPI) **không** đọc các header trên.
3. Thiếu `x-request-id` ⇒ service **tự sinh** `randomUUID()` (defensive, không fail request) và ghi log
   `requestId` đã dùng — hành vi khớp `resolveRequestId()` của `@social/common`.
4. Mọi response đều trả lại `x-request-id` trong header để client đối chiếu log.

---

## 2. Chuẩn URL & response

### 2.1 Prefix

- **Mọi** endpoint nghiệp vụ **bắt buộc** prefix `/api/v1/` (version trong path, không dùng header
  versioning ở Pha 1).
- Ngoài `/api/v1/` chỉ được 3 route hạ tầng: `/health/live`, `/health/ready`, `/openapi.json`
  (phục vụ healthcheck compose/CI và OpenAPI 3.1 sinh từ Zod).
- Gateway proxy giữ nguyên path: `GET http://localhost:3000/api/v1/posts/:id` →
  `GET http://post-feed-service:3003/api/v1/posts/:id`.

### 2.2 Success envelope

Danh sách có phân trang dùng đúng shape của `@social/common` (`buildPaginatedResponse`):

```json
{
  "data": [{ "id": "…" }],
  "page": { "limit": 20, "hasMore": true, "nextCursor": "eyJjcmVhdGVkQXQiOi…" }
}
```

- `limit`: 1–100, default `20` (`DEFAULT_PAGE_LIMIT` / `MAX_PAGE_LIMIT`).
- `cursor`: base64url của `{ "createdAt": "<ISO-8601 có offset>", "id": "<uuid>" }`
  (`encodeCursor` / `decodeCursor`). Cursor hỏng ⇒ `400 VALIDATION_ERROR` (`field: "cursor"`).
- Object đơn lẻ trả **trực tiếp** resource (không bọc `data`) trừ khi đặc tả riêng ghi khác.
- `204 No Content` cho thao tác idempotent không có body (unfollow, unlike, delete).

### 2.3 `ErrorEnvelope` (bắt buộc, tái sử dụng `@social/common`)

**Tất cả** lỗi (4xx/5xx) trả đúng shape `ErrorEnvelope` của `packages/common/src/errors.ts`:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "field": "body.body", "message": "Too small: expected string to have >=1 characters" }],
    "requestId": "0f3d1c2a-…"
  }
}
```

`code` **chỉ** thuộc tập `ErrorCode` (không tự bịa mã mới):

| `ErrorCode` | HTTP | Dùng khi | Helper |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Request sai ngữ nghĩa (không phải lỗi schema) | `badRequest()` |
| `VALIDATION_ERROR` | 400 | Zod schema fail (body/query/params) | `validationError()` / `formatErrorResponse(ZodError)` |
| `UNAUTHORIZED` | 401 | Thiếu/sai danh tính nội bộ (khi đã enforce) | `unauthorized()` |
| `FORBIDDEN` | 403 | Đã xác thực nhưng không có quyền (không phải owner) | `forbidden()` |
| `NOT_FOUND` | 404 | Resource không tồn tại hoặc đã bị xoá mềm | `notFound()` |
| `CONFLICT` | 409 | Vi phạm unique/trạng thái (ví dụ username trùng) | `conflict()` |
| `RATE_LIMITED` | 429 | Vượt rate limit (gateway chủ yếu) | `rateLimited()` |
| `INTERNAL_ERROR` | 500 | Lỗi không lường trước — **không** lộ stack/chi tiết DB | `formatErrorResponse(unknown)` |
| `SERVICE_UNAVAILABLE` | 503 | Phụ thuộc (DB/Redis) chưa sẵn sàng | `serviceUnavailable()` |

Quy tắc: `error.requestId` **luôn** bằng `x-request-id` của request; `error.details[].field` dùng
dot-path (`body.content`, `query.limit`); message là tiếng Anh, không chứa SQL/DSN/secret.

---

## 3. Endpoint cốt lõi

### 3.1 `social-graph-service` (`:3002`, `graph_db`, `graph_svc`) — Đợt 2

| Method | Path | Auth | Mô tả | Success |
| --- | --- | --- | --- | --- |
| `POST` | `/api/v1/follows` | ✅ | Follow **idempotent**: body `{ "followeeId": "<uuid>" }`, follower = `x-user-id`. Follow lại ⇒ 200 cùng record, **không** phát event lần 2. | `201` (mới) / `200` (đã tồn tại) |
| `DELETE` | `/api/v1/follows/:followeeId` | ✅ | Unfollow **idempotent**: xoá cạnh nếu có, không có cũng trả 204. | `204` |
| `GET` | `/api/v1/users/:userId/followers` | ✅ | Danh sách follower, phân trang cursor | `200` `PaginatedResponse<FollowUser>` |
| `GET` | `/api/v1/users/:userId/following` | ✅ | Danh sách đang follow, phân trang cursor | `200` `PaginatedResponse<FollowUser>` |
| `GET` | `/api/v1/users/:userId/follow-stats` | ✅ | `{ "followers": 12, "following": 34 }`, đọc Redis cache trước | `200` |

- Tự follow chính mình (`followerId == followeeId`) ⇒ `400 BAD_REQUEST`.
- `followeeId` không tồn tại ⇒ `404 NOT_FOUND` (tra qua HTTP tới `auth-user-service`, **không** join DB).
- Event phát ra: `user.followed`, `user.unfollowed` (xem §5 và `events-v1.schema.json`).

### 3.2 `post-feed-service` (`:3003`, `post_db`, `post_svc`) — Đợt 3

| Method | Path | Auth | Mô tả | Success |
| --- | --- | --- | --- | --- |
| `POST` | `/api/v1/posts` | ✅ | Tạo post. Body `{ "content": "…", "visibility": "public"\|"followers" }`. | `201` `Post` |
| `GET` | `/api/v1/posts/:postId` | ✅ | Chi tiết post (404 nếu đã xoá mềm) | `200` `Post` |
| `PATCH` | `/api/v1/posts/:postId` | ✅ owner | Sửa `content`/`visibility`. Không phải owner ⇒ `403 FORBIDDEN` | `200` `Post` |
| `DELETE` | `/api/v1/posts/:postId` | ✅ owner | Xoá mềm (`deleted_at`), idempotent | `204` |
| `GET` | `/api/v1/users/:userId/posts` | ✅ | Post của một user, cursor `(created_at, id) DESC` | `200` `PaginatedResponse<Post>` |
| `GET` | `/api/v1/feed/timeline` | ✅ | Timeline của `x-user-id` — **fan-out-on-read**: lấy following từ graph service rồi query `post_db` | `200` `PaginatedResponse<Post>` |

- Ownership check dựa **duy nhất** trên `x-user-id` (không có cột role ở `post_db`).
- Timeline **không** join `graph_db`: gọi `GET /api/v1/users/:userId/following` của
  `social-graph-service` (timeout 2s, 1 retry, cache 30s trong Redis). Graph service chết ⇒
  `503 SERVICE_UNAVAILABLE` (không trả timeline rỗng âm thầm).
- `content`: 1–5000 ký tự sau `trim`; `visibility` default `public`.
- Event phát ra: `post.created`, `post.deleted`.

### 3.3 `interaction-service` (`:3004`, `interact_db`, `interact_svc`) — Đợt 4

| Method | Path | Auth | Mô tả | Success |
| --- | --- | --- | --- | --- |
| `POST` | `/api/v1/posts/:postId/likes` | ✅ | Like **idempotent** — unique `(post_id, user_id)`. Like lại ⇒ 200 cùng record, **không** event thứ 2. | `201` (mới) / `200` (đã có) |
| `DELETE` | `/api/v1/posts/:postId/likes` | ✅ | Unlike idempotent | `204` |
| `GET` | `/api/v1/posts/:postId/likes` | ✅ | Ai đã like, cursor | `200` `PaginatedResponse<LikeUser>` |
| `GET` | `/api/v1/posts/:postId/likes/count` | ✅ | `{ "count": 7 }` từ Redis counter (fallback đếm DB) | `200` |
| `POST` | `/api/v1/posts/:postId/comments` | ✅ | Body `{ "content": "…", "parentCommentId": "<uuid>"\|null }` | `201` `Comment` |
| `GET` | `/api/v1/posts/:postId/comments` | ✅ | Cursor `(created_at, id) ASC` | `200` `PaginatedResponse<Comment>` |
| `DELETE` | `/api/v1/comments/:commentId` | ✅ owner | Xoá mềm comment | `204` |

- `content` comment: 1–2000 ký tự sau `trim`.
- Post không tồn tại ⇒ `404 NOT_FOUND` (query HTTP tới `post-feed-service`, **không** cross-DB).
- Event phát ra: `post.liked`, `post.commented`.

---

## 4. Redis Streams — chuẩn event bus Pha 1

Chuẩn chốt (Q2 phương án A — **một** stream chính + **một** DLQ):

| Hạng mục | Giá trị bắt buộc |
| --- | --- |
| Stream chính | `social:events:v1` |
| Dead-letter stream | `social:events:v1:dlq` |
| Consumer group | Theo **service tiêu thụ**, không theo producer: `notification-service`, `post-feed-service`, `social-graph-service` (Pha 2 mở thêm). Mỗi group đọc độc lập toàn bộ stream. |
| Consumer name | `<service>-<instance>-<pid>` (ví dụ `notification-service-1-4242`), **không** trùng giữa các replica |
| Field bắt buộc trong message | `eventId`, `eventType`, `version`, `occurredAt`, `requestId`, `producer`, `payload` (payload là JSON string) |
| Idempotency key | **`eventId`** (UUID v4). Consumer giữ bảng `processed_events(event_id PK, processed_at)` trong DB của mình; `INSERT … ON CONFLICT DO NOTHING` — 0 dòng ⇒ đã xử lý ⇒ `XACK` và bỏ qua. |
| Ack | `XACK` **chỉ sau** khi transaction của handler commit. Lỗi trước `XACK` ⇒ message ở lại PEL để retry. |
| Retry | Tối đa **5** lần (`MAX_RETRIES=5`), exponential backoff 200ms → 3.2s; đếm trong `retryCount` (field phụ do consumer ghi) |
| DLQ | Sau lần thứ 6 thất bại: `XADD social:events:v1:dlq` với nguyên message + `error` + `retryCount` + `failedAt`, rồi `XACK` stream chính để không head-of-line block |
| Trim | Producer dùng `XADD … MAXLEN ~ 100000` (approximate) để chặn phình bộ nhớ |
| Ordering | Chỉ đảm bảo theo thứ tự **một stream**; handler **không** được giả định ordering toàn cục giữa các event type |
| Outbox | Producer ghi event vào bảng `outbox_events` **cùng transaction** với dữ liệu nghiệp vụ, worker đọc outbox → `XADD` → đánh dấu `published_at`. Đảm bảo "0 mất event" khi restart. |
| Payload versioning | `version: 1` cố định Pha 1; breaking change ⇒ file schema mới `events-v2.schema.json`, **không** sửa tại chỗ |
| Redis key | Chỉ dùng namespace `social:`; **không** đặt key ngoài namespace |

Đặc tả envelope + 6 event: [`docs/contracts/events-v1.schema.json`](./events-v1.schema.json)
(JSON Schema Draft 2020-12).

Danh sách 6 sự kiện lõi (đúng, không thêm không bớt ở Pha 1):

| Event | Producer | Consumer Pha 1/2 | Ý nghĩa nghiệp vụ |
| --- | --- | --- | --- |
| `user.followed` | `social-graph-service` | `post-feed-service` (invalidate timeline cache), Pha 2 `notification-service` | Cạnh follow mới được tạo |
| `user.unfollowed` | `social-graph-service` | `post-feed-service`, Pha 2 `notification-service` | Cạnh follow bị xoá |
| `post.created` | `post-feed-service` | Pha 2 `notification-service`, `media-service` | Post mới được tạo |
| `post.deleted` | `post-feed-service` | `interaction-service` (dọn counter), Pha 2 `notification-service` | Post bị xoá mềm |
| `post.liked` | `interaction-service` | Pha 2 `notification-service` (SSE) | Like đầu tiên của cặp (post, user) |
| `post.commented` | `interaction-service` | Pha 2 `notification-service` (SSE) | Comment mới |

---

## 5. Database schema tham chiếu

DDL tham khảo idempotent (`CREATE TABLE IF NOT EXISTS`), **không** phải migration chạy tự động:

| File | Database | Bảng chính |
| --- | --- | --- |
| [`sql/graph_db.sql`](./sql/graph_db.sql) | `graph_db` (`graph_svc`) | `follows`, `outbox_events`, `processed_events` |
| [`sql/post_db.sql`](./sql/post_db.sql) | `post_db` (`post_svc`) | `posts`, `outbox_events`, `processed_events` |
| [`sql/interact_db.sql`](./sql/interact_db.sql) | `interact_db` (`interact_svc`) | `likes`, `comments`, `outbox_events`, `processed_events` |

Quy ước chung:

- Khoá chính `UUID` (sinh ở application bằng `randomUUID()`, không phụ thuộc `pgcrypto`).
- Timestamp `timestamptz NOT NULL DEFAULT now()`; cột cursor luôn index cùng `id`
  (`(created_at DESC, id DESC)`) để keyset pagination ổn định.
- **Không** khai báo FK trỏ sang DB khác. ID tham chiếu chéo service (`author_id`, `post_id`, …)
  là UUID **không** FK, tính toàn vẹn do application/event bảo đảm.
- Soft delete: `deleted_at timestamptz NULL`; query nghiệp vụ luôn lọc `deleted_at IS NULL`.
- Mọi bảng có `outbox_events` + `processed_events` để producer/consumer idempotent (§4).
- Tên role/DB trong DDL **không** xuất hiện cùng mật khẩu; DDL không chứa `GRANT`/`CREATE ROLE`.

---

## 6. Đối chiếu nguồn sự thật (verify tự động)

`node scripts/verify-contracts.mjs` kiểm tra (exit `0` ⇒ `RESULT: GREEN`):

| Check | Nguồn đối chiếu |
| --- | --- |
| C1 | `docs/contracts/events-v1.schema.json` parse JSON hợp lệ, `$schema` = Draft 2020-12, đủ 6 event, đủ 7 trường envelope bắt buộc |
| C2 | Tên DB + user trong tài liệu này khớp `infra/docker-compose.yml`; port khớp `.env.example` |
| C3 | 3 file `docs/contracts/sql/*.sql` tồn tại, không rỗng, dùng `CREATE TABLE IF NOT EXISTS`, không có mẫu secret/credential |
| C4 | `sops/social-test-delivery-sop-v3.md` tồn tại, không rỗng, đủ 8 bước |

`test/contracts.test.js` chạy cùng logic qua `node --test` (tự động trong `npm test` / `npm run test:all`)
— gồm cả ca âm (thiếu event, sai tên DB, sai port, DDL thiếu `IF NOT EXISTS`, thiếu bước SOP).

---

## 7. Change log

| Date (Asia/Ho_Chi_Minh) | Change | Author |
| --- | --- | --- |
| 2026-12-07 14:33 +07:00 | Tạo hợp đồng v1 cho `social-graph-service` / `post-feed-service` / `interaction-service`: port–DB–role, header nội bộ, `/api/v1/*`, `ErrorEnvelope`, Database-per-Service, Redis Streams (stream/group/idempotency/retry/DLQ), tham chiếu DDL | Microservice Engineer |
