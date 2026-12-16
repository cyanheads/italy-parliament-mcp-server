/** @fileoverview Search and resolve Italian legislative iters, then join their chamber records. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import {
  type BillFilters,
  type BillOrder,
  cameraActPrefix,
  compareBillOrder,
  invalidBillData,
  invalidBillSelector,
  senateDdlPrefix,
  senateIterPrefix,
  uniqueRecords,
} from './bill-query.js';
import type {
  BillPhase,
  BillSelector,
  EnactedLaw,
  SearchBillsInput,
  SearchBillsResult,
} from './bill-schema.js';
import {
  cameraBillNature,
  cameraSignedBills,
  hydrateCameraBills,
  readCameraBills,
  searchCameraBills,
} from './camera-bills.js';
import { withinDeadline } from './deadline.js';
import { readChambers } from './federation.js';
import {
  cameraBillNumberPattern,
  type Legislature,
  legislatureSchema,
  parseBillKey,
  parseMemberId,
} from './identifiers.js';
import { type MemberIds, resolveMemberIds } from './member-crosswalk.js';
import { applyLimit, decodeCursor, encodeCursor, type Notice, peekCursor } from './pagination.js';
import { currentLegislature, senateBillStatuses } from './reference.js';
import { legislatures } from './reference-data.js';
import {
  hydrateSenateBills,
  readSenateIters,
  resolveSenateIter,
  searchSenateBills,
  senateSignedBills,
} from './senate-bills.js';
import { mergeSignatories } from './signatories.js';
import {
  type Chamber,
  chamberSchema,
  senateFallbackReason,
  sourcesFor,
  type UpstreamPartialReason,
  upstreamPartialReason,
} from './sparql-client.js';
import { searchTerms } from './sparql-literal.js';
import {
  cameraFailureReason,
  decodeBillVoteCursor,
  findBillVotes,
  type PartialCoverage,
  partialCurrentTermNotice,
  verifyBillVoteCursor,
} from './votes.js';

const toolName = 'itparl_search_bills';
const chambers = ['camera', 'senato'] as const;
const termPrefix = z.object({ after: z.object({ legislature: legislatureSchema }) });
const afterSchema = z.strictObject({
  legislature: legislatureSchema,
  order: z.tuple([z.union([z.literal(''), z.iso.date()]), z.string()]),
  cameraFallback: z.literal(true).optional(),
  cameraFallbackReason: upstreamPartialReason.optional(),
  termSourceMissing: chamberSchema.optional(),
});
const cameraCursorNumber = new RegExp(`^${cameraBillNumberPattern}$`, 'u');

export interface BillIdentity {
  cameraFallback?: true;
  cameraFallbackReason?: UpstreamPartialReason;
  iter_id?: string;
  legislature: Legislature;
  notices: Notice[];
  phases: BillPhase[];
  sources: Chamber[];
  termSourceMissing?: Chamber;
}

const modernTerm = (term: Legislature): term is number => typeof term === 'number' && term >= 13;

function verifyLegislature(term: Legislature): void {
  if (!legislatures.some((item) => item.legislature === term))
    throw invalidBillSelector('legislature', 'Use a published legislature.', 'legislatures');
}

function cameraOnlyNotice(term: Legislature): Notice {
  return {
    code: 'legislature_coverage',
    message: `Bill records for legislature ${term} are available from Camera only. Cross-chamber iters start with legislature 13.`,
    reference_topic: 'legislatures',
  };
}

/** Report the Camera collection used when the Senate bill index is unavailable. */
function cameraFallbackNotice(reason: UpstreamPartialReason = 'upstream_unavailable'): Notice {
  return {
    code: 'partial_source_coverage',
    chamber: 'senato',
    reason,
    message:
      'The Senate source could not complete the bill request. Only Camera records are covered. Restart without a cursor to retry Senate.',
  };
}

/** Report a Camera phase whose number Camera act URIs cannot express, so no Camera record was read. */
export function cameraPhaseNotLookedUp(key: string, fromSenateIndex = false): Notice {
  return {
    code: 'camera_phase_not_looked_up',
    message: `Camera's identifier for ${key} is unknown, so its Camera records were not looked up.${fromSenateIndex ? ' The phase is shown as recorded in the Senate index.' : ''}`,
  };
}

