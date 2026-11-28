import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBundle } from './helpers/make-bundle.mjs';
import { runCli as runCliHelper } from './helpers/run-cli.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const BIN = fileURLToPath(new URL('../bin/design.mjs', import.meta.url));
const runCli = (args) => runCliHelper(BIN, args);
function setup(t, inventory) {
  const dir = tempDir(t, 'design-cli-');
  writeFileSync(path.join(dir, 'bundle.html'), makeBundle());
  if (inventory) writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify(inventory));
  return dir;
}
// Handlers keep their sc-for scope (ruling carried from Task 8), so the fixture's units are
// scoped (`hover:b.highlightRow`, `focus:h.focusSearch`) and include the unscoped `doRefresh`
// hover and the functional-update `pending` state, 8 units total rather than the brief's 6.
const ALL = ['focus:h.focusSearch', 'hover:b.highlightRow', 'hover:doRefresh', 'state:drawerOpen', 'state:label', 'state:modalOpen', 'state:pending', 'state:view'];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('CLI exits 2 with usage for no or unknown subcommand', () => {
  for (const args of [[], ['nope'], ['unpack']]) {
    const { code, stderr } = runCli(args);
    assert.equal(code, 2, args.join(' '));
    assert.match(stderr, /usage: design\.mjs unpack <bundle>/);
  }
});

test('unpack without an inventory writes files and fails coverage listing every unit', (t) => {
  const dir = setup(t);
  const { code, stdout } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 1);
  assert.match(stdout, /^unpacked \d{4}-\d{2}-\d{2}-[0-9a-f]{8}: 2 resources, 8 coverage units$/m);
  for (const unit of ALL) assert.match(stdout, new RegExp(`^uncovered ${escapeRegex(unit)}$`, 'm'));
  assert.match(stdout, /^coverage FAIL: 8 uncovered, 0 stale$/m);
  assert.ok(existsSync(path.join(dir, 'unpacked', 'logic.js')));
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'version.json'), 'utf8')).bytes, readFileSync(path.join(dir, 'bundle.html')).length);
});

test('unpack exits 0 when the inventory covers every unit', (t) => {
  const state = { id: 'screen.all', kind: 'screen', route: '/', steps: [], target: 'body', covers: ALL };
  const dir = setup(t, { states: [state] });
  const { code, stdout } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 0, stdout);
  assert.doesNotMatch(stdout, /uncovered/);
});

test('unpack exits 1 and reports a stale exclusion for a unit the real logic no longer has', (t) => {
  const state = { id: 'screen.all', kind: 'screen', route: '/', steps: [], target: 'body', covers: ALL };
  const exclusions = [{ unit: 'state:gone', reason: 'r' }];
  const dir = setup(t, { states: [state], exclusions });
  const { code, stdout } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 1);
  assert.match(stdout, /^stale exclusion state:gone$/m);
  assert.match(stdout, /^coverage FAIL: 0 uncovered, 1 stale$/m);
});

test('a bare --design with no value exits 2 with usage instead of falling back to the profile default', () => {
  const { code, stderr } = runCli(['unpack', 'bundle.html', '--design']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: design\.mjs unpack <bundle>/);
});

test('unpack names a read failure on a missing bundle with a cause', (t) => {
  const dir = tempDir(t, 'design-cli-');
  const { code, stderr } = runCli(['unpack', path.join(dir, 'missing.html'), '--design', dir]);
  assert.equal(code, 1);
  assert.match(stderr, /^cannot read bundle .*missing\.html\n {2}cause: /);
});

test('unpack refuses an existing unpacked folder', (t) => {
  const dir = setup(t);
  runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  const { code, stderr } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 1);
  assert.match(stderr, /refusing to write into non-empty .*unpacked/);
});

test('unpack reports an uncovered state:? unit with its offset and call text (N-4)', (t) => {
  const dir = tempDir(t, 'design-cli-');
  const template = `<script type="text/x-dc">class Component extends DCLogic {\n  go() { this.setState(computeNext()); }\n}\n</script>`;
  writeFileSync(path.join(dir, 'bundle.html'), makeBundle({ template }));
  const { code, stdout } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 1);
  const logic = readFileSync(path.join(dir, 'unpacked', 'logic.js'), 'utf8');
  const offset = logic.indexOf('setState(computeNext())');
  const match = stdout.match(/^uncovered (state:\?[0-9a-f]{8}) {2}@(\d+) (.*)$/m);
  assert.ok(match, stdout);
  assert.equal(Number(match[2]), offset);
  assert.equal(match[3], 'setState(computeNext())');
});

test('a malformed inventory.json leaves the design dir unwritten (I-1)', (t) => {
  const dir = setup(t);
  writeFileSync(path.join(dir, 'inventory.json'), 'not json');
  const { code, stderr } = runCli(['unpack', path.join(dir, 'bundle.html'), '--design', dir]);
  assert.equal(code, 1);
  assert.match(stderr, /is not valid JSON/);
  assert.ok(!existsSync(path.join(dir, 'unpacked')));
  assert.ok(!existsSync(path.join(dir, 'version.json')));
});

test('capture rejects unknown ids with exit 2 and runs without a coverage check under --only', (t) => {
  const dir = tempDir(t, 'cap-cli-');
  copyFileSync(fileURLToPath(new URL('./fixtures/states.html', import.meta.url)), path.join(dir, 'source.html'));
  writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version: 'v1' }));
  writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify({ states: [{ id: 'modal.notes', kind: 'modal', route: '/', steps: [{ action: 'click', selector: '#open' }], target: '#modal', covers: [] }] }));
  assert.equal(runCli(['capture', '--only', 'modal.nope', '--design', dir]).code, 2);
  const { code, stdout } = runCli(['capture', '--only', 'modal.notes', '--design', dir]);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^captured modal.notes@1440x900$/m);
});
