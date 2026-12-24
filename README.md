# dsh-plugins

两个 DSH host 插件，设计见 [DESIGN.md](DESIGN.md)。

- [dsh-session-tools](dsh-session-tools/) v0.6.0 — `session_list`、
  `session_transcript_read`、`session_send` + rollout 自动维护/归档同步/回填 CLI
- [dsh-memory](dsh-memory/) v0.4.0 — 消费 rollout 的极简项目记忆：
  后台合并 ≤8 KB 摘要、新会话注入、`memory_distill` 工具

每个插件独立开发与验证：

```bash
cd dsh-session-tools && npm install && npm run check
cd ../dsh-memory && npm install && npm run check
```

运行基线：DSH 0.3.0-rc.4、Node ≥22.19.0。
