# SOP — Social Test — Delivery Process (Plan → Xác nhận)

| Field | Value |
| --- | --- |
| SOP ID | `social-test-delivery-sop` |
| Work item | `issue-1796369063455819339` (source: local, external ID: none) |
| Bound repository | <https://github.com/nhatnam201104/social-test.git> |
| Provider / host | GitHub / `github.com` |
| Base branch | `main` |
| Work branch | `feature/requirement-N-<yyyyMMdd-HHmm>` (một nhánh cho mỗi đợt) |
| Workspace directory | `./social-test` (first-level checkout directory) |
| Runtime | Node.js >= 20 (native ESM, npm workspaces) + Docker Compose (PostgreSQL 16, Redis 7) |
| Master plan | [`docs/plan/phase-1-plan.md`](../docs/plan/phase-1-plan.md) (8 đợt) |
| Verify script | [`scripts/verify-foundation.sh`](../scripts/verify-foundation.sh) |
| Owner | Social Test Builder / Microservice Engineer / Release Manager (theo bước) |
| Timezone | `Asia/Ho_Chi_Minh` (+07:00) |
| Status | Active — áp dụng từ Đợt 0 |

---

## 1. Purpose and scope

SOP này định nghĩa **cách một đợt của dự án đi từ ý tưởng tới đóng đợt** trên repo
`nhatnam201104/social-test`. Nó bổ sung cho
[`sops/social-test-cicd-sop.md`](./social-test-cicd-sop.md) (SOP cũ, **giữ nguyên không sửa**):
SOP cũ mô tả vòng đời CI/CD của scaffold ban đầu; SOP này mô tả **quy trình 6 bước** áp dụng cho
mọi đợt về sau, gồm cả Đợt 0.

Mỗi đợt đi qua **đúng 6 bước**, không nhảy bước, không gộp bước:

| Bước | Tên | Owner | Output |
| --- | --- | --- | --- |
| 1 | **Plan** | Microservice Engineer (hoặc kiến trúc sư) | Bản Plan & Design: khảo sát hiện trạng, gap list, thiết kế chi tiết, evidence plan |
| 2 | **Duyệt** | Chủ dự án (human gate) | Quyết định `Approved to continue` / `Rework` trên bản Plan & Design |
| 3 | **Implement** | Microservice Engineer | Code + tài liệu đúng phạm vi đợt, commit Conventional Commits trên nhánh làm việc |
| 4 | **Gate 0-token** | Microservice Engineer + máy kiểm chứng | Toàn bộ lệnh xác minh exit `0` (chạy local, không cần credential ngoài Git remote) |
| 5 | **PR / Merge** | Release Manager | PR base `main`; **toàn bộ check xanh**; merge không force, không bypass |
| 6 | **Xác nhận** | Release Manager | Run CI trên commit merge của `main` xanh; đóng đợt; cập nhật change log |

**Nguyên tắc cốt lõi:** bước **sau** chỉ bắt đầu khi bước **trước** đã có output được chấp nhận.
Bước 1 **không** tạo code. Bước 2 **không** implement. Bước 3 **không** push. Bước 4 **không** merge.
Bước 5 **không** merge khi đỏ. Bước 6 **không** code.

Ngoài scope: thay đổi cấu hình Team Server (project, SOP, role, RBAC, thành viên), thay đổi branch
protection, hay bất kỳ thao tác trên repository khác.

---

## 2. Bước 1 — Plan (không code)

### 2.1 Điều kiện vào

- Work item đã được giao và biết rõ **đợt nào** ([`docs/plan/phase-1-plan.md`](../docs/plan/phase-1-plan.md) §4).
- Repo local có baseline `main` mới nhất: `git -C social-test fetch origin`.

### 2.2 Nội dung bắt buộc của bản Plan & Design

