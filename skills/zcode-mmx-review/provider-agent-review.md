# 供应方审核规则

本用户任务的交叉验证默认采用 [ZCode/MMX 双模型合同](zcode-mmx-review.md) 并享持续授权（必要材料脱敏外发、调用额度与合理重试无需重复确认；旧 AGY 自动 Hook 保持停用）。本页定义各供应方入口调用与回执核验契约。

| 审核入口 | 调用路径 | 核心验收证据 |
| --- | --- | --- |
| 默认 Mac 双模型审核 | 使用已安装的 [review-run.js](</Volumes/WorkSSD/.claude/skills/zcode-mmx-review/scripts/review-run.js>) 的 `run`，只派发一轮（自带预检），再复验该归档 | 两份完整原始回执、模型族独立性、同材料覆盖、review-v1 判定与本地处置 |
| AGY 原生子 Agent | [project_review.py](../providers/agy/project_review.py) 隔离准备 + 原生 `invoke_subagent` | 子会话 ID、`DONE` 终态、唯一回传与工具守卫记录 |
| MMX 文本审核 | 已安装 [MMX](</Volumes/WorkSSD/.claude/skills/mmx/SKILL.md>)：单片 `mmx-chat.js --prompt-file` 同步入口、多分片 `mmx-batch.js` 批量入口（并行池 + 传输层 gate + 预算自愈） | `response.model`、原生结束原因、退出码、未截断完整响应与结构化判定 |
| ZCode 文本复核 | 已安装 [ZCode](</Volumes/WorkSSD/.claude/skills/zcode/SKILL.md>)：单片 `zcode-run.js` 持久后台入口（或 `zcode-chat.js`）、多分片 `zcode-batch.js` 批量入口（并行 + 双 gate） | 退出码/信号、`runtime.model_request` 零工具边界与 review-v1 判定 |

## 现行入口验收基线与复用规则

入口配置、CLI/wrapper 与权限边界未变时直接复用下列基线回执，无需每次新开会话重跑合成测试；CLI/runner/角色或权限范围变更时仅重验受影响入口（如本机 `agy.real` 升级至 `1.5.10` 后，显式启用 AGY 原生双子前按协议 2 重验一次即可）：

- **2026-12-06 Mac MMX 现行基线**。统一入口 `0.4.2` 使用 MMX skill `2.8.3` 和已核验的 `mmx-cli 1.0.31`。当前默认选中 `mac_config`，代理标记为 `proxy_budgeted`。本机 profile 为 `MiniMax-M4 / 262144 tokens / 500s / 530s`。真实回执的模型身份来自 `response.model`，显示 `MiniMax-M4` 完整结束。 [原生回执](</Volumes/WorkSSD/Archives/claude-tests/mmx-m4-compat-20261206/installed-m4-review/mmx-stdout.json>) · [安装核验](</Volumes/WorkSSD/Archives/claude-tests/mmx-m4-compat-20261206/local-verified-after-install.json>)

### 历史基线

