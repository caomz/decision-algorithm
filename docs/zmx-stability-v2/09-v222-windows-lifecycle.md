# V2.2.2 Windows 原生验收与修复记录

固定验收基准 `7f50073c4b63142c84e2e068e92c3a49296e352c`（合并 PR #41）。本记录只追加，不改写 `05`/`06`/`08` 的任何历史内容。

## 范围

Windows 11 原生环境（无 WSL）对 V2.2.1 做一次全量离线验收：三套强制离线入口顺序回归两轮、MMX 与 cross-review 受控并发两轮、F02 家族独立 6 轮、stdin 生命周期探针、durable job 语义与崩溃/取消探针、安全门禁核验。发现的缺陷按最小修复收尾；不扩大架构，不改任何门禁、超时或断言。证据明细见 `evidence/v222-windows-acceptance.json`。

环境要点：Node v22.23.4，`core.autocrlf=true`（磁盘为 CRLF）；启动器镜像 CI 的 `env -i`（PATH = Node 目录 + System32 + Windows，私有 HOME/TEMP 沙箱），泄漏探针证实子进程 0 继承 API key / proxy / `NODE_OPTIONS`。Windows 没有网络命名空间隔离，隔离级别是环境变量白名单，如实记录。

## 每项缺陷：位置、反例、修复、回归

### W1（P1）durable job 在 batch 启动后取消 → worker 崩溃、job 永久 UNKNOWN

- 反例（Windows，2/2 必现）：`cancel()` 后 `status` 20 s 内始终 `unknown`；`execution.json` 以 `batch_exit_observed: false` 写出，`outputs["receipt.json"].bytes === 0`；`supervisor.log` 以 `supervisor_error / operation_refused`（退出码 2）结束；无 `completion*.json`，`verify = incomplete`。batch 与 fixture 的消失只是 worker 崩溃的副作用。机制解释（订正，见文末收尾记录）：libuv 在 Windows 的全局 Job Object 让**非 detached** 子进程随父退出，这与当时观察到的现象一致，但它只是对观察结果的一种解释，**不是无条件的进程树清理保证**——detached 子进程不在其内，父进程正常退出与被杀时的行为也不相同，本仓库不据此宣称任何清理。
- 根因：`signalBatch()` 用裸名 `spawnSync("taskkill.exe")`，而 worker 的环境是白名单（PATH 仅 Node 目录）→ ENOENT，返回值未检查，进程树从未被信号通知；5 s + 2 s 宽限后 `readJson()` 去解析 batch 在启动分片前以 `"wx"` 预留的 0 字节 `receipt.json`，抛错，worker 在发布完成记录前退出。套件唯一的取消用例在 slot 等待阶段取消（断言 `batch_started === false`），任何平台都未覆盖这条路径。
- 修复：`skills/mmx/scripts/mmx-job.js`（`systemTool()` 按 `SystemRoot/System32` 绝对路径解析 `taskkill.exe`，与 `teardown.js`、`mcode-verify.js` 的既有约定一致，解析不到不回退裸名；`signalBatch()` 返回未送达原因，`stopBatch()` 在 batch 未关闭且信号未送达时写入 stderr；`receiptWritten()`：只有写入字节的 `receipt.json` 才算回执，`worker()` 与 `readExecution()` 一致采用）；`skills/mmx/scripts/batch-safety.js`（escalation 的 `taskkill.exe` 同样绝对路径，8 s 硬截止保持不变）。
- 修复后：取消 → 2.47 s 到 `finished`，`batch_exit_observed: true`、`termination_confirmed: false`、`receipt_exists: false`、`verify = match`，batch 与 fixture 的 pid 均消失，`supervisor.log` 为空。
- 回归：新增 `cancel after the batch started observes the batch exit and keeps the slot held`（等待 `fixture-start.json` 后取消，断言观测到退出、槽保持、两个记录 pid 均不存活、同目录 `worker` 拒绝重放）。该用例在全平台运行；POSIX 分支由 Linux CI 验证。

### W2（P2 定时器 / P3 挂起）fixture 的 stdin 宽限定时器比回执多活 ~2 s

