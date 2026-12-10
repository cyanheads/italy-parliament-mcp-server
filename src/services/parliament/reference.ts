/** @fileoverview List parliamentary reference tables and resolve each chamber's current term. */

import { Buffer } from 'node:buffer';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { cameraWhere, chamberWhere, ifBound } from './camera-sparql.js';
import { partialCoverageSchema } from './federation.js';
import {
  cameraLegislatureBase,
  cameraLegislatureUri,
  isoDate,
  type Legislature,
  legislatureSchema,
  organizationName,
} from './identifiers.js';
import { applyLimit, decodeCursor, encodeCursor, mergePages, type Notice } from './pagination.js';
import {
  bundledReference,
  cameraDocumentation,
  legislatureDocumentation,
  legislatures,
  senateDocumentation,
} from './reference-data.js';
import {
  type referenceInputSchema,
  referenceOutputSchema,
  referenceRows,
} from './reference-schema.js';
import {
  type Chamber,
  chamberSchema,
  partialFailureReason,
  select,
  sourcesFor,
  vocabularyTimeoutMs,
} from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

const name = 'itparl_list_reference';
const chambers = ['camera', 'senato'] as const;
const ttlMs = 24 * 60 * 60 * 1000;
const ocd = 'http://dati.camera.it/ocd/';
const prefixes = `PREFIX ocd:<${ocd}> PREFIX osr:<http://dati.senato.it/osr/> PREFIX dc:<http://purl.org/dc/elements/1.1/> PREFIX dcterms:<http://purl.org/dc/terms/>`;

type BundledTopic = keyof typeof bundledReference;
type SourcedTopic = 'groups' | 'committees' | 'bill_statuses' | 'question_types';
type ReferencePage = z.infer<typeof referenceOutputSchema>;
type Organization = z.infer<typeof referenceRows.groups>;
type Vocabulary = z.infer<typeof referenceRows.bill_statuses>;

const sortable = z.tuple([z.string(), z.string(), z.string(), z.string(), z.string(), z.string()]);
const cursorState = z.strictObject({
  chamber: chamberSchema,
  sort: sortable,
  covered: z.array(chamberSchema).min(1).max(2),
  coverage: z.array(partialCoverageSchema).max(1),
});

function unavailableReference(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} endpoint returned an invalid reference record.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

function invalidSelector(field: string, message: string) {
  return validationError(message, {
    field,
    reason: 'invalid_selector',
    recovery: {
      hint: 'Call itparl_list_reference with legislatures to see published terms or omit unsupported selectors.',
    },
  });
}

function fromCameraTerm(value: string): Legislature | undefined {
  if (!value.startsWith(cameraLegislatureBase)) return;
  const key = value.slice(cameraLegislatureBase.length);
  const republic = /^repubblica_(\d+)$/u.exec(key);
  const kingdom = /^regno_(\d+)$/u.exec(key);
  return legislatureSchema.safeParse(
    republic ? Number(republic[1]) : kingdom ? `k${Number(kingdom[1])}` : key,
  ).data;
}

/** Find the most recent published Republic term using the requested chamber alone. */
export async function currentLegislature(chamber: Chamber, signal: AbortSignal): Promise<number> {
  const text =
    chamber === 'camera'
      ? `SELECT ?term ${cameraWhere(`?term a ocd:legislatura; ocd:startDate ?start . FILTER(STRSTARTS(STR(?term), ${rdfLiteral(`${cameraLegislatureBase}repubblica_`)}))`)} ORDER BY DESC(?start) LIMIT 1`
      : 'SELECT (MAX(?leg) AS ?term) WHERE { ?act a osr:Ddl; osr:legislatura ?leg . }';
  const { rows } = await select(chamber, `${prefixes} ${text}`, signal, { ttlMs });
  const rawTerm = rows[0]?.term?.value;
  const term =
    rawTerm === undefined
      ? undefined
      : chamber === 'camera'
        ? fromCameraTerm(rawTerm)
        : Number(rawTerm);
  if (typeof term !== 'number' || !Number.isSafeInteger(term) || term <= 0)
    throw unavailableReference(chamber);
  return term;
}

type Pattern = { body: string; terms: string[] };

