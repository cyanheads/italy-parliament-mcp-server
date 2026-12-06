/** @fileoverview Normalize published parliamentary identifiers, values, and official RDF URIs. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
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

/** Normalize a published date (Camera publishes `YYYYMMDD`) to a valid `YYYY-MM-DD`. */
export function isoDate(value: string | undefined): string | undefined {
  return z.iso.date().safeParse(value?.replace(/^(\d{4})(\d{2})(\d{2})$/u, '$1-$2-$3')).data;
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

/** Normalize a member key, Camera person or mandate URI, or Senate senator URI. */
export function parseMemberId(input: string): MemberId {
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
  if (!id) throw invalidSelector('member_id');
  const chamber = cameraId ? 'camera' : 'senato';
  const uri = cameraId
    ? `http://dati.camera.it/ocd/persona.rdf/p${id.replace(/^pr/u, 'r')}`
    : `http://dati.senato.it/senatore/${id}`;
  return { chamber, id, key: `${chamber}:${id}`, uri };
}

/** Prefix of a Camera deputy URI, including the separator before the legislature. */
export function cameraDeputyPrefix(member: MemberId): string {
  return `http://dati.camera.it/ocd/deputato.rdf/d${member.id.replace(/^pr/u, 'r')}_`;
}

/** Normalize a vote key or its published Camera or Senate URI. */
export function parseVoteKey(input: string): VoteKey {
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
  if (!id || !Number.isSafeInteger(legislature)) {
    throw invalidSelector('key');
  }
  const chamber = camera ? 'camera' : 'senato';
  const uri =
    (camera ? 'http://dati.camera.it/ocd/votazione.rdf/' : 'http://dati.senato.it/votazione/') + id;
  return { chamber, legislature, id, key: `${chamber}:${id}`, uri };
}

/** A proposal number, optionally joined to other proposals and followed by a phase suffix. */
export const billNumberPattern =
  '[1-9][0-9]*(-[1-9][0-9]*)*(-[A-Za-z][A-Za-z0-9]*(-[A-Za-z0-9]+)*)?';
/** Camera also publishes the constitutional draft numbered 0 and unsplit numbers such as 21bis. */
export const cameraBillNumberPattern = `(0|[1-9][0-9]*(bis|ter|quater)|${billNumberPattern})`;
export const canonicalBillPhase = new RegExp(`^[CS]\\.${billNumberPattern}$`, 'u');
const cameraAct = new RegExp(
  `^https?://dati\\.camera\\.it/ocd/attocamera\\.rdf/ac([^_]+)_(${cameraBillNumberPattern})$`,
  'u',
);
const phaseKey = new RegExp(
  `^(?:([^:\\s]+):)?(A\\.\\s*[CS]\\s*\\.|A[CS]|[CS]\\s*\\.|[CS]\\s+|DDL\\s+S\\s*\\.)\\s*(${cameraBillNumberPattern})$`,
  'iu',
);
const senateBillNumber = new RegExp(`^${billNumberPattern}$`, 'u');

/** Normalize a bill phase selector. A Senate phase URI needs index resolution for its bill number. */
export function parseBillKey(input: string): BillKey {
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
    throw invalidSelector('key');
  const number = chamber === 'camera' ? selectedNumber.toLowerCase() : selectedNumber;
  if (legislature === undefined) return { chamber, number };
  const key = `${legislature}:${chamber === 'camera' ? 'C.' : 'S.'}${number}`;
  if (chamber === 'senato') return { chamber, legislature, number, key };
  const uri = `http://dati.camera.it/ocd/attocamera.rdf/ac${legislature}_${number}`;
  return { chamber, legislature, number, key, uri };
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
