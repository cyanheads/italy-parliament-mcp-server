/** @fileoverview Normalize published parliamentary identifiers, values, and official RDF URIs. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { Notice } from './pagination.js';
import type { Chamber } from './sparql-client.js';

export const legislatureSchema = z.union([
  z.int().positive().describe('Numbered legislature of the Italian Republic.'),
  z.literal(['costituente', 'consulta_nazionale']),
  z
    .templateLiteral(['k', z.int().min(1).max(30)])
    .refine((term) => /^k(?:[1-9]|[12]\d|30)$/u.test(term))
    .describe('Kingdom legislature, k1 through k30.'),
]);

export type Legislature = z.infer<typeof legislatureSchema>;

export const cameraLegislatureBase = 'http://dati.camera.it/ocd/legislatura.rdf/';

/** Official Camera legislature URI, such as `.../repubblica_09` or `.../regno_05`. */
export function cameraLegislatureUri(term: Legislature): string {
  const slug =
    typeof term === 'number'
      ? `repubblica_${String(term).padStart(2, '0')}`
      : term.startsWith('k')
        ? `regno_${term.slice(1).padStart(2, '0')}`
        : term;
  return `${cameraLegislatureBase}${slug}`;
}

/**
 * Normalize a published date to a valid `YYYY-MM-DD`. Camera publishes `YYYYMMDD`; Senate signature
 * dates are `xsd:date` literals printed with a midnight time (`2011-03-10 00:00:00.0`). Any other
 * time, a zone offset, or an impossible calendar date leaves the date unknown.
 */
export function isoDate(value: string | undefined): string | undefined {
  return z.iso
    .date()
    .safeParse(
      value
        ?.replace(/^(\d{4})(\d{2})(\d{2})$/u, '$1-$2-$3')
        .replace(/^(\d{4}-\d{2}-\d{2}) 00:00:00(?:\.0+)?$/u, '$1'),
    ).data;
}

