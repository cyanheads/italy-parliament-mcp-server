/** @fileoverview Verify official Senate links to Camera people in both directions. */

import { cameraWhere } from './camera-sparql.js';
import { cameraDeputyPrefix, type MemberId, matchMemberId, parseMemberId } from './identifiers.js';
import type { Notice } from './pagination.js';
import { batchSenateQuery, type Chamber, select, sparqlPrefixes } from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

export const cameraDeputy =
  '?person a foaf:Person; ocd:rif_mandatoCamera ?mandate . ?deputy a ocd:deputato; ocd:rif_mandatoCamera ?mandate; ocd:rif_leg ?term .';
export const senateMandate =
  '?person osr:mandato ?mandate . ?mandate osr:legislatura ?term . FILTER(STRSTARTS(STR(?mandate), "http://dati.senato.it/mandato/S_"))';
const memberTtlMs = 6 * 60 * 60 * 1000;
const memberBatchSize = 12;

/** Both IDs are normalized with the same selector parser used at the public boundary. */
export interface MemberIds {
  alternate?: MemberId;
  camera?: MemberId;
  notices: Notice[];
  requested: MemberId;
  senato?: MemberId;
}

function withMemberPrefixes(query: string): string {
  const memberPrefixes = sparqlPrefixes(query);
  return memberPrefixes ? `${memberPrefixes} ${query}` : query;
}

/** Read member records from a chamber with its native graph and prefixes. */
export async function memberRows(
  chamber: Chamber,
  query: string,
  signal: AbortSignal,
  ttlMs = memberTtlMs,
) {
  return (await select(chamber, withMemberPrefixes(query), signal, { ttlMs })).rows;
}

/** Batch a Senate member query so every serialized GET URL stays within the gateway ceiling. */
export async function senateMemberRows<T>(
  items: readonly T[],
  build: (batch: readonly T[]) => string,
  signal: AbortSignal,
  ttlMs = memberTtlMs,
) {
  const batches = batchSenateQuery(items, (batch) => withMemberPrefixes(build(batch)));
  return (
    await Promise.all(batches.map(({ query }) => select('senato', query, signal, { ttlMs })))
  ).flatMap(({ rows }) => rows);
}

/** Produce a Camera VALUES set from normalized member IRIs. */
export function memberValues(ids: readonly MemberId[]): string {
  return ids.map(({ uri }) => `<${uri}>`).join(' ');
}

/** Restrict a Senate query to normalized member IRIs without VALUES. */
export function senateMembers(ids: readonly MemberId[]): string {
  return `FILTER(?person IN (${ids.map(({ uri }) => `<${uri}>`).join(', ')}))`;
}

/** Bound the identity sets sent in Camera hydration queries. */
export function memberBatches(ids: readonly MemberId[]): MemberId[][] {
  const batches: MemberId[][] = [];
  for (let start = 0; start < ids.length; start += memberBatchSize) {
    batches.push(ids.slice(start, start + memberBatchSize));
  }
  return batches;
}

interface VerifiedLink {
  notices: Notice[];
  people: Map<string, MemberId>;
}
interface Counterpart {
  alternate?: MemberId;
  notices: Notice[];
}

const cameraMandatePrefix = 'http://dati.senato.it/mandato/C_';
const cameraTarget =
  /^https?:\/\/dati\.camera\.it\/ocd\/deputato\.rdf\/dr?\d+_([1-9]\d*|costituente|k(?:[1-9]|[12]\d|30))$/u;
const senateTerm = /^http:\/\/dati\.senato\.it\/mandato\/C_([^_]+)_\d+_\d+$/u;
const crosswalkPattern = `?person osr:mandato ?mandate . FILTER(STRSTARTS(STR(?mandate), "${cameraMandatePrefix}")) OPTIONAL { ?mandate owl:sameAs ?target }`;

async function verifiedDeputies(uris: readonly string[], signal: AbortSignal) {
  if (!uris.length) return new Map<string, MemberId>();
  const rows = await memberRows(
    'camera',
    `SELECT DISTINCT ?deputy ?person ${cameraWhere(`VALUES ?deputy { ${uris.map((uri) => `<${uri}>`).join(' ')} } ${cameraDeputy}`)}`,
    signal,
  );
  const verified = new Map<string, MemberId>();
  for (const row of rows) {
    const deputy = row.deputy?.value;
    const person = row.person?.value;
    if (!deputy || !person || !cameraTarget.test(deputy)) continue;
    const id = parseMemberId(deputy);
    if (id.uri === person) verified.set(deputy, id);
  }
  return verified;
}

