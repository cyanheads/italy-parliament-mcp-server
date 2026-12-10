/** @fileoverview Map published debate statements and attach official documents. */

import { cameraText } from './camera-text.js';
import {
  buildSenateDebateDetailsQuery,
  cameraInterventions,
  type DebateBinding,
  type DebateRoot,
  debateDetails,
  debateRecordKey,
  invalidDebateData,
} from './debate-queries.js';
import type { DebateRow } from './debate-schema.js';
import {
  cameraBillNumberPattern,
  canonicalBillPhase,
  compareBillPhaseKey,
  parseBillKey,
  type UnreadBillLink,
} from './identifiers.js';
import { batchByChamber, type Chamber, encodePublishedLinkSpaces } from './sparql-client.js';

const ocd = 'http://dati.camera.it/ocd/';
const senate = 'http://dati.senato.it/';
const cameraActUrl = new RegExp(
  `^https?://dati\\.camera\\.it/ocd/attocamera\\.rdf/ac(?:[1-9]\\d*|costituente|consulta_nazionale|k(?:[1-9]|[12]\\d|30))_${cameraBillNumberPattern}$`,
  'u',
);
type CameraRow = Extract<DebateRow, { chamber: 'camera' }>;
type Speaker = CameraRow['speakers'][number];
type SittingLink = CameraRow['sitting']['links'][number];
/** A hydrated debate and the published bill links it carries that do not read as bill keys. */
type HydratedDebate = { row: DebateRow; unreadBills: UnreadBillLink[] };

function selectBills(
  bills: ReadonlySet<string>,
  preferredBills?: ReadonlySet<string>,
): { bill_key?: string; bill_keys?: string[] } {
  const sorted = [...bills].sort(compareBillPhaseKey);
  const preferredLower = preferredBills
    ? new Set([...preferredBills].map((candidate) => candidate.toLowerCase()))
    : undefined;
  const bill_key =
    (preferredLower
      ? sorted.find((candidate) => preferredLower.has(candidate.toLowerCase()))
      : undefined) ?? sorted[0];
  if (!bill_key) return {};
  return {
    bill_key,
    ...(sorted.length > 1 && { bill_keys: sorted }),
  };
}

function grouped(rows: DebateBinding[], chamber: Chamber) {
  return Map.groupBy(rows, (row) => row.root?.value || invalidDebateData(chamber));
}

function publishedUrl(value?: string) {
  if (!value) return;
  const encoded = encodePublishedLinkSpaces(value);
  if (!/^https?:\/\/[^\s]+$/iu.test(encoded)) return;
  const url = URL.parse(encoded);
  return url && (url.hostname === 'camera.it' || url.hostname.endsWith('.camera.it'))
    ? encoded
    : undefined;
}

function addLink(links: SittingLink[], kind: SittingLink['kind'], url?: string) {
  if (url && !links.some((link) => link.kind === kind && link.url === url))
    links.push({ kind, url });
}

function unreadLinks(root: DebateRoot, values: ReadonlySet<string>): UnreadBillLink[] {
  return [...values].map((value) => ({ record: root.position.key, value }));
}

