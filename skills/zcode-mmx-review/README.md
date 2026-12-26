# zcode-mmx-review · ZCode/MMX 双模型交叉验证执行规则

> 本目录是**交叉验证规则文档**（非 skill，无 `SKILL.md`，不会被一键安装器当成可安装项）。
> 配套的 skill 本体在同级的 [`../zcode/`](../zcode/) 与 [`../mmx/`](../mmx/)。

---

## 统一入口

在本目录运行 `node scripts/review-run.js`。显式指定 `--backend real` 会由当前 checkout 的 ZCode 和 MMX wrapper 分别执行审核。Mac 的 MMX 会按登录钥匙串顺序处理已确认的认证和额度拒绝。两侧收到相同的审核材料及证据 ID，入口用同一个 `validateReview` 判定有效票。

### 命令

每轮只在后台派发一次 `run`，记下任务标识和输出位置，用 `status --run` 跟踪原目录。下面的真实运行示例各自独立，按场景选一条。首次真实运行必填 `--material-kind`，fixture 可选。分类不自动设置时限或证据要求。

| 送审材料 | 参数 |
| --- | --- |
| 视频脚本、分镜、成片说明和视频制作计划 | `--material-kind video --profile video` |
| 代码、配置或规则变更 | `--material-kind change --require-evidence change` |
| 正式计划 | `--material-kind plan` |
| 文章和文案 | `--material-kind content` |
| 其他材料 | `--material-kind other` |

```bash
# 手动诊断。run 已包含预检，不需要先执行 doctor。
node scripts/review-run.js doctor --offline [--json]
# 核对本机实际入口、代理 guard 与生效时限；两侧模型请求均为零
node scripts/review-run.js doctor --runtime --json

# 本地校验单份 MMX 回执。必须传原始 ID 数组，退出码 0/1/2 对应 PASS/FAIL/NOT_EVALUATED。
node scripts/review-run.js validate-mmx --receipt "$RECEIPT" --evidence-ids-file "$IDS"

# 正式计划。使用已脱敏的审核包和全新输出目录，PATH 中需有已登录的 zcode 和 mmx。
node scripts/review-run.js run --backend real --material-kind plan --require-evidence goal --packet "$PACKET" --out "$NEW_RUN_DIR" &
node scripts/review-run.js status --run "$NEW_RUN_DIR"
# 等原轮归档后再复验，内容 FAIL 或未评估也要复验。
node scripts/review-run.js verify --run "$NEW_RUN_DIR"

# 长分镜先计算预算，再显式授权足够的片数。默认单片。
node scripts/review-run.js run --backend real --material-kind video --profile video --packet "$PACKET" --out "$NEW_RUN_DIR" --max-shards 2 &

# 本地 fixture 复核
node scripts/review-run.js run \
  --backend fixture --scenario both-pass \
  --packet examples/packet.json \
  --out <全新目录> \
  [--profile default|video] [--timeout-seconds 500] [--max-tokens 524288]

# 确需依次启动两侧时，仍由同一入口保存实交证据并判定
node scripts/review-run.js run --backend real --material-kind change --require-evidence change --packet "$PACKET" --out "$NEW_RUN_DIR" --separate-reason '需要错开两侧调度' &

# 仅重试允许重试的已核实终态。可省略分类以继承原值，显式指定须与原轮一致。
node scripts/review-run.js run --backend real --material-kind content --packet "$PACKET" --out "$NEW_RUN_DIR" --retry-from "$PREVIOUS_RUN_DIR" --retry-reason '补充已核验的证据' &


# 组装 v2 材料包（不启动 git、不跑测试，只消费已复核、已脱敏的输入文件）
node scripts/review-run.js pack --out <新包.json> \
  [--facts FILE] [--goal-file FILE] \
  [--patch-file FILE --base <40位SHA> --kind worktree_patch|commit_range [--head <40位SHA>]] \
  [--test-log FILE --test-cmd "命令" --test-exit 0]... \
  [--claims-file FILE]

# 复验一个运行目录（只读；不调用任何 wrapper）
node scripts/review-run.js status --run <运行目录>
node scripts/review-run.js verify --run <运行目录>
```

