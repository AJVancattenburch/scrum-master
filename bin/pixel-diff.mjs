#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDiff, runSpecDiff } from '../lib/pixel-diff.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function flag(name, fallback) {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
}

const USAGE = 'usage: pixel-diff.mjs <feature> <localUrl>\n       pixel-diff.mjs --spec <spec.json> [--threshold <percent>]';

try {
  if (args.includes('--spec')) {
    const specPath = path.resolve(flag('--spec'));
    const thresholdPct = Number(flag('--threshold', '1'));
    const name = path.basename(specPath, path.extname(specPath));
    const outDir = path.join(root, '.superpowers', 'pixel-diff', name);
    const { ratio, pass, diffPath, sizeMismatch } = await runSpecDiff({ specPath, outDir, threshold: thresholdPct / 100 });
    if (sizeMismatch) {
      console.log(`size mismatch  artifact ${sizeMismatch.a.width}x${sizeMismatch.a.height}  app ${sizeMismatch.b.width}x${sizeMismatch.b.height}  (diffed overlapping area)`);
    }
    console.log(`${name}  ${(ratio * 100).toFixed(4)}%  ${pass ? 'PASS' : 'FAIL'}  ${path.relative(root, diffPath)}`);
    if (!pass) process.exitCode = 1;
  } else {
    const [feature, localUrl] = args;
    if (!feature || !localUrl) {
      console.error(USAGE);
      process.exit(1);
    }
    const results = await runDiff({ featureDir: path.join(root, 'artifacts', feature), localUrl });
    for (const { viewport, ratio, pass, diffPath, source } of results) {
      console.log(`${viewport}  ${(ratio * 100).toFixed(4)}%  ${pass ? 'PASS' : 'FAIL'}  ${path.relative(root, diffPath)}${source === 'baseline' ? '  (baseline)' : ''}`);
    }
    if (!results.every(({ pass }) => pass)) process.exitCode = 1;
  }
} catch (err) {
  console.error(err.cause ? `${err.message}\n  cause: ${err.cause.message}` : err.message);
  process.exit(1);
}
