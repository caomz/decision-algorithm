# V2.2.2 Windows 原生验收与修复记录

固定验收基准 `7f50073c4b63142c84e2e068e92c3a49296e352c`（合并 PR #41）。本记录只追加，不改写 `05`/`06`/`08` 的任何历史内容。

## 范围

Windows 11 原生环境（无 WSL）对 V2.2.1 做一次全量离线验收：三套强制离线入口顺序回归两轮、MMX 与 cross-review 受控并发两轮、F02 家族独立 6 轮、stdin 生命周期探针、durable job 语义与崩溃/取消探针、安全门禁核验。发现的缺陷按最小修复收尾；不扩大架构，不改任何门禁、超时或断言。证据明细见 `evidence/v222-windows-acceptance.json`。

环境要点：Node v22.23.4，`core.autocrlf=true`（磁盘为 CRLF）；启动器镜像 CI 的 `env -i`（PATH = Node 目录 + System32 + Windows，私有 HOME/TEMP 沙箱），泄漏探针证实子进程 0 继承 API key / proxy / `NODE_OPTIONS`。Windows 没有网络命名空间隔离，隔离级别是环境变量白名单，如实记录。

## 每项缺陷：位置、反例、修复、回归

### W1（P1）durable job 在 batch 启动后取消 → worker 崩溃、job 永久 UNKNOWN

- 反例（Windows，2/2 必现）：`cancel()` 后 `status` 20 s 内始终 `unknown`；`execution.json` 以 `batch_exit_observed: false` 写出，`outputs["receipt.json"].bytes === 0`；`supervisor.log` 以 `supervisor_error / operation_refused`（退出码 2）结束；无 `completion*.json`，`verify = incomplete`。batch 与 fixture 的消失只是 worker 崩溃的副作用：libuv 在 Windows 的全局 Job Object 让非 detached 子进程随父退出。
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
- 根因：CONC_PROBE wrapper 只保持 250 ms；两个兄弟 wrapper 的启动偏差超过 250 ms 就不重叠。测试名是上界（never exceeds），断言同时要求下界（reaches 2），下界对调度敏感。
- 修复：`skills/zcode/tests/zcode-batch.test.js`：每个 probe 先等待第 2 条 START（有界 2 s）再保持 250 ms；上界断言不变。`.zcode-release.json` 经 `repin-release.js` 重钉（仅 `tests/zcode-batch.test.js` 一行摘要变化）。
- 修复后：6/6 通过（空载 1.1–1.5 s，负载 1.6–2.3 s）。

### W4（P3，设计限制，记录不改）Windows 永不释放 durable slot

`mmx-job.js` 要求 `groupGone(child) === true` 才允许释放，而 `groupGone()` 在 win32 恒为 `null`。实测 `slot_released: false`，`owner.json` 持有已退出的 worker pid；同 slot root 的下一个 job 等待 `--slot-wait-ms` 后 `MMX_SLOT_BUSY`。这是安全方向（`04-durable-tasks.md` 已写明 Windows 不据此宣称可安全释放），本轮不改语义；操作上的后果需要知道：**Windows 上一个 slot root 只能完成一个 durable job，之后需人工处理**。

### W5（P3）课程原文校验在 CRLF 检出下失败

清单 `3e4300c2…` / 943128 B；`git show HEAD`（LF）与清单**完全一致**；磁盘 CRLF 版 `f2af9c58…` / 957355 B（多 14227 个 CR）。修复：`read_source.py --verify` 与 `validate_package.py` 对 LF 归一化字节做哈希与计数（项目对清单的既有约定），其他任何改动仍会失败。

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
- 第 1 轮并行度失败未复现，归因为瞬时主机负载；Defender 的影响没有被证实为任何根因。
