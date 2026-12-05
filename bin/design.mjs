#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { resolveApp, withAppDesign } from '../lib/app.mjs';
import { loadBoard } from '../lib/board-store.mjs';
import { inputError, parseTask } from '../lib/brief.mjs';
import { applyDeviations, deviationsFor } from '../lib/deviations.mjs';
import { captureAll, checkCoverage, compareState, diffVersions, GATE_VIEWPORT, loadInventory, readVersion, specPath } from '../lib/design-capture.mjs';
import { coverageUnits, unpackBundle, unresolvedSetStateDetails, versionStamp, writeUnpacked } from '../lib/design-source.mjs';
import { readJson } from '../lib/read-json.mjs';
import { loadProfiles } from '../lib/repo-profile.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';
import { primaryCheckoutRoot } from '../lib/git.mjs';

const root = primaryCheckoutRoot();
// M7: lets tests redirect fidelity's diff-png output away from the real repo, same pattern as
// BOARD_PATH.
const FIDELITY_DIR = process.env.FIDELITY_DIR ?? path.join(root, '.superpowers', 'fidelity');
const USAGE = 'usage: design.mjs unpack <bundle> [--design <dir>] | design.mjs capture [--only <id,id>] [--design <dir>] | design.mjs fidelity <task-file> <state> | design.mjs diff --prev <prev-dir> [--design <dir>]';
const [command, ...args] = process.argv.slice(2);

// A bare `--design` with no value would otherwise fall through to the single-profile default
// (artifacts/monitiv), silently writing into a path the flag's presence says to avoid.
function designProfile() {
  const explicit = flag(args, '--design', USAGE);
  if (explicit) return { dir: path.resolve(explicit), appUrl: flag(args, '--app-url', USAGE) };
  const profiles = Object.values(loadProfiles()).filter((p) => p.design);
  if (profiles.length !== 1) throw new Error(`expected exactly one repo profile with a "design" key in config/repos.json, found ${profiles.length}`);
  const [profile] = profiles;
  return { dir: withAppDesign(profile, resolveApp()).design, appUrl: flag(args, '--app-url', USAGE) ?? profile.appUrl };
}

function uncoveredLine(unit, details) {
  const detail = details.get(unit);
  if (!detail) return `uncovered ${unit}`;
  return `uncovered ${unit}  @${detail.offset} ${detail.text}`;
}

// Extracted so `capture` can run the same whole-design gap check as `unpack` (P2).
function reportCoverage(dir, template, logic) {
  const units = coverageUnits(template, logic);
  const details = unresolvedSetStateDetails(logic);
  // No inventory yet means nothing is covered; that gap is the work list for inventory authoring.
  const { uncovered, stale } = checkCoverage(units, loadInventory(dir) ?? { states: [], exclusions: [] });
  for (const unit of uncovered) console.log(uncoveredLine(unit, details));
  for (const unit of stale) console.log(`stale exclusion ${unit}`);
  const passed = !uncovered.length && !stale.length;
  if (!passed) console.log(`coverage FAIL: ${uncovered.length} uncovered, ${stale.length} stale`);
  return { passed, units };
}

function unpack() {
  const bundle = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--design');
  if (!bundle) usage(USAGE);
  const { dir } = designProfile();
  // Data classification: design source (template/logic markup from the design tool), not customer
  // data; the only excerpt ever logged is the capped N-4 setState call text below.
  let bytes;
  try {
    bytes = readFileSync(bundle);
  } catch (err) {
    throw new Error(`cannot read bundle ${bundle}`, { cause: err });
  }
  const unpacked = unpackBundle(bytes.toString('utf8'));
  // Everything that can throw (a malformed template/logic payload or an invalid inventory.json)
  // runs before any write, so one typo in inventory.json never leaves a populated `unpacked/`
  // behind that a retry would then refuse to write into (I-1).
  const { passed, units } = reportCoverage(dir, unpacked.template, unpacked.logic);
  writeUnpacked(path.join(dir, 'unpacked'), unpacked);
  const stamp = versionStamp(bytes, path.resolve(bundle));
  writeFileSync(path.join(dir, 'version.json'), `${JSON.stringify(stamp, null, 2)}\n`);
  console.log(`unpacked ${stamp.version}: ${unpacked.resources.length} resources, ${units.length} coverage units`);
  if (!passed) process.exitCode = 1;
}

async function capture() {
  const { dir } = designProfile();
  const { version } = readVersion(dir);
  const inventory = loadInventory(dir) ?? { states: [], exclusions: [] };
  const raw = flag(args, '--only', USAGE);
  const only = raw ? raw.split(',') : null;
  const known = new Set(inventory.states.map((s) => s.id));
  const unknown = (only ?? []).filter((id) => !known.has(id));
  if (unknown.length) usage(`unknown state id(s): ${unknown.join(', ')}; add them to inventory.json first`);
  // Plan 2 P2: per-screen inventory means a whole-design coverage check can only pass once every
  // screen is authored, so the on-demand path skips it.
  let covered = true;
  if (!only) ({ passed: covered } = reportCoverage(dir, readFileSync(path.join(dir, 'unpacked', 'template.html'), 'utf8'), readFileSync(path.join(dir, 'unpacked', 'logic.js'), 'utf8')));
  const { captured, unreachable } = await captureAll({ dir, version, inventory, only });
  for (const name of captured) console.log(`captured ${name}`);
  for (const u of unreachable) console.log(`unreachable ${u.id}@${u.viewport.width}x${u.viewport.height}: ${u.message}`);
  if (!covered || unreachable.length) process.exitCode = 1;
}