真实派发前，入口先获取发布读锁。发布进行中返回 `release_in_progress`。启动期间恰好有一次发布或回滚完成时返回 `release_changed`，换新的 `--out` 重跑同一命令即可。随后执行 `doctor --runtime` 的全部检查，包括本地文件、清单、schema、审核用的 provider 和运行环境。随后再次核对实际环境中的 provider、原生预算和指纹，运行一次 ZCode 原生 `--version`，限时 45 秒。ZCode 包装器在请求前独立核验版本。诊断失败时顶层 `reason` 取首个失败检查的原因。`doctor --offline` 不读取 provider 配置。两种诊断均不调用供应方原生 CLI，均列出 `profiles` 和 `parent_deadline` 警告，警告不改变退出码。`validate-mmx` 只读本地文件并给出单方判定，不能证明原始输入或两方独立性。

真实轮次固定使用 `GLM-5.4 / max` 和 `MiniMax-M4`，与你在 ZCode 里日常选的默认模型无关。入口给 ZCode 包装器传 `--provider`、`--model` 和 `--reasoning-level`，由它在内存中替换这一次请求的默认选择，用户的配置文件不改、不复制。provider 默认为 `bigmodel-api`，可用环境变量 `ZCODE_REVIEW_PROVIDER_ID` 换成另一个 provider ID（小写字母、数字和连字符，内置账号 provider 带 `account:` 前缀）。

