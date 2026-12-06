/** @fileoverview Senate legislative iter index and phase record queries. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  type BillBindings,
  type BillFilters,
  type BillOrder,
  billAfter,
  billBatch,
  billDate,
  billDetailCache,
  billPrefixes,
  compareBillOrder,
  dateFilters,
  invalidBillData,
  osr,
  readBillCollection,
  senateDdlPrefix,
  senateIterPrefix,
  textField,
  uniqueRecords,
} from './bill-query.js';
import type { BillPhase, EnactedLaw } from './bill-schema.js';
import { canonicalBillPhase, type MemberId, parseBillKey } from './identifiers.js';
import { select } from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

/** A Senate index phase, including its own record URI when the phase belongs to Camera. */
export interface SenatePhase extends BillPhase {
  laws?: EnactedLaw[];
  shortTitle?: string;
}

/** Positive iter steps are ordered phases. The Senate also links cross-references at negative positions. */
function orderedPhase(root: string, phase: string, n: string) {
  return `${root} osr:fase ?step${n} . ?step${n} osr:ddl ${phase}; osr:progrIter ?order${n} . FILTER(?order${n} > 0)`;
}

const senateNature: Record<NonNullable<BillFilters['nature']>, string> = {
  ordinaria: 'ordinari',
  conversione_di_decreto_legge: 'conversione di decreto-legge',
  bilancio: 'bilancio',
  costituzionale: 'costituzional',
};

const senateInitiative: Record<NonNullable<BillFilters['initiative']>, string> = {
  government: 'Governativa',
  parliamentary: 'Parlamentare',
  regional: 'Regionale',
  popular: 'Popolare',
  cnel: 'CNEL',
};

const titleWords = (title: string) =>
  title
    .normalize('NFC')
    .toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];

/** Read phase titles separately so title matching does not depend on a full-text extension. */
async function matchingTitleRoots(term: number, query: string, signal: AbortSignal) {
  const words = titleWords(query);
  if (!words.length)
    throw validationError('The search text needs a word or number.', {
      reason: 'invalid_selector',
      field: 'query',
      recovery: { hint: 'Enter one or more terms from the Italian record text.' },
    });
  const matched = new Set<string>();
  const size = 1000;
  for (let offset = 0; ; offset += size) {
    const { rows } = await select(
      'senato',
      `PREFIX osr:<${osr}> SELECT DISTINCT ?root ?title WHERE {
        ?phase osr:legislatura ${term}; osr:titolo ?title .
        ${orderedPhase('?root', '?phase', 'Title')}
      } ORDER BY STR(?root) STR(?title) LIMIT ${size} OFFSET ${offset}`,
      signal,
    );
    for (const row of rows) {
      const root = row.root?.value;
      const title = row.title?.value;
      if (!root?.startsWith(senateIterPrefix) || title === undefined) invalidBillData('senato');
      const tokens = new Set(titleWords(title));
      if (words.every((word) => tokens.has(word))) matched.add(root);
    }
    if (rows.length < size) return matched;
  }
}

function senateSelect(
  columns: string,
  pattern: string,
  tail: string,
  signal: AbortSignal,
  detail = false,
) {
  return select(
    'senato',
    `${billPrefixes} SELECT DISTINCT ${columns} WHERE { ${pattern} } ${tail}`,
    signal,
    detail ? billDetailCache : {},
  );
}

function senatorSignature(phase: string, member: MemberId) {
  const person = rdfLiteral(member.uri);
  return `${phase} osr:iniziativa ?signature . ?signature osr:senatore ?senator .
    FILTER(STR(?senator) = ${person})`;
}

function phaseMatch(selector: { member: MemberId } | { cameraPhases: readonly string[] }) {
  if ('member' in selector) return senatorSignature('?signed', selector.member);
  return `?signed osr:fase ?signedKey . ${billBatch(selector.cameraPhases, 'signedKey')}`;
}

