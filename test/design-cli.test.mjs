import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureAll } from '../lib/design-capture.mjs';
import { makeBundle } from './helpers/make-bundle.mjs';
import { runCli as runCliHelper, runCliAsync } from './helpers/run-cli.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const BIN = fileURLToPath(new URL('../bin/design.mjs', import.meta.url));
const runCli = (args) => runCliHelper(BIN, args);
// The fidelity tests serve the app from an in-process http server that the CLI's own
// reachability fetch() must hit; execFileSync (used by runCli above) blocks the parent's
// event loop for the whole child run, which would deadlock that fetch against our own server,
// so fidelity spawns the CLI asynchronously instead.
// M7: every fidelity test points FIDELITY_DIR at its own temp dir so the diff png it writes
// never lands in the real repo's .superpowers/fidelity/.
const runFidelityCli = (args, env, fidelityDir) => runCliAsync(BIN, args, { FIDELITY_DIR: fidelityDir, ...env });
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

// `fidelity` resolves its design dir and appUrl the same way `unpack`/`capture` do: via designProfile(),
// so --design and --app-url stand in for a repo profile without touching config/repos.json.
const FIDELITY_STATES = fileURLToPath(new URL('./fixtures/states.html', import.meta.url));
const fidelityModal = { id: 'modal.notes', kind: 'modal', route: '', steps: [{ action: 'click', selector: '#open' }], target: '#modal', mask: ['#note'], covers: [] };
const taskText = (extra = '') => `---\nid: T9\nrepo: monitiv-frontend\nworktree: /abs/wt\nlane: M\nstates:\n  - modal.notes\n${extra}---\n## Goal\nDo it.\n`;

async function fidelityDesignDir(t) {
  const dir = tempDir(t, 'fidelity-cli-');
  copyFileSync(FIDELITY_STATES, path.join(dir, 'source.html'));
  writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version: 'v1' }));
  writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify({ states: [fidelityModal] }));
  await captureAll({ dir, version: 'v1', inventory: { states: [fidelityModal] }, only: ['modal.notes'] });
  return dir;
}

function fidelityOutDir(t) {
  return tempDir(t, 'fidelity-out-');
}