async function currentTerm(signal: AbortSignal): Promise<{
  term: number;
  termSourceMissing?: Chamber;
}> {
  const { completed, notices } = await readChambers(chambers, true, signal, (chamber) =>
    currentLegislature(chamber, signal),
  );
  const [first, other] = completed;
  if (!first) invalidBillData('senato');
  if (other && other.value !== first.value)
    throw invalidBillSelector(
      'legislature',
      'The chambers disagree on the current legislature. Supply an explicit legislature.',
      'legislatures',
    );
  const termSourceMissing = notices.length
    ? chambers.find((chamber) => !completed.some((source) => source.chamber === chamber))
    : undefined;
  return {
    term: first.value,
    ...(termSourceMissing && { termSourceMissing }),
  };
}

function selectors(input: SearchBillsInput): BillFilters {
  const { origin, nature, initiative, date_from, date_to } = input;
  const query = searchTerms(input.query ?? '').join(' ');
  const status = input.status?.trim();
  const member_id = input.member_id?.trim() ? parseMemberId(input.member_id).key : undefined;
  return {
    ...(query && { query }),
    ...(status && { status }),
    ...(date_from && { date_from }),
    ...(date_to && { date_to }),
    ...(origin && { origin }),
    ...(nature && { nature }),
    ...(initiative && { initiative }),
    ...(member_id && { member_id }),
  };
}

function cursorStart(cursor: string, filters: BillFilters, selectedTerm: Legislature | undefined) {
  const embeddedTerm =
    selectedTerm === undefined
      ? termPrefix.safeParse(peekCursor(cursor)).data?.after.legislature
      : undefined;
  const term = selectedTerm ?? embeddedTerm;
  return decodeCursor(
    cursor,
    toolName,
    { ...filters, legislature: term },
    afterSchema.refine((state) => {
      if (term === undefined || state.legislature !== term) return false;
      const modern = modernTerm(term);
      if (state.termSourceMissing !== undefined && (selectedTerm !== undefined || !modern))
        return false;
      if (state.cameraFallback && !modern) return false;
      if (state.cameraFallbackReason && !state.cameraFallback) return false;
      const senate = modern && !state.cameraFallback;
      const prefix = senate ? senateIterPrefix : `${cameraActPrefix}${term}_`;
      const key = state.order[1];
      const number = key.slice(prefix.length);
      return (
        key.startsWith(prefix) &&
        (senate ? /^\d+(?:-[A-Za-z0-9]+)*$/u.test(number) : cameraCursorNumber.test(number))
      );
    }),
  );
}

function cameraPhaseKeys(uris: Iterable<string>, term: Legislature): string[] {
  const keys = new Set<string>();
  for (const uri of uris) {
    const phase = parseBillKey(uri);
    if (phase.chamber !== 'camera' || phase.legislature !== term || !phase.number)
      invalidBillData('camera');
    keys.add(`C.${phase.number}`);
  }
  return [...keys];
}

function iterLaw(phases: readonly (BillPhase & { laws?: EnactedLaw[] })[]) {
  const pairs = uniqueRecords(phases.flatMap(({ laws }) => laws ?? []));
  return pairs.length === 1 ? pairs[0] : undefined;
}

function summaries(
  ordered: readonly BillOrder[],
  phases: Map<string, BillPhase[]>,
  term: Legislature,
  chamber: Chamber,
): SearchBillsResult['items'] {
  return ordered.map(([, root]) => {
    const all = phases.get(root);
    const first = all?.[0];
    const last = all?.at(-1);
    if (!all || !first || !last) invalidBillData(chamber);
    const { title, nature, initiative, presented_on } = first;
    const { status, status_on } = last;
    const law = iterLaw(all);
    const short_title =
      'shortTitle' in first && typeof first.shortTitle === 'string' ? first.shortTitle : undefined;
    const records = all.flatMap(({ key, uri, page_url, chamber }) => {
      const record = { key, uri, ...(page_url && { page_url }) };
      if (chamber !== 'camera' || uri.startsWith(cameraActPrefix)) return [record];
      const camera = parseBillKey(key).uri;
      return camera ? [record, { key, uri: camera }] : [record];
    });
    return {
      legislature: term,
      iter_id: root,
      phase_keys: [...new Set(all.map(({ key }) => key))],
      title,
      ...(short_title && { short_title }),
      ...(nature && { nature }),
      ...(initiative && { initiative }),
      ...(presented_on && { presented_on }),
      ...(status && { status }),
      ...(status_on && { status_on }),
      ...(law && { law }),
      records: uniqueRecords(records),
    };
  });
}

