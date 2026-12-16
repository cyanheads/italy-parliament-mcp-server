/** @fileoverview Camera bill search and hydration, including historical legislatures. */
import {
  type BillBindings,
  type BillFilters,
  type BillOrder,
  billDate,
  billDetailCache,
  billPrefixes,
  cameraActPrefix,
  compareBillOrder,
  invalidBillData,
  ocd,
  readBillCollection,
  textField,
  uniqueRecords,
} from './bill-query.js';
import type { BillPhase } from './bill-schema.js';
import { cameraWhere, ifBound } from './camera-sparql.js';
import { cameraText } from './camera-text.js';
import {
  cameraBillNumberPattern,
  cameraBillUriVariants,
  cameraDeputyPrefix,
  cameraLegislatureUri,
  type Legislature,
  type MemberId,
  parseBillKey,
} from './identifiers.js';
import { nameKey } from './signatories.js';
import { encodePublishedLinkSpaces, select } from './sparql-client.js';
import { rdfLiteral, textIndexExpression } from './sparql-literal.js';

const base = '?root a ocd:atto; dc:title ?title .';
const orderDate = ifBound(
  '?published',
  'REPLACE(STR(?published), "^([0-9]{4})([0-9]{2})([0-9]{2})$", "$1-$2-$3")',
);
const cameraDateLiteral = (date: string) => rdfLiteral(date.replaceAll('-', ''));
const state =
  '?root ocd:rif_statoIter ?event . ?event dc:type ?status . OPTIONAL { ?event dc:date ?statusDate }';
/** Keep only the latest `state` event. BIND and FILTER clauses follow every triple pattern. */
const latestStateFilter = `BIND(${ifBound('?statusDate')} AS ?statusDay) BIND(STR(?event) AS ?eventKey)
  FILTER NOT EXISTS {
    ?root ocd:rif_statoIter ?newer . ?newer dc:type ?newStatus .
    OPTIONAL { ?newer dc:date ?newDate }
    BIND(${ifBound('?newDate')} AS ?newDay) BIND(STR(?newer) AS ?newerKey)
    FILTER(?newDay > ?statusDay || (?newDay = ?statusDay && ?newerKey > ?eventKey))
  }`;

const cameraNature = {
  ordinaria: ['proposta_legge_ordinaria', 'disegno_legge_ordinario'],
  costituzionale: ['proposta_legge_costituzionale', 'disegno_legge_costituzionale'],
} as const;

const cameraInitiative: Record<NonNullable<BillFilters['initiative']>, string> = {
  government: 'govern',
  parliamentary: 'parlament',
  regional: 'region',
  popular: 'popolar',
  cnel: 'cnel',
};

/** Camera only publishes ordinary and constitutional nature values, starting in legislature 16. */
export function cameraBillNature(term: Legislature, nature: NonNullable<BillFilters['nature']>) {
  if (typeof term !== 'number' || term < 16)
    return { message: `Camera does not publish bill nature for legislature ${term}.` };
  if (nature === 'bilancio' || nature === 'conversione_di_decreto_legge')
    return { message: `Camera does not publish a separate bill nature value for ${nature}.` };
  return { values: cameraNature[nature] };
}

function cameraTerm(term: Legislature) {
  return `?root ocd:rif_leg <${cameraLegislatureUri(term)}> .`;
}

function cameraSelect(
  columns: string,
  pattern: string,
  tail: string,
  signal: AbortSignal,
  detail = false,
) {
  return select(
    'camera',
    `${billPrefixes} SELECT DISTINCT ${columns} ${cameraWhere(pattern)} ${tail}`,
    signal,
    detail ? billDetailCache : {},
  );
}

/** Signature triples, and the BIND and FILTER clauses that follow every triple pattern. */
function signaturePattern(member: MemberId, term: Legislature) {
  const person = rdfLiteral(member.uri);
  const deputyPrefix = cameraDeputyPrefix(member);
  // Kingdom deputy suffixes use published numbers such as 8 and 08 for the same legislature.
  const signer = member.id.startsWith('pr')
    ? `BIND(STRSTARTS(?signerKey, ${rdfLiteral(deputyPrefix)}) AS ?deputySigner) FILTER(?signerKey = ${person} || ?deputySigner || ?personKey = ${person})`
    : `FILTER(?signerKey IN (${person}, ${rdfLiteral(`${deputyPrefix}${term}`)}) || ?personKey = ${person})`;
  return {
    pattern: `?root ?role ?signer .
    FILTER(?role IN (ocd:primo_firmatario, ocd:altro_firmatario))
    OPTIONAL { ?signer ocd:rif_persona ?person }`,
    filter: `BIND(STR(?signer) AS ?signerKey) BIND(STR(?person) AS ?personKey) ${signer}`,
  };
}

