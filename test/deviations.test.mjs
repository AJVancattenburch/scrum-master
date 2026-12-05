import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveApp } from '../lib/app.mjs';
import { applyDeviations, deviationsFor, parseDeviation } from '../lib/deviations.mjs';

const board = { cleanup: [{ id: 'C1', status: 'open' }, { id: 'C2', status: 'resolved' }] };
const MSG = 'span Synced color design=rgba(1,1,1,1) app=rgba(2,2,2,1)';
const dev = (msg, extra = '') => `modal.notes | data-gap | ${msg} | C1 | lastSyncedAt not served${extra}`;

test('parseDeviation reads the five or six fields and rejects bad grammar', () => {
  assert.deepEqual(parseDeviation(dev(MSG)), { state: 'modal.notes', kind: 'data-gap', message: MSG, cleanup: 'C1', reason: 'lastSyncedAt not served', approvedBy: null, line: dev(MSG) });
  assert.throws(() => parseDeviation('modal.notes | data-gap | m | C1'), /deviation needs/);
  assert.throws(() => parseDeviation('modal.notes | cosmetic | m | C1 | r'), /kind must be/);
  assert.throws(() => parseDeviation('modal.notes | data-gap | m | 7 | r'), /cleanup must be C<n>/);
  assert.deepEqual(deviationsFor([dev(MSG), 'drawer.x | data-gap | m | C1 | r'], 'modal.notes').map((d) => d.state), ['modal.notes']);
});

test('a fully deviated state passes; an undeviated message fails', () => {
  assert.deepEqual(applyDeviations([MSG], deviationsFor([dev(MSG)], 'modal.notes'), board), { failures: [], deviated: [MSG] });
  assert.deepEqual(applyDeviations([MSG, 'extra "p x"'], deviationsFor([dev(MSG)], 'modal.notes'), board).failures, ['FAIL extra "p x"']);
});

test('invalid deviations fail: cleanup not open, visual without approval, stale', () => {
  const notOpen = applyDeviations([MSG], deviationsFor([dev(MSG).replace('C1', 'C2')], 'modal.notes'), board).failures;
  assert.ok(notOpen.some((f) => /C2 is not an open cleanup item/.test(f)));
  const visual = `modal.notes | visual | ${MSG} | C1 | blocker`;
  const { approvedBy } = resolveApp('web-insight');
  const visualFailures = (line, pattern) => applyDeviations([MSG], deviationsFor([line], 'modal.notes'), board, pattern).failures;
  assert.ok(visualFailures(visual, approvedBy).some((f) => /visual deviation needs approvedBy/.test(f)));
  assert.deepEqual(visualFailures(`${visual} | approvedBy: camp AJV-031`, approvedBy), []);
  assert.deepEqual(visualFailures(`${visual} | approvedBy: Brookie (PM), relayed by user, 2026-11-28`, approvedBy), []);
  assert.ok(visualFailures(`${visual} | approvedBy: me`, approvedBy).some((f) => /approvedBy/.test(f)));
  assert.deepEqual(visualFailures(`${visual} | approvedBy: camp AJV-12`, undefined), [`invalid deviation (app.json has no "approvedBy", so no visual deviation can be approved): ${visual} | approvedBy: camp AJV-12`]);
  assert.ok(applyDeviations([], deviationsFor([dev(MSG)], 'modal.notes'), board).failures.some((f) => /stale deviation/.test(f)));
});

test('pixel is deviated only when every style message is deviated and a pixel line exists', () => {
  const lines = [dev(MSG), dev('pixel')];
  assert.deepEqual(applyDeviations([MSG, 'pixel'], deviationsFor(lines, 'modal.notes'), board).failures, []);
  const partial = applyDeviations([MSG, 'extra "p x"', 'pixel'], deviationsFor(lines, 'modal.notes'), board).failures;
  assert.ok(partial.includes('FAIL pixel'));
});
