# dsh-session-tools

Host-only DSH plugin (v0.6.0) exposing three model tools:

- `session_list` — list logical sessions (live + persisted), newest first, with optional titles.
- `session_transcript_read` — read a bounded transcript window, keyword-search a transcript,
  or inspect a turn-level outline, projected from the complete raw session log (including
  fork-inherited and pre-compaction history).
- `session_send` — steer one message to another top-level session in the caller's workspace
  (by `session_id` or exact `title`).

It also maintains itself without model involvement:

- **Rollout writer**: after each committed `turn/end` of a top-level session, renders that
  session to a readable Markdown rollout in `<cwd>/.dsh/rollouts/`.
- **Archive sync**: keeps rollout files aligned with the workspace archive set, moving files
  between `.dsh/rollouts/` and `.dsh/rollouts-archived/` (move only, never delete).
- **Backfill CLI**: `node scripts/backfill-rollouts.mjs [--root <sessionsRoot>] [--workspace-registry <workspace.json>]`
  renders historical sessions offline. Run it when no parallel backfill or active writers are
  running; do not bulk-delete old rollout copies by filename.

Rollout Markdown may contain sensitive tool arguments/results — do not commit rollout files.

## Develop

```bash
npm install
npm run check   # typecheck + node --test + build (esbuild bundle + tsc declarations)
```

Requires Node ≥ 22.19.0 (tests and the CLI import `src/*.ts` directly via Node's native
TypeScript type-stripping). Install into a DSH profile by adding this directory as a local
bundle (e.g. Plugins → Add plugin, or `dsh plugin --profile web add <abs path>`).
