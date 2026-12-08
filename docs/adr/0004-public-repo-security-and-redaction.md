# ADR-0004 — Chính sách bảo mật cho repo PUBLIC và redaction log

- Status: Accepted
- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)
- Deciders: Chủ dự án, Microservice Engineer (Tech Lead duyệt Cổng 2)
- Supersedes: —
- Superseded by: —

## Status

Accepted — áp dụng cho **mọi** tệp, commit, PR và log của repo; có hiệu lực ngay từ Đợt 0.

## Context

`nhatnam201104/social-test` là repository **PUBLIC**: mọi nội dung đã push (kể cả trong lịch sử
git, kể cả đã xoá ở commit sau) đều được coi là **đã lộ vĩnh viễn**. Đồng thời service sẽ ghi log
có thể chứa dữ liệu nhạy cảm (mật khẩu, token, cookie) nếu lập trình viên log nguyên request.

Các rủi ro cụ thể:

- Commit nhầm `.env` hoặc khóa riêng (`.pem`, `.key`) ⇒ credential thật nằm trên Internet.
- Log payload đăng nhập/refresh ⇒ mật khẩu, `refreshToken` xuất hiện trong log tập trung.
- Dependency dính lỗ hổng mức `high`/`critical` được merge vào `main`.
- Tài liệu/test fixture chứa chuỗi giống credential thật ⇒ bị `gitleaks` chặn hoặc tệ hơn là bị
  dùng lại ngoài đời.

Hạ tầng hiện có: CI job `Secret Scan (gitleaks)` chạy `gitleaks` **8.24.2** trên cả lịch sử git và
working tree; `packages/common/src/logger.ts` đã khai báo `DEFAULT_REDACT_PATHS`; `npm audit` là
một phần của quy trình DoD.

## Decision

1. **0 secret thật trong repo.** Chỉ cho phép **placeholder** dạng `local_dev_*` / `change-me-*`
   trong `.env.example` và trong `infra/docker-compose.yml`. Tuyệt đối **không** commit `.env`,
   `*.pem`, `*.key`, `*.p12`, `*.crt`, `*.secret` (`.gitignore` đã chặn; file mẫu được re-include
   bằng `!.env.example`).
2. **Gate `gitleaks` là bắt buộc.** `gitleaks` (OSS **8.24.2**) chạy `detect --source .` (lịch sử
   git) **và** `detect --source . --no-git` (working tree); mọi phát hiện ⇒ PR đỏ, không merge,
   không bypass. Chuỗi có hình dạng credential phải được **tách ghép động** trong code/test thay vì
   viết literal.
3. **Redaction log bắt buộc.** Logger của mọi service (`@social/common` → pino) phải redact **tối
   thiểu** các trường sau (khớp `DEFAULT_REDACT_PATHS` đang có, mở rộng thêm `passwordHash`):
   `password`, `passwordHash`, `authorization`, `cookie`, `token`, `refreshToken`, `secret` — ở cả
   cấp gốc, cấp lồng (`*.password`, ...) và trong `req.headers`/`headers`. Giá trị thay thế luôn là
   `[REDACTED]`. Cấm log raw request body của endpoint auth, cấm log value JWT.
4. **Phụ thuộc phải sạch.** `npm audit --audit-level=high` phải exit `0` trước khi merge; lỗ hổng
   `high`/`critical` chỉ được chấp nhận khi có ADR ghi rõ lý do, phạm vi ảnh hưởng và hạn xử lý
   (như nợ kỹ thuật TD-1 trong plan tổng), không được im lặng bỏ qua.
5. **Quy trình khi nghi lộ secret** (áp dụng ngay, không chờ điều tra xong):
   1. **Thu hồi/xoay vòng** credential nghi lộ trước tiên (revoke → tạo mới) — coi như đã lộ.
   2. Vô hiệu hoá đường dùng: rotate `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET`, xoá refresh token
      còn hiệu lực trong Redis, tắt integration token liên quan.
   3. Xử lý lịch sử: **không** rewrite lịch sử `main` nếu chưa có quyết định của chủ dự án (rewrite
      lịch sử kèm force push là hành vi bị cấm trong SOP); mặc định thêm commit loại bỏ và coi giá
      trị cũ đã lộ.
   4. Ghi biên bản sự cố (thời điểm phát hiện, phạm vi, hành động, người thực hiện) và mở issue
      follow-up nếu cần thêm gate.
   5. Chạy lại `gitleaks` (history + worktree) và `node scripts/verify-repo-hygiene.mjs` trước khi
      mở PR tiếp theo.
6. **Gate máy cho vệ sinh tài liệu/script**: `node scripts/verify-repo-hygiene.mjs` kiểm không có
   tệp `.env` thật được track, `.gitignore` còn quy tắc `.env`, và không có mẫu secret/private key
   trong tài liệu/script — bổ sung cho `gitleaks`, không thay thế.

## Consequences

Hệ quả của chính sách bảo mật áp cho một repository công khai.

### Tích cực

- Repo PUBLIC an toàn để chia sẻ: 0 credential thật, 0 khóa riêng, 0 mẫu secret.
- Log không rò rỉ mật khẩu/token ⇒ giảm rủi ro tuân thủ và rủi ro chiếm tài khoản từ log.
- Có quy trình ứng phó rõ ràng khi sự cố xảy ra (giảm MTTR, tránh tranh luận giữa sự cố).
- `npm audit` + `gitleaks` + hygiene script tạo 3 lớp kiểm độc lập.

### Tiêu cực / phải chấp nhận

- Test/tài liệu chứa chuỗi nhạy cảm phải viết vòng vo (tách ghép chuỗi) ⇒ đọc code khó hơn một chút.
- Redaction có thể che mất dữ liệu cần debug; khi cần điều tra phải dùng `requestId` và log
  nghiệp vụ đã lọc, không nới lỏng redaction trên môi trường thật.
- `npm audit` có thể chặn merge vì lỗ hổng mới xuất hiện trong dependency gián tiếp — phải có người
  xử lý (nâng version hoặc ADR chấp nhận rủi ro có hạn).
- Nếu secret đã lọt vào lịch sử git của repo PUBLIC thì việc xoay vòng là **bắt buộc**; xoá file
  khỏi commit sau **không** đủ.
