/** @fileoverview Bundled reference tables from the official Camera and Senate documentation. */

export const cameraDocumentation =
  'https://dati.camera.it/ocd-rappresentazione-semantica-e-documentazione';
export const senateDocumentation = 'https://dati.senato.it/sito/21';
export const legislatureDocumentation = 'https://storia.camera.it/legislature';

const romans =
  'I II III IV V VI VII VIII IX X XI XII XIII XIV XV XVI XVII XVIII XIX XX XXI XXII XXIII XXIV XXV XXVI XXVII XXVIII XXIX XXX'.split(
    ' ',
  );

/** Published Camera calendar, verified December 1, 2026. */
const kingdomDates = [
  ['1848-05-08', '1848-12-30'],
  ['1849-02-01', '1849-03-30'],
  ['1849-07-30', '1849-11-20'],
  ['1849-12-20', '1853-11-20'],
  ['1853-12-19', '1857-10-25'],
  ['1857-12-14', '1860-01-21'],
  ['1860-04-02', '1860-12-17'],
  ['1861-02-18', '1865-09-07'],
  ['1865-11-18', '1867-02-13'],
  ['1867-03-22', '1870-11-02'],
  ['1870-12-05', '1874-09-20'],
  ['1874-11-23', '1876-10-03'],
  ['1876-11-20', '1880-05-02'],
  ['1880-05-26', '1882-10-02'],
  ['1882-11-22', '1886-04-27'],
  ['1886-06-10', '1890-10-22'],
  ['1890-12-10', '1892-09-27'],
  ['1892-11-23', '1895-05-08'],
  ['1895-06-10', '1897-03-02'],
  ['1897-04-05', '1900-05-17'],
  ['1900-06-16', '1904-10-18'],
  ['1904-11-30', '1909-02-08'],
  ['1909-03-24', '1913-09-29'],
  ['1913-11-27', '1919-09-29'],
  ['1919-12-01', '1921-04-07'],
  ['1921-06-11', '1924-01-25'],
  ['1924-05-24', '1929-01-21'],
  ['1929-04-20', '1934-01-19'],
  ['1934-04-28', '1939-03-02'],
  ['1939-03-23', '1943-08-02'],
] as const;

const republicDates = [
  ['1948-05-08', '1953-06-24'],
  ['1953-06-25', '1958-06-11'],
  ['1958-06-12', '1963-05-15'],
  ['1963-05-16', '1968-06-04'],
  ['1968-06-05', '1972-05-24'],
  ['1972-05-25', '1976-07-04'],
  ['1976-07-05', '1979-06-19'],
  ['1979-06-20', '1983-07-11'],
  ['1983-07-12', '1987-07-01'],
  ['1987-07-02', '1992-04-22'],
  ['1992-04-23', '1994-04-14'],
  ['1994-04-15', '1996-05-08'],
  ['1996-05-09', '2001-05-29'],
  ['2001-05-30', '2006-04-27'],
  ['2006-04-28', '2008-04-28'],
  ['2008-04-29', '2013-03-14'],
  ['2013-03-15', '2018-03-22'],
  ['2018-03-23', '2022-10-12'],
  ['2022-10-13', undefined],
] as const;

/** Reference calendar plus coverage confirmed for the two RDF graphs. */
export const legislatures = [
  ...kingdomDates.map(([start_on, end_on], index) => ({
    legislature: `k${index + 1}` as const,
    roman: romans[index],
    label: `${romans[index]} Legislatura ${index < 7 ? 'del Regno di Sardegna' : index === 29 ? 'del Regno d’Italia. Camera dei fasci e delle corporazioni' : 'del Regno d’Italia'}`,
    start_on,
    end_on,
    coverage: { camera: ['members', 'bills', 'sittings'], senato: [] },
  })),
  {
    legislature: 'consulta_nazionale' as const,
    label: 'Consulta nazionale',
    start_on: '1945-09-25',
    end_on: '1946-06-24',
    coverage: { camera: ['members'], senato: ['members'] },
  },
  {
    legislature: 'costituente' as const,
    label: 'Assemblea Costituente',
    start_on: '1946-06-25',
    end_on: '1948-01-31',
    coverage: { camera: ['members', 'bills', 'sittings', 'debates'], senato: ['members'] },
  },
  ...republicDates.map(([start_on, end_on], index) => {
    const legislature = index + 1;
    return {
      legislature,
      roman: romans[index],
      label: `${romans[index]} Legislatura della Repubblica italiana`,
      start_on,
      end_on,
      coverage: {
        camera: [
          'members',
          'bills',
          'sittings',
          ...(legislature >= 7 ? ['questions'] : []),
          ...(legislature >= 13 ? ['votes'] : []),
          ...(legislature === 13
            ? []
            : [legislature === 11 || legislature === 12 ? 'debates (sparse)' : 'debates']),
        ],
        senato: [
          'members',
          ...(legislature >= 13
            ? ['bills', 'sittings', 'votes', 'questions', 'interventions']
            : []),
        ],
      },
    };
  }),
];

