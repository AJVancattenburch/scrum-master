import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { auditReport, bucketNeed, campLinks, runDataAudit } from '../lib/data-needs-audit.mjs';

const FIX = fileURLToPath(new URL('./fixtures/audit/', import.meta.url));
const { schemas } = yaml.load(readFileSync(path.join(FIX, 'openapi.yaml'), 'utf8')).components;
const need = (id, field, extra = {}) => ({ id, task: 'T9', field, status: 'open', spec: '', ...extra });

test('all four buckets', () => {
  assert.equal(bucketNeed(need('D1', 'visit.visitDate'), schemas).bucket, 'SERVED');
  assert.equal(bucketNeed(need('D2', 'x.lastSyncedAt'), schemas).bucket, 'SPEC_ONLY');
  assert.equal(bucketNeed(need('D3', 'x.nope'), schemas).bucket, 'NOT_IN_SPEC');
  assert.deepEqual(bucketNeed(need('D4', 'x.followUp'), schemas), { bucket: 'AMBIGUOUS', where: ['InsightBridging.followUp', 'Visit.followUp'] });
  assert.equal(bucketNeed(need('D4', 'x.followUp', { spec: 'Visit.followUp' }), schemas).bucket, 'SERVED');
  assert.equal(bucketNeed(need('D5', 'x', { spec: 'Visit.nope' }), schemas).bucket, 'NOT_IN_SPEC');
});

test('camp links by D-id and task id, open ajv items only', async () => {
  const { loadCamp } = await import(path.join(FIX, 'camp/scripts/camp/load.js'));
  assert.deepEqual(campLinks(need('D2', 'f'), loadCamp().items), { linked: ['AJV-1'], related: [] });
  assert.deepEqual(campLinks(need('D1', 'f'), loadCamp().items), { linked: [], related: ['AJV-1'] });
});

test('report: manual-check first line, open needs only, missing paths are errors', async () => {
  const board = { dataNeeds: [need('D2', 'x.lastSyncedAt'), need('D7', 'x.visitDate', { status: 'resolved' })] };
  const md = await runDataAudit({ board, gatewayRoot: FIX, campRoot: path.join(FIX, 'camp'), date: '2026-11-28', openapiPath: path.join(FIX, 'openapi.yaml') });
  assert.match(md.split('\n')[0], /SERVED is per spec only/);
  assert.match(md, /D2 .*SPEC_ONLY.*AJV-1/);
  assert.doesNotMatch(md, /D7/);
  await assert.rejects(runDataAudit({ board, gatewayRoot: '/nope', campRoot: path.join(FIX, 'camp'), date: 'd' }), /cannot read OpenAPI spec \/nope\/api\/openapi\.yaml/);
  await assert.rejects(runDataAudit({ board, gatewayRoot: FIX, campRoot: '/nope', date: 'd', openapiPath: path.join(FIX, 'openapi.yaml') }), /cannot load camp loader \/nope\/scripts\/camp\/load\.js/);
});

test('report escapes a pipe inside a field so the row keeps its columns', () => {
  const report = auditReport({ needs: [need('D3', 'goal.status met|unmet')], schemas: {}, items: [], date: '2026-01-01' });
  const row = report.split('\n').find((l) => l.startsWith('| D3 '));
  assert.match(row, /met\\\|unmet/);
  assert.equal(row.split(/(?<!\\)\|/).length, 8);
});
