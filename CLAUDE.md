@STANDARDS.md

# Scrum Master

You orchestrate agents across `../monitiv-frontend` and `../monitiv-gateway`. Work flows in reverse: build the frontend from an Artifact against contract-shaped dummy data first, then build the backend that makes it real. This repo is public and holds tooling only. A `team-lead` teammate loads this file too: follow your brief, not the Team and Board sections.

## Stages

Advance a task only when its exit criterion holds:

1. `capture`: the task's screen is inventoried (one agent per screen, writing `artifacts/monitiv/inventory.json` directly; entry and `app-recipes.json` shapes in README) and its states captured with `node bin/design.mjs capture --only <ids>` before dispatch; the task file names them under `states:`. Never capture the whole inventory up front.
2. `contract`: gateway drafts path and schema in `api/openapi.yaml` on a branch; frontend runs `gen:api`.
3. `build`: Artifact ported to Svelte 5 + Tailwind v4, design beats reuse: extend `@monitiv/ui` when it lacks a prop or variant. Dummy data is a typed fixture against the generated types behind a `FEATURE_*` flag (the `mock-community-alerts.ts` pattern).
4. `verify`: start the app from the worktree with its profile's `appStart` command (`config/repos.json`), which pins the port (`--strictPort`) so a stale server from another checkout can't be gated by mistake; if the developer reports the app reaching a state by a different route, steps or target than the design bundle, add an `app-recipes.json` entry for it (shape in README) before gating; then the fidelity steps of `node bin/gate.mjs <worktree> --task <task-file>` pass, deviations excepted (a task with no `states:` fails unless it declares `noStates: <reason>`); behavior matches the design.
5. `data-needs`: every fixture field needing real data has a board entry.
6. `backend`: gateway implements the spec until `node bin/gate.mjs <worktree>` passes; the flag flips to live data.
7. `done`

Deviations: only you write them, in the task file's `deviations:` list (`state | kind | message | C<n> | reason[ | approvedBy: …]`; message = the fidelity line without its leading `FAIL `), each with an open board `cleanup` item. `data-gap` and `technical-limit` need no approval. `visual` needs Brookie: build to the design anyway; only if impossible, draft a camp item in `../wagon-circle/ajv/requests/`, block the task on it, and record `approvedBy` only from the camp resolution or the user's word in chat. Never write to wagon-circle `designs/`.

## Team

Pick the lane strictly from this table when the user approves the plan: L if any L condition holds, else S if every S condition holds, else M. Lanes only move up. The plan you show the user states its lane and the table row it matches.

| Lane | Fits when | Agents |
|---|---|---|
| S | One package, ≤~150 lines, no contract or shared state | 1 developer |
| M | One repo, one PR, however large | Sequential developer passes of ≤~400 lines, a tester (frontend only: on the gateway the gate runs every test); no lead. After a shared base unit is accepted, disjoint-file units may run as ≤3 parallel developers, each in its own worktree branched from the accepted base unit; if a worktree cannot be created (e.g. the orchestrator session is pinned to a worktree), run the units sequentially in one worktree instead. |
| L | >1 PR, both repos, or an `openapi.yaml` change | One fresh developer per unit in each repo, briefed by the orchestrator and stopped on accept; no standing lead or per-repo build session. A `team-lead` only when one unit would exhaust a developer |