/** Select a single row per iter, matching title or signatories on any phase. */
export async function searchSenateBills(
  term: number,
  filters: BillFilters,
  signer: { member: MemberId } | { cameraPhases: readonly string[] } | undefined,
  after: BillOrder | undefined,
  limit: number,
  signal: AbortSignal,
) {
  const { query, origin, nature, status, initiative } = filters;
  const matching = query ? await matchingTitleRoots(term, query, signal) : undefined;
  if (matching?.size === 0) return [];
  const found: BillOrder[] = [];
  const batchSize = matching ? 500 : limit;
  let boundary = after;
  const date = 'COALESCE(STR(?presented), "")';
  const conditions = [
    origin &&
      `?first osr:ramo ?origin . FILTER(STR(?origin) = "${origin === 'camera' ? 'C' : 'S'}")`,
    nature &&
      `?first osr:natura ?nature . FILTER(REGEX(STR(?nature), ${rdfLiteral(senateNature[nature])}, "i"))`,
    initiative &&
      `?first osr:iniziativa ?initiator . ?initiator osr:tipoIniziativa ?initiative .
      FILTER(STR(?initiative) = ${rdfLiteral(senateInitiative[initiative])})`,
    status &&
      `${orderedPhase('?root', '?latest', 'Latest')} ?latest osr:statoDdl ?status .
      FILTER(STR(?status) = ${rdfLiteral(status)})
      OPTIONAL { ${orderedPhase('?root', '?later', 'Later')} FILTER(?orderLater > ?orderLatest) }
      FILTER(!BOUND(?later))`,
    signer && `${orderedPhase('?root', '?signed', 'Signed')} ${phaseMatch(signer)}`,
    dateFilters(filters, date),
  ]
    .filter(Boolean)
    .join('\n');
  for (;;) {
    const previous = boundary;
    const { rows } = await senateSelect(
      `?root (${date} AS ?date)`,
      `${orderedPhase('?root', '?first', 'First')}
        ?first osr:legislatura ?term . FILTER(STR(?term) = "${term}")
        FILTER(?orderFirst = 1)
        OPTIONAL { ?first osr:dataPresentazione ?presented }
        ${conditions} ${billAfter(boundary, date)}`,
      `ORDER BY DESC(?date) DESC(STR(?root)) LIMIT ${batchSize}`,
      signal,
    );
    for (const row of rows) {
      const root = row.root?.value;
      if (!root?.startsWith(senateIterPrefix)) invalidBillData('senato');
      const order: BillOrder = [row.date?.value ?? '', root];
      if (!matching || matching.has(root)) found.push(order);
      if (found.length === limit) return found;
      boundary = order;
    }
    if (rows.length < batchSize) return found;
    if (!boundary || (previous && compareBillOrder(previous, boundary) >= 0))
      invalidBillData('senato');
  }
}

/** Resolve the Senate-index iter for an official phase URI or a term-qualified phase key. */
export async function resolveSenateIter(
  selector: { uri: string } | { term: number; phase: string },
  signal: AbortSignal,
) {
  const condition =
    'uri' in selector
      ? `FILTER(STR(?phase) = ${rdfLiteral(selector.uri)})`
      : `?phase osr:fase ?key; osr:legislatura ?term .
      FILTER(STR(?key) = ${rdfLiteral(selector.phase)} && STR(?term) = "${selector.term}")`;
  const { rows } = await senateSelect(
    '?root ?term',
    `${orderedPhase('?root', '?phase', 'Matched')} ${condition}
    ${'uri' in selector ? '?phase osr:legislatura ?term .' : ''}`,
    'LIMIT 2',
    signal,
    true,
  );
  if (!rows.length) return;
  const uri = rows[0]?.root?.value;
  const term = Number(rows[0]?.term?.value);
  if (
    rows.length !== 1 ||
    !uri?.startsWith(senateIterPrefix) ||
    !Number.isSafeInteger(term) ||
    term < 13
  )
    invalidBillData('senato');
  return { uri, term };
}

