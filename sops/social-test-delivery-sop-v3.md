# SOP v3 — Social Test — Delivery Process 8 bước (khảo sát → đóng đợt)

| Field | Value |
| --- | --- |
| SOP ID | `social-test-delivery-sop-v3` |
| Version | `v3` (thay quy trình 6 bước của `social-test-delivery-sop` cho mọi đợt từ Đợt 1 trở đi) |
| Work item gốc | `issue-1796624335820913891` (source: local, external ID: none) |
| Bound repository | <https://github.com/nhatnam201104/social-test> (PUBLIC) |
| Base branch | `main` |
| Work branch | `feature/requirement-<N>-<yyyyMMdd-HHmm>` — **một** nhánh cho **một** đợt |
| Runtime | Node.js 20.x / 22.x (native ESM, npm workspaces) + PostgreSQL 16 + Redis 7 (Docker Compose) |
| Master plan | [`docs/plan/phase-1-plan.md`](../docs/plan/phase-1-plan.md) (8 đợt) |
| Hợp đồng liên dịch vụ | [`docs/contracts/phase-1-service-contracts.md`](../docs/contracts/phase-1-service-contracts.md) |
| Verify nền | [`scripts/verify-foundation.sh`](../scripts/verify-foundation.sh) |
| Verify hợp đồng | [`scripts/verify-contracts.mjs`](../scripts/verify-contracts.mjs) |
| SOP liên quan (không sửa) | [`social-test-cicd-sop.md`](./social-test-cicd-sop.md), [`social-test-delivery-sop.md`](./social-test-delivery-sop.md) |
| Owner | Builder / Microservice Engineer / Release Manager (theo bước) |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) |
| Status | Active — áp dụng từ Đợt 1 |

---

## 1. Mục đích và quan hệ với các SOP cũ

SOP này mô tả **quy trình 8 bước** cho mọi đợt của dự án. Nó **bổ sung** hai SOP đã có và
**không** sửa chúng:

- [`social-test-cicd-sop.md`](./social-test-cicd-sop.md) — vòng đời CI/CD của scaffold ban đầu
  (3 bước: bootstrap → gate 0-token → git sync). **Bất biến**, là 1 trong 4 file nền.
- [`social-test-delivery-sop.md`](./social-test-delivery-sop.md) — quy trình **6 bước** của Đợt 0.
  **Giữ nguyên** làm mốc lịch sử; từ Đợt 1, quy trình 8 bước dưới đây **thay thế** về mặt vận hành.

Điểm khác biệt cốt lõi của v3 so với 6 bước:

| # | Thay đổi v3 | Lý do |
| --- | --- | --- |
| 1 | Bước 1 có **hạn mức công cụ** (≤ ~40 tool calls) và **cấm sandbox `/tmp/*`** | Giữ khảo sát rẻ, tất định, không để lại rác ngoài repo |
| 2 | `fix-plan.md` phải có mục **CÂU HỎI MỞ (Q1, Q2, …)** và chủ trả lời **trong feedback trước khi duyệt** | Loại bỏ "đoán ý" — mọi quyết định mở có chủ |
| 3 | Tách **Cổng 2** (duyệt Plan) khỏi **Cổng 6** (duyệt PR) và **Cổng 8** (xác nhận đóng đợt) | Ba điểm dừng tường minh, không gộp |
| 4 | Bước 5 **cấm merge**; dừng ở Cổng 6 chờ chủ bấm | Kỷ luật: agent không tự merge |
| 5 | Bước 8 yêu cầu **bằng chứng** đóng đợt (SHA merge + link CI trên `main`) | Đóng đợt phải kiểm chứng được, không "nói suông" |

---

## 2. Bảng 8 bước

