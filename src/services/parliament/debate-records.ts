/** @fileoverview Map published debate statements and attach official documents. */

import { cameraText } from './camera-text.js';
import {
  cameraInterventions,
  type DebateBinding,
  type DebateRoot,
  debateDetails,
  debateRecordKey,
  invalidDebateData,
} from './debate-queries.js';
import type { DebateRow } from './debate-schema.js';
import { parseBillKey } from './identifiers.js';
import { type Chamber, encodePublishedLinkSpaces } from './sparql-client.js';

const ocd = 'http://dati.camera.it/ocd/';
const senate = 'http://dati.senato.it/';
type CameraRow = Extract<DebateRow, { chamber: 'camera' }>;
type Speaker = CameraRow['speakers'][number];
type SittingLink = CameraRow['sitting']['links'][number];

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

function cameraRecord(
  root: DebateRoot,
  details: DebateBinding[],
  interventions: DebateBinding[],
): CameraRow {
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
  const bills = new Set(
    fields('bill').flatMap((value) => {
      if (
        !/^https?:\/\/dati\.camera\.it\/ocd\/attocamera\.rdf\/ac(?:\d+|costituente|k\d+)_\d+(?:-[\w-]+)?$/u.test(
          value,
        )
      )
        return [];
      const bill = parseBillKey(value).key;
      return bill ? [bill] : [];
    }),
  );
  const [bill] = bills;
  return {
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
    ...(bills.size === 1 && bill && { bill_key: bill }),
  };
}

function senateRecord(root: DebateRoot, details: DebateBinding[]): DebateRow {
  const senator = details[0]?.senator?.value;
  if (!senator) invalidDebateData('senato');
  const senatorKey = debateRecordKey('senato', senator, `${senate}senatore/`);
  if (details.some((detail) => detail.senator?.value !== senator)) invalidDebateData('senato');
  const name = details.find((row) => row.name)?.name?.value;
  const number = details.find((row) => row.number)?.number?.value;
  const agenda = details.find((row) => row.agenda)?.agenda?.value;
  const agendaTitle = details.find((row) => row.agendaTitle)?.agendaTitle?.value;
  const bills = new Set(
    details.flatMap((row) => {
      const phase = row.phase?.value;
      return phase && row.phaseTerm?.value === String(root.legislature)
        ? [`${root.legislature}:${phase}`]
        : [];
    }),
  );
  const [bill] = bills;
  const sittingPrefix = root.sitting.slice(0, root.sitting.lastIndexOf('/') + 1);
  if (!sittingPrefix.startsWith(senate)) invalidDebateData('senato');
  return {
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
    ...(bills.size === 1 &&
      bill &&
      /^[^:]+:[CS]\.\d+(?:-[\w-]+)?$/u.test(bill) && { bill_key: bill }),
  };
}

/** Hydrate only the roots selected for the return page, in bounded source batches. */
export async function hydrateDebates(chamber: Chamber, roots: DebateRoot[], signal: AbortSignal) {
  const result = new Map<string, DebateRow>();
  // Senate sends these queries over GET. Camera sends them in a POST body.
  const batchSize = chamber === 'senato' ? 10 : 25;
  for (let start = 0; start < roots.length; start += batchSize) {
    const batch = roots.slice(start, start + batchSize);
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
          ? cameraRecord(root, rows, speeches.get(root.id) ?? [])
          : senateRecord(root, rows),
      );
    }
  }
  return result;
}