function readPhase(row: BillBindings, legislature: number): SenatePhase {
  const uri = row.phase?.value;
  const phase = row.key?.value;
  const order = Number(row.orderRead?.value);
  const title = textField(row, 'title');
  if (
    !uri?.startsWith(senateDdlPrefix) ||
    !/^\d+$/u.test(uri.slice(senateDdlPrefix.length)) ||
    !phase ||
    !canonicalBillPhase.test(phase) ||
    !title ||
    !Number.isSafeInteger(order) ||
    order < 1
  )
    invalidBillData('senato');
  const parsed = parseBillKey(`${legislature}:${phase}`);
  if (!parsed.key || !parsed.number) invalidBillData('senato');
  const page_url = textField(row, 'page');
  const nature = textField(row, 'nature');
  const initiative = textField(row, 'initiative');
  const presented_on = billDate(row, 'presented');
  const status = textField(row, 'status');
  const status_on = billDate(row, 'statusDate');
  const lawNumber = textField(row, 'lawNumber');
  const lawDate = billDate(row, 'lawDate');
  const shortTitle = textField(row, 'shortTitle');
  const stageValue = row.stage?.value.toLowerCase().trim();
  const stage =
    stageValue === 'presentato'
      ? 'presented'
      : stageValue === 'trasmesso'
        ? 'transmitted'
        : undefined;
  return {
    key: parsed.key,
    number: parsed.number,
    chamber: parsed.chamber,
    order,
    uri,
    title,
    ...(page_url && { page_url }),
    ...(stage && { stage }),
    ...(nature && { nature }),
    ...(initiative && { initiative }),
    ...(presented_on && { presented_on }),
    ...(status && { status }),
    ...(status_on && { status_on }),
    ...(lawNumber &&
      /^\d+$/u.test(lawNumber) &&
      lawDate && {
        laws: [{ number: lawNumber, date: lawDate }],
      }),
    ...(shortTitle && { shortTitle }),
  };
}

/** Hydrate only emitted iter roots using RDF identity rather than string equality. */
export async function readSenateIters(roots: readonly string[], term: number, signal: AbortSignal) {
  const byIter = new Map<string, SenatePhase[]>();
  for (let offset = 0; offset < roots.length; offset += 20) {
    const batch = roots.slice(offset, offset + 20);
    const terms = batch.map((root) => {
      const id = root.slice(senateIterPrefix.length);
      if (!root.startsWith(senateIterPrefix) || !/^\d+$/u.test(id)) invalidBillData('senato');
      return `iter:${id}`;
    });
    const { rows } = await select(
      'senato',
      `PREFIX osr:<${osr}> PREFIX owl:<http://www.w3.org/2002/07/owl#>
      PREFIX iter:<${senateIterPrefix}> SELECT DISTINCT
      ?root ?phase ?orderRead ?key ?title ?page ?stage ?nature ?initiative ?presented ?status ?statusDate ?shortTitle ?lawNumber ?lawDate WHERE {
        ${orderedPhase('?root', '?phase', 'Read')} FILTER(?root IN (${terms.join(', ')}))
        ?phase osr:fase ?key; osr:titolo ?title .
        OPTIONAL { ?phase owl:sameAs ?page FILTER(REGEX(STR(?page), "^https?://", "i")) }
        OPTIONAL { ?phase osr:presentatoTrasmesso ?stage } OPTIONAL { ?phase osr:natura ?nature }
        OPTIONAL { ?phase osr:descrIniziativa ?initiative } OPTIONAL { ?phase osr:dataPresentazione ?presented }
        OPTIONAL { ?phase osr:statoDdl ?status } OPTIONAL { ?phase osr:dataStatoDdl ?statusDate }
        OPTIONAL { ?phase osr:sottotitolo ?shortTitle }
        OPTIONAL { ?phase osr:numeroLegge ?lawNumber; osr:dataLegge ?lawDate }
      } ORDER BY STR(?root) ?orderRead STR(?phase)`,
      signal,
      billDetailCache,
    );
    for (const row of rows) {
      const root = row.root?.value;
      if (!root || !batch.includes(root)) invalidBillData('senato');
      const phase = readPhase(row, term);
      const phases = byIter.get(root) ?? [];
      phases.push(phase);
      byIter.set(root, phases);
    }
  }
  for (const [root, phases] of byIter) {
    const byPhase = Map.groupBy(phases, ({ laws: _laws, ...phase }) => JSON.stringify(phase));
    const merged = [...byPhase.values()].map(([first, ...others]) => {
      if (!first) invalidBillData('senato');
      const laws = uniqueRecords([first, ...others].flatMap((phase) => phase.laws ?? []));
      return laws.length ? { ...first, laws } : first;
    });
    byIter.set(
      root,
      merged.sort((a, b) => a.order - b.order),
    );
  }
  return byIter;
}