async function searchModernIndex(
  legislature: number,
  filters: BillFilters,
  member: ReturnType<typeof parseMemberId> | undefined,
  after: BillOrder | undefined,
  limit: number,
  signal: AbortSignal,
) {
  const ids = member ? await resolveMemberIds(member, signal) : undefined;
  if (!ids) {
    return {
      ordered: await searchSenateBills(legislature, filters, undefined, after, limit, signal),
      ids,
    };
  }
  const [senate, camera] = await Promise.all([
    ids.senato
      ? searchSenateBills(legislature, filters, { member: ids.senato }, after, limit, signal)
      : [],
    ids.camera ? cameraSignedBills(ids.camera, legislature, signal) : new Map<string, boolean>(),
  ]);
  const pages = [...senate];
  const cameraPhases = cameraPhaseKeys(camera.keys(), legislature);
  if (cameraPhases.length) {
    pages.push(
      ...(await searchSenateBills(legislature, filters, { cameraPhases }, after, limit, signal)),
    );
  }
  return {
    ordered: [...new Map(pages.map((position) => [position[1], position])).values()]
      .sort(compareBillOrder)
      .slice(0, limit),
    ids,
  };
}

/** Return one ordered row per iter, preserving the applied term and source across continuation. */
export async function searchBills(
  input: SearchBillsInput,
  signal: AbortSignal,
): Promise<SearchBillsResult> {
  const filters = selectors(input);
  const saved = input.cursor ? cursorStart(input.cursor, filters, input.legislature) : undefined;
  const resolved = saved
    ? { term: saved.legislature, termSourceMissing: saved.termSourceMissing }
    : input.legislature !== undefined
      ? { term: input.legislature, termSourceMissing: undefined }
      : await currentTerm(signal);
  const legislature = resolved.term;
  const termSourceMissing = resolved.termSourceMissing;
  verifyLegislature(legislature);
  const cursorFilters = { ...filters, legislature };
  const { limit_applied, notices } = applyLimit(input.limit, 100);
  if (termSourceMissing) notices.push(partialCurrentTermNotice(legislature, termSourceMissing));
  const limit = limit_applied + 1;
  const modern = modernTerm(legislature);
  const member = filters.member_id ? parseMemberId(filters.member_id) : undefined;
  const canFallback =
    filters.origin !== 'senato' && member?.chamber !== 'senato' && !filters.status;
  let cameraFallback = saved?.cameraFallback;
  let cameraFallbackReason = saved?.cameraFallbackReason;
  const sources: Chamber[] = [];
  let ordered: BillOrder[] = [];
  let items: SearchBillsResult['items'] = [];
  if (modern && !cameraFallback) {
    try {
      const result = await searchModernIndex(
        legislature,
        filters,
        member,
        saved?.order,
        limit,
        signal,
      );
      const page = result.ordered.slice(0, limit_applied);
      const phases = await readSenateIters(
        page.map(([, root]) => root),
        legislature,
        signal,
      );
      items = summaries(page, phases, legislature, 'senato');
      ordered = result.ordered;
      sources.push('senato');
      if (result.ids) notices.push(...result.ids.notices);
      if (result.ids?.camera) sources.push('camera');
    } catch (error) {
      cameraFallbackReason = senateFallbackReason(error, signal);
      if (saved || !canFallback || !cameraFallbackReason) throw error;
      cameraFallback = true;
    }
  }
  if (!modern || cameraFallback) {
    if (cameraFallback && !canFallback)
      throw invalidBillCursor('The filters require the Senate bill index.');
    notices.push(
      cameraFallback ? cameraFallbackNotice(cameraFallbackReason) : cameraOnlyNotice(legislature),
    );
    const ids = member?.chamber === 'senato' ? await resolveMemberIds(member, signal) : undefined;
    if (ids) {
      notices.push(...ids.notices);
      sources.push('senato');
    }
    const cameraMember = member?.chamber === 'camera' ? member : ids?.camera;
    const natureGap = filters.nature && cameraBillNature(legislature, filters.nature).message;
    if (natureGap)
      notices.push({
        code: 'bill_nature_coverage',
        message: natureGap,
        reference_topic: 'search_syntax',
      });
    if (!natureGap && filters.origin !== 'senato' && (!member || cameraMember)) {
      ordered = await searchCameraBills(
        legislature,
        filters,
        cameraMember,
        saved?.order,
        limit,
        signal,
      );
      const page = ordered.slice(0, limit_applied);
      const records = await readCameraBills(
        page.map(([, root]) => root),
        signal,
      );
      items = summaries(
        page,
        new Map([...records].map(([root, record]) => [root, [record]])),
        legislature,
        'camera',
      );
      sources.unshift('camera');
    }
  }
  if (!items.length && !notices.some(({ code }) => code === 'bill_nature_coverage')) {
    const statuses =
      modern && !saved && filters.status && sources.includes('senato')
        ? await senateBillStatuses(legislature, signal)
        : undefined;
    notices.push(
      statuses?.length && filters.status && !statuses.includes(filters.status)
        ? {
            code: 'status_not_published',
            message: `The status "${filters.status}" is not published by Senate for legislature ${legislature}. Published values: ${statuses.join(', ')}.`,
            reference_topic: 'bill_statuses',
          }
        : {
            code: 'no_matches',
            message:
              'No bills match these filters. Try fewer Italian title terms or broaden the date, legislature, or status filters.',
            reference_topic: 'search_syntax',
          },
    );
  }
  const order = ordered.length > limit_applied ? ordered[limit_applied - 1] : undefined;
  return {
    items,
    notices,
    sources: sourcesFor(sources),
    legislature_applied: legislature,
    limit_applied,
    next_cursor: order
      ? encodeCursor(toolName, cursorFilters, {
          legislature,
          order,
          ...(cameraFallback && { cameraFallback }),
          ...(cameraFallbackReason && { cameraFallbackReason }),
          ...(termSourceMissing && { termSourceMissing }),
        })
      : null,
  };
}

