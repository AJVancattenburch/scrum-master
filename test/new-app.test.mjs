import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp-dir.mjs';

const bin = (name) => fileURLToPath(new URL(`../bin/${name}.mjs`, import.meta.url));

function sandbox(t) {
  const root = tempDir(t, 'new-app-');
  const { BOARD_PATH: _ignored, ...env } = process.env;
  const run = (name, ...args) => spawnSync(process.execPath, [bin(name), ...args], { encoding: 'utf8', env: { ...env, SCRUM_MASTER_ROOT: root } });
  return { root, run };
}

test('new-app fills the template, and the new app\'s board ids carry its prefix', (t) => {
  const { root, run } = sandbox(t);
  const created = run('new-app', 'demo', '--prefix', 'DEMO');
  assert.equal(created.status, 0, created.stderr);
  const appDir = path.join(root, 'apps', 'demo');
  assert.deepEqual(readdirSync(appDir).sort(), ['CLAUDE.md', 'app.json']);
  const config = JSON.parse(readFileSync(path.join(appDir, 'app.json'), 'utf8'));
  assert.equal(config.name, 'demo');
  assert.equal(config.idPrefix, 'DEMO-');
  assert.match(readFileSync(path.join(appDir, 'CLAUDE.md'), 'utf8'), /^# demo\n[\s\S]*`DEMO-T<n>`/);
  writeFileSync(path.join(appDir, 'board.json'), '{}');
  assert.equal(run('board', 'add', 'tasks', 'title=x', 'repo=scrum-master', '--app', 'demo').stdout.trim(), 'DEMO-T1');
});

test('new-app refuses an existing app or invalid input and writes nothing', (t) => {
  const { root, run } = sandbox(t);
  mkdirSync(path.join(root, 'apps', 'web-insight'), { recursive: true });
  const existing = run('new-app', 'web-insight', '--prefix', 'WI');
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /app "web-insight" already exists/);
  assert.deepEqual(readdirSync(path.join(root, 'apps', 'web-insight')), []);
  for (const args of [['_template', '--prefix', 'X'], ['Demo', '--prefix', 'X'], ['demo', '--prefix', 'demo'], ['demo']]) {
    assert.equal(run('new-app', ...args).status, 2, args.join(' '));
  }
  assert.equal(existsSync(path.join(root, 'apps', 'demo')), false);
});