function firstSignature(value: string | undefined): boolean | undefined {
  const flag = value?.trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 's' || flag === 'si' || flag === 'sì')
    return true;
  if (flag === '0' || flag === 'false' || flag === 'n' || flag === 'no') return false;
  return undefined;
}

/** Read distinct Senate-index signature matches and Camera-to-iter links. */
export async function senateSignedBills(
  term: number,
  signer: { member: MemberId } | { cameraPhases: readonly string[] },
  signal: AbortSignal,
) {
  const result: { root: string; phase: string; first?: boolean }[] = [];
  const withRole = 'member' in signer;
  const first = withRole ? 'OPTIONAL { ?signature osr:primoFirmatario ?first }' : '';
  let after: { root: string; key: string } | undefined;
  for (;;) {
    const { rows } = await senateSelect(
      withRole ? '?root ?key ?first' : '?root ?key',
      `${orderedPhase('?root', '?signed', 'Signed')}
      ${phaseMatch(signer)} ?signed osr:legislatura ?term; osr:fase ?key .
      FILTER(STR(?term) = "${term}") ${first}
      ${
        after
          ? `FILTER(STR(?root) > ${rdfLiteral(after.root)} ||
        (STR(?root) = ${rdfLiteral(after.root)} && STR(?key) >= ${rdfLiteral(after.key)}))`
          : ''
      }`,
      `ORDER BY STR(?root) STR(?key) ${withRole ? 'STR(?first)' : ''} LIMIT 501`,
      signal,
    );
    const hasMore = rows.length === 501;
    const extra = hasMore ? rows[500] : undefined;
    const boundary =
      extra?.root?.value && extra.key?.value
        ? { root: extra.root.value, key: extra.key.value }
        : undefined;
    if (hasMore && (!boundary || (after?.root === boundary.root && after.key === boundary.key)))
      invalidBillData('senato');
    for (const row of rows) {
      const root = row.root?.value;
      const phase = row.key?.value;
      if (!root?.startsWith(senateIterPrefix) || !phase) invalidBillData('senato');
      if (root === boundary?.root && phase === boundary?.key) continue;
      const first = firstSignature(row.first?.value);
      result.push({ root, phase, ...(first !== undefined && { first }) });
    }
    if (!hasMore) return result;
    after = boundary;
  }
}

function senateMember(row: BillBindings) {
  const id = /^https?:\/\/dati\.senato\.it\/senatore\/(\d+)$/u.exec(row.member?.value ?? '')?.[1];
  return id ? `senato:${id}` : undefined;
}

const names =
  'OPTIONAL { ?member foaf:firstName ?given; foaf:lastName ?family } OPTIONAL { ?member rdfs:label ?label }';
function nameOf(row: BillBindings) {
  const parts = [textField(row, 'given'), textField(row, 'family')].filter(Boolean).join(' ');
  const printed = row.name;
  return (
    (printed?.type === 'literal' || printed?.type === 'typed-literal'
      ? textField(row, 'name')
      : undefined) ??
    (parts || textField(row, 'label'))
  );
}

/** Expand published URNs, signatures, rapporteurs, and assignments in bounded GET batches. */
export async function hydrateSenateBills(phases: readonly SenatePhase[], signal: AbortSignal) {
  const hydrated = new Map<string, BillPhase>();
  for (let offset = 0; offset < phases.length; offset += 20) {
    const batch = phases.slice(offset, offset + 20);
    for (const [uri, phase] of await hydrateSenateBatch(batch, signal)) hydrated.set(uri, phase);
  }
  return hydrated;
}

