import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { coverageUnits, unpackBundle, unresolvedSetStateDetails, versionStamp, writeUnpacked } from '../lib/design-source.mjs';
import { defaultManifest, makeBundle } from './helpers/make-bundle.mjs';

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'design-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const snapshot = (dir) => ['template.html', 'logic.js', ...readdirSync(path.join(dir, 'resources')).map((f) => `resources/${f}`)].map((f) => [f, readFileSync(path.join(dir, f)).toString('base64')]);
// Swaps a __bundler script's JSON payload for a raw literal, to test what happens when it parses but has the wrong shape.
const replaceScript = (html, type, literal) => html.replace(new RegExp(`<script type="__bundler/${type}">[\\s\\S]*?</script>`), `<script type="__bundler/${type}">${literal}</script>`);

test('unpackBundle extracts template, logic and sorted, decoded resources', () => {
  const { template, logic, resources } = unpackBundle(makeBundle());
  assert.match(template, /<h1>Patients<\/h1>/);
  assert.match(logic, /class Component extends DCLogic/);
  assert.deepEqual(resources.map(({ uuid, ext }) => `${uuid}.${ext}`), ['aaaa-1.svg', 'bbbb-2.css']);
  assert.equal(resources[0].bytes.toString(), '<svg xmlns="http://www.w3.org/2000/svg"/>');
});

test('writeUnpacked is byte-identical across runs and uses LF', (t) => {
  const [a, b] = [path.join(tmp(t), 'a'), path.join(tmp(t), 'b')];
  writeUnpacked(a, unpackBundle(makeBundle()));
  writeUnpacked(b, unpackBundle(makeBundle({ template: readFileSync(new URL('fixtures/design/template.html', import.meta.url), 'utf8').replaceAll('\n', '\r\n') })));
  assert.deepEqual(snapshot(a), snapshot(b));
});

test('writeUnpacked refuses a non-empty folder', (t) => {
  const dir = tmp(t);
  mkdirSync(path.join(dir, 'x'));
  writeFileSync(path.join(dir, 'x', 'old'), '');
  assert.throws(() => writeUnpacked(path.join(dir, 'x'), unpackBundle(makeBundle())), /^Error: refusing to write into non-empty .*x$/);
});

test('versionStamp is stable for the same bytes and date', () => {
  const now = new Date('2026-11-27T12:00:00Z');
  const a = versionStamp(makeBundle(), 'src.html', now);
  assert.deepEqual(a, versionStamp(Buffer.from(makeBundle()), 'src.html', now));
  assert.match(a.version, /^2026-11-27-[0-9a-f]{8}$/);
  assert.equal(a.version.slice(11), a.sha256.slice(0, 8));
});

test('unpackBundle names each missing or corrupt part', () => {
  assert.throws(() => unpackBundle(makeBundle({ manifest: null })), /^Error: bundle has no __bundler\/manifest script$/);
  assert.throws(() => unpackBundle(makeBundle({ template: null })), /^Error: bundle has no __bundler\/template script$/);
  assert.throws(() => unpackBundle(makeBundle().replace('<script type="__bundler/template">', '<script type="__bundler/template">{')), (err) => err.message === '__bundler/template is not valid JSON' && err.cause instanceof SyntaxError);
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'cccc-3': { mime: 'text/css', data: 'not base64!' } } })), /^Error: manifest entry cccc-3: bad base64$/);
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'dddd-4': { mime: 'text/css', compressed: true, data: Buffer.from('plain').toString('base64') } } })), /^Error: manifest entry dddd-4: bad gzip$/);
  assert.throws(() => unpackBundle(makeBundle({ template: '<html></html>' })), /^Error: template has no text\/x-dc logic script$/);
  assert.throws(() => unpackBundle(replaceScript(makeBundle(), 'manifest', 'null')), /^Error: __bundler\/manifest is not an object$/);
  assert.throws(() => unpackBundle(replaceScript(makeBundle(), 'template', '5')), /^Error: __bundler\/template is not a string$/);
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'eeee-5': null } })), /^Error: manifest entry eeee-5: not an object$/);
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'ffff-6': { data: Buffer.from('x').toString('base64') } } })), /^Error: manifest entry ffff-6: missing mime$/);
  // Length-multiple-of-4 with invalid characters: proves the regex clause alone, independent of the length clause.
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'gggg-7': { mime: 'text/css', data: 'not base64!!' } } })), /^Error: manifest entry gggg-7: bad base64$/);
  // Valid base64 characters at the wrong length: proves the length clause alone, independent of the regex clause.
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'hhhh-8': { mime: 'text/css', data: 'abcde' } } })), /^Error: manifest entry hhhh-8: bad base64$/);
  // No data field at all: proves the typeof clause alone.
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), 'iiii-9': { mime: 'text/css' } } })), /^Error: manifest entry iiii-9: bad base64$/);
  assert.throws(() => unpackBundle(makeBundle({ manifest: { ...defaultManifest(), '../../x': { mime: 'text/css', data: Buffer.from('x').toString('base64') } } })), /^Error: manifest entry \.\.\/\.\.\/x: bad uuid$/);
});