// fetch() can't reach a file:// URL (unlike Playwright's page.goto in compareFixture, used
// elsewhere), so fidelity's own reachability probe needs the app served over real HTTP.
function fidelityApp(t, html) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => res.end(html));
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/`));
    t.after(() => server.close());
  });
}

function fidelityTaskFile(dir, extra) {
  const taskFile = path.join(dir, 'task.md');
  writeFileSync(taskFile, taskText(extra));
  return taskFile;
}

test('fidelity exits 0 and prints PASS when the app matches the captured spec', async (t) => {
  const dir = await fidelityDesignDir(t);
  const appUrl = await fidelityApp(t, readFileSync(FIDELITY_STATES, 'utf8'));
  const taskFile = fidelityTaskFile(dir);
  const { code, stdout } = await runFidelityCli(['fidelity', taskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], {}, fidelityOutDir(t));
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^fidelity modal\.notes: PASS \(0 messages, 0 deviated, pixel 0\.00%\)$/m);
});

test('fidelity exits 1 and prints a FAIL line when the app differs from the design', async (t) => {
  const dir = await fidelityDesignDir(t);
  const changed = readFileSync(FIDELITY_STATES, 'utf8').replace('background: #eef', 'background: #111');
  const appUrl = await fidelityApp(t, changed);
  const taskFile = fidelityTaskFile(dir);
  const { code, stdout } = await runFidelityCli(['fidelity', taskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], {}, fidelityOutDir(t));
  assert.equal(code, 1, stdout);
  assert.match(stdout, /^fidelity modal\.notes: FAIL \(\d+ messages, 0 deviated, pixel \d+\.\d\d%\)$/m)
  assert.match(stdout, /^FAIL .*background-color design=.+ app=.+$/m);
});

// I-2: same handler-less fixture as the R-modal unit test, through the CLI so the summary-line
// contract (first stdout line names "unreachable") is proven end to end, not just at compareState.
test('fidelity prints FAIL (unreachable) and exits 1 when the modal never opens', async (t) => {
  const dir = await fidelityDesignDir(t);
  const noHandler = readFileSync(FIDELITY_STATES, 'utf8').replace(' onclick="document.getElementById(\'modal\').classList.add(\'open\')"', '');
  const appUrl = await fidelityApp(t, noHandler);
  const taskFile = fidelityTaskFile(dir);
  const { code, stdout } = await runFidelityCli(['fidelity', taskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], {}, fidelityOutDir(t));
  assert.equal(code, 1, stdout);
  assert.equal(stdout.split('\n')[0], 'fidelity modal.notes: FAIL (unreachable)');
});

test('fidelity exits 2 for a state not among the task\'s states', async (t) => {
  const dir = await fidelityDesignDir(t);
  const appUrl = await fidelityApp(t, readFileSync(FIDELITY_STATES, 'utf8'));
  const taskFile = fidelityTaskFile(dir);
  const { code, stderr } = await runFidelityCli(['fidelity', taskFile, 'modal.nope', '--design', dir, '--app-url', appUrl], {}, fidelityOutDir(t));
  assert.equal(code, 2, stderr);
  assert.match(stderr, /state modal\.nope is not among task T9's states: modal\.notes/);
});

test('fidelity exits 2 when the app is unreachable at appUrl', async (t) => {
  const dir = await fidelityDesignDir(t);
  const taskFile = fidelityTaskFile(dir);
  const { code, stderr } = await runFidelityCli(['fidelity', taskFile, 'modal.notes', '--design', dir, '--app-url', 'http://127.0.0.1:1/'], {}, fidelityOutDir(t));
  assert.equal(code, 2, stderr);
  assert.match(stderr, /app not reachable at http:\/\/127\.0\.0\.1:1\/: start the app per CLAUDE.md stage 4/);
});

// M5 regression: a fetch() that follows redirects would attribute the redirect target's own
// latency to this probe, aborting at the 5s timeout even though the server answered immediately.
test('fidelity treats a fast redirect to a slow target as reachable', async (t) => {
  const dir = await fidelityDesignDir(t);
  const html = readFileSync(FIDELITY_STATES, 'utf8');
  const appUrl = await new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === '/') { res.writeHead(307, { Location: '/slow' }); res.end(); return; }
      setTimeout(() => res.end(html), 5500);
    });
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/`));
    t.after(() => server.close());
  });
  const taskFile = fidelityTaskFile(dir);
  const { code, stdout, stderr } = await runFidelityCli(['fidelity', taskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], {}, fidelityOutDir(t));
  assert.notEqual(code, 2, stderr);
  if (stderr) assert.doesNotMatch(stderr, /app not reachable/);
  assert.match(stdout, /^fidelity modal\.notes: PASS/m);
});

