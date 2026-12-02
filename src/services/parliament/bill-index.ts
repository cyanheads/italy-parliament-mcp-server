/** @fileoverview Search and resolve Italian legislative iters, then join their chamber records. */
import { Buffer } from 'node:buffer';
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
  SearchBillsInput,
  SearchBillsResult,
} from './bill-schema.js';
import {
  cameraSignedBills,
  hydrateCameraBills,
  readCameraBills,
  searchCameraBills,
} from './camera-bills.js';
import { readChambers } from './federation.js';
import {
  cameraBillNumberPattern,
  type Legislature,
  legislatureSchema,
  parseBillKey,
  parseMemberId,
} from './identifiers.js';
import { type MemberIds, resolveMemberIds } from './member-crosswalk.js';
import { applyLimit, decodeCursor, encodeCursor, type Notice } from './pagination.js';
import { currentLegislature } from './reference.js';
import { legislatures } from './reference-data.js';
import {
  hydrateSenateBills,
  readSenateIters,
  resolveSenateIter,
  searchSenateBills,
  senateSignedBills,
} from './senate-bills.js';
import { type Chamber, sourcesFor } from './sparql-client.js';
import { searchTerms } from './sparql-literal.js';

const toolName = 'itparl_search_bills';
const chambers = ['camera', 'senato'] as const;
const termPrefix = z.object({ after: z.object({ legislature: legislatureSchema }) });
const afterSchema = z.strictObject({
  legislature: legislatureSchema,
  order: z.tuple([z.union([z.literal(''), z.iso.date()]), z.string()]),
});
const cameraCursorNumber = new RegExp(`^${cameraBillNumberPattern}$`, 'u');