- 反例：原始 fixture 回执 → 进程退出 **2032–2068 ms**（28 用例 = 14 场景 × 空载/12 核负载，全部如此）；stdin 不关闭时宽限到期发射回执后进程挂起，被 watchdog 强杀。batch 等的是 `close` 而不是回执，durable 默认 `fixtureDelayMs = 25` 且以 `stdio: ["ignore", …]` 启动 fixture（NUL stdin），所以每个 shard 都多付 2 s；A/B 对照同一套 `mmx-job.test.js`（38 = 32/0/6 完全一致）136.9 s → 39.0 s。
- 根因：`setTimeout(emit, 2000)` 在 `stdinEnded` 判断之前无条件注册且从不清除；stdin 句柄 hold 住事件循环。回执时间不等于进程退出时间。
- 修复：`skills/mmx/scripts/mmx-job-fixture.js`：先判 EOF，未到才注册 `graceTimer`；`emit()` 内 `clearTimeout(graceTimer)` 并 `process.stdin.destroy()`（fixture 从不读取 stdin 内容）。
- 修复后：回执 → 退出 **40–65 ms**；stdin 不关闭时回执后 41 ms 自然退出（`fixture_stdin_ended: false` 保留）；7 个场景回执均严格 1 次；transport failure 仍 exit 1。同一主机 MMX 套件 135.5 s → 58.3 s。PR #41 的宽限本身有效：负载下 delay=0 时 EOF 与定时器仅差 4–5 ms。

### W3（P2）并行度用例 `peak === 2` 对调度停顿敏感

- 反例：第 1 轮 ZCode `not ok 31 actual parallelism never exceeds --concurrency`（`peak concurrency was 1, expected exactly 2`，用例 3510 ms；该窗口主机 CPU 均值 64 %、峰值 93 %，来自无关后台进程）；第 2 轮 1027 ms 通过；定点复现空载 5/5、12 核合成负载 5/5 通过。未复现；不归因 Defender。
- 根因（订正：未确认假说）：代码里可见的敏感点是 CONC_PROBE wrapper 只保持 250 ms，两个兄弟 wrapper 的启动偏差超过 250 ms 就不重叠；测试名是上界（never exceeds），断言同时要求下界（reaches 2），下界对调度敏感。该窗口的主机 CPU 数据只是相关性，首次失败没有保留 START/END 时间线，**首次失败的根因尚未确认**；"瞬时主机负载"是假说，不是结论。（2026-11-30 更新：该机制已在本机合成负载下带时间线复现并修复，见文末"Windows 遗留项收尾"；对 11-29 当次失败的归因仍是推断。）
- 修复：`skills/zcode/tests/zcode-batch.test.js`：每个 probe 先等待第 2 条 START（有界 2 s）再保持 250 ms；上界断言不变。`.zcode-release.json` 经 `repin-release.js` 重钉（仅 `tests/zcode-batch.test.js` 一行摘要变化）。
- 修复后：6/6 通过（空载 1.1–1.5 s，负载 1.6–2.3 s）。

### W4（P3，设计限制，记录不改）Windows 永不释放 durable slot

`mmx-job.js` 要求 `groupGone(child) === true` 才允许释放，而 `groupGone()` 在 win32 恒为 `null`。实测 `slot_released: false`，`owner.json` 持有已退出的 worker pid；同 slot root 的下一个 job 等待 `--slot-wait-ms` 后 `MMX_SLOT_BUSY`。这是安全方向（`04-durable-tasks.md` 已写明 Windows 不据此宣称可安全释放），本轮不改语义；操作上的后果需要知道：**Windows 上一个 slot root 只能完成一个 durable job，之后需人工处理**。

### W5（P3）课程原文校验在 CRLF 检出下失败

清单 `3e4300c2…` / 943128 B；`git show HEAD`（LF）与清单**完全一致**；磁盘 CRLF 版 `f2af9c58…` / 957355 B（多 14227 个 CR）。修复：`read_source.py --verify` 与 `validate_package.py` 对 LF 归一化字节做哈希与计数（项目对清单的既有约定），其他任何改动仍会失败。

哈希契约（订正，见文末收尾记录）：SHA-256 与字节数现在**针对 LF 归一化内容**，等于清单与 `git` 中的 LF blob；它**不等价于当前磁盘文件的原始字节哈希**（CRLF 检出下磁盘为 `f2af9c58…` / 957355 B）。"与清单一致"说的是内容等价，不是磁盘字节一致。

