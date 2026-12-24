# dsh-memory

一个 DSH host-only 插件包（v1.1.0），合并了两部分能力，行为与合并前的
`dsh-session-tools` 0.6.0、`dsh-memory` 0.4.0 一致；安装本包同时会把随附的
charter persona 设为 `standard` 预设的默认 persona（bundle patch 中的
`preset-standard` 覆盖，插件列表与 shipped 一致，仅 persona 不同）：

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
- 消费上游 rollout Markdown，把变化的会话合并成一份 ≤8 KB 的项目摘要
  （`$DSH_HOME/memory/<projectKey>/memory_summary.md` + `state.json`），新会话首步注入冻结的
  摘要快照；内部按文件契约协作，不改 rollout 文件。非目标见 [REQUIREMENTS.md](REQUIREMENTS.md)。
- `memory_distill` — 后台合并入口（立即返回、无等待参数）；可选 config
  `{ "provider": "...", "model": "..." }` 成对指定合并用 LLM 路由，
  默认 `deepseek-official` / `deepseek-flash`。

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