function cameraTitle(row: BillBindings, root: string, order = 1): BillPhase {
  const parsed = parseBillKey(root);
  const title = textField(row, 'title');
  if (!parsed.key || !parsed.number || !title) invalidBillData('camera');
  const page = textField(row, 'page');
  const page_url = page && encodePublishedLinkSpaces(page);
  const nature = textField(row, 'nature') ?? textField(row, 'natureUri')?.split('/').at(-1);
  const initiative = textField(row, 'initiative');
  const presented_on = billDate(row, 'published');
  const status = textField(row, 'status');
  const status_on = billDate(row, 'statusDate');
  return {
    key: parsed.key,
    chamber: 'camera',
    number: textField(row, 'number') ?? parsed.number,
    order,
    title: cameraText(title),
    uri: root,
    ...(page_url && { page_url }),
    ...(nature && { nature }),
    ...(initiative && { initiative }),
    ...(presented_on && { presented_on }),
    ...(status && { status }),
    ...(status_on && { status_on }),
  };
}

const fields = `OPTIONAL { ?root dc:identifier ?number }
  OPTIONAL { ?root dc:date ?published }
  OPTIONAL { ?root dcterms:isReferencedBy ?page }
  OPTIONAL { ?root ocd:iniziativa ?initiative }
  OPTIONAL { ?root ocd:rif_natura ?natureUri . OPTIONAL { ?natureUri rdfs:label ?nature } }
  OPTIONAL { ${state} }`;
const columns =
  '?root ?title ?published ?page ?initiative ?natureUri ?nature ?status ?statusDate ?event ?number';

/** Select historical root acts in date/key order before fetching their summary fields. */
export async function searchCameraBills(
  term: Legislature,
  filters: BillFilters,
  member: MemberId | undefined,
  after: BillOrder | undefined,
  limit: number,
  signal: AbortSignal,
) {
  const { query, nature, initiative, status, date_from, date_to } = filters;
  const sameDate = date_from && date_from === date_to;
  const natureValues = nature && cameraBillNature(term, nature).values;
  if (nature && !natureValues) return [];
  const signature = member && signaturePattern(member, term);
  const conditions = [
    cameraTerm(term),
    `FILTER(REGEX(STR(?root), ${rdfLiteral(`^${cameraActPrefix.replaceAll('.', '[.]')}${term}_${cameraBillNumberPattern}$`)}))`,
    query &&
      `?root dc:title ?indexedTitle . ?indexedTitle bif:contains ${textIndexExpression(query)} .`,
    natureValues &&
      `?root ocd:rif_natura ?n . VALUES ?n { ${natureValues.map((value) => `<${ocd}natura.rdf/${value}>`).join(' ')} }`,
    /** Camera also publishes incoming Senate phases. Use the origin evidence on the act. */
    typeof term === 'number' &&
      term >= 13 &&
      filters.origin === 'camera' &&
      `?root ocd:iniziativa ?publishedInitiative .
      FILTER NOT EXISTS { ?root ocd:rif_trasmissione ?incoming .
        OPTIONAL { ?incoming (dcterms:provenance|dc:provenance) ?from }
        BIND(LCASE(STR(?from)) AS ?fromChamber) FILTER(!BOUND(?from) || ?fromChamber = "senato") }
      FILTER(!REGEX(STR(?title), "^\\\\s*S[.]\\\\s*[0-9]", "i"))`,
    initiative &&
      `?root ocd:iniziativa ?i . FILTER(REGEX(STR(?i), ${rdfLiteral(cameraInitiative[initiative])}, "i"))`,
    status && `${state} FILTER(STR(?status) = ${rdfLiteral(status)})`,
    signature?.pattern,
    `OPTIONAL { ?root dc:date ?published }`,
    status && latestStateFilter,
    signature?.filter,
    `BIND(${orderDate} AS ?date)`,
    date_from && `FILTER(STR(?published) ${sameDate ? '=' : '>='} ${cameraDateLiteral(date_from)})`,
    date_to && !sameDate && `FILTER(STR(?published) <= ${cameraDateLiteral(date_to)})`,
    after &&
      `BIND(STR(?published) AS ?publishedDay) FILTER(!BOUND(?published) || ?publishedDay <= ${cameraDateLiteral(after[0])})`,
  ]
    .filter(Boolean)
    .join('\n');
  const page: BillOrder[] = [];
  // Scan the cursor's date inclusively so records with the same date keep their URI order.
  for (let offset = 0; ; offset += limit) {
    const { rows } = await cameraSelect(
      '?root ?date',
      `${base} ${conditions}`,
      `ORDER BY DESC(?date) DESC(STR(?root)) LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}`,
      signal,
    );
    for (const row of rows) {
      const uri = row.root?.value;
      if (!uri?.startsWith(cameraActPrefix)) invalidBillData('camera');
      const item: BillOrder = [row.date?.value ?? '', uri];
      if (!after || compareBillOrder(after, item) < 0) page.push(item);
      if (page.length === limit) return page;
    }
    if (rows.length < limit) return page;
  }
}

