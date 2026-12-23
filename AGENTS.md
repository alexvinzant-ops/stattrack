# StatTrack agent instructions

- Claude starts each task with `/lean-mode` (`anthropic-skills:lean-mode`).
- Codex starts each task with `@ponytail` at the lite level. Use `ultimate-work-saver` for batch work and `gcs-basketball-ops` for roster and stat context.
- Each agent uses its own lane's skills and never invokes the other lane's mode.
- Never edit or delete the live bound Apps Script project. Every deployment requires separate, explicit Ev permission. FK-059 must also leave the local `apps-script/` directory untouched.