function invalidBillCursor(message: string) {
  return validationError(message, { reason: 'invalid_cursor', field: 'cursor' });
}

/** Compute the official phase lookup and retain checked sources for an empty result. */
export async function lookupBill(
  selector: BillSelector,
  signal: AbortSignal,
  fallback: 'allow' | 'pin' | 'deny' = 'allow',
  pinnedReason?: UpstreamPartialReason,
): Promise<{
  key: string;
  identity: BillIdentity | null;
  sources: Chamber[];
  notices: Notice[];
  termSourceMissing?: Chamber;
}> {
  const parsed = parseBillKey(selector.key);
  const isSenateUri = parsed.uri?.startsWith(senateDdlPrefix);
  if (selector.legislature !== undefined) verifyLegislature(selector.legislature);
  if (
    parsed.legislature !== undefined &&
    selector.legislature !== undefined &&
    parsed.legislature !== selector.legislature
  )
    throw invalidBillSelector(
      'legislature',
      'The supplied legislature conflicts with the bill key.',
    );
  let term = parsed.legislature ?? selector.legislature;
  let termSourceMissing: Chamber | undefined;
  if (term === undefined && !isSenateUri) {
    const resolved = await currentTerm(signal);
    term = resolved.term;
    termSourceMissing = resolved.termSourceMissing;
  }
  if (term !== undefined) verifyLegislature(term);
  if (parsed.chamber === 'senato' && term !== undefined && !modernTerm(term))
    throw invalidBillSelector(
      'legislature',
      'Senate bill coverage starts with legislature 13.',
      'legislatures',
    );

  const phase = parsed.number
    ? `${parsed.chamber === 'camera' ? 'C' : 'S'}.${parsed.number}`
    : undefined;
  const key = term !== undefined && phase ? `${term}:${phase}` : (parsed.uri ?? selector.key);
  const sources: Chamber[] = [];
  const notices: Notice[] = [];
  if (term !== undefined && termSourceMissing) {
    notices.push(partialCurrentTermNotice(term, termSourceMissing));
  }

  const cameraSelector = parsed.chamber === 'camera' && term !== undefined && modernTerm(term);
  if (fallback === 'pin' && !cameraSelector)
    throw invalidBillCursor('The Camera continuation requires a Camera bill key.');
  let unavailable: unknown;
  let cameraFallbackReason = pinnedReason;
  if (fallback !== 'pin' && (isSenateUri || (term !== undefined && modernTerm(term)))) {
    try {
      const iter = await resolveSenateIter(
        isSenateUri && parsed.uri
          ? { uri: parsed.uri }
          : { term: Number(term), phase: phase ?? '' },
        signal,
      );
      sources.push('senato');
      if (iter) {
        if (term !== undefined && iter.term !== term)
          throw invalidBillSelector(
            'legislature',
            'The supplied legislature conflicts with the bill record.',
          );
        verifyLegislature(iter.term);
        const phases = (await readSenateIters([iter.uri], iter.term, signal)).get(iter.uri);
        if (!phases?.length) invalidBillData('senato');
        if (iter.otherIters?.length) {
          notices.push({
            code: 'multiple_senate_iters',
            message: `This phase belongs to multiple Senate iters. The trace follows ${iter.uri}; other matching iters: ${iter.otherIters.join(', ')}.`,
          });
        }
        return {
          key,
          sources,
          notices,
          ...(termSourceMissing && { termSourceMissing }),
          identity: {
            legislature: iter.term,
            iter_id: iter.uri,
            phases,
            sources,
            notices,
            ...(termSourceMissing && { termSourceMissing }),
          },
        };
      }
    } catch (error) {
      cameraFallbackReason = senateFallbackReason(error, signal);
      if (fallback !== 'allow' || !cameraSelector || !cameraFallbackReason) throw error;
      unavailable = error;
      sources.length = 0;
    }
  }

  if (parsed.chamber === 'camera' && term !== undefined) {
    if (!modernTerm(term)) notices.push(cameraOnlyNotice(term));
    if (!parseBillKey(key).uri) {
      notices.push(cameraPhaseNotLookedUp(key));
      if (unavailable !== undefined) throw unavailable;
      return {
        key,
        sources,
        notices,
        ...(termSourceMissing && { termSourceMissing }),
        identity: null,
      };
    }
    sources.push('camera');
    const cameraFallback = fallback === 'pin' || unavailable !== undefined;
    if (cameraFallback) notices.push(cameraFallbackNotice(cameraFallbackReason));
    const phases = [...(await readCameraBills([key], signal)).values()];
    if (phases.length)
      return {
        key,
        sources,
        notices,
        ...(termSourceMissing && { termSourceMissing }),
        identity: {
          legislature: term,
          phases,
          sources,
          notices,
          ...(termSourceMissing && { termSourceMissing }),
          ...(cameraFallback && { cameraFallback: true }),
          ...(cameraFallbackReason && { cameraFallbackReason }),
        },
      };
    if (unavailable !== undefined) throw unavailable;
  }
  return {
    key,
    sources,
    notices,
    ...(termSourceMissing && { termSourceMissing }),
    identity: null,
  };
}

