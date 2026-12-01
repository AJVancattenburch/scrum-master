---
paths:
  - ".superpowers/sdd/**"
---
# SDD ledgers

/progress-chart (`~/.claude/skills/progress-chart/scripts/chart.mjs`) parses these ledgers. Keep to this wording so it reads them correctly.

- Make the first line name the plan exactly: `# SDD ledger — plan: docs/superpowers/plans/<file>.md`. The chart matches the ledger to its plan by this line.
- Start each task status line with the status: `Task N: complete …`, `Task N: dispatched …`, `Task N: … BLOCKED …`. Never record status only inside a `Ruling:` line; the chart ignores status there.
- When a higher-priority plan preempts this one, append a line starting `PAUSED: <reason>`. When work picks it back up, append a line starting `RESUMED: <reason>`. The later of the two decides. Without them, a paused plan still counts as active, and the chart can show it instead of the urgent plan.
- Merge-line wording doesn't matter. The chart takes merge status from git (`Merge <branch>` commits on main).