/** Strip the damaged trailing date fragment the Camera appends to some organization titles. */
export function organizationName(chamber: Chamber, name: string): string {
  return chamber === 'camera' ? name.replace(/ \(\d{2}\.\d{2}\.\d{4}$/u, '') : name;
}

export interface MemberId {
  chamber: Chamber;
  id: string;
  key: string;
  uri: string;
}

export interface VoteKey {
  chamber: Chamber;
  id: string;
  key: string;
  legislature: number;
  uri: string;
}

export type BillKey =
  | { chamber: Chamber; number: string; legislature?: Legislature; key?: string; uri?: string }
  | {
      chamber: 'senato';
      number?: undefined;
      legislature?: undefined;
      key?: undefined;
      uri: string;
    };

function invalidSelector(field: string) {
  return validationError(
    `Invalid parliamentary identifier in ${field}.`,
    {
      reason: 'invalid_selector',
      field,
      recovery: {
        hint: 'Use the identifiers reference topic to find accepted keys and official URI forms.',
      },
    },
    { literals: [field] },
  );
}

function legislatureFromString(value: string): Legislature | undefined {
  if (/^[1-9]\d*$/u.test(value)) return legislatureSchema.safeParse(Number(value)).data;
  return legislatureSchema.safeParse(value).data;
}

/** Read a member key, Camera person or mandate URI, or Senate senator URI, or undefined when unrecognized. */
export function matchMemberId(input: string): MemberId | undefined {
  const value = input.trim();
  const cameraKey = /^camera:(pr\d+|\d+)$/iu.exec(value)?.[1]?.toLowerCase();
  const senateKey = /^senato:(\d+)$/iu.exec(value)?.[1];
  const camera =
    /^https?:\/\/dati\.camera\.it\/ocd\/(?:persona\.rdf\/p(r?\d+)|deputato\.rdf\/d(r?\d+)_(?:[1-9]\d*|costituente|k(?:[1-9]|[12]\d|30))|deputato\.rdf\/d(r\d+)_0+[1-9]\d*)$/u.exec(
      value,
    );
  const senato = /^https?:\/\/dati\.senato\.it\/senatore\/(\d+)(?:\.html)?$/u.exec(value);
  const cameraId = cameraKey ?? (camera?.[1] ?? camera?.[2] ?? camera?.[3])?.replace(/^r/u, 'pr');
  const id = cameraId ?? senateKey ?? senato?.[1];
  if (!id) return;
  const chamber = cameraId ? 'camera' : 'senato';
  const uri = cameraId
    ? `http://dati.camera.it/ocd/persona.rdf/p${id.replace(/^pr/u, 'r')}`
    : `http://dati.senato.it/senatore/${id}`;
  return { chamber, id, key: `${chamber}:${id}`, uri };
}

/** Normalize a member key, Camera person or mandate URI, or Senate senator URI. */
export function parseMemberId(input: string): MemberId {
  const member = matchMemberId(input);
  if (!member) throw invalidSelector('member_id');
  return member;
}

/** Prefix of a Camera deputy URI, including the separator before the legislature. */
export function cameraDeputyPrefix(member: MemberId): string {
  return `http://dati.camera.it/ocd/deputato.rdf/d${member.id.replace(/^pr/u, 'r')}_`;
}

/** Read a vote key or its published Camera or Senate URI, or undefined when unrecognized. */
export function matchVoteKey(input: string): VoteKey | undefined {
  const value = input.trim();
  const cameraKey = /^(?:camera:)?(vs([1-9]\d*)_\d+_\d+)$/iu.exec(value);
  const camera =
    cameraKey ??
    /^https?:\/\/dati\.camera\.it\/ocd\/votazione\.rdf\/(vs([1-9]\d*)_\d+_\d+)$/u.exec(value);
  const senato =
    /^senato:([1-9]\d*-\d+-\d+)$/iu.exec(value) ??
    /^https?:\/\/dati\.senato\.it\/votazione\/([1-9]\d*-\d+-\d+)(?:\.html)?$/u.exec(value);
  const id = camera?.[1]?.toLowerCase() ?? senato?.[1];
  const legislature = Number(camera?.[2] ?? senato?.[1]?.split('-')[0]);
  if (!id || !Number.isSafeInteger(legislature)) return;
  const chamber = camera ? 'camera' : 'senato';
  const uri =
    (camera ? 'http://dati.camera.it/ocd/votazione.rdf/' : 'http://dati.senato.it/votazione/') + id;
  return { chamber, legislature, id, key: `${chamber}:${id}`, uri };
}

/** Normalize a vote key or its published Camera or Senate URI. */
export function parseVoteKey(input: string): VoteKey {
  const vote = matchVoteKey(input);
  if (!vote) throw invalidSelector('key');
  return vote;
}

/** The proposal numbers that open a phase number, such as `427-731-888`. */
const proposalNumbers = '[1-9][0-9]*(-[1-9][0-9]*)*';
/**
 * A proposal number, optionally followed by a phase suffix. The Senate index also prints a spaced
 * Latin ordinal on the first suffix (`1746-TER DECIES`) and one trailing `/` part on budget
 * variation bills (`643-BIS/I`, `57/bis`).
 */
export const billNumberPattern = `${proposalNumbers}(-[A-Za-z][A-Za-z0-9]*( [Dd][Ee][Cc][Ii][Ee][Ss])?(-[A-Za-z0-9]+)*)?(/[A-Za-z]+)?`;
/**
 * A number in a Camera act URI: hyphen suffixes only, plus the constitutional draft numbered 0 and
 * unsplit numbers such as 21bis. A Camera phase number outside it has no known Camera URI.
 */
export const cameraBillNumberPattern = `(0|[1-9][0-9]*(bis|ter|quater)|${proposalNumbers}(-[A-Za-z][A-Za-z0-9]*(-[A-Za-z0-9]+)*)?)`;
export const canonicalBillPhase = new RegExp(`^[CS]\\.${billNumberPattern}$`, 'u');
const cameraAct = new RegExp(
  `^https?://dati\\.camera\\.it/ocd/attocamera\\.rdf/ac([^_]+)_(${cameraBillNumberPattern})$`,
  'u',
);
const cameraActNumber = new RegExp(`^${cameraBillNumberPattern}$`, 'u');
// A bare chamber letter (`C 3189`) needs whitespace after it; the lookahead checks it without consuming it.
const phaseKey = new RegExp(
  `^(?:([^:\\s]+):)?(A\\.\\s*[CS]\\s*\\.|A[CS]|[CS]\\s*\\.|[CS](?=\\s)|DDL\\s+S\\s*\\.)\\s*(0|[1-9][0-9]*(bis|ter|quater)|${billNumberPattern})$`,
  'iu',
);
const senateBillNumber = new RegExp(`^${billNumberPattern}$`, 'u');

/**
 * Read a bill phase selector, or return undefined when the value is not one. A Senate phase URI
 * needs index resolution for its bill number; a Camera key gets a `uri` only when Camera act URIs
 * can express its number.
 */
export function matchBillKey(input: string): BillKey | undefined {
  const value = input.trim();
  const senateUri = /^https?:\/\/dati\.senato\.it\/ddl\/(\d+)(?:\.html)?$/u.exec(value);
  if (senateUri) return { chamber: 'senato', uri: `http://dati.senato.it/ddl/${senateUri[1]}` };
  const cameraUri = cameraAct.exec(value);
  const phase = phaseKey.exec(value);
  const term = cameraUri?.[1] ?? phase?.[1];
  const selectedNumber = cameraUri?.[2] ?? phase?.[3];
  const legislature = term === undefined ? undefined : legislatureFromString(term);
  const chamber = phase?.[2]?.toUpperCase().includes('S') ? 'senato' : 'camera';
  if (
    !selectedNumber ||
    (term !== undefined && legislature === undefined) ||
    (chamber === 'senato' && !senateBillNumber.test(selectedNumber))
  )
    return;
  const number = chamber === 'camera' ? selectedNumber.toLowerCase() : selectedNumber;
  if (legislature === undefined) return { chamber, number };
  const key = `${legislature}:${chamber === 'camera' ? 'C.' : 'S.'}${number}`;
  if (chamber === 'senato' || !cameraActNumber.test(number))
    return { chamber, legislature, number, key };
  const uri = `http://dati.camera.it/ocd/attocamera.rdf/ac${legislature}_${number}`;
  return { chamber, legislature, number, key, uri };
}

/** Normalize a caller's bill phase selector, rejecting a value that is not one. */
export function parseBillKey(input: string): BillKey {
  const key = matchBillKey(input);
  if (!key) throw invalidSelector('key');
  return key;
}

/** A published bill link that does not read as a bill key, and the record that carries it. */
export interface UnreadBillLink {
  record: string;
  value: string;
}

/** Name each unreadable published bill link once, with every record on the page that carries it. */
export function unreadBillLinkNotices(links: readonly UnreadBillLink[]): Notice[] {
  return [...Map.groupBy(links, ({ value }) => value)].map(([value, entries]) => ({
    code: 'unreadable_bill_link',
    message: `Published bill link "${value}" on ${[...new Set(entries.map(({ record }) => record))].join(', ')} is not a readable bill key and is not listed.`,
    reference_topic: 'identifiers',
  }));
}

/** Return per-segment lower/upper suffix variants of a Camera act URI for case-sensitive SPARQL joins. */
export function cameraBillUriVariants(uri: string): string[] {
  const match = cameraAct.exec(uri);
  if (!match?.[1] || !match[2]) return [uri];
  const prefix = `http://dati.camera.it/ocd/attocamera.rdf/ac${match[1]}_`;
  const segments = match[2].split('-');
  const alphaCount = segments.filter(
    (segment) => segment.toLowerCase() !== segment.toUpperCase(),
  ).length;
  if (alphaCount === 0) return [`${prefix}${match[2]}`];
  if (alphaCount > 4) {
    return [
      ...new Set([
        `${prefix}${match[2].toLowerCase()}`,
        `${prefix}${match[2].toUpperCase()}`,
        `${prefix}${match[2]}`,
      ]),
    ];
  }
  let combinations = [''];
  for (const [index, segment] of segments.entries()) {
    const sep = index === 0 ? '' : '-';
    const lower = segment.toLowerCase();
    const upper = segment.toUpperCase();
    const forms = lower === upper ? [segment] : [lower, upper];
    combinations = combinations.flatMap((head) => forms.map((form) => `${head}${sep}${form}`));
  }
  return [...new Set(combinations.map((num) => `${prefix}${num}`))];
}

const billKeyParts = /^[^:]+:([CS])\.(\d+)(.*)$/u;

/** Order bill phase keys by leading bill number ascending, Camera before Senate, suffix, then key. */
export function compareBillPhaseKey(left: string, right: string): number {
  const a = billKeyParts.exec(left);
  const b = billKeyParts.exec(right);
  if (a && b) {
    const numberDiff = Number(a[2]) - Number(b[2]);
    if (numberDiff !== 0) return numberDiff;
    if (a[1] !== b[1]) return a[1] === 'C' ? -1 : 1;
    const suffixA = a[3] ?? '';
    const suffixB = b[3] ?? '';
    if (suffixA !== suffixB) return suffixA < suffixB ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}