/** What a bill's details report to the vote read running beside them. */
interface DetailsProgress {
  /** Camera details degraded, so no Camera vote is wanted either. */
  cameraLost: () => void;
  /** A request that joins the chamber's queue from now on goes out behind its detail reads. */
  detailsAhead: (chamber: Chamber) => void;
}

/** Hydrate both publishers' records for every applicable phase. */
async function hydrateBill(
  identity: BillIdentity,
  signal: AbortSignal,
  options: { canDegradeCamera: boolean; skipCameraDetails: boolean; progress?: DetailsProgress },
) {
  const { phases, legislature, iter_id } = identity;
  const sources = [...identity.sources];
  const notices = [...identity.notices];
  const law = iterLaw(phases);
  const cameraKeys = phases.filter((phase) => phase.chamber === 'camera').map(({ key }) => key);
  const hasCameraLookup = cameraKeys.some((key) => parseBillKey(key).uri);
  const cameraAbort = new AbortController();
  const cameraSignal = AbortSignal.any([signal, cameraAbort.signal]);
  const readCameraDetails = async (): Promise<{
    details: Map<string, BillPhase>;
    omitted?: PartialCoverage;
  }> => {
    if (options.skipCameraDetails) return { details: new Map<string, BillPhase>() };
    try {
      const cameras = iter_id
        ? await readCameraBills(cameraKeys, cameraSignal)
        : new Map(phases.map((phase) => [phase.uri, phase]));
      const details = hydrateCameraBills([...cameras.values()], cameraSignal);
      options.progress?.detailsAhead('camera');
      return { details: await details };
    } catch (error) {
      const reason =
        options.canDegradeCamera && !cameraAbort.signal.aborted
          ? cameraFailureReason(error, signal)
          : undefined;
      if (reason) options.progress?.cameraLost();
      cameraAbort.abort();
      if (!reason) throw error;
      return {
        details: new Map<string, BillPhase>(),
        omitted: { code: 'partial_source_coverage', chamber: 'camera', reason },
      };
    } finally {
      options.progress?.detailsAhead('camera');
    }
  };
  const [senateDetails, cameraResult] = await Promise.all([
    iter_id
      ? hydrateSenateBills(phases, signal)
          .catch((error) => {
            cameraAbort.abort();
            throw error;
          })
          .finally(() => options.progress?.detailsAhead('senato'))
      : new Map<string, BillPhase>(),
    readCameraDetails(),
  ]);
  const { details: cameraDetails, omitted: cameraOmitted } = cameraResult;
  // Camera contributes a record read only when an expressible act URI was looked up and completed.
  if (
    !options.skipCameraDetails &&
    !cameraOmitted &&
    hasCameraLookup &&
    !sources.includes('camera')
  )
    sources.push('camera');
  const cameraByKey = new Map([...cameraDetails.values()].map((detail) => [detail.key, detail]));
  const hydrated = phases.map((phase) => {
    if (!iter_id)
      return (
        cameraDetails.get(phase.uri) ?? cameraByKey.get(phase.key) ?? invalidBillData('camera')
      );
    const indexed = senateDetails.get(phase.uri) ?? invalidBillData('senato');
    if (phase.chamber !== 'camera') return indexed;
    const local = cameraByKey.get(phase.key);
    if (!local) {
      if (!parseBillKey(phase.key).uri) {
        notices.push(cameraPhaseNotLookedUp(phase.key, true));
      } else if (!cameraOmitted && !options.skipCameraDetails) {
        notices.push({
          code: 'camera_phase_unpublished',
          message: `Camera has no published record for ${phase.key}. The phase is shown as recorded in the Senate index.`,
        });
      }
      return indexed;
    }
    return {
      ...local,
      ...indexed,
      uri: local.uri,
      title: local.title,
      ...(local.page_url && { page_url: local.page_url }),
      texts: uniqueRecords([...(indexed.texts ?? []), ...(local.texts ?? [])]),
      signatories: mergeSignatories(indexed.signatories ?? [], local.signatories ?? []),
      /**
       * The Senate index names a Camera phase's rapporteurs only by label (`On. <name>`), copies
       * of Camera's own appointments: the Camera record wins when it lists any, so no appointment
       * appears twice under two spellings.
       */
      rapporteurs: local.rapporteurs?.length ? local.rapporteurs : (indexed.rapporteurs ?? []),
      referrals: uniqueRecords([...(indexed.referrals ?? []), ...(local.referrals ?? [])]),
    };
  });
  return {
    phases: hydrated,
    legislature_applied: legislature,
    ...(iter_id && { iter_id }),
    ...(law && { law }),
    notices,
    sources,
    ...(cameraOmitted && { cameraOmitted }),
  };
}

