import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { CAPTURE_VIEWPORTS, captureAll, checkCoverage, compareState, loadInventory, readVersion, specPath, stateDigest } from '../lib/design-capture.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const state = (extra = {}) => ({ id: 'modal.notes', kind: 'modal', route: '/', steps: [], target: '.modal', covers: ['state:modalOpen'], ...extra });
function inventoryDir(t, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (value !== undefined) writeFileSync(path.join(dir, 'inventory.json'), typeof value === 'string' ? value : JSON.stringify(value));
  return dir;
}

test('loadInventory returns null without a file and the entries with one', (t) => {
  assert.equal(loadInventory(inventoryDir(t)), null);
  assert.deepEqual(loadInventory(inventoryDir(t, { states: [state()] })), { states: [state()], exclusions: [] });
});

test('loadInventory names the entry and field that are invalid', (t) => {
  const bad = [
    [{ states: [state({ id: 'Notes' })] }, /states\[0\] \(Notes\): id must be dotted lowercase/],
    [{ states: [state(), state()] }, /states\[1\] \(modal\.notes\): duplicate id/],
    [{ states: [state({ kind: 'page' })] }, /kind must be one of screen, modal/],
    [{ states: [state({ target: '' })] }, /target must be a selector/],
    [{ states: [state({ covers: 'x' })] }, /covers must be an array/],
    [{ states: [state({ covers: [1] })] }, /covers must be an array of strings/],
    [{ states: [], exclusions: [{ unit: 'state:x' }] }, /exclusions\[0\]: needs unit and reason/],
    [{}, /"states" must be an array/],
    [{ states: [state({ id: 'Modal.notes' })] }, /id must be dotted lowercase/],   // kills uppercase and the ^ anchor
    [{ states: [state({ id: 'modal.notes!' })] }, /id must be dotted lowercase/],  // kills the $ anchor
    [{ states: [state({ route: 1 })] }, /route must be a string/],
    [{ states: [state({ steps: 'x' })] }, /steps must be an array/],
    [{ states: [state({ target: 1 })] }, /target must be a selector/],
    [{ states: [], exclusions: [{ reason: 'r' }] }, /exclusions\[0\]: needs unit and reason/],
    [{ states: [], exclusions: {} }, /"exclusions" must be an array/],
    [null, /"states" must be an array/],
  ];
  for (const [value, re] of bad) assert.throws(() => loadInventory(inventoryDir(t, value)), re);
  assert.throws(() => loadInventory(inventoryDir(t, '{')), (err) => /is not valid JSON$/.test(err.message) && err.cause instanceof SyntaxError);
});

test('loadInventory reports a read failure distinctly from a parse failure', (t) => {
  const dir = inventoryDir(t);
  // inventory.json as a directory triggers EISDIR, not a SyntaxError; the message must say so.
  mkdirSync(path.join(dir, 'inventory.json'));
  assert.throws(
    () => loadInventory(dir),
    (err) => /could not be read$/.test(err.message) && !(err.cause instanceof SyntaxError),
  );
});

test('checkCoverage reports uncovered units and stale exclusions', () => {
  const inventory = { states: [state()], exclusions: [{ unit: 'hover:gone', reason: 'removed' }, { unit: 'state:debug', reason: 'dev only' }] };
  assert.deepEqual(checkCoverage(['state:modalOpen', 'state:debug', 'state:view'], inventory), { uncovered: ['state:view'], stale: ['hover:gone'] });
});

test('checkCoverage sorts stale exclusions regardless of inventory order', () => {
  const inventory = { states: [state()], exclusions: [{ unit: 'state:z', reason: 'r' }, { unit: 'state:a', reason: 'r' }] };
  assert.deepEqual(checkCoverage([], inventory).stale, ['state:a', 'state:z']);
});

test('checkCoverage treats unnameable setState and scoped hover units as opaque strings', () => {
  const inventory = { states: [state({ covers: ['state:modalOpen', 'hover:r.onEnter'] })], exclusions: [{ unit: 'state:?abcd1234', reason: 'dev only' }] };
  assert.deepEqual(
    checkCoverage(['state:?abcd1234', 'hover:r.onEnter', 'state:?deadbeef'], inventory),
    { uncovered: ['state:?deadbeef'], stale: [] },
  );
});

const STATES = fileURLToPath(new URL('./fixtures/states.html', import.meta.url));
const modal = { id: 'modal.notes', kind: 'modal', route: '/', steps: [{ action: 'click', selector: '#open' }], target: '#modal', mask: ['#note'], covers: [] };
function designDir(t) {
  const dir = tempDir(t, 'capture-');
  copyFileSync(STATES, path.join(dir, 'source.html'));
  writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version: 'v1' }));
  return dir;
}

test('readVersion names the missing file', (t) => {
  assert.throws(() => readVersion(tempDir(t, 'nover-')), /no version.json in .*: run design.mjs unpack first/);
});

test('captureAll writes a png and a {dump, hovers} json per capture viewport, masked text never written', async (t) => {
  const dir = designDir(t);
  const { captured, unreachable } = await captureAll({ dir, version: 'v1', inventory: { states: [modal] }, only: null });
  assert.deepEqual(unreachable, []);
  assert.deepEqual(captured, ['modal.notes@1440x900', 'modal.notes@1560x940']);
  for (const vp of CAPTURE_VIEWPORTS) {
    assert.ok(existsSync(specPath(dir, 'v1', 'modal.notes', vp, 'png')));
    const spec = JSON.parse(readFileSync(specPath(dir, 'v1', 'modal.notes', vp, 'json'), 'utf8'));
    assert.ok(spec.dump.elements.length > 0);
    assert.ok(spec.hovers.some((h) => h.key.includes('Hover me')));
    assert.doesNotMatch(JSON.stringify(spec), /Patient text/);
  }
});