| Bước | Tên | Owner | Input | Output | Cổng |
| --- | --- | --- | --- | --- | --- |
| 1 | **Khảo sát & Plan** | Microservice Engineer | Work item, `main` mới nhất, plan tổng | `fix-plan.md` ≤ 1–2 trang + mục **CÂU HỎI MỞ** | — |
| 2 | **Cổng 2 — Duyệt Plan** | Chủ dự án (human) | `fix-plan.md` + Q&A đã trả lời trong feedback | `Approved to continue` hoặc `Rework` | **Cổng 2** |
| 3 | **Implement & Test** | Microservice Engineer | Plan đã duyệt, nhánh làm việc | Code/tài liệu đúng danh sách file + commit Conventional Commits | — |
| 4 | **Gate 0-token** | Microservice Engineer + máy kiểm chứng | Commit trên nhánh | Exit code thật của toàn bộ lệnh gate | — |
| 5 | **Push / PR & chờ CI** | Microservice Engineer | Gate xanh | PR base `main`, **chờ** toàn bộ check xanh, **không merge** | — |
| 6 | **Cổng 6 — Duyệt PR trước merge** | Chủ dự án (human) | PR link + bảng check CI | Quyết định merge / rework | **Cổng 6** |
| 7 | **Merge + xác nhận CI trên `main`** | Chủ dự án / Release Manager | PR đã được duyệt ở Cổng 6 | Commit merge trên `main`, CI `main` xanh | — |
| 8 | **Cổng 8 — Xác nhận & bằng chứng** | Chủ dự án (human) | SHA merge + link run CI + change log | Đợt đóng, bằng chứng được lưu | **Cổng 8** |

**Nguyên tắc:** bước sau chỉ bắt đầu khi bước trước có output được chấp nhận. Bước 1 **không** code;
Bước 3 **không** push; Bước 5 **không** merge; Bước 7 **không** code; agent **không** tự duyệt bất kỳ cổng nào.

---

## 3. Bước 1 — Khảo sát & Plan (không code)

### 3.1 Hạn mức công cụ & kỷ luật

| Rule | Giá trị | Cách đo |
| --- | --- | --- |
| Số tool call khảo sát | **≤ ~40** cho toàn bộ Bước 1 | Đếm call trong log phiên; vượt ⇒ ghi lý do vào Plan |
| Sandbox thử nghiệm | **CẤM** tạo thư mục/file thử trong `/tmp/*` | Không có đường dẫn `/tmp/...` trong Plan hay lệnh đã chạy |
| Repo state | `git status --porcelain` phải **rỗng** khi kết thúc Bước 1 | Chạy lại sau khi viết Plan |
| Commit / push / PR | **CẤM** ở Bước 1 | `git log` không đổi so với đầu bước |
| Nguồn số liệu | Mọi con số phải **đo được** (`git diff --numstat`, `grep -c`, …) | Không suy đoán |

### 3.2 Nội dung bắt buộc của `fix-plan.md` (1–2 trang)

| Mục | Bắt buộc |
| --- | --- |
| Hiện trạng | Commit `main`, file đã có/đã thiếu, trạng thái 4 file nền |
| Đối chiếu Goal / Finish Condition / Vùng cấm | Bảng 3 cột: hạng mục → hiện trạng → kết luận |
| Danh sách file | **Chính xác** từng file tạo/sửa, kèm loại (MỚI/SỬA) và tóm tắt |
| Quyết định thiết kế | Các `D-n` đã chốt để người implement không phải suy đoán |
| Evidence plan | Mỗi Finish Condition map 1-1 với **lệnh** và **output kỳ vọng** |
| Rủi ro | Bảng `R-n` + biện pháp kiểm soát |
| **CÂU HỎI MỞ (Q1, Q2, …)** | Mỗi câu có **đề xuất (phương án A, B…)** và hệ quả nếu chọn; chủ trả lời trong feedback **TRƯỚC** khi duyệt |
| Kết luận | `CẦN IMPLEMENT` / `KHÔNG CẦN` + danh sách blocking |

### 3.3 Quy tắc

- Nếu một phần của đợt **đã có trên `main`**: ghi rõ phần **đã đạt**, chỉ đề xuất **bổ sung phần thiếu**
  — không viết lại, không revert.
- Plan nộp ở **workspace root**, **không** nằm trong repo.
- Không tạo code sản phẩm, không cài dependency, không sửa file nào của repo.

---

## 4. Bước 2 — Cổng 2 · Duyệt Plan (human gate)

### 4.1 Điều kiện vào

`fix-plan.md` đã nộp, đang chờ quyết định; working tree của repo **rỗng**.

### 4.2 Người duyệt kiểm tra

| # | Câu hỏi | Nếu sai |
| --- | --- | --- |
| 1 | Bảng service/port/DB có khớp plan tổng đã duyệt? | `Rework` |
| 2 | Danh sách file đúng phạm vi đợt, không lấn đợt sau? | `Rework` |
| 3 | Mọi vùng cấm của work item đã được đối chiếu **tường minh**? | `Rework` |
| 4 | **Mọi Q1..Qn đã được trả lời trong feedback?** | `Rework` — câu trả lời Q&A có hiệu lực **cao nhất**, agent phải thực hiện 100% |
| 5 | Evidence plan chứng minh được từng Finish Condition? | `Rework` |