预检与 ZCode 包装器共用路径解析。优先取 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`（`source=env`），否则取 `ZCODE_DATA_BASE_DIR` 或用户主目录下的 `.zcode/v2/provider_config.json`（`source=default`）。相对路径在切换工作目录前解析。入口最多读取 1 MiB，严格解析 UTF-8 JSON，只看 provider 规则、模型规则和默认选择，不取凭据字段。`effective` 是本轮实际使用的选择，`host_default` 是宿主默认选择，仅供参考：白名单外的值写成 `unlisted`，没有的字段记为 `null`。两者不同时 `override_active` 为 `true`。

ZCode 遇到不可用的选择不会报错，而是换成别的模型继续发送，所以有三道检查：

1. 预检确认该 provider 可用。没有配置、被隐藏、被停用，或 `GLM-5.4` 在其中被停用时，返回 `zcode_target_provider_unavailable`，`detail` 分别为 `provider_missing`、`provider_hidden`、`provider_disabled`、`model_disabled`，环境变量不是合法 ID 时为 `provider_id_invalid`。内置账号 provider 可以没有个人条目，它是否提供该模型由下一道检查判断。
2. 请求发出前核对正文中的模型，不符即停，零请求。
3. 真实回执的 provider、模型和档位须与固定值一致，两侧模型须分别为 `GLM-5.4` 和 `MiniMax-M4`。

固定模型期间，包装器拒绝对该配置文件及其锁、临时和备份文件的任何写入。手工改过的配置若不是 ZCode 自己的键序，ZCode 会尝试重写它，此时返回 `config_write_blocked`，原文件不变。在 ZCode 里保存一次设置即可恢复。

配置读取失败、超限、格式错误，`schemaVersion` 不是 1，没有 provider 规则列表，或默认选择存在但无效时，返回 `zcode_model_selection_unreadable`。`detail` 取以下 10 个值之一：`not_found`、`permission_denied`、`io_error`、`changed_during_read`、`not_regular_file`、`empty`、`too_large`、`invalid_utf8`、`invalid_json`、`invalid_selection`。分类只依据错误类型和错误码，不读取系统报错原文，也不输出配置路径。两种预检失败都在原生版本探测前停止，按 `detail`、`host_default` 和 `remediation` 排查。不要把完整配置、路径或密钥放进审核包。

fixture 后端只用 `tests/fixtures/backends/` 下的固定假 wrapper 与场景表（`scenarios.json` 里的键才可用）；不接受任何用户传入的脚本路径。

### 有效票与汇总

Mac 的材料审查会显示“用户目标未验收”。需要验证交付文件时，从仓库根运行 `node scripts/mac-review.js --goal-check ./goal-check.json`。此操作只读取本地文件。以下清单对应一条可逐字核验的要求，文件路径相对清单目录解析。

```json
{
  "request": {"locator": "本次聊天的用户消息编号", "source": "user-message.txt", "text": "请在交付文档中写入「试点待批准」。"},
  "criteria": [{
    "id": "approval-wording",
    "requirement": "交付文档中写入「试点待批准」",
    "check": {"type": "contains", "file": "delivery.md", "expected": "试点待批准"}
  }]
}
```

由主控从原始消息逐项登记必选条件，并在执行前固定验收清单及其 SHA-256。将同样结构的交付清单送入 `node scripts/goal-check.js DELIVERY.json --acceptance ACCEPTANCE.json --acceptance-sha256 HEX`，从本 skill 目录执行。漏列或改写已固定的必选项会被记录为未证实。仅传交付清单时，退出码 0 只表示文件条件通过，`declared_goal_status` 仍为 `UNVERIFIED`。验收清单的完整性、真实部署和用户体验由主控另取证据。逐字检查的 `expected` 应来自对应要求或 `check.reference` 所指独立原文。哈希参考值应取自已确定的版本。对尚无证据的条件保留该行并省略 `check`。

最终交付送审传 `--require-evidence goal`。实现变更送审传 `--require-evidence change`，派发前核对 v2 包中的原始目标、验收条件、实际 diff 和执行记录。模型报告的 `review_gate` 覆盖送审材料，统一回执另写 `goal_status=UNVERIFIED`，由主控对照交付证据出具目标验收结果。

每一方分别记录**回执和内容校验**与**材料绑定**两项结果。只有同时满足以下条件的响应才有投票资格：正常完成；回执和内容校验通过（wrapper 零退出、stdout 恰好一个严格 JSON、`cli_invoked/exit_code/status/complete/truncated`、模型身份来源与 stop_reason 符合各侧合同、ZCode 另加零工具与 `cleanup_confirmed===true`，且回执 review 与本地 `validateReview` 复判一致）；实收的材料字节与预期一致（ZCode 比对 material+IDs 并重建 P，MMX 比对实收 P；argv 参数同时核对）。

取消的轮次返回 `NOT_EVALUATED`。其余轮次中，任一有效 `FAIL` 优先；两票均有效、模型族已知且不同、两方均给出 `PASS` 时返回 `PASS`，其他情形返回 `NOT_EVALUATED`。`round_status=COMPLETED` 表示双侧已完成有效复核。退出码分别为 `PASS=0`、`FAIL=1`、`NOT_EVALUATED=2`。结果包含实际选用的 `backend`。

`run --profile default|video` 选择每侧的请求时限。省略时按 `default` 执行。显式 `--timeout-seconds`（1..3570）优先，MMX 包装器另留 30 秒。分片子轮继承生效秒数和说明。材料长、单侧常超过 500 秒时（例如逐镜核对的长分镜）选 `video`：2026 年 12 月实测 GLM-5.4 max 档 p50 约 452 秒，p90 触及 500 秒上限。该参数只调整时限与说明。

单包超过 24 KiB 时加 `--profile video`。2026-12-26 的真实探针发送了 60,677 B 的单包，ZCode 用时 722 秒，超过默认的 500 秒，MMX 用时 322 秒。

| profile | 两侧各自请求时限 | MMX 包装时限 | `operation.timeout_reason` |
| --- | ---: | ---: | --- |
| `default` | 500 秒 | 530 秒 | 真实请求短于 500 秒须指定 `--timeout-reason` |
| `video` | 900 秒 | 930 秒 | 时限取自本档时自动记录以 `profile=video` 开头的说明，显式原因优先；显式 `--timeout-seconds` 不自动记录，短于 500 秒仍须 `--timeout-reason` |

独立 ZCode wrapper 默认 1200 秒，独立 MMX 使用 500/530 秒。真实入口的 `--max-tokens` 是两侧分别适用的授权上限。MMX 还受本机 profile 和所请求模型的输出上限约束。归档的 `request.json` 记录共同授权上限及各侧实际 wrapper 参数。fixture 父进程等待每个假 wrapper 最多 30 秒。

### 记录与 verify

默认和视频请求时限由统一入口固定，独立 MMX profile 仍控制其输出上限。通常每侧父进程截止时间分别约 595 秒和 995 秒，`MMX_GLOBAL_SLOT=1` 时改为请求时限加 180 秒。截止后还可能等待 12 秒强制终止。分片和分开调度会分别计时。

等待时用 `status --run DIR` 查看原轮。目录尚未创建时退出 2，稍后重查。已有目录的下列状态均退出 0，不代表审核通过。

- `running` 继续等待。`liveness_unknown` 表示本机无法探测启动时间或原进程没有记录启动时间。到沙箱外重查并核对原后台任务，禁止重发。
- `terminal_unconfirmed` 先核实原进程和归档。`unreadable` 检查指定记录并保留证据。这些状态都不允许直接重试。
- `archived` 用 `verify` 核验。`invalid_archive` 保留现场并检查完整性。`preflight_failed` 读取 `preflight.json` 并记录阻断原因。

输入、证据、重试及输出位置检查都先于预检。参数或材料错误退出 2，不建目录。`--out` 须不存在且父目录已存在。真实预检失败退出 2，新目录只保存 `preflight.json`，与 stdout 的一行 JSON 相同，含 `reason`、`material_kind`、`native_requests=0` 和两项未评估状态。若入口依赖无法加载，仅当真实后端和新输出路径唯一明确时记账，未能确定的分类记为 `null`。

真实运行在派发前写入 `request.json`。单包和每个子轮的 `request.json`、分片父级的 `sharded-request.json` 都在顶层记录材料分类和 `planning`。其中 `attachment_budget_bytes` 是渲染后附件的字节上限，`max_shard_bytes` 是原始分片的字节上限。父级另记 `entry_version`，没有已复验子轮时也能区分入口版本。分类不写入 `operation` 或结果顶层。每侧 wrapper 从实际交给原生 CLI 的附件或消息文件读回正文并记录摘要。每侧退出后立即保存原始 stdout/stderr。

单包完成后，`--out` 下有输入组原字节（`packet.json`、`material.txt`、`evidence-ids.json`、`prompt.txt`）、`request.json`（预计哈希、两侧 argv、判定代码与溯源文件的 sha256）、每侧的 `*-execution.json`、`*-observed-input.json`（实收 argv、环境键名、原字节 Base64，未捕获记 `unobserved`）、原始 stdout/stderr、`result.json`，最后写入 `record-manifest.json`。

`result.json` 中每侧的 `failure` 只描述执行失败。有效票或仅因判票规则被拒时为 `null`。其余按执行和回执证据记录 `side`、`layer`、`basis` 和向下取整的 `at_seconds`（优先回执耗时，其次执行时长，未知为 `null`）。`layer` 取 `wrapper`（入口启动的包装器进程）、`cli`（原生 CLI）、`proxy` 或 `provider`。`proxy` 指 MMX 代理 guard 观测到的 CLI 到供应方之间的传输路径，无法据此判定具体代理节点。请求时限到期记为 `cli` / `request_timeout`。取消时 `layer` 为 `null`，未启动时 `layer` 与 `at_seconds` 都为 `null`。当前归档重放会核对 `failure` 和材料分类，旧指纹兼容归档不补造字段。

真实轮次的 `zcode-model-selection.json` 只记录 `mode`、`effective`、`host_default`、`override_active` 和检查时间。ZCode 证据位于 `<out>/zcode-artifacts/`，清单登记存在的 `receipt.json`、`launch.json`、`progress.json`、`stdout.ndjson.gz`、`stderr.log` 和 `prompt.txt`。分片父目录保留自身预检记录，每个 `parts/S-xxxx/run/` 独立预检并归档。顺序派发和另开目录的重试沿用同一布局。私有 HOME 位于临时目录，路径见 `launch.json` 的 `scratch_home`，不随证据复制。回执记录 `auth_link_removed`、`requested_reasoning_level`、`effective_reasoning_level` 和 `model_override`。`native_request_budget.model_override` 记录覆写是否生效、正文模型是否核对，以及正文里实际的推理字段 `wire_thinking` 与 `wire_effort`。

在 ZCode 证据目录用 `gzip -dc stdout.ndjson.gz` 查看 CLI 原始输出。包装器每 1 MiB 或 5 秒刷出一次，被强杀时可取回到最后一次刷出的内容。`raw_stdout` 记录文件名 `file`、原始字节数 `bytes`、原文摘要 `sha256`、压缩字节数 `compressed_bytes` 和完整性 `complete`。`verify` 对完整流严格解压并核对长度和摘要。缺回执或 `complete=false` 时，`raw_stream` 报告可恢复字节数 `recovered_bytes` 和缺失字节数 `missing_bytes`，缺回执时后者为 `null`。

`verify --run` 先核对清单摘要，再复算材料绑定、投票资格和结果。0.5.1、0.5.0 和 0.4.7 的归档指纹须与冻结表 `ENTRY_COMPAT` 精确匹配。单包和分片都可复算，结果标出 `compatible_entry_version`。这三种兼容档都不能用作 `--retry-from` 的来源。需要重试时用新目录重新运行。其他代码指纹漂移仍报告 `integrity=ok`、`replay=version_drift` 并退出 2，可用归档对应版本复算。只有 `replay=match` 且完整性通过才退出 0。回执诊断包含包装器和原生 CLI 的退出码、生效时限、协议错误及可核验的供应方 HTTP 状态、错误码和 `Retry-After`。Mac MMX 同时记录尝试次数和 Key 序号，可用 `MMX_KEY_POOL=0` 临时使用保存的登录。已知终态的新一轮可以关联前次归档清单及结果的指纹。

### 台账

在仓库根目录运行。每 20 轮或每两周查看一次。已结束的尝试不足 20 次时，报告会提示样本量。

```bash
node skills/zcode-mmx-review/scripts/review-ledger.js --root DIR [--root DIR ...] [--exclude DIR ...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]
```

`--root` 要给真实目录路径，各级目录都不能是符号链接。用 `--exclude` 排除测试目录。日期按本地时间计算，含首尾两天。台账只读，不跟随链接，不联网，不派发复核。

默认向 stdout 输出中文 Markdown 表格。耗时四舍五入到整秒，体积以 MB 显示，保留两位小数（1 MB = 1,000,000 字节）。加 `--json` 输出一行 JSON，含逐次记录 `rows`，保留原始秒数和字节数。两种格式都不输出材料或复核正文。

1. 按 `material_kind` 统计尝试数。真实归档须能从请求记录核对 ZCode CLI 指纹。仅有预检失败记录也计一次。分片只计父轮，移入其他运行目录的独立旧档单独统计。旧档缺少分类时归入 `unlabeled`。
2. 判决覆盖分为两侧有效、只有一侧、都没有。有效的 `FAIL` 也算一票。进行中和存活未知单列。
3. 每次失败只归一类，另列各侧原因。两侧都失败时取先结束的一侧。时间相同或缺失取 ZCode。
4. 分侧统计全部执行和有效票的耗时 p50、p90。耗时表的“最长”只取有效票的最大值。每片单算，预检拦下不计耗时。另列每侧请求次数和 ZCode 原始流压缩前与落盘体积。

| 失败原因 | 含义 |
| --- | --- |
| 超时 `timeout` | 父进程或请求达到时限 |
| 模型漂移 `model_drift` | 模型与策略或指定值不符，或模型覆写失败 |
| 结构错误 `invalid_review` | 回执或复核结果无法解析、结构不合规或判决不一致 |
| 分片缺证 `shard_evidence_gap` | 两侧都有有效票，分片汇总仍为 `NOT_EVALUATED` |
| 输出截断 `output_truncated` | 输出被截断，或输出、思考预算耗尽 |
| 原始流超限 `stream_capped` | 原始流达到采集上限，含 `output_limit` |
| 写入失败 `io_error` | 采集或写入失败 |
| 取消 `cancelled` | 整轮或单侧被取消，或该侧未启动 |
| 传输或供应方错误 `provider_error` | 连接、响应、配额、鉴权或 API 报错 |
| 宿主中断 `host_killed` | 宿主已退出且缺少最终记录，或包装器被信号终止 |
| 预检失败 `preflight_failed` | 发请求前被拦下，含 `release_changed` 和 `dependency_missing` |
| 其他 `other` | 记录不可读、归档损坏、重放不一致或原因未明 |

### 材料合同

`packet.json` v1 只认 `facts`（非空）与可选的 `constraints/assumptions/uncovered`；v2 另加 `goal / changes / execution / claims / provenance`，证据 ID 由入口按保留名派生（`GOAL`、`AC-n`、`DIFFSTAT`、`PATCH`、`TEST-n`、`CLAIM-n`，facts 的 id 不得与它们冲突），material 里的补丁与日志正文只在 evidence 出现一次。`run` 会复核补丁的 UTF-8 sha256、可解析性、空补丁与体积上限。`material_warnings`（`no_goal` / `no_changes` / `no_execution` / `claims_without_execution`）只提示材料形状，不影响 gate。

DIFFSTAT 的补丁解析规则：同一文件段内文本 hunk 与二进制标记（`GIT binary patch`、`Binary files … differ`）互斥，第二个二进制标记同样拒收；`GIT binary patch` 段内每个 hunk 必须以空行闭合，且至少有一个 `literal`/`delta` hunk；`Binary files … differ` 行只当二进制标记，不从这一行取路径。路径只从三处取：`diff --git` 头（两侧都能解析且去掉前缀后相同才给出默认名字，改名/复制段两侧不同，以 `rename to`/`copy to` 为准，头两侧引号不对称不拒收）、`rename to`/`copy to` 行、非 `/dev/null` 的 `+++` 行；整段结束仍没有路径则拒收。补丁必须用 git 的默认前缀生成（例如 `git diff --binary --src-prefix=a/ --dst-prefix=b/ <base>`）：`diff --git` 头旧侧 `a/`、新侧 `b/`，`---` 非 `/dev/null` 时 `a/`，`+++` 非 `/dev/null` 时 `b/`；改名/复制段的 `---`、`+++` 行必须分别正好是 `a/` 加 `rename from`/`copy from`、`b/` 加 `rename to`/`copy to` 的名字（git apply 同样核对）；配置了 `diff.mnemonicPrefix` 或 `diff.noprefix` 的补丁会被整份拒收，不静默失真。唯一无法识别的是 `diff.noprefix` 下从 `a/` 目录改名或复制到 `b/` 目录、内容不变的段：它没有 `---`/`+++` 行，与默认前缀补丁无法区分，按 `rename to`/`copy to` 记录，与 git 一致。补丁里的路径按 UTF-8 解码：引号串内的原始多字节字符（含增补平面的 emoji 等）整体还原，名字开头的 U+FEFF 按普通字符保留、不当作 BOM 去掉；引号转义（含 `\NNN` 八进制）聚合出的字节必须是合法 UTF-8，否则整份补丁拒收——与补丁本身不是合法 UTF-8 时的处理相同，与 `core.quotePath` 的取值无关。DIFFSTAT 行的**路径转义规则**与 `git -c core.quotePath=false diff --numstat` 的路径字段逐字一致：路径含 `"`、`\`、C0 控制字符（0x00–0x1F）或 DEL（0x7F）时整体加双引号，`\a \b \t \n \v \f \r \" \\` 用命名转义、其余控制字符用三位八进制 `\NNN`；其余路径（含空格、首尾空格、中文等非 ASCII）原样输出。这样不加引号的行永远不会以 `"` 开头、一个文件只占一行，路径字段无法伪造行边界。DIFFSTAT 行按路径的 **UTF-8 字节序**排序：名字必须是合法 UTF-8 之后，UTF-8 字节序就是原始字节序，与 `git numstat` 的行序一致。`execution.tests[].cmd` 必须是不含 CR/LF 的单行字符串（`pack --test-cmd` 与 `run` 走同一项校验），防止在 material 的 `cmd=…\nexit_code=…` 文本里伪造 `exit_code` 行。

### 限制

- 只在本 checkout 内有效：入口跨目录 require `../zcode/scripts/review.js` 等文件，不解析已安装的同名 skill（`doctor --offline` 会检查这一点）。
- 持久批次用 MMX 的 `mmx-job.js`；其快照、排队和恢复策略见 MMX skill。
- fixture 的 material 上限为 192 KiB。real 每片按完整渲染后附件的 UTF-8 字节数计算，上限 64 KiB。通过 `--max-shards N` 显式授权多片，支持 1..32。整包先规划，超预算在派发前报错。每片 ZCode 最多一次。Mac 双审每片 MMX 最多尝试三把钥匙串中的 Key，每把最多一次。只有确认 MiniMax 已拒绝请求才会继续下一把。每片共用同一个时限和每次请求的 `--max-tokens` 上限。可用 `--mmx-bin-dir ABS_DIR` 显式为 MMX 选择可验证的 npm 原生入口。
- Mac 上的取消由两侧 wrapper 清理各自启动的 CLI。MMX 在回执中记录实际的 `fetch_timeout_guard`；代理和原生 CLI 的长请求能力按对应环境单独验收。

---

## 这是什么

`zcode` skill 用 **ZCode CLI** 做文本复核（`/zcode <问题>`、`/zcode review <文件>`、`/zcode challenge <问题>`），`mmx` skill 用 **MMX CLI** 做同步文本复核。两者组成默认的**双模型交叉验证**组合。

| 文件 | 作用 |
|---|---|
| [`zcode-mmx-review.md`](zcode-mmx-review.md) | **默认执行规则**：一轮怎么跑、材料怎么发、结果怎么判、什么时候停 |
| [`provider-agent-review.md`](provider-agent-review.md) | **供应方规则**：外发授权、额度、模型身份核验、验收门禁 |

## 关键规则速览

- **持续授权**：2026-11-15 用户明确授权「进行交叉验证时，无论什么情况都默认授权」。供应方调用、材料外发、额度使用、追加复核与合理重试均视为持续获准，**不再逐轮询问**。本文优先于 skill 中较早的逐次授权要求。
- **默认组合**：ZCode / MMX。两方首轮用相同材料和稳定证据 ID，彼此不接收对方结论。
- 双审按上方统一入口示例后台运行一次，分片用 `--max-shards` 指定授权上限。
- 独立 ZCode 默认 1200 秒，监督器留 80 秒清理余量。统一入口默认两侧请求 500 秒，MMX 包装 530 秒。
- **结果判定**：`COMPLETED` 只表示两方有效完整返回、材料覆盖相同、模型身份可核验且相互独立（当前 GLM 与 MiniMax）。传输/超时/结构校验失败、截断、模型未知或同族时为 `NOT_EVALUATED`。
- **独立性**：以原生传输元数据为准（`receipt.provider` / `receipt.model` / `model_identity_source`），**不采信审核正文里的自称**。不同 CLI 名字不等于模型独立。
- **默认一轮**：有新修改、证据缺口或可修复失败时自行判断补验次数，不再设「超过次数须重新授权」。

## 本机正本

本目录是**记录副本**。实际生效的安装位：

| 内容 | 正本路径 |
|---|---|
| `zcode` skill | 各 harness 的 `skills/zcode/`（macOS：`~/.claude/skills/zcode/`；Windows：`~/.zcode/skills/zcode/` 等） |
| `mmx` skill | 各 harness 的 `skills/mmx/`（同上布局） |
| 本规则文档 | `~/.agents/harness/docs/` |

三个目录由发布流程安装，不再链接到本仓库。合同正本是唯一权威，本目录的两份是它的副本，其中的相对链接以正本位置为准。改合同时先在副本上写候选稿，随发布一起写入各安装根和正本。

调用前核对实际安装根与合同版本。旧入口不识别 `--material-kind`，新入口要求首次真实运行带此参数。统一入口、合同副本和调用模板须在同一批发布中切换。

## 发布与回滚（macOS、Linux）

64 KiB 真实探针跑完后，用写入归档的版本执行 `node tests/release/probe-judge.js <运行目录绝对路径>`，只读核验单包能否放宽到 64 KiB。第一层 `delivery` 检查传输和容量，第二层 `structure` 核对型号和每条验收条件，第三层 `decision` 只记录两侧和整轮的审核结果。两侧前两层都通过时退出 0（PASS），未通过时退出 1（FAIL），参数有误或归档不符合探针条件时退出 2（ERROR）。

`scripts/publish.js` 把一个提交里的三个 skill 和两份合同一起发布到各安装根。从仓库或批次目录运行，不能从安装根运行。它靠 `/bin/ps` 判断审核是否仍在进行，须在沙箱外执行。`publish` 和 `rollback` 不带 `--apply` 时只报告计划。

```bash
# 备好一批：从提交取文件，记录各目标的现状。路径都用真实目录，不用链接。
# 合同有改动时，用 --replaces 写明所替换版本的 sha256，正本后来被人改过就会拒绝
node scripts/publish.js stage --out <新批次目录> --root <安装根> [--root <另一安装根>] --contract-dir <合同目录> \
  [--replaces zcode-mmx-review.md=<sha256>] [--replaces provider-agent-review.md=<sha256>]