function cameraRecord(
  root: DebateRoot,
  details: DebateBinding[],
  interventions: DebateBinding[],
  preferredBills?: ReadonlySet<string>,
): HydratedDebate {
  const key = debateRecordKey('camera', root.sitting, `${ocd}seduta.rdf/`);
  const body = key.startsWith('camera:BF_') ? 'committee' : 'aula';
  const fields = (kind: string) =>
    details.flatMap((row) => (row.kind?.value === kind && row.value ? [row.value.value] : []));
  const title = fields('title')[0];
  if (!title) invalidDebateData('camera');
  const number = fields('number')[0] ?? /^camera:s[^_]+_(\d+)$/u.exec(key)?.[1];
  const committee = fields('committee').find((value) => value.startsWith(`${ocd}organo.rdf/`));
  const links: SittingLink[] = [];
  for (const value of fields('sitting_link')) {
    const url = publishedUrl(value);
    if (/\.pdf(?:[?#]|$)/iu.test(value)) addLink(links, 'pdf', url);
    else if (body === 'committee') addLink(links, 'bulletin', url);
    else if (/(?:steno|\/seduta\/)/iu.test(value)) addLink(links, 'stenographic', url);
  }
  const discussionLinks = fields('discussion_link').flatMap((value) => {
    const url = publishedUrl(value);
    return url ? [url] : [];
  });
  for (const url of discussionLinks)
    addLink(links, body === 'committee' ? 'bulletin' : 'stenographic', url);
  const speakers = new Map<string, Speaker>();
  const people = new Set<string>();
  for (const row of interventions) {
    const intervention_id = row.intervention?.value;
    if (!intervention_id) invalidDebateData('camera');
    const direct = publishedUrl(row.url?.value);
    if (body === 'aula' && direct) addLink(links, 'stenographic', direct.split('#')[0]);
    const urls = [
      ...new Set([...(direct ? [direct] : []), ...(body === 'committee' ? discussionLinks : [])]),
    ];
    const title =
      row.title &&
      cameraText(row.title.value)
        .replace(/^intervento\s+di\s+/iu, '')
        .trim();
    const identities: Pick<Speaker, 'kind' | 'name' | 'member_id'>[] = [];
    if (row.deputy) {
      people.add((row.deputyPerson ?? row.deputy).value);
      const deputy = row.deputy.value.match(/\/deputato\.rdf\/d(r?\d+)_/u)?.[1];
      const name = title || [row.first?.value, row.last?.value].filter(Boolean).join(' ');
      if (!name) invalidDebateData('camera');
      identities.push({
        kind: 'deputy',
        name,
        ...(deputy && { member_id: `camera:${deputy.replace(/^r/u, 'pr')}` }),
      });
    }
    if (row.government) {
      people.add((row.governmentPerson ?? row.government).value);
      const name = title || row.governmentName?.value;
      if (!name) invalidDebateData('camera');
      identities.push({ kind: 'government_member', name });
    }
    for (const identity of identities) {
      for (const url of urls.length ? urls : [undefined]) {
        const speaker: Speaker = { ...identity, intervention_id, ...(url && { url }) };
        speakers.set(JSON.stringify(speaker), speaker);
      }
    }
  }
  const bills = new Set<string>();
  const unread = new Set<string>();
  for (const value of fields('bill')) {
    if (!cameraActUrl.test(value)) {
      unread.add(value);
      continue;
    }
    const parsed = parseBillKey(value);
    if (parsed.key && parsed.legislature === root.legislature) bills.add(parsed.key);
  }
  const row: CameraRow = {
    key: root.position.key,
    chamber: 'camera',
    legislature: root.legislature,
    title: cameraText(title),
    sitting: {
      key,
      body,
      links,
      ...(root.position.date && { date: root.position.date }),
      ...(number && { number }),
      ...(committee && {
        committee_key: debateRecordKey('camera', committee, `${ocd}organo.rdf/`),
      }),
    },
    speakers: [...speakers.values()],
    speaker_count: people.size,
    ...selectBills(bills, preferredBills),
  };
  return { row, unreadBills: unreadLinks(root, unread) };
}

function senateRecord(
  root: DebateRoot,
  details: DebateBinding[],
  preferredBills?: ReadonlySet<string>,
): HydratedDebate {
  const senator = details[0]?.senator?.value;
  if (!senator) invalidDebateData('senato');
  const senatorKey = debateRecordKey('senato', senator, `${senate}senatore/`);
  if (details.some((detail) => detail.senator?.value !== senator)) invalidDebateData('senato');
  const name = details.find((row) => row.name)?.name?.value;
  const number = details.find((row) => row.number)?.number?.value;
  const agenda = details.find((row) => row.agenda)?.agenda?.value;
  const agendaTitle = details.find((row) => row.agendaTitle)?.agendaTitle?.value;
  const bills = new Set<string>();
  const unread = new Set<string>();
  for (const detail of details) {
    const phase = detail.phase?.value;
    if (!phase || detail.phaseTerm?.value !== String(root.legislature)) continue;
    if (!canonicalBillPhase.test(phase)) {
      unread.add(phase);
      continue;
    }
    const parsed = parseBillKey(`${root.legislature}:${phase}`);
    if (parsed.key) bills.add(parsed.key);
  }
  const sittingPrefix = root.sitting.slice(0, root.sitting.lastIndexOf('/') + 1);
  if (!sittingPrefix.startsWith(senate)) invalidDebateData('senato');
  const row: DebateRow = {
    key: root.position.key,
    chamber: 'senato',
    legislature: root.legislature,
    sitting: {
      key: debateRecordKey('senato', root.sitting, sittingPrefix),
      body: sittingPrefix === `${senate}sedutaassemblea/` ? 'aula' : 'committee',
      links: [],
      ...(root.position.date && { date: root.position.date }),
      ...(number && { number }),
    },
    senator: { member_id: senatorKey, ...(name && { name }) },
    speaker_count: 1,
    ...(agenda && {
      agenda_item: {
        key: debateRecordKey('senato', agenda, `${senate}oggettotrattazione/`),
        ...(agendaTitle && { title: agendaTitle }),
      },
    }),
    ...selectBills(bills, preferredBills),
  };
  return { row, unreadBills: unreadLinks(root, unread) };
}

/** Hydrate only the roots selected for the return page, in bounded source batches. */
export async function hydrateDebates(
  chamber: Chamber,
  roots: DebateRoot[],
  signal: AbortSignal,
  preferredBills?: ReadonlySet<string>,
) {
  const result = new Map<string, HydratedDebate>();
  // Senate sends these queries over GET (bounded by URL length). Camera sends them in a POST body.
  for (const batch of batchByChamber(chamber, roots, 25, buildSenateDebateDetailsQuery)) {
    const [details, interventions] = await Promise.all([
      debateDetails(chamber, batch, signal),
      chamber === 'camera' ? cameraInterventions(batch, signal) : [],
    ]);
    if (details.rows.length === 10_000) invalidDebateData(chamber);
    const metadata = grouped(details.rows, chamber);
    const speeches = grouped(interventions, chamber);
    for (const root of batch) {
      const rows = metadata.get(root.id) ?? [];
      result.set(
        root.id,
        chamber === 'camera'
          ? cameraRecord(root, rows, speeches.get(root.id) ?? [], preferredBills)
          : senateRecord(root, rows, preferredBills),
      );
    }
  }
  return result;
}
