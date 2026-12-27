# dsh-memory

一个 DSH host-only 插件包（v1.4.4，npm 包名 `@hiandy24/dsh-memory`），合并了会话工具与项目记忆
两部分能力。`engines.dsh` 为 `>=0.3.0-rc.1 <0.5.0-0`（在 0.3.0-rc.4 与 0.4.0-rc.1 的发布包上验证过 typecheck 与测试；当前运行环境 0.4.0-rc.1 已验证激活）。
本包不修改任何预设；推荐的人格模板见 [PERSONA.md](PERSONA.md)。

## 要解决的问题

DSH 0.3 的会话检索依赖 SQLite FTS5（`unicode61` 分词），按整词/短语匹配：英文整词和短语尚可，但中文没有词间空格，按字面子串检索（只记得一句话的片段、或半个标识符时）基本命不中，而且部分部署默认不开启。DSH 0.4 新增 `ctx.sessionSearch`（`session-search-sqlite`）：侧边栏默认可用，支持折叠后的任意子串（含中文）；但默认配置下面向模型的搜索工具仍在默认关闭的实验 bundle `@deepseek-ai/dsh-experimental-session-search` 里，且工具结果默认不进索引。无论哪个版本，新会话默认不知道过去会话做过什么、定下过什么规矩，背景只能靠人重新交代。

本包用两级记忆配合原生检索来解决这个问题：

1. **提取对话、留下原文**：每个顶层会话在每次回合结束时被渲染为可读的 Markdown
   rollout（真人消息与最终回复保留展示，工具过程折叠），写入
   `<cwd>/.dsh/rollouts/`。对记忆摘要而言，rollout 是权威记录（更上游的原始会话日志
   由 DSH 持久化）；随附的 transcript 工具按字面子串检索（含中文片段）并提供 turn 级大纲。
2. **构建记忆（含索引关键词）**：后台把变化了的 rollout 合并成一份不超过硬上限
   12 KB（目标 10 KB）的有损索引摘要，条目保留关键字符串（路径、命令、人名、
   用户原话措辞）充当索引关键词。新会话首步注入这份摘要，模型据此判断自己缺什么
   背景，再到 rollout 原文里按字面子串检索定位——这对中文片段和英文词、标识符
   片段同样适用；官方 session search 在可用时可作补充。摘要与 rollout 冲突时以 rollout 为准。

**会话工具与 rollout 维护**
- `session_list` — 列出逻辑会话（live + persisted），新在前，可选标题。
- `session_transcript_read` — 有界窗口读取、关键字检索或 turn 级 outline，投影自原始
  Session log 的 append-origin 内容（含 fork 继承与 compaction 前历史，不重复展示
  surface replacement 副本）。
- `session_send` — 向调用方工作区内的另一个顶层会话投递 steering 消息（按 id 或精确标题）。
- **Rollout writer**：每个已提交 `turn/end` 后（以及回合已结束时的标题变更后），把该顶层会话
  渲染为可读 Markdown 写入 `<cwd>/.dsh/rollouts/`。
- **Archive sync**：按 workspace 归档集在 `.dsh/rollouts/` 与 `.dsh/rollouts-archived/`
  之间移动 rollout 文件（只移不删）；启动、回合结束以及归档/取消归档事件都会触发同步。
- **Backfill CLI**（在已安装的包目录运行）：`node lib/backfill-rollouts.js [--root <sessionsRoot>] [--workspace-registry <workspace.json>]`，离线回填历史会话 rollout（当前仅支持 v4 会话日志，旧格式会记入 `failures`；workspace 注册表支持 v2/v3）。源码目录中可先用 `npm run build` 生成 `lib/`，或运行同样逻辑的 `node scripts/backfill-rollouts.mjs`。

**项目记忆**
- 消费上游 rollout Markdown，把变化的会话合并成一份项目摘要（目标 10 KB，硬上限 12 KB；存于
  `$DSH_HOME/memory/<projectKey>/memory_summary.md` + `state.json`），新会话首步注入冻结的
  摘要快照；内部按文件契约协作，不改 rollout 文件。非目标见 [REQUIREMENTS.md](REQUIREMENTS.md)。
- `memory_distill` — 后台合并入口（立即返回、无等待参数）；合并用 LLM 路由默认
  跟随会话默认模型（每次调用时读取 agent-default-model 配置，
  只取 provider/model，不带其 reasoningEffort）；可选 config
  `{ "provider": "...", "model": "..." }` 成对显式覆盖。

Rollout Markdown 可能含敏感工具参数/结果——不要提交 rollout 文件。

## Persona 模板（可选）

本包不修改任何预设 persona。仓库随附 [PERSONA.md](PERSONA.md) 作为推荐的人格章程：
通过替换模型预设（例如 `standard`）的 persona prefix 应用它，可以获得更好的对齐能力。
本机自用可直接在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `preset-standard` 行替换 persona prefix（保留该行完整的 shipped 插件列表），无需另建 bundle；需要分发时再打包。

