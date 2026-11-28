import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/board.mjs', import.meta.url));
const FIX = fileURLToPath(new URL('./fixtures/audit/', import.meta.url));
const tmp = mkdtempSync(path.join(tmpdir(), 'board-'));
const boardPath = path.join(tmp, 'board.json');
// AUDIT_DIR keeps the test from overwriting or deleting the real tickets/ report for today.
const ticketOut = path.join(tmp, `data-needs-audit-${new Date().toISOString().slice(0, 10)}.md`);
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, BOARD_PATH: boardPath, AUDIT_DIR: tmp } });
const ok = (...args) => {
  const r = run(...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('add, set, move and list round-trip through the board file', () => {
  assert.equal(ok('add', 'tasks', 'title=Alerts page', 'repo=both'), 'T1');
  assert.equal(ok('add', 'tasks', 'title=a=b'), 'T2');
  assert.equal(ok('add', 'dataNeeds', 'task=T1', 'field=alert.severity', 'shape=enum', 'likelySource=gateway'), 'D1');
  assert.equal(ok('add', 'blockers', 'task=T1', 'question=Paging size?', 'askWho=PM'), 'B1');
  ok('set', 'T1', 'stage=done');
  ok('move', 'T2', '0');
  assert.equal(ok('list', 'tasks'), 'T2 [capture] a=b\nT1 [done] Alerts page');
  assert.equal(ok('list', '--open'), 'T2 [capture] a=b\nD1 [open] alert.severity\nB1 [open] Paging size?');
  assert.equal(JSON.parse(readFileSync(boardPath, 'utf8')).tasks[1].repo, 'both');
});

test('BoardError and unknown commands exit 1 with a message', () => {
  for (const args of [['add', 'tasks', 'stage=nope'], ['set', 'T1', 'noequals'], ['move', 'T9', '0'], ['list', 'nope']]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /\S/);
    assert.doesNotMatch(r.stderr, /at .*board/);
  }
  const r = run('frobnicate');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage/);
});

test('data-audit writes a Tier A report and prints its path', (t) => {
  t.after(() => rmSync(ticketOut, { force: true }));
  const id = ok('add', 'dataNeeds', 'task=T9', 'field=x.lastSyncedAt');
  const out = ok('data-audit', '--gateway', path.join(FIX, 'gateway'), '--camp', path.join(FIX, 'camp'));
  assert.equal(out, ticketOut);
  const report = readFileSync(ticketOut, 'utf8');
  assert.match(report, /SERVED is per spec only/);
  assert.match(report, new RegExp(`${id} .*SPEC_ONLY`));
});

test('data-audit: --snowflake is a usage error, a bad gateway path fails without writing a report', () => {
  rmSync(ticketOut, { force: true });
  const r1 = run('data-audit', '--snowflake');
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /--snowflake: Tier B is deferred/);

  const r2 = run('data-audit', '--gateway', '/nope', '--camp', path.join(FIX, 'camp'));
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /cannot read OpenAPI spec/);
  assert.equal(existsSync(ticketOut), false);
});