export interface BillIdentity {
  iter_id?: string;
  legislature: Legislature;
  notices: Notice[];
  phases: BillPhase[];
  sources: Chamber[];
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

async function currentTerm(signal: AbortSignal) {
  const { completed } = await readChambers(chambers, true, signal, (chamber) =>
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
  return first.value;
}

function selectors(input: SearchBillsInput): BillFilters {
  const { origin, nature, initiative } = input;
  const query = searchTerms(input.query ?? '').join(' ');
  const status = input.status?.trim();
  const date_from = input.date_from;
  const date_to = input.date_to;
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
      ? termPrefix.safeParse(decodeCursorEnvelope(cursor)).data?.after.legislature
      : undefined;
  const term = selectedTerm ?? embeddedTerm;
  return decodeCursor(
    cursor,
    toolName,
    { ...filters, legislature: term },
    afterSchema.refine((state) => {
      if (term === undefined || state.legislature !== term) return false;
      const prefix = modernTerm(term) ? senateIterPrefix : `${cameraActPrefix}${term}_`;
      const key = state.order[1];
      const number = key.slice(prefix.length);
      return (
        key.startsWith(prefix) &&
        (modernTerm(term)
          ? /^\d+(?:-[A-Za-z0-9]+)*$/u.test(number)
          : cameraCursorNumber.test(number))
      );
    }),
  );
}

function decodeCursorEnvelope(cursor: string): unknown {
  try {
    const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return data;
  } catch {
    return undefined;
  }
}

function phaseChunks(uris: Iterable<string>, term: Legislature) {
  const batches: string[][] = [];
  let keys: string[] = [];
  for (const uri of uris) {
    const phase = parseBillKey(uri);
    if (phase.chamber !== 'camera' || phase.legislature !== term || !phase.number)
      invalidBillData('camera');
    keys.push(`C.${phase.number}`);
    if (keys.length === 35) {
      batches.push(keys);
      keys = [];
    }
  }
  if (keys.length) batches.push(keys);
  return batches;
}

function summaries(
  ordered: readonly BillOrder[],
  phases: Map<string, BillPhase[]>,
  term: Legislature,
): SearchBillsResult['items'] {
  return ordered.map(([, root]) => {
    const all = phases.get(root);
    const first = all?.[0];
    const last = all?.at(-1);
    if (!all || !first || !last) invalidBillData(modernTerm(term) ? 'senato' : 'camera');
    const { title, nature, initiative, presented_on } = first;
    const { status, status_on } = last;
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
      records: uniqueRecords(records),
    };
  });
}

/** Return one ordered row per iter, preserving the applied term across continuation. */
export async function searchBills(
  input: SearchBillsInput,
  signal: AbortSignal,
): Promise<SearchBillsResult> {
  const filters = selectors(input);
  const saved = input.cursor ? cursorStart(input.cursor, filters, input.legislature) : undefined;
  const legislature = saved?.legislature ?? input.legislature ?? (await currentTerm(signal));
  verifyLegislature(legislature);
  const cursorFilters = { ...filters, legislature };
  const { limit_applied, notices } = applyLimit(input.limit, 100);
  const limit = limit_applied + 1;
  const sources: Chamber[] = modernTerm(legislature) ? ['senato'] : ['camera'];
  const member = filters.member_id ? parseMemberId(filters.member_id) : undefined;
  const ids =
    member && (modernTerm(legislature) || member.chamber === 'senato')
      ? await resolveMemberIds(member, signal)
      : undefined;
  if (ids) notices.push(...ids.notices);

  let ordered: BillOrder[] = [];
  let items: SearchBillsResult['items'] = [];
  if (modernTerm(legislature)) {
    if (!ids) {
      ordered = await searchSenateBills(
        legislature,
        filters,
        undefined,
        saved?.order,
        limit,
        signal,
      );
    } else {
      const [senate, camera] = await Promise.all([
        ids.senato
          ? searchSenateBills(
              legislature,
              filters,
              { member: ids.senato },
              saved?.order,
              limit,
              signal,
            )
          : [],
        ids.camera
          ? cameraSignedBills(ids.camera, legislature, signal)
          : new Map<string, boolean>(),
      ]);
      if (ids.camera) sources.push('camera');
      const pages = [...senate];
      for (const cameraPhases of phaseChunks(camera.keys(), legislature)) {
        pages.push(
          ...(await searchSenateBills(
            legislature,
            filters,
            { cameraPhases },
            saved?.order,
            limit,
            signal,
          )),
        );
      }
      ordered = [...new Map(pages.map((order) => [order[1], order])).values()]
        .sort(compareBillOrder)
        .slice(0, limit);
    }
    const page = ordered.slice(0, limit_applied);
    items = summaries(
      page,
      await readSenateIters(
        page.map(([, root]) => root),
        legislature,
        signal,
      ),
      legislature,
    );
  } else {
    notices.push(cameraOnlyNotice(legislature));
    if (ids) sources.push('senato');
    const cameraMember = member?.chamber === 'camera' ? member : ids?.camera;
    if (filters.origin !== 'senato' && (!member || cameraMember)) {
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
      );
    }
  }
  if (!items.length)
    notices.push({
      code: 'no_matches',
      message:
        'No bills match these filters. Try fewer Italian title terms or broaden the date, legislature, or status filters.',
      reference_topic: 'search_syntax',
    });
  const order = ordered.length > limit_applied ? ordered[limit_applied - 1] : undefined;
  return {
    items,
    notices,
    sources: sourcesFor(sources),
    legislature_applied: legislature,
    limit_applied,
    next_cursor: order ? encodeCursor(toolName, cursorFilters, { legislature, order }) : null,
  };
}

/** Compute the official phase lookup and retain checked sources for an empty result. */
export async function lookupBill(
  selector: BillSelector,
  signal: AbortSignal,
): Promise<{
  key: string;
  identity: BillIdentity | null;
  sources: Chamber[];
  notices: Notice[];
}> {
  const parsed = parseBillKey(selector.key);
  const isSenateUri = parsed.uri?.startsWith(senateDdlPrefix);
  if (selector.legislature !== undefined) verifyLegislature(selector.legislature);
  let term = parsed.legislature ?? selector.legislature;
  if (term === undefined && !isSenateUri) term = await currentTerm(signal);
  if (term !== undefined) verifyLegislature(term);
  if (
    parsed.legislature !== undefined &&
    selector.legislature !== undefined &&
    parsed.legislature !== selector.legislature
  )
    throw invalidBillSelector(
      'legislature',
      'The supplied legislature conflicts with the bill key.',
    );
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

  if (isSenateUri || (term !== undefined && modernTerm(term))) {
    sources.push('senato');
    const iter = await resolveSenateIter(
      isSenateUri && parsed.uri ? { uri: parsed.uri } : { term: Number(term), phase: phase ?? '' },
      signal,
    );
    if (iter) {
      if (term !== undefined && iter.term !== term)
        throw invalidBillSelector(
          'legislature',
          'The supplied legislature conflicts with the bill record.',
        );
      verifyLegislature(iter.term);
      const phases = (await readSenateIters([iter.uri], iter.term, signal)).get(iter.uri);
      if (!phases?.length) invalidBillData('senato');
      return {
        key,
        sources,
        notices,
        identity: { legislature: iter.term, iter_id: iter.uri, phases, sources, notices },
      };
    }
  }

  if (parsed.chamber === 'camera' && term !== undefined) {
    sources.push('camera');
    if (!modernTerm(term)) notices.push(cameraOnlyNotice(term));
    const phases = [...(await readCameraBills([key], signal)).values()];
    if (phases.length)
      return { key, sources, notices, identity: { legislature: term, phases, sources, notices } };
  }
  return { key, sources, notices, identity: null };
}

