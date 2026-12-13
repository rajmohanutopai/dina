/**
 * Rewrite the per-row block of packages/core/src/auth/authz.dfy from the
 * live rule table.
 *
 * Dafny cannot unfold a 150-row constant on its own, so the proof checks
 * the table one row at a time: a lemma with one case per row index. That
 * case list, and the indices of the rows the rule-order proofs lean on,
 * come from here. Run it after adding, removing or moving a rule:
 *
 *   npx tsx scripts/verify/authz_rows.mts
 *
 * then `lsc check --backend=dafny packages/core/src/auth/authz.ts`.
 * See docs/VERIFICATION.md.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsPath = join(root, 'packages/core/src/auth/authz.ts');
const dfyPath = join(root, 'packages/core/src/auth/authz.dfy');

const mod = await import(tsPath);
const api = (typeof mod.getAuthorizationMatrix === 'function' ? mod : mod.default) as {
  getAuthorizationMatrix(): Record<string, string[]>;
};
// One key per rule, in table order (composite keys keep them distinct).
const keys = Object.keys(api.getAuthorizationMatrix());

function rowOf(key: string): number {
  const i = keys.indexOf(key);
  if (i < 0) throw new Error(`authz_rows: no rule keyed ${key}`);
  return i;
}

// The narrower rule each ordering proof needs to come first.
const serviceDecisions = rowOf('/v1/contacts/service-decisions');
const personaAccess = rowOf('/v1/agent/persona-access');

const matrix = api.getAuthorizationMatrix();

/** The prefix part of a matrix key: `prefix[*suffix][:segment][ [METHOD]]`. */
function prefixOf(key: string): string {
  return key
    .replace(/ \[[A-Z]+\]$/, '')
    .replace(/:segment$/, '')
    .split('*')[0]!;
}

/** Index of the first character where two strings differ, if neither extends the other. */
function firstDiff(a: string, b: string): number | null {
  const n = Math.min(a.length, b.length);
  for (let k = 0; k < n; k++) if (a[k] !== b[k]) return k;
  return null;
}

// Paths only admin may reach; mirrors RowOk in authz.dfy.
const adminOnly = [
  '/v1/persona/unlock',
  '/v1/persona/lock',
  '/v1/export',
  '/v1/import',
  '/v1/pair/initiate',
];

/**
 * Z3 will not search for the character that tells two string literals
 * apart, so each row names it wherever RowOk needs the two prefixes to be
 * unrelated. Dafny checks every hint; none is trusted.
 */
function hints(i: number, key: string): string[] {
  const prefix = prefixOf(key);
  const allowed = matrix[key]!;
  const needs: string[] = [];
  if (allowed.some((c) => c !== 'admin')) needs.push(...adminOnly);
  if (allowed.includes('brain') && i <= serviceDecisions)
    needs.push('/v1/contacts/service-decisions');
  if (allowed.includes('agent') && i <= personaAccess) needs.push('/v1/agent/persona-access');
  const out: string[] = [];
  for (const guarded of needs) {
    const k = firstDiff(prefix, guarded);
    if (k !== null) out.push(`assert r.prefix[${k}] != ${JSON.stringify(guarded)}[${k}];`);
  }
  return out;
}

// One lemma per row keeps each proof task small: it looks the row up once
// and carries only that row's hints.
const rowLemmas = keys
  .map((key, i) => {
    const h = hints(i, key);
    return [
      `// ${key}`,
      `lemma Row${i}()`,
      `  ensures RowOk(${i}, AUTHZ_RULES[${i}])`,
      `{`,
      `  KeyRows();`,
      `  var r := AUTHZ_RULES[${i}];`,
      ...h.map((line) => `  ${line}`),
      `}`,
    ].join('\n');
  })
  .join('\n\n');

const cases = keys
  .map((_, i) => `  ${i === 0 ? 'if' : 'else if'} i == ${i} { Row${i}(); }`)
  .join('\n');

const block = `// BEGIN rows: written by scripts/verify/authz_rows.mts; do not edit by hand.
const RULE_COUNT := ${keys.length}
const SERVICE_DECISIONS_ROW := ${serviceDecisions}
const PERSONA_ACCESS_ROW := ${personaAccess}

lemma KeyRows()
  ensures |AUTHZ_RULES| == RULE_COUNT
  ensures AUTHZ_RULES[SERVICE_DECISIONS_ROW] == AuthzRule("/v1/contacts/service-decisions", None, None, None, None, AUTHZ_RULES[SERVICE_DECISIONS_ROW].allowed)
  ensures AUTHZ_RULES[PERSONA_ACCESS_ROW] == AuthzRule("/v1/agent/persona-access", None, None, Some(true), None, AUTHZ_RULES[PERSONA_ACCESS_ROW].allowed)
{
}

${rowLemmas}

lemma RowIsOk(i: nat)
  requires i < |AUTHZ_RULES|
  ensures RowOk(i, AUTHZ_RULES[i])
{
  KeyRows();
${cases}
}
// END rows`;

const dfy = readFileSync(dfyPath, 'utf8');
const begin = dfy.indexOf('// BEGIN rows');
const end = dfy.indexOf('// END rows');
if (begin < 0 || end < 0)
  throw new Error('authz_rows: BEGIN/END rows markers missing from authz.dfy');
writeFileSync(dfyPath, dfy.slice(0, begin) + block + dfy.slice(end + '// END rows'.length));
console.log(
  `authz_rows: ${keys.length} rows; service-decisions at ${serviceDecisions}, persona-access at ${personaAccess}`,
);
