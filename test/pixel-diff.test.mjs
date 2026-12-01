import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import { captureState, compareRegion } from '../lib/pixel-diff.mjs';
import { diffDumps } from '../lib/style-diff.mjs';

const fixture = (name) => new URL(`fixtures/${name}`, import.meta.url).href;

function solidPng(width, height, paint = () => [255, 255, 255]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) png.data.set([...paint(i), 255], i * 4);
  return PNG.sync.write(png);
}

// Collected so a single file-level `after` can remove every mkdtemp directory this file
// creates: tempDir runs as a plain helper outside any test's context, so there is no `t` to
// hang a per-test `t.after` off of at the call site.
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VIEW = { width: 400, height: 300 };
const open = { action: 'click', selector: '#open' };
const side = (extra = {}) => ({ url: fixture('states.html'), steps: [open], target: '#modal', ...extra });

async function withPage(fn) {
  const browser = await chromium.launch();
  try {
    return await fn(await browser.newPage());
  } finally {
    await browser.close();
  }
}

after(async () => {
  const errors = [];
  for (const dir of tempDirs) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `failed to remove ${errors.length} temp dir(s)`);
});

test('compareRegion diffs the overlap and reports a size mismatch', () => {
  // Black pixel at (5,5) sits in the 10x10 overlap; the one at (5,11) sits in b's extra two
  // rows, which a crop must discard. Solid white on both would pass however the crop is done.
  // The mismatch lives on one row only, so a crop reading from the wrong origin (same count,
  // same 10x10 size) still moves the red pixel to a different row — catching an off-by-one
  // crop origin that count and dimension assertions alone would miss.
  const paintB = (i) => (i === 55 || i === 115 ? [0, 0, 0] : [255, 255, 255]);
  const result = compareRegion(solidPng(10, 10), solidPng(10, 12, paintB), { threshold: 0 });
  assert.equal(result.mismatched, 1);
  assert.equal(result.ratio, 0.01);
  const diff = PNG.sync.read(result.diffPng);
  assert.equal(diff.width, 10);
  assert.equal(diff.height, 10);
  const pixelAt = (x, y) => Array.from(diff.data.subarray((y * diff.width + x) * 4, (y * diff.width + x) * 4 + 4));
  assert.deepEqual(pixelAt(5, 5), [255, 0, 0, 255]);
  assert.notDeepEqual(pixelAt(5, 4), [255, 0, 0, 255]);
  assert.deepEqual(result.sizeMismatch, { a: { width: 10, height: 10 }, b: { width: 10, height: 12 } });
});

test('compareRegion reports no size mismatch for equal sizes', () => {
  assert.equal(compareRegion(solidPng(4, 4), solidPng(4, 4), { threshold: 0 }).sizeMismatch, null);
});

test('captureState replays steps and screenshots the target element', () => withPage(async (page) => {
  const { png } = await captureState(page, side(), VIEW);
  assert.equal(PNG.sync.read(png).width, 234);
}));

test('captureState accepts role and name instead of a selector', () => withPage(async (page) => {
  const { png } = await captureState(page, side({ steps: [{ action: 'click', role: 'button', name: 'Open' }] }), VIEW);
  assert.equal(PNG.sync.read(png).width, 234);
}));

test('captureState runs fill, press and waitFor', () => withPage(async (page) => {
  const { png: plain } = await captureState(page, side(), VIEW);
  const { png: filled } = await captureState(page, side({ steps: [open, { action: 'waitFor', selector: '#modal' }, { action: 'fill', selector: '#q', value: 'abc' }, { action: 'press', selector: '#q', value: 'End' }] }), VIEW);
  assert.equal(compareRegion(plain, filled, { threshold: 0 }).pass, false);
}));

test('captureState masks selectors', () => withPage(async (page) => {
  const { png: plain } = await captureState(page, side(), VIEW);
  const { png: masked } = await captureState(page, side({ mask: ['#note'] }), VIEW);
  assert.equal(compareRegion(plain, masked, { threshold: 0 }).pass, false);
}));