test('fidelity reports every current failure as deviated and exits 0 once each is covered by an open cleanup item', async (t) => {
  const dir = await fidelityDesignDir(t);
  const changed = readFileSync(FIDELITY_STATES, 'utf8').replace('background: #eef', 'background: #111');
  const appUrl = await fidelityApp(t, changed);
  const plainTaskFile = fidelityTaskFile(dir);
  const outDir = fidelityOutDir(t);
  const first = await runFidelityCli(['fidelity', plainTaskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], {}, outDir);
  assert.equal(first.code, 1, first.stdout);
  const messages = [...first.stdout.matchAll(/^FAIL (.+)$/gm)].map((m) => m[1]);
  assert.ok(messages.length > 0, first.stdout);

  const boardPath = path.join(dir, 'board.json');
  writeFileSync(boardPath, JSON.stringify({ cleanup: [{ id: 'C1', task: 'T9', item: 'known gap', status: 'open' }] }));
  const deviations = `deviations:\n${messages.map((m) => `  - modal.notes | technical-limit | ${m} | C1 | known gap\n`).join('')}`;
  const devTaskFile = fidelityTaskFile(dir, deviations);
  const second = await runFidelityCli(['fidelity', devTaskFile, 'modal.notes', '--design', dir, '--app-url', appUrl], { BOARD_PATH: boardPath }, outDir);
  assert.equal(second.code, 0, second.stdout);
  assert.match(second.stdout, /^fidelity modal\.notes: PASS \(\d+ messages, \d+ deviated/m);
  for (const m of messages) assert.ok(second.stdout.includes(`deviated ${m}`), second.stdout);
});

test('diff writes a version-update report and prints the summary counts', (t) => {
  const prevDir = tempDir(t, 'diff-prev-');
  const curDir = tempDir(t, 'diff-cur-');
  const bundle = path.join(prevDir, 'bundle.html');
  writeFileSync(bundle, makeBundle());
  // Coverage gaps (exit 1) are expected and irrelevant here; diff only needs unpacked/ and version.json.
  runCli(['unpack', bundle, '--design', prevDir]);
  runCli(['unpack', bundle, '--design', curDir]);
  writeFileSync(path.join(prevDir, 'version.json'), JSON.stringify({ version: 'a' }));
  writeFileSync(path.join(curDir, 'version.json'), JSON.stringify({ version: 'b' }));
  const { code, stdout } = runCli(['diff', '--prev', prevDir, '--design', curDir]);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^wrote .*design-updates[/\\]b\.md: 0 added, 0 removed, 0 changed states; 0 units added, 0 removed$/m);
  assert.ok(existsSync(path.join(curDir, 'design-updates', 'b.md')));
});

// Exercises designProfile()'s profile path (no --design), proving --app-url overrides
// profile.appUrl there too, not only on the explicit --design path the tests above cover.
// `modal.goals` is a real state captured in the repo's single design profile (monitiv-frontend).
test('fidelity on the profile path (no --design) still honors an --app-url override', async (t) => {
  const dir = tempDir(t, 'fidelity-profile-');
  const taskFile = path.join(dir, 'task.md');
  writeFileSync(taskFile, '---\nid: T9\nrepo: monitiv-frontend\nworktree: /abs/wt\nlane: M\nstates:\n  - modal.goals\n---\n## Goal\nDo it.\n');
  const { code, stderr } = await runFidelityCli(['fidelity', taskFile, 'modal.goals', '--app-url', 'http://127.0.0.1:1/'], {}, fidelityOutDir(t));
  assert.equal(code, 2, stderr);
  assert.match(stderr, /app not reachable at http:\/\/127\.0\.0\.1:1\/: start the app per CLAUDE.md stage 4/);
});

test('diff without --prev exits 2', (t) => {
  const curDir = tempDir(t, 'diff-cur-');
  const { code, stderr } = runCli(['diff', '--design', curDir]);
  assert.equal(code, 2, stderr);
  assert.match(stderr, /usage: design\.mjs unpack <bundle>/);
});

test('without --design the design dir follows the app: legacy root until migrated, then apps/<app>/', async (t) => {
  const root = tempDir(t, 'design-app-');
  const appDir = path.join(root, 'apps', 'web-insight');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'app.json'), JSON.stringify({ repos: { frontend: 'monitiv-frontend' }, design: 'artifacts/monitiv' }));
  const legacy = await runCliAsync(BIN, ['capture', '--only', 'x'], { SCRUM_MASTER_ROOT: root });
  assert.equal(legacy.code, 1);
  assert.ok(legacy.stderr.includes(`no version.json in ${path.join(root, 'artifacts', 'monitiv')}:`), legacy.stderr);
  writeFileSync(path.join(appDir, 'board.json'), '{}');
  const migrated = await runCliAsync(BIN, ['capture', '--only', 'x'], { SCRUM_MASTER_ROOT: root });
  assert.equal(migrated.code, 1);
  assert.ok(migrated.stderr.includes(`no version.json in ${path.join(appDir, 'artifacts', 'monitiv')}:`), migrated.stderr);
});