### 4.3 Quyết định

| Quyết định | Ý nghĩa | Bước tiếp |
| --- | --- | --- |
| `Approved to continue` | Phạm vi + thiết kế + Q&A được chấp nhận | Sang Bước 3 |
| `Rework (feedback)` | Có điểm phải sửa | Về Bước 1 với **đúng** các điểm feedback |

> Chỉ **con người** duyệt. Agent không tự duyệt Plan của mình; "im lặng" **không** phải duyệt.

---

## 5. Bước 3 — Implement & Test

1. **Checkout nhánh làm việc** (không làm trên `main`):
   `git fetch origin && git checkout -b feature/requirement-<N>-<yyyyMMdd-HHmm> origin/main`
2. **Chỉ sửa/tạo đúng danh sách file đã duyệt.** File ngoài danh sách ⇒ **không** commit.
3. **Đọc hiện trạng trước khi viết**; phần đã có thì chỉ bổ sung phần thiếu.
4. Ràng buộc file nền (không đổi): `src/health.js`, `test/health.test.js`,
   `.github/workflows/ci.yml`, `sops/social-test-cicd-sop.md`.
   `README.md` **chỉ thêm** (0 dòng xoá). `package.json` **chỉ thêm** key/script và
   `scripts.test` phải giữ `"node --test"`.
5. **0 secret**: chỉ `.env.example` với giá trị giả; không tạo/commit `.env`; không dán token vào
   code, log, commit message hay mô tả PR (repo PUBLIC).
6. **Test thật**: thêm unit test cho mọi logic mới; **cấm** tắt/bỏ qua test, `--no-verify`,
   `test.skip`, hay sửa assertion để pass.
7. **Commit Conventional Commits** trên nhánh làm việc: `feat|fix|docs|chore|ci|test|refactor(scope): …`,
   commit sạch (không `node_modules`, không `dist/`, không file rác).
8. **Không push, không mở PR** ở bước này.

---

## 6. Bước 4 — Gate 0-token

Gate này không cần credential nào ngoài Git remote.

### 6.1 Lệnh bắt buộc (chạy trong `./social-test`)

```bash
npm ci
npm run lint
npm run typecheck
npm run build
npm run test:all
node scripts/verify-contracts.mjs
npm audit --audit-level=high
```

### 6.2 Docker Compose (nếu có Docker)

```bash
docker compose -f infra/docker-compose.yml config -q
# nếu có daemon:
docker compose -f infra/docker-compose.yml up -d --wait
docker compose -f infra/docker-compose.yml exec -T postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT datname FROM pg_database"'
# phải chứa đủ: auth_db, graph_db, post_db, interact_db
docker compose -f infra/docker-compose.yml down -v
```

Không có Docker CLI / daemon ⇒ ghi **`SKIP`** kèm lý do; **không** cố tải/dựng `dockerd`.
Bằng chứng runtime lấy từ CI job `Compose Runtime (PostgreSQL + Redis)`.

### 6.3 Verify script

```bash
bash scripts/verify-foundation.sh     # phải "RESULT: GREEN", exit 0
```

### 6.4 Secret scan

```bash
gitleaks detect --source . --verbose --redact           # lịch sử
gitleaks detect --source . --no-git --verbose --redact  # working tree
```

Không có `gitleaks` ⇒ `SKIP` + ghi rõ; CI job `Secret Scan (gitleaks)` là **authoritative**.

### 6.5 Gate rules

| Rule | Threshold | Khi fail |
| --- | --- | --- |
| Exit code các lệnh §6.1 | tất cả `0` | Về Bước 3, sửa **tận gốc** |
| Failing test | `0` | Không tắt/bỏ qua; sửa logic |
| `verify-foundation.sh` | `RESULT: GREEN`, exit `0` | Đọc dòng `FAIL` |
| Compose config / runtime | `0` / 2 healthy + 4 DB + teardown sạch | Sửa healthcheck / `init-dbs.sh` |
| Secret | `0` | Gỡ khỏi file, **rotate** nếu là thật, quét lại |
| 4 file nền | không đổi | Revert về baseline `869e744` |
| `.env` | không tracked | `git rm --cached .env` |
| File ngoài phạm vi | `0` | Bỏ khỏi commit |