test('coverageUnits lists top-level setState keys (direct and functional-update) and hover and focus handlers, scope kept', () => {
  const { template, logic } = unpackBundle(makeBundle());
  assert.deepEqual(coverageUnits(template, logic), ['focus:h.focusSearch', 'hover:b.highlightRow', 'hover:doRefresh', 'state:drawerOpen', 'state:label', 'state:modalOpen', 'state:pending', 'state:view']);
});

test('coverageUnits accepts quoted and shorthand keys and names an unbalanced payload', () => {
  assert.deepEqual(coverageUnits('', 'this.setState({ "a-b": 1, open, ...rest })'), ['state:a-b', 'state:open']);
  assert.throws(() => coverageUnits('', 'this.setState({ a: 1'), /^Error: setState payload: unbalanced payload at offset \d+$/);
});

test('coverageUnits reads a block-bodied updater\'s returned object literal', () => {
  assert.deepEqual(coverageUnits('', 'this.setState(s => { return { pending: !s.pending }; })'), ['state:pending']);
});

test('coverageUnits reads a local object that is built up and returned by name', () => {
  assert.deepEqual(coverageUnits('', 'this.setState(s => { const out = { bridged: true }; out.extra = 1; return out; })'), ['state:bridged']);
});

test('coverageUnits unions both arms of a ternary passed straight to setState', () => {
  assert.deepEqual(coverageUnits('', 'this.setState(wantArch ? { mtShowArch: false } : { mtShowArch: true, other: 1 })'), ['state:mtShowArch', 'state:other']);
});

test('coverageUnits does not mistake a nullish-coalescing `??` for the ternary `?`', () => {
  assert.deepEqual(coverageUnits('', 'this.setState(a ?? b ? { x: 1 } : { y: 2 })'), ['state:x', 'state:y']);
});

test('coverageUnits names an unresolved setState call as one content-addressed unit instead of dropping it', () => {
  const units = coverageUnits('', 'this.setState(n); this.setState(k === "x" ? helper() : { [k]: 1 });');
  assert.equal(units.length, 2);
  for (const u of units) assert.match(u, /^state:\?[0-9a-f]{8}$/);
  assert.notEqual(units[0], units[1]);
});

test('unresolvedSetStateDetails names each state:? unit\'s offset and collapsed, capped call text (N-4)', () => {
  const logic = 'this.setState(n); this.setState(k === "x" ? helper() : { [k]: 1 });';
  const units = coverageUnits('', logic);
  const details = unresolvedSetStateDetails(logic);
  assert.equal(details.size, 2);
  for (const unit of units) {
    const detail = details.get(unit);
    assert.equal(logic.slice(detail.offset, detail.offset + 'setState('.length), 'setState(');
    assert.ok(detail.text.length <= 120);
    assert.doesNotMatch(detail.text, /\n/);
  }
  // Found by offset, not by units[0]'s position after sha-sort, which is incidental.
  const first = [...details.values()].find((d) => d.offset === logic.indexOf('setState(n)'));
  assert.ok(first);
  assert.equal(first.text, 'setState(n)');
});

test('unresolvedSetStateDetails collapses whitespace and caps call text at 120 chars with an ellipsis', () => {
  const name = 'computeNextValueFromManyInputsAcrossSeveralLinesForTestingTruncation'.padEnd(140, 'Z');
  const logic = `this.setState(\n  ${name}()\n);`;
  const [{ text }] = [...unresolvedSetStateDetails(logic).values()];
  assert.equal(text.length, 120);
  assert.ok(text.endsWith('…'));
  assert.doesNotMatch(text, /\s{2}/);
});

test('coverageUnits names a handler attribute that is not a {{ handler }} binding', () => {
  assert.throws(() => coverageUnits('<div sc-camel-on-mouse-enter="highlightRow"></div>', ''), /^Error: sc-camel-on-mouse-enter value is not a \{\{ handler \}\} binding: highlightRow$/);
});