function organizations(chamber: Chamber, topic: 'groups' | 'committees'): Pattern {
  if (chamber === 'senato') {
    const cls = topic === 'groups' ? 'ocd:gruppoParlamentare' : 'osr:Commissione';
    return {
      body: `?id a ${cls}; osr:denominazione ?denomination . ?denomination osr:titolo ?name; osr:inizio ?start . OPTIONAL { ?denomination osr:fine ?end } OPTIONAL { ?denomination osr:titoloBreve ?abbr } FILTER(isIRI(?id))`,
      terms: [
        'STR(?id)',
        'STR(?name)',
        'STR(?start)',
        'COALESCE(STR(?end), "")',
        'COALESCE(STR(?abbr), "")',
        '""',
      ],
    };
  }
  const cls = topic === 'groups' ? 'ocd:gruppoParlamentare' : 'ocd:organo';
  const onlyCommittees =
    topic === 'groups'
      ? ''
      : '?id dc:type ?kind . FILTER(CONTAINS(UCASE(STR(?kind)), "COMMISSIONE"))';
  return {
    body: `?id a ${cls}; dc:title ?name; ocd:rif_leg ?term . ${onlyCommittees} OPTIONAL { ?id dcterms:alternative ?abbr } OPTIONAL { ?id ocd:startDate ?start } OPTIONAL { ?id ocd:endDate ?end } FILTER(isIRI(?id))`,
    terms: [
      'STR(?id)',
      'STR(?name)',
      ifBound('?start'),
      ifBound('?end'),
      ifBound('?abbr'),
      'STR(?term)',
    ],
  };
}

function vocabulary(
  chamber: Chamber,
  topic: 'bill_statuses' | 'question_types',
  legislature: Legislature | undefined,
): Pattern {
  const binding = legislature !== undefined;
  const body =
    chamber === 'camera'
      ? (topic === 'bill_statuses'
          ? '?record ocd:rif_statoIter ?event . ?event dc:type ?value .'
          : '?record a ocd:aic; dc:type ?value .') + (binding ? ' ?record ocd:rif_leg ?term .' : '')
      : (topic === 'bill_statuses'
          ? '?record a osr:Ddl; osr:statoDdl ?value .'
          : '?record a osr:SindacatoIspettivo; osr:tipo ?value .') +
        (binding ? ' ?record osr:legislatura ?term .' : '');
  return {
    body: `${body} FILTER(isLiteral(?value))`,
    terms: ['STR(?value)', '""', '""', '""', '""', '""'],
  };
}

function termFilter(
  chamber: Chamber,
  organization: boolean,
  legislature: NonNullable<Legislature>,
): string {
  if (chamber === 'camera') return `FILTER(?term = <${cameraLegislatureUri(legislature)}>)`;
  if (!organization) return `FILTER(STR(?term) = ${rdfLiteral(String(legislature))})`;
  const interval = legislatures.find((entry) => entry.legislature === legislature);
  if (!interval)
    throw invalidSelector(
      'legislature',
      'The legislature is absent from the official reference table.',
    );
  return `FILTER((!BOUND(?end) || STR(?end) >= ${rdfLiteral(interval.start_on)}) ${interval.end_on ? `&& STR(?start) <= ${rdfLiteral(interval.end_on)}` : ''})`;
}

function normalizeOrganization(
  chamber: Chamber,
  sort: z.infer<typeof sortable>,
  filter: Legislature | undefined,
): Organization {
  const [id, name, start, end, abbreviation, term] = sort;
  const start_on = isoDate(start);
  const end_on = isoDate(end);
  const legislature =
    chamber === 'camera'
      ? fromCameraTerm(term)
      : (filter ??
        legislatures.find(
          (entry) =>
            start_on && entry.start_on <= start_on && (!entry.end_on || entry.end_on >= start_on),
        )?.legislature);
  if (
    legislature === undefined ||
    !name ||
    !id.startsWith(chamber === 'camera' ? ocd : 'http://dati.senato.it/')
  )
    throw unavailableReference(chamber);
  return {
    chamber,
    legislature,
    key: `${chamber}:${id.slice(id.lastIndexOf('/') + 1)}`,
    name: organizationName(chamber, name),
    ...(start_on && { start_on }),
    ...(end_on && { end_on }),
    ...(abbreviation && { abbreviation }),
  };
}

type State = z.infer<typeof cursorState>;
type SourcedRow = { sort: z.infer<typeof sortable>; item: Organization | Vocabulary };

