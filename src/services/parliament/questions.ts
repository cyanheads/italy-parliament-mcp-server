/** @fileoverview Search and hydrate oversight acts from the Camera and Senate graphs. */

import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { cameraWhere, chamberWhere } from './camera-sparql.js';
import { cameraText } from './camera-text.js';
import { partialCoverageSchema, readChambers } from './federation.js';
import {
  cameraDeputyPrefix,
  cameraLegislatureUri,
  type Legislature,
  type MemberId,
  parseMemberId,
} from './identifiers.js';
import type { MemberIds } from './member-crosswalk.js';
import { applyLimit, decodeCursor, encodeCursor, mergePages, type Notice } from './pagination.js';
import type { questionInput, questionRow } from './question-schema.js';
import { legislatures } from './reference-data.js';
import {
  batchByChamber,
  type Chamber,
  chamberSchema,
  encodePublishedLinkSpaces,
  partialFailureReason,
  type RdfTerm,
  select,
  sourcesFor,
  vocabularyTimeoutMs,
} from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

type Input = z.infer<typeof questionInput>;
type Act = z.infer<typeof questionRow>;
type Row = Record<string, RdfTerm>;
const toolName = 'itparl_search_questions';
const senateRootPrefixes = 'PREFIX osr:<http://dati.senato.it/osr/>';
const senatePrefixes =
  'PREFIX osr:<http://dati.senato.it/osr/> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#>';
const prefixes =
  'PREFIX ocd:<http://dati.camera.it/ocd/> PREFIX osr:<http://dati.senato.it/osr/> PREFIX dc:<http://purl.org/dc/elements/1.1/> PREFIX dcterms:<http://purl.org/dc/terms/> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#> PREFIX foaf:<http://xmlns.com/foaf/0.1/>';
const afterKey = z.strictObject({ date: z.string(), id: z.string() });
const pageState = z.strictObject({
  active: z.array(chamberSchema).min(1).max(2),
  missing: z.array(partialCoverageSchema.omit({ code: true })).max(1),
  camera: afterKey.optional(),
  senato: afterKey.optional(),
});
type After = z.infer<typeof afterKey>;
const base = {
  camera: 'http://dati.camera.it/ocd/aic.rdf/',
  senato: 'http://dati.senato.it/sindacatoispettivo/',
};
function invalid(message: string) {
  return validationError(message, {
    reason: 'invalid_selector',
    recovery: {
      hint: 'Check the selector against the question_types or legislatures reference topic.',
    },
  });
}
function malformed(chamber: Chamber) {
  return serviceUnavailable('An oversight act row is missing required source fields.', {
    chamber,
    reason: 'upstream_invalid_response',
  });
}
function publishedDate(value: string) {
  return value
    .match(/^(\d{4})-?(\d{2})-?(\d{2})/u)
    ?.slice(1, 4)
    .join('-');
}
const firstQuestionTerm = { camera: 7, senato: 13 };
const chamberName = { camera: 'Camera', senato: 'Senate' };

function eligible(chamber: Chamber, term?: Legislature) {
  return term === undefined || (typeof term === 'number' && term >= firstQuestionTerm[chamber]);
}

/** Signatory triples, and for Camera the BIND and FILTER clauses that follow every triple. */
function signatoryFilter(chamber: Chamber, id: MemberId) {
  if (chamber === 'senato')
    return { pattern: `?act osr:iniziativa ?signature . ?signature osr:senatore <${id.uri}> .` };
  return {
    pattern: '?act (ocd:primo_firmatario|ocd:altro_firmatario) ?deputy .',
    filter: `BIND(STR(?deputy) AS ?deputyKey) FILTER(?deputy = <${id.uri}> || STRSTARTS(?deputyKey,${rdfLiteral(cameraDeputyPrefix(id))}))`,
  };
}

const actPattern = {
  camera: '?act a ocd:aic ; dc:type ?kind ; ocd:rif_leg ?term',
  senato: '?act a osr:SindacatoIspettivo ; osr:tipo ?kind ; osr:legislatura ?term',
};