- **2026-11-21 macOS 基线（GitHub `decision-algorithm` `origin/main` `e0d6aad`）**：已安装 `mmx` 2.6.0（`mmx-chat.js` / `mmx-batch.js`，`profiles/local.json` 默认 `524288 / 600s / 630s`，受管 35 文件白名单清单 `3db08b31…`，不含旧线 `mmx-run.js`/`mmx-slots.js`/`review-long.json`）与 `zcode` 1.5.0（`zcode-run.js` / `zcode-chat.js` / `zcode-batch.js`，`.zcode-release.json` 14/14 校验通过）。双侧冒烟与 `review-v1` 结构化真实调用均已通过：`GLM-5.3-Flash`（`runtime.model_request`，`tool_calls=0`）+ `MiniMax-M3.1-Flash`（`response.model`，`end_turn`，无截断）；旧 gstack `cross-validation` 协调器因缺旧线 6 文件处于阻断态（exit 2，用户已接受）。详见 [MAC-INSTALL-REPORT.md](</Volumes/WorkSSD/Archives/claude-tests/decision-algorithm-skill-install-20261121/MAC-INSTALL-REPORT.md>)。
- **ZCode 文本复核基线（2026-11-15，历史）**：CLI 0.17.1 / skill 1.1.1，`GLM-5.3-Flash` 零工具 Review 模式 `PASS`（原 `zcode-acceptance-20261115-4rgphro4` 测试归档已清理，运行时按实际 CLI/skill 清单核对）。
- **MMX 本机 CLI（2026-11-18）**：安装包 `mmx-cli` 版本为 1.0.29（当晚 `npm update -g` 重装的仍是同一版本）；新后台入口的本地验证与线上验收分别记录。**后台入口线上基线（2026-11-18/19，macOS）**：已安装 skill 2.6.2（发布 `d278793b…`，11-19 安装，回滚快照 `install-snapshot-262`）。2.6.2 新增 fetch 300 秒防护、`/v1` 基址规范化与 404 诊断；安装后按默认 PATH 跑真实后台 chat job：`MiniMax-M3.1-Flash` `end_turn`、完整，`fetch_timeout_guard=custom_launcher`、`base_url_env=stripped_v1`。[回执](</Volumes/WorkSSD/Archives/claude-tests/mmx-backport-20261119/evidence-262-install/installed-chat-receipt.json>)。2.6.1（发布 `949557cf…`）与 2.6.0 相比只改了多 job 汇总。2.6.0 时用 43.5 KB 材料跑真实 Review job：`MiniMax-M3.1-Flash` `end_turn`、未截断、`review_gate=PASS`，排队 272 ms、请求约 300 秒；该 job 经原版 CLI 加单次 base URL 覆盖发出。2.6.1 安装后，按默认 PATH 经包装脚本跑真实后台 chat job，`end_turn`、完整；把它与两份真实 Review 回执一起汇总，两个 gate 都是 `PASS`。[回执](</Volumes/WorkSSD/Archives/claude-tests/mmx-xval-fix-20261118/win-borrow/evidence/xval-r2/mmx-r3-receipt.json>) · [本地处置](</Volumes/WorkSSD/Archives/claude-tests/mmx-xval-fix-20261118/win-borrow/evidence/xval-r2/local-disposition.md>)。2.5.0 候选版的同类 job 请求约 379 秒：[回执](</Volumes/WorkSSD/Archives/claude-tests/mmx-xval-fix-20261118/evidence/xval-r1/mmx-receipt.json>) · [本地处置](</Volumes/WorkSSD/Archives/claude-tests/mmx-xval-fix-20261118/evidence/xval-r1/local-disposition.md>)。Windows/Linux 未验收。**本机 PATH**：PATH 上第一个 `mmx` 是 `~/.local/bin/mmx` 自建包装脚本（回执 `custom_launcher`）。它对 `text chat` 去掉 `~/.zshrc` 为 hermes-agent 导出的带 `/v1` 的 `MINIMAX_BASE_URL` 和代理变量，并取消 Node fetch 300 秒的响应头超时。2.6.2 起 wrapper 本身也会只对子进程去掉 `/v1`；`~/.npm-global/bin` 排在前面时，wrapper 直接启动原版 CLI 并预加载自带防护，但本机 shell 设了代理变量，回执为 `proxy_limited`，300 秒上限仍在。11-18 晚连续 HTTP 404 是 2.6.1 及以前把 npm 入口排在前面所致，`~/.mmx/config.json` 不用改。**历史单轮基线（2026-11-05）**为 CLI 1.0.28，`MiniMax-M3.1-Flash` `end_turn` 校验通过。[验收报告](</Volumes/WorkSSD/Archives/claude-tests/codex-provider-acceptance-20261105-h_iph9af/acceptance-report.md>) · [wrapper 回执](</Volumes/WorkSSD/Archives/claude-tests/codex-provider-acceptance-20261105-h_iph9af/mmx-wrapper.json>) · [配置预检](</Volumes/WorkSSD/Archives/claude-tests/codex-provider-acceptance-20261105-h_iph9af/mmx-preflight.json>)
- **MMX 入口解析（2026-11-27，skill v2.8.1，提交 `357d9f3`）**：v2.7.0 及以前的 native-budget 只认 PATH 上第一个 `mmx` 是不是已审计的 npm 包入口。本机 PATH 首项是自建包装脚本，因此整批调用会以 `native_budget_unavailable` / `unverified_launcher` **零请求失败**（每片约 50ms），看起来像「额度问题」，实际一个供应商请求都没发。v2.8.x 改为四级解析：显式 `--cli-entry` / `MMX_CLI_ENTRY` → PATH 上的已审计入口 → 已审计包的全局 npm 根回退 → fail closed。**调用前先跑 `node <mmx_skill>/scripts/mmx-chat.js --preflight`**：只解析入口、不触网、不占额度，输出 `preflight_ok` / `preflight_failed` 与 `launch_resolution`（`source`、`path_launcher`、`bypassed`、`audited_entry`）。本机预期：`source=audited_package_fallback`、`bypassed=true`、`path_launcher=/Users/mingtian/.local/bin/mmx`、`audited_entry=/Users/mingtian/.npm-global/lib/node_modules/mmx-cli/dist/mmx.mjs`、`entry_sha256=f70cc9e4…fc0522`、`fetch_timeout_guard=preloaded`。失败分类用 `reason` 区分：`cli_missing`、`unverified_launcher`、`unverified_native_entry`、`launcher_environment_differs`；旁路只在启动脚本的最后一条命令确实执行该已审计入口时才发生，父环境带代理变量或非 `/v1` 结尾的 `MINIMAX_BASE_URL` 时默认拒绝旁路（需 `MMX_ALLOW_LAUNCHER_BYPASS=1`）。Windows 未复验。
- **AGY 原生双子协议 2 基线（CLI 1.5.3）**：`strict` 隔离会话，证据与风险双角色 `DONE` 且唯一回传校验通过。[运行回执](</Volumes/WorkSSD/Archives/claude-tests/agy-entry-repair-20261110-5g7buo9_/dual-runtime/run/evidence.json>) · [预检指纹](</Volumes/WorkSSD/Archives/claude-tests/agy-entry-repair-20261110-5g7buo9_/dual-runtime/preflight.json>) · [启动计划](</Volumes/WorkSSD/Archives/claude-tests/agy-entry-repair-20261110-5g7buo9_/dual-runtime/run/launch.json>) · [退出回执](</Volumes/WorkSSD/Archives/claude-tests/agy-entry-repair-20261110-5g7buo9_/dual-runtime/execution.json>)

