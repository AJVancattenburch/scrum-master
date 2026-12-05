# Scrum Master

Tooling-only workspace that orchestrates Claude Code agents across `../monitiv-frontend` and `../monitiv-gateway`.
Work flows in reverse: the frontend is built from an Artifact against contract-shaped dummy data first, then the gateway makes it real.
Stages, team rules and board usage for agents live in `CLAUDE.md`.

## Rules

- **Never put PHI here.** If a task needs real patient data, switch to the work laptop. Data needs describe shape and source, never values.
- **Org content stays gitignored.** `artifacts/`, `tickets/`, `board.json` and `docs/superpowers/` never get committed; only tooling does.

## Setup: macOS

```sh
brew install tmux node
curl -fsSL https://claude.ai/install.sh | bash
```

Clone the three repos side by side, then:

```sh
cd scrum-master
npm i
npx playwright install chromium
bin/start
```

## Setup: Windows (WSL2)

1. Admin PowerShell, then reboot:
   ```powershell
   wsl --install -d Ubuntu
   ```
2. Open Ubuntu from Windows Terminal:
   ```sh
   sudo apt update && sudo apt install -y tmux git
   ```
3. Node LTS via nvm:
   ```sh
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   source ~/.bashrc
   nvm install --lts
   ```
4. Claude Code, inside WSL:
   ```sh
   curl -fsSL https://claude.ai/install.sh | bash
   ```
5. Make tmux panes clickable:
   ```sh
   echo 'set -g mouse on' >> ~/.tmux.conf
   ```
6. Clone the three repos side by side under `~` (not `/mnt/c`):
   ```sh
   cd ~
   git clone https://github.com/AJVancattenburch/scrum-master.git
   git clone <frontend-url> monitiv-frontend
   git clone <gateway-url> monitiv-gateway
   ```
7. Install dependencies:
   ```sh
   cd ~/scrum-master
   npm i && npx playwright install --with-deps chromium
   ```
8. Start. Teammate panes split inside the same Windows Terminal window:
   ```sh
   bin/start
   ```

## Daily use

Start the orchestrator. `bin/start` opens (or reattaches to) the tmux session `scrum-master`, overridable with `SCRUM_MASTER_SESSION`; extra arguments go to `claude`. Teammates get tmux panes from `teammateMode` in `.claude/settings.json`; a plain `claude` outside tmux opens them in a separate tmux session.

```sh
bin/start
```

Put ticket markdown in `tickets/`.

Token cost per task, from this project's Claude Code transcripts (deduped by request; skipped lines, split into bad JSON and usage lines without a requestId, are counted in the first line):

```sh
node bin/token-report.mjs <task-id>
node bin/token-report.mjs --baseline 2026-11-17..2026-11-25
node bin/token-report.mjs --timeline <session-id> [--projects <dir>]
node bin/token-report.mjs --day 2026-12-03 [--projects <dir>]
```

The baseline prints the per-unit median of input, cache-write, cache-read and output tokens over units whose last subagent transcript ends in the window, plus `turns <role> n p95 max` used to size agents' `maxTurns`.

`--timeline` splits each main-session turn's wall time (prompt to last assistant message or stop hook) into model, tool, hook (recorded hook durations), retry (requests ending in an API error or superseded with no reply, plus the wait after an error) and gap (silence over 5s with nothing in flight), shows prompts left queued, lists each Agent call's subagent split, and names the dominant cause of the five slowest turns. It prints timings, counts and tool names only. `--day` charges each response to its UTC day and splits that day's tokens by role and type across every configured repo's transcript folders (or only `--projects`), lists units accepted that day (last subagent transcript ends that day) and prints tokens per accepted unit and how each role is detected. An unknown session or a day with no tokens exits 1.

Brief a helper from a task file (front matter `id`, `repo`, `worktree`, `lane`; optional indented `- item` lists `states` and `deviations`, plus `parent`, `gatedSha` and `noAcceptance`). A developer or tester brief needs a `## Acceptance` body section, a checklist of user-visible behaviors that the helper proves against the running app and reports PASS/FAIL per item, or `noAcceptance: <reason>`; without either it exits 2. A unit does not inherit its parent's. Both briefs open with the patient-data rules for live checks. It prints `MODEL: <model>` then the brief:

