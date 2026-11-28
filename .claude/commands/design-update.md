---
description: Install a new design bundle and turn its differences into tickets
argument-hint: <bundle.html>
---
Install the design bundle at $ARGUMENTS as the canonical design (R1, R3).

1. Read `artifacts/monitiv/version.json`. Unpack the bundle into staging: `node bin/design.mjs unpack $ARGUMENTS --design .superpowers/design-staging/next` (exit 1 means coverage gaps; that's expected).
2. Show the user this exact move list and wait for an explicit yes; never move anything without it. Stop if `artifacts/monitiv/prev-<today>/` exists.
   `mv artifacts/monitiv/{source.html,unpacked,version.json} artifacts/monitiv/prev-<today>/`, `cp $ARGUMENTS artifacts/monitiv/source.html`, and move the staged `unpacked/` and `version.json` into `artifacts/monitiv/`.
3. Recapture only the states captured in the previous version: `ls artifacts/monitiv/states/<prev version>/`, take the distinct ids, then `node bin/design.mjs capture --only <ids>`. If a state is unreachable, one subagent fixes only those inventory entries.
4. `node bin/design.mjs diff --prev artifacts/monitiv/prev-<today>`, then read `artifacts/monitiv/design-updates/<version>.md`.
5. In one message to the user, propose tickets for changed states and new coverage units, most important first, and add a note to each open task file that cites a changed state.
6. If the bundle didn't come from the camp, draft a camp item to Brookie in `../wagon-circle/ajv/requests/` (front matter `id`, `type`, `from`, `to: [brookie]`, `status`, `severity`, `product`, `feature`, `refs`; no AI references; scrum-master ids only in `refs:`) and tell the user its path. Never write to wagon-circle `designs/`.
