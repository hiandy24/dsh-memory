# dsh-plugins 设计文档：dsh-session-tools + dsh-memory

> 运行环境：DSH `0.3.0-rc.4`、Node v24、npm 11。
> 版本对齐：`@deepseek-ai/*` devDependencies 用 `0.3.0-rc.4`，
> `@deepseek-ai/cordis` 用 `4.2.1`；`engines.dsh` 保留 `>=0.2.2-rc.1 <0.3.0`
> （prerelease 语义下 0.3.0-rc.4 满足 `<0.3.0`）。

## 1. 目标

两个 host-only DSH 插件：

1. **dsh-session-tools v0.6.0**：模型工具 `session_list` / `session_transcript_read` /
   `session_send` + 每回合自动维护可读 Markdown rollout + 归档同步 + 历史回填 CLI。
2. **dsh-memory v0.4.0**：消费 rollout 合并成 ≤8 KB 项目摘要，新会话首步注入；
   单工具 `memory_distill`。

依赖单向：memory 只依赖 session-tools 写出的 rollout Markdown（文件契约，无代码 import）。
先建 session-tools，再建 memory。两插件的详细行为（常量、错误文案、渲染格式、提示词全文）
以各自源码与测试为准，本文件只记录总纲与对齐决策，不重复全文。

## 2. 架构

```text
session/event: turn/end (已提交)
  └─ dsh-session-tools
       rolloutWriter ──► <cwd>/.dsh/rollouts/<创建时间>-<id>.md
       archiveRollouts ◄ workspace v2 归档名单 ► .dsh/rollouts-archived/（只移不删）
       工具 session_list / session_transcript_read / session_send（读原始 log 投影）

rollout Markdown ──文件契约──► dsh-memory
       run: 首步后台 sweep（≤2 会话/次）─► llm 合并 ─► 脱敏 ─► 原子发布
       inject: 新会话注入 <project-memory> 快照；surface 遮挡后只重注入冻结文本
       工具 memory_distill(note)
       存储: $DSH_HOME/memory/<projectKey>/{memory_summary.md, state.json}
```

关键决策（不可偏离）：文件即接口；每对话冻结（sweep 只调度一次、
detached、不 await，注入读磁盘旧摘要）；无时间窗筛选（未归档/非 subagent/depth=0/
非 isSeeded/同项目 key，按 rollout mtime 降序取 ≤2）；fail-closed（空/超限重试一次，
仍失败保留旧摘要）；只读投影读完整原始 log（含 fork 前缀与 compaction 掩蔽历史）；
极小工具面（3 + 1）。

## 3. 非目标

不实现 `@deepseek-ai/dsh-experimental-session-search`、retention/rewind/timeline、
数据库、Git 版本管理、跨会话全文检索、防循环限流、Codex 记忆读写。

## 4. 工程骨架（每插件独立目录、独立 npm install、独立 npm run check）

```text
dsh-plugins/
├── DESIGN.md            （本文）
├── README.md
├── dsh-session-tools/   src/index.ts + src/host/{listSessions,readSession,sendSession,
│                        saveRollout,rolloutWriter,backfill,archiveRollouts}.ts
│                        scripts/backfill-rollouts.mjs, test/*.test.mjs, locale/, build.mjs
└── dsh-memory/          src/{index,inject,llm,prompt,rollout,run,security,store,tool}.ts
                         test/minimal.test.mjs, locale/, icon.svg, build.mjs
```

共同约定：`type: module`；build = esbuild（bundle、external 全部 npm 包、
ESM、node22 target、sourcemap、非 watch 时 minify）+ tsc 声明（`lib/types/`）；
`npm run check` = typecheck + node --test + build，必须全绿；源码全 erasable TS
（无 enum/namespace/参数属性），测试/CLI 直接 import `.ts` 靠 Node 原生 type-stripping；
内部 import 带 `.ts` 扩展名；对 `@deepseek-ai/*` 只用 type import（session-tools 唯一
运行时值导入是 `@deepseek-ai/dsh-llm` 的 `createUserMessage`，peerDependency）。

## 5. 安装与激活

每插件 `npm run check` 全绿后，用 `plugin_manager install_bundle` 安装本地目录
（等价 `dsh plugin --profile web add <abs path>`），profile 出现
`"dsh-session-tools": "link:…"`、`"dsh-memory": "link:…"` 及对应 bundles。
重启或 HMR 重载后生效；重启前征得用户同意。

## 6. 验收

验收清单（session-tools 8 条、memory 15 条），逐条执行后汇总报告：
工具可见性、rollout 格式、transcript current/outline/中文检索、归档双向移动、
session_send 投递与拒绝、backfill 幂等与无注册表拒写、memory 首步 sweep 落盘与
次会话注入、哈希判变跳过、note 蒸馏、失败保留旧摘要、compaction/rewind 重注入、check 全绿。