### W6（P3）Hermes decision-finalizer 的测试在 Windows 上不可移植

`_shell_words()` 按设计拒绝含反斜杠的命令，`_same_path()` 已用 `Path.resolve()`；不可移植的是测试——它们把 `str(Path)`（`D:\…`）插进 shell 命令。修复：`tests/test_decision_finalizer.py` 的命令串改用 `Path.as_posix()`（POSIX 上与 `str()` 相同），`_same_path` 直调与 `workdir` JSON 字段不变。`08` 曾把这组失败归因为宿主 Python 环境；实际根因是测试路径拼写与 CRLF 检出，修复后 Windows 本机 Python 全绿。

## 测试结果（Windows 原生，Node v22.23.4，强制离线入口）

| 套件 | 基线 `7f50073`（第 1 轮 / 第 2 轮） | 修复后 |
| --- | --- | --- |
| skills/zcode | 103 = 96 过 / 1 败 / 6 跳 → 97 / 0 / 6 | 103 = 97 过 / 0 败 / 6 跳（52.3 s） |
| skills/mmx | 162 = 146 过 / 0 败 / 16 跳（135.5 s） | 163 = 147 过 / 0 败 / 16 跳（58.3 s） |
| skills/zcode-mmx-review | 282 = 275 过 / 0 败 / 7 跳 | 282 = 275 过 / 0 败 / 7 跳（42.6 s） |
| Python tests | 20 败 / 131 过 | 151 过 |
| Python lead-acquisition-coach | 1 败 / 1 过 | 2 过 |
| Python modern-thinking-tools | 19 过 / 1 跳 | 19 过 / 1 跳 |

其他实测：F02 家族独立 6 轮每轮 15 = 14 过 / 0 败 / 1 跳（86.8–93.2 s），`fixture deadline exceeded` 为 0，单用例最长 10.3 s（`FIXTURE_DEADLINE_MS = 30000`，30 s 的余量充足且未被放宽）；并发 MMX ∥ cross-review 两轮全过；全部 7 次全量运行 `ESOCKTNOSUPPORT` / teardown 未确认 / 残留进程均为 0；offline doctor `status: ok`。cross-review 在 `08` 中记录为 272 过 / 10 跳（Node v22.22.2），本轮 275 过 / 7 跳：当时跳过的 3 个用例现在通过，不是回归。

## 状态

DURABLE_DEFAULT=DISABLED；REAL_BACKEND=DISABLED；REAL_PROVIDER=NOT_EVALUATED；默认并发 1、自动重试 0；MMX request/wrapper/supervisor 600/630/650 s，ZCode 经 review-run 为 600/645 s（`zcode-batch.js` 单独直调默认 1200 s）。本轮零真实供应方调用。CI 绿不等于真实供应方验收。

## 仍未验证的边界

- 真实 CLI 传输栈与真实供应方：未验证，零真实启动。
- Windows 上 durable slot 释放：按设计不释放（W4），单次使用。
- symlink 防御、协作取消 marker、POSIX 进程组 fixture：仓库在 win32 自行跳过，NOT_EVALUATED。
- batch 启动后取消路径的 POSIX 分支：仅由 Linux CI 验证，未在 POSIX 原生主机执行探针。
- 第 1 轮并行度失败未复现（订正）："瞬时主机负载"是未确认假说，首次失败的根因尚未确认；Defender 的影响没有被证实为任何根因。

## 最终收尾（2026-11-29 晚，起点 `283d316`）

独立审查对 PR #42 提出的收尾项。范围与约束不变：不改任何超时、断言、并发与重试默认值，不做真实供应方请求；仍是 V2.2.2 收尾，不是 V2.3 架构重构。本节只追加，上文 W1–W6 的首次失败记录原样保留，订正以"订正"标注。证据明细见 `evidence/v222-final-closeout.json`。

### 订正清单