/** One deadline across a bill read: lookup, hydration, the vote walk, and any Camera-key fallback. */
const billReadBudgetMs = 50_000;

/**
 * Read a bill and its votes under one deadline inside the 60 s client timeout. Throws
 * upstream_timeout when it expires; caller cancellation propagates unchanged.
 */
export function getBill(
  selector: BillSelector,
  options: Parameters<typeof findBillVotes>[1],
  signal: AbortSignal,
) {
  return withinDeadline(
    signal,
    billReadBudgetMs,
    {
      message: `The bill and its votes did not finish loading within ${billReadBudgetMs / 1000} s.`,
      recovery:
        'Retry the bill later. Completed source reads are cached, so a retry repeats only the reads that did not finish.',
    },
    (bounded) => readBill(selector, options, bounded),
  );
}

/** Read a bill and its votes, retaining the available chamber when optional detail fails. */
async function readBill(
  selector: BillSelector,
  options: Parameters<typeof findBillVotes>[1],
  signal: AbortSignal,
) {
  const cursor = options.cursor;
  const decoded = cursor !== undefined ? decodeBillVoteCursor(cursor) : undefined;
  let lookupSelector = selector;
  if (decoded) {
    const parsed = parseBillKey(selector.key);
    if (selector.legislature !== undefined) verifyLegislature(selector.legislature);
    if (
      parsed.legislature !== undefined &&
      selector.legislature !== undefined &&
      parsed.legislature !== selector.legislature
    )
      throw invalidBillSelector(
        'legislature',
        'The supplied legislature conflicts with the bill key.',
      );
    const isSenateUri = parsed.uri?.startsWith(senateDdlPrefix);
    const requestedTerm = parsed.legislature ?? selector.legislature;
    if (requestedTerm !== undefined && requestedTerm !== decoded.legislature)
      throw invalidBillCursor('The bill vote cursor is for another legislature.');
    if (decoded.termSourceMissing !== undefined && (isSenateUri || requestedTerm !== undefined))
      throw invalidBillCursor('The cursor contains invalid current legislature coverage.');
    if (decoded.cameraFallback && parsed.chamber !== 'camera')
      throw invalidBillCursor('The Camera continuation requires a Camera bill key.');
    if (!isSenateUri) {
      const candidateKey = `${decoded.legislature}:${parsed.chamber === 'camera' ? 'C' : 'S'}.${parsed.number}`;
      if (!decoded.phases.some((phase) => phase.toLowerCase() === candidateKey.toLowerCase()))
        throw invalidBillCursor('The bill vote cursor does not match this bill.');
      if (parsed.legislature === undefined && selector.legislature === undefined) {
        lookupSelector = { ...selector, legislature: decoded.legislature };
      }
    }
  }
  const { key, identity, sources, notices } = await lookupBill(
    lookupSelector,
    signal,
    decoded?.cameraFallback ? 'pin' : decoded ? 'deny' : 'allow',
    decoded?.cameraFallbackReason,
  );
  if (!identity) {
    if (decoded) throw invalidBillCursor('The bill is unavailable for this continuation.');
    return {
      found: false as const,
      key,
      next_cursor: null,
      sources: sourcesFor(sources),
      notices: [
        ...notices,
        {
          code: 'not_found',
          message:
            'No published record matches this bill phase. Call itparl_search_bills to find its canonical key.',
        },
      ],
    };
  }
  if (decoded) verifyBillVoteCursor(decoded, identity);
  const resolvedIdentity: BillIdentity = decoded?.termSourceMissing
    ? {
        ...identity,
        termSourceMissing: decoded.termSourceMissing,
        notices: [
          partialCurrentTermNotice(identity.legislature, decoded.termSourceMissing),
          ...identity.notices,
        ],
      }
    : identity;
  const readDetails = async (bill: BillIdentity) => {
    const canDegradeCameraDetails = Boolean(bill.iter_id) && !decoded;
    const skipCameraDetails = Boolean(bill.iter_id) && Boolean(decoded?.cameraDetailsOmitted);
    const hasCameraLookup =
      Boolean(bill.iter_id) &&
      bill.phases.some((phase) => phase.chamber === 'camera' && parseBillKey(phase.key).uri);
    const voteOptions = {
      ...options,
      ...(bill.termSourceMissing && { termSourceMissing: bill.termSourceMissing }),
    };
    const canDegradeCamera = canDegradeCameraDetails && hasCameraLookup;
    /**
     * Details and votes load together, and a failure of either stops the other. When Camera details
     * degrade, the votes read beside them are dropped and read again without Camera, so they match
     * the notice and never wait for a Camera that has stopped answering.
     *
     * Each chamber answers two requests at a time and a request's deadline includes its wait, so
     * votes sent first could time the details out. They queue behind the chamber's details, except
     * the first Camera roots read: it goes out beside the act lookup and leaves the details a slot.
     */
    const pair = new AbortController();
    const cameraLost = new AbortController();
    const pairSignal = AbortSignal.any([signal, pair.signal]);
    const ahead = {
      camera: Promise.withResolvers<void>(),
      senato: Promise.withResolvers<void>(),
    };
    const [{ cameraOmitted, ...details }, pairedVotes] = await Promise.all([
      hydrateBill(bill, pairSignal, {
        canDegradeCamera,
        skipCameraDetails,
        progress: {
          cameraLost: () => cameraLost.abort(),
          detailsAhead: (chamber) => ahead[chamber].resolve(),
        },
      }),
      findBillVotes(
        bill,
        {
          ...voteOptions,
          ...(canDegradeCamera && {
            hold: (chamber, read) =>
              chamber === 'camera' && read === 'roots' ? undefined : ahead[chamber].promise,
          }),
        },
        AbortSignal.any([pairSignal, cameraLost.signal]),
      ).catch((error) => {
        if (cameraLost.signal.aborted && !pairSignal.aborted) return;
        throw error;
      }),
    ]).finally(() => pair.abort());
    const { covered, ...votes } =
      pairedVotes && !cameraOmitted
        ? pairedVotes
        : await findBillVotes(
            bill,
            { ...voteOptions, ...(cameraOmitted && { cameraDetailsOmitted: cameraOmitted }) },
            signal,
          );
    return {
      ...details,
      ...votes,
      found: true as const,
      next_cursor: votes.all_votes?.next_cursor ?? null,
      notices: [...details.notices, ...votes.notices],
      sources: sourcesFor(
        chambers.filter(
          (chamber) => details.sources.includes(chamber) || covered.includes(chamber),
        ),
      ),
    };
  };
  try {
    return await readDetails(resolvedIdentity);
  } catch (error) {
    const reason = senateFallbackReason(error, signal);
    if (decoded || identity.cameraFallback || parseBillKey(key).chamber !== 'camera' || !reason)
      throw error;
    const { identity: fallback } = await lookupBill({ key }, signal, 'pin', reason);
    if (!fallback) throw error;
    const pinnedFallback: BillIdentity = identity.termSourceMissing
      ? {
          ...fallback,
          termSourceMissing: identity.termSourceMissing,
          notices: [
            partialCurrentTermNotice(fallback.legislature, identity.termSourceMissing),
            ...fallback.notices,
          ],
        }
      : fallback;
    return readDetails(pinnedFallback);
  }
}