async function fetchPage(
  chamber: Chamber,
  topic: SourcedTopic,
  legislature: Legislature | undefined,
  after: State | undefined,
  limit: number,
  signal: AbortSignal,
): Promise<SourcedRow[]> {
  const organization = topic === 'groups' || topic === 'committees';
  const { body, terms } = organization
    ? organizations(chamber, topic)
    : vocabulary(chamber, topic, legislature);
  const aliases = ['?k0', '?k1', '?k2', '?k3', '?k4', '?k5'];
  const projection = terms.map((term, index) => `(${term} AS ${aliases[index]})`).join(' ');
  const filter = legislature !== undefined ? termFilter(chamber, organization, legislature) : '';
  const continuation =
    after &&
    aliases.reduceRight((remaining, alias, index) => {
      const value = after.sort[index];
      if (value === undefined) return remaining;
      const literal = rdfLiteral(value);
      if (!remaining) return `${alias} ${chamber > after.chamber ? '>=' : '>'} ${literal}`;
      return `${alias} > ${literal} || (${alias} = ${literal} && (${remaining}))`;
    }, '');
  const outer = `{ SELECT DISTINCT ${projection} WHERE { ${body} ${filter} } } ${continuation ? `FILTER(${continuation})` : ''}`;
  const text = `${prefixes} SELECT DISTINCT ${aliases.join(' ')} ${chamberWhere(chamber, outer)} ORDER BY ${aliases.join(' ')} LIMIT ${limit}`;
  const { rows } = await select(chamber, text, signal, { ttlMs });
  return rows.map((row) => {
    const sort = sortable.safeParse(aliases.map((alias) => row[alias.slice(1)]?.value));
    if (!sort.success) throw unavailableReference(chamber);
    const item = organization
      ? normalizeOrganization(chamber, sort.data, legislature)
      : {
          chamber,
          value: sort.data[0],
          ...(legislature !== undefined && { legislature }),
          ...(topic === 'bill_statuses' &&
            legislature !== undefined && {
              accepted_by_bill_search:
                chamber ===
                (typeof legislature === 'number' && legislature >= 13 ? 'senato' : 'camera'),
            }),
        };
    return { sort: sort.data, item };
  });
}

/** Read the published Senate vocabulary for a modern bill search, if the source can supply it. */
export async function senateBillStatuses(legislature: number, signal: AbortSignal) {
  const { body } = vocabulary('senato', 'bill_statuses', legislature);
  const filter = termFilter('senato', false, legislature);
  try {
    const { rows } = await select(
      'senato',
      `${prefixes} SELECT DISTINCT (STR(?value) AS ?status) WHERE { ${body} ${filter} } ORDER BY ?status`,
      signal,
      { ttlMs, timeoutMs: vocabularyTimeoutMs },
    );
    return rows.map(({ status }) => {
      if (status?.type !== 'literal') throw unavailableReference('senato');
      return status.value;
    });
  } catch (error) {
    if (!partialFailureReason(error, signal)) throw error;
    return;
  }
}

function compare(left: SourcedRow, right: SourcedRow): number {
  for (const [index, value] of left.sort.entries()) {
    const other = right.sort[index];
    if (other !== undefined && value !== other)
      return Buffer.compare(Buffer.from(value), Buffer.from(other));
  }
  return left.item.chamber < right.item.chamber
    ? -1
    : Number(left.item.chamber !== right.item.chamber);
}

function isBundled(topic: BundledTopic | SourcedTopic): topic is BundledTopic {
  return Object.hasOwn(bundledReference, topic);
}

