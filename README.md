# dsh-memory

一个 DSH host-only 插件包（v1.2.1），合并了两部分能力，行为与合并前的
`dsh-session-tools` 0.6.0、`dsh-memory` 0.4.0 一致；安装本包同时会把随附的
charter persona 设为 `standard` 预设的默认 persona（bundle patch 中的
`preset-standard` 覆盖，插件列表与 shipped 一致，仅 persona 不同）。

## 要解决的问题

DSH 自带的会话检索是整词/短语匹配（SQLite FTS5，`unicode61` 分词）：英文整词和
短语尚可，但对中文支持不好——中文没有词间空格，按字面子串检索（只记得一句话的
片段、或半个标识符时）基本命不中；而且这项检索在部分部署中可能不可用。与此同时，
新会话默认不知道过去会话做过什么、定下过什么规矩，背景只能靠人重新交代。

本包用两级记忆配合原生检索来解决这个问题：

1. **提取对话、留下原文**：每个顶层会话在每次回合结束时被渲染为可读的 Markdown
   rollout（真人消息与最终回复保留展示，工具过程折叠），写入
   `<cwd>/.dsh/rollouts/`。这份 rollout 是权威记录；随附的 transcript 工具按字面
   子串检索（含中文片段）并提供 turn 级大纲。
2. **构建记忆（含索引关键词）**：后台把变化了的 rollout 合并成一份不超过硬上限
   12 KB（目标 10 KB）的有损索引摘要，条目保留关键字符串（路径、命令、人名、
   用户原话措辞）充当索引关键词。新会话首步注入这份摘要，模型据此判断自己缺什么
   背景，再到 rollout 原文里按字面子串检索定位——这对中文片段和英文词、标识符
   片段同样适用；原生 session search 只在需要元数据筛选等细节时补充。摘要与 rollout 冲突时
   以 rollout 为准。

**会话工具与 rollout 维护**
- `session_list` — 列出逻辑会话（live + persisted），新在前，可选标题。
- `session_transcript_read` — 有界窗口读取、关键字检索或 turn 级 outline，投影自完整原始
  Session log（含 fork 继承与 compaction 掩蔽历史）。
- `session_send` — 向调用方工作区内的另一个顶层会话投递 steering 消息（按 id 或精确标题）。
- **Rollout writer**：每个已提交 `turn/end` 后，把该顶层会话渲染为可读 Markdown 写入
  `<cwd>/.dsh/rollouts/`。
- **Archive sync**：按 workspace 归档集在 `.dsh/rollouts/` 与 `.dsh/rollouts-archived/`
  之间移动 rollout 文件（只移不删）。
- **Backfill CLI**：`node scripts/backfill-rollouts.mjs [--root <sessionsRoot>]
  [--workspace-registry <workspace.json>]` 离线回填历史会话 rollout。

**项目记忆**
- 消费上游 rollout Markdown，把变化的会话合并成一份项目摘要（目标 10 KB，
  硬上限 12 KB）
  （`$DSH_HOME/memory/<projectKey>/memory_summary.md` + `state.json`），新会话首步注入冻结的
  摘要快照；内部按文件契约协作，不改 rollout 文件。非目标见 [REQUIREMENTS.md](REQUIREMENTS.md)。
- `memory_distill` — 后台合并入口（立即返回、无等待参数）；合并用 LLM 路由默认
  跟随会话默认模型（每次调用时读取 agent-default-model 配置，
  只取 provider/model，不带其 reasoningEffort）；可选 config
  `{ "provider": "...", "model": "..." }` 成对显式覆盖。

Rollout Markdown 可能含敏感工具参数/结果——不要提交 rollout 文件。

## 开发

```bash
npm install
npm run check   # typecheck + node --test + build（esbuild bundle + tsc declarations）
```

需要 Node ≥ 22.19.0（测试与 CLI 通过 Node 原生 TypeScript type-stripping 直接 import
`src/*.ts`）。

## 安装

本地目录安装（等价 `dsh plugin --profile web add <abs path>`，或在 Plugins 页面添加本地目录）。

也可以直接从 GitHub 源码安装：

```sh
dsh plugin --profile web add github:<owner>/<repo>#<commit-sha>
```

git 安装拉取的是源码，pnpm 会运行本包的 `prepare` 脚本构建 `lib/`；pnpm ≥10 首次会拒绝执行
构建脚本，按报错提示把包键加入该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 后重跑。
请只对可信来源授权，并用完整 commit SHA 钉住版本。