// Data classification: the task file's deviation lines can quote app text (a dump key), which may
// be PHI; it lives only in the gitignored task file and this command's own stdout/exit code.
async function fidelity(taskFile, state) {
  if (!taskFile || !state) usage(USAGE);
  const { fields } = parseTask(readFileSync(taskFile, 'utf8'));
  if (!(fields.states ?? []).includes(state)) throw inputError(`state ${state} is not among task ${fields.id}'s states: ${(fields.states ?? []).join(', ') || '(none)'}`);
  const { dir, appUrl } = designProfile();
  if (!appUrl) throw inputError(`repo profile for ${taskFile} has no appUrl; add one to config/repos.json`);
  const { version } = readVersion(dir);
  const inventory = loadInventory(dir) ?? { states: [], exclusions: [] };
  const entry = inventory.states.find((s) => s.id === state);
  if (!entry) throw inputError(`state ${state} has no inventory entry`);
  const specJson = specPath(dir, version, state, GATE_VIEWPORT, 'json');
  if (!existsSync(specJson)) throw inputError(`state ${state} has no captured spec in version ${version}; run design.mjs capture --only ${state}`);
  try {
    // M5: a dev server that accepts the connection and then hangs would otherwise block this
    // step until the gate's 15-minute STEP_TIMEOUT_MS instead of failing fast as unreachable.
    // redirect: 'manual' stops fetch from following a fast 3xx into a slow-rendering target, which
    // would otherwise attribute the target's render time to this probe and trip the 5s timeout.
    await fetch(appUrl, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
  } catch (cause) {
    const unreachable = new Error(`app not reachable at ${appUrl}: start the app per CLAUDE.md stage 4 (its profile's appStart command, from the worktree)`, { cause });
    unreachable.code = 'EINPUT';
    throw unreachable;
  }
  const recipe = readJson(path.join(dir, 'app-recipes.json'), {})[state];
  const threshold = readJson(path.join(dir, 'config.json'), {}).threshold ?? 0.001;
  const browser = await chromium.launch();
  let messages;
  let pixel;
  try {
    const page = await browser.newPage();
    try {
      ({ messages, pixel } = await compareState({ page, dir, version, state: entry, appUrl, recipe, threshold }));
    } catch (err) {
      // A step, target or hover failure is UNREACHABLE (the app never reached the state),
      // distinct from a reachable state whose style, hover or pixel channels simply disagree.
      if (err.code === 'EUNREACHABLE') {
        console.log(`fidelity ${state}: FAIL (unreachable)`);
        printError(err);
        return 1;
      }
      throw err;
    }
  } finally {
    await browser.close();
  }
  const diffDir = path.join(FIDELITY_DIR, fields.id);
  mkdirSync(diffDir, { recursive: true });
  writeFileSync(path.join(diffDir, `${state}.diff.png`), pixel.diffPng);
  const app = resolveApp();
  const { failures, deviated } = applyDeviations(messages, deviationsFor(fields.deviations, state), loadBoard(app.boardPath), app.approvedBy);
  console.log(`fidelity ${state}: ${failures.length ? 'FAIL' : 'PASS'} (${messages.length} messages, ${deviated.length} deviated, pixel ${(pixel.ratio * 100).toFixed(2)}%)`);
  for (const m of deviated) console.log(`deviated ${m}`);
  for (const f of failures) console.log(f);
  return failures.length ? 1 : 0;
}

// Data classification: design source on both sides (template/logic markup read from each version's
// unpacked/ folder), not customer data.
function readUnpacked(dir, file) {
  const p = path.join(dir, 'unpacked', file);
  try {
    return readFileSync(p, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${p}`, { cause: err });
  }
}

function diff() {
  const prevArg = flag(args, '--prev', USAGE);
  if (!prevArg) usage(USAGE);
  const prevDir = path.resolve(prevArg);
  const { dir } = designProfile();
  const prevUnits = coverageUnits(readUnpacked(prevDir, 'template.html'), readUnpacked(prevDir, 'logic.js'));
  const nextUnits = coverageUnits(readUnpacked(dir, 'template.html'), readUnpacked(dir, 'logic.js'));
  const { version: prev } = readVersion(prevDir);
  const { version: next } = readVersion(dir);
  const md = diffVersions({ dir, prev, next, prevUnits, nextUnits });
  const outPath = path.join(dir, 'design-updates', `${next}.md`);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${md}\n`);
  // Reuses diffVersions's own section headers for the summary counts instead of recomputing them.
  const count = (title) => Number(md.match(new RegExp(`## ${title} \\((\\d+)\\)`))[1]);
  console.log(`wrote ${outPath}: ${count('Added states')} added, ${count('Removed states')} removed, ${count('Changed states')} changed states; ${count('Coverage units added')} units added, ${count('Coverage units removed')} removed`);
}

try {
  if (command === 'unpack') unpack();
  else if (command === 'capture') await capture();
  else if (command === 'fidelity') process.exitCode = await fidelity(args[0], args[1]);
  else if (command === 'diff') diff();
  else usage(USAGE);
} catch (err) {
  printError(err);
  process.exit(err.code === 'EINPUT' ? 2 : 1);
}