/**
 * Read published summary fields for a batch selected by the Camera root query. A key whose number
 * Camera act URIs cannot express has no Camera identifier to read and is left out.
 */
export async function readCameraBills(keys: readonly string[], signal: AbortSignal) {
  const values = [
    ...new Set(
      keys.flatMap((key) => {
        const uri = parseBillKey(key).uri;
        return uri ? cameraBillUriVariants(uri).map((variant) => `<${variant}>`) : [];
      }),
    ),
  ];
  if (values.length === 0) return new Map<string, BillPhase>();
  const { rows } = await cameraSelect(
    columns,
    `VALUES ?root { ${values.join(' ')} } ${base} ${fields}`,
    `ORDER BY DESC(${ifBound('?statusDate')}) DESC(STR(?event))`,
    signal,
    true,
  );
  const phases = new Map<string, BillPhase>();
  for (const row of rows) {
    const root = row.root?.value;
    if (!root) invalidBillData('camera');
    if (!phases.has(root)) phases.set(root, cameraTitle(row, root));
  }
  return phases;
}

/** Get published signatures and their capacities by act key. */
export async function cameraSignedBills(member: MemberId, term: Legislature, signal: AbortSignal) {
  const signature = signaturePattern(member, term);
  const result = new Map<string, boolean>();
  let after = '';
  for (;;) {
    const { rows } = await select(
      'camera',
      `${billPrefixes} SELECT ?root (MAX(IF(?role = ocd:primo_firmatario, 1, 0)) AS ?first)
      ${cameraWhere(`?root a ocd:atto . ${cameraTerm(term)} ${signature.pattern} ${signature.filter}
      FILTER(STR(?root) > ${rdfLiteral(after)})`)} GROUP BY ?root ORDER BY STR(?root) LIMIT 500`,
      signal,
    );
    for (const row of rows) {
      const root = row.root?.value;
      const first = row.first?.value;
      if (!root?.startsWith(cameraActPrefix) || (first !== '0' && first !== '1'))
        invalidBillData('camera');
      result.set(root, first === '1');
      after = root;
    }
    if (rows.length < 500) return result;
  }
}

function cameraMember(uri: string | undefined): string | undefined {
  const id =
    /^https?:\/\/dati\.camera\.it\/ocd\/(?:persona\.rdf\/p(r?\d+)|deputato\.rdf\/d(r?\d+)_.+)$/u.exec(
      uri ?? '',
    );
  const token = id?.[1] ?? id?.[2];
  return token === undefined ? undefined : `camera:${token.replace(/^r/u, 'pr')}`;
}

const personNames =
  'OPTIONAL { ?member foaf:firstName ?given; foaf:surname ?family } OPTIONAL { ?member rdfs:label ?label }';
function personName(row: BillBindings): string | undefined {
  const parts = [textField(row, 'given'), textField(row, 'family')].filter(Boolean).join(' ');
  return textField(row, 'name') ?? (parts || textField(row, 'label'));
}

