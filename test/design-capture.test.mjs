import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkCoverage, loadInventory } from '../lib/design-capture.mjs';

const state = (extra = {}) => ({ id: 'modal.notes', kind: 'modal', route: '/', steps: [], target: '.modal', covers: ['state:modalOpen'], ...extra });
function inventoryDir(t, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (value !== undefined) writeFileSync(path.join(dir, 'inventory.json'), typeof value === 'string' ? value : JSON.stringify(value));
  return dir;
}

test('loadInventory returns null without a file and the entries with one', (t) => {
  assert.equal(loadInventory(inventoryDir(t)), null);
  assert.deepEqual(loadInventory(inventoryDir(t, { states: [state()] })), { states: [state()], exclusions: [] });
});

test('loadInventory names the entry and field that are invalid', (t) => {
  const bad = [
    [{ states: [state({ id: 'Notes' })] }, /states\[0\] \(Notes\): id must be dotted lowercase/],
    [{ states: [state(), state()] }, /states\[1\] \(modal\.notes\): duplicate id/],
    [{ states: [state({ kind: 'page' })] }, /kind must be one of screen, modal/],
    [{ states: [state({ target: '' })] }, /target must be a selector/],
    [{ states: [state({ covers: 'x' })] }, /covers must be an array/],
    [{ states: [state({ covers: [1] })] }, /covers must be an array of strings/],
    [{ states: [], exclusions: [{ unit: 'state:x' }] }, /exclusions\[0\]: needs unit and reason/],
    [{}, /"states" must be an array/],
    [{ states: [state({ id: 'Modal.notes' })] }, /id must be dotted lowercase/],   // kills uppercase and the ^ anchor
    [{ states: [state({ id: 'modal.notes!' })] }, /id must be dotted lowercase/],  // kills the $ anchor
    [{ states: [state({ route: 1 })] }, /route must be a string/],
    [{ states: [state({ steps: 'x' })] }, /steps must be an array/],
    [{ states: [state({ target: 1 })] }, /target must be a selector/],
    [{ states: [], exclusions: [{ reason: 'r' }] }, /exclusions\[0\]: needs unit and reason/],
    [{ states: [], exclusions: {} }, /"exclusions" must be an array/],
    [null, /"states" must be an array/],
  ];
  for (const [value, re] of bad) assert.throws(() => loadInventory(inventoryDir(t, value)), re);
  assert.throws(() => loadInventory(inventoryDir(t, '{')), (err) => /is not valid JSON$/.test(err.message) && err.cause instanceof SyntaxError);
});

test('loadInventory reports a read failure distinctly from a parse failure', (t) => {
  const dir = inventoryDir(t);
  // inventory.json as a directory triggers EISDIR, not a SyntaxError; the message must say so.
  mkdirSync(path.join(dir, 'inventory.json'));
  assert.throws(
    () => loadInventory(dir),
    (err) => /could not be read$/.test(err.message) && !(err.cause instanceof SyntaxError),
  );
});

test('checkCoverage reports uncovered units and stale exclusions', () => {
  const inventory = { states: [state()], exclusions: [{ unit: 'hover:gone', reason: 'removed' }, { unit: 'state:debug', reason: 'dev only' }] };
  assert.deepEqual(checkCoverage(['state:modalOpen', 'state:debug', 'state:view'], inventory), { uncovered: ['state:view'], stale: ['hover:gone'] });
});

test('checkCoverage sorts stale exclusions regardless of inventory order', () => {
  const inventory = { states: [state()], exclusions: [{ unit: 'state:z', reason: 'r' }, { unit: 'state:a', reason: 'r' }] };
  assert.deepEqual(checkCoverage([], inventory).stale, ['state:a', 'state:z']);
});

test('checkCoverage treats unnameable setState and scoped hover units as opaque strings', () => {
  const inventory = { states: [state({ covers: ['state:modalOpen', 'hover:r.onEnter'] })], exclusions: [{ unit: 'state:?abcd1234', reason: 'dev only' }] };
  assert.deepEqual(
    checkCoverage(['state:?abcd1234', 'hover:r.onEnter', 'state:?deadbeef'], inventory),
    { uncovered: ['state:?deadbeef'], stale: [] },
  );
});
