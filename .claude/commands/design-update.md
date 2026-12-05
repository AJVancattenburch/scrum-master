---
description: Install a new design bundle and turn its differences into tickets
argument-hint: <bundle.html>
---
Install the design bundle at $ARGUMENTS as the canonical design (R1, R3). `<design>` below is the app's design dir, the `design` field of `apps/<app>/app.json` (web-insight: `artifacts/monitiv`).

1. Read `<design>/version.json`. Unpack the bundle into staging: `node bin/design.mjs unpack $ARGUMENTS --design .superpowers/design-staging/next` (exit 1 means coverage gaps; that's expected).
2. Show the user this exact move list and wait for an explicit yes; never move anything without it. Stop if `<design>/prev-<today>/` exists.
   `mv <design>/{source.html,unpacked,version.json} <design>/prev-<today>/`, `cp $ARGUMENTS <design>/source.html`, and move the staged `unpacked/` and `version.json` into `<design>/`.
3. Recapture only the states captured in the previous version: `ls <design>/states/<prev version>/`, take the distinct ids, then `node bin/design.mjs capture --only <ids>`. If a state is unreachable, one subagent fixes only those inventory entries.
4. `node bin/design.mjs diff --prev <design>/prev-<today>`, then read `<design>/design-updates/<version>.md`.
5. In one message to the user, propose tickets for changed states and new coverage units, most important first, and add a note to each open task file that cites a changed state.
6. If the bundle didn't come from the camp, draft a camp item to Brookie in `../wagon-circle/ajv/requests/` (front matter `id`, `type`, `from`, `to: [brookie]`, `status`, `severity`, `product`, `feature`, `refs`; no AI references; scrum-master ids only in `refs:`) and tell the user its path. Never write to wagon-circle `designs/`.