| Mục | Bắt buộc có |
| --- | --- |
| Hiện trạng | Commit `main`, danh sách file tracked, 4 file nền, các file đã có/đã thiếu |
| Gap list | Từng khoảng trống so với Finish Condition của đợt, kèm ID và mức (bắt buộc / đã duyệt / ngoài phạm vi) |
| Danh sách file | **Chính xác** từng file sẽ tạo/sửa, kèm mode (`100644` / `100755`) và ràng buộc ("chỉ thêm N dòng", "0 dòng xoá") |
| Thiết kế chi tiết | Nội dung từng file / job CI / script, đủ rõ để implement không phải tự diễn giải |
| Evidence plan | Mỗi Finish Condition sẽ được chứng minh bằng **lệnh nào** và **output kỳ vọng nào** |
| Rủi ro | Bảng risk + biện pháp, và **vùng cấm** đối chiếu tường minh |
| Kết luận | `CẦN IMPLEMENT` / `KHÔNG CẦN` + danh sách việc blocking |

### 2.3 Quy tắc

- Bản Plan **không** được tạo code sản phẩm, **không** commit, **không** push, **không** mở PR.
- Mọi con số trong bản Plan phải **đo được** (ví dụ `git diff --numstat`), không suy đoán.
- Nếu khảo sát phát hiện một phần đợt **đã có trên `main`**, bản Plan phải ghi rõ phần nào **đã đạt**
  và chỉ đề xuất **bổ sung phần thiếu** — không viết lại phần đã có.

### 2.4 Output

`fix-plan.md` (hoặc tài liệu Plan & Design tương đương) nộp ở **workspace root**, không nằm trong repo.

---

## 3. Bước 2 — Duyệt (human gate)

### 3.1 Điều kiện

Bản Plan & Design đã nộp và **đang chờ** quyết định. Không có thay đổi code nào trong lúc chờ.

### 3.2 Người duyệt kiểm tra

| # | Câu hỏi | Nếu sai |
| --- | --- | --- |
| 1 | Bảng phân rã đợt / bảng service-port có **khớp** plan tổng đã duyệt? | `Rework` — sửa bản Plan |
| 2 | Danh sách file có **đúng phạm vi đợt** (không lấn đợt sau)? | `Rework` — cắt bớt file |
| 3 | Mọi "vùng cấm" của work item đã được đối chiếu **tường minh**? | `Rework` — bổ sung đối chiếu |
| 4 | Thiết kế đã đủ rõ để không còn câu hỏi mở về hành vi? | `Rework` — làm rõ |
| 5 | Evidence plan chứng minh được **từng** Finish Condition? | `Rework` — bổ sung lệnh đo |

### 3.3 Quyết định

| Quyết định | Ý nghĩa | Bước tiếp theo |
| --- | --- | --- |
| `Approved to continue` | Phạm vi + thiết kế được chấp nhận | Sang Bước 3 |
| `Rework (feedback)` | Có điểm phải sửa | Quay lại Bước 1 với **đúng** các điểm trong feedback |

> Người duyệt là **con người**. Agent không được tự duyệt bản Plan của chính mình, không được coi
> "im lặng" là "đã duyệt".

---

## 4. Bước 3 — Implement

### 4.1 Điều kiện vào

Bản Plan & Design đã có quyết định `Approved to continue`, và phạm vi file đã chốt.

### 4.2 Quy trình

1. **Checkout nhánh làm việc của đợt — không làm trực tiếp trên `main`:**

   ```bash
   cd social-test
   git fetch origin
   git checkout -b feature/requirement-N-<yyyyMMdd-HHmm> origin/main
   git status -sb
   ```

2. **Đọc hiện trạng trước khi viết.** Nếu một phần của đợt đã có trên `main` (ví dụ một PR trước
   đã làm ngoài quy trình), **chỉ bổ sung phần thiếu**, không viết lại. Không revert, không
   "làm lại cho sạch".

3. **Viết đúng danh sách file trong Plan.** File ngoài danh sách ⇒ **không** commit.

4. **Ràng buộc bắt buộc trên file nền:**

   | File | Ràng buộc | Cách đo |
   | --- | --- | --- |
   | `src/health.js` | **không đổi** | `git diff --stat 869e744 -- src/health.js` phải rỗng |
   | `test/health.test.js` | **không đổi** | `git diff --stat 869e744 -- test/health.test.js` phải rỗng |
   | `.github/workflows/ci.yml` | **không đổi** | `git diff --stat 869e744 -- .github/workflows/ci.yml` phải rỗng |
   | `sops/social-test-cicd-sop.md` | **không đổi** | `git diff --stat 869e744 -- sops/social-test-cicd-sop.md` phải rỗng |
   | `README.md` | **chỉ thêm**, không xoá dòng, không format lại | `git diff --numstat 869e744 -- README.md` → cột xoá = `0` |
   | `package.json` | **chỉ thêm** key/script; `scripts.test` phải giữ `"node --test"` | `git diff --numstat origin/main -- package.json` cột xoá = `0`; `node -p "require('./package.json').scripts.test"` |

   > `869e7449acc7b0d63749047e0bffb5b461ddde1e` là **baseline** (commit cuối **trước** code nền),
   > dùng làm mốc "chỉ được thêm". Với `package.json`, đo "chỉ thêm" phải so với **`origin/main`**
   > (main đã có code nền), không so với baseline — so baseline sẽ ra `21 1` dù hợp lệ.