function legislatureFilter(chamber: Chamber, term: Legislature) {
  return chamber === 'camera'
    ? `FILTER(?term=<${cameraLegislatureUri(term)}>)`
    : `FILTER(?term=${term})`;
}

function typeFilter(type: string) {
  return `FILTER(LCASE(STR(?kind))=${rdfLiteral(type.toLowerCase())})`;
}

/**
 * Match an act's published number. Camera prints a hyphen after the type digit (`2-00001`) of a
 * number it publishes with a slash, so its query takes that form either way. Any other hyphen
 * belongs to the number, as in agenda motion `9/01038-A/001`.
 */
function numberFilter(chamber: Chamber, number: string) {
  const slashed = chamber === 'camera' ? number.replace(/^(\d)-(?=\d+$)/u, '$1/') : number;
  return slashed === number
    ? `FILTER(STR(?number)=${rdfLiteral(number)})`
    : `FILTER(STR(?number) IN (${rdfLiteral(number)}, ${rdfLiteral(slashed)}))`;
}

function criteria(
  chamber: Chamber,
  input: Pick<
    Input,
    'legislature' | 'number' | 'type' | 'date_from' | 'date_to' | 'addressee' | 'concluded'
  >,
  member?: MemberId,
) {
  const cam = chamber === 'camera';
  const clauses = [
    `${actPattern[chamber]} ; ${cam ? 'dc:identifier ?number . OPTIONAL { ?act ocd:startDate ?day }' : 'osr:numero ?number . OPTIONAL { ?act osr:dataPresentazione ?day }'}`,
  ];
  if (input.legislature !== undefined) clauses.push(legislatureFilter(chamber, input.legislature));
  if (input.number) clauses.push(numberFilter(chamber, input.number));
  if (input.type) clauses.push(typeFilter(input.type));
  if (input.date_from)
    clauses.push(
      `FILTER(STR(?day)>=${rdfLiteral(cam ? input.date_from.replaceAll('-', '') : input.date_from)})`,
    );
  if (input.date_to)
    clauses.push(
      `FILTER(STR(?day)<=${rdfLiteral(cam ? input.date_to.replaceAll('-', '') : input.date_to)})`,
    );
  const signatory = member && signatoryFilter(chamber, member);
  if (signatory) clauses.push(signatory.pattern);
  if (input.concluded !== undefined)
    clauses.push(
      `?act ocd:concluso ?done . FILTER(STR(?done)=${rdfLiteral(input.concluded ? '1' : '0')})`,
    );
  if (input.addressee) {
    clauses.push('?act ocd:destinatario ?office .');
    if (/^camera:og[\d_]+$/u.test(input.addressee))
      clauses.push(
        `FILTER(?office=<http://dati.camera.it/ocd/organoGoverno.rdf/${input.addressee.slice(7)}>)`,
      );
    else
      clauses.push(
        `?office rdfs:label ?officeName . FILTER(CONTAINS(LCASE(STR(?officeName)),LCASE(${rdfLiteral(input.addressee)})))`,
      );
  }
  if (signatory?.filter) clauses.push(signatory.filter);
  return clauses.join(' ');
}
function iri(chamber: Chamber, value: string) {
  if (
    !value.startsWith(base[chamber]) ||
    !/^[a-zA-Z0-9_-]+$/u.test(value.slice(base[chamber].length))
  )
    throw malformed(chamber);
  return `<${value}>`;
}
function afterFilter(chamber: Chamber, after?: After) {
  if (!after) return '';
  // The Camera gateway refuses comparison chains over STR(…) results, so the keys are bound first.
  const camera = chamber === 'camera';
  const [day, act] = camera ? ['?dayKey', '?actKey'] : ['STR(?day)', 'STR(?act)'];
  const keys = camera
    ? `BIND(STR(?act) AS ?actKey) ${after.date ? 'BIND(STR(?day) AS ?dayKey) ' : ''}`
    : '';
  const tail = `${act}<${rdfLiteral(after.id)}`;
  return after.date
    ? `${keys}FILTER(!BOUND(?day) || ${day}<${rdfLiteral(after.date)} || (${day}=${rdfLiteral(after.date)} && ${tail}))`
    : `${keys}FILTER(!BOUND(?day) && ${tail})`;
}
function rootAct(chamber: Chamber, row: Row) {
  const id = row.act?.value,
    number = row.number?.value,
    kind = row.kind?.value,
    rawTerm = row.term?.value;
  if (!id || !number || !kind || !rawTerm) throw malformed(chamber);
  iri(chamber, id);
  const legislature = Number(chamber === 'camera' ? rawTerm.split('repubblica_')[1] : rawTerm);
  if (!Number.isSafeInteger(legislature) || legislature < 1) throw malformed(chamber);
  const date = row.day && publishedDate(row.day.value);
  const item: Act = {
    key: `${chamber}:${id.slice(base[chamber].length)}`,
    chamber,
    number,
    type: kind,
    legislature,
    texts: [],
    ...(date && { date }),
    ...(chamber === 'camera' && { addressees: [] }),
  };
  return { item, position: { id, date: row.day?.value ?? '' } };
}