## 开发

```bash
npm install
npm run check   # typecheck + pretest build + node --test
```

本包 `engines.node` 要求 Node ≥ 22.19.0；DSH 0.4 自身要求 Node `^24.22.3 || >=26.13.1`。
源码测试与源码 CLI 借助 Node 原生 TypeScript type-stripping 直接 import `src/*.ts`；
安装包内的 `lib/backfill-rollouts.js` 是构建后的纯 JS，不依赖 type stripping，也不依赖外部 `zstd` 命令。

## 安装前置条件（供执行安装的 agent 先核）

本包在宿主里是两个独立入口、两行注册，激活门槛不同——安装 agent 应先确认目标
profile 满足对应服务，再装、再验证：

| 入口 | 提供的能力 | 需要的宿主服务 |
|---|---|---|
| `dsh-memory-session-tools`（行 id；根入口 `@hiandy24/dsh-memory`） | `session_list` / `session_transcript_read` / `session_send`、rollout 写入与归档同步 | `tools`、`sessionQuery`；`session_send` 另需可选的 `sessionController`（web 提供） |
| `dsh-memory`（行 id；子路径入口 `@hiandy24/dsh-memory/memory`） | 记忆注入、后台合并、`memory_distill` | `tools`、`llm`、`sessionQuery`、`workspaceRegistry` |

- 标准 web profile 服务齐备，可直接安装。
- base / headless 等 base 系 profile 不提供 `workspaceRegistry`，记忆入口会停在“等待服务”
  状态、工具不会注册；也不提供 `sessionController`，`session_send` 会报
  “This Host provides no sessionController service; cross-session delivery is unavailable.”。
  `session_list`、`session_transcript_read` 及 rollout 维护仍可用。
- 若缺 `llm`（提供模型路由的 bundle 没启用或 provider 没配凭据），记忆入口同样会停在
  “等待服务”状态、工具不会注册，但会话工具照常工作，不必因此回滚整个包。补齐服务
  （启用相应 bundle、为默认模型 provider 配好凭据、确认 workspace 注册可用）后重组即可
  激活，无需重装本包。
- 安装后验证：先调 `session_list` 确认会话入口已注册；再看工具列表里是否有
  `memory_distill`，有则记忆入口已激活；没有就按插件页对应行的等待原因排查服务。

## 安装

本地目录安装前需先构建（`lib/` 被 `.gitignore` 忽略，本地 `link:` 安装不会运行
`prepare`）：

```sh
npm install
npm run build
```

然后执行 `dsh plugin --profile web add <abs path>`（或在 Plugins 页面添加本地目录）。

也可以直接从 GitHub 源码安装：

```sh
dsh plugin --profile web add github:<owner>/<repo>#<commit-sha>
```

git 安装拉取的是源码，pnpm 会运行本包的 `prepare` 脚本构建 `lib/`；pnpm ≥10 首次会拒绝执行
构建脚本，按报错提示把包键加入该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 后重跑。
请只对可信来源授权，并用完整 commit SHA 钉住版本。

### 给 agent 的安装清单（粘贴到 DSH 对话，做完并自检）

```text
请把 DSH 插件 @hiandy24/dsh-memory 安装到 web profile，并逐条验收，不要装完就停：
1. 先核前置服务：dsh --profile web --dump-config 里应有 llm、tools、
   session-query-sqlite、workspace 等行；缺哪项先补哪个 bundle（通常选完整 web
   profile 即可齐备），缺凭据的 provider 去 Models 页配好，不要跳过。
2. 安装：dsh plugin --profile web add 'github:hiandy24/dsh-memory#<完整SHA>'
   首次若报 ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED，按提示把包键加入该 profile 的
   pnpm-workspace.yaml 的 allowBuilds 后重跑。
3. 检查 $DSH_HOME/profiles/web/package.json：dependencies 含
   "@hiandy24/dsh-memory"，dsh.profile.bundles 含同名项；缺了就补登记（没有它
   patch 层不生效）。
4. 再次 dump-config，确认含两行注册（dsh-memory-session-tools 与
   dsh-memory），并核对 @hiandy24/dsh-memory/memory 子入口；
   dump-config 只确认组合结果，不代表插件已激活，激活状态看 Plugins 页或
   plugin_manager 列表。
5. 冒烟：调 session_list 应正常；工具列表出现 memory_distill 才算记忆入口
   已激活；缺失时按 Plugins 页对应行的等待原因补服务后重组，不要静默结束。
6. 任何要写入 profile 目录的操作被权限策略拦住时，向用户申请 Full access 或
   请其批准，不要绕过、不要静默失败。
```