```sh
node bin/brief.mjs <plan-reviewer|developer|reviewer|tester|team-lead> tickets/tasks/<id>.md
```

Gate a worktree with its repo's diff-audit and checks, plus the fidelity steps for every state named in a task file's `states:` (a design task naming none fails `fidelity:states` unless it declares `noStates: <reason>`). It prints a short PASS/FAIL summary, writes step logs under `.superpowers/gate/`, and exits 0 pass, 1 fail, 2 input or infrastructure error. Omitting `--task` skips the fidelity steps; `--app-url <url>` (only valid with `--task`) overrides the profile's `appUrl` for those steps, for gating a worktree whose dev server isn't on the profile's default port.

`--start-app` (only valid with `--task`, never with `--app-url`) has the gate run the app itself. It finds a free port from the app's `ports.first` up, skipping `ports.reserved` (web-insight and the legacy root: 5190 up, never 5174 or 8080) and starts the profile's `appStart` from the worktree with `--port <port>` appended, in its own process group. It waits up to 120s for the URL to answer; on failure it prints the last lines of server output (log at `.superpowers/gate/<profile>-<branch>.app.log`). It then runs the steps against that URL. Afterwards, including on failure, SIGINT or SIGTERM, it kills the process group and confirms the port is free. It starts nothing when no fidelity step runs. Helper briefs use it, so no helper ever needs a kill command:

```sh
node bin/gate.mjs <worktree> [--task <task-file> [--app-url <url> | --start-app]]
```

Audit only the comment and net file-growth (added minus removed lines) rules against `origin/<baseBranch>` (or a given ref):

```sh
node bin/diff-audit.mjs <worktree> [base-ref]
```

Unpack a design bundle into the frontend profile's `design` folder (`artifacts/monitiv`), stamp its version and check coverage:

```sh
node bin/design.mjs unpack <bundle.html> [--design <dir>]
```

It writes `unpacked/template.html`, `unpacked/logic.js`, `unpacked/resources/<uuid>.<ext>` and `version.json`, refuses a non-empty `unpacked/`, and exits 1 listing every coverage unit (`state:<key>`, `hover:<handler>`, `focus:<handler>`) that no `inventory.json` state covers or excludes.

`inventory.json` (`{ "states": [...], "exclusions": [...] }`) is written directly by the agent inventorying a screen (CLAUDE.md stage 1), not generated. Each state: `{ id` (dotted lowercase, e.g. `modal.clinical-notes`), `kind` (`screen|modal|drawer|popover|tooltip|hover|expanded|stacked|empty|error`), `route`, `steps` (Playwright steps: `{ action, selector|role+name, value? }`), `target` (the selector to screenshot), `covers` (the coverage unit ids this state's markup/logic cover) `}`, plus optional `mask` (selectors to redact from the capture and the element dump — move `config.json`'s old global `hide`/`remove` lists here, per state) and `viewports` (override the default capture viewports). Each exclusion: `{ unit, reason }`.

`app-recipes.json` holds one entry only for a state whose app path or DOM differs from the design bundle's: `{ "<state id>": { route?, steps?, target?, mask? } }`; an omitted field falls back to the inventory entry's own. The developer reports the real route/steps/target when a state is unreachable by the design's own selectors, and the orchestrator adds the entry before gating (CLAUDE.md stage 4).

Capture an inventoried screen's states as spec files:

```sh
node bin/design.mjs capture [--only <id>[,<id>...]]
```

It writes `states/<version>/<id>@<width>x<height>.png` and `.json` (the element dump plus hover sweep) at 1440x900 and 1560x940 per state. Without `--only` it also enforces the whole-design coverage check, exiting 1 on any uncovered or unexcluded coverage unit; `--only <ids>` skips that check, so a task can capture just the screens it names before every screen is inventoried. Exit codes: 0 every named state captured, 1 an unreachable state, a coverage gap, or any other error (a missing `version.json`, a missing `unpacked/`, a `props` variant); 2 a usage error.

Check one captured state's fidelity (style, hover and pixel) against the running app, deviations in the task file excepted:

```sh
node bin/design.mjs fidelity <task-file> <state>
```