## AGY 原生多 Agent 审核

显式选用 AGY 原生审核时，先用 [project_review.py](../providers/agy/project_review.py) 生成协议 2 隔离目录（角色定义：[主审核](</Users/mingtian/.agents/harness/providers/agy/project-review-lead.md>) · [证据](</Users/mingtian/.agents/harness/providers/agy/project-review-evidence.md>) · [风险](</Users/mingtian/.agents/harness/providers/agy/project-review-risk.md>)，派发回归样例见 [dual_single_dispatch.json](../providers/agy/fixtures/dual_single_dispatch.json)）：

```bash
/Users/mingtian/.local/bin/python3.11 -B /Users/mingtian/.agents/harness/providers/agy/project_review.py prepare \
  --packet /absolute/path/to/review-packet.json --max-reviewers 2 \
  --output-dir /absolute/path/to/new-review-run
```

在隔离会话加载 `--settings`，按计划顺序调用 `invoke_subagent`（每角色限一次），实时将 stdout 交 `observe --output-dir …` 绑定核对，结束后运行 `validate --output-dir … --cli-exit …` 校验子会话终态、唯一回传及主会话结构化汇总（区分 `print_timeout` 与真实成功）。

## Codex 计划交付前审核

正式计划完成本地事实核对后，默认按 [ZCode/MMX 合同](zcode-mmx-review.md) 执行双模型复核；显式指定 AGY 时按上节隔离协议执行。

### Plan mode 自动审批入口

已停用。用户级 `PreToolUse` 与 `PermissionRequest` 中的旧 AGY 条目已移除，[历史桌面验收记录](</Volumes/WorkSSD/Archives/claude-tests/agy-plan-e2e-20261106-6fcmtiff/verified-acceptance.json>)仅作归档备查。

## MMX 与 ZCode 调用要点

- Mac 统一入口的 `run` 自带与 `doctor --runtime` 相同的预检，`review-run.js doctor --runtime --json` 只作人工诊断。两侧默认请求各 900 秒，MMX 包装 930 秒。预检和当轮原始回执分别记录配置及实际时限。`mac_config` 表示使用本机保存的审计入口。`proxy_budgeted` 表示沿用现有代理和 TLS，并将本轮等待时限传给代理 dispatcher。判断失败原因时查看 `elapsed_ms`、`transport_diagnostic`、HTTP 状态和原生退出码。供应方或运营代理的实际限制以现场回执为准。
- 独立 AGY 可用 `agy_runner.py --check-install` 核对自身清单和共享守卫。旧 AGY/MMX 摘要组合由其 `doctor` 核对联合清单和当前 CLI 的运行时证明。

- **独立 MMX（单方或具名项目例外）**。单片使用 `mmx-chat.js --prompt-file` 同步文本入口，多分片使用 `mmx-batch.js` 一次送整批。预算取 `profiles/local.json`，当前本机上限为 `262144`。评审通过 MMX wrapper 获取原生回执，核对实际模型、输出预算、时限、完整性、结束原因、结构化发现及进程退出记录。 [MMX Skill](</Volumes/WorkSSD/.claude/skills/mmx/SKILL.md>)
- **独立 ZCode（单方或具名项目例外）**：按 [zcode skill](</Volumes/WorkSSD/.claude/skills/zcode/SKILL.md>)，单片优先用 `zcode-run.js start` 创建私有持久 job 并用 `status` 跟踪（短任务也可用 `zcode-chat.js --prompt-file`），多分片使用 `zcode-batch.js` 一次并行送整批。三个入口做交叉复核时都固定传 `--provider bigmodel-api --model GLM-5.4 --reasoning-level max`，项目另有预设时按项目预设。零工具模式下单分片材料控制在 ≤64 KiB 内。验收须同时核对退出码、零工具边界、运行模型元数据与 `review-v1` 结果。
