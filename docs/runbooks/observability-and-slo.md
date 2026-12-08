# Runbook — Observability & SLO (Pha 1)

| Field | Value |
| --- | --- |
| Áp dụng cho | `api-gateway` (`:3000`), `auth-user-service` (`:3001`), `social-graph-service` (`:3002`), `post-feed-service` (`:3003`), `interaction-service` (`:3004`) |
| Chuẩn log | Structured JSON (pino) qua `@social/common` — `packages/common/src/logger.ts` |
| Header tương quan | `x-request-id` — `REQUEST_ID_HEADER` trong `packages/common/src/request-id.ts` |
| Đối tượng | Microservice Engineer, Release Manager (on-call Pha 1) |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) khi ghi mốc sự cố / báo cáo |
| Trạng thái | Active — mục tiêu tham chiếu, sẽ tinh chỉnh khi có số liệu thật |

---

## 1. Chuẩn structured logging JSON

Log của **mọi** service là **một dòng JSON** trên `stdout` (12-factor), không log nhiều dòng, không
log text tự do. Trường bắt buộc:

| Trường | Kiểu | Bắt buộc | Ý nghĩa |
| --- | --- | --- | --- |
| `level` | number/string | ✅ | Mức log pino (`10`..`60` / `trace`..`fatal`) |
| `time` | ISO-8601 | ✅ | Thời điểm, `pino.stdTimeFunctions.isoTime` (UTC trong log, báo cáo theo +07:00) |
| `service` | string | ✅ | Tên service phát log (`base: { service }` trong `createLogger`) |
| `msg` | string | ✅ | Thông điệp ngắn, **không** chứa dữ liệu nhạy cảm |
| `requestId` | string | ✅ (mọi log trong request) | Giá trị `x-request-id` đã resolve; dùng `createRequestLogger()` để tạo child logger |
| `level`+`msg` không đủ | — | — | Nếu thiếu `requestId` thì không trace được xuyên service ⇒ coi là lỗi chất lượng log |

Trường khuyến nghị thêm: `method`, `url` (đã bỏ query nhạy cảm), `statusCode`, `durationMs`,
`userId` (id nội bộ, **không** phải email/token), `eventId`, `stream`, `consumerGroup`,
`deliveryAttempt`, `error.name`/`error.code` (không log `error.stack` ở `info`).

Ví dụ một dòng hợp lệ:

```json
{"level":30,"time":"2026-12-07T08:10:11.123Z","service":"api-gateway","requestId":"0f3c1a9e-7c2a-4d4e-9d3f-2b1a5c6d7e8f","msg":"request completed","method":"GET","url":"/api/v1/posts","statusCode":200,"durationMs":18}
```

### 1.1 Trường bắt buộc redact (tuyệt đối)

Danh sách dưới đây **phải** nằm trong `redact` của pino (mở rộng từ `DEFAULT_REDACT_PATHS`); giá trị
luôn được thay bằng `[REDACTED]`:

| Trường | Ghi chú |
| --- | --- |
| `password` | Mật khẩu thô, ở cấp gốc và cấp lồng (`*.password`) |
| `passwordHash` | Hash mật khẩu — cũng là dữ liệu nhạy cảm |
| `authorization` | Header `authorization`, gồm mọi scheme (`Bearer ...`, `Basic ...`) |
| `cookie` | Header `cookie`/`set-cookie` |
| `token` | Token chung (verify, reset, internal) |
| `refreshToken` | Refresh token — lộ là chiếm tài khoản dài hạn |
| `secret` | Mọi secret/signing key |

Quy tắc kèm theo:

- **Cấm** log raw request body của `/auth/login`, `/auth/register`, `/auth/refresh` (kể cả trong `debug`).
- **Cấm** log value JWT (access **và** refresh) ở mọi mức log.
- Khi cần debug, log **metadata** đã lọc (độ dài, thời hạn, `jti` đã hash) thay vì giá trị thật.
- Nếu phát hiện log rò rỉ trường nhạy cảm: coi là **sự cố** — thu hồi token liên quan, bổ sung
  `redact` path, thêm test khẳng định `[REDACTED]` xuất hiện, rồi mới đóng sự cố (xem
  [`local-dev-and-incident-playbook.md`](./local-dev-and-incident-playbook.md) §3.5).

## 2. Tương quan request xuyên service

1. Gateway nhận request → resolve `requestId`: dùng `x-request-id` của client nếu khớp
   `REQUEST_ID_PATTERN` (`^[A-Za-z0-9._-]{1,128}$`), ngược lại `randomUUID()`.
2. Gateway **forward** `x-request-id` tới service nội bộ; mỗi service resolve lại (idempotent) và
   tạo child logger: `createRequestLogger(logger, requestId)`.
3. Response trả lại client **luôn** chứa `x-request-id` để người dùng/QA đọc được khi báo lỗi.
4. Truy vết một request E2E = lọc log theo **một** `requestId` trên 5 service.

## 3. Health, readiness và metric cần thu