export interface BillActivity {
  co_signatory: number;
  first_signatory: number;
}

interface Signature {
  /** Senate iter URI, or the key or URI of a Camera act outside the Senate index. */
  bill: string;
  first: boolean;
  /** Term-qualified key of the signed phase, which joins every iter that shares it. */
  phase?: string;
}

/** Count bills joined transitively by shared signed phases, first-signed when any signature is. */
function distinctSignedBills(signatures: readonly Signature[]): BillActivity {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    const next = parent.get(node);
    if (next === undefined) return node;
    const top = find(next);
    parent.set(node, top);
    return top;
  };
  for (const { bill, phase } of signatures) {
    if (!phase) continue;
    const joined = find(bill);
    const shared = find(phase);
    if (joined !== shared) parent.set(joined, shared);
  }
  const bills = new Map<string, boolean>();
  for (const { bill, first } of signatures) {
    const joined = find(bill);
    bills.set(joined, bills.get(joined) === true || first);
  }
  const first_signatory = [...bills.values()].filter(Boolean).length;
  return { first_signatory, co_signatory: bills.size - first_signatory };
}

/**
 * Count distinct signed bills, with first-signatory credit ahead of co-signature credit. Merged
 * bills share their downstream phases, so iters joined through a phase the member signed count as
 * one bill. The Senate flags first signatories only: an unflagged Senate signature co-signs.
 */