async function verifySenators(
  ids: readonly MemberId[],
  signal: AbortSignal,
): Promise<Map<string, VerifiedLink>> {
  const links = new Map<string, VerifiedLink>(
    ids.map(({ key }) => [key, { people: new Map(), notices: [] }]),
  );
  if (!ids.length) return links;
  const rows = await senateMemberRows(
    ids,
    (batch) =>
      `SELECT DISTINCT ?person ?mandate ?target WHERE { ${crosswalkPattern} ${senateMembers(batch)} }`,
    signal,
  );
  const targets = new Map<string, string>();
  for (const row of rows) {
    const target = row.target?.value;
    if (row.target?.type === 'uri' && target && cameraTarget.test(target)) {
      targets.set(target, target.replace(/^https:/u, 'http:'));
    }
  }
  const checked = await verifiedDeputies([...new Set(targets.values())], signal);
  const reconstructed = new Map<string, { mandate: string; alternative: string }[]>();
  for (const row of rows) {
    const person = row.person?.value;
    const target = row.target?.value;
    const term = row.mandate && senateTerm.exec(row.mandate.value)?.[1];
    if (!person || !target || cameraTarget.exec(target)?.[1] !== term) continue;
    const match = targets.get(target);
    const verified = match && checked.get(match);
    const senator = matchMemberId(person);
    if (verified && senator?.chamber === 'senato')
      links.get(senator.key)?.people.set(verified.key, verified);
  }
  for (const row of rows) {
    const person = row.person?.value;
    const mandate = row.mandate?.value;
    if (!person || !mandate) continue;
    const senator = matchMemberId(person);
    if (senator?.chamber !== 'senato') continue;
    const key = senator.key;
    const link = links.get(key);
    if (!link) continue;
    const term = senateTerm.exec(mandate)?.[1];
    const only = link.people.size === 1 ? link.people.values().next().value : undefined;
    const target = row.target?.value;
    const match = target && targets.get(target);
    if (match && checked.has(match) && cameraTarget.exec(match)?.[1] === term) continue;
    if (only && term && /^(?:\d+|costituente|k\d+)$/u.test(term)) {
      const alternative = `${cameraDeputyPrefix(only)}${term}`;
      const efforts = reconstructed.get(key) ?? [];
      efforts.push({ mandate: target ?? mandate, alternative });
      reconstructed.set(key, efforts);
    } else {
      link.notices.push({
        code: 'unresolved_member_link',
        message: `Camera mandate link ${target ?? mandate} could not be verified for ${key}.`,
      });
    }
  }
  const rebuilt = await verifiedDeputies(
    [...new Set([...reconstructed.values()].flat().map(({ alternative }) => alternative))],
    signal,
  );
  for (const [key, records] of reconstructed) {
    for (const { mandate, alternative } of records) {
      links.get(key)?.notices.push(
        rebuilt.has(alternative)
          ? {
              code: 'reconstructed_member_link',
              message: `The published Camera link ${mandate} was replaced with verified mandate ${alternative} for ${key}.`,
            }
          : {
              code: 'unresolved_member_link',
              message: `Camera mandate link ${mandate} could not be verified for ${key}.`,
            },
      );
    }
  }
  return links;
}

/** Resolve verified Camera counterparts for a batch of Senate members. */
export async function cameraCounterparts(
  ids: readonly MemberId[],
  signal: AbortSignal,
): Promise<Map<string, Counterpart>> {
  const verified = await verifySenators(ids, signal);
  return new Map(
    ids.map((id) => {
      const evidence = verified.get(id.key);
      const alternate =
        evidence?.people.size === 1 ? evidence.people.values().next().value : undefined;
      const notices = [...(evidence?.notices ?? [])];
      if (evidence && evidence.people.size > 1) {
        notices.push({
          code: 'ambiguous_member_link',
          message: `Published links for ${id.key} resolve to multiple Camera people.`,
        });
      }
      return [id.key, { ...(alternate && { alternate }), notices }];
    }),
  );
}

/** Find senators by published Camera links, then confirm each reverse candidate end to end. */
export async function senateCounterparts(
  ids: readonly MemberId[],
  signal: AbortSignal,
): Promise<Map<string, Counterpart>> {
  if (!ids.length) return new Map();
  const candidates = await senateMemberRows(
    ids,
    (batch) => {
      const targetPattern = `^https?://dati[.]camera[.]it/ocd/deputato[.]rdf/d(${batch.map(({ id }) => id.replace(/^pr/u, 'r')).join('|')})_`;
      return `SELECT DISTINCT ?person ?target WHERE { ?person osr:mandato ?mandate . ?mandate owl:sameAs ?target . FILTER(STRSTARTS(STR(?mandate), ${rdfLiteral(cameraMandatePrefix)})) FILTER(REGEX(STR(?target), ${rdfLiteral(targetPattern)})) }`;
    },
    signal,
  );
  const byCamera = new Map<string, Map<string, MemberId>>();
  const senators = new Map<string, MemberId>();
  for (const row of candidates) {
    const person = row.person?.value;
    const target = row.target?.value;
    if (!person || !target || !cameraTarget.test(target)) continue;
    const senator = matchMemberId(person);
    if (senator?.chamber !== 'senato') continue;
    const camera = parseMemberId(target);
    const matches = byCamera.get(camera.key) ?? new Map<string, MemberId>();
    matches.set(senator.key, senator);
    byCamera.set(camera.key, matches);
    senators.set(senator.key, senator);
  }
  const verified = await cameraCounterparts([...senators.values()], signal);
  return new Map(
    ids.map((id) => {
      const candidates = [...(byCamera.get(id.key)?.values() ?? [])];
      const matches = candidates.filter(
        (senator) => verified.get(senator.key)?.alternate?.key === id.key,
      );
      const notices = candidates.flatMap((senator) => verified.get(senator.key)?.notices ?? []);
      if (matches.length > 1) {
        notices.push({
          code: 'ambiguous_member_link',
          message: `Published links for ${id.key} resolve to multiple senators.`,
        });
      }
      return [
        id.key,
        { ...(matches.length === 1 && matches[0] && { alternate: matches[0] }), notices },
      ];
    }),
  );
}

/** Resolve an explicitly supplied identity and its verified alternate. */
export async function resolveMemberIds(
  requested: MemberId,
  signal: AbortSignal,
): Promise<MemberIds> {
  const links =
    requested.chamber === 'camera'
      ? await senateCounterparts([requested], signal)
      : await cameraCounterparts([requested], signal);
  const alternate = links.get(requested.key)?.alternate;
  return {
    requested,
    [requested.chamber]: requested,
    ...(alternate && { alternate, [alternate.chamber]: alternate }),
    notices: links.get(requested.key)?.notices ?? [],
  };
}