1. **W3 归因**：瞬时主机负载改为未确认假说；首次失败根因尚未确认（上文 W3 与边界已订正）。
2. **`mmx-job.test.js` 旧注释**：曾把"实时扫描 + Windows fsync 慢"写成超时被突破的确定原因；现改为"曾被怀疑、未被分离测量"。`FIXTURE_DEADLINE_MS` 数值不变。
3. **libuv Job Object**：只是对观察结果的一种机制解释，不是无条件的清理保证（上文 W1 已订正）。
4. **无回执 `verify = match` 的范围**：batch 启动前以 `"wx"` 预留的普通 0 字节 `receipt.json` 是合法占位；此时 `verify = match` 只证明**已绑定的生命周期记录**（request / started / execution / completion）彼此一致，**不证明未绑定的 `.shards` 目录完整**（`shard_archive_binding = none_no_receipt`）。有用例删掉未绑定的归档条目后仍得 `match`，这正是该边界的证明。
5. **LF 归一化哈希契约**：见 W5 订正。
6. **ZCode 安装副本同步**：本轮改了钉住文件 `tests/zcode-batch.test.js`，`.zcode-release.json` 已经 `node skills/zcode/scripts/repin-release.js` 重钉（仅该一行摘要变化，版本仍为 1.5.1）。任何**已安装的 `skills/zcode` 副本**（junction / symlink 宿主或手工拷贝）必须同步到重钉后的清单，否则在那份副本里运行 doctor / review 会因清单与文件不一致被拒绝；`doctor` 只核对**它所在检出**的清单与文件，不核对其他副本。
7. **Windows slot 保留**：策略未改、也不在本轮改动范围。`groupGone()` 在 win32 恒为 `null` → `slot_release_eligible` 永不为真 → 一个 slot root 只能完成一个 durable job，之后需人工处理。
8. **CI 语法检查 ≠ 真实平台运行**：GitHub Actions 的 `Native syntax only` 作业（macos-latest / windows-latest）只执行 `node --check`，并自行打印 `NATIVE_ACCEPTANCE=NOT_EVALUATED`；它不是 macOS/Windows 上的生命周期验收。Windows 原生离线验收来自本机（见下表）；**macOS 原生离线验收未运行，保持 NOT_EVALUATED**。

### 本轮修复与加固

| 项 | 位置 | 内容 |
| --- | --- | --- |
| R1 信号投递契约 | `skills/mmx/scripts/mmx-job.js` | `signalChild()` 检查 `child.kill()` 的 boolean 返回值并捕获其 `'error'` 事件（EPERM 等被 emit 而非 throw）；`""` 仅表示内核**接受了请求**，不是退出证明；ESRCH 作为"目标不存在"如实报告（对清理幂等，但不是投递成功）。worker 的 spawn-error 监听不再把 kill 拒绝记成 `spawn_error`。5 s + 2 s 宽限与 close 判据不变；Windows 仍按 `SystemRoot\System32` 绝对路径解析 `taskkill.exe`。 |
| R2 升级清理诊断 | `skills/mmx/scripts/batch-safety.js` | 进入升级分支与信号实际结果分开记录：`supervisor_force_outcome` 报告 `taskkill.exe not found` / `taskkill error <CODE>` / `taskkill exit <n>` / `taskkill timeout` / `process group SIGKILL accepted` / `SIGKILL accepted|not accepted` 等固定词 + 数字/errno 码，不含消息、命令行或路径。`supervisor_force_attempted` 仍只是"尝试"，`supervisor_tree_cleanup` 保持 `UNKNOWN`。8 s 硬截止不变；`finish()` 为拿到 taskkill 自身退出码最多等待 1 s，且不越过硬截止。 |
| R3 占位加固 | `skills/mmx/scripts/mmx-job.js` | `receiptWritten()` 用 `lstatSync()`：占位必须是普通文件；符号链接或目录占位一律拒绝，不再读穿、也不当作"无回执"。Windows 上目录的 `statSync().size` 为 0，旧逻辑会把目录占位误判为合法空占位。 |
| R4 测试加固 | `mmx-job.test.js`、`mmx-job-signal.test.js`、`mmx-job-fixture.test.js` | PID 探测只有 ESRCH 算消失（本机已验证：被回收的子进程对 `kill(pid, 0)` 答 ESRCH，受保护的系统进程答 EPERM），EPERM/EACCES 保留"存活或不确定"，其他错误即失败；事件文件等到可解析且字段有效；取消语义逐项断言；归档边界正反 5 类；W2 五个 stdin 顺序的生命周期探针。 |

### 测试结果（Windows 原生，Node v22.23.4，起点 `283d316`，代码终点 `ac6620a`）

