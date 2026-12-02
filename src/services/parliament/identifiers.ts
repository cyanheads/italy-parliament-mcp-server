/** @fileoverview Normalize published parliamentary identifiers and their official RDF URIs. */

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
  const key = /^(camera|senato):(\d+)$/u.exec(value);
  const camera =
    /^https?:\/\/dati\.camera\.it\/ocd\/(?:persona\.rdf\/p(\d+)|deputato\.rdf\/d(\d+)_(?:[1-9]\d*|costituente|k(?:[1-9]|[12]\d|30)))$/u.exec(
      value,
    );
  const senato = /^https?:\/\/dati\.senato\.it\/senatore\/(\d+)(?:\.html)?$/u.exec(value);
  const id = key?.[2] ?? camera?.[1] ?? camera?.[2] ?? senato?.[1];
  if (!id) throw invalidSelector('member_id');
  const chamber = key?.[1] === 'camera' || camera ? 'camera' : 'senato';
  const uri =
    chamber === 'camera'
      ? `http://dati.camera.it/ocd/persona.rdf/p${id}`
      : `http://dati.senato.it/senatore/${id}`;
  return { chamber, id, key: `${chamber}:${id}`, uri };
}

/** Normalize a vote key or its published Camera or Senate URI. */
export function parseVoteKey(input: string): VoteKey {
  const value = input.trim();
  const camera =
    /^(?:camera:|https?:\/\/dati\.camera\.it\/ocd\/votazione\.rdf\/)(vs([1-9]\d*)_\d+_\d+)$/u.exec(
      value,
    );
  const senato =
    /^(?:senato:|https?:\/\/dati\.senato\.it\/votazione\/)([1-9]\d*-\d+-\d+)(?:\.html)?$/u.exec(
      value,
    );
  const id = camera?.[1] ?? senato?.[1];
  const legislature = Number(camera?.[2] ?? senato?.[1]?.split('-')[0]);
  if (
    !id ||
    !Number.isSafeInteger(legislature) ||
    (value.startsWith('senato:') && value.endsWith('.html'))
  ) {
    throw invalidSelector('key');
  }
  const chamber = camera ? 'camera' : 'senato';
  const uri =
    (camera ? 'http://dati.camera.it/ocd/votazione.rdf/' : 'http://dati.senato.it/votazione/') + id;
  return { chamber, legislature, id, key: `${chamber}:${id}`, uri };
}

const billNumber = '[1-9]\\d*(?:-[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)?';
const cameraAct = new RegExp(
  `^https?://dati\\.camera\\.it/ocd/attocamera\\.rdf/ac([^_]+)_(${billNumber})$`,
  'u',
);
const phaseKey = new RegExp(
  `^(?:([^:\\s]+):)?(?:([CS])\\s*\\.\\s*|(?:DDL\\s+)?(S)\\s*\\.\\s*|(AC)\\s+)(${billNumber})$`,
  'iu',
);

/** Normalize a bill phase selector. A Senate phase URI needs index resolution for its bill number. */
export function parseBillKey(input: string): BillKey {
  const value = input.trim();
  const senateUri = /^https?:\/\/dati\.senato\.it\/ddl\/(\d+)(?:\.html)?$/u.exec(value);
  if (senateUri) return { chamber: 'senato', uri: `http://dati.senato.it/ddl/${senateUri[1]}` };
  const cameraUri = cameraAct.exec(value);
  const phase = phaseKey.exec(value);
  const term = cameraUri?.[1] ?? phase?.[1];
  const number = cameraUri?.[2] ?? phase?.[5];
  const legislature = term === undefined ? undefined : legislatureFromString(term);
  if (!number || (term !== undefined && legislature === undefined)) throw invalidSelector('key');
  const chamber = (phase?.[2] ?? phase?.[3])?.toUpperCase() === 'S' ? 'senato' : 'camera';
  if (legislature === undefined) return { chamber, number };
  const key = `${legislature}:${chamber === 'camera' ? 'C.' : 'S.'}${number}`;
  if (chamber === 'senato') return { chamber, legislature, number, key };
  const uri = `http://dati.camera.it/ocd/attocamera.rdf/ac${legislature}_${number}`;
  return { chamber, legislature, number, key, uri };
}
