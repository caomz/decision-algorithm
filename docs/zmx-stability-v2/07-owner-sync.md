# 正本同步清单（OWNER_ACTION_REQUIRED）

状态：**待所有者执行**。合并本分支不会更新 macOS 正本；`skills/zcode-mmx-review/README.md` 声明本目录是记录副本，生效正本在所有者的 harness 目录。执行前保留正本本地定制，**不得盲目覆盖**；如正本含本清单未覆盖的本地修改，先合并再同步。

| 仓库文件（记录副本，LF） | 生效正本（macOS） | 仓库副本 SHA-256（LF 字节） |
| --- | --- | --- |
| `skills/zcode-mmx-review/zcode-mmx-review.md` | `~/.agents/harness/docs/zcode-mmx-review.md` | `b565f9e64f7e0993fad8a8140b70df0c89890033a5457a770af4f31bc1340084` |
| `skills/zcode-mmx-review/provider-agent-review.md` | `~/.agents/harness/docs/provider-agent-review.md` | `bfda7733c8d3c2c5583f81aec4b0040d9e26451be04f1f0a8d65b51b9d06e019` |

哈希对应本清单所在提交的仓库副本（LF）。正本如按 CRLF 或含本地定制，先按 `skills/zcode-mmx-review/README.md` 校验一节的 LF 归一口径比较**内容**，再决定是否覆盖；运行材料的实际字节哈希不得为兼容换行而归一化。

2026-12-15：两份副本随交叉验证默认 MMX 入口的变更更新（MMX 一方默认改经 `mcode-verify.js` 调用 `DeepSeek-Flash`，门禁按 `deepseek` 模型族判定；两侧推理强度固定为各自 CLI 的最高档），上表哈希已刷新；同步时这一轮的差异也需逐块确认。

步骤（macOS）：

1. `diff ~/.agents/harness/docs/zcode-mmx-review.md <repo>/skills/zcode-mmx-review/zcode-mmx-review.md`，逐块确认差异仅为本轮 V2.2 文案；正本本地定制先迁移进仓库副本或保留在正本并记录。
2. 备份正本（`cp -p` 到带日期的备份名）。
3. 覆盖：`cp <repo>/skills/zcode-mmx-review/zcode-mmx-review.md ~/.agents/harness/docs/zcode-mmx-review.md`（另一份同理）。
4. 核对：`shasum -a 256` 两份正本与上表一致（正本按其实际字节；如行尾不同，用上述归一口径核对内容后按本表记录实际字节哈希）。
5. 新开一个宿主会话加载规则，确认 V2.2 的三层重试口径与宿主调用合同生效。

完成前，宿主加载的仍是旧规则：这与本分支代码的行为不一致，属于已知的发布缺口，由所有者关闭。
