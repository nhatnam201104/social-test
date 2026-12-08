# Architecture Decision Records (ADR) — `social-test`

Chỉ mục các quyết định kiến trúc **đã được chấp nhận** của dự án mạng xã hội `social-test`
(repo PUBLIC <https://github.com/nhatnam201104/social-test>). Mỗi ADR ghi lại **một** quyết
định, bối cảnh dẫn tới quyết định đó và hệ quả phải chấp nhận — để các đợt sau không mở lại
tranh luận đã chốt và để người mới đọc hiểu nhanh "vì sao hệ thống như hiện tại".

Bộ tài liệu này là **nguồn tham chiếu**, không thay thế
[`docs/plan/phase-1-plan.md`](../plan/phase-1-plan.md) (plan tổng 8 đợt đã duyệt) và không
thay thế quy trình giao hàng trong [`sops/social-test-delivery-sop.md`](../../sops/social-test-delivery-sop.md).

---

## 1. Danh sách ADR

| ID | Tiêu đề | Trạng thái | Phạm vi ảnh hưởng |
| --- | --- | --- | --- |
| ADR-0001 | [Database-per-Service trên PostgreSQL](./0001-database-per-service-postgres.md) | Accepted | 5 service Pha 1, `infra/`, migration |
| ADR-0002 | [Xác thực JWT và header tin cậy tại api-gateway](./0002-gateway-jwt-and-trusted-headers.md) | Accepted | `api-gateway`, mọi service nội bộ |
| ADR-0003 | [Redis cho rate limit và Redis Streams làm event bus](./0003-redis-rate-limit-and-streams.md) | Accepted | `api-gateway`, `interaction-service`, Pha 2 |
| ADR-0004 | [Chính sách bảo mật repo PUBLIC và redaction log](./0004-public-repo-security-and-redaction.md) | Accepted | toàn repo, CI, logging |

Trạng thái hợp lệ: `Proposed` → `Accepted` → (`Superseded` / `Deprecated`).
Toàn bộ ADR ở bảng trên **đang** `Accepted` và có hiệu lực cho mọi đợt tiếp theo.

## 2. Quy ước đánh số và đặt tên

- Mã ADR theo mẫu **`ADR-NNNN`**, `NNNN` là **4 chữ số**, bắt đầu từ `0001`, tăng **tuần tự**,
  **không tái sử dụng** số của một ADR đã `Superseded`/`Deprecated`.
- Tên tệp theo mẫu `NNNN-<slug-kebab-case>.md` trong cùng thư mục `docs/adr/`; slug mô tả
  **quyết định**, không mô tả công nghệ chung chung.
- Mỗi tệp mở đầu bằng tiêu đề `# ADR-NNNN — <tiêu đề>`, sau đó là dòng metadata
  (`Status`, `Date`, `Deciders`, `Supersedes`/`Superseded by` nếu có).
- Ngày ghi theo múi giờ **`Asia/Ho_Chi_Minh` (+07:00)**.
- Mỗi ADR chỉ chứa **một** quyết định; muốn đổi quyết định thì tạo ADR mới và đánh dấu ADR cũ
  là `Superseded by ADR-NNNN` (không sửa lịch sử quyết định cũ).

## 3. Cấu trúc bắt buộc của một ADR

Mỗi ADR **phải** có đủ **4 mục** với heading tiếng Anh cố định (máy kiểm được bằng
`node scripts/verify-repo-hygiene.mjs`; nội dung diễn giải bằng tiếng Việt):

| Heading bắt buộc | Nội dung tối thiểu |
| --- | --- |
| `## Status` | `Proposed` / `Accepted` / `Superseded` / `Deprecated` |
| `## Context` | Bối cảnh, ràng buộc, phương án đã cân nhắc và lý do loại |
| `## Decision` | Quyết định chốt, viết ở thể khẳng định, kèm quy tắc bắt buộc/cấm |
| `## Consequences` | Hệ quả tích cực, hệ quả tiêu cực, việc phải làm và cách kiểm chứng |

Mẫu tối thiểu:

```markdown
# ADR-NNNN — Tiêu đề quyết định

- Status: Proposed
- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)
- Deciders: Microservice Engineer, Chủ dự án

## Status

Accepted — hiệu lực từ Đợt N.

## Context

Bối cảnh và ràng buộc...

## Decision

Quyết định và quy tắc bắt buộc...

## Consequences

Hệ quả, việc phải làm, cách kiểm chứng...
```

## 4. Quy trình thay đổi một ADR

1. Mở **ADR mới** với số kế tiếp; mô tả bối cảnh mới và quyết định thay thế.
2. Trong ADR cũ: đổi `Status` thành `Superseded by ADR-NNNN` và **không** xoá nội dung cũ.
3. Cập nhật bảng ở §1 của tài liệu này (trạng thái + liên kết) trong **cùng PR**.
4. `node scripts/verify-repo-hygiene.mjs` phải `HYGIENE: PASS` trước khi mở PR.
5. PR đi qua SOP 6 bước; chỉ merge khi toàn bộ check CI xanh.

## 5. Kiểm chứng tự động

- `node scripts/verify-repo-hygiene.mjs` kiểm: tài liệu này tồn tại, 4 tệp ADR tồn tại, không
  rỗng, đủ 4 mục bắt buộc, `Status: Accepted`, và **mọi liên kết tương đối** trong tài liệu
  này đều trỏ tới tệp có thật.
- `test/repo-hygiene.test.js` chạy cùng `npm test` / `npm run test:all` nên gate này có hiệu lực
  trong CI mà không cần job riêng.

## 6. Change log

| Ngày (Asia/Ho_Chi_Minh) | Thay đổi | Tác giả |
| --- | --- | --- |
| 2026-12-07 15:10 +07:00 | Tạo chỉ mục ADR, quy ước đánh số và mẫu 4 mục bắt buộc; đăng ký ADR-0001..0004 | Microservice Engineer |