test('captureAll honors only, and reports a failing step as unreachable with its index', async (t) => {
  const dir = designDir(t);
  const broken = { ...modal, id: 'modal.broken', steps: [{ action: 'click', selector: '#open' }, { action: 'waitFor', selector: '#nope', state: 'visible' }] };
  const inventory = { states: [modal, broken] };
  const { captured, unreachable } = await captureAll({ dir, version: 'v1', inventory, only: ['modal.broken'], stepTimeoutMs: 500 });
  assert.deepEqual(captured, []);
  assert.equal(unreachable.length, 2);
  assert.match(unreachable[0].message, /^step 1 \(waitFor #nope\) failed/);
  assert.doesNotMatch(unreachable[0].message, /\n|\u001b/);
});

test('captureAll refuses props variants and unknown only ids', async (t) => {
  const dir = designDir(t);
  await assert.rejects(captureAll({ dir, version: 'v1', inventory: { states: [{ ...modal, props: { density: 'Dense' } }] }, only: null }), /modal.notes: props variants are not supported yet/);
  await assert.rejects(captureAll({ dir, version: 'v1', inventory: { states: [modal] }, only: ['modal.nope'] }), /unknown state id modal.nope/);
});

test('stateDigest stays within 8 lines and lists root size, colors, type, radii, padding and copy', () => {
  const el = (key, text, props) => ({ key, role: 'p', text, box: { x: 0, y: 0, width: 10, height: 10 }, props, masked: false });
  const spec = { dump: { root: { box: { x: 0, y: 0, width: 200, height: 120 } }, elements: [
    el('h2 Notes', 'Notes', { color: 'rgb(0, 0, 0)', 'background-color': 'rgba(0, 0, 0, 0)', 'font-size': '20px', 'font-weight': '700', 'border-top-left-radius': '4px', 'padding-top': '16px' }),
    { ...el('p [masked]', '', { color: 'rgb(1, 2, 3)' }), masked: true },
  ] }, hovers: [] };
  const lines = stateDigest(spec);
  assert.ok(lines.length <= 8);
  assert.equal(lines[0], 'root 200x120');
  assert.ok(lines.some((l) => l.startsWith('colors:') && l.includes('rgba(0, 0, 0, 1)')));
  assert.ok(lines.includes('type: 20px/700'));
  assert.ok(lines.includes('radii: 4px'));
  assert.ok(lines.includes('padding: 16px'));
  assert.ok(lines.includes('copy: "Notes"'));
});

async function compareFixture(t, appHtml) {
  const dir = designDir(t);
  await captureAll({ dir, version: 'v1', inventory: { states: [modal] }, only: ['modal.notes'] });
  const appFile = path.join(dir, 'app.html');
  writeFileSync(appFile, appHtml);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  // Keeps the no-handler test (which waits out a real timeout) fast. This also caps every
  // goto(networkidle), click, waitFor and hover in the passing fixtures below, which is a flake
  // risk under load (M11), but a per-test timeout isn't worth the extra parameter for now.
  page.setDefaultTimeout(2000);
  // route '' resolves to appUrl itself; a '/' route would escape to file:/// for a file URL.
  return compareState({ page, dir, version: 'v1', state: { ...modal, route: '' }, appUrl: pathToFileURL(appFile).href, recipe: undefined, threshold: 0.001 });
}

test('compareState reports style, hover and pixel differences against the captured spec', async (t) => {
  // #eef -> #efe swaps only blue/green at near-identical luminance, which pixelmatch's perceptual
  // threshold treats as a non-mismatch (ratio 0); #111 is dark enough to fail the pixel check too.
  const changed = readFileSync(STATES, 'utf8').replace('background: #eef', 'background: #111').replace('#hov:hover { background: #c00 }', '#hov:hover { background: #0c0 }');
  const { messages, pixel } = await compareFixture(t, changed);
  const style = messages.filter((m) => / background-color design=.+ app=.+$/.test(m) && !/ hover /.test(m));
  assert.equal(style.length, 1, messages.join('\n'));
  assert.match(style[0], /Notes/);
  const hover = messages.filter((m) => / hover background-color design=.+ app=.+$/.test(m));
  assert.equal(hover.length, 1, messages.join('\n'));
  assert.match(hover[0], /Hover me/);
  assert.ok(messages.includes('pixel'));
  assert.equal(pixel.pass, false);
  assert.equal(messages.length, 3, messages.join('\n'));
});

test('compareState returns no messages when the app matches the design', async (t) => {
  const { messages, pixel } = await compareFixture(t, readFileSync(STATES, 'utf8'));
  assert.deepEqual(messages, []);
  assert.equal(pixel.pass, true);
});

// R-modal: the trigger has no click handler, so #modal never opens. compareState's step loop
// succeeds (the click itself doesn't throw); the wrapped `target.waitFor` after it is what
// actually fails, reported as "target <selector> not visible" (R-target) instead of leaking
// Playwright's own multi-line timeout message.
test('compareState rejects when the modal never opens', async (t) => {
  const noHandler = readFileSync(STATES, 'utf8').replace(' onclick="document.getElementById(\'modal\').classList.add(\'open\')"', '');
  // assert.rejects matches against Error#toString(), which prepends "Error: ", so this can't
  // anchor on ^ (same deviation class as Part 1's Timeout regex).
  await assert.rejects(compareFixture(t, noHandler), /target .+ not visible$/);
});