**Cấm** đánh dấu gate xanh khi còn bất kỳ dòng `FAIL`.

---

## 7. Bước 5 — Push / PR & chờ CI xanh (CẤM merge)

1. Push nhánh: `git push -u origin HEAD`.
2. Mở PR base `main`, head = nhánh làm việc của đợt. Mô tả PR phải có: đợt nào, danh sách file đổi,
   output + exit code Bước 4, đối chiếu từng Finish Condition. **Không** dán secret/token.
3. Chờ **toàn bộ** check CI `completed` / `conclusion: success`:

| # | Workflow | Check |
| --- | --- | --- |
| 1 | `CI` | `Unit tests (20.x)` |
| 2 | `CI` | `Unit tests (22.x)` |
| 3 | `CI Workspaces & Security` | `Workspaces (Node 20.x)` |
| 4 | `CI Workspaces & Security` | `Workspaces (Node 22.x)` |
| 5 | `CI Workspaces & Security` | `Validate Docker Compose` |
| 6 | `CI Workspaces & Security` | `Secret Scan (gitleaks)` |
| 7 | `CI Workspaces & Security` | `Compose Runtime (PostgreSQL + Redis)` |

4. **CẤM merge ở bước này.** Agent dừng ở **Cổng 6** và báo cáo: PR link + bảng trạng thái check.
5. Cấm force push, cấm bypass check, cấm merge khi CI đỏ hoặc chưa chạy xong.

---

## 8. Bước 6 — Cổng 6 · Duyệt PR trước merge (human gate)

Chủ dự án kiểm tra và quyết định:

| # | Điều kiện merge | Nếu sai |
| --- | --- | --- |
| a | PR có `base = main`, `head` = nhánh của đợt | `Rework` |
| b | **Toàn bộ 7 check** ở §7.3 `completed` + `success` | `Rework` / chờ |
| c | Không còn check `queued` / `in_progress` / `neutral` / `skipped` chưa xử lý | Chờ |
| d | PR đã review, ≥ 1 approval | Chờ review |
| e | PR không chứa file ngoài phạm vi đợt, không chứa secret | `Rework` |

> `main` chưa bật branch protection (nợ **TD-2** trong master plan §9) ⇒ cổng này là **kỷ luật quy
> trình**, không phải rào kỹ thuật. Bật branch protection là quyết định của chủ dự án, ngoài phạm vi đợt.

---

## 9. Bước 7 — Merge + xác nhận CI trên `main`

1. **Chủ dự án / Release Manager** bấm merge (squash hoặc merge commit, **không** force, **không** bypass).
2. Xác nhận trên `main`:

   ```bash
   git checkout main && git pull --ff-only
   git log --oneline -3
   git status -sb                     # working tree clean
   bash scripts/verify-foundation.sh  # RESULT: GREEN
   ```

3. Kiểm tra **cả hai** workflow `CI` và `CI Workspaces & Security` tại **commit merge** trên `main`:
   tất cả check ở §7.3 phải `success`.
4. Nếu CI trên `main` đỏ ⇒ mở PR fix ngay, **không** revert mù, **không** merge tiếp đợt sau.

---

## 10. Bước 8 — Cổng 8 · Xác nhận & bằng chứng (human gate)

Đợt chỉ được coi là **đóng** khi có đủ bằng chứng sau, do chủ dự án xác nhận:

| # | Bằng chứng bắt buộc | Nguồn |
| --- | --- | --- |
| 1 | SHA commit merge trên `main` | `git log --oneline -1` |
| 2 | Link **run CI** trên commit merge, toàn bộ check `success` | GitHub Actions |
| 3 | `git diff --name-only <base>...<merge>` = đúng danh sách file đã duyệt | terminal |
| 4 | `git diff --stat <base>...<merge>` khớp Plan | terminal |
| 5 | `bash scripts/verify-foundation.sh` → `RESULT: GREEN` chạy trên `main` | terminal |
| 6 | `gitleaks detect` sạch trên `main` (hoặc CI job secret scan xanh) | CI |
| 7 | Change log của đợt đã cập nhật ngày giờ `Asia/Ho_Chi_Minh` (+07:00) + SHA + link CI | tài liệu đợt |
| 8 | Nợ kỹ thuật phát sinh đã được ghi vào backlog đợt sau | master plan §9 |

