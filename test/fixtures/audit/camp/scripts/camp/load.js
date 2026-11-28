// Stub of wagon-circle's read-only loader, shaped like the real return value: { items, teams, problems }.
export function loadCamp() {
  const items = [
    { team: 'ajv', status: 'open', path: 'ajv/requests/AJV-1.md', meta: { id: 'AJV-1', refs: ['T9', 'D2'] } },
    { team: 'ajv', status: 'closed', path: 'ajv/requests/AJV-2.md', meta: { id: 'AJV-2', refs: ['D1'] } },
    { team: 'web', status: 'open', path: 'web/x.md', meta: { id: 'WEB-1', refs: ['D1'] } },
  ];
  return { items, teams: [], problems: [] };
}
