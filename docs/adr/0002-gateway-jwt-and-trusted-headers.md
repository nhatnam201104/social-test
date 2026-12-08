# ADR-0002 — Xác thực JWT và header tin cậy tại api-gateway

- Status: Accepted
- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)
- Deciders: Chủ dự án, Microservice Engineer (Tech Lead duyệt Cổng 2)
- Supersedes: —
- Superseded by: —

## Status

Accepted — biên xác thực của Pha 1; có hiệu lực từ Đợt 1 và áp dụng cho mọi route nội bộ.

## Context

`api-gateway` (`:3000`) là **điểm vào duy nhất** từ Internet. Các service nội bộ
(`auth-user-service:3001`, `social-graph-service:3002`, `post-feed-service:3003`,
`interaction-service:3004`) cần biết "ai đang gọi" nhưng **không** được tự verify JWT ở mọi nơi
(lặp code, lệch cấu hình khóa, tăng tải CPU) và cũng **không** được tin bất kỳ header danh tính
nào do client ngoài gửi tới.

Nếu mỗi service tự verify JWT, ta phải phân phối public key/secret cho cả 4 service và không thể
thu hồi quyền tức thời. Nếu service nội bộ tin header do client gửi, kẻ tấn công chỉ cần thêm
`x-user-id: <nạn nhân>` là mạo danh được (privilege escalation). Vì vậy cần **một** biên xác thực
duy nhất, và biên đó phải **ghi đè** (không phải "bổ sung") header danh tính.

## Decision

1. **`api-gateway` là biên xác thực duy nhất.** Gateway verify **JWT access token** (HS256/RS256
   theo cấu hình, `JWT_ACCESS_SECRET`/public key), kiểm `exp`, `iat`, `sub`, `iss`, `aud`, và
   phân quyền theo route. Access token hết hạn → `401`; token hợp lệ nhưng thiếu quyền → `403`.
2. **Bắt buộc strip mọi header danh tính do client ngoài gửi.** Trước khi xử lý route, gateway
   **xoá toàn bộ** các header thuộc nhóm `x-user-*` và `x-internal-*` (ví dụ `x-user-id`,
   `x-user-role`, `x-user-email`, `x-internal-token`) — so khớp **case-insensitive**, xoá cả
   trường hợp client gửi trùng tên với casing khác. Không có ngoại lệ, không cấu hình được để
   tắt. Đây là quy tắc **bảo mật, không phải tuỳ chọn**.
3. **Gateway gắn lại header danh tính nội bộ tin cậy** sau khi verify thành công:
   `x-user-id`, `x-user-roles` (và `x-internal-request: true` để service nội bộ phân biệt luồng
   nội bộ). Giá trị **chỉ** lấy từ payload JWT đã verify, không lấy từ request gốc.
4. **Lan truyền `x-request-id`** cho mọi request: dùng hằng `REQUEST_ID_HEADER` của
   `@social/common` (`packages/common/src/request-id.ts`); nếu client gửi `x-request-id` hợp lệ
   theo `REQUEST_ID_PATTERN` (`^[A-Za-z0-9._-]{1,128}$`) thì tái sử dụng, ngược lại sinh
   `randomUUID()`. Header này được forward tới service nội bộ và vào log (`requestId`).
5. **Service nội bộ tin header + không expose port công khai.** Service nội bộ **không** tự verify
   JWT; chúng tin `x-user-id`/`x-user-roles` **vì** chỉ gateway gọi tới, và chúng **không** publish
   port ra ngoài (chỉ nghe trong network nội bộ/loopback khi dev). Nếu một service nội bộ buộc phải
   nhận traffic ngoài, nó phải tự verify JWT theo cùng chuẩn — ngoại lệ này phải có ADR mới.
6. **Cấm log token**: header `authorization`/`cookie` và value JWT thuộc danh sách redact bắt buộc
   (xem ADR-0004).

## Consequences

Hệ quả của việc đặt toàn bộ biên xác thực tại gateway.

### Tích cực

- Một nơi duy nhất chứa logic xác thực/phân quyền ⇒ dễ audit, dễ thu hồi, dễ test.
- Không thể mạo danh bằng header giả: header client gửi luôn bị xoá trước khi gateway gắn lại.
- `requestId` xuyên suốt giúp trace một request E2E qua 5 service trong log JSON.
- Service nội bộ đơn giản hơn (không cần key/secret JWT), giảm bề mặt cấu hình sai.

### Tiêu cực / phải chấp nhận

- Gateway là **điểm nghẽn tin cậy**: nếu gateway verify sai hoặc strip hụt header, toàn hệ thống
  mất an toàn. Vì vậy phải có test đơn vị khẳng định header giả bị xoá (case-insensitive) và test
  khẳng định `x-user-id` cuối cùng bằng `sub` của JWT.
- Ranh giới tin cậy dựa trên **network**: service nội bộ lộ port ra ngoài = lỗ hổng nghiêm trọng,
  nên network/port phải được review trong mỗi PR hạ tầng.
- Mọi thay đổi danh tính (ví dụ thêm `x-user-tenant`) phải sửa cả ADR này, gateway và hợp đồng
  header của service nội bộ.
- Nếu cần service-to-service auth mạnh hơn (mTLS, `x-internal-token` ký HMAC), phải mở ADR mới;
  Pha 1 chỉ dựa vào network isolation và header tin cậy do gateway gắn.