Thiếu bất kỳ mục nào ⇒ đợt **chưa đóng**; chủ dự án quyết định `Rework` hay chấp nhận có điều kiện.

---

## 11. Bảng vùng cấm (áp dụng cho mọi bước)

| # | Vùng cấm | Cách thực thi |
| --- | --- | --- |
| C1 | Secret / credential / token thật trong code, commit, log, mô tả PR (repo PUBLIC) | Chỉ `.env.example` giá trị giả; không `.env`; 2 lần gitleaks + CI secret scan |
| C2 | Sửa 4 file nền `src/health.js`, `test/health.test.js`, `.github/workflows/ci.yml`, `sops/social-test-cicd-sop.md` | `verify-foundation.sh` so blob với baseline `869e744` |
| C3 | Xoá dòng của `README.md` | `git diff --numstat 869e744 -- README.md` cột xoá = `0` |
| C4 | Đổi `scripts.test` của `package.json` | `verify-foundation.sh` so baseline, phải là `node --test` |
| C5 | Làm sang đợt sau / sửa file ngoài danh sách Plan | `git diff --name-only origin/main...HEAD` khớp Plan |
| C6 | Đụng repository khác ngoài `nhatnam201104/social-test` | `git remote -v` chỉ có `origin` |
| C7 | Force push, bypass check, merge khi CI đỏ/chưa xong, agent tự merge | Bước 5 cấm merge; chờ **Cổng 6** |
| C8 | Đổi cấu hình Team Server (project, SOP khác, RBAC, branch protection) | Không gọi API settings |
| C9 | Tắt / bỏ qua test hay gate để có exit `0` | Sửa **tận gốc**; cấm `--no-verify`, `test.skip`, xoá assertion |
| C10 | Tạo sandbox thử nghiệm `/tmp/*` ở Bước 1, hoặc tải/dựng `dockerd` khi sandbox thiếu | Chỉ đọc repo; Docker thiếu ⇒ `SKIP` + CI authoritative |
| C11 | Sửa `sops/social-test-delivery-sop.md` và `sops/social-test-cicd-sop.md` | Giữ nguyên byte-for-byte |

---

## 12. Vận hành song song không xung đột

Nhiều đợt có thể chạy **đồng thời** nếu tuân thủ 5 quy tắc sau:

| # | Quy tắc | Cách kiểm |
| --- | --- | --- |
| 1 | **Mỗi đợt một nhánh riêng**, tách từ `origin/main` tại thời điểm bắt đầu | `git rev-parse --abbrev-ref HEAD` |
| 2 | **Phân vùng đường dẫn rời nhau** (path disjoint): mỗi đợt chỉ ghi trong thư mục/file của mình, không có file dùng chung | `git diff --name-only origin/main...HEAD` không giao với đợt khác |
| 3 | **Cấm sửa file dùng chung** khi chạy song song: `package.json`, `package-lock.json`, `.env.example`, `README.md`, `.github/workflows/*`, `infra/*`, `docs/plan/phase-1-plan.md` | Chỉ đợt "owner" của file đó được sửa, các đợt khác chờ |
| 4 | **0 dependency mới** trong đợt song song | `git diff origin/main -- package.json package-lock.json` rỗng |
| 5 | Rebase/merge `main` sau khi đợt khác merge: path rời nhau ⇒ **không thể conflict**; nếu có conflict nghĩa là đã vi phạm quy tắc 2 | `git merge-base` + `git diff` rỗng sau rebase |

Bài học thực tế: đợt hợp đồng (`docs/contracts/*`, `sops/social-test-delivery-sop-v3.md`,
`scripts/verify-contracts.mjs`, `test/contracts.test.js`) chạy song song với đợt toolkit/`auth-user-service`
(`packages/*`, `services/*`, `package*.json`) mà **không** chạm một file nào của nhau.

---

## 13. Handoff contract (8 bước)

