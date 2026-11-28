import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runCli as runCliHelper } from './helpers/run-cli.mjs';

const BIN = fileURLToPath(new URL('../bin/pixel-diff.mjs', import.meta.url));
const runCli = (args) => runCliHelper(BIN, args);

test('CLI exits 2 with usage for missing feature or localUrl (I-3)', () => {
  for (const args of [[], ['feature-only']]) {
    const { code, stderr } = runCli(args);
    assert.equal(code, 2, args.join(' '));
    assert.match(stderr, /usage: pixel-diff\.mjs <feature> <localUrl>/);
  }
});

test('a bare --spec exits 2 with usage instead of a raw Node argument error (I-3)', () => {
  const { code, stderr } = runCli(['--spec']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: pixel-diff\.mjs <feature> <localUrl>/);
  assert.doesNotMatch(stderr, /paths\[0\]/);
});

test('a non-numeric --threshold exits 2 with a specific message (I-3)', () => {
  const { code, stderr } = runCli(['--spec', 'spec.json', '--threshold', 'abc']);
  assert.equal(code, 2);
  assert.match(stderr, /^--threshold must be a number between 0 and 100, got abc$/m);
});

test('an out-of-range --threshold exits 2 with a specific message (I-3)', () => {
  for (const bad of ['-1', '101']) {
    const { code, stderr } = runCli(['--spec', 'spec.json', '--threshold', bad]);
    assert.equal(code, 2, bad);
    assert.match(stderr, new RegExp(`^--threshold must be a number between 0 and 100, got ${bad}$`, 'm'));
  }
});

test('a bare --threshold exits 2 with usage', () => {
  const { code, stderr } = runCli(['--spec', 'spec.json', '--threshold']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: pixel-diff\.mjs <feature> <localUrl>/);
});