启动器镜像 CI 的 `env -i`（PATH = Node 目录 + System32 + Windows，私有 HOME/TEMP 沙箱）。按序执行，无并行重负载。

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 1 信号 / 归档 / PID 定点 | `offline-test.js mmx-job-signal.test.js mmx-job.test.js` | 60 = 53 过 / 0 败 / 7 跳 |
| 2 durable 主动取消定点 | 同上按用例名过滤 | 10 = 8 过 / 0 败 / 2 跳 |
| 3 W2 stdin 生命周期探针 | `offline-test.js mmx-job-fixture.test.js` | 5 = 5 过 / 0 败 / 0 跳；回执→退出 38–48 ms |
| 4 skills/zcode 全量 | `offline-test.js 'skills/zcode/tests/**/*.test.js'` | 103 = 97 过 / 0 败 / 6 跳（45.4 s） |
| 5 skills/mmx 全量 | `offline-test.js 'skills/mmx/tests/**/*.test.js'` | 189 = 172 过 / 0 败 / 17 跳（54.2 s）；上一轮 163 |
| 6 skills/zcode-mmx-review 全量 | `offline-test.js 'skills/zcode-mmx-review/tests/**/*.test.js'` | 282 = 275 过 / 0 败 / 7 跳（48.9 s） |
| 7 Python | `pytest tests` / `modern-thinking-tools` / `lead-acquisition-coach`（`-p no:devtools`） | 151 过 / 19 过 1 跳 / 8 过（上一轮 2 过） |
| 7 静态检查 | `ruff check`（本分支触及的 `.py` 与测试目录） | 通过 |
| 8 offline doctor | `review-run.js doctor --offline --json` | `status: ok`，`real_api: not_called` |
| 9 release pin | 19 个钉住文件按 LF 归一化逐一核对 | 19/19 一致（磁盘均为 CRLF） |

订正：`ruff check .` 全仓并非零问题——`.github/scripts/zmx-userns-exec.py:13` 有 1 个既有的 I001（由 `7ee762b` 引入，早于 base `7f50073`，本分支未触及该文件）；此前各处"ruff baseline clean"指所查路径，不是全仓。

验收运行本身零失败。开发期新增用例的首次失败（共 4 组，均为测试/探针自身缺陷）保留在证据记录与本机归档 `01-targeted/FAILURES.md`，其中一次流程失误如实记录：一个仓库外探针首轮漏声明离线 fixture 契约，batch 走到生产 wrapper，`mmx-chat.js` 在仅含 Node 目录的 PATH 下找不到 launcher，返回 `cli_missing`——零 CLI 启动、零供应方请求。

### 独立待办（2026-11-29 晚评估时的状态；Windows 项已于 2026-11-30 处理，见下节）

- `skills/zcode/scripts/batch-safety.js:283` 仍以裸名 `spawn("taskkill.exe")`，是 R2 所在 helper 的同源副本（W1 当时只改了 mmx 一份）。经 review-run 运行 zcode batch 时继承宿主 PATH，今天可用；但在与 durable job 相同的白名单 PATH 下会 ENOENT。修复需同步两份 helper 并重钉 `.zcode-release.json`，单独立项。**→ 已修复（`1def96d`）。**
- `skills/zcode/scripts/zcode-chat.js:268`、`skills/mmx/scripts/mmx-chat.js:200`：同类裸名 taskkill。**→ 已修复（`1def96d`）。**
- PID 存在性探测把任意异常当作"不存在"的同源写法：`skills/mmx/scripts/mcode-verify.js:276`、`skills/mmx/tests/mmx-chat.test.js:389`、`skills/mmx/tests/batch-cleanup.test.js:62`、`skills/get-biji/scripts/lock.js:49`。`skills/zcode/scripts/zcode-run.js:20` 的写法（非 ESRCH 返回 `null`）是正确范式。（跨平台的测试/诊断代码，不属 Windows 专属，仍未改。）
- `validate_package.py` 对无法解码的原稿是未捕获异常退出（exit 1），方向正确但不是结构化的 FAIL 行。

## Windows 遗留项收尾（2026-11-30，起点 `87b5328`）

范围按负责人口径收窄为 Windows 电脑：macOS 不再投入工作，保持 NOT_EVALUATED。证据明细见 `evidence/v222-windows-followup.json`。

### 修复

