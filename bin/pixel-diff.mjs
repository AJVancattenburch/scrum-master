#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDiff, runSpecDiff } from '../lib/pixel-diff.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

const USAGE = 'usage: pixel-diff.mjs <feature> <localUrl>\n       pixel-diff.mjs --spec <spec.json> [--threshold <percent>]';

// A non-finite or out-of-range threshold used to silently become NaN, so `ratio <= NaN` was
// always false and every run reported FAIL with no hint why (I-3).
function thresholdRatio(raw) {
  if (raw === undefined) return 0.01;
  const pct = Number(raw);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) usage(`--threshold must be a number between 0 and 100, got ${raw}`);
  return pct / 100;
}

try {
  if (args.includes('--spec')) {
    const specPath = path.resolve(flag(args, '--spec', USAGE));
    const threshold = thresholdRatio(flag(args, '--threshold', USAGE));
    const name = path.basename(specPath, path.extname(specPath));
    const outDir = path.join(root, '.superpowers', 'pixel-diff', name);
    const { ratio, pass, diffPath, sizeMismatch } = await runSpecDiff({ specPath, outDir, threshold });
    if (sizeMismatch) {
      console.log(`size mismatch  artifact ${sizeMismatch.a.width}x${sizeMismatch.a.height}  app ${sizeMismatch.b.width}x${sizeMismatch.b.height}  (diffed overlapping area)`);
    }
    console.log(`${name}  ${(ratio * 100).toFixed(4)}%  ${pass ? 'PASS' : 'FAIL'}  ${path.relative(root, diffPath)}`);
    if (!pass) process.exitCode = 1;
  } else {
    const [feature, localUrl] = args;
    if (!feature || !localUrl) usage(USAGE);
    const results = await runDiff({ featureDir: path.join(root, 'artifacts', feature), localUrl });
    for (const { viewport, ratio, pass, diffPath, source } of results) {
      console.log(`${viewport}  ${(ratio * 100).toFixed(4)}%  ${pass ? 'PASS' : 'FAIL'}  ${path.relative(root, diffPath)}${source === 'baseline' ? '  (baseline)' : ''}`);
    }
    if (!results.every(({ pass }) => pass)) process.exitCode = 1;
  }
} catch (err) {
  printError(err);
  process.exit(1);
}