async function getPage(
  chamber: Chamber,
  input: Input,
  member: MemberId | undefined,
  after: After | undefined,
  limit: number,
  signal: AbortSignal,
) {
  const pattern = criteria(chamber, input, member);
  const queryPrefixes = chamber === 'senato' ? senateRootPrefixes : prefixes;
  const result = await select(
    chamber,
    `${queryPrefixes} SELECT DISTINCT ?act ?number ?kind ?term ?day ${chamberWhere(chamber, `${pattern} ${afterFilter(chamber, after)}`)} ORDER BY DESC(?day) DESC(STR(?act)) LIMIT ${limit}`,
    signal,
  );
  return result.rows.map((row) => rootAct(chamber, row));
}

type QuestionRoot = ReturnType<typeof rootAct>;

async function typeCoverage(
  completed: { chamber: Chamber; value: QuestionRoot[] }[],
  legislature: Legislature,
  type: string,
  signal: AbortSignal,
): Promise<Notice | undefined> {
  const published = await Promise.all(
    completed.map(async ({ chamber, value }) => {
      if (value.length) return { chamber, present: true };
      try {
        const queryPrefixes = chamber === 'senato' ? senateRootPrefixes : prefixes;
        const { rows } = await select(
          chamber,
          `${queryPrefixes} SELECT ?act ${chamberWhere(chamber, `${actPattern[chamber]} . ${legislatureFilter(chamber, legislature)} FILTER(isLiteral(?kind)) ${typeFilter(type)}`)} LIMIT 1`,
          signal,
          { timeoutMs: vocabularyTimeoutMs },
        );
        const [row] = rows;
        if (!row) return { chamber, present: false };
        if (row.act?.type !== 'uri') throw malformed(chamber);
        iri(chamber, row.act.value);
        return { chamber, present: true };
      } catch (error) {
        if (!partialFailureReason(error, signal)) throw error;
        return { chamber, present: undefined };
      }
    }),
  );
  const absent = published.find(({ present }) => present === false);
  if (absent && published.some(({ present }) => present === true))
    return {
      code: 'question_coverage',
      message: `${chamberName[absent.chamber]} has no published acts of type "${type}" in legislature ${legislature}.`,
      reference_topic: 'question_types',
    };
  return undefined;
}

function senateHydrateQueries(batch: readonly QuestionRoot[]) {
  const ids = batch.map(({ position }) => iri('senato', position.id));
  const matches = `FILTER(${ids.map((id) => `?act=${id}`).join(' || ')})`;
  return {
    recordQuery: `${senatePrefixes} SELECT DISTINCT ?act ?p ?value WHERE { ?act ?p ?value . ${matches} FILTER(?p=rdfs:label || ?p=osr:esito || ?p=osr:URLTesto) }`,
    signerQuery: `${senatePrefixes} SELECT DISTINCT ?act ?sig ?person ?name WHERE { ?act osr:iniziativa ?sig . ${matches} OPTIONAL { ?sig osr:senatore ?person } OPTIONAL { ?sig osr:presentatore ?name } }`,
  };
}