| 项 | 位置 | 内容 |
| --- | --- | --- |
| zcode 同源 helper | `skills/zcode/scripts/batch-safety.js` | 升级分支与 mmx 副本重新一致：`systemTool()` 按 `SystemRoot\System32` 绝对路径解析 `taskkill.exe`，无裸名回退；`supervisor_force_outcome` 如实报告解析结果 / 自身退出码 / 超时 / 组信号与子进程 kill 结果。`forceAttempted` 仍只是尝试，`supervisor_tree_cleanup` 保持 `UNKNOWN`，8 s 硬截止不变。 |
| 两个 chat wrapper | `zcode-chat.js terminateTree()`、`mmx-chat.js terminateChildTree()` | 同样绝对路径解析；解析不到则不发信号（zcode）或走仅根进程的回退（mmx），都不回退裸名，也都不宣称清理。 |
| 源码守卫 | `skills/zcode-mmx-review/tests/system-tool-resolution.test.js` | 扫描三个 Skill 的全部生产脚本：不得以裸名启动 `taskkill` / `powershell`；各解析器形状一致。 |
| W3 并行度用例 | `skills/zcode/tests/zcode-batch.test.js` | 探针改为**由测试进程放行**：测试观察到 2 个 START 后写放行文件（上限 30 s），探针再等到同伴有 RELEASED 且未 END（上限 5 s）才保持 250 ms。`peak === 2`、四探针 START/END 配对与带时间线的失败信息均不变。标记写入遇 `EPERM/EBUSY/EACCES` 有界重试。 |
| 重钉 | `.zcode-release.json` | 4 个摘要更新，版本仍为 1.5.1（与本仓此前对 `zcode-chat.js` 的修复一致，未做版本发布）。 |

### W3 的证据（改测试前后各带时间线）

- **修复前**（当前钉住的旧逻辑，合成负载 = 32 个忙循环进程 / 16 逻辑核）：12 轮负载中 **1 轮复现 `peak = 1`**——首轮对 START 间隔 **2933 ms**，超过 2000 ms 屏障，时间线
  `START@0 END@2284 | START@2933 END@3193 | START@4969 END@5234 | START@5524 END@5780`，每一对都错开。另两组采样里第二对的启动间隔已达 1759 ms。这证实"启动偏差超过有界屏障"足以造成 11-29 的现象；当次失败没有时间线，归因仍是推断。
- **第二个独立缺陷**：只改会合屏障后，两次采样各有 1 轮 `peak = 1`，原因是**第一个 wrapper 崩溃**（`child_error`）。直接实验（40 轮 × 2 个并发 wrapper）捕获 1/80：`EPERM: operation not permitted, open …\conc.log`，位于写 START 标记的 `appendFileSync`——并发创建/打开共享日志时的瞬时拒绝。旧夹具的写入同样无保护。
- **修复后**：合计 **72/72 轮 `peak = 2`**，最小重叠 254–257 ms，START 间隔最大 11856 ms 也不再影响下界；288 次 wrapper 启动零标记崩溃。

### 平台事实（本轮新增）

- Windows 上 Node（v22.23.4）在 `%SystemRoot%` 不是真实 Windows 目录时**自身无法启动**（`Assertion failed: ncrypto::CSPRNG(nullptr, 0)`）。因此"SystemRoot 下解析不到 `taskkill.exe`"对运行中的 Node batch 不是可达状态，也无法用给子进程伪造 SystemRoot 来模拟；该分支保留"报告而非沉默"，由解析器单测与源码守卫覆盖。
- 本次会话不具备创建文件符号链接的权限（`EPERM`），cross-review 的 3 个符号链接用例自行跳过（11-29 当天是通过的）——属环境差异，不是回归。

### 测试结果（Windows 原生，Node v22.23.4）

| 套件 | 结果 |
| --- | --- |
| skills/zcode | 106 = 100 过 / 0 败 / 6 跳（上一轮 103 = 97 / 0 / 6） |
| skills/mmx | 190 = 173 过 / 0 败 / 17 跳（上一轮 189 = 172 / 0 / 17） |
| skills/zcode-mmx-review | 284 = 274 过 / 0 败 / 10 跳（上一轮 282 = 275 / 0 / 7；新增 2 过，另 3 个符号链接用例因本会话权限跳过） |
| offline doctor | `status: ok`，19/19，`real_api: not_called`，清单版本 1.5.1 |
| release pin | 19/19（按 LF 归一化） |
| Python | 本轮无 Python 文件改动，未运行 |

