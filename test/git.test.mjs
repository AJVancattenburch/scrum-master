import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { primaryCheckoutRoot } from '../lib/git.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
import { makeTempRepo } from './helpers/temp-repo.mjs';

test('primaryCheckoutRoot resolves a linked worktree to the main checkout', (t) => {
  const main = makeTempRepo('scrum-master', t);
  const linked = path.join(tempDir(t, 'linked-'), 'wt');
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', linked]);
  assert.equal(realpathSync(primaryCheckoutRoot(linked)), realpathSync(main));
  assert.equal(realpathSync(primaryCheckoutRoot(main)), realpathSync(main));
});

test('primaryCheckoutRoot falls back to the given dir outside any repo', (t) => {
  const dir = tempDir(t, 'no-repo-');
  assert.equal(primaryCheckoutRoot(dir), dir);
});
