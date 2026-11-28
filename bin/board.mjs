#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOARD_PATH as boardPath, BoardError, addItem, listLines, loadBoard, moveTask, saveBoard, updateItem } from '../lib/board-store.mjs';
import { flag, printError } from '../lib/cli.mjs';
import { runDataAudit } from '../lib/data-needs-audit.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const USAGE = 'usage: board.mjs add <list> k=v… | set <id> k=v… | move <id> <index> | list [list] [--open] | data-audit [--gateway <path>] [--camp <path>]';

function parsePairs(pairs) {
  return Object.fromEntries(pairs.map((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) throw new BoardError(`expected key=value, got "${pair}"`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
}

async function mutate(change) {
  const board = loadBoard(boardPath);
  const result = change(board);
  await saveBoard(boardPath, board);
  return result;
}

const commands = {
  add: async (list, ...pairs) => console.log((await mutate((board) => addItem(board, list, parsePairs(pairs)))).id),
  set: (id, ...pairs) => mutate((board) => updateItem(board, id, parsePairs(pairs))),
  move: (id, index) => mutate((board) => moveTask(board, id, Number(index))),
  list: (...args) => {
    const [list] = args.filter((arg) => arg !== '--open');
    for (const line of listLines(loadBoard(boardPath), list, args.includes('--open'))) console.log(line);
  },
  'data-audit': async (...args) => {
    if (args.includes('--snowflake')) throw new BoardError('--snowflake: Tier B is deferred (spec 9); run Tier A only');
    const gatewayRoot = path.resolve(flag(args, '--gateway', USAGE) ?? path.resolve(root, '../monitiv-gateway'));
    const campRoot = path.resolve(flag(args, '--camp', USAGE) ?? path.resolve(root, '../wagon-circle'));
    const date = new Date().toISOString().slice(0, 10);
    const board = loadBoard(boardPath);
    let report;
    try {
      report = await runDataAudit({ board, gatewayRoot, campRoot, date });
    } catch (err) {
      printError(err);
      process.exit(1);
    }
    const out = path.join(process.env.AUDIT_DIR ?? path.join(root, 'tickets'), `data-needs-audit-${date}.md`);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, report);
    console.log(out);
  },
};

const [command, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, command)) {
  console.error(USAGE);
  process.exit(1);
}
try {
  await commands[command](...args);
} catch (err) {
  if (!(err instanceof BoardError)) throw err;
  console.error(err.message);
  process.exit(1);
}
