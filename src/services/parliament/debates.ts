/** @fileoverview Federate Camera discussions and Senate interventions. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { cameraPhaseNotLookedUp, lookupBill } from './bill-index.js';
import { senateDdlPrefix } from './bill-query.js';
import {
  compareDebates,
  type DebateAfter,
  debateAfter,
  invalidDebateData,
  selectDebateRoots,
} from './debate-queries.js';
import { hydrateDebates } from './debate-records.js';
import type { DebateInput } from './debate-schema.js';
import { readChambers } from './federation.js';
import {
  type Legislature,
  legislatureSchema,
  parseBillKey,
  parseMemberId,
  unreadBillLinkNotices,
} from './identifiers.js';
import { applyLimit, decodeCursor, encodeCursor, mergePages, type Notice } from './pagination.js';
import { legislatures } from './reference-data.js';
import { type Chamber, chamberSchema, sourcesFor, upstreamPartialReason } from './sparql-client.js';
import { searchTerms } from './sparql-literal.js';
import { partialCurrentTermNotice } from './votes.js';

const toolName = 'itparl_search_debates';
const pageState = z
  .strictObject({
    legislature: legislatureSchema.optional(),
    cameraFallback: z.literal(true).optional(),
    cameraFallbackReason: upstreamPartialReason.optional(),
    termSourceMissing: chamberSchema.optional(),
    active: z.array(chamberSchema).min(1).max(2),
    missing: z
      .array(
        z.strictObject({
          chamber: chamberSchema,
          reason: z.string().min(1),
        }),
      )
      .max(1),
    camera: debateAfter.optional(),
    senato: debateAfter.optional(),
  })
  .refine(({ cameraFallback, cameraFallbackReason }) => !cameraFallbackReason || cameraFallback);

function invalid(message: string, field: string) {
  return validationError(message, { reason: 'invalid_selector', field });
}

function sittingUri(key?: string) {
  if (!key) return;
  const match =
    /^(?:camera:|https?:\/\/dati\.camera\.it\/ocd\/seduta\.rdf\/)((?:s|BF_)[\w.-]+)$/u.exec(key);
  if (!match) throw invalid('Use a Camera sitting key or official RDF URI.', 'sitting_key');
  return `http://dati.camera.it/ocd/seduta.rdf/${match[1]}`;
}

function coverage(input: DebateInput, term?: Legislature): Notice[] {
  const applicable = legislatures.filter(
    ({ legislature, start_on, end_on }) =>
      (term === undefined || term === legislature) &&
      (!input.date_from || !end_on || input.date_from <= end_on) &&
      (!input.date_to || input.date_to >= start_on),
  );
  const notices: Notice[] = [];
  if (applicable.some(({ legislature }) => legislature === 13))
    notices.push({
      code: 'camera_debate_gap',
      message: 'Camera publishes no debate records for legislature 13.',
      reference_topic: 'legislatures',
    });
  if (applicable.some(({ legislature }) => legislature === 11 || legislature === 12))
    notices.push({
      code: 'camera_debate_sparse',
      message: 'Camera debate records for legislatures 11 and 12 are sparse.',
      reference_topic: 'legislatures',
    });
  const recent = new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10);
  if (
    applicable.some(({ end_on }) => !end_on || end_on >= recent) &&
    (!input.date_to || input.date_to >= recent)
  )
    notices.push({
      code: 'camera_debate_publication_lag',
      message: 'Recent Camera debate records can trail published votes by about two weeks.',
      reference_topic: 'legislatures',
    });
  return notices;
}

/** Search the published debate records and preserve first-page contributors on continuation. */
export async function searchDebates(input: DebateInput, signal: AbortSignal) {
  const { cursor, limit, speakers, ...rawFilters } = input;
  const { limit_applied, notices } = applyLimit(limit, 100);
  if (input.date_from && input.date_to && input.date_from > input.date_to)
    throw invalid('date_from must be on or before date_to.', 'date_from');
  if (
    input.legislature !== undefined &&
    !legislatures.some(({ legislature }) => legislature === input.legislature)
  )
    throw invalid('Use a published legislature.', 'legislature');
  const cameraOnly = Boolean(input.query || input.sitting_key);
  if (cameraOnly && input.chamber === 'senato')
    throw invalid('Only Camera supports a discussion title or sitting-key filter.', 'chamber');
  if (cameraOnly && input.chamber === 'both')
    notices.push({
      code: 'camera_debate_filters',
      message: 'The title or sitting filter restricts this search to Camera discussions.',
    });
  const sitting = sittingUri(input.sitting_key);
  const speaker = input.speaker_id ? parseMemberId(input.speaker_id) : undefined;
  if (speakers === 'matched' && (speaker?.chamber !== 'camera' || input.chamber === 'senato'))
    throw invalid(
      'Set speaker_id to a Camera deputy and select Camera or both to use matched speakers.',
      'speakers',
    );
  if (speaker) {
    if (input.chamber !== 'both' && speaker.chamber !== input.chamber)
      throw invalid(
        cameraOnly
          ? 'speaker_id must match the searched chamber; use a Camera speaker_id, or omit query and sitting_key and set chamber to senato or both.'
          : `speaker_id must match chamber ${input.chamber}; use a ${input.chamber === 'camera' ? 'Camera' : 'Senate'} speaker_id or set chamber to ${speaker.chamber} or both.`,
        'speaker_id',
      );
    if (cameraOnly && speaker.chamber !== 'camera')
      throw invalid(
        'Senate speaker_id cannot be combined with Camera-only filters (query, sitting_key); use a Camera speaker_id or omit query and sitting_key to search Senate interventions.',
        'speaker_id',
      );
  }
  const parsedBill = input.bill_key ? parseBillKey(input.bill_key) : undefined;
  const filters = {
    ...rawFilters,
    query: input.query ? searchTerms(input.query).join(' ') : undefined,
    sitting_key: sitting,
    speaker_id: speaker?.key,
    bill_key: parsedBill?.key ?? parsedBill?.uri ?? input.bill_key,
    ...(speakers !== 'all' && { speakers }),
  };
  const state = cursor ? decodeCursor(cursor, toolName, filters, pageState) : undefined;
  const usesCurrentBillTerm =
    parsedBill !== undefined &&
    !parsedBill.uri?.startsWith(senateDdlPrefix) &&
    parsedBill.legislature === undefined &&
    input.legislature === undefined;
  if (
    state?.termSourceMissing !== undefined &&
    (!usesCurrentBillTerm || typeof state.legislature !== 'number' || state.legislature < 13)
  )
    throw validationError('The cursor contains invalid current legislature coverage.', {
      reason: 'invalid_cursor',
      field: 'cursor',
    });
  const lookupTerm = input.legislature ?? state?.legislature;
  const lookup = input.bill_key
    ? await lookupBill(
        {
          key: input.bill_key,
          ...(lookupTerm !== undefined && { legislature: lookupTerm }),
        },
        signal,
        state?.cameraFallback
          ? 'pin'
          : state || input.chamber === 'senato' || speaker?.chamber === 'senato'
            ? 'deny'
            : 'allow',
        state?.cameraFallbackReason,
      )
    : undefined;
  const bill = lookup?.identity ?? undefined;
  const term =
    bill?.legislature ?? parsedBill?.legislature ?? input.legislature ?? state?.legislature;
  const termSourceMissing = state?.termSourceMissing ?? lookup?.termSourceMissing;
  if (state?.termSourceMissing && term !== undefined) {
    notices.push(partialCurrentTermNotice(term, state.termSourceMissing));
  }
  if (lookup) notices.push(...lookup.notices);
  const chosen: Chamber[] = input.chamber === 'both' ? ['camera', 'senato'] : [input.chamber];
  const scoped = chosen.filter(
    (chamber) => (!cameraOnly || chamber === 'camera') && (!speaker || speaker.chamber === chamber),
  );
  // Camera links debates to act URIs, so a phase number those URIs cannot express is not searchable there.
  const unidentified =
    bill?.phases.filter((phase) => phase.chamber === 'camera' && !parseBillKey(phase.key).uri) ??
    [];
  if (scoped.includes('camera'))
    notices.push(
      ...coverage(input, term),
      ...unidentified.map(({ key }) => cameraPhaseNotLookedUp(key)),
    );
  const candidates = scoped.filter((chamber) => {
    if (lookup && !bill) return false;
    if (
      bill &&
      !bill.phases.some((phase) => phase.chamber === chamber && !unidentified.includes(phase))
    )
      return false;
    if (chamber === 'senato') return term === undefined || (typeof term === 'number' && term >= 13);
    return (
      term === undefined || term === 'costituente' || (typeof term === 'number' && term !== 13)
    );
  });
  if (scoped.length !== candidates.length)
    notices.push({
      code: 'debate_coverage',
      message:
        'Published chamber, bill phase, legislature, or speaker coverage limits this search.',
      reference_topic: 'legislatures',
    });
  if (
    state &&
    (state.legislature !== term ||
      new Set([...state.active, ...state.missing.map(({ chamber }) => chamber)]).size !==
        candidates.length ||
      state.active.length + state.missing.length !== candidates.length ||
      [...state.active, ...state.missing.map(({ chamber }) => chamber)].some(
        (chamber) => !candidates.includes(chamber),
      ) ||
      (state.camera &&
        (!state.active.includes('camera') || !state.camera.key.startsWith('camera:'))) ||
      (state.senato &&
        (!state.active.includes('senato') || !state.senato.key.startsWith('senato:'))))
  )
    throw validationError('Invalid contributor set or position in debate cursor.', {
      reason: 'invalid_cursor',
    });
  for (const missing of state?.missing ?? [])
    notices.push({
      code: 'partial_source_coverage',
      ...missing,
      message:
        'This page retains the previous partial chamber coverage. Restart without a cursor to retry both sources.',
    });
  const allowPartial = !state && candidates.length > 1;
  const queryFilters = {
    ...(term !== undefined && { term }),
    ...(speaker && { speaker }),
    ...(sitting && { sitting }),
    ...(bill && { bill }),
  };
  const roots = await readChambers(state?.active ?? candidates, allowPartial, signal, (chamber) =>
    selectDebateRoots(chamber, input, queryFilters, state?.[chamber], limit_applied + 1, signal),
  );
  let merged = mergePages(
    roots.completed.map(({ value }) => value),
    compareDebates,
    limit_applied,
  );
  const preferredBills = bill ? new Set(bill.phases.map(({ key }) => key)) : undefined;
  const records = await readChambers(
    roots.completed.map(({ chamber }) => chamber),
    allowPartial && roots.completed.length > 1,
    signal,
    (chamber) =>
      hydrateDebates(
        chamber,
        merged.items.filter((root) => root.chamber === chamber),
        signal,
        preferredBills,
      ),
  );
  const active = records.completed.map(({ chamber }) => chamber);
  const partial = [...roots.notices, ...records.notices];
  notices.push(...partial);
  const hydrated = new Map(records.completed.flatMap(({ value }) => [...value]));
  if (records.notices.length) {
    merged = mergePages(
      roots.completed.filter(({ chamber }) => active.includes(chamber)).map(({ value }) => value),
      compareDebates,
      limit_applied,
    );
    for (const chamber of active) {
      const missing = merged.items.filter(
        (root) => root.chamber === chamber && !hydrated.has(root.id),
      );
      for (const [id, value] of await hydrateDebates(chamber, missing, signal, preferredBills))
        hydrated.set(id, value);
    }
  }
  notices.push(
    ...unreadBillLinkNotices(merged.items.flatMap(({ id }) => hydrated.get(id)?.unreadBills ?? [])),
  );
  const items = merged.items.map(({ id, chamber }) => {
    const item = hydrated.get(id)?.row;
    if (!item) invalidDebateData(chamber);
    if (item.chamber === 'camera' && speakers !== 'all')
      return {
        ...item,
        speakers:
          speakers === 'none'
            ? []
            : item.speakers.filter(({ member_id }) => member_id === speaker?.key),
      };
    return item;
  });
  if (!items.length)
    notices.push({
      code: 'empty_results',
      message:
        'No published debates match these filters. Try fewer title terms or a wider date range.',
      reference_topic: 'legislatures',
    });
  const positions: Partial<Record<Chamber, DebateAfter>> = {
    ...(state?.camera && { camera: state.camera }),
    ...(state?.senato && { senato: state.senato }),
  };
  for (const root of merged.items) positions[root.chamber] = root.position;
  const missing =
    state?.missing ??
    partial.flatMap((notice) =>
      'chamber' in notice && 'reason' in notice
        ? [{ chamber: notice.chamber, reason: notice.reason }]
        : [],
    );
  return {
    items,
    limit_applied,
    notices,
    sources: sourcesFor(active),
    ...(term !== undefined && { legislature_applied: term }),
    next_cursor: merged.hasMore
      ? encodeCursor(toolName, filters, {
          active,
          missing,
          legislature: term,
          ...(bill?.cameraFallback && { cameraFallback: true }),
          ...(bill?.cameraFallbackReason && { cameraFallbackReason: bill.cameraFallbackReason }),
          ...(termSourceMissing && { termSourceMissing }),
          ...positions,
        })
      : null,
  };
}