/** Fetch independent collections for the selected Camera phases in batches. */
export async function hydrateCameraBills(phases: readonly BillPhase[], signal: AbortSignal) {
  if (!phases.length) return new Map<string, BillPhase>();
  const values = `VALUES ?root { ${phases.map(({ uri }) => `<${uri}>`).join(' ')} }`;
  const read = (fields: string, body: string) =>
    readBillCollection('camera', fields, `${values} { ${body} }`, signal);
  const [texts, signatures, printed, appointments, assignments, states, transmission] =
    await Promise.all([
      read(
        '?link ?type ?label ?version',
        `{ ?root dc:relation ?link }
      UNION { ?root ocd:rif_versioneTestoAtto ?version . ?version dc:relation ?link .
        OPTIONAL { ?version dc:type ?type } OPTIONAL { ?version dc:title ?label } }`,
      ),
      read(
        '?role ?member ?given ?family ?label ?added ?withdrawn',
        `?root ?role ?signer .
      FILTER(?role IN (ocd:primo_firmatario, ocd:altro_firmatario))
      OPTIONAL { ?signer ocd:rif_persona ?person }
      BIND(IF(!BOUND(?person) && isIRI(?signer), ?signer, ?person) AS ?member)
      ${personNames}
      OPTIONAL { ?signer ocd:dataAggiuntaFirma ?added } OPTIONAL { ?signer ocd:dataRitiroFirma ?withdrawn }`,
      ),
      read('?role ?name', '?root ?role ?name . FILTER(?role IN (dc:creator, dc:contributor))'),
      read(
        '?member ?name ?label ?given ?family ?role ?committee ?date',
        `?root ocd:rif_relatore ?appointment .
      OPTIONAL { ?appointment dc:title ?name } OPTIONAL { ?appointment dc:type ?role }
      OPTIONAL { ?appointment ocd:rif_deputato ?member . ${personNames} }
      OPTIONAL { ?appointment ocd:rif_organo ?committee } OPTIONAL { ?appointment dc:date ?date }`,
      ),
      read(
        '?committee ?name ?sede ?date',
        `?root ocd:rif_assegnazione ?assignment . ?assignment ocd:rif_organo ?committee .
      OPTIONAL { ?committee rdfs:label ?name } OPTIONAL { ?assignment ocd:sede ?sede }
      OPTIONAL { ?assignment dc:date ?date }`,
      ),
      read('?status ?statusDate', state),
      read(
        '?provenance',
        '?root ocd:rif_trasmissione ?transmission . ?transmission (dcterms:provenance|dc:provenance) ?provenance',
      ),
    ]);
  return new Map(
    phases.map((phase) => {
      const rowsOf = (collection: Map<string, BillBindings[]>) => collection.get(phase.uri) ?? [];
      const matchedSignatures = rowsOf(signatures).flatMap((row) => {
        const name = personName(row);
        if (!name) return [];
        const member_id = cameraMember(row.member?.value);
        const added_on = billDate(row, 'added');
        const withdrawn_on = billDate(row, 'withdrawn');
        return [
          {
            name,
            first_signatory: row.role?.value === `${ocd}primo_firmatario`,
            ...(member_id && { member_id }),
            ...(added_on && { added_on }),
            ...(withdrawn_on && { withdrawn_on }),
          },
        ];
      });
      const signatureKey = (signature: { name: string; first_signatory: boolean }) =>
        `${signature.first_signatory} ${nameKey(signature.name)}`;
      const matchedKeys = new Set(matchedSignatures.map(signatureKey));
      const signatories = uniqueRecords([
        ...matchedSignatures,
        ...rowsOf(printed).flatMap((row) => {
          const name = textField(row, 'name');
          const first_signatory = row.role?.value === 'http://purl.org/dc/elements/1.1/creator';
          return name && !matchedKeys.has(signatureKey({ name, first_signatory }))
            ? [{ name, first_signatory }]
            : [];
        }),
      ]);
      const iter_states = uniqueRecords(
        rowsOf(states).flatMap((row) => {
          const status = textField(row, 'status');
          const date = billDate(row, 'statusDate');
          return status ? [{ status, ...(date && { date }) }] : [];
        }),
      ).sort(
        (a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.status.localeCompare(b.status),
      );
      const stage = rowsOf(transmission).some((row) =>
        /^senato$/iu.test(row.provenance?.value.trim() ?? ''),
      )
        ? ('transmitted' as const)
        : undefined;
      const textRecords = uniqueRecords(
        rowsOf(texts).flatMap((row) => {
          const url = row.link?.value;
          const label = textField(row, 'label');
          return url && (row.version || /\.pdf($|[?#])/iu.test(url))
            ? [
                {
                  kind: textField(row, 'type') ?? 'pdf',
                  url: encodePublishedLinkSpaces(url),
                  ...(label && { label: cameraText(label) }),
                },
              ]
            : [];
        }),
      );
      return [
        phase.uri,
        {
          ...phase,
          ...(stage && { stage }),
          signatories,
          iter_states,
          texts: textRecords.filter(
            (record) =>
              record.kind !== 'pdf' ||
              record.label ||
              !textRecords.some(
                (other) => other.url === record.url && (other.kind !== 'pdf' || other.label),
              ),
          ),
          rapporteurs: uniqueRecords(
            rowsOf(appointments).flatMap((row) => {
              const name = personName(row);
              const member_id = cameraMember(row.member?.value);
              const role = textField(row, 'role');
              const committee_id = textField(row, 'committee');
              const date = billDate(row, 'date');
              return name
                ? [
                    {
                      name,
                      ...(member_id && { member_id }),
                      ...(role && { role }),
                      ...(committee_id && { committee_id }),
                      ...(date && { date }),
                    },
                  ]
                : [];
            }),
          ),
          referrals: uniqueRecords(
            rowsOf(assignments).flatMap((row) => {
              const committee_id = textField(row, 'committee');
              const committee_name = textField(row, 'name');
              const sede = textField(row, 'sede');
              const date = billDate(row, 'date');
              return committee_id
                ? [
                    {
                      committee_id,
                      ...(committee_name && { committee_name }),
                      ...(sede && { sede }),
                      ...(date && { date }),
                    },
                  ]
                : [];
            }),
          ),
        },
      ];
    }),
  );
}
