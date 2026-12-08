# ADR-0003 — Redis cho rate limit và Redis Streams làm event bus

- Status: Accepted
- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)
- Deciders: Chủ dự án, Microservice Engineer (Tech Lead duyệt Cổng 2)
- Supersedes: —
- Superseded by: —

## Status

Accepted — áp dụng cho `api-gateway` và `interaction-service` từ Đợt 1/Đợt 4; mở rộng cho
`notification-service` (Pha 2).

## Context

Pha 1 cần hai năng lực hạ tầng có bản chất rất khác nhau:

1. **Giới hạn tần suất (rate limit)**: gateway phải chặn lạm dụng/xâm nhận theo IP và theo user,
   phản hồi nhanh (độ trễ mili-giây), trạng thái **dùng chung** giữa các instance gateway (nếu
   scale ngang) và tự hết hạn (TTL).
2. **Trao đổi sự kiện bất đồng bộ**: `interaction-service` phát sự kiện khi có like/unlike/comment
   (`post.interaction.*`); ở Pha 2 `notification-service` tiêu thụ để đẩy SSE. Yêu cầu: consumer
   có thể restart mà không mất sự kiện, xử lý trùng phải an toàn (at-least-once), có retry và có
   DLQ (dead letter queue) cho sự kiện hỏng.

Hạ tầng hiện có (xem [`infra/docker-compose.yml`](../../infra/docker-compose.yml)) đã chạy Redis 7
(`redis:7-alpine`, port `6379`, `--appendonly yes`, healthcheck `redis-cli ping`). Plan tổng D4
chốt **không** thêm MQ ngoài (Kafka/RabbitMQ) trong Pha 1.

Phương án đã cân nhắc và loại:

| Phương án | Lý do loại |
| --- | --- |
| Rate limit in-memory theo từng instance | Sai khi scale ngang; không chia sẻ trạng thái; mất khi restart |
| Rate limit bằng PostgreSQL | Tăng tải ghi vào DB nghiệp vụ, độ trễ cao, khoá hàng dễ tranh chấp |
| Kafka/RabbitMQ làm event bus | Vượt scope Pha 1 (D4), thêm hạ tầng + vận hành + CI runtime |
| Gọi đồng bộ HTTP từ `interaction-service` sang service khác | Tăng coupling, không chịu được service đích down, không có retry/DLQ tự nhiên |

## Decision

1. **Redis là store rate limit dùng chung.** Gateway dùng thuật toán cửa sổ trượt/cố định theo
   khoá `ratelimit:{scope}:{identifier}` với `INCR` + `PEXPIRE` (nguyên tử qua Lua script khi cần)
   — `scope` là `ip` hoặc `user`, `identifier` là IP tin cậy hoặc `sub` từ JWT đã verify.
2. **Vượt hạn mức → HTTP `429` kèm header `Retry-After`** (giây, làm tròn lên) và body lỗi chuẩn
   của `@social/common` (`code: "RATE_LIMITED"`). Hành vi khi Redis lỗi: **fail-open có kiểm soát**
   — log `warn` + đếm metric, vẫn phục vụ request và bật cảnh báo; ghi rõ quyết định này trong
   playbook để người trực xử lý.
3. **Redis Streams là event bus của Pha 1.** Mỗi loại sự kiện là một stream có tên theo domain
   (`interaction:events`), producer dùng `XADD` (kèm `MAXLEN ~` để chặn phình bộ nhớ), consumer
   dùng **consumer group** (`XGROUP CREATE ... MKSTREAM`, `XREADGROUP`) và **`XACK`** sau khi xử lý
   thành công.
4. **Retry và DLQ là bắt buộc.** Entry chưa `XACK` nằm trong Pending Entries List; một worker định
   kỳ dùng `XAUTOCLAIM` (hoặc `XPENDING` + `XCLAIM`) để nhận lại entry quá hạn `idle`. Quá
   `MAX_DELIVERY_ATTEMPTS` (mặc định 5) → chuyển sang stream DLQ (`interaction:events:dlq`) kèm
   metadata lỗi, **không** xoá âm thầm.
5. **Idempotency key chống xử lý trùng.** Mỗi sự kiện mang `eventId` (UUID) do producer sinh;
   consumer ghi nhận `eventId` đã xử lý trong Redis (`SET idempotency:{eventId} 1 NX EX <ttl>`)
   **trước/song song** với side-effect, để at-least-once trở thành effectively-once. TTL của key
   idempotency phải **lớn hơn** cửa sổ retry tối đa.
6. **Cấm thêm MQ ngoài trong Pha 1** (Kafka/RabbitMQ/NATS). Nếu cần (throughput, partition, replay
   dài hạn), mở ADR mới thay thế ADR này.
7. Redis **không** là nguồn sự thật về dữ liệu nghiệp vụ: mọi giá trị cache/rate limit/idempotency
   đều có thể dựng lại từ PostgreSQL + stream; mất Redis không được làm mất dữ liệu đã commit.

## Consequences

Hệ quả của việc dùng một Redis vừa làm store rate limit vừa làm event bus.

### Tích cực

- Dùng đúng một hạ tầng cho cả 3 nhu cầu (cache, rate limit, bus) ⇒ ít thành phần vận hành, CI chỉ
  cần dựng PostgreSQL + Redis.
- Rate limit chính xác khi scale ngang gateway; `429` + `Retry-After` là hợp đồng rõ ràng cho client.
- Nuốt được sự cố tạm thời của consumer (restart, deploy) mà không mất sự kiện; DLQ đảm bảo không
  mất dấu sự kiện hỏng.
- Idempotency key loại bỏ side-effect trùng khi retry.

### Tiêu cực / phải chấp nhận

- **At-least-once, không phải exactly-once**: mọi consumer **bắt buộc** idempotent; quên
  idempotency key sẽ gây like/comment/notification trùng.
- Redis là dependency có thể mất dữ liệu (dù `--appendonly yes`); cần chấp nhận mất tối đa một
  khoảng sự kiện chưa được `XACK` nếu mất volume, nên alert theo `XPENDING` là bắt buộc
  (xem [`docs/runbooks/observability-and-slo.md`](../runbooks/observability-and-slo.md)).
- Stream không phù hợp replay dài hạn/partition theo key như Kafka; nếu throughput vượt ngưỡng
  Redis đơn nút phải mở ADR thay thế.
- `MAXLEN ~` làm mất sự kiện cũ theo thiết kế ⇒ consumer mới không replay được lịch sử.
