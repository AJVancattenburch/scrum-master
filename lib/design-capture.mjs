import path from 'node:path';
import { readJson } from './read-json.mjs';

const KINDS = ['screen', 'modal', 'drawer', 'popover', 'tooltip', 'hover', 'expanded', 'stacked', 'empty', 'error'];
const ID = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const invalid = (where, why) => new Error(`inventory ${where}: ${why}`);

function validateState(s, i, seen) {
  const where = `states[${i}]${s?.id ? ` (${s.id})` : ''}`;
  if (!ID.test(s?.id ?? '')) throw invalid(where, 'id must be dotted lowercase, e.g. modal.clinical-notes');
  if (seen.has(s.id)) throw invalid(where, 'duplicate id');
  seen.add(s.id);
  if (!KINDS.includes(s.kind)) throw invalid(where, `kind must be one of ${KINDS.join(', ')}`);
  if (typeof s.route !== 'string') throw invalid(where, 'route must be a string');
  if (!Array.isArray(s.steps)) throw invalid(where, 'steps must be an array');
  if (typeof s.target !== 'string' || !s.target) throw invalid(where, 'target must be a selector');
  if (!Array.isArray(s.covers)) throw invalid(where, 'covers must be an array');
}

export function loadInventory(dir) {
  const file = path.join(dir, 'inventory.json');
  let inventory;
  try {
    inventory = readJson(file, null);
  } catch (err) {
    throw new Error(`inventory ${file} is not valid JSON`, { cause: err });
  }
  if (inventory === null) return null;
  const { states, exclusions = [] } = inventory;
  if (!Array.isArray(states)) throw invalid(file, '"states" must be an array');
  const seen = new Set();
  states.forEach((s, i) => validateState(s, i, seen));
  exclusions.forEach((e, i) => {
    if (typeof e?.unit !== 'string' || !e.reason) throw invalid(`exclusions[${i}]`, 'needs unit and reason');
  });
  return { states, exclusions };
}

// Coverage units (state:/hover:/focus:) are opaque identifiers produced by
// design-source's coverageUnits; neither loadInventory nor checkCoverage
// interprets their shape (e.g. the `?<sha8>` suffix or `scope.handler` dots).
export function checkCoverage(units, { states, exclusions }) {
  const covered = new Set(states.flatMap((s) => s.covers));
  const excluded = new Set(exclusions.map((e) => e.unit));
  const current = new Set(units);
  return {
    uncovered: units.filter((u) => !covered.has(u) && !excluded.has(u)),
    stale: [...excluded].filter((u) => !current.has(u)).sort(),
  };
}
