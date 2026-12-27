# 项目规则（decision-algorithm）

适用于本仓库。全局规则见 `~/.zcode/AGENTS.md`（及 `~/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/Doubao/AGENTS.md` 同源副本）；条款冲突取更严格者。

## Docker 容器栈（暂缓）
- 容器栈暂时不使用：本地开发与验证直接跑 Python（`requirements.txt` + `tests/`），不走容器。
- docker 相关配置一律保留、禁止删除——现存的与将来加入的均受约束。当前仓库没有任何 docker 配置文件（无 Dockerfile / compose）。
- 重新启用容器栈前必须先更新本节。

## MMX 交叉验证
本文件不另定义交叉验证流程，一律按全局 `~/.zcode/AGENTS.md`「MMX 交叉验证」执行。