test('captureState rejects an unknown action, naming the step index and locator', () => withPage(async (page) => {
  await assert.rejects(
    captureState(page, side({ steps: [{ action: 'drag', selector: '#open' }] }), VIEW),
    (err) => /^Error: step 0 \(drag #open\) failed$/.test(String(err)) && /unknown step action: drag/.test(err.cause.message),
  );
}));

test('hover and focus steps change the captured state', () => withPage(async (page) => {
  const { png: plain } = await captureState(page, side(), VIEW);
  const { png: hovered } = await captureState(page, side({ steps: [open, { action: 'hover', selector: '#hov' }] }), VIEW);
  const { png: focused } = await captureState(page, side({ steps: [open, { action: 'focus', selector: '#q' }] }), VIEW);
  assert.equal(compareRegion(plain, hovered, { threshold: 0 }).pass, false);
  assert.equal(compareRegion(plain, focused, { threshold: 0 }).pass, false);
}));

test('captureState dumps the target subtree with masked text removed', () => withPage(async (page) => {
  const { png, dump } = await captureState(page, side({ mask: ['#note'] }), VIEW, { dump: true });
  assert.equal(PNG.sync.read(png).width, 234);
  assert.deepEqual(dump.root.box.width, 234);
  const keys = dump.elements.map((e) => e.key);
  for (const key of ['dialog Notes', 'h2 Notes', 'p [masked]', 'input Search', 'span Hover me']) assert.ok(keys.includes(key), key);
  assert.ok(!JSON.stringify(dump).includes('Patient'));
}));

test('an empty role attribute falls back to the tag name instead of producing a role-less key (Minor 6)', () => withPage(async (page) => {
  const original = readFileSync(new URL('fixtures/states.html', import.meta.url), 'utf8');
  const emptyRolePath = path.join(tempDir('states-empty-role-'), 'states.html');
  writeFileSync(emptyRolePath, original.replace('<span id="hov">', '<span id="hov" role="">'));
  const { dump } = await captureState(page, side({ url: `file://${emptyRolePath}` }), VIEW, { dump: true });
  const hov = dump.elements.find((e) => e.text === 'Hover me');
  assert.equal(hov.role, 'span');
  assert.equal(hov.key, 'span Hover me');
}));

test('captureState sweep records hover deltas by dump key', () => withPage(async (page) => {
  const { hovers } = await captureState(page, side(), VIEW, { dump: true, sweep: true });
  assert.deepEqual(hovers, [{ key: 'span Hover me', delta: { 'background-color': ['rgb(255, 255, 255)', 'rgb(204, 0, 0)'] } }]);
}));

test('captureState sweep ignores a running transition: the hover delta is still reported (C12)', () => withPage(async (page) => {
  // A long transition stands in for the real app's `transition: background .1s ease-out`
  // (T83-c12 Source): without disabling it, the "after" read lands mid-transition and the
  // delta is missed or truncated, same symptom either way.
  const original = readFileSync(new URL('fixtures/states.html', import.meta.url), 'utf8');
  const transitionPath = path.join(tempDir('states-transition-'), 'states.html');
  writeFileSync(transitionPath, original.replace('#hov { cursor: pointer; background: #fff; color: #000 }', '#hov { cursor: pointer; background: #fff; color: #000; transition: background 2s }'));
  const { hovers } = await captureState(page, side({ url: `file://${transitionPath}` }), VIEW, { dump: true, sweep: true });
  assert.deepEqual(hovers, [{ key: 'span Hover me', delta: { 'background-color': ['rgb(255, 255, 255)', 'rgb(204, 0, 0)'] } }]);
}));

test('captureState without options returns only the png', () => withPage(async (page) => {
  const result = await captureState(page, side(), VIEW);
  assert.deepEqual([result.dump, result.hovers], [null, null]);
}));

test('captureState boxes are root-relative: they survive the root itself moving', () => withPage(async (page) => {
  // body's padding shifts #modal (the dump root) on the page, but not any child's position
  // relative to #modal, so this is the one scenario that would catch a regression back to
  // viewport-relative boxes (spec:141) without disturbing any other assertion in this file.
  const original = readFileSync(new URL('fixtures/states.html', import.meta.url), 'utf8');
  const shiftedPath = path.join(tempDir('states-shifted-'), 'states.html');
  writeFileSync(shiftedPath, original.replace('padding: 20px', 'padding: 60px'));
  const { dump: base } = await captureState(page, side(), VIEW, { dump: true });
  const { dump: shifted } = await captureState(page, side({ url: `file://${shiftedPath}` }), VIEW, { dump: true });
  assert.notEqual(base.root.box.y, shifted.root.box.y);
  assert.deepEqual(base.elements.map((e) => e.box), shifted.elements.map((e) => e.box));
  assert.ok(!diffDumps(base, shifted).some((m) => m.includes(' box ') && !m.startsWith('root box ')));
}));

test('dumps of design and app differ by exactly the changed property', () => withPage(async (page) => {
  // Derived at test time (à la states-shifted above) rather than kept as a near-duplicate
  // fixture file that would silently drift from states.html (Minor 3).
  const original = readFileSync(new URL('fixtures/states.html', import.meta.url), 'utf8');
  const appPath = path.join(tempDir('states-app-'), 'states.html');
  writeFileSync(appPath, original.replace('#eef', '#eff'));
  const { dump: design } = await captureState(page, side(), VIEW, { dump: true });
  const { dump: app } = await captureState(page, side({ url: `file://${appPath}` }), VIEW, { dump: true });
  assert.deepEqual(diffDumps(design, app), ['dialog Notes background-color design=rgba(238, 238, 255, 1) app=rgba(238, 255, 255, 1)']);
}));
test('a bare sc-interp wrapper records its styled parent; placeholders and styled spans do not', () => withPage(async (page) => {
  const original = readFileSync(new URL('fixtures/states.html', import.meta.url), 'utf8');
  const interpPath = path.join(tempDir('states-interp-'), 'states.html');
  writeFileSync(interpPath, original.replace('<span id="hov">Hover me</span>', [
    '<span style="display: block; padding: 0 8px; background: #eee">Count <span class="sc-interp">3</span></span>',
    '<span class="sc-interp sc-missing">x</span>',
    '<span class="sc-interp" style="color: red">y</span>',
    '<button style="width: 28px; height: 28px"><span style="display: block; width: 12px; height: 12px; background: #c00"></span></button>',
    '<button style="width: 28px; height: 28px" class="i"></button><style>.i::before { content: "+" }</style>',
  ].join('')));
  const { dump } = await captureState(page, side({ url: `file://${interpPath}` }), VIEW, { dump: true });
  const find = (key) => dump.elements.find((e) => e.key === key);
  const { interp } = find('span 3');
  assert.deepEqual([interp.parent, interp.role, interp.text, interp.box.width, interp.props['padding-left']], [dump.elements.indexOf(find('span Count')), 'span', 'Count 3', 200, '8px']);
  assert.deepEqual([find('span x').interp, find('span y').interp], [undefined, undefined]);
  assert.deepEqual(dump.elements.filter((e) => e.textless).map((e) => e.key), ['dialog Notes', 'button', 'span']);
  assert.deepEqual([find('input Search').textless, find('span Count').textless], [false, false]);
}));
