/** @fileoverview Hydrate selected parliamentary vote records and their published associations. */

import { cameraText } from './camera-text.js';
import {
  isoDate,
  type MemberId,
  parseBillKey,
  parseMemberId,
  type VoteKey,
} from './identifiers.js';
import type { Notice } from './pagination.js';
import type { Chamber } from './sparql-client.js';
import {
  type Binding,
  billFromLabel,
  billLinkPattern,
  invalidVoteData,
  kindFlags,
  kindLabelPattern,
  positionFromRow,
  selectedMemberPositions,
  voteSelect,
  voteSet,
} from './vote-queries.js';
import { type VoteRow, voteKinds } from './vote-schema.js';

const dc = 'http://purl.org/dc/elements/1.1/';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema#';
const ocd = 'http://dati.camera.it/ocd/';
const osr = 'http://dati.senato.it/osr/';
const tallyProperties = {
  present: 'presenti',
  voting: 'votanti',
  majority: 'maggioranza',
  quorum: 'numeroLegale',
  for: 'favorevoli',
  against: 'contrari',
  abstained: 'astenuti',
} as const;
const cameraDetailProperties = [
  'dc:title',
  'dc:description',
  'dc:date',
  'ocd:rif_seduta',
  'ocd:rif_assemblea',
  'ocd:presiedutaDa',
  'ocd:approvato',
  ...Object.values(kindFlags).map((field) => `ocd:${field}`),
  ...Object.values(tallyProperties).map((field) => `ocd:${field}`),
];
const senateDetailFields = [
  'seduta',
  'numero',
  'esito',
  'presidente',
  ...Object.values(tallyProperties),
];

type MemberPosition = NonNullable<ReturnType<typeof positionFromRow>>;
type VoteWithPosition = VoteRow & Partial<MemberPosition>;
type HydratedVote = {
  row: VoteWithPosition;
  presiding?: MemberId;
  sittingGap: boolean;
};

function existsFlag(value: string | undefined) {
  return value === '1' || value === 'true';
}

const billKeyParts = /^[^:]+:([CS])\.(\d+)(.*)$/u;