/** Read a complete bundled reference or one stable page of sourced reference values. */
export async function listReference(
  input: z.infer<typeof referenceInputSchema>,
  signal: AbortSignal,
): Promise<ReferencePage> {
  const { topic, chamber, legislature, limit, cursor } = input;
  if (isBundled(topic)) {
    if (
      chamber !== undefined ||
      legislature !== undefined ||
      limit !== undefined ||
      cursor !== undefined
    )
      throw invalidSelector(
        'topic',
        `${topic} is a complete bundled table. Omit chamber, legislature, limit and cursor.`,
      );
    const items = [...bundledReference[topic]];
    return referencePage(
      topic,
      items,
      items.length,
      null,
      [],
      sourcesFor(chambers).map((source) => ({
        ...source,
        url:
          source.chamber === 'senato'
            ? senateDocumentation
            : topic === 'legislatures'
              ? legislatureDocumentation
              : cameraDocumentation,
      })),
    );
  }
  if (legislature !== undefined && !legislatures.some((entry) => entry.legislature === legislature))
    throw invalidSelector(
      'legislature',
      'Use a published legislature from the legislatures reference topic.',
    );

  const { limit_applied, notices } = applyLimit(limit, 100);
  const filters = { topic, chamber: chamber ?? 'both', legislature };
  const after = cursor ? decodeCursor(cursor, name, filters, cursorState) : undefined;
  const selected = chamber && chamber !== 'both' ? [chamber] : chambers;
  const applicable = selected.filter((source) => {
    if (legislature === undefined) return true;
    if (source === 'camera')
      return topic !== 'question_types' || (typeof legislature === 'number' && legislature >= 7);
    if (topic === 'question_types' || topic === 'bill_statuses')
      return typeof legislature === 'number' && legislature >= 13;
    return typeof legislature === 'number' || !legislature.startsWith('k');
  });
  const covered = after?.covered ?? applicable;
  const coverage = [...(after?.coverage ?? [])];
  if (
    after &&
    (after.covered.some((source) => !applicable.includes(source)) ||
      new Set(after.covered).size !== after.covered.length ||
      !after.covered.includes(after.chamber) ||
      after.coverage.some(
        (notice) => !applicable.includes(notice.chamber) || after.covered.includes(notice.chamber),
      ) ||
      after.covered.length + after.coverage.length !== applicable.length)
  ) {
    throw validationError('The cursor contains invalid source coverage.', {
      reason: 'invalid_cursor',
      field: 'cursor',
    });
  }
  const pages = await Promise.allSettled(
    covered.map((source) =>
      fetchPage(source, topic, legislature, after, limit_applied + 1, signal),
    ),
  );
  const successful: Chamber[] = [];
  const lists: SourcedRow[][] = [];
  for (const [index, source] of covered.entries()) {
    const page = pages[index];
    if (page?.status === 'fulfilled') {
      successful.push(source);
      lists.push(page.value);
    } else if (page?.status === 'rejected') {
      const error: unknown = page.reason;
      const reason = error instanceof McpError ? error.data?.reason : undefined;
      const notice = partialCoverageSchema.safeParse({
        code: 'partial_source_coverage',
        chamber: source,
        reason,
      });
      if (
        cursor ||
        covered.length === 1 ||
        !notice.success ||
        !pages.some((result) => result.status === 'fulfilled')
      )
        throw error;
      coverage.push(notice.data);
    }
  }
  const { items, hasMore } = mergePages(lists, compare, limit_applied);
  const last = items.at(-1);
  const next_cursor =
    hasMore && last
      ? encodeCursor(name, filters, {
          chamber: last.item.chamber,
          sort: last.sort,
          covered: successful,
          coverage,
        })
      : null;
  const sources = sourcesFor(successful.length === 0 ? selected : successful).map((source) =>
    successful.length
      ? source
      : { ...source, url: source.chamber === 'camera' ? cameraDocumentation : senateDocumentation },
  );
  for (const source of selected.filter((entry) => !applicable.includes(entry))) {
    notices.push({
      code: 'legislature_coverage',
      reference_topic: 'legislatures',
      message: `The ${source} graph has no published ${topic} coverage for legislature ${legislature}.`,
    });
  }
  const partialNotices = coverage.map((entry) => ({
    ...entry,
    message: `The ${entry.chamber} endpoint did not complete. Restart without the cursor to retry both chambers, or request ${entry.chamber} alone.`,
  }));
  return referencePage(
    topic,
    items.map(({ item }) => item),
    limit_applied,
    next_cursor,
    [...notices, ...partialNotices],
    sources,
  );
}

function referencePage(
  topic: BundledTopic | SourcedTopic,
  rows: readonly unknown[],
  limit_applied: number,
  next_cursor: string | null,
  notices: Notice[],
  sources: ReferencePage['sources'],
): ReferencePage {
  const items = z.array(referenceRows[topic]).parse(rows);
  return referenceOutputSchema.parse({
    topic,
    items,
    limit_applied,
    next_cursor,
    notices,
    sources,
  });
}
