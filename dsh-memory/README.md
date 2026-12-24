# dsh-memory

极简项目记忆：消费上游 `dsh-session-tools` 写出的 rollout Markdown，把变化的会话合并成一份
≤12 KB 的项目摘要（`$DSH_HOME/memory/<projectKey>/memory_summary.md` + `state.json`），
新会话首步注入冻结的摘要快照；模型侧只有一个工具 `memory_distill`（后台执行、立即返回）。

仅通过文件契约消费 rollout，不 import `dsh-session-tools` 的任何代码，不改动 rollout 文件。

## 开发

```bash
npm install
npm run check   # typecheck + node --test + build
```