function hydrateQueries(
  chamber: Chamber,
  batch: readonly QuestionRoot[],
): { recordQuery: string; signerQuery: string; officeQuery?: string } {
  if (chamber === 'senato') return senateHydrateQueries(batch);
  const ids = batch.map(({ position }) => iri(chamber, position.id));
  const matches = `VALUES ?act { ${ids.join(' ')} }`;
  // Query the few record properties needed by the tool separately from signatories and offices.
  return {
    recordQuery: `${prefixes} SELECT DISTINCT ?act ?title ?done ?relation ?reference ?creator ${cameraWhere(`${matches} { { ?act dc:title ?title } UNION { ?act ocd:concluso ?done } UNION { ?act dc:relation ?relation } UNION { ?act dcterms:isReferencedBy ?reference } UNION { ?act dc:creator ?creator } }`)}`,
    signerQuery: `${prefixes} SELECT DISTINCT ?act ?p ?person ?first ?last ${cameraWhere(`${matches} VALUES ?p { ocd:primo_firmatario ocd:altro_firmatario } ?act ?p ?person . OPTIONAL { ?person foaf:firstName ?first; foaf:surname ?last }`)}`,
    officeQuery: `${prefixes} SELECT DISTINCT ?act ?office ?name ${cameraWhere(`${matches} ?act ocd:destinatario ?office . OPTIONAL { ?office rdfs:label ?name }`)}`,
  };
}

async function hydrate(chamber: Chamber, roots: QuestionRoot[], signal: AbortSignal) {
  // Senate sends these queries over GET (bounded by URL length). Camera sends them in a POST body.
  const batches = batchByChamber(
    chamber,
    roots,
    20,
    (batch) => senateHydrateQueries(batch).signerQuery,
  );
  for (const batch of batches) {
    const { recordQuery, signerQuery, officeQuery } = hydrateQueries(chamber, batch);
    const [records, signers, offices] = await Promise.all([
      select(chamber, recordQuery, signal),
      select(chamber, signerQuery, signal),
      officeQuery ? select(chamber, officeQuery, signal) : undefined,
    ]);
    if (
      chamber === 'camera' &&
      [records, signers, offices].some((result) => result && result.rows.length >= 10_000)
    )
      throw serviceUnavailable('Camera oversight details reached the 10,000-row ceiling.', {
        chamber,
        reason: 'upstream_invalid_response',
        recovery: { hint: 'Retry with a smaller limit to retrieve complete act details.' },
      });
    for (const { item, position } of batch) {
      const fields = records.rows.filter((row) => row.act?.value === position.id);
      for (const field of fields) {
        const predicate = field.p?.value;
        const value = field.value?.value;
        const title = field.title?.value ?? (predicate?.endsWith('#label') ? value : undefined);
        const done = field.done?.value;
        if (title) item.title = chamber === 'camera' ? cameraText(title) : title.trim();
        if (done === '0' || done === '1') item.concluded = done === '1';
        if (value && predicate?.endsWith('/esito')) item.outcome = value;
        for (const url of [
          field.relation?.value,
          field.reference?.value,
          predicate?.endsWith('/URLTesto') ? value : undefined,
        ]) {
          if (!url) continue;
          const link = chamber === 'camera' ? encodePublishedLinkSpaces(url) : url;
          if (!item.texts.some(({ url }) => url === link)) item.texts.push({ url: link });
        }
      }
      const signatures = signers.rows.filter((row) => row.act?.value === position.id);
      const first =
        chamber === 'camera'
          ? signatures.find((row) => row.p?.value.endsWith('/primo_firmatario'))
          : signatures.find(
              (row) =>
                row.sig?.value ===
                `http://dati.senato.it/iniziativa/INIZ-SINDISP-${position.id.slice(base.senato.length)}-1`,
            );
      const cameraCreator = fields.find((row) => row.creator)?.creator?.value;
      const name =
        first?.name?.value ??
        (first?.first && first.last ? `${first.first.value} ${first.last.value}` : cameraCreator);
      if (first && name) {
        const ident = first.person?.value
          .match(
            chamber === 'camera'
              ? /\/(?:deputato\.rdf\/d(r?\d+)_|persona\.rdf\/p(r?\d+)$)/u
              : /\/senatore\/(\d+)$/u,
          )
          ?.slice(1)
          .find(Boolean);
        const printedGroup = cameraCreator?.match(/\((.+)\)\s*$/u)?.[1];
        item.first_signatory = {
          name,
          ...(ident && { member_id: `${chamber}:${ident.replace(/^r/u, 'pr')}` }),
          ...(printedGroup && { published_group: printedGroup }),
        };
      }
      if (chamber === 'camera') {
        item.co_signer_count = new Set(
          signatures
            .filter((row) => row.p?.value.endsWith('/altro_firmatario'))
            .map((row) => row.person?.value),
        ).size;
        item.addressees =
          offices?.rows
            .filter((row) => row.act?.value === position.id && row.office)
            .map((row) => ({
              key: `camera:${row.office?.value.split('/').at(-1)}`,
              ...(row.name && { name: row.name.value }),
            })) ?? [];
      } else if (first) {
        item.co_signer_count = new Set(
          signatures
            .filter((row) => row.sig?.value !== first.sig?.value)
            .map((row) => row.person?.value ?? row.sig?.value),
        ).size;
      }
    }
  }
}

