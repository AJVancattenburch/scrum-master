import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { captureState, compareRegion } from './pixel-diff.mjs';
import { readJson } from './read-json.mjs';
import { diffDumps, diffHovers, normalizeValue } from './style-diff.mjs';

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
  if (!Array.isArray(s.covers) || !s.covers.every((u) => typeof u === 'string')) throw invalid(where, 'covers must be an array of strings');
}

// readJson's fallback value doubles as a valid JSON value (a literal `null` in
// inventory.json), so "file absent" needs its own sentinel distinct from `null`.
const ABSENT = Symbol('absent');

export function loadInventory(dir) {
  const file = path.join(dir, 'inventory.json');
  let inventory;
  try {
    inventory = readJson(file, ABSENT);
  } catch (err) {
    // readJson rethrows both parse failures (SyntaxError) and read failures (fs errors)
    // undifferentiated; only the former is "not valid JSON".
    const reason = err instanceof SyntaxError ? 'is not valid JSON' : 'could not be read';
    throw new Error(`inventory ${file} ${reason}`, { cause: err });
  }
  if (inventory === ABSENT) return null;
  const { states, exclusions = [] } = inventory ?? {};
  if (!Array.isArray(states)) throw invalid(file, '"states" must be an array');
  if (!Array.isArray(exclusions)) throw invalid(file, '"exclusions" must be an array');
  const seen = new Set();
  states.forEach((s, i) => validateState(s, i, seen));
  exclusions.forEach((e, i) => {
    if (typeof e?.unit !== 'string' || !e.reason) throw invalid(`exclusions[${i}]`, 'needs unit and reason');
  });
  return { states, exclusions };
}

// Units are opaque keys from design-source's coverageUnits; matching is exact so
// `?<sha8>` and `scope.handler` forms never need parsing here.
export function checkCoverage(units, { states, exclusions }) {
  const covered = new Set(states.flatMap((s) => s.covers));
  const excluded = new Set(exclusions.map((e) => e.unit));
  const current = new Set(units);
  return {
    uncovered: units.filter((u) => !covered.has(u) && !excluded.has(u)),
    stale: [...excluded].filter((u) => !current.has(u)).sort(),
  };
}

// R12: 1440x900 is the gate viewport; 1560x940 is the design's own $preview size. No phone viewport.
export const CAPTURE_VIEWPORTS = [{ width: 1440, height: 900 }, { width: 1560, height: 940 }];
export const GATE_VIEWPORT = CAPTURE_VIEWPORTS[0];

const ABSENT_VERSION = Symbol('absent-version');

export function readVersion(dir) {
  const stamp = readJson(path.join(dir, 'version.json'), ABSENT_VERSION);
  if (stamp === ABSENT_VERSION) throw new Error(`no version.json in ${dir}: run design.mjs unpack first`);
  return stamp;
}

export const specPath = (dir, version, id, { width, height }, ext) => path.join(dir, 'states', version, `${id}@${width}x${height}.${ext}`);

function selectStates(inventory, only) {
  if (!only) return inventory.states;
  const byId = new Map(inventory.states.map((s) => [s.id, s]));
  return only.map((id) => {
    if (!byId.has(id)) throw new Error(`unknown state id ${id}`);
    return byId.get(id);
  });
}

// Data classification: design source (the canonical bundle), not customer data; masked elements still
// carry no text because dumpSubtree redacts them.
export async function captureAll({ dir, version, inventory, only, stepTimeoutMs }) {
  const states = selectStates(inventory, only);
  const variant = states.find((s) => s.props);
  if (variant) throw new Error(`${variant.id}: props variants are not supported yet (plan 2 P3)`);
  const url = pathToFileURL(path.join(dir, 'source.html')).href;
  const captured = [];
  const unreachable = [];
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const state of states) {
      for (const viewport of state.viewports ?? CAPTURE_VIEWPORTS) {
        const name = `${state.id}@${viewport.width}x${viewport.height}`;
        let shot;
        try {
          shot = await captureState(page, { url, steps: state.steps, target: state.target, mask: state.mask, timeoutMs: stepTimeoutMs }, viewport, { dump: true, sweep: true });
        } catch (err) {
          // Playwright's call-log messages are multi-line and colorized; only the first line,
          // with escapes stripped, belongs in a one-line `unreachable <id>@<WxH>: <message>` log entry.
          const first = (m) => m.split('\n')[0].replace(/\u001b\[[\d;]*m/g, '');
          unreachable.push({ id: state.id, viewport, message: err.cause ? `${first(err.message)}: ${first(err.cause.message)}` : first(err.message) });
          continue;
        }
        mkdirSync(path.dirname(specPath(dir, version, state.id, viewport, 'png')), { recursive: true });
        writeFileSync(specPath(dir, version, state.id, viewport, 'png'), shot.png);
        writeFileSync(specPath(dir, version, state.id, viewport, 'json'), `${JSON.stringify({ dump: shot.dump, hovers: shot.hovers }, null, 2)}\n`);
        captured.push(name);
      }
    }
  } finally {
    await browser.close();
  }
  return { captured, unreachable };
}