/** Shared prefixes advertised by the direct query tool. */
export const referencePrefixes = [
  {
    prefix: 'ocd',
    namespace: 'http://dati.camera.it/ocd/',
    documentation_url: cameraDocumentation,
  },
  {
    prefix: 'osr',
    namespace: 'http://dati.senato.it/osr/',
    documentation_url: senateDocumentation,
  },
  { prefix: 'dc', namespace: 'http://purl.org/dc/elements/1.1/' },
  { prefix: 'dcterms', namespace: 'http://purl.org/dc/terms/' },
  { prefix: 'foaf', namespace: 'http://xmlns.com/foaf/0.1/' },
  { prefix: 'rdfs', namespace: 'http://www.w3.org/2000/01/rdf-schema#' },
  { prefix: 'owl', namespace: 'http://www.w3.org/2002/07/owl#' },
  { prefix: 'bio', namespace: 'http://purl.org/vocab/bio/0.1/' },
];

/** All unpaged reference topics. */
export const bundledReference = {
  chambers: [
    {
      chamber: 'camera',
      name: 'Camera dei deputati',
      endpoint: 'https://dati.camera.it/sparql',
      documentation_url: cameraDocumentation,
    },
    {
      chamber: 'senato',
      name: 'Senato della Repubblica',
      endpoint: 'https://dati.senato.it/sparql',
      documentation_url: senateDocumentation,
    },
  ],
  vote_positions: [
    { chamber: 'camera', published_position: 'Favorevole', position: 'for' },
    { chamber: 'camera', published_position: 'Contrario', position: 'against' },
    { chamber: 'camera', published_position: 'Astensione', position: 'abstained' },
    { chamber: 'camera', published_position: 'Ha votato', position: 'voted_direction_withheld' },
    {
      chamber: 'camera',
      published_position: 'Non ha votato',
      published_reason: 'In missione',
      position: 'leave_or_mission',
    },
    {
      chamber: 'camera',
      published_position: 'Non ha votato',
      published_reason: 'Non ha partecipato',
      position: 'did_not_take_part',
    },
    {
      chamber: 'camera',
      published_position: 'Non ha votato',
      published_reason: 'Presidente di turno',
      position: 'presiding',
    },
    { chamber: 'senato', published_position: 'osr:favorevole', position: 'for' },
    { chamber: 'senato', published_position: 'osr:contrario', position: 'against' },
    { chamber: 'senato', published_position: 'osr:astenuto', position: 'abstained' },
    {
      chamber: 'senato',
      published_position: 'osr:inCongedoMissione',
      position: 'leave_or_mission',
    },
    {
      chamber: 'senato',
      published_position: 'osr:presenteNonVotante',
      position: 'present_not_voting',
    },
    { chamber: 'senato', published_position: 'osr:presidente', position: 'presiding' },
  ],
  identifiers: [
    {
      entity: 'bill',
      chamber: 'senato',
      key_pattern: '<legislature>:S.<number> or A.S. <number>',
      uri_pattern: 'http://dati.senato.it/ddl/<idFase>',
      example: '19:S.1822',
      example_source_url: 'https://dati.senato.it/ddl/59945.html',
    },
    {
      entity: 'bill',
      chamber: 'senato',
      key_pattern:
        '<legislature>:S.<number>/<part>, <legislature>:C.<number>/<part>, or <legislature>:C.<number>-<suffix> <ordinal>',
      uri_pattern: 'http://dati.senato.it/ddl/<idFase>',
      example: '19:S.1689/I',
      example_source_url: 'https://dati.senato.it/ddl/59799.html',
    },
    {
      entity: 'bill',
      chamber: 'camera',
      key_pattern: '<legislature>:C.<number> or A.C. <number>',
      uri_pattern: 'http://dati.camera.it/ocd/attocamera.rdf/ac<legislature>_<number>',
      example: '19:C.3189',
      example_source_url: 'https://dati.camera.it/ocd/attocamera.rdf/ac19_3189',
    },
    {
      entity: 'bill',
      chamber: 'camera',
      key_pattern: '<legislature>:C.<number>-<suffix>',
      uri_pattern: 'http://dati.camera.it/ocd/attocamera.rdf/ac<legislature>_<number>-<suffix>',
      example: '12:C.1365-bis-b',
      example_source_url: 'https://dati.camera.it/ocd/attocamera.rdf/ac12_1365-bis-b',
    },
    {
      entity: 'vote',
      chamber: 'senato',
      key_pattern: 'senato:<legislature>-<sitting>-<vote>',
      uri_pattern: 'http://dati.senato.it/votazione/<legislature>-<sitting>-<vote>',
      example: 'senato:19-469-6',
      example_source_url: 'https://dati.senato.it/votazione/19-469-6.html',
    },
    {
      entity: 'vote',
      chamber: 'camera',
      key_pattern: 'camera:vs<legislature>_<sitting>_<vote> or vs<legislature>_<sitting>_<vote>',
      uri_pattern: 'http://dati.camera.it/ocd/votazione.rdf/vs<legislature>_<sitting>_<vote>',
      example: 'camera:vs19_753_001',
      example_source_url: 'https://dati.camera.it/ocd/votazione.rdf/vs19_753_001',
    },
    {
      entity: 'member',
      chamber: 'senato',
      key_pattern: 'senato:<senator id>',
      uri_pattern: 'http://dati.senato.it/senatore/<senator id>',
      example: 'senato:32600',
      example_source_url: 'https://dati.senato.it/senatore/32600.html',
    },
    {
      entity: 'member',
      chamber: 'camera',
      key_pattern: 'camera:<person id>',
      uri_pattern: 'http://dati.camera.it/ocd/persona.rdf/p<person id>',
      example: 'camera:301558',
      example_source_url: 'https://dati.camera.it/ocd/persona.rdf/p301558',
    },
    {
      entity: 'member',
      chamber: 'camera',
      key_pattern: 'camera:pr<historical person id>',
      uri_pattern:
        'http://dati.camera.it/ocd/persona.rdf/pr<historical person id> or http://dati.camera.it/ocd/deputato.rdf/dr<historical person id>_<legislature>',
      example: 'camera:pr4189',
      example_source_url: 'https://dati.camera.it/ocd/persona.rdf/pr4189',
    },
  ],
  query_constraints: [
    {
      chamber: 'camera',
      constraint: 'dialect',
      detail:
        'SPARQL 1.1. SELECT and ASK support VALUES, BIND, SAMPLE, GROUP_CONCAT, EXISTS, NOT EXISTS, MINUS, NOT IN, COALESCE, IF, CONCAT, SUBSTR, STRLEN, YEAR, MONTH and expressions in GROUP BY. GRAPH accepts only the published Camera base, iter and votazioni graphs. Use the base graph to avoid duplicate rdf:type matches. The gateway row lists forms the Camera gateway refuses.',
    },
    {
      chamber: 'camera',
      constraint: 'gateway',
      detail:
        'A gateway in front of the endpoint answers some valid queries with a Request Rejected page, reported as upstream_rejected_query and never retried. It scores the whole query, so a form can pass in one query and be refused in another. Refused forms include FROM beside a ; or a # IRI, COALESCE, CONCAT, GROUP_CONCAT, COUNT, SUBSTR, an IF whose condition opens with a function call, and &&/|| chains that compare STR or REGEX results. Select a graph with GRAPH, write IF(!BOUND(?v), default, expression) for a fallback, BIND a function result before comparing it, use IN (…) for alternative values, and count with SUM(1) over a SELECT DISTINCT subquery.',
    },
    {
      chamber: 'senato',
      constraint: 'dialect',
      detail:
        'SPARQL 1.0 with aggregate and subquery extensions. VALUES, BIND, SAMPLE and GRAPH are disabled. Keep SELECT subqueries before UNION to avoid a gateway refusal.',
    },
    {
      chamber: 'senato',
      constraint: 'gateway',
      detail:
        'CloudFront in front of the endpoint answers some queries with HTTP 403: a "|" inside a FILTER string, or an IRI comparison on the selected resource such as ?root IN (<…>) beside a CONCAT projection, where FILTER(STR(?root) IN ("…")) passes. A 403 can also be an address block, so these refusals are reported as upstream_unavailable. VALUES and BIND fail upstream with Virtuoso SP030, and a sorted OFFSET past 10,000 rows returns HTTP 500 HTML.',
    },
    ...(['camera', 'senato'] as const).flatMap((chamber) => [
      {
        chamber,
        constraint: 'local_read_only',
        detail:
          'PREFIX, triples, groups, OPTIONAL, UNION, FILTER, comparisons, arithmetic and boolean operators, IN, BOUND, STR, LANG, LANGMATCHES, DATATYPE, LCASE, UCASE, CONTAINS, STRSTARTS, STRENDS, REGEX, isIRI, isBlank, isLiteral, sameTerm, DISTINCT, ORDER BY, LIMIT, OFFSET, GROUP BY, HAVING, COUNT, SUM, MIN, MAX, AVG and SELECT subqueries. BASE, SERVICE, updates, CONSTRUCT, DESCRIBE and dataset clauses are disabled.',
      },
      {
        chamber,
        constraint: 'row_limit',
        detail:
          'The endpoint caps results at 10,000 rows. Keep OFFSET plus LIMIT within 10,000 for a sorted query. Use an ordered continuation filter for deeper slices.',
      },
      {
        chamber,
        constraint: 'deadline',
        detail: `The server waits 25 seconds. The observed source cutoff is ${chamber === 'camera' ? '60' : '33'} seconds. Narrow the term or date filter after a timeout.${chamber === 'senato' ? ' The GET gateway may serve cached results.' : ''}`,
      },
    ]),
  ],
  prefixes: referencePrefixes,
  search_syntax: [
    {
      tool: 'itparl_search_bills',
      field: 'query',
      match_mode: 'all_terms',
      example: 'intelligenza artificiale',
      detail: 'Use Italian title words. Every whitespace-separated term must match.',
    },
    {
      tool: 'itparl_search_members',
      field: 'query',
      match_mode: 'all_terms',
      example: 'Paroli Adriano',
      detail: 'Use surname or given name words, case-insensitively.',
    },
    {
      tool: 'itparl_search_debates',
      field: 'query',
      match_mode: 'all_terms',
      example: 'intelligenza artificiale',
      detail: 'Use Italian discussion title words. Available for Camera debates.',
    },
    {
      tool: 'itparl_search_questions',
      field: 'number',
      match_mode: 'exact',
      example: '4-03821',
      detail:
        'Match the exact published act number, preserving leading zeroes and chamber punctuation (for example 2/19100 on Camera or 4-03821 on Senate). Camera also accepts the hyphen it prints after the type digit (2-19100), so 4-03821 can match an act in each chamber.',
    },
    {
      tool: 'itparl_search_questions',
      field: 'type',
      match_mode: 'exact',
      example: 'INTERPELLANZA',
      detail: 'Match a full published value from question_types case-insensitively.',
    },
    {
      tool: 'itparl_search_bills',
      field: 'status',
      match_mode: 'exact',
      example: 'approvato',
      detail:
        'Use bill_statuses for the legislature. Senate values apply from legislature 13 onward, and Camera values apply to earlier terms.',
    },
  ],
  legislatures,
} as const;