/** Count distinct acts for the member's resolved chamber identities without paging results. */
export async function countSignedQuestions(ids: MemberIds, term: Legislature, signal: AbortSignal) {
  const counts = await Promise.all(
    [ids.camera, ids.senato]
      .filter((id): id is MemberId => !!id && eligible(id.chamber, term))
      .map(async (member) => {
        const chamber = member.chamber;
        const queryPrefixes = chamber === 'senato' ? senateRootPrefixes : prefixes;
        const { rows } = await select(
          chamber,
          chamber === 'camera'
            ? // The gateway refuses COUNT. One distinct act per row; no match returns no group.
              `${queryPrefixes} SELECT ?term (SUM(1) AS ?count) ${cameraWhere(`{ SELECT DISTINCT ?act ?term WHERE { ${criteria(chamber, { legislature: term }, member)} } }`)} GROUP BY ?term`
            : `${queryPrefixes} SELECT (COUNT(DISTINCT ?act) AS ?count) ${chamberWhere(chamber, criteria(chamber, { legislature: term }, member))}`,
          signal,
        );
        const count = chamber === 'camera' && rows.length === 0 ? 0 : Number(rows[0]?.count?.value);
        if (!Number.isSafeInteger(count) || count < 0) throw malformed(chamber);
        return count;
      }),
  );
  return counts.reduce((sum, value) => sum + value, 0);
}

