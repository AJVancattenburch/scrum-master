const KINDS = ['data-gap', 'technical-limit', 'visual'];
const GRAMMAR = 'state | kind | message | C<n> | reason[ | approvedBy: …]';

// Data classification: a deviation's message can quote app text (a dump key), which may be PHI;
// it lives only in the gitignored task file and the gate's local log.
export function parseDeviation(line) {
  const parts = line.split(' | ').map((p) => p.trim());
  if (parts.length < 5 || parts.length > 6) throw new Error(`deviation needs "${GRAMMAR}" (a message containing " | " can't be deviated): ${line}`);
  const [state, kind, message, cleanup, reason, approvedBy = null] = parts;
  if (!KINDS.includes(kind)) throw new Error(`deviation kind must be ${KINDS.join('|')}: ${line}`);
  if (!/^C\d+$/.test(cleanup)) throw new Error(`deviation cleanup must be C<n>: ${line}`);
  if (!reason) throw new Error(`deviation needs a reason: ${line}`);
  return { state, kind, message, cleanup, reason, approvedBy, line };
}

export const deviationsFor = (lines = [], state) => lines.map(parseDeviation).filter((d) => d.state === state);

// Spec 4 / R11: the orchestrator never infers PM approval, so only the app's recorded forms count.
function approvalFailure(approvedBy, pattern) {
  if (pattern === undefined) return 'app.json has no "approvedBy", so no visual deviation can be approved';
  if (!new RegExp(`^approvedBy: (${pattern})const KINDS = ['data-gap', 'technical-limit', 'visual'];
const GRAMMAR = 'state | kind | message | C<n> | reason[ | approvedBy: …]';

// Data classification: a deviation's message can quote app text (a dump key), which may be PHI;
// it lives only in the gitignored task file and the gate's local log.
export function parseDeviation(line) {
  const parts = line.split(' | ').map((p) => p.trim());
  if (parts.length < 5 || parts.length > 6) throw new Error(`deviation needs "${GRAMMAR}" (a message containing " | " can't be deviated): ${line}`);
  const [state, kind, message, cleanup, reason, approvedBy = null] = parts;
  if (!KINDS.includes(kind)) throw new Error(`deviation kind must be ${KINDS.join('|')}: ${line}`);
  if (!/^C\d+$/.test(cleanup)) throw new Error(`deviation cleanup must be C<n>: ${line}`);
  if (!reason) throw new Error(`deviation needs a reason: ${line}`);
  return { state, kind, message, cleanup, reason, approvedBy, line };
}

export const deviationsFor = (lines = [], state) => lines.map(parseDeviation).filter((d) => d.state === state);

).test(approvedBy ?? '')) return `visual deviation needs approvedBy matching app.json "approvedBy" (${pattern})`;
  return null;
}

export function applyDeviations(messages, deviations, board, approvedBy) {
  const open = new Set((board.cleanup ?? []).filter((c) => c.status === 'open').map((c) => c.id));
  const failures = [];
  for (const d of deviations) {
    if (!open.has(d.cleanup)) failures.push(`invalid deviation (${d.cleanup} is not an open cleanup item): ${d.line}`);
    const approval = d.kind === 'visual' && approvalFailure(d.approvedBy, approvedBy);
    if (approval) failures.push(`invalid deviation (${approval}): ${d.line}`);
    if (!messages.includes(d.message)) failures.push(`stale deviation (matches no current message): ${d.line}`);
  }
  const covered = new Set(deviations.map((d) => d.message));
  const style = messages.filter((m) => m !== 'pixel');
  const deviated = style.filter((m) => covered.has(m));
  for (const m of style) if (!covered.has(m)) failures.push(`FAIL ${m}`);
  if (messages.includes('pixel')) {
    // Spec 4: pixel noise is excusable only once every style difference behind it is accounted for.
    if (covered.has('pixel') && deviated.length === style.length) deviated.push('pixel');
    else failures.push('FAIL pixel');
  }
  return { failures, deviated };
}
