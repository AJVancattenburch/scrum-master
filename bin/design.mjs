#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCoverage, loadInventory } from '../lib/design-capture.mjs';
import { coverageUnits, unpackBundle, unresolvedSetStateDetails, versionStamp, writeUnpacked } from '../lib/design-source.mjs';
import { loadProfiles } from '../lib/repo-profile.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: design.mjs unpack <bundle> [--design <dir>]';
const [command, ...args] = process.argv.slice(2);

function designDir() {
  // A bare `--design` with no value would otherwise fall through to the single-profile default
  // (artifacts/monitiv), silently writing into a path the flag's presence says to avoid.
  const explicit = flag(args, '--design', USAGE);
  if (explicit) return path.resolve(explicit);
  const dirs = Object.values(loadProfiles()).map((p) => p.design).filter(Boolean);
  if (dirs.length !== 1) throw new Error(`expected exactly one repo profile with a "design" key in config/repos.json, found ${dirs.length}`);
  return path.resolve(root, dirs[0]);
}

function uncoveredLine(unit, details) {
  const detail = details.get(unit);
  if (!detail) return `uncovered ${unit}`;
  return `uncovered ${unit}  @${detail.offset} ${detail.text}`;
}

function unpack() {
  const bundle = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--design');
  if (!bundle) usage(USAGE);
  const dir = designDir();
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
  const units = coverageUnits(unpacked.template, unpacked.logic);
  const details = unresolvedSetStateDetails(unpacked.logic);
  // No inventory yet means nothing is covered; that gap is the work list for inventory authoring.
  const { uncovered, stale } = checkCoverage(units, loadInventory(dir) ?? { states: [], exclusions: [] });
  writeUnpacked(path.join(dir, 'unpacked'), unpacked);
  const stamp = versionStamp(bytes, path.resolve(bundle));
  writeFileSync(path.join(dir, 'version.json'), `${JSON.stringify(stamp, null, 2)}\n`);
  console.log(`unpacked ${stamp.version}: ${unpacked.resources.length} resources, ${units.length} coverage units`);
  for (const unit of uncovered) console.log(uncoveredLine(unit, details));
  for (const unit of stale) console.log(`stale exclusion ${unit}`);
  if (uncovered.length || stale.length) {
    console.log(`coverage FAIL: ${uncovered.length} uncovered, ${stale.length} stale`);
    process.exitCode = 1;
  }
}

try {
  if (command === 'unpack') unpack();
  else usage(USAGE);
} catch (err) {
  printError(err);
  process.exit(1);
}