/** Search both published collections with independent keyset positions. */
export async function searchQuestions(input: Input, signal: AbortSignal) {
  const { cursor, limit, ...filters } = input;
  const { limit_applied, notices } = applyLimit(limit, 100);
  if (input.date_from && input.date_to && input.date_from > input.date_to)
    throw invalid('date_from must precede date_to.');
  if (
    input.legislature !== undefined &&
    !legislatures.some((l) => l.legislature === input.legislature)
  )
    throw invalid('Unknown legislature.');
  const cameraFilters = [
    input.addressee && 'addressee',
    input.concluded !== undefined && 'concluded',
  ].filter(Boolean);
  if (cameraFilters.length && input.chamber === 'senato')
    throw invalid('The Senate does not publish addressees or a concluded flag.');
  const member = input.member_id ? parseMemberId(input.member_id) : undefined;
  const chosen: Chamber[] = input.chamber === 'both' ? ['camera', 'senato'] : [input.chamber];
  const exclusions: string[] = [];
  const candidates = chosen.filter((chamber) => {
    const reasons: string[] = [];
    if (!eligible(chamber, input.legislature))
      reasons.push(
        `${chamberName[chamber]} oversight acts start with legislature ${firstQuestionTerm[chamber]}.`,
      );
    if (cameraFilters.length && chamber === 'senato')
      reasons.push(`Only Camera supports filtering by ${cameraFilters.join(' and ')}.`);
    if (member && member.chamber !== chamber)
      reasons.push(`The supplied member_id is scoped to ${chamberName[member.chamber]}.`);
    exclusions.push(...reasons);
    return reasons.length === 0;
  });
  if (exclusions.length)
    notices.push({
      code: 'question_coverage',
      message: [...new Set(exclusions)].join(' '),
      reference_topic: 'question_types',
    });
  const state = cursor ? decodeCursor(cursor, toolName, filters, pageState) : undefined;
  if (
    state &&
    (new Set(state.active).size !== state.active.length ||
      state.active.some((c) => !candidates.includes(c)) ||
      state.missing.some(
        (x) => !candidates.includes(x.chamber) || state.active.includes(x.chamber),
      ) ||
      state.active.length + state.missing.length !== candidates.length)
  )
    throw validationError('Invalid contributor set in oversight-act cursor.', {
      reason: 'invalid_cursor',
    });
  for (const missing of state?.missing ?? [])
    notices.push({
      code: 'partial_source_coverage',
      ...missing,
      message:
        'This page retains the previous partial chamber coverage. Restart without a cursor to retry both sources.',
    });
  const { completed, notices: partial } = await readChambers(
    state?.active ?? candidates,
    !state && candidates.length > 1,
    signal,
    (chamber) => getPage(chamber, input, member, state?.[chamber], limit_applied + 1, signal),
  );
  const order = (a: QuestionRoot, b: QuestionRoot) => {
    const byDate = (b.item.date ?? '').localeCompare(a.item.date ?? '');
    return byDate || (a.position.id > b.position.id ? -1 : Number(a.position.id < b.position.id));
  };
  let active = completed.map((part) => part.chamber);
  let merged = mergePages(
    completed.map((part) => part.value),
    order,
    limit_applied,
  );
  const details = await readChambers(active, !state && active.length > 1, signal, (chamber) =>
    hydrate(
      chamber,
      merged.items.filter((root) => root.item.chamber === chamber),
      signal,
    ),
  );
  if (details.notices.length) {
    partial.push(...details.notices);
    active = details.completed.map((part) => part.chamber);
    const hydrated = new Set(merged.items);
    merged = mergePages(
      completed.filter((part) => active.includes(part.chamber)).map((part) => part.value),
      order,
      limit_applied,
    );
    await Promise.all(
      active.map((chamber) =>
        hydrate(
          chamber,
          merged.items.filter((root) => root.item.chamber === chamber && !hydrated.has(root)),
          signal,
        ),
      ),
    );
  }
  const missing =
    state?.missing ??
    partial.flatMap((n) => ('chamber' in n ? [{ chamber: n.chamber, reason: n.reason }] : []));
  const positions: { camera?: After; senato?: After } = {
    ...(state?.camera && { camera: state.camera }),
    ...(state?.senato && { senato: state.senato }),
  };
  for (const row of merged.items) positions[row.item.chamber] = row.position;
  const noticesOut: Notice[] = [...notices, ...partial];
  if (
    active.length === 2 &&
    input.legislature !== undefined &&
    input.type &&
    completed.some(({ value }) => !value.length)
  ) {
    const coverage = await typeCoverage(completed, input.legislature, input.type, signal);
    if (coverage) noticesOut.push(coverage);
  }
  if (!merged.items.length)
    noticesOut.push({
      code: 'empty_results',
      message:
        'No oversight acts matched the selected sources and filters. Check the published types or widen the date interval.',
      reference_topic: 'question_types',
    });
  return {
    items: merged.items.map((row) => row.item),
    ...(input.legislature !== undefined && { legislature_applied: input.legislature }),
    limit_applied,
    next_cursor: merged.hasMore
      ? encodeCursor(toolName, filters, { active, missing, ...positions })
      : null,
    notices: noticesOut,
    sources: sourcesFor(active),
  };
}