5. **Không có secret trong bất kỳ file nào.** Chỉ `.env.example` với giá trị **giả** (`local_dev_*`,
   `<placeholder>`). Không tạo, không commit `.env`. Không dán token vào code, log hay commit message.

6. **Commit Conventional Commits trên nhánh làm việc:**

   ```bash
   git add <đúng các file trong Plan>
   git status --short
   git commit -m "feat(scope): <mô tả ngắn gọn đợt>"
   git log --oneline -1
   ```

   Được dùng: `feat`, `fix`, `docs`, `chore`, `ci`, `test`, `refactor`. Commit phải **sạch** —
   không có file rác, không có `node_modules`, không có `dist/`.

7. **Không push, không mở PR ở bước này.** Push thuộc Bước 5.

### 4.3 Vùng cấm trong Bước 3

- Làm trực tiếp trên `main`.
- Sửa file ngoài danh sách Plan; đặc biệt 4 file nền.
- Xoá dòng của `README.md`, đổi giá trị `scripts.test` của `package.json`.
- Làm sang đợt sau (ví dụ tạo `api-gateway` khi đang ở Đợt 0).
- Đụng repository khác ngoài `nhatnam201104/social-test`.
- Tắt test, bỏ qua gate, `--no-verify`, hay sửa test để pass.

---

## 5. Bước 4 — Gate 0-token

Gate này **không cần credential** nào ngoài Git remote. Nó phải **xanh** trước khi được push.

### 5.1 Lệnh bắt buộc (chạy trong `./social-test`)

```bash
npm ci
npm run lint
npm run typecheck
npm run build
npm run test:all
```

**Điều kiện pass:** cả 5 lệnh exit `0`. Kỳ vọng TAP: root `# tests 13 / # pass 13 / # fail 0`,
`@social/common` `# tests 8 / # pass 8 / # fail 0`.

### 5.2 Docker Compose

```bash
docker compose -f infra/docker-compose.yml config -q
```

**Điều kiện pass:** exit `0`.

Nếu máy có Docker, chạy thêm vòng runtime:

```bash
docker compose -f infra/docker-compose.yml up -d --wait
docker compose -f infra/docker-compose.yml exec -T postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT datname FROM pg_database"'
# phải chứa đủ: auth_db, graph_db, post_db, interact_db
docker compose -f infra/docker-compose.yml down -v
```

**Điều kiện pass:** cả 2 container `healthy`, đủ 4 database, `down -v` sạch (0 container, 0 volume
còn lại của project).

> Không có Docker ở máy local ⇒ ghi **`SKIP`** kèm lý do, **không** claim PASS. Bằng chứng runtime
> khi đó lấy từ CI job `Compose Runtime (PostgreSQL + Redis)` (xem §7).

### 5.3 Verify script

```bash
bash scripts/verify-foundation.sh
# hoặc
npm run verify:foundation
```

**Điều kiện pass:** `RESULT: GREEN` và exit `0`. Script tự chạy lại FC1 → FC3, in `PASS` / `FAIL` /
`SKIP` cho từng check và `exit 1` nếu có bất kỳ `FAIL`. Script **không** tải gì từ mạng.

### 5.4 Secret scan

```bash
gitleaks detect --source . --verbose --redact          # toàn bộ lịch sử
gitleaks detect --source . --no-git --verbose --redact # working tree (bắt secret chưa commit)
```

**Điều kiện pass:** `no leaks found`, exit `0`, ở **cả hai** lần quét.