It reads the state's captured spec and `appUrl` from the matching repo profile, diffs it against the app, and writes `<state>.diff.png` under `.superpowers/fidelity/<task-id>/`. The style diff treats the design runtime's bare `{{ }}` wrapper (`<span class="sc-interp">`) as part of its parent unless the app reproduces the wrapper, and skips `font-size` and `text-align` on an element that renders no text of its own on both sides; both need a spec captured after this behavior landed, so recapture a state (`capture --only <id>`) to get them. Exit codes: 0 pass, 1 the state is unreachable in the app or a style/hover/pixel message is undeviated, 2 a usage or input error (bad state name, no `appUrl`, no inventory entry, no captured spec, app unreachable).

Compare a captured design version against a previous one, writing a markdown report of added, removed and changed states plus coverage-unit changes:

```sh
node bin/design.mjs diff --prev <prev-dir> [--design <dir>]
```

`<prev-dir>` is an archived design snapshot (`version.json` plus `unpacked/{template.html,logic.js}`); `--design` (or the single profile with a `design` key) names the current design dir. It writes `<dir>/design-updates/<next-version>.md` and prints `wrote <path>: <a> added, <r> removed, <c> changed states; <ua> units added, <ur> removed`. Exit codes: 0 on success, 2 for a missing `--prev` or an unreadable `unpacked/` file.

The `/design-update <bundle.html>` command sequences `unpack`, the user-confirmed archive swap, `capture --only` and `diff` to turn a new design bundle into a reviewed set of tickets (`.claude/commands/design-update.md`).

Every `board.mjs` command takes `--app <name>` to pick an app (`apps/<name>/app.json`; defaults to the only app, and several apps need it); until `apps/<name>/board.json` exists it keeps using the root `board.json` and `tickets/`, and its `repo` values are the keys of the app's `repos` map plus `both`.

Each app is `apps/<name>/`: tracked `app.json` and `CLAUDE.md`, plus gitignored state once migrated (`board.json`, `tickets/`, `HANDOFF.md`, the design dir). `app.json` fields: `repos` (board `repo` value → `config/repos.json` key), `design` (design dir, overrides the profile's), `ports` (`{ "first": <n>, "reserved": [<n>…] }` for `--start-app`; default 5190, skipping 5174 and 8080), `approvedBy` (regex source for the text after `approvedBy: ` on a `visual` deviation; without it no visual deviation can be approved) and `idPrefix` (prepended to new task ids: `<idPrefix>T<n>`; web-insight's is empty). Scaffold a new app from `apps/_template/`; it exits 2 on an invalid name or prefix and 1, writing nothing, when `apps/<name>/` exists:

```sh
node bin/new-app.mjs <name> --prefix <APP>   # name: lowercase kebab-case; ids become <APP>-T<n>
```

`SCRUM_MASTER_ROOT` is for tests only: it points app discovery, `new-app` and app state at a temp tree.

Audit open data needs (Tier A) against the gateway's OpenAPI spec and open wagon-circle camp items, writing `tickets/data-needs-audit-<date>.md`:

```sh
node bin/board.mjs data-audit [--gateway <path>] [--camp <path>]
```

It buckets each open data need `SERVED`, `SPEC_ONLY`, `NOT_IN_SPEC` or `AMBIGUOUS` against the spec's schemas, and links or relates it to open `ajv/` camp items by data-need id or task id. `SERVED` is per spec only — confirming it against Go code stays manual. `--gateway` and `--camp` default to `../monitiv-gateway` and `../wagon-circle`; `--snowflake` is a usage error (Tier B is deferred).

`bin/stop-gate.mjs` runs as the `SubagentStop` hook for developers (`.claude/settings.json`). It blocks a developer whose report lacks a `WORKTREE:` line, whose worktree has uncommitted work, or whose diff-audit fails, up to twice; then it writes `.superpowers/stop-gate/<agent>.failed`.

Run the tests:

```sh
npm test
```

## Dev dependency licenses

| Package    | License    |
| ---------- | ---------- |
| playwright | Apache-2.0 |
| pixelmatch | ISC        |
| pngjs      | MIT        |
| js-yaml    | MIT        |