| Handoff | Producer | Consumer | Guarantee |
| --- | --- | --- | --- |
| Plan → Cổng 2 | Bước 1 | Bước 2 | Plan có gap list, danh sách file, evidence plan, **CÂU HỎI MỞ** |
| Cổng 2 → Implement | Bước 2 | Bước 3 | `Approved to continue` + **Q&A đã trả lời** |
| Implement → Gate | Bước 3 | Bước 4 | Commit sạch trên nhánh, **chưa** push |
| Gate → PR | Bước 4 | Bước 5 | Toàn bộ lệnh gate exit `0` (hoặc `SKIP` có lý do), 0 `FAIL` |
| PR → Cổng 6 | Bước 5 | Bước 6 | PR link + 7/7 check `completed/success`, **chưa** merge |
| Cổng 6 → Merge | Bước 6 | Bước 7 | Quyết định merge của con người |
| Merge → Cổng 8 | Bước 7 | Bước 8 | SHA merge + CI `main` xanh + change log |
| Cổng 8 → Đóng đợt | Bước 8 | Backlog | 8 bằng chứng §10 đã lưu |

**Ownership:** agent **không** merge, **không** tự duyệt cổng, **không** force push;
chỉ chủ dự án / Release Manager thao tác merge ở Bước 7.

---

## 14. Verification command reference

| Check | Command | Expected |
| --- | --- | --- |
| Nhánh hiện tại | `git rev-parse --abbrev-ref HEAD` | nhánh của đợt (**không** phải `main`) |
| Working tree | `git status --porcelain` | rỗng sau commit |
| Gate chuẩn | `npm ci && npm run lint && npm run typecheck && npm run build && npm run test:all` | exit `0` |
| Hợp đồng | `node scripts/verify-contracts.mjs` | `RESULT: GREEN`, exit `0` |
| Test hợp đồng | `node --test test/contracts.test.js` | exit `0`, 0 fail |
| Compose config | `docker compose -f infra/docker-compose.yml config -q` | exit `0` |
| Compose runtime | `up -d --wait` → `psql` liệt kê DB → `down -v` | 2 healthy + 4 DB + teardown sạch |
| Verify nền | `bash scripts/verify-foundation.sh` | `RESULT: GREEN`, exit `0` |
| Audit | `npm audit --audit-level=high` | `0` lỗ hổng high/critical |
| Secret | `gitleaks detect --source . --verbose --redact` (+ `--no-git`) | `no leaks found`, exit `0` |
| Phạm vi PR | `git diff --name-only origin/main...HEAD` | khớp danh sách file trong Plan |
| Trạng thái check | `gh pr checks <PR>` | 7/7 `pass` |

---

## 15. Failure handling & escalation

| Symptom | Diagnosis | Action |
| --- | --- | --- |
| `npm ci` fail | lock lệch `package.json` | Sửa lock trong phạm vi đợt; không `npm audit fix` ngoài scope |
| lint / typecheck / build fail | Lỗi code/type | Sửa code; **không** thêm ignore hay `@ts-ignore` |
| Test fail | Regression / kỳ vọng sai | Sửa logic; chỉ sửa test khi kỳ vọng trong Plan sai (ghi lý do) |
| `verify-contracts.mjs` đỏ | Hợp đồng lệch nguồn sự thật | Sửa tài liệu/schema/DDL cho khớp compose + `.env.example` |
| Docker không có | Sandbox không có CLI/daemon | `SKIP` + lý do; CI `Compose Runtime` authoritative |
| gitleaks đỏ | Chuỗi giống token | Gỡ khỏi file, **rotate** nếu thật, quét lại `--no-git` |
| CI đỏ chỉ trên 1 Node version | Khác biệt runtime | Reproduce cùng major local (nvm), sửa, push lại |
| PR thiếu check | Workflow không trigger | Kiểm `on:`; **không** merge khi thiếu check |
| Xung đột với đợt song song | Vi phạm quy tắc path-disjoint §12 | Tách file, chuyển phần dùng chung sang đợt owner |

**Hard stops:** không force push `main`, không rewrite lịch sử đã publish, không commit credential,
không bypass gate đỏ, không merge khi CI chưa xong, không tự merge.

---

## 16. Change log

| Date (Asia/Ho_Chi_Minh) | Change | Author |
| --- | --- | --- |
| 2026-12-07 14:33 +07:00 | Tạo SOP v3: quy trình **8 bước** (Khảo sát/Plan ≤40 tool calls & cấm `/tmp/*` → Cổng 2 → Implement/Test → Gate 0-token → Push/PR chờ CI xanh **cấm merge** → Cổng 6 → Merge + CI `main` → Cổng 8), bảng 11 vùng cấm, 5 quy tắc vận hành song song, handoff contract, command reference, failure handling | Microservice Engineer |