# 演练无误后加 --apply 执行
node scripts/publish.js publish --stage <批次目录> --backup <新备份目录>
node scripts/publish.js publish --stage <批次目录> --backup <新备份目录> --apply
# 回滚到这份备份
node scripts/publish.js rollback --backup <备份目录> --apply
```

`cross-validation/SKILL.md` 由另一个仓库维护，但写有本入口的命令。需要同批替换时，备批加 `--extra cross-validation/SKILL.md=<新文件>`，同样要用 `--replaces` 写明原版本。

执行顺序：

1. 关准入。`.zmx-release/pending.json` 只能由一个发布者建成，后来者退出。
2. 等正在运行的审核结束，最多 1100 秒，超时即放弃。只有进程不存在，或同一 PID 的启动时刻不符，才算已退出，查不清的都算仍在运行。
3. 逐个文件原子替换，再核对全部文件、联合清单和 `doctor --offline`。
4. 替换合同正本，更新发布标记 `.zmx-release/release.json`。
5. 准入再关 60 秒后重开，让启动时载入了旧模块的入口都碰到关闭的准入。

第 3 步开始前的任何失败都不改文件，并重开准入。之后失败则准入保持关闭，按打印的命令回滚。

回滚让每个目标各自回到发布前的内容和权限，不强求几处一致。本批新增的文件移到 `.zmx-release/set-aside-*/`，不删除。目标文件被别人改过时，发布和回滚都会停下并列出文件。

## 校验

`zcode` skill 自带发布清单 `.zcode-release.json`，按 skill 要求「调用前核对文件哈希」。

**哈希按 LF 归一化内容计算**：仓库在 Windows 以 CRLF 检出、macOS 以 LF 检出，按原始字节计算会让一端生成的清单在另一端必然失配。下面的脚本两平台通用（Windows 用 `py -3` 代替 `python3`）：

```bash
cd <repo>/skills/zcode
python3 - <<'PY'
import json, hashlib
from pathlib import Path
root = Path(".")
man = json.loads((root / ".zcode-release.json").read_text())
bad = [r for r, e in man["files"].items()
       if not (root / r).is_file()
       or hashlib.sha256((root / r).read_bytes().replace(b"\r\n", b"\n")).hexdigest() != e]
