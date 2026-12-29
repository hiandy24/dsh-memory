# dsh-plugins 设计文档：dsh-memory（单包合并）

> 运行环境：DSH `0.3.0-rc.4` / `0.4.0-rc.1`、Node v24、npm 11。
> 版本对齐：`@deepseek-ai/*` devDependencies 用 `0.4.0-rc.1`，
> `@deepseek-ai/cordis` 用 `4.3.0`；`engines.dsh` 为 `>=0.3.0-rc.1 <0.5.0-0`。

## 1. 目标

一个 host-only DSH 插件包 `@hiandy24/dsh-memory`（仓库根即包目录；作用域包名是
子路径插件解析的要求），内部两个部分是同包双入口：

1. **会话工具部分**（原 dsh-session-tools 0.6.0）：模型工具 `session_list` / `session_transcript_read` /
   `session_send` + 每回合自动维护可读 Markdown rollout + 归档同步 + 历史回填 CLI。
2. **记忆部分**（原 dsh-memory 0.4.0）：消费本包写出的 rollout 合并成项目摘要（目标 10 KB、硬上限 12 KB），新会话首步注入；
   单工具 `memory_distill`。

合并方式是打包/入口合并；后续版本在不改变工具面与文件契约的前提下持续做健壮性修正，
具体行为以源码与测试为准。记忆部分仍只通过 rollout Markdown 文件契约消费会话工具部分的产出。
详细行为以源码与测试为准，本文件只记录总纲与对齐决策，不重复全文。

## 2. 架构

```text
session/event: turn/end (已提交) / session/title
  └─ dsh-memory（会话部分）
       rolloutWriter ──► <cwd>/.dsh/rollouts/<创建时间>-<id>.md
       archiveRollouts ◄ workspace v2 归档名单 / 归档事件 ► .dsh/rollouts-archived/（只移不删）
       工具 session_list / session_transcript_read / session_send（读原始 log 投影）

rollout Markdown ──文件契约──► dsh-memory（记忆部分，同包）
       run: 首步后台 sweep（≤2 会话/次）─► llm 合并 ─► 脱敏 ─► 原子发布
       inject: 新会话注入 <project-memory> 快照；surface 遮挡后只重注入冻结文本
       工具 memory_distill(note)
       存储: $DSH_HOME/memory/<projectKey>/{memory_summary.md, state.json}
```

关键决策（不可偏离）：文件即接口；每对话冻结（sweep 只调度一次、
detached、不 await，注入读磁盘旧摘要）；无时间窗筛选（未归档/非 subagent/depth=0/
非 isSeeded/同项目 key，按 rollout mtime 降序取 ≤2）；fail-closed（空/超限重试一次，
仍失败保留旧摘要）；只读投影读原始 log 的 append-origin 内容（含 fork 前缀与压缩前历史，
不重复展示 surface replacement 副本）；
极小工具面（3 + 1）。

Rollout Markdown 中每条用户消息前有一个隐藏标记 `<!-- dsh-memory:user -->`；writer 会
中和 assistant 正文里可能伪造折叠/用户标记的结构行（代码围栏内内容不改），memory 读取时
按标记解析用户消息与结论。没有真人文本的回合以 `<!-- dsh-memory:no-user -->` 标明，避免把助手引用当作用户原话或将多轮结论拼接；没有标记的旧 rollout 继续走原有启发式解析。

证据保留解析出的全部用户发言和最后一段助手结论的末尾 2,000 个 UTF-16 码元。先脱敏再分批，哈希覆盖完整证据。旧版截断过的长会话会重新参与合并。每批最多 32,000 个证据码元，优先按消息边界切分；同一会话内按原顺序合并。中间摘要只在内存传递，任一批失败不提交；所有批次共用本次运行的超时预算。

已消费会话在原有 `state.json` 中可选记录 `fingerprint`。打开文件并校验安全性后，比对文件身份、大小、mtime、ctime 和提取版本等；命中则跳过正文读取。缺少指纹或元数据变化时重新计算证据哈希，证据未变只刷新指纹。文件系统若未反映任何元数据变化，就不能靠指纹识别重写。更改提取或脱敏规则时须更新 `rollout.ts` 中的版本标记。

## 3. 非目标

不实现 `@deepseek-ai/dsh-experimental-session-search`、retention/rewind/timeline、
数据库、Git 版本管理、跨会话全文检索、防循环限流、Codex 记忆读写。

## 4. 工程骨架（单包：根目录即包目录，一次 npm install、一次 npm run check）

```text
dsh-plugins/             （包 dsh-memory 本身）
├── DESIGN.md            （本文）
├── README.md / REQUIREMENTS.md（记忆部分非目标）/ PERSONA.md / LICENSE
├── src/index.ts         （根入口：会话工具与维护器，inject tools+sessionQuery）
├── src/memory-entry.ts  （./memory 子入口：注入/sweep/memory_distill，inject 四服务）
├── src/session/         {listSessions,readSession,sendSession,saveRollout,
│                        rolloutWriter,backfill,archiveRollouts,abort}.ts
├── src/memory/          {inject,llm,prompt,rollout,run,security,store,tool}.ts
├── scripts/backfill-rollouts.mjs, test/*.test.mjs
└── locale/, memory/{locale,icon.svg}, icon.svg, build.mjs, tsconfig*.json,
    cordis.patch.yml（两行注册，不修改预设）
```

共同约定：`type: module`；build = esbuild（bundle、external 全部 npm 包、
ESM、node22 target、sourcemap、非 watch 时 minify；入口为 `lib/index.js`、`lib/memory.js`
与 `lib/backfill-rollouts.js`）+ tsc 声明（`lib/types/`）；
`npm run check` = typecheck + build + node --test（pretest 负责构建），必须全绿；源码全 erasable TS
（无 enum/namespace/参数属性），测试与源码 CLI 直接 import `.ts` 靠 Node 原生 type-stripping；
安装包内的 backfill CLI 使用构建后的 `lib/backfill-rollouts.js`（Node 内置 `node:zlib` 解 zstd）；
内部 import 带 `.ts` 扩展名；对 `@deepseek-ai/*` 只用 type import（会话部分唯一
运行时值导入是 `@deepseek-ai/dsh-llm` 的 `createUserMessage`，peerDependency）。

## 5. 安装与激活

本地目录安装前先 `npm install && npm run build`（`lib/` 不入 git，`link:` 安装不会运行
`prepare`）；用 `plugin_manager install_bundle` 安装本目录
（等价 `dsh plugin --profile web add <abs path>`），profile 出现
`"@hiandy24/dsh-memory": "link:…"` 及对应 bundle（两行注册，
`dsh-memory-session-tools` 与 `dsh-memory`）。
重启或 HMR 重载后生效；重启前征得用户同意。

## 6. 验收

验收清单（session-tools 8 条、memory 15 条），逐条执行后汇总报告：
工具可见性、rollout 格式、transcript current/outline/中文检索、归档双向移动、
归档/取消归档事件与 writer 串行、session_send 投递与归档/拒绝、backfill 幂等与无注册表拒写、
memory 首步 sweep 落盘与次会话注入、哈希判变跳过、note 蒸馏、失败保留旧摘要、
compaction/rewind 重注入、check 与构建后 CLI 全绿。
