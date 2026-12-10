/** @fileoverview Senate legislative iter index and phase record queries. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  type BillBindings,
  type BillFilters,
  type BillOrder,
  billAfter,
  billDate,
  billDetailCache,
  compareBillOrder,
  dateFilters,
  invalidBillData,
  lowerBillBatch,
  osr,
  prefixesFor,
  readBillCollection,
  senateCollectionLastOffset,
  senateCollectionQuery,
  senateDdlBatch,
  senateDdlPrefix,
  senateIterPrefix,
  textField,
  uniqueRecords,
} from './bill-query.js';
import type { BillPhase, EnactedLaw } from './bill-schema.js';
import { cameraText } from './camera-text.js';
import { withinDeadline } from './deadline.js';
import { canonicalBillPhase, type MemberId, parseBillKey } from './identifiers.js';
import {
  batchSenateQuery,
  encodePublishedLinkSpaces,
  select,
  senateGetUrlLength,
  senateGetUrlMaxBytes,
} from './sparql-client.js';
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

const worstIterUri = `${senateIterPrefix}${'9'.repeat(12)}`;
const worstBillBoundary: BillOrder = ['9999-12-31', worstIterUri];
const worstSignedAfter = { root: worstIterUri, key: 'C.99999-quater-B' };

/** Read phase titles using bounded CONTAINS prefilters and root-only keyset paging. */
async function matchingTitleRoots(term: number, query: string, signal: AbortSignal) {
  const words = [...new Set(titleWords(query))];
  if (!words.length)
    throw validationError('The search text needs a word or number.', {
      reason: 'invalid_selector',
      field: 'query',
      recovery: { hint: 'Enter one or more terms from the Italian record text.' },
    });
  const size = 1000;
  const buildQuery = (terms: readonly string[], after?: string) => {
    const filters = terms
      .map((word) => `FILTER(CONTAINS(LCASE(STR(?title)),${rdfLiteral(word)}))`)
      .join(' ');
    const continuation = after === undefined ? '' : ` FILTER(STR(?root) >= ${rdfLiteral(after)})`;
    return `PREFIX osr:<${osr}> SELECT DISTINCT ?root ?title WHERE { ?phase osr:legislatura ${term}; osr:titolo ?title . ${orderedPhase('?root', '?phase', 'Title')}${filters ? ` ${filters}` : ''}${continuation} } ORDER BY STR(?root) LIMIT ${size}`;
  };
  const prefilters: string[] = [];
  for (const word of words.toSorted((a, b) => b.length - a.length)) {
    const candidate = [...prefilters, word];
    if (senateGetUrlLength(buildQuery(candidate, worstIterUri)) <= senateGetUrlMaxBytes) {
      prefilters.push(word);
    }
  }
  const matched = new Set<string>();
  let boundary: string | undefined;
  for (;;) {
    const { rows } = await select('senato', buildQuery(prefilters, boundary), signal);
    for (const row of rows) {
      const root = row.root?.value;
      const title = row.title?.value;
      if (!root?.startsWith(senateIterPrefix) || title === undefined) invalidBillData('senato');
      const tokens = new Set(titleWords(title));
      if (words.every((word) => tokens.has(word))) matched.add(root);
    }
    if (rows.length < size) return matched;
    const lastRoot = rows.at(-1)?.root?.value;
    if (!lastRoot || (boundary !== undefined && lastRoot <= boundary)) invalidBillData('senato');
    boundary = lastRoot;
  }
}

function buildSenateSelect(columns: string, pattern: string, tail: string) {
  const body = `SELECT DISTINCT ${columns} WHERE { ${pattern} }${tail ? ` ${tail}` : ''}`;
  return `${prefixesFor(body)} ${body}`;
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
    buildSenateSelect(columns, pattern, tail),
    signal,
    detail ? billDetailCache : {},
  );
}

function senatorSignature(phase: string, member: MemberId) {
  const person = rdfLiteral(member.uri);
  return `${phase} osr:iniziativa ?signature . ?signature osr:senatore ?senator . FILTER(STR(?senator) = ${person})`;
}