/** Resolve the whole iter from any supported phase selector. */
export async function resolveBill(
  selector: BillSelector,
  signal: AbortSignal,
): Promise<BillIdentity | null> {
  return (await lookupBill(selector, signal)).identity;
}

/** Hydrate both publishers' records for every applicable phase. */
export async function hydrateBill(identity: BillIdentity, signal: AbortSignal) {
  const { phases, legislature, iter_id } = identity;
  const sources = [...identity.sources];
  const notices = [...identity.notices];
  const cameraKeys = phases.filter((phase) => phase.chamber === 'camera').map(({ key }) => key);
  if (cameraKeys.length && !sources.includes('camera')) sources.push('camera');
  const cameras = iter_id
    ? await readCameraBills(cameraKeys, signal)
    : new Map(phases.map((phase) => [phase.uri, phase]));
  const [senateDetails, cameraDetails] = await Promise.all([
    iter_id ? hydrateSenateBills(phases, signal) : new Map<string, BillPhase>(),
    hydrateCameraBills([...cameras.values()], signal),
  ]);
  const hydrated = phases.map((phase) => {
    if (!iter_id) return cameraDetails.get(phase.uri) ?? invalidBillData('camera');
    const indexed = senateDetails.get(phase.uri) ?? invalidBillData('senato');
    const cameraUri = phase.chamber === 'camera' ? parseBillKey(phase.key).uri : undefined;
    if (!cameraUri) return indexed;
    const local = cameraDetails.get(cameraUri);
    if (!local) {
      notices.push({
        code: 'camera_phase_unpublished',
        message: `Camera has no published record for ${phase.key}. The phase is shown as recorded in the Senate index.`,
      });
      return indexed;
    }
    return {
      ...local,
      ...indexed,
      uri: local.uri,
      title: local.title,
      ...(local.page_url && { page_url: local.page_url }),
      texts: uniqueRecords([...(indexed.texts ?? []), ...(local.texts ?? [])]),
      signatories: uniqueRecords([...(indexed.signatories ?? []), ...(local.signatories ?? [])]),
      rapporteurs: uniqueRecords([...(indexed.rapporteurs ?? []), ...(local.rapporteurs ?? [])]),
      referrals: uniqueRecords([...(indexed.referrals ?? []), ...(local.referrals ?? [])]),
    };
  });
  return {
    phases: hydrated,
    legislature_applied: legislature,
    ...(iter_id && { iter_id }),
    notices,
    sources,
  };
}

export interface BillActivity {
  co_signatory: number;
  first_signatory: number;
}

/** Count distinct signed iters, with first-signatory credit ahead of co-signature credit. */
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
  const counts = new Map<string, boolean>();
  for (const { root, first } of senate) {
    if (first !== undefined) counts.set(root, counts.get(root) === true || first);
  }
  if (modernTerm(term)) {
    const linked = new Set<string>();
    for (const cameraPhases of phaseChunks(camera.keys(), term)) {
      for (const { root, phase } of await senateSignedBills(term, { cameraPhases }, signal)) {
        const uri = parseBillKey(`${term}:${phase}`).uri;
        if (!uri || !camera.has(uri)) invalidBillData('senato');
        counts.set(root, counts.get(root) === true || camera.get(uri) === true);
        linked.add(uri);
      }
    }
    for (const uri of linked) camera.delete(uri);
  }
  for (const [uri, first] of camera) counts.set(uri, first);
  const first_signatory = [...counts.values()].filter(Boolean).length;
  return { first_signatory, co_signatory: counts.size - first_signatory };
}
