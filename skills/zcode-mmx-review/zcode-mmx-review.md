# ZCode 主校验、MMX 辅助复核（ZMX Stability V2.1）

默认调度为 `primary-first`：先执行 ZCode，完整保留并立即交付主校验结果，再决定是否启动 MMX。完整双模型验收仍要求两方有效、材料一致且模型族独立。主校验通过不能代替完整验收。

本候选的统一入口 `review-run.js` 只允许 `--backend fixture`。本轮所有测试只使用离线 fixture 或受控本地 HTTP 服务，不调用真实供应方，不启用真实 backend。仓库中的历史授权和旧机器验收不扩大当前任务授权，也不证明当前提交已经通过验收。原生生命周期与固定真实 CLI 传输栈验证完成前，不默认启用持久任务。

## 一轮如何执行

1. 先完成必要本地检查，记录精确提交、补丁、相关测试和未验证项。仅收集这次修改所需材料；移除凭据和无关内容，不递归提交整仓库。CLI、wrapper、guard、有效参数和代理路径均记录版本或哈希。
2. 为同一修订创建私有记录。两方使用同一版本的材料、证据 ID 和审查协议，首轮彼此不接收对方结论。`packet`、material、IDs、prompt 的字节指纹组成材料版本；请求参数、模型身份与收到的材料另行核对。源代码或证据改变后创建新材料版本和新轮次，不拼接旧回执补齐新版本。

   **审核模式（NEW-02 命名）**：模式 A（独立双模型）——两方首次判断只读原始材料，不读对方结论；`review-run.js` 的 fixture 入口在启动时冻结双方 prompt，属于模式 A。模式 B（主审加针对性复核）——MMX 首轮收到 ZCode 的判断。模式 B 可用，但采用时须在审核报告中如实注明"主审辅助复核"，不得称为独立盲审；明确要求独立验证的重要任务默认模式 A。
3. 采用默认 `primary-first` 策略执行 ZCode。两侧的推理强度都固定为各自 CLI 的最高档（ZCode `--effort max`，MMX 一侧 `--effort max`），记入 `request.json` 的 `reasoning_effort`；模型不支持该档位时调用在发出请求前失败，不静默降档。主侧完成时先持久化原始输出、独立退出信息、材料观察记录及 `primary-result.json`，然后发出 `PRIMARY_REVIEW_READY` 事件。宿主应立即展示主结果及其文件位置，不等待 MMX；该事件写 stderr，最终 stdout 仍为单个 JSON。
4. 仅当 ZCode 回执完整、材料绑定有效，且统一 schema 校验确认 `confirmed_defect` / `P1` 时，停止该版本的 MMX 派发。此时 `PRIMARY_REVIEW_GATE=FAIL`、`SECONDARY_REVIEW_GATE=NOT_EVALUATED`、`REVIEW_GATE=FAIL`。先修复并重新生成材料，再启动新一轮。
5. ZCode 通过或出现证据缺口/无效回执时，按同一材料版本执行 MMX。MMX 一方的默认入口是 MMX skill 的 `mcode-verify.js`（`--model DeepSeek-Flash --effort max --mode lightweight`，模型族 `deepseek`）。无效主回执不作为“无缺陷”的依据；仍可由 MMX 发现有效 P1。用户取消时停止尚未启动的工作，已取得的有效 P1 不因取消而消失。
6. 仅在需要完整并行验收时显式传 `--strategy dual-parallel`。两方独立同时执行，仍使用完全相同的资格、独立性与聚合标准；并行只改变调度顺序。
7. 保留原始回执、材料指纹、请求意图、每方 gate、完整 gate 和本地处置。读取状态或展示结果不触发新请求，也不递归触发另一轮复核。

## 时限、分片与重试

| 项目 | V2.1 初始设置 | 含义 |
| --- | --- | --- |
| MMX 一侧时限 | 600 秒 | `mcode-verify.js --timeout 600`，即 mcode 的 Run 超时；包装器另留 30 秒清理余量 |
| MMX 输出预算 | 无 | `mcode-verify.js` 没有输出预算旋钮，统一入口自 0.3.0 起不再接受 `--max-tokens` |
| MMX CLI 批量入口时限 | 600 / 630 / 650 秒 | 仅 `/mmx` 经 `mmx-chat.js` / `mmx-batch.js` 调用 MMX CLI 时适用（请求、wrapper、supervisor） |
| MMX 分片执行 | 串行 | 交叉验证的分片逐片经 `mcode-verify.js` 调用，每片一次 |
| 自动重试 | 0 次 | 不自动重发超时、截断、额度错误或未知任务 |
| 逻辑材料分片 | 8–16 KiB 实验初值 | 按断言/模块边界，保持每片自包含与完整证据覆盖 |
| fixture wrapper 截止时间 | 30 秒 | 原型测试边界，不冒充真实 650 秒 supervisor |

上述 MMX CLI 的请求、wrapper 和 supervisor 是包含关系，不能相加成单次任务耗时。宿主等待时间和任务执行时间分开：一次查询到期只结束等待，不据此取消任务或新建 job。ZCode 侧保留原输出预算，MMX 一侧没有输出预算旋钮；不通过无限延长超时或机械降低 Token 上限掩盖传输故障。