> Bài học: `detect` (quét lịch sử) **không** bắt secret chưa commit ⇒ **luôn** chạy cả `--no-git`
> trước khi push. Không có `gitleaks` ở máy local ⇒ `SKIP` + ghi rõ; CI job `Secret Scan (gitleaks)`
> là **authoritative**.

### 5.5 Gate rules

| Rule | Threshold | Khi fail |
| --- | --- | --- |
| Exit code của 5 lệnh FC1 | tất cả `0` | Gate đỏ → về Bước 3, sửa **tận gốc** |
| Failing test | `0` | Không được tắt/bỏ qua test; sửa logic |
| `docker compose config -q` | `0` | Sửa `infra/docker-compose.yml` |
| Runtime (nếu có Docker) | 2 healthy + 4 DB + down sạch | Sửa healthcheck / `init-dbs.sh` |
| `bash scripts/verify-foundation.sh` | `RESULT: GREEN`, exit `0` | Xem dòng `FAIL` trong output |
| Secret trong repo | `0` | Gỡ khỏi file, rotate, quét lại |
| 4 file nền | không đổi | Revert về baseline |
| `README.md` | 0 dòng xoá | Khôi phục phần đã xoá |
| `scripts.test` | `"node --test"` | Khôi phục giá trị gốc |
| `.env` | không tracked (`git ls-files --error-unmatch .env` phải fail) | `git rm --cached .env` |
| File ngoài phạm vi Plan | `0` | Bỏ khỏi commit |

**Không** được đánh dấu gate xanh khi còn bất kỳ dòng `FAIL`.

---

## 6. Bước 5 — PR / Merge

### 6.1 Tạo PR

```bash
cd social-test
git push -u origin HEAD
# mở PR: base = main, head = feature/requirement-N-<yyyyMMdd-HHmm>
```

PR phải nêu: đợt nào, danh sách file đổi, output + exit code của Bước 4, và đối chiếu từng
Finish Condition. **Không** dán secret/token vào mô tả PR (repo PUBLIC).

### 6.2 Danh sách check phải xanh

PR phải có **toàn bộ 7 check** ở trạng thái `completed` / `conclusion: success`:

| # | Workflow | Check |
| --- | --- | --- |
| 1 | `CI` | `Unit tests (20.x)` |
| 2 | `CI` | `Unit tests (22.x)` |
| 3 | `CI Workspaces & Security` | `Workspaces (Node 20.x)` |
| 4 | `CI Workspaces & Security` | `Workspaces (Node 22.x)` |
| 5 | `CI Workspaces & Security` | `Validate Docker Compose` |
| 6 | `CI Workspaces & Security` | `Secret Scan (gitleaks)` |
| 7 | `CI Workspaces & Security` | `Compose Runtime (PostgreSQL + Redis)` |

Cách đọc trạng thái: `gh pr checks <PR>` hoặc tab **Checks** của PR. Mỗi dòng phải là `pass`
(tương đương `completed / success`).

### 6.3 Gate merge — vai trò **Release Manager**

**Release Manager** là **người duy nhất** bấm merge, và **chỉ được merge khi tất cả điều sau đúng**:

- (a) PR có `base = main`, `head =` nhánh làm việc của đợt.
- (b) **Toàn bộ** check ở §6.2 là `completed` + `conclusion = success`.
- (c) **Không** còn check ở trạng thái `queued` / `in_progress` / `neutral` / `skipped` chưa xử lý.
- (d) PR đã được review và có **≥ 1 approval**.
- (e) PR không chứa file ngoài phạm vi đợt và không chứa secret.

**Cấm tuyệt đối:** merge khi CI đỏ, merge khi CI **chưa chạy xong**, `force push`, bypass check,
merge trực tiếp vào `main` không qua PR.

> `main` hiện **chưa** bật branch protection (nợ **TD-2** trong
> [`docs/plan/phase-1-plan.md`](../docs/plan/phase-1-plan.md) §9). Vì vậy gate này là **kỷ luật
> quy trình của Release Manager**, không phải rào kỹ thuật. Việc bật branch protection là quyết định
> của chủ dự án, **ngoài phạm vi** các đợt — SOP này không đọc/ghi settings đó.

---

## 7. Bước 6 — Xác nhận (đóng đợt)

Sau khi merge, **Release Manager** xác nhận trên `main`:

1. **Run CI trên commit merge của `main` xanh.** Kiểm tra **cả hai** workflow `CI` và
   `CI Workspaces & Security` tại commit merge; tất cả check ở §6.2 phải `success`.

   ```bash
   cd social-test
   git checkout main && git pull --ff-only
   git log --oneline -3
   git status -sb        # working tree clean
   ```

2. **Chạy lại gate trên `main`** (đảm bảo merge không làm lệch gì):

   ```bash
   bash scripts/verify-foundation.sh
   ```

3. **Cập nhật change log** của đợt (mục `## Change log` trong `docs/plan/phase-1-plan.md` hoặc tài
   liệu đợt) với: ngày giờ `Asia/Ho_Chi_Minh` (+07:00), **SHA commit merge**, **link run CI** trên
   `main`, và trạng thái từng check.

4. **Đóng đợt**, chuyển các nợ kỹ thuật phát sinh vào backlog của đợt tiếp theo.

### 7.1 Handoff contract (6 bước)

| Handoff | Producer | Consumer | Guarantee |
| --- | --- | --- | --- |
| Plan → Duyệt | Bước 1 | Bước 2 | Bản Plan có gap list, danh sách file chính xác, evidence plan |
| Duyệt → Implement | Bước 2 | Bước 3 | Quyết định `Approved to continue`, phạm vi file đã chốt |
| Implement → Gate | Bước 3 | Bước 4 | Commit sạch trên nhánh làm việc, **chưa** push |
| Gate → PR | Bước 4 | Bước 5 | Toàn bộ lệnh Bước 4 exit `0` (hoặc `SKIP` có lý do), không có `FAIL` |
| PR → Merge | Bước 5 | Release Manager | 7/7 check `completed/success` + ≥1 approval |
| Merge → Xác nhận | Release Manager | Bước 6 | SHA merge + run CI trên `main` xanh + change log cập nhật |

**Ownership rule:** bước **Gate 0-token** không push; bước **Implement** không push; **chỉ** Release
Manager thao tác Git write ra remote (push nhánh + merge) và **chỉ** sau khi gate xanh.

---

## 8. Vùng cấm (áp dụng cho mọi bước)

| # | Vùng cấm | Cách thực thi |
| --- | --- | --- |
| C1 | **Không** đưa secret / credential / token thật vào code, commit, log, mô tả PR (repo **PUBLIC**) | Chỉ `.env.example` với giá trị **giả**; không tạo `.env`; verify script kiểm `.env` không tracked + 2 lần gitleaks |
| C2 | **Không** sửa 4 file nền `src/health.js`, `test/health.test.js`, `.github/workflows/ci.yml`, `sops/social-test-cicd-sop.md` | Verify script so blob hash với baseline `869e744` |
| C3 | **Không** xoá dòng của `README.md` | Verify script chặn `deletions > 0` |
| C4 | **Không** đổi script `test` cũ của `package.json` | Verify script so `scripts.test` với baseline = `node --test` |
| C5 | **Không** làm sang đợt sau | Danh sách file của PR phải khớp Plan của đợt đang làm |
| C6 | **Không** đụng repository khác ngoài `nhatnam201104/social-test` | `git remote -v` chỉ có `origin` = repo này; không thêm remote khác |
| C7 | **Không** force push, **không** bypass branch protection, **không** merge khi CI đỏ hoặc chưa chạy xong | Gate Release Manager §6.3 |
| C8 | **Không** thay đổi dữ liệu Team Server (project, SOP, role khác, RBAC, thành viên, branch protection) | Không gọi API settings; mọi thay đổi cấu hình là quyết định của chủ dự án ngoài đợt |
| C9 | **Không** tắt/bỏ qua test hay gate để có exit `0` | Sửa **tận gốc**; `--no-verify`, `test.skip`, xoá assertion đều bị cấm |

---

## 9. Verification command reference