验收运行零失败（Windows 原生）。**Linux CI 首次失败（run 46341272417，head `473a1b2`）**：Node 22 Linux 作业失败于 mmx 190 = 185 过 / **1 败** / 4 跳——`mmx-chat.test.js` 的 `Windows taskkill failure checks result and falls back` 对解析器返回的路径断言 `path.isAbsolute()`；POSIX 上没有 SystemRoot，Windows 风格回退值经宿主 path 模块拼接后不是 POSIX 绝对路径。分类：**测试缺陷**（`1def96d` 引入的平台相关断言，非产品缺陷）；zcode 106 = 104 / 0 / 2 通过，cross 未运行。修复 `79edd61`：改为平台无关地断言"不是裸名、等于解析器结果、以 `System32/taskkill.exe` 结尾"。开发期首次失败（探针模板拷贝未求值；两个新用例首轮失败；会合屏障改完后的标记 EPERM）均保留在证据记录与本机归档 `01-targeted/FAILURES.md`。

### PID 存在性探测（2026-11-30 追加，负责人口径"那 4 处也修了"）

统一语义（与 `mmx-job.test.js` 的 `pidState()` 和本机验证一致）：**只有 ESRCH 算不存在**；EPERM/EACCES 与一切不可判定的错误都算"活着"。两处生产代码的判定决定删除密钥目录 / 接管锁文件，必须失败保守，交给各自的 `STALE_MS`（24 h）/ `LIVE_TOO_OLD_MS`（2 h）窗口兜底回收；两处测试改为失败即报错，而不是假通过。

| 位置 | 旧行为 | 修复 |
| --- | --- | --- |
| `skills/mmx/scripts/mcode-verify.js` `pidAlive()` | 非 EPERM 错误一律"已死"→ 清扫可能删除活实例的密钥目录 | 非 ESRCH 一律"活着"；新增 `mcode-verify-sweep.test.js` 端到端：活 pid / 受保护 pid 4 保留，已回收 pid / 损坏标记回收 |
| `skills/get-biji/scripts/lock.js` `pidAlive()` | 同上 → 可能抢走活着持有者的锁 | 同上；`lock.test.cjs` 新增 pidAlive 单测（含注入 EPERM/EACCES/EINVAL/非 errno → 活着，ESRCH → 已死） |
| `skills/mmx/tests/mmx-chat.test.js` 树挂子孙检查 | 任意异常=已死 → 断言可能假通过 | 三态：ESRCH=已死，EPERM/EACCES=活着，其他错误直接失败 |
| `skills/mmx/tests/batch-cleanup.test.js` `alive()` | 同上 → 幸存者可能从列表消失 | 同上 |

验证：get-biji `lock.test.cjs` 11 = 10 过 / 1 跳（darwin）、`format.test.cjs` 10 过；`dedupe.test.cjs` 在本会话因无符号链接权限于装载期 EPERM 失败——**HEAD 上即如此**（改动暂存后复测同样失败），环境问题非回归（同日稍后修复，见下节）。mmx 定点 60 = 55 / 0 / 5，全量 **191 = 174 / 0 / 17**。get-biji 不在任何 CI 工作流里，测试只在本机跑。`teardown.js`（三个测试 support 目录共享）仍是 EPERM→活着、其他→不判活的旧形状：其失败方向是"少报一次清理失败"，不属本轮 4 处，未动。

### get-biji `dedupe.test.cjs` 的装载期 EPERM（2026-11-30 追加）

