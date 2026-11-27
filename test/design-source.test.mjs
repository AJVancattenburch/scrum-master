import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { unpackBundle, versionStamp, writeUnpacked } from '../lib/design-source.mjs';
import { defaultManifest, makeBundle } from './helpers/make-bundle.mjs';

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'design-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const snapshot = (dir) => ['template.html', 'logic.js', ...readdirSync(path.join(dir, 'resources')).map((f) => `resources/${f}`)].map((f) => [f, readFileSync(path.join(dir, f)).toString('base64')]);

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
});
