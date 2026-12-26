# 默认 ZCode/MMX 双模型复核

本用户任务的交叉验证享有持续授权（`authorization=standing_granted`）：必要材料脱敏外发、供应方调用、额度、合理重试与追加复核均无需逐次请示（新建、恢复、已委派 worker 与定时任务均继承；用户当轮明确跳过、单方或指定供应方指令优先；委派执行的复核归属见下文「委派执行」）。默认组合为 [ZCode](</Volumes/WorkSSD/.claude/skills/zcode/SKILL.md>) + [MMX](</Volumes/WorkSSD/.claude/skills/mmx/SKILL.md>)，供应方入口核验见 [供应方规则](provider-agent-review.md)。

## 触发范围与材料边界

- **Codex 按风险触发**。日常问答、普通分析、方案讨论、常规计划、一般编码和修复只做适用的本地核验。重要架构调整、全局规则修改、生产环境变更、数据迁移、正式文章或视频交付，先本地验证，再自动双审。按实际影响判断，小补丁触及高风险项也双审。本轮指定、跳过或更严格的项目验收优先。
- **其他客户端自动触发**：正式计划、重要分析结论、内容成稿，以及代码/配置/规则/重要制品的实质改动完成本地验证后自动触发；闲聊、简单查询、错字/空白微调及读取复核状态不触发。
- **限制优先**。离线、禁止外发或禁止任何写入而无法归档时，跳过受限步骤，保留本地核验并注明缺口。不得把跳过记为通过。执行方须区分只读目标与禁止任何写入。
- **委派执行**：主控把任务交给本机 worker（如 `codex exec`）执行，并在交接单写明 `复核归属：外层` 或等义的明确声明（如“Codex 本轮不另起 ZCode/MMX 复核”）时，worker 不另起复核，只回传本地验证证据；复核由主控验收后统一发起一次，审核包注明所审 worker 产物。交接单未写明时，worker 按本合同自行复核。用户当轮对复核的明确指令优先于交接单。
- **视频的叙事与规格一致性复核**。现有 ZCode 包装器只收文本，结论须标注「据分镜文本」或「据抽帧文字观测」。模型与档位以项目预设为准。构图、层级、可读性和风格的视觉放行以主仓实看签署为准。需要模型看图时，另用支持图像输入的通道并登记送审帧。同一任务另有正式计划、文稿或实质改动时，这些对象按上面的客户端触发条件处理。同一版本同一范围只送审一次，复用已有判决证据，核对整体交付风险。[视频审美指南](video-aesthetics/AGENTS.md#复核角色) · [项目预设](</Volumes/WorkSSD/Dev/github/awesome-opus5-5-videos/.zcode/video-aesthetic-model.json>)
- **取材与脱敏**：按问题选取最小充分材料（摘要或必要源码/diff/非敏感日志），严格剔除凭据、密钥、私人隐私与无权披露的第三方资料；群聊中仅覆盖本用户任务材料。
- **无法送审时**：材料无法可靠脱敏、脱敏后已不足以核对所问结论，或项目禁止该项外发时，跳过该材料向 ZCode 和 MMX 的发送。记录受影响的结论及缺少的复核证据，继续可完成的本地核验。
- **独立输入**：首轮双方使用相同材料与稳定证据 ID，互不传递对方结论。
- **目标与材料**：最终交付用 v2 审核包。将用户原始要求的必要脱敏原文放入 `goal.request`，逐条必选条件放入 `goal.acceptance`。本地保留原消息定位与交付版本。若只审某个阶段，标明计划、候选或最终交付。在 `facts` 给出带编号的原始摘录，执行者的完成陈述放入 `claims`。
- **改动与核验**：改代码、配置或文档时，`changes` 附所审版本的实际脱敏 diff；有运行结论时，`execution.tests` 附实际命令、退出码、输出片段及日志指纹。内容审校或方案比较可用对应原文、用户反馈或观察记录。确有缺件时在 `uncovered` 写明影响哪项结论。证据用量按本次问题选择。格式见[统一入口的 v2 示例](</Volumes/WorkSSD/.claude/skills/zcode-mmx-review/examples/packet-v2.json>)。

## 单轮执行协议

1. Mac 日常双审通过已安装的统一入口。先核对私有材料包、本地验证与持续授权，再运行下列命令。每轮只派发一次 `run`，它先执行与 `doctor --runtime` 相同的全部预检，再把同一份材料交给 ZCode 和 MMX；`verify` 在本地重放同一归档。`run` 一律后台派发（如 Claude Code Bash 的 `run_in_background`），记下后台任务标识与输出文件，再用 `status --run` 跟踪同一运行目录；不在前台阻塞等待，也不因等待或观察超时重复派发。

   ```bash
   runner=/Volumes/WorkSSD/.claude/skills/zcode-mmx-review/scripts/review-run.js
   # 在 Codex 中，改用 ~/.codex/skills/zcode-mmx-review/scripts/review-run.js。
   # run --backend real 与 status --run 须在沙箱外运行；只有 verify 是离线只读校验，可在沙箱内运行。
   # 下一行一律后台运行、每轮一次。--material-kind 必填，按下表选择；最终交付用 --require-evidence goal。
   node "$runner" run --backend real --material-kind plan --require-evidence goal --packet "$PACKET" --out "$NEW_RUN_DIR"
   # 用同一目录跟踪，输出 JSON：running 继续等待；liveness_unknown 到沙箱外重查并核对后台任务；
   # archived、preflight_failed、invalid_archive 为终态，unreadable 保留现场。刚派发时目录可能尚未创建，稍后再查，不重发。
   node "$runner" status --run "$NEW_RUN_DIR"
   # 等上面的 run 结束后核验归档，内容 FAIL 或未评估也需要复验。
   node "$runner" verify --run "$NEW_RUN_DIR"
   # doctor --runtime --json 只作人工诊断，不再作为派发前置。
   ```

   | 送审材料 | 参数 |
   | --- | --- |
   | 视频脚本、分镜、成片说明与视频制作计划 | `--material-kind video` |
   | 代码、配置或规则的实质改动 | `--material-kind change --require-evidence change` |
   | 正式计划 | `--material-kind plan` |
   | 文章与文案成稿 | `--material-kind content` |
   | 其他材料 | `--material-kind other` |

   `PACKET` 是本轮脱敏审核包，`NEW_RUN_DIR` 是尚不存在、父目录已存在的私有运行目录。保存实际退出码、归档及本地处置。预检失败时 `run` 退出 2，运行目录只留 `preflight.json`（含 `reason`、`material_kind` 与零请求记录），据此记录阻断。`release_in_progress` 表示正在发布新版本，等发布结束再换新目录派发；`release_changed` 表示启动时恰好换了版本，换新目录重跑即可。缺少或写错 `--material-kind` 等参数错误同样退出 2，但不建目录。`--retry-from` 省略分类时继承原轮，显式指定须与原轮一致。`run --backend real` 与 `status --run` 须在沙箱外运行：沙箱内起不了 `/bin/ps`，run 记不下自身启动时刻，status 会返回 `liveness_unknown`，不代表终止。遇到 `liveness_unknown` 或 `terminal_unconfirmed`，先确认查询在沙箱外，再查后台任务是否已退出并定位原轮，不据此重发。超出每片完整渲染 64 KiB 时按实际需要显式给 `--max-shards N`，分片子轮沿用同一分类。缺片或截断标为未评估，跨片目标按全文范围另验。确无执行证据的纯材料审阅，在档案标明所审阶段与结论边界。
2. **时限与例外**：Mac 统一入口默认两侧请求 900 秒，MMX 包装 930 秒。旧写法 `--profile video` 仍可用，时限与默认相同。运行预检与当轮回执记录实际生效值。单方指定、项目明确规定其他审核角色或视觉/试听证据时，按本轮指令与项目契约执行并记录原因、所审对象和实际覆盖。确需分开调度的双文本审查须写明项目依据，保留两侧实际输入绑定与进程回执，缺失的证明标为未评估。统一入口失败后先定位原轮，避免转单侧入口重复产生请求。
   - 统一入口固定 ZCode 侧为 `GLM-5.4 / max`，与 ZCode 里日常选的默认模型无关，不必为审核切换。独立调用 ZCode 做交叉复核时同样固定，参数见[供应方规则](provider-agent-review.md)。本机 MMX profile 选择 `MiniMax-M4`，输出上限为 `262144` tokens。统一入口按本机 profile 约束 MMX 预算。独立调用沿用 profile 或指定更小预算。用原生回执的 `model` 和 `native_request_budget.wire_max_output_tokens` 核对实际模型和请求预算。
3. **跟踪与止损**：持续查询原 job/会话（观察超时不等于进程终止，禁盲目重发）。确认终止后如需修正参数或补证据可合理重试并保留全部回执；遇到认证、额度或权限阻断先诊断，未改善即停止耗费并如实报告阻断原因（不伪报为“等待复核授权”）。
   - MMX 截断时标记 `NOT_EVALUATED`，保留原始结束原因和当轮实际输出预算。需要补审时按验收项缩小材料或分片。
   - ZCode 超时、断线与取消保留旧请求，回执未知时停止追加。终态限流按 `provider_failure` 和供应方重试要求处理，批量追加需显式设置 `--allow-paid-retry`。`review_schema_mismatch` 先检查 `review_error` 后再修订材料或提示。

## 判定、独立性与交付

- **轮次终态**：双方均完整返回 `review-v1` 结构化发现、覆盖同一材料且模型族操作性独立（原生元数据核验：ZCode `receipt.provider/model` 与 MMX `receipt.model` 属不同模型族，如 GLM 与 MiniMax，不采信正文自称）时标为 `COMPLETED`（单方给出 `FAIL` 仍属 `COMPLETED; <方>=FAIL`）。MMX 还须核对 `model_identity_source=response.model`、原生 `stop_reason`、`truncated`、`complete` 及实际退出码；排队超时、请求超时、截断、结构非法或同族/模型不明标为 `NOT_EVALUATED`。
- **本地裁决**：主会话逐项核验发现并记录采纳/拒绝依据；已确认的真实阻断不可靠“模型同意”绕过，局部非阻断建议经本地验证处置即可收口，不无限循环。
- **交付报告**：并列展示 `round_status`、`review_gate`、双方实际模型及投票、关键发现、本地处置和回执路径。另对每个用户必选条件写明本轮阶段、实际交付版本、证据定位与“已达成 / 未达成 / 未证实”。有可复验的相反观察才判未达成，缺证或还需本人评价时保留未证实。候选测试通过只支持相应候选阶段。存在分歧时用原件、反例或本地验证核实单条判词。复核记录本身不递归触发新复核；自动复核不替代发布、部署或其他独立项目门禁。