| Loại | Nguồn | Dùng cho |
| --- | --- | --- |
| Liveness | `GET /health` → `200` | Không restart oan khi dependency chậm; chỉ phản ánh process còn sống |
| Readiness | `GET /ready` → `200`/`503` + `checks.<dep>.{status,latencyMs}` | Rút khỏi load balancer khi dependency `down` |
| HTTP | `statusCode`, `durationMs`, route đã chuẩn hoá | Tính availability, error rate, p95 latency |
| Rate limit | số `429`, khoá `ratelimit:{scope}:{identifier}` | Phát hiện lạm dụng / ngưỡng sai |
| PostgreSQL | độ trễ query, lỗi kết nối, lỗi migration | Phân biệt lỗi hạ tầng vs lỗi nghiệp vụ |
| Redis / Streams | `XPENDING`, `XLEN`, `XINFO GROUPS`, số entry vào DLQ | Phát hiện consumer tụt/không `XACK`, sự kiện hỏng |
| Auth | số lần refresh, **reuse refresh token**, `401`/`403` | Phát hiện chiếm tài khoản |

Cấm đặt **nhãn (label) có cardinality cao** (`userId`, `requestId`, raw URL) vào metric — chỉ dùng
trong log.

## 4. Mục tiêu SLO / SLI tham chiếu (Pha 1)

SLI đo trên **cửa sổ 28 ngày**; SLO là mục tiêu nội bộ, chưa phải cam kết với người dùng cuối.

| Service | Port | Availability SLO | SLI availability | p95 latency SLO (read) | Error rate SLO | Rate-limit / readiness |
| --- | --- | --- | --- | --- | --- | --- |
| `api-gateway` | `3000` | **99.5%** | 1 − (5xx + timeout)/tổng request | **≤ 300 ms** | 5xx **< 1%** | `429` **< 5%** tổng request; `/ready` `200` khi PostgreSQL/Redis `up` |
| `auth-user-service` | `3001` | **99.5%** | 1 − 5xx/tổng request | **≤ 400 ms** (login/refresh) | 5xx **< 1%** | `429` **< 5%**; `/ready` gồm `auth_db` |
| `social-graph-service` | `3002` | **99.5%** | 1 − 5xx/tổng request | **≤ 250 ms** (followers/following) | 5xx **< 1%** | `429` **< 5%**; `/ready` gồm `graph_db` |
| `post-feed-service` | `3003` | **99.5%** | 1 − 5xx/tổng request | **≤ 350 ms** (timeline) | 5xx **< 1%** | `429` **< 5%**; `/ready` gồm `post_db` |
| `interaction-service` | `3004` | **99.0%** | 1 − 5xx/tổng request | **≤ 250 ms** (like/unlike) | 5xx **< 1%** | `429` **< 5%**; `/ready` gồm `interact_db` + Redis; **DLQ tăng = 0 trong giờ bình thường** |

Mục tiêu hỗ trợ (áp dụng chung):

| Chỉ số | Mục tiêu | Ghi chú |
| --- | --- | --- |
| `p95` latency toàn hệ thống qua gateway | ≤ **300 ms** | Đo tại gateway, cửa sổ 5 phút |
| Readiness chuyển `degraded` → `ok` sau khi dependency hồi phục | ≤ **30 s** | Không cần restart pod |
| Thời gian phát hiện (detect) sự cố từ metric/alert | ≤ **5 phút** | Alert theo 5xx rate, `p95`, `429`, `XPENDING`, DLQ |
| Error budget | 0.5% availability/28 ngày | Vượt budget ⇒ ưu tiên sửa độ ổn định trước tính năng mới |
| Tỉ lệ log thiếu `requestId` | **0%** | Gate chất lượng log |

Ngưỡng cảnh báo gợi ý (Pha 1, chưa có hạ tầng metric tập trung nên đọc từ log):

- `5xx` rate > **2%** trong 5 phút, hoặc bất kỳ `5xx` liên tục > 10 phút ⇒ page on-call.
- `429` rate > **10%** trong 5 phút ⇒ nghi lạm dụng hoặc ngưỡng rate limit sai.
- `p95` > **2× SLO** trong 10 phút ⇒ điều tra dependency (PostgreSQL/Redis) trước khi scale.
- `XPENDING` của consumer group tăng đơn điệu > **10 phút** ⇒ consumer chết hoặc `XACK` thất bại.
- Bất kỳ entry nào vào stream DLQ ⇒ tạo ticket ngay (kèm `eventId`, `deliveryAttempt`).
- Phát hiện **reuse refresh token** ⇒ sự cố bảo mật, xử lý theo playbook §3.3.

## 5. Kiểm chứng gate observability

```bash
npm run test:all                          # có test cho request-id và health/readiness của @social/common
node scripts/verify-repo-hygiene.mjs      # phải in "HYGIENE: PASS"
```

Mọi thay đổi về **tên trường log**, **danh sách redact**, **cổng service** hoặc **endpoint health**
phải cập nhật tài liệu này trong **cùng** PR, kèm ADR nếu là thay đổi quyết định kiến trúc
(xem [`docs/adr/README.md`](../adr/README.md)).

## 6. Change log

| Ngày (Asia/Ho_Chi_Minh) | Thay đổi | Tác giả |
| --- | --- | --- |
| 2026-12-07 15:10 +07:00 | Tạo tài liệu: chuẩn log JSON + danh sách redact bắt buộc + bảng SLO/SLI Pha 1 | Microservice Engineer |