function phaseMatch(selector: { member: MemberId } | { cameraPhases: readonly string[] }) {
  if ('member' in selector) return senatorSignature('?signed', selector.member);
  return `?signed osr:fase ?signedKey . ${lowerBillBatch(selector.cameraPhases, 'signedKey')}`;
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
  if (signer && 'cameraPhases' in signer && signer.cameraPhases.length === 0) return [];
  const { query, origin, nature, status, initiative, date_from, date_to } = filters;
  const matching = query ? await matchingTitleRoots(term, query, signal) : undefined;
  if (matching?.size === 0) return [];
  const batchSize = matching ? 500 : limit;
  const dateBounded = Boolean(date_from || date_to);
  const date = dateBounded ? 'STR(?p)' : 'COALESCE(STR(?p),"")';
  const firstPredicates = [
    'osr:legislatura ?t',
    origin && 'osr:ramo ?or',
    nature && 'osr:natura ?na',
    initiative && 'osr:iniziativa ?in',
    dateBounded && 'osr:dataPresentazione ?p',
  ].filter(Boolean);
  const sharedPatterns = [
    `?root osr:fase ?s1 . ?s1 osr:ddl ?f; osr:progrIter ?o1 . ?f ${firstPredicates.join('; ')} .`,
    !dateBounded && 'OPTIONAL { ?f osr:dataPresentazione ?p }',
    initiative && '?in osr:tipoIniziativa ?ti .',
    status &&
      '?root osr:fase ?s2 . ?s2 osr:ddl ?l; osr:progrIter ?o2 . ?l osr:statoDdl ?st . OPTIONAL { ?root osr:fase ?s3 . ?s3 osr:ddl ?n; osr:progrIter ?o3 . FILTER(?o3>?o2) }',
  ].filter(Boolean);
  const sharedFilters = [
    `STR(?t)="${term}"`,
    '?o1=1',
    origin && `STR(?or)="${origin === 'camera' ? 'C' : 'S'}"`,
    nature && `REGEX(STR(?na),${rdfLiteral(senateNature[nature])},"i")`,
    initiative && `STR(?ti)=${rdfLiteral(senateInitiative[initiative])}`,
    status && `?o2>0&&STR(?st)=${rdfLiteral(status)}&&!BOUND(?n)`,
    dateFilters(filters, date),
  ].filter(Boolean);
  const buildSearchQuery = (
    activeSigner: typeof signer,
    boundary: BillOrder | undefined,
  ): string => {
    const patterns = [...sharedPatterns];
    const conditions = [...sharedFilters];
    if (activeSigner) {
      if ('member' in activeSigner) {
        patterns.push(
          '?root osr:fase ?s4 . ?s4 osr:ddl ?d; osr:progrIter ?o4 . ?d osr:iniziativa ?si . ?si osr:senatore ?se .',
        );
        conditions.push(`?o4>0&&STR(?se)=${rdfLiteral(activeSigner.member.uri)}`);
      } else {
        patterns.push('?root osr:fase ?s4 . ?s4 osr:ddl ?d; osr:progrIter ?o4 . ?d osr:fase ?k .');
        conditions.push(
          `?o4>0&&LCASE(STR(?k)) IN (${activeSigner.cameraPhases.map((value) => rdfLiteral(value.toLowerCase())).join(',')})`,
        );
      }
    }
    const cursorFilter = billAfter(boundary, date);
    if (cursorFilter) conditions.push(cursorFilter);
    return buildSenateSelect(
      `?root (${date} AS ?date)`,
      `${patterns.join(' ')} FILTER(${conditions.join('&&')})`,
      `ORDER BY DESC(?date) DESC(STR(?root)) LIMIT ${batchSize}`,
    );
  };
  const runBatch = async (activeSigner: typeof signer) => {
    const found: BillOrder[] = [];
    let boundary = after;
    for (;;) {
      const previous = boundary;
      const { rows } = await select('senato', buildSearchQuery(activeSigner, boundary), signal);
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
  };
  if (signer && 'cameraPhases' in signer) {
    const batches = batchSenateQuery(signer.cameraPhases, (cameraPhases) =>
      buildSearchQuery({ cameraPhases }, worstBillBoundary),
    );
    const pages: BillOrder[] = [];
    for (const batch of batches) {
      pages.push(...(await runBatch({ cameraPhases: batch.items })));
    }
    return [...new Map(pages.map((position) => [position[1], position])).values()]
      .sort(compareBillOrder)
      .slice(0, limit);
  }
  return runBatch(signer);
}

/** Resolve the Senate-index iter for an official phase URI or a term-qualified phase key. */
export async function resolveSenateIter(
  selector: { uri: string } | { term: number; phase: string },
  signal: AbortSignal,
) {
  const condition =
    'uri' in selector
      ? `FILTER(STR(?phase) = ${rdfLiteral(selector.uri)}) ?phase osr:legislatura ?term .`
      : `?phase osr:fase ?key; osr:legislatura ?term . FILTER(LCASE(STR(?key)) = ${rdfLiteral(selector.phase.toLowerCase())} && STR(?term) = "${selector.term}")`;
  const { rows } = await senateSelect(
    '?root ?term',
    `${orderedPhase('?root', '?phase', 'Matched')} ${condition}`,
    '',
    signal,
    true,
  );
  if (!rows.length) return;
  let term: number | undefined;
  const uniqueIters = new Set<string>();
  for (const row of rows) {
    const uri = row.root?.value;
    const id = uri?.startsWith(senateIterPrefix) ? uri.slice(senateIterPrefix.length) : undefined;
    const rowTerm = Number(row.term?.value);
    if (!uri || !id || !/^\d+$/u.test(id) || !Number.isSafeInteger(rowTerm) || rowTerm < 13)
      invalidBillData('senato');
    if (term !== undefined && rowTerm !== term) invalidBillData('senato');
    term = rowTerm;
    uniqueIters.add(uri);
  }
  const [uri, ...otherIters] = [...uniqueIters].sort((left, right) => {
    const leftId = BigInt(left.slice(senateIterPrefix.length));
    const rightId = BigInt(right.slice(senateIterPrefix.length));
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
  if (!uri || term === undefined) invalidBillData('senato');
  return { uri, term, ...(otherIters.length > 0 && { otherIters }) };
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
  const page = textField(row, 'page');
  const page_url = page && encodePublishedLinkSpaces(page);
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

/** Hydrate only emitted iter roots using RDF identity within the Senate GET URL budget. */
export async function readSenateIters(roots: readonly string[], term: number, signal: AbortSignal) {
  const byIter = new Map<string, SenatePhase[]>();
  const iterEntries = roots.map((root) => {
    const id = root.slice(senateIterPrefix.length);
    if (!root.startsWith(senateIterPrefix) || !/^\d+$/u.test(id)) invalidBillData('senato');
    return { root, term: `iter:${id}` };
  });
  const batches = batchSenateQuery(iterEntries, (batch) =>
    buildSenateSelect(
      '?root ?phase ?orderRead ?key ?title ?page ?stage ?nature ?initiative ?presented ?status ?statusDate ?shortTitle ?lawNumber ?lawDate',
      `${orderedPhase('?root', '?phase', 'Read')} FILTER(?root IN (${batch.map(({ term }) => term).join(',')})) ?phase osr:fase ?key; osr:titolo ?title . OPTIONAL { ?phase owl:sameAs ?page FILTER(REGEX(STR(?page), "^https?://", "i")) } OPTIONAL { ?phase osr:presentatoTrasmesso ?stage } OPTIONAL { ?phase osr:natura ?nature } OPTIONAL { ?phase osr:descrIniziativa ?initiative } OPTIONAL { ?phase osr:dataPresentazione ?presented } OPTIONAL { ?phase osr:statoDdl ?status } OPTIONAL { ?phase osr:dataStatoDdl ?statusDate } OPTIONAL { ?phase osr:sottotitolo ?shortTitle } OPTIONAL { ?phase osr:numeroLegge ?lawNumber; osr:dataLegge ?lawDate }`,
      'ORDER BY STR(?root) ?orderRead STR(?phase)',
    ),
  );
  for (const batch of batches) {
    const allowedRoots = new Set(batch.items.map(({ root }) => root));
    const { rows } = await select('senato', batch.query, signal, billDetailCache);
    for (const row of rows) {
      const root = row.root?.value;
      if (!root || !allowedRoots.has(root)) invalidBillData('senato');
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
  if ('cameraPhases' in signer && signer.cameraPhases.length === 0) return [];
  const result: { root: string; phase: string; first?: boolean }[] = [];
  const withRole = 'member' in signer;
  const first = withRole ? ' OPTIONAL { ?signature osr:primoFirmatario ?first }' : '';
  const buildSignedQuery = (activeSigner: typeof signer, after?: { root: string; key: string }) =>
    buildSenateSelect(
      withRole ? '?root ?key ?first' : '?root ?key',
      `${orderedPhase('?root', '?signed', 'Signed')} ${phaseMatch(activeSigner)} ?signed osr:legislatura ?term; osr:fase ?key . FILTER(STR(?term) = "${term}")${first}${
        after
          ? ` FILTER(STR(?root) > ${rdfLiteral(after.root)} || (STR(?root) = ${rdfLiteral(after.root)} && STR(?key) >= ${rdfLiteral(after.key)}))`
          : ''
      }`,
      `ORDER BY STR(?root) STR(?key)${withRole ? ' STR(?first)' : ''} LIMIT 501`,
    );
  const runBatch = async (activeSigner: typeof signer) => {
    let after: { root: string; key: string } | undefined;
    for (;;) {
      const { rows } = await select('senato', buildSignedQuery(activeSigner, after), signal);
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
        const firstFlag = firstSignature(row.first?.value);
        result.push({ root, phase, ...(firstFlag !== undefined && { first: firstFlag }) });
      }
      if (!hasMore) return;
      after = boundary;
    }
  };
  if ('cameraPhases' in signer) {
    const batches = batchSenateQuery(signer.cameraPhases, (cameraPhases) =>
      buildSignedQuery({ cameraPhases }, worstSignedAfter),
    );
    for (const batch of batches) {
      await runBatch({ cameraPhases: batch.items });
    }
    return result;
  }
  await runBatch(signer);
  return result;
}

function senateMember(row: BillBindings, field = 'member') {
  const id = /^https?:\/\/dati\.senato\.it\/senatore\/(\d+)$/u.exec(row[field]?.value ?? '')?.[1];
  return id ? `senato:${id}` : undefined;
}

const defaultNameFields = { given: 'given', family: 'family', label: 'label', name: 'name' };
const signatureNameFields = { given: 'g', family: 'f', label: 'l', name: 'n' };
function nameOf(row: BillBindings, fields = defaultNameFields) {
  const parts = [textField(row, fields.given), textField(row, fields.family)]
    .filter(Boolean)
    .join(' ');
  const printed = row[fields.name];
  return (
    (printed?.type === 'literal' || printed?.type === 'typed-literal'
      ? textField(row, fields.name)
      : undefined) ??
    (parts || textField(row, fields.label))
  );
}

/** Projected columns and pattern of each nested collection read for a batch of phase roots. */
const phaseCollections = {
  texts: [
    '?kind ?text',
    '?root ?kind ?text . FILTER(?kind IN (osr:testoPresentato,osr:testoApprovato,osr:URLTesto,osr:URLTestoXml))',
  ],
  signatures: [
    '?m ?n ?g ?f ?l ?p ?a ?w',
    '?root osr:iniziativa ?s . OPTIONAL{?s osr:senatore ?m . OPTIONAL{?m foaf:firstName ?g;foaf:lastName ?f}OPTIONAL{?m rdfs:label ?l}}OPTIONAL{?s osr:presentatore ?n}OPTIONAL{?s osr:primoFirmatario ?p}OPTIONAL{?s osr:dataAggiuntaFirma ?a}OPTIONAL{?s osr:dataRitiroFirma ?w}',
  ],
  /**
   * On a Camera phase the Senate index links no senator to an appointment and publishes only the
   * appointment's own label (`On. <name>`), read as ?n.
   */
  appointments: [
    '?member ?given ?family ?label ?role ?date ?n',
    '?root osr:relatore ?a . OPTIONAL{?a osr:senatore ?member . OPTIONAL{?member foaf:firstName ?given;foaf:lastName ?family}OPTIONAL{?member rdfs:label ?label}}OPTIONAL{?a rdfs:label ?n}OPTIONAL{?a osr:tipoRelatore ?role}OPTIONAL{?a osr:dataNomina ?date}',
  ],
  assignments: [
    '?committee ?type ?label ?sede ?date',
    '?root osr:assegnazione ?a . OPTIONAL { ?a osr:organo ?committee } OPTIONAL { ?a rdfs:label ?label } OPTIONAL { ?a osr:tipoCommissione ?type } OPTIONAL { ?a osr:sede ?sede } OPTIONAL { ?a osr:dataAssegnazione ?date }',
  ],
} as const satisfies Record<string, readonly [columns: string, pattern: string]>;

/** One deadline for every batch, page, and retry of a bill's Senate hydration, inside the 60 s client timeout. */
const senateHydrationBudgetMs = 30_000;

/**
 * Expand published URNs, signatures, rapporteurs, and assignments in GET batches sized so the
 * deepest page any collection walk can request (OFFSET 9500) stays within the URL budget.
 * Throws upstream_timeout when the hydration deadline expires; caller cancellation propagates.
 */
export function hydrateSenateBills(phases: readonly SenatePhase[], signal: AbortSignal) {
  const batches = batchSenateQuery(phases, (batch) => {
    const roots = senateDdlBatch(batch.map(({ uri }) => uri));
    return Object.values(phaseCollections)
      .map(([columns, pattern]) =>
        senateCollectionQuery(columns, `${pattern} ${roots}`, senateCollectionLastOffset),
      )
      .reduce((longest, query) =>
        senateGetUrlLength(query) > senateGetUrlLength(longest) ? query : longest,
      );
  });
  return withinDeadline(
    signal,
    senateHydrationBudgetMs,
    {
      chamber: 'senato',
      message: `Senate bill hydration did not finish within ${senateHydrationBudgetMs / 1000} s.`,
      recovery: phases.some(({ chamber }) => chamber === 'camera')
        ? 'Retry the bill later. A Camera phase key returns the Camera record while the Senate is slow.'
        : 'Retry the bill later.',
    },
    async (bounded) => {
      const hydrated = new Map<string, BillPhase>();
      for (const batch of batches) {
        for (const [uri, phase] of await hydrateSenateBatch(batch.items, bounded))
          hydrated.set(uri, phase);
      }
      return hydrated;
    },
  );
}

async function hydrateSenateBatch(phases: readonly SenatePhase[], signal: AbortSignal) {
  const roots = senateDdlBatch(phases.map(({ uri }) => uri));
  const read = ([columns, pattern]: readonly [string, string]) =>
    readBillCollection('senato', columns, `${pattern} ${roots}`, signal);
  const [texts, signatures, appointments, assignments] = await Promise.all([
    read(phaseCollections.texts),
    read(phaseCollections.signatures),
    read(phaseCollections.appointments),
    read(phaseCollections.assignments),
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
              if (/^https?:\/\//iu.test(reference))
                return [{ kind, url: encodePublishedLinkSpaces(reference) }];
              return [];
            }),
          ),
          signatories: uniqueRecords(
            rowsOf(signatures).flatMap((row) => {
              const name = nameOf(row, signatureNameFields);
              const first_signatory = firstSignature(row.p?.value);
              if (!name) return [];
              const member_id = senateMember(row, 'm');
              const added_on = billDate(row, 'a');
              const withdrawn_on = billDate(row, 'w');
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
              // A linked senator's names win over the appointment label ("Sen. …" on a Senate phase).
              const name = nameOf(row) ?? textField(row, 'n');
              if (!name) return [];
              const member_id = senateMember(row);
              const role = textField(row, 'role');
              const date = billDate(row, 'date');
              return [
                {
                  name,
                  ...(member_id && { member_id }),
                  ...(role && { role }),
                  ...(date && { date }),
                },
              ];
            }),
          ),
          referrals: uniqueRecords(
            rowsOf(assignments).flatMap((row) => {
              const committee_id =
                row.committee?.type === 'uri' ? textField(row, 'committee') : undefined;
              const label = textField(row, 'label');
              const committee_name =
                (label ? cameraText(label) : undefined) || textField(row, 'type');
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