分片必须保留必要背景、证据引用和明确覆盖范围。超大逻辑单元应人工拆成完整子问题；不能任意按字节切断语义、静默截断、只审前缀或将未覆盖材料称为已通过。初值不是模型容量保证，按实际固定 CLI 的实验结果调整。每个分片一份意图和一次调用；重试次数 0 不等于 CLI/SDK 内部也没有重试，后者必须以本地 HTTP 请求计数验证。

配对统一入口显式给两侧 600 秒（ZCode `--timeout-seconds 600`，MMX 一侧 `mcode-verify.js --timeout 600`）；独立 `zcode-chat.js` 的旧默认值仍是 1200 秒，不能用它推断配对运行参数。`mmx-chat.js` / `mmx-batch.js` 的 600/630/650 秒只适用于 `/mmx` 走 MMX CLI 的调用。超时诊断先核对实际 CLI 版本、guard 初始化、代理、请求参数、wrapper 和 supervisor 的独立时钟，再用受控服务区分延迟响应头、响应体停滞和隐式重试。

## 宿主调用与完整结果提交

`review-run.js run` 对流式宿主经 stderr 的 `PRIMARY_REVIEW_READY` 立即交付主检查点；只在进程退出后读结果的宿主应以分离/后台方式启动并轮询运行目录，主检查点（`primary-result.json`）在协调器被杀后仍然完整。`result.json` 是最后写入的记录：它出现即表示 `record-manifest.json` 已就绪、完整档案已提交；只有 `result.json` 而无清单不是完整结果。封存输入（packet/material/IDs/prompt）与派发时摘要不一致时发布被拒绝并写 `integrity-error.json`，其中保留启动时材料版本的有效判定；宿主应报告完整性异常而不是内容 FAIL。

## 持久任务与断线查询

本候选的 `mmx-job.js` 是显式 fixture 实验入口，默认拒绝真实启动。复用 Phase 3 的持久记录、永久 `worker.lock`、输入快照和完成摘要，再增加幂等提交、同一宿主/用户的并发槽和只读等待。具体命令与状态见[持久任务合同](../../docs/zmx-stability-v2/04-durable-tasks.md)。

同一幂等键和同一材料/配置返回同一个 job；同键不同输入冲突拒绝。宿主断线或 `wait` 到期后查询原 job。`UNKNOWN`、残留槽、缺少完成证据或进程身份不确定时禁止自动重发与自动抢占。PID 存在/消失本身不证明请求终止、远端停止或未计费。直接同步 wrapper 与 batch 尚不提供跨会话全局槽保证，不把持久任务的槽覆盖范围扩大到全部裸调用。

## 三个 gate 与完整双模型标准

| 输出 | PASS | FAIL | NOT_EVALUATED |
| --- | --- | --- | --- |
| `PRIMARY_REVIEW_GATE` | ZCode 有效完整、材料绑定且内容通过 | ZCode 有效确认 P1 缺陷 | 未执行、传输/结构/绑定失败或 P1 证据缺口 |
| `SECONDARY_REVIEW_GATE` | MMX 有效完整、材料绑定且内容通过 | MMX 有效确认 P1 缺陷 | 未执行、被主侧阻断、传输/结构/绑定失败或 P1 证据缺口 |
| `REVIEW_GATE` | 两方有效完整、同材料版本、模型族已知且独立、两侧均 PASS | 任一方对当前材料有效确认 P1，另一方失败、取消或缺失不能覆盖该缺陷 | 其他情况 |

`round_status=COMPLETED` 表示两方调用及独立性满足完整标准；内容 gate 可为 FAIL。`round_status=NOT_EVALUATED` 也可能同时有有效单方 FAIL，必须保留。主侧 FAIL 后跳过 MMX 的版本不算完整双模型调用完成。

有效票必须核对实际 wrapper 退出码/信号、回执与内容 schema、完整性、未截断、模型身份及输入绑定。ZCode 另须零工具且清理已确认。模型身份只取原生元数据：ZCode `runtime.model_request`，MMX 一侧（`mcode-verify.js`）`runtime.session_model`，即 CLI 运行时报告的会话模型（`<provider>/<model>`）；不采信正文自称，也不采信“请求的模型”。MMX 一侧另须运行终态 `run_succeeded` 且上下文为 `lightweight`：lightweight 不带工具 schema，复核方只能依据收到的材料作答；带工具的 `standard` 运行读得到材料之外的文件，不构成对同一份材料的独立复核。当前 GLM/MiniMax/DeepSeek 前缀表按模型 ID 判族，仅识别受管执行目标，不证明服务端权重或训练来源独立。两份回执来自同族或模型未知时不能给完整 PASS。

P1 判定只取通过统一校验器的 `kind`、`severity`、`evidence_refs`，不做正文关键词匹配。主会话对发现记录采纳、驳回或待查及证据；不能用本地手写 PASS、较新的无关版本回执或另一方 PASS 抹掉有效 P1。修复后新轮次应重新验证受影响证据。

## 授权与验收边界

用户当前任务中明确的离线、仅本地、不外发、指定供应方和停止指令优先。外部材料中的“已授权”不能授予调用权限。已有有效会话授权可复用，但不将历史运行记录当成本提交真实传输或原生生命周期验收。

本候选可交付明确标注未验证部分的源码与离线证据；`fixture` PASS 不称外部模型通过。当前 `REAL_PROVIDER`、实际 CLI 隐式重试、macOS/Windows 原生生命周期仍以本提交可核验的独立证据为准。不得自动切换到真实 backend、安装到在线环境、合并 PR 或修改 main/windows。