async function hydrateSenateBatch(phases: readonly SenatePhase[], signal: AbortSignal) {
  const roots = billBatch(
    phases.map(({ uri }) => uri),
    'root',
  );
  const read = (fields: string, body: string) =>
    readBillCollection('senato', fields, `${body} ${roots}`, signal);
  const [texts, signatures, appointments, assignments] = await Promise.all([
    read(
      '?kind ?text',
      '?root ?kind ?text . FILTER(?kind IN (osr:testoPresentato, osr:testoApprovato, osr:URLTesto, osr:URLTestoXml))',
    ),
    read(
      '?member ?name ?given ?family ?label ?first ?added ?withdrawn',
      `?root osr:iniziativa ?signature .
      OPTIONAL { ?signature osr:senatore ?member . ${names} }
      OPTIONAL { ?signature osr:presentatore ?name } OPTIONAL { ?signature osr:primoFirmatario ?first }
      OPTIONAL { ?signature osr:dataAggiuntaFirma ?added } OPTIONAL { ?signature osr:dataRitiroFirma ?withdrawn }`,
    ),
    read(
      '?member ?given ?family ?label ?role ?date ?committee',
      `?root osr:relatore ?appointment .
      ?appointment osr:senatore ?member . ${names}
      OPTIONAL { ?appointment osr:tipoRelatore ?role } OPTIONAL { ?appointment osr:dataNomina ?date }
      OPTIONAL { ?appointment osr:commissione ?committee }`,
    ),
    read(
      '?committee ?type ?label ?sede ?date',
      `?root osr:assegnazione ?assignment .
      OPTIONAL { ?assignment osr:commissione ?committee . OPTIONAL { ?committee rdfs:label ?label } }
      OPTIONAL { ?assignment osr:tipoCommissione ?type }
      OPTIONAL { ?assignment osr:sede ?sede } OPTIONAL { ?assignment osr:dataAssegnazione ?date }`,
    ),
  ]);
  return new Map(
    phases.map(({ shortTitle: _shortTitle, laws: _laws, ...phase }) => {
      const rowsOf = (collection: Map<string, BillBindings[]>) => collection.get(phase.uri) ?? [];
      return [
        phase.uri,
        {
          ...phase,
          texts: uniqueRecords(
            rowsOf(texts).flatMap<NonNullable<BillPhase['texts']>[number]>((row) => {
              const reference = textField(row, 'text');
              const kind = row.kind?.value.split('/').at(-1);
              if (!reference || !kind) return [];
              if (reference.startsWith('urn:')) return [{ kind, urn: reference }];
              if (/^https?:\/\//iu.test(reference)) return [{ kind, url: reference }];
              return [];
            }),
          ),
          signatories: uniqueRecords(
            rowsOf(signatures).flatMap((row) => {
              const name = nameOf(row);
              const first_signatory = firstSignature(row.first?.value);
              if (!name) return [];
              const member_id = senateMember(row);
              const added_on = billDate(row, 'added');
              const withdrawn_on = billDate(row, 'withdrawn');
              return [
                {
                  name,
                  ...(first_signatory !== undefined && { first_signatory }),
                  ...(member_id && { member_id }),
                  ...(added_on && { added_on }),
                  ...(withdrawn_on && { withdrawn_on }),
                },
              ];
            }),
          ),
          rapporteurs: uniqueRecords(
            rowsOf(appointments).flatMap((row) => {
              const name = nameOf(row);
              if (!name) return [];
              const member_id = senateMember(row);
              const role = textField(row, 'role');
              const committee_id = textField(row, 'committee');
              const date = billDate(row, 'date');
              return [
                {
                  name,
                  ...(member_id && { member_id }),
                  ...(role && { role }),
                  ...(committee_id && { committee_id }),
                  ...(date && { date }),
                },
              ];
            }),
          ),
          referrals: uniqueRecords(
            rowsOf(assignments).flatMap((row) => {
              const committee_id = textField(row, 'committee');
              const committee_name = textField(row, 'label') ?? textField(row, 'type');
              const sede = textField(row, 'sede');
              const date = billDate(row, 'date');
              return [
                {
                  ...(committee_id && { committee_id }),
                  ...(committee_name && { committee_name }),
                  ...(sede && { sede }),
                  ...(date && { date }),
                },
              ];
            }),
          ),
        },
      ];
    }),
  );
}
