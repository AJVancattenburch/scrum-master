#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureAll, checkCoverage, loadInventory, readVersion } from '../lib/design-capture.mjs';
import { coverageUnits, unpackBundle, unresolvedSetStateDetails, versionStamp, writeUnpacked } from '../lib/design-source.mjs';
import { loadProfiles } from '../lib/repo-profile.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: design.mjs unpack <bundle> [--design <dir>] | design.mjs capture [--only <id,id>] [--design <dir>]';
const [command, ...args] = process.argv.slice(2);

// A bare `--design` with no value would otherwise fall through to the single-profile default
// (artifacts/monitiv), silently writing into a path the flag's presence says to avoid.
function designProfile() {
  const explicit = flag(args, '--design', USAGE);
  if (explicit) return { dir: path.resolve(explicit), appUrl: flag(args, '--app-url', USAGE) };
  const profiles = Object.values(loadProfiles()).filter((p) => p.design);
  if (profiles.length !== 1) throw new Error(`expected exactly one repo profile with a "design" key in config/repos.json, found ${profiles.length}`);
  const [profile] = profiles;
  return { dir: path.resolve(root, profile.design), appUrl: profile.appUrl };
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
  return passed;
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
  const covered = reportCoverage(dir, unpacked.template, unpacked.logic);
  writeUnpacked(path.join(dir, 'unpacked'), unpacked);
  const stamp = versionStamp(bytes, path.resolve(bundle));
  writeFileSync(path.join(dir, 'version.json'), `${JSON.stringify(stamp, null, 2)}\n`);
  const units = coverageUnits(unpacked.template, unpacked.logic);
  console.log(`unpacked ${stamp.version}: ${unpacked.resources.length} resources, ${units.length} coverage units`);
  if (!covered) process.exitCode = 1;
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
  if (!only) covered = reportCoverage(dir, readFileSync(path.join(dir, 'unpacked', 'template.html'), 'utf8'), readFileSync(path.join(dir, 'unpacked', 'logic.js'), 'utf8'));
  const { captured, unreachable } = await captureAll({ dir, version, inventory, only });
  for (const name of captured) console.log(`captured ${name}`);
  for (const u of unreachable) console.log(`unreachable ${u.id}@${u.viewport.width}x${u.viewport.height}: ${u.message}`);
  if (!covered || unreachable.length) process.exitCode = 1;
}

try {
  if (command === 'unpack') unpack();
  else if (command === 'capture') await capture();
  else usage(USAGE);
} catch (err) {
  printError(err);
  process.exit(1);
}