function compareBillPhaseKey(left: string, right: string): number {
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

function normalizeVote(
  vote: VoteKey,
  metadata: Binding[],
  links: Binding[],
  positions: Binding[],
  preferredBills?: ReadonlySet<string>,
): HydratedVote {
  const { chamber, legislature, key } = vote;
  const camera = chamber === 'camera';
  const values = new Map(
    metadata.flatMap((row) =>
      row.property && row.value ? [[row.property.value, row.value.value]] : [],
    ),
  );
  const label = values.get(camera ? `${dc}title` : `${rdfs}label`);
  const description = values.get(`${dc}description`);
  const sittingUrl = values.get(camera ? `${ocd}rif_seduta` : `${osr}seduta`);
  const sittingMetadata = metadata.find((entry) => entry.value?.value === sittingUrl);
  const rawDate = camera ? values.get(`${dc}date`) : sittingMetadata?.sittingDate?.value;
  const date = isoDate(rawDate);
  if (rawDate && !date) throw invalidVoteData(chamber);
  const sittingNumber = sittingMetadata?.sittingNumber?.value;
  const sitting = sittingUrl
    ? {
        key: `${chamber}:${sittingUrl.slice(sittingUrl.lastIndexOf('/') + 1)}`,
        url: sittingUrl,
        ...(sittingNumber === undefined ? {} : { number: sittingNumber }),
        ...((
          camera
            ? values.has(`${ocd}rif_assemblea`)
            : sittingUrl.startsWith('http://dati.senato.it/sedutaassemblea/')
        )
          ? { body: 'aula' as const }
          : {}),
      }
    : undefined;
  const tally: VoteRow['tally'] = {};
  for (const [field, predicate] of Object.entries(tallyProperties)) {
    const value = values.get(`${camera ? ocd : osr}${predicate}`);
    if (value === undefined) continue;
    const count = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(count)) throw invalidVoteData(chamber);
    tally[field as keyof VoteRow['tally']] = count;
  }
  const rawOutcome = values.get(camera ? `${ocd}approvato` : `${osr}esito`);
  let outcome = rawOutcome;
  if (rawOutcome !== undefined) {
    if (camera ? existsFlag(rawOutcome) : rawOutcome === 'approvato') outcome = 'approved';
    else if (camera ? ['0', 'false'].includes(rawOutcome) : rawOutcome === 'respinto')
      outcome = 'rejected';
  }
  const kinds = voteKinds.filter((kind) =>
    camera
      ? existsFlag(values.get(`${ocd}${kindFlags[kind]}`))
      : new RegExp(kindLabelPattern([kind]), 'iu').test(label ?? ''),
  );
  const matchingLinks = new Set<string>();
  for (const link of links) {
    if (camera && link.linked?.value.startsWith(`${ocd}attocamera.rdf/`)) {
      const phase = parseBillKey(link.linked.value);
      if (phase.key) matchingLinks.add(phase.key);
    } else if (!camera && link.phase?.value && link.phaseTerm?.value === String(legislature)) {
      const phase = parseBillKey(`${legislature}:${link.phase.value}`);
      if (phase.key) matchingLinks.add(phase.key);
    }
  }
  const sortedLinks = [...matchingLinks].sort(compareBillPhaseKey);
  const linkBasis = camera ? ('linked' as const) : ('agenda_item' as const);
  const linked =
    (preferredBills ? sortedLinks.find((candidate) => preferredBills.has(candidate)) : undefined) ??
    sortedLinks[0];
  const parsed = (camera ? links.length === 0 : sortedLinks.length === 0)
    ? billFromLabel(chamber, legislature, camera ? description : label)
    : undefined;
  const bill = linked
    ? { key: linked, basis: linkBasis }
    : parsed
      ? { key: parsed, basis: 'parsed' as const }
      : undefined;
  const bills =
    sortedLinks.length > 1
      ? sortedLinks.map((phaseKey) => ({ key: phaseKey, basis: linkBasis }))
      : undefined;
  const presidingUri = values.get(camera ? `${ocd}presiedutaDa` : `${osr}presidente`);
  const memberPosition =
    positions.length === 1 && positions[0] ? positionFromRow(chamber, positions[0]) : undefined;
  if (positions.length > 1) throw invalidVoteData(chamber);
  return {
    row: {
      key,
      chamber,
      legislature,
      tally,
      kinds,
      number: values.get(`${osr}numero`) ?? vote.id.split(camera ? '_' : '-').at(-1) ?? vote.id,
      kind_basis: camera ? 'flags' : 'label',
      ...(date === undefined ? {} : { date }),
      ...(sitting === undefined ? {} : { sitting }),
      ...(label === undefined ? {} : { label: camera ? cameraText(label) : label }),
      ...(description === undefined
        ? {}
        : { description: camera ? cameraText(description) : description }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(bill === undefined ? {} : { bill }),
      ...(bills === undefined ? {} : { bills }),
      ...memberPosition,
    },
    ...(presidingUri === undefined ? {} : { presiding: parseMemberId(presidingUri) }),
    sittingGap:
      sittingUrl !== undefined &&
      !sittingMetadata?.sittingType &&
      !sittingMetadata?.sittingNumber &&
      !sittingMetadata?.sittingDate,
  };
}

async function details(chamber: Chamber, votes: readonly VoteKey[], signal: AbortSignal) {
  if (chamber === 'senato') {
    const { rows } = await voteSelect(
      chamber,
      `DISTINCT ?v ?label ${senateDetailFields.map((field) => `?${field}`).join(' ')} ?sittingType ?sittingNumber ?sittingDate`,
      `?v a osr:Votazione . ${voteSet(votes)}
      OPTIONAL { ?v rdfs:label ?label }
      ${senateDetailFields
        .filter((field) => field !== 'seduta')
        .map((field) => `OPTIONAL { ?v osr:${field} ?${field} }`)
        .join(' ')}
      OPTIONAL { ?v osr:seduta ?seduta .
        OPTIONAL { ?seduta a ?sittingType }
        OPTIONAL { ?seduta osr:numero ?sittingNumber }
        OPTIONAL { ?seduta osr:dataSeduta ?sittingDate }
      }`,
      signal,
    );
    return rows.flatMap((row) => {
      const { v, label } = row;
      if (!v) throw invalidVoteData(chamber);
      const fields: Binding[] = [{ v }];
      if (label) fields.push({ v, property: { type: 'uri', value: `${rdfs}label` }, value: label });
      for (const field of senateDetailFields) {
        const value = row[field];
        if (value)
          fields.push({
            v,
            property: { type: 'uri', value: `${osr}${field}` },
            value,
            ...(field === 'seduta' && {
              ...(row.sittingType && { sittingType: row.sittingType }),
              ...(row.sittingNumber && { sittingNumber: row.sittingNumber }),
              ...(row.sittingDate && { sittingDate: row.sittingDate }),
            }),
          });
      }
      return fields;
    });
  }
  const { rows } = await voteSelect(
    'camera',
    'DISTINCT ?v ?property ?value',
    `
    ${voteSet(votes)}
    ?v a ocd:votazione .
    OPTIONAL {
      VALUES ?property { ${cameraDetailProperties.join(' ')} }
      ?v ?property ?value .
    }`,
    signal,
  );
  const sittingProperty = `${ocd}rif_seduta`;
  const sittings = new Set(
    rows.flatMap(({ property, value }) =>
      property?.value === sittingProperty && value?.type === 'uri' ? [value.value] : [],
    ),
  );
  if (!sittings.size) return rows;
  const sittingRows = await voteSelect(
    'camera',
    'DISTINCT ?value ?sittingType ?sittingNumber ?sittingDate',
    `VALUES ?value { ${[...sittings].map((iri) => `<${iri}>`).join(' ')} }
      OPTIONAL { ?value a ?sittingType }
      OPTIONAL { ?value dc:identifier ?sittingNumber }
      OPTIONAL { ?value dc:date ?sittingDate }`,
    signal,
  );
  const bySitting = new Map(sittingRows.rows.map((row) => [row.value?.value, row]));
  return rows.map((row) =>
    row.property?.value === sittingProperty ? { ...bySitting.get(row.value?.value), ...row } : row,
  );
}

function byVote(chamber: Chamber, requested: ReadonlySet<string>, rows: Binding[]) {
  return Map.groupBy(rows, ({ v }) => {
    if (v?.type !== 'uri' || !requested.has(v.value)) throw invalidVoteData(chamber);
    return v.value;
  });
}

/** Hydrate emitted votes in small batches to stay within the Senate GET URL budget. */
export async function hydrateVotes(
  chamber: Chamber,
  votes: readonly VoteKey[],
  member: MemberId | undefined,
  signal: AbortSignal,
  preferredBills?: ReadonlySet<string>,
): Promise<HydratedVote[]> {
  const results: HydratedVote[] = [];
  const size = chamber === 'camera' ? 100 : 12;
  for (let start = 0; start < votes.length; start += size) {
    const batch = votes.slice(start, start + size);
    const requested = new Set(batch.map(({ uri }) => uri));
    const [metadata, bills, positions] = await Promise.all([
      details(chamber, batch, signal),
      voteSelect(
        chamber,
        'DISTINCT ?v ?linked ?phase ?phaseTerm',
        `${billLinkPattern(chamber)} ${voteSet(batch)}`,
        signal,
      ),
      member && batch[0]
        ? selectedMemberPositions(chamber, batch, member, batch[0].legislature, signal)
        : undefined,
    ]);
    const values = byVote(chamber, requested, metadata);
    const links = byVote(chamber, requested, bills.rows);
    const ballots = byVote(chamber, requested, positions?.rows ?? []);
    for (const vote of batch) {
      const record = values.get(vote.uri);
      if (!record) continue;
      results.push(
        normalizeVote(
          vote,
          record,
          links.get(vote.uri) ?? [],
          ballots.get(vote.uri) ?? [],
          preferredBills,
        ),
      );
    }
  }
  return results;
}

/** Add source limitations that are independent of a particular vote. */
export function senateKindNotice(): Notice {
  return {
    code: 'senate_label_coverage',
    message:
      'Senate vote kinds are inferred from explicit Italian labels. Unlabelled votes and labels outside those patterns have no identified kind.',
  };
}