export async function countSignedBills(
  ids: MemberIds,
  term: Legislature,
  signal: AbortSignal,
): Promise<BillActivity> {
  verifyLegislature(term);
  const [camera, senate] = await Promise.all([
    ids.camera ? cameraSignedBills(ids.camera, term, signal) : new Map<string, boolean>(),
    ids.senato && modernTerm(term) ? senateSignedBills(term, { member: ids.senato }, signal) : [],
  ]);
  const signatures: Signature[] = senate.map(({ root, phase, first }) => ({
    bill: root,
    phase: `${term}:${phase}`,
    first: first === true,
  }));
  if (modernTerm(term)) {
    const cameraByKey = new Map<string, boolean>();
    for (const [uri, first] of camera) {
      const parsed = parseBillKey(uri);
      if (parsed.chamber !== 'camera' || parsed.legislature !== term || !parsed.key)
        invalidBillData('camera');
      cameraByKey.set(parsed.key, cameraByKey.get(parsed.key) === true || first);
    }
    const linked = new Set<string>();
    const cameraPhases = cameraPhaseKeys(camera.keys(), term);
    if (cameraPhases.length) {
      for (const { root, phase } of await senateSignedBills(term, { cameraPhases }, signal)) {
        const key = parseBillKey(`${term}:${phase}`).key;
        if (!key || !cameraByKey.has(key)) invalidBillData('senato');
        signatures.push({ bill: root, phase: key, first: cameraByKey.get(key) === true });
        linked.add(key);
      }
    }
    for (const key of linked) cameraByKey.delete(key);
    for (const [key, first] of cameraByKey) signatures.push({ bill: key, first });
  } else {
    for (const [uri, first] of camera) signatures.push({ bill: uri, first });
  }
  return distinctSignedBills(signatures);
}
