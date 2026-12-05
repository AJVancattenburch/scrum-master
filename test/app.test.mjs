import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AppError, listApps, resolveApp, withAppDesign } from '../lib/app.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const WEB_INSIGHT = { repos: { frontend: 'monitiv-frontend', gateway: 'monitiv-gateway', 'scrum-master': 'scrum-master' }, design: 'artifacts/monitiv' };

function tree(t, apps = {}) {
  const root = tempDir(t, 'app-');
  for (const [name, config] of Object.entries(apps)) {
    mkdirSync(path.join(root, 'apps', name), { recursive: true });
    if (config) writeFileSync(path.join(root, 'apps', name, 'app.json'), JSON.stringify(config));
  }
  return root;
}

const resolve = (root, name) => resolveApp(name, { configRoot: root, stateRoot: root });

test('listApps finds app.json dirs, skipping _-prefixed names and dirs without app.json', (t) => {
  const root = tree(t, { 'web-insight': WEB_INSIGHT, _template: WEB_INSIGHT, empty: null });
  assert.deepEqual(listApps(root), ['web-insight']);
  assert.deepEqual(listApps(tempDir(t, 'app-none-')), []);
});

test('with no apps every path resolves to the legacy root and the repo enum is left to the board', (t) => {
  const root = tree(t);
  const app = resolve(root);
  assert.equal(app.name, undefined);
  assert.equal(app.boardPath, path.join(root, 'board.json'));
  assert.equal(app.ticketsDir, path.join(root, 'tickets'));
  assert.equal(app.repos, undefined);
});

test('an unmigrated app defaults to the only app, keeps legacy paths and takes its repo enum from app.json', (t) => {
  const root = tree(t, { 'web-insight': WEB_INSIGHT });
  const app = resolve(root);
  assert.equal(app.name, 'web-insight');
  assert.equal(app.boardPath, path.join(root, 'board.json'));
  assert.equal(app.ticketsDir, path.join(root, 'tickets'));
  assert.deepEqual(app.repos, ['frontend', 'gateway', 'scrum-master', 'both']);
});

test('a migrated app (apps/<app>/board.json exists) resolves board, tickets and design under its dir', (t) => {
  const root = tree(t, { 'web-insight': WEB_INSIGHT });
  const appDir = path.join(root, 'apps', 'web-insight');
  writeFileSync(path.join(appDir, 'board.json'), '{}');
  const app = resolve(root, 'web-insight');
  assert.equal(app.boardPath, path.join(appDir, 'board.json'));
  assert.equal(app.ticketsDir, path.join(appDir, 'tickets'));
  assert.equal(withAppDesign({ design: 'artifacts/other' }, app).design, path.join(appDir, 'artifacts', 'monitiv'));
});

test('withAppDesign keeps the profile design on the legacy root and leaves a profile without design alone', (t) => {
  const root = tree(t);
  const app = resolve(root);
  assert.equal(withAppDesign({ design: 'artifacts/monitiv' }, app).design, path.join(root, 'artifacts', 'monitiv'));
  const gateway = { name: 'monitiv-gateway' };
  assert.equal(withAppDesign(gateway, app), gateway);
});

test('several apps need --app, and an unknown app names the known ones', (t) => {
  const root = tree(t, { 'web-insight': WEB_INSIGHT, other: { repos: { frontend: 'monitiv-frontend' } } });
  assert.throws(() => resolve(root), (err) => err instanceof AppError && /several apps \(other, web-insight\); pass --app <name>/.test(err.message));
  assert.throws(() => resolve(root, 'nope'), /unknown app "nope"; known: other, web-insight/);
  assert.deepEqual(resolve(root, 'other').repos, ['frontend']);
});

test('app.json repos must be config/repos.json keys', (t) => {
  const root = tree(t, { bad: { repos: { frontend: 'not-a-repo' } }, none: {} });
  assert.throws(() => resolve(root, 'bad'), /not-a-repo not in config\/repos\.json; known: monitiv-frontend/);
  assert.throws(() => resolve(root, 'none'), /"repos" must map board repo values/);
});

test('BOARD_PATH still overrides the resolved board path', (t) => {
  const root = tree(t);
  const previous = process.env.BOARD_PATH;
  process.env.BOARD_PATH = '/tmp/override-board.json';
  t.after(() => (previous === undefined ? delete process.env.BOARD_PATH : (process.env.BOARD_PATH = previous)));
  assert.equal(resolve(root).boardPath, '/tmp/override-board.json');
});

test('ports, approvedBy and idPrefix come from app.json, with the legacy values when no app resolves', (t) => {
  const legacy = resolve(tree(t));
  assert.deepEqual(legacy.ports, { first: 5190, reserved: [5174, 8080] });
  assert.match('camp AJV-12', new RegExp(`^(${legacy.approvedBy})$`));
  assert.equal(legacy.idPrefix, '');
  const demo = resolve(tree(t, { demo: { repos: {}, ports: { first: 6000, reserved: [6001] }, idPrefix: 'DEMO-' } }));
  assert.deepEqual(demo.ports, { first: 6000, reserved: [6001] });
  assert.equal(demo.approvedBy, undefined);
  assert.equal(demo.idPrefix, 'DEMO-');
});
