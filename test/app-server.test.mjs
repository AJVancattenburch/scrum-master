import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { findFreePort, isPortFree, withApp } from '../lib/app-server.mjs';
import { gateSteps } from '../lib/gate.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

// The stub launcher spawns the real server as a grandchild, as pnpm and turbo do for vite, so
// stopping only the direct child would leave the port held.
const LAUNCHER = `import { spawn } from 'node:child_process';
spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname, ...process.argv.slice(2)], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`;
const SERVER = `import { createServer } from 'node:http';
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
console.log('stub listening on', port);
createServer((req, res) => res.end(JSON.stringify({ port, strictPort: args.includes('--strictPort') }))).listen(port, 'localhost');
`;
const FETCH_APP = `const args = process.argv.slice(2);
const res = await fetch(args[args.indexOf('--app-url') + 1]);
console.log(await res.text());
`;

function stubProfile(t, launcher = LAUNCHER) {
  const dir = tempDir(t, 'app-server-');
  writeFileSync(path.join(dir, 'launcher.mjs'), launcher);
  writeFileSync(path.join(dir, 'server.mjs'), SERVER);
  writeFileSync(path.join(dir, 'fetch-app.mjs'), FETCH_APP);
  writeFileSync(path.join(dir, 't.md'), '---\nid: T9\nrepo: stub\nworktree: /wt\nlane: S\nstates:\n  - modal.a\n---\nx\n');
  const profile = { name: 'stub', baseBranch: 'dev', gates: [], design: 'd', appUrl: 'http://localhost:5174', appStart: `node ${path.join(dir, 'launcher.mjs')} --strictPort` };
  return { dir, profile, logFile: path.join(dir, 'app.log') };
}

const portOf = (url) => Number(new URL(url).port);

test('withApp serves the profile app on a free port, hands its URL to the fidelity step, and frees the port after a pass and a failure', async (t) => {
  const { dir, profile, logFile } = stubProfile(t);
  let passedUrl;
  const result = await withApp({ profile, worktree: dir, logFile }, (url) => {
    passedUrl = url;
    const [fidelity] = gateSteps({ worktree: dir, profile, taskFile: path.join(dir, 't.md'), appUrl: url, designScript: path.join(dir, 'fetch-app.mjs') }).filter((s) => s.needsApp);
    return fidelity.run();
  });
  assert.equal(result.ok, true, result.output);
  assert.ok(portOf(passedUrl) >= 5190 && ![5174, 8080].includes(portOf(passedUrl)), passedUrl);
  assert.deepEqual(JSON.parse(result.output), { port: portOf(passedUrl), strictPort: true });
  assert.equal(await isPortFree(portOf(passedUrl)), true);

  let failedUrl;
  await assert.rejects(
    withApp({ profile, worktree: dir, logFile }, async (url) => {
      failedUrl = url;
      throw new Error('fidelity blew up');
    }),
    /fidelity blew up/,
  );
  assert.equal(await isPortFree(portOf(failedUrl)), true);
});

test('withApp stops the app and frees the port when the gate gets SIGTERM mid-run', async (t) => {
  const { dir, profile, logFile } = stubProfile(t);
  let url;
  await assert.rejects(
    withApp({ profile, worktree: dir, logFile }, (appUrl, signal) => {
      url = appUrl;
      process.kill(process.pid, 'SIGTERM');
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(0)));
    }),
    /gate interrupted by SIGTERM/,
  );
  assert.equal(await isPortFree(portOf(url)), true);
});

test('withApp fails with the server output tail when the app exits before answering', async (t) => {
  const { dir, profile, logFile } = stubProfile(t, "console.log('vite: port in use'); process.exit(1);\n");
  await assert.rejects(
    withApp({ profile, worktree: dir, logFile, timeoutMs: 10_000 }, () => assert.fail('run must not be called')),
    /app exited \(1\) before answering http:\/\/localhost:\d+\/; last server output .*\nvite: port in use/,
  );
});

test('findFreePort starts at the app\'s first port and skips its reserved ones', async () => {
  const first = 47190;
  const port = await findFreePort({ first, reserved: [first, first + 1] });
  assert.ok(port >= first + 2, `got ${port}`);
});