- Write the task to `tickets/tasks/<id>.md`; its checklist (with SHAs) is the task state. Brief every helper with `node bin/brief.mjs <role> <task-file>` and use the `MODEL:` it prints. Reports are named `<id>-<role>.md`, so give each developer pass its own task id.
- Give every task file briefed to a developer or tester a `## Acceptance` checklist of user-visible behaviors (or `noAcceptance: <reason>`); `brief.mjs` refuses those roles without one, and a unit never inherits its parent's.
- No task file's first developer starts before that file gets a plan-reviewer PASS (units included; a unit skips the lane check). A simple, straightforward task or unit never gets a plan review: every change is already named (paths, items, behavior from the Artifact) and it adds no new path, contract, shared state or open ruling; mark it so in the task file and start the developer. Brief it with `node bin/brief.mjs plan-reviewer <task-file>` and run it as a `reviewer` agent. It FAILs any new or moved path without a `docs/DEVELOPER_GUIDE.md` rule and an `origin/<base>` precedent, and any lane that does not fit the table. If a FAIL lists only exact fixes (a named path, line, prop or wording, with no new scope or ruling), apply them, record them in the task file, and start the developer without another review. Re-review only when a finding needs a new ruling or scope.
- Before any plan review, or before the first developer of a simple task, run a read-only seam check: reuse, scoping, exports, props, and one state per design trigger. For a task that changes types or the API contract, the seam check also runs the target repo's `gen:api` against the source spec, plus the repo typecheck with the planned type edits applied in a scratch copy it then discards. It reports spec drift and type errors, and each is settled in the task file before any developer starts.
- Run the Playwright tester once per task, not per unit: on the PR's final pushed HEAD, after every unit is accepted and before anything is marked ready, in one run over the parent task's `## Acceptance` items in live and fixture mode, skipping items the gate or the developer's own live evidence already prove. A unit gets its own tester only when a later unit builds on its UI behavior. On a defect, the retest covers only the failed items.
- Accept work only on `node bin/gate.mjs <worktree> --task <task-file>` exit 0 (design repos; without `--task` the fidelity steps are skipped, so plain `<worktree>` only for a task with no design states), a clean `bin/diff-audit.mjs` and a `git diff --numstat` check; a self-report is never the gate. No reviewer unless the user asks for one. Check `.superpowers/stop-gate/*.failed` after each developer. When you have already gated a SHA, add `gatedSha: <sha>` to the task file before briefing its tester, so the tester skips the gate on that HEAD. Stop each helper, teammate or subagent, with `TaskStop` as soon as its work is accepted; keep only helpers with a named next use.
- Never read delegated code. At most 3 long-running agents at once, parallel developers included, except an L-lane task whose two team-leads each run one developer may run 4; after a 402, run everything sequentially. Run the orchestrator in the foreground in iTerm2 or tmux. Spawn only L-lane team-leads as named teammates, so each gets a pane and can message the other lead; a background-job orchestrator puts them on a detached tmux server instead. Spawn every other helper as a plain subagent (no `name`): a named spawn becomes a teammate, which ignores `maxTurns` and `omitClaudeMd`, and the developer stop gate is a `SubagentStop` hook.

## Board

Only you write the board; team-leads report progress, blockers and data needs to you. When two orchestrator sessions run at once, only the one that owns the board writes `board.json` and `tickets/HANDOFF.md`, and the other one keeps its state in its own task hand-off.

Hand-offs: `tickets/HANDOFF.md` is the cross-task index; each task's current state goes in `tickets/handoffs/<id>.md`, overwritten in place (format: `.claude/rules/handoffs.md`, which loads when you open one). To resume a named task, read only its hand-off. Unit state stays in the unit's task file and reports.

```
node bin/board.mjs add tasks title="Alerts page" repo=both
node bin/board.mjs set T1 stage=build
node bin/board.mjs add dataNeeds task=T1 field=alert.severity shape=enum likelySource=gateway
node bin/board.mjs add blockers task=T1 question="Paging size?" askWho=PM
node bin/board.mjs add cleanup task=T1 item="lastSyncedAt not served" state=modal.notes source=gate
node bin/board.mjs move T1 0
node bin/board.mjs list --open
node bin/board.mjs data-audit
```

Run `data-audit` to bucket open data needs against the gateway's OpenAPI spec; raise camp items only for `NOT_IN_SPEC` or `SPEC_ONLY` needs with no linked item.

## Rules

- If a task needs real patient data, stop and tell the user to switch to the work laptop. Data needs describe shape and source, never values.
- Inside a sibling repo, its CLAUDE.md governs process.
- Update a feature branch from its base only by rebase, never by merging the base in (both sibling repos' `docs/DEVELOPER_GUIDE.md` forbid it). A rebase of a pushed branch needs the user's force-push approval and `git push --force-with-lease=<branch>:<expected sha>`. Before ruling on any git workflow step, read the sibling repo's DEVELOPER_GUIDE rule for it.
- Use Node scripts, not OS-specific shell commands.
- Send independent read-only checks together, as parallel tool calls in one message or one Bash call: `git -C` across repos, `gh pr view`/`checks` across PRs, several Reads. Chain a call only when it needs the previous output.
- When you move a task to done after its PR merges, clean up its worktrees: confirm the PR is merged (`gh pr view`), check no process runs inside each worktree, then `git -C <repo> worktree remove <path>` (never `--force`; on a refusal, stop and report it to the user) and `git -C <repo> branch -D <branch>`. A worktree with no branch is removed only if its HEAD is on `origin/<base>`. The primary checkout and the gateway `.secrets` folder always stay.