print("清单校验：", "全部通过" if not bad else f"不符 {bad}")
PY
```

或直接用 skill 自带工具重钉 / 校验：

```bash
node scripts/repin-release.js --dry-run   # 只报告
node scripts/repin-release.js             # 重写清单
```


## 阶段 4：分片覆盖清单（实验性）

通过独立离线入口 `scripts/shard-coverage.js` 生成确定性的 UTF-8 分片和验收条件覆盖计划；旧的 `coverage_declared` 仍只是模型自述，不是覆盖充分性证据。

```sh
node skills/zcode-mmx-review/scripts/shard-coverage.js plan \
  --packet /absolute/path/to/packet.json \
  --out /absolute/path/to/new-coverage-dir \
  --shard-bytes 8192
node skills/zcode-mmx-review/scripts/shard-coverage.js verify \
  --run /absolute/path/to/new-coverage-dir
```

- 不截断多字节字符，材料按字节连续分片；每个分片记录起止偏移和 SHA-256。核验会完整拼接并与原材料逐字节比较，拒绝缺失、额外文件、文件篡改，以及重定向归档根目录或 `shards` 目录的符号链接/junction。
- 存在 `goal.acceptance` 时，为每条验收条件建立**全部分片**的保守必查矩阵；无验收条件时，不因模型“已检查”而得到 PASS。
- `evaluateCoverage(plan, records, { cancelled })` 是纯函数：先校验分片编号、字节区间、证据 ID 和完整验收矩阵的结构；调用方还必须先从原始 packet 重建/核验 plan，再使用现有 `evaluateSide` 和输入绑定验证每个分片对应的 ZCode / MMX 回执、模型族、进程状态后，才能喂入这些记录。单纯人工伪造 `eligible:true` 或一个摘要布尔值，不是可信执行证明。
- 任何缺片、重复/未知分片、哈希不符、模型族不独立、材料未绑定或未验收均阻断 PASS；已验证的 P1 FAIL 不会被其他分片缺失冲淡。整轮被取消时，调用方必须传入 `cancelled: true`，最终判定按现有执行器规则降为 `NOT_EVALUATED`，保留原始缺陷回执供诊断。
- 多片真实入口把每片范围、原材料哈希和本轮标识一并绑定到两侧输入。顶层复验从原包重建计划和每片 packet，并复验每个真实子档案。只有作者显式声明 `goal.acceptance_scope="per_shard"`、各片条件均独立可验、双侧资格及覆盖均成立时，才接受汇总 PASS。缺省或 `whole_document` 保留跨片全局待验；已绑定的有效 FAIL 和取消裁决沿用单包优先级。
- 当前分片是规范材料的连续字节段，可能跨越 JSON 或证据结构边界。后续执行器仍需为每片提供目标、验收条件和关联上下文，并结合全部分片审核；不能把这些原始片段直接当作语义完整的独立审核包。
- 本模块验证本地计划结构及传入资格记录的一致性；分片交付与复核资格是否成立，仍依赖调用方先完成的执行验证和输入绑定，不能由本模块接受的布尔字段独立证明，也不保证模型真正理解每条验收条件。主 Agent 应保留审查、抽样复核与误报纠正流程。

