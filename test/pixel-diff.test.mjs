import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import { captureState, comparePngs, compareRegion, runDiff, runSpecDiff } from '../lib/pixel-diff.mjs';
import { diffDumps } from '../lib/style-diff.mjs';

const fixture = (name) => new URL(`fixtures/${name}`, import.meta.url).href;

function solidPng(width, height, paint = () => [255, 255, 255]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) png.data.set([...paint(i), 255], i * 4);
  return PNG.sync.write(png);
}

// Collected so a single file-level `after` can remove every mkdtemp directory this file
// creates: featureDir/tempDir run as plain helpers outside any test's context, so there is
// no `t` to hang a per-test `t.after` off of at the call site.
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function featureDir({ link = fixture('artifact.html'), config } = {}) {
  const dir = tempDir('pixel-diff-');
  writeFileSync(path.join(dir, 'link.txt'), `${link}\n`);
  if (config) writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}

const small = { viewports: [{ width: 400, height: 300 }], threshold: 0.001 };

const VIEW = small.viewports[0];
const open = { action: 'click', selector: '#open' };
const side = (extra = {}) => ({ url: fixture('states.html'), steps: [open], shot: '#modal', ...extra });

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

test('comparePngs passes identical images', () => {
  const result = comparePngs(solidPng(10, 10), solidPng(10, 10), { threshold: 0 });
  assert.equal(result.mismatched, 0);
  assert.equal(result.pass, true);
  assert.equal(PNG.sync.read(result.diffPng).width, 10);
});

test('comparePngs counts differing pixels against the threshold', () => {
  const result = comparePngs(solidPng(10, 10), solidPng(10, 10, (i) => (i < 5 ? [0, 0, 0] : [255, 255, 255])), { threshold: 0.01 });
  assert.equal(result.mismatched, 5);
  assert.equal(result.ratio, 0.05);
  assert.equal(result.pass, false);
});

test('comparePngs rejects a size mismatch', () => {
  assert.throws(() => comparePngs(solidPng(10, 10), solidPng(10, 12), { threshold: 1 }), /^Error: size mismatch 10x10 vs 10x12$/);
});

test('runDiff passes the iframe content against itself and writes default-viewport baselines', async () => {
  const dir = featureDir();
  const results = await runDiff({ featureDir: dir, localUrl: fixture('inner.html') });
  assert.deepEqual(results.map(({ viewport, pass }) => [viewport, pass]), [['1440x900', true], ['390x844', true]]);
  for (const name of ['baseline-1440x900.png', 'baseline-390x844.png', 'diff-1440x900.png']) assert.ok(existsSync(path.join(dir, name)), name);
});

test('runDiff fails a shifted page', async () => {
  const [result] = await runDiff({ featureDir: featureDir({ config: small }), localUrl: fixture('shifted.html') });
  assert.equal(result.pass, false);
  assert.ok(result.ratio > 0.001);
});

test('runDiff falls back to the baseline when the artifact is unreachable', async () => {
  const dir = featureDir({ config: small });
  await runDiff({ featureDir: dir, localUrl: fixture('inner.html') });
  writeFileSync(path.join(dir, 'link.txt'), fixture('missing.html'));
  const [result] = await runDiff({ featureDir: dir, localUrl: fixture('inner.html') });
  assert.equal(result.pass, true);
  assert.equal(result.source, 'baseline');
});

test('runDiff throws when the artifact is unreachable and there is no baseline', async () => {
  const dir = featureDir({ link: fixture('missing.html'), config: small });
  await assert.rejects(runDiff({ featureDir: dir, localUrl: fixture('inner.html') }), /^Error: artifact unreachable and no baseline: file:.*missing\.html$/);
});

test('runDiff masks hide selectors in both captures', async () => {
  const link = fixture('badge.html');
  const [unmasked] = await runDiff({ featureDir: featureDir({ link, config: small }), localUrl: fixture('inner.html') });
  assert.equal(unmasked.pass, false);
  const [masked] = await runDiff({ featureDir: featureDir({ link, config: { ...small, hide: ['#badge'] } }), localUrl: fixture('inner.html') });
  assert.equal(masked.pass, true);
});

test('runDiff takes remove selectors out of the layout, where hide leaves their space', async () => {
  const link = fixture('flow.html');
  const localUrl = fixture('flow-extra.html');
  const [hidden] = await runDiff({ featureDir: featureDir({ link, config: { ...small, hide: ['#extra'] } }), localUrl });
  assert.equal(hidden.pass, false);
  const [removed] = await runDiff({ featureDir: featureDir({ link, config: { ...small, remove: ['#extra'] } }), localUrl });
  assert.equal(removed.pass, true);
});

test('runDiff clicks navigate selectors in order on the artifact only', async () => {
  const link = fixture('nav.html');
  const [unnavigated] = await runDiff({ featureDir: featureDir({ link, config: small }), localUrl: fixture('inner.html') });
  assert.equal(unnavigated.pass, false);
  const [navigated] = await runDiff({ featureDir: featureDir({ link, config: { ...small, navigate: ['#open', '#go'] } }), localUrl: fixture('inner.html') });
  assert.equal(navigated.pass, true);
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

test('captureState replays steps and screenshots the shot element', () => withPage(async (page) => {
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

test('runSpecDiff passes a state against itself and writes all three images', async () => {
  const dir = tempDir('spec-diff-');
  const specPath = path.join(dir, 'spec.json');
  writeFileSync(specPath, JSON.stringify({ viewport: VIEW, artifact: side(), app: side() }));
  const result = await runSpecDiff({ specPath, outDir: dir, threshold: 0 });
  assert.equal(result.pass, true);
  for (const name of ['artifact.png', 'app.png', 'diff.png']) assert.ok(readFileSync(path.join(dir, name)).length, name);
});

test('runSpecDiff names a missing spec and a one-sided spec', async () => {
  const dir = tempDir('spec-diff-');
  await assert.rejects(runSpecDiff({ specPath: path.join(dir, 'none.json'), outDir: dir, threshold: 0 }), /^Error: spec not found: /);
  const specPath = path.join(dir, 'half.json');
  writeFileSync(specPath, JSON.stringify({ artifact: side() }));
  await assert.rejects(runSpecDiff({ specPath, outDir: dir, threshold: 0 }), /needs both "artifact" and "app" sides/);
});

test('a literal null spec file reports a missing-sides error, not a missing-file error (Minor 1)', async () => {
  const dir = tempDir('spec-diff-');
  const specPath = path.join(dir, 'null.json');
  writeFileSync(specPath, 'null');
  await assert.rejects(runSpecDiff({ specPath, outDir: dir, threshold: 0 }), /needs both "artifact" and "app" sides/);
});