| Check | Command | Expected |
| --- | --- | --- |
| Branch hiện tại | `git -C social-test rev-parse --abbrev-ref HEAD` | nhánh làm việc của đợt (**không** phải `main`) |
| Working tree | `git -C social-test status --porcelain` | rỗng sau commit |
| FC1 | `cd social-test && npm ci && npm run lint && npm run typecheck && npm run build && npm run test:all` | exit `0`; `# tests 13 / # pass 13 / # fail 0` (root) và `# tests 8 / # pass 8 / # fail 0` (`@social/common`) |
| FC2 config | `docker compose -f infra/docker-compose.yml config -q` | exit `0` |
| FC2 runtime | `docker compose … up -d --wait` → `psql` liệt kê DB → `down -v` | 2 healthy + `auth_db graph_db post_db interact_db` + teardown sạch |
| FC3 | `bash scripts/verify-foundation.sh` | `RESULT: GREEN`, exit `0` |
| FC4 | `gitleaks detect --source . --verbose --redact` và `… --no-git` | `no leaks found`, exit `0` |
| FC6 file nền | `git -C social-test diff --stat 869e744 -- src/health.js test/health.test.js .github/workflows/ci.yml sops/social-test-cicd-sop.md` | rỗng |
| FC6 README | `git -C social-test diff --numstat 869e744 -- README.md` | cột xoá = `0` |
| FC6 package.json | `git -C social-test diff --numstat origin/main -- package.json` | cột xoá = `0` (đợt thêm script chỉ +1 dòng) |
| FC6 `scripts.test` | `node -p "require('./social-test/package.json').scripts.test"` | `node --test` |
| Không commit `.env` | `git -C social-test ls-files --error-unmatch .env` | **fail** (không tracked) |
| Trạng thái check PR | `gh pr checks <PR>` | 7/7 `pass` |

---

## 10. Failure handling and escalation

| Symptom | Diagnosis | Action |
| --- | --- | --- |
| `npm ci` fail | `package-lock.json` lệch `package.json` | Sửa `package.json`/lock cho khớp; **không** `npm audit fix` ngoài phạm vi đợt |
| `npm run lint` / `typecheck` / `build` fail | Lỗi code hoặc type | Sửa code; **không** thêm rule ignore hay `@ts-ignore` để né |
| Test fail | Regression logic / assertion | Sửa logic hoặc sửa test **chỉ khi** kỳ vọng trong Plan sai (ghi rõ lý do) |
| `docker compose` không tồn tại | Máy local không có Docker CLI | Ghi `SKIP` + lý do; bằng chứng lấy từ CI job `Compose Runtime (PostgreSQL + Redis)` |
| Compose thiếu DB | `init-dbs.sh` lỗi / volume cũ | `docker compose … down -v` rồi `up -d --wait`; kiểm `format(%I/%L)` + `\gexec` |
| Container không healthy | Healthcheck sai hoặc postgres init chậm | Đọc `docker compose logs`; tăng `retries` / `start_period` nếu cần |
| Volume còn lại sau `down -v` | Assert sai tên project | Assert theo **label** `com.docker.compose.project=infra` thay vì tên volume |
| Verify script báo `FAIL` dù đã làm đúng | So nhầm mốc (`BASELINE_REF` vs `origin/main`) | `package.json` "chỉ thêm" phải so `origin/main`; 4 file nền + README so `869e744` |
| gitleaks đỏ | Có chuỗi giống token trong file hoặc lịch sử | Gỡ khỏi file, **rotate** secret nếu là thật, quét lại `--no-git` trước push |
| `remote: Permission denied` / HTTP 403 | Token Git sai/hết hạn/thiếu quyền | Người phụ trách set lại HTTPS token cho host `github.com`; **không** dùng credential host khác |
| CI đỏ chỉ trên GitHub (Node 20 vs 22) | Khác biệt runtime | Reproduce cùng Node major local, sửa, push lại |
| PR thiếu check | Workflow không trigger | Kiểm `on:` của workflow và `paths`; **không** merge khi thiếu check |

**Hard stops:** không force push `main`, không rewrite lịch sử đã publish, không commit credential,
không bypass gate đỏ, không merge khi CI chưa xong.

---

## 11. Change log

| Date (Asia/Ho_Chi_Minh) | Change | Author |
| --- | --- | --- |
| 2026-12-04 15:05 +07:00 | Tạo SOP: quy trình 6 bước (Plan, Duyệt, Implement, Gate 0-token, PR/Merge, Xác nhận), 9 vùng cấm, gate Release Manager, failure handling; tham chiếu master plan 8 đợt và `scripts/verify-foundation.sh` | Microservice Engineer |
