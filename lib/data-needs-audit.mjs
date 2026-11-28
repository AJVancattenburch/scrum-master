import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

const HEADER = 'SERVED is per spec only; confirming it against Go code (stubs.go, Snowflake repos) stays manual.';

export function bucketNeed(need, schemas) {
  const prop = (s, p) => schemas[s]?.properties?.[p];
  let where;
  if (need.spec) {
    const [s, p] = need.spec.split('.');
    where = prop(s, p) ? [need.spec] : [];
  } else {
    const last = need.field.split('.').at(-1);
    where = Object.keys(schemas).filter((s) => prop(s, last)).map((s) => `${s}.${last}`);
  }
  if (!where.length) return { bucket: 'NOT_IN_SPEC', where };
  if (where.length > 1) return { bucket: 'AMBIGUOUS', where };
  const [s, p] = where[0].split('.');
  return { bucket: /not yet served/i.test(prop(s, p).description ?? '') ? 'SPEC_ONLY' : 'SERVED', where };
}

export function campLinks(need, items) {
  const open = items.filter((i) => i.team === 'ajv' && !i.archived && i.status !== 'closed');
  const ids = (pred) => open.filter((i) => pred(i.meta.refs ?? [])).map((i) => i.meta.id);
  return { linked: ids((r) => r.includes(need.id)), related: ids((r) => !r.includes(need.id) && r.includes(need.task)) };
}

// Data classification: field names, schema names and camp item ids only (tooling metadata, no
// customer values); data needs describe shape and source, never values.
export function auditReport({ needs, schemas, items, date }) {
  const lines = [HEADER, '', `# Data-needs audit ${date} (Tier A; Tier B deferred)`, '', '| Need | Task | Field | Bucket | Where | Camp |', '|---|---|---|---|---|---|'];
  for (const n of needs) {
    const { bucket, where } = bucketNeed(n, schemas);
    const { linked, related } = campLinks(n, items);
    const camp = [...linked.map((id) => `linked ${id}`), ...related.map((id) => `task-related ${id}`)].join(', ');
    // Board fields can contain `|` (e.g. enum lists), which would split the markdown row.
    const cells = [n.id, n.task, n.field, bucket, where.join(', '), camp].map((c) => String(c).replaceAll('|', '\\|'));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runDataAudit({ board, gatewayRoot, campRoot, date, openapiPath = path.join(gatewayRoot, 'api', 'openapi.yaml') }) {
  let schemas;
  try {
    schemas = yaml.load(readFileSync(openapiPath, 'utf8')).components.schemas;
  } catch (err) {
    throw new Error(`cannot read OpenAPI spec ${openapiPath}`, { cause: err });
  }
  const loader = path.join(campRoot, 'scripts', 'camp', 'load.js');
  let items;
  try {
    // load.js only reads; build.js moves files in a repo we must not write, so it is never imported (spec 2.10).
    // Data classification: camp items are tooling metadata (ids, refs, status), no customer values.
    items = (await import(pathToFileURL(loader).href)).loadCamp(campRoot).items;
  } catch (err) {
    throw new Error(`cannot load camp loader ${loader}`, { cause: err });
  }
  return auditReport({ needs: board.dataNeeds.filter((n) => n.status === 'open'), schemas, items, date });
}