const TRANSPARENT = new Set(['', 'none', '0px', 'normal', normalizeValue('rgba(0, 0, 0, 0)')]);
const clip = (line) => (line.length > 160 ? `${line.slice(0, 157)}...` : line);

// Data classification: design copy only (spec files are captured from the design bundle); masked
// elements have no text, so nothing here can carry app or patient text.
export function stateDigest({ dump }) {
  const els = dump.elements;
  const distinct = (pick) => [...new Set(els.flatMap(pick).map(normalizeValue).filter((v) => !TRANSPARENT.has(v)))];
  const { width, height } = dump.root.box;
  const lines = [
    `root ${Math.round(width)}x${Math.round(height)}`,
    `colors: ${distinct((e) => [e.props.color, e.props['background-color'], e.props['border-top-color']]).join(' ')}`,
    `type: ${[...new Set(els.filter((e) => e.text).map((e) => `${normalizeValue(e.props['font-size'])}/${e.props['font-weight']}`))].join(' ')}`,
    `radii: ${distinct((e) => [e.props['border-top-left-radius']]).join(' ')}`,
    `padding: ${distinct((e) => ['top', 'right', 'bottom', 'left'].map((s) => e.props[`padding-${s}`])).join(' ')}`,
    `copy: ${els.filter((e) => !e.masked && e.text).map((e) => `"${e.text}"`).join(', ')}`,
  ];
  return lines.filter((l) => !/: $/.test(l)).map(clip);
}

// Data classification: the app side runs in fixture mode, but its dump still carries app text that
// may be PHI; messages go only to the gate's local log, never into a committed file.
export async function compareState({ page, dir, version, state, appUrl, recipe, threshold }) {
  const design = readJson(specPath(dir, version, state.id, GATE_VIEWPORT, 'json'));
  const designPng = readFileSync(specPath(dir, version, state.id, GATE_VIEWPORT, 'png'));
  const side = { url: new URL(recipe?.route ?? state.route, appUrl).href, steps: recipe?.steps ?? state.steps, target: recipe?.target ?? state.target, mask: recipe?.mask ?? state.mask };
  const app = await captureState(page, side, GATE_VIEWPORT, { dump: true, sweep: true });
  const pixel = compareRegion(designPng, app.png, { threshold });
  const messages = [...diffDumps(design.dump, app.dump), ...diffHovers(design.hovers, app.hovers)];
  if (!pixel.pass) messages.push('pixel');
  return { messages, pixel };
}

const specFiles = (dir, v) => (existsSync(path.join(dir, 'states', v)) ? readdirSync(path.join(dir, 'states', v)).filter((f) => f.endsWith('.json')).sort() : []);
const section = (title, items) => [`## ${title} (${items.length})`, ...items, ''];

// Data classification: design source on both sides (each version's states are captured from its bundle);
// messages quote design copy only, and masked elements carry no text.
export function diffVersions({ dir, prev, next, prevUnits, nextUnits }) {
  const a = specFiles(dir, prev);
  const b = specFiles(dir, next);
  const name = (f) => f.replace(/\.json$/, '');
  const read = (v, f) => readJson(path.join(dir, 'states', v, f));
  const changed = [];
  for (const f of b.filter((x) => a.includes(x))) {
    const [p, n] = [read(prev, f), read(next, f)];
    const messages = [...diffDumps(p.dump, n.dump), ...diffHovers(p.hovers, n.hovers)];
    if (messages.length) changed.push(`- ${name(f)}`, ...messages.map((m) => `  - ${m}`));
  }
  const changedCount = changed.filter((l) => l.startsWith('- ')).length;
  return [
    `# Design update ${next} (from ${prev})`, '',
    `Messages read design=${prev} app=${next}.`, '',
    ...section('Added states', b.filter((f) => !a.includes(f)).map((f) => `- ${name(f)}`)),
    ...section('Removed states', a.filter((f) => !b.includes(f)).map((f) => `- ${name(f)}`)),
    `## Changed states (${changedCount})`, ...changed, '',
    ...section('Coverage units added', nextUnits.filter((u) => !prevUnits.includes(u)).map((u) => `- ${u}`)),
    ...section('Coverage units removed', prevUnits.filter((u) => !nextUnits.includes(u)).map((u) => `- ${u}`)),
  ].join('\n');
}
