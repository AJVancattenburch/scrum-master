import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempRepo } from './helpers/temp-repo.mjs';
import { runCli as runCliHelper } from './helpers/run-cli.mjs';

const BIN = fileURLToPath(new URL('../bin/gate.mjs', import.meta.url));
const runCli = (args) => runCliHelper(BIN, args);

test('CLI exits 2 and prints usage with no worktree argument', () => {
  const { code, stderr } = runCli([]);
  assert.equal(code, 2);
  assert.match(stderr, /usage: gate\.mjs/);
});

// parseGateArgs rejects the retired --feature/--url form before any gate runs, so this never
// shells out to a real lint/test command.
test('CLI exits 2 with usage when given the retired --feature/--url flags', (t) => {
  const repo = makeTempRepo('monitiv-gateway', t);
  const { code, stderr } = runCli([repo, '--feature', 'a', '--url', 'http://x']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: gate\.mjs <worktree> \[--task <task-file> \[--app-url <url> \| --start-app\]\]/);
});

test('CLI exits 2 with usage for --app-url without --task', (t) => {
  const repo = makeTempRepo('monitiv-gateway', t);
  const { code, stderr } = runCli([repo, '--app-url', 'http://localhost:5199']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: gate\.mjs <worktree> \[--task <task-file> \[--app-url <url> \| --start-app\]\]/);
});

test('CLI exits 2 with usage for an --app-url value new URL() cannot parse', (t) => {
  const repo = makeTempRepo('monitiv-gateway', t);
  const { code, stderr } = runCli([repo, '--task', '/t.md', '--app-url', 'not-a-url']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: gate\.mjs <worktree> \[--task <task-file> \[--app-url <url> \| --start-app\]\]/);
});