- 原因：测试在装载期无保护地创建**文件符号链接**，本会话没有该特权 → `EPERM` → 整文件 `not ok 1`，6 个用例全部无法执行。
- 修复（`56516be`）：能建文件符号链接的宿主照旧使用；Windows 上被拒（EPERM/EACCES）时改用**目录 junction**指向笔记根之外、内含第三个 `n1` 笔记的目录——`lstatSync().isSymbolicLink()` 对 junction 同样为 `true`，走的是 `dedupe.js` 里同一行守卫。两者都建不了时该断言按原因自跳过（skip 不是通过），其余断言照常执行。测试结束移除自己的临时根。
- 变异核对：在副本里删掉 `dedupe.js` 的符号链接守卫后，junction 版断言 `not ok 4`（6 过 / 1 败）——替身确实能发现守卫被移除。
- 结果：本机 `dedupe.test.cjs` **7 = 7 过 / 0 败 / 0 跳**（诊断行 `# dedupe link fixture: junction`）；get-biji 全部 node 测试 28 = 27 过 / 0 败 / 1 跳（darwin）；Python 回归 1 过。
- 过程中的首次失败：改完后首轮是 6 过 / 1 跳——`{ skip: linkSkip }` 初值 `null`，而 node:test 把除 `false` 以外的任何 skip 值都当作跳过；初值改 `false` 后 7/7。已记入证据与本机归档。
- 平台事实：Windows 上目录 junction 不需要特权；`lstatSync()` 把它报告为符号链接（`isDirectory`/`isFile` 均为 false）。
- 订正：记录本节的证据 JSON 先于本文落地（`b17dcd5` 的提交说明称同时更新了本文，实际未更新，系当时一次文本替换未命中）；本文随后补上。

### 状态（不变）

DURABLE_DEFAULT=DISABLED；REAL_BACKEND=DISABLED；REAL_PROVIDER=NOT_EVALUATED；默认并发 1、自动重试 0；MMX 600/630/650 s 超时链未动；零真实供应方调用。

## V2.2.3 测试真实性收尾（2026-11-30，PR #43，起点 `306a2b4`）

外部定点复核（源码级、只读）对 PR #42 提出 9 条改进意见；逐条对 main 核实全部成立。本轮按"只修确认缺陷与测试真实性"落地 4 个提交（PR #43）：

| 提交 | 内容 |
| --- | --- |
| `d65c1cd` | **A** teardown.js（三套各一份）三态化：只有 ESRCH 算不存在；命令行查询失败 ≠ PID 复用——不可验证的 pid 既不发信号也不当作已退出，teardown 按名失败；**B** 已观测退出的根不再按数字 PID 定向（mmx-job `signalWithTaskkill`/`stopBatch`、mmx-chat `terminateChildTree`）；**C** "taskkill started" 只在进程创建后记录，同步 spawn 失败替换占位符（两份 batch-safety 逐字一致）；**D** `systemTool`×5 与 `sysTool` 只认绝对路径 + 普通文件；新增同源守卫 |
| `559c1d2` | **E** durable 记录格式 5：`batch_spawn_requested` / `batch_started`（spawn 事件）/ `batch_spawn_error` / `signal_delivery` 三生命周期分立，verify 不变量同步，format 4 拒绝而非升级；本机实测：Node 对缺失可执行文件的创建失败依次发 `error`（ENOENT）与 `close`（码 -4058）且不发 `spawn` |
| `cdccd5c` | **F** 并行度探针 fail-closed：放行/同伴等待共享一个上限（`FAKE_CONC_BARRIER_MS`）；超时显式 `TIMEOUT` 标记 + 错误回执，不再"超时后继续出成功回执"；后续探针见 TIMEOUT 快速失败；判定抽成纯函数 `assessConcurrency` 并共享反例表；端到端反例（`--concurrency 1` → 无人放行 → TIMEOUT → 判决 peak=1）；标记日志不可写时明确失败 |
| `ef4b429` | 新 teardown 单测的两个真实子进程改走共享环境——cross 的 S0 守卫在全量运行中当场抓获，守卫生效的直接证据 |

验收（Windows 原生，head `ef4b429`）：zcode 112 = 106/0/6；mmx 211 = 194/0/17；cross 287 = 277/0/10；doctor ok 19/19；pin 19/19；零假通过。Linux CI（run 46372016408）4/4 success：zcode 108/0/4；mmx 204/0/7；cross 295/0/0；Python 151/20/8。
首次失败（均保留）：F-E1 并行度判定测试自身预期连错三次（缺 END 会推高重叠计数、无 START 的 END 会递减计数、变形标记是多个 finding 之一——均未触及被测代码）；F-V1 S0 守卫当场抓获新单测的 cleanEnv 缺失（见上表末行）。
未做/不做：Windows durable slot 架构（Windows Job Objects，独立立项）；durable 真实启动失败无法原生构造（可执行文件固定为 `process.execPath`、脚本被钉住），该生命周期由纯函数单测与记录篡改用例覆盖；超时/门禁/版本全部冻结。
