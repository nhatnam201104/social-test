# ADR-0001 — Database-per-Service trên PostgreSQL

- Status: Accepted
- Date: 2026-12-07 (Asia/Ho_Chi_Minh, +07:00)
- Deciders: Chủ dự án, Microservice Engineer (Tech Lead duyệt Cổng 2)
- Supersedes: —
- Superseded by: —

## Status

Accepted — có hiệu lực từ Đợt 0 (hạ tầng) và áp dụng bắt buộc cho toàn bộ Pha 1.

## Context

Dự án `social-test` tách thành 5 service Pha 1 (`api-gateway:3000`,
`auth-user-service:3001`, `social-graph-service:3002`, `post-feed-service:3003`,
`interaction-service:3004`) chạy trên **một** PostgreSQL 16 instance local
([`infra/docker-compose.yml`](../../infra/docker-compose.yml)). Nếu mọi service dùng chung
một database/role thì:

- schema của service này có thể vô tình phụ thuộc schema của service khác (join cross-domain),
  khiến hai service **không thể tách rời** về sau;
- một migration sai có thể phá dữ liệu của service khác;
- không thể áp ranh giới quyền (least privilege) và không thể suy ra "service nào sở hữu bảng nào";
- test tích hợp của từng service buộc phải dựng toàn bộ schema của cả hệ thống.

Phương án đã cân nhắc và loại:

| Phương án | Lý do loại |
| --- | --- |
| Một database `social` dùng chung cho cả 5 service | Mất ranh giới domain, không thể tách DB về sau, vi phạm D3 của plan tổng |
| Mỗi service một PostgreSQL instance (nhiều container) | Tốn tài nguyên máy local, chậm CI, không cần thiết cho Pha 1 |
| Mỗi service một schema trong cùng database | Quyền theo schema phức tạp hơn role/DB, dễ bị `search_path` vô tình vượt ranh giới |

## Decision

1. **Mỗi service sở hữu đúng một database và một role riêng** — cặp đôi bất biến:

   | Database | Role | Service sở hữu | Port nội bộ |
   | --- | --- | --- | --- |
   | `auth_db` | `auth_svc` | `auth-user-service` (`:3001`) | `5432` |
   | `graph_db` | `graph_svc` | `social-graph-service` (`:3002`) | `5432` |
   | `post_db` | `post_svc` | `post-feed-service` (`:3003`) | `5432` |
   | `interact_db` | `interact_svc` | `interaction-service` (`:3004`) | `5432` |

   Role admin `social_admin` (database `postgres`) chỉ dùng để quản trị local/khởi tạo, **không**
   dùng trong runtime của service. `api-gateway` (`:3000`) **không sở hữu** database nào.

2. **Cấm cross-DB join/đọc dữ liệu của service khác.** Service chỉ kết nối bằng role của mình
   (`AUTH_DATABASE_URL`, `GRAPH_DATABASE_URL`, `POST_DATABASE_URL`, `INTERACT_DATABASE_URL`).
   Cấm `JOIN` xuyên database, cấm `dblink`/`postgres_fdw`, cấm query trực tiếp bảng của service
   khác. Mọi nhu cầu dữ liệu chéo phải đi qua **HTTP API nội bộ** hoặc **sự kiện Redis Streams**
   (xem ADR-0003).
3. **Migration SQL phải idempotent** và versioned: mỗi service giữ migration riêng, chạy lại
   nhiều lần phải cho cùng kết quả (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`,
   `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `INSERT ... ON CONFLICT DO NOTHING`,
   `DO $$ ... $$` có kiểm tra tồn tại). Migration chạy **trước** khi service nhận traffic trong
   `/ready`; mọi migration phải có đường rollback ghi trong cùng PR.
4. **Khởi tạo local tập trung** tại [`infra/postgres/init-dbs.sh`](../../infra/postgres/init-dbs.sh):
   tạo 4 database + 4 role, `REVOKE ALL ... FROM PUBLIC` và `GRANT ALL ... TO <role>` để mỗi role
   chỉ có quyền trên DB của mình.
5. **Biến môi trường là hợp đồng**: tên DB/role chỉ đến từ `.env.example` và compose; đổi tên phải
   sửa đồng thời plan, compose, `.env.example`, runbook và ADR này trong **một** PR.

## Consequences

Hệ quả của quyết định Database-per-Service, gồm cả phần phải chủ động chấp nhận.

### Tích cực

- Ranh giới domain rõ ràng: biết chính xác service nào sở hữu dữ liệu nào; có thể tách một DB ra
  instance riêng (hoặc managed service) mà không sửa code nghiệp vụ.
- Least privilege: role của service không đọc được dữ liệu service khác, giảm thiệt hại khi một
  service bị lỗi hoặc bị khai thác.
- Migration độc lập, rollback độc lập, test tích hợp của từng service chỉ cần DB của nó.
- Gate máy kiểm: `node scripts/verify-repo-hygiene.mjs` đối chiếu 4 cặp DB/role trong runbook với
  `infra/docker-compose.yml` (nguồn sự thật) và fail nếu lệch.

### Tiêu cực / phải chấp nhận

- **Không có transaction xuyên service**: một thao tác cần ghi nhiều service phải dùng saga/event
  kèm idempotency, không thể rollback bằng `ROLLBACK` của PostgreSQL.
- Cần **fan-out ở tầng ứng dụng**: các màn hình cần dữ liệu tổng hợp (feed + like count + profile)
  phải gọi nhiều service hoặc cache sẵn, làm tăng độ phức tạp và độ trễ.
- Chi phí vận hành local: 4 database + 4 role phải được tạo đúng thứ tự; nếu `init-dbs.sh` không
  chạy (volume cũ) thì service sẽ fail `/ready` — xem playbook
  [`docs/runbooks/local-dev-and-incident-playbook.md`](../runbooks/local-dev-and-incident-playbook.md).
- Consistency cuối (eventual consistency) là mặc định khi dữ liệu được replicate qua event, phải
  ghi rõ trong tài liệu SLO/SLI.
