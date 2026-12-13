/** @fileoverview Published ballot positions and group membership on the vote date. */

import { ifBound } from './camera-sparql.js';
import {
  cameraDeputyPrefix,
  type MemberId,
  matchMemberId,
  organizationName,
  type VoteKey,
} from './identifiers.js';
import type { Notice } from './pagination.js';
import { rdfLiteral } from './sparql-literal.js';
import {
  type Binding,
  counts,
  invalidVoteData,
  memberPattern,
  positionFromRow,
  voteSelect,
  voteSet,
} from './vote-queries.js';
import type { GetVoteResult, Position, RosterSelector, VoteRow } from './vote-schema.js';

type FoundVote = Extract<GetVoteResult, { found: true }>;
type RosterPosition = NonNullable<FoundVote['positions']>[number];
type Group = Pick<RosterPosition, 'group_id' | 'group_name'>;

function nameFromRow(row: Binding | undefined) {
  const first = row?.first?.value;
  const last = row?.last?.value;
  return first && last ? `${first} ${last}` : (row?.label?.value ?? first ?? last);
}

function memberNames(camera: boolean) {
  return `OPTIONAL { ?member foaf:firstName ?first } OPTIONAL { ?member foaf:${camera ? 'surname' : 'lastName'} ?last } OPTIONAL { ?member rdfs:label ?label }`;
}

/** Read the name of a published presiding member without requiring a ballot in the roster. */
export async function presidingName(vote: VoteKey, member: MemberId, signal: AbortSignal) {
  const camera = vote.chamber === 'camera';
  const uri = camera ? `${cameraDeputyPrefix(member)}${vote.legislature}` : member.uri;
  const { rows } = await voteSelect(
    vote.chamber,
    'DISTINCT ?first ?last ?label',
    `?member ?nameProperty ?nameValue . FILTER(?member = <${uri}>) ${memberNames(camera)}`,
    signal,
    'LIMIT 1',
  );
  return nameFromRow(rows[0]);
}

function interval(start: string, end: string, date: string) {
  return `FILTER(STR(?${start}) <= ${date} && (!BOUND(?${end}) || STR(?${end}) = "" || STR(?${end}) >= ${date}))`;
}

/** The Camera gateway refuses comparison chains over STR(…) results, so the days are bound first. */
function cameraInterval(date: string) {
  return `BIND(STR(?start) AS ?startDay) BIND(${ifBound('?end')} AS ?endDay) FILTER(?startDay <= ${date} && (?endDay = "" || ?endDay >= ${date}))`;
}

async function voteGroups(vote: VoteKey, date: string, signal: AbortSignal) {
  const camera = vote.chamber === 'camera';
  const value = rdfLiteral(camera ? date.replaceAll('-', '') : date);
  const adhesion = camera
    ? '?adhesion ocd:rif_gruppoParlamentare ?group; ocd:startDate ?start . OPTIONAL { ?adhesion ocd:endDate ?end }'
    : '?adhesion osr:gruppo ?group; osr:inizio ?start . OPTIONAL { ?adhesion osr:fine ?end }';
  const name = camera
    ? 'OPTIONAL { ?group dc:title ?groupName }'
    : `OPTIONAL {
      ?group osr:denominazione ?denomination .
      ?denomination osr:titolo ?groupName; osr:inizio ?nameStart .
      OPTIONAL { ?denomination osr:fine ?nameEnd }
      ${interval('nameStart', 'nameEnd', value)}
    }`;
  const { rows } = await voteSelect(
    vote.chamber,
    'DISTINCT ?member ?group ?groupName',
    `
    ${memberPattern(vote.chamber)}
    ${voteSet([vote])}
    ?member ocd:aderisce ?adhesion .
    ${adhesion} ${camera ? `${name} ${cameraInterval(value)}` : `${interval('start', 'end', value)} ${name}`}`,
    signal,
  );
  if (rows.length >= 10_000) throw invalidVoteData(vote.chamber);
  const candidates = new Map<string, Map<string, Group>>();
  for (const row of rows) {
    const member = row.member?.value;
    const uri = row.group?.value;
    if (!member || !uri) throw invalidVoteData(vote.chamber);
    const publishedName = row.groupName?.value;
    const group_name = publishedName && organizationName(vote.chamber, publishedName);
    const group_id = `${vote.chamber}:${uri.slice(uri.lastIndexOf('/') + 1)}`;
    const available = candidates.get(member) ?? new Map<string, Group>();
    available.set(JSON.stringify([group_id, group_name]), {
      group_id,
      ...(group_name === undefined ? {} : { group_name }),
    });
    candidates.set(member, available);
  }
  const groups = new Map<string, Group>();
  for (const [member, available] of candidates) {
    if (available.size !== 1) continue;
    const [group] = available.values();
    if (group) groups.set(member, group);
  }
  return groups;
}

/** Read published ballots and resolve dated group names for the selected positions. */
export async function readVoteRoster(
  vote: VoteKey,
  row: VoteRow,
  includeGroups: boolean,
  selector: Exclude<RosterSelector, 'none'>,
  signal: AbortSignal,
) {
  const camera = vote.chamber === 'camera';
  const [roster, groups, senateAttendance] = await Promise.all([
    voteSelect(
      vote.chamber,
      'DISTINCT ?member ?published ?reason ?first ?last ?label',
      `
      ${memberPattern(vote.chamber)} ${voteSet([vote])} ${memberNames(camera)}`,
      signal,
      'ORDER BY ?member ?published ?reason ?first ?last ?label',
    ),
    row.date ? voteGroups(vote, row.date, signal) : undefined,
    camera || selector !== 'all'
      ? undefined
      : voteSelect(
          vote.chamber,
          '?attendance (COUNT(DISTINCT ?member) AS ?count)',
          `?v ?attendance ?member . ${voteSet([vote])} FILTER(?attendance IN (osr:presente, osr:votante))`,
          signal,
          'GROUP BY ?attendance',
        ),
  ]);
  if (roster.rows.length >= 10_000) throw invalidVoteData(vote.chamber);
  const positions: RosterPosition[] = [];
  const totals = new Map<Position, number>();
  const groupTotals = new Map<
    string | undefined,
    { group: Group; totals: Map<Position, number> }
  >();
  const seen = new Set<string>();
  let unassigned = 0;
  let directionWithheld = false;
  for (const entry of roster.rows) {
    const uri = entry.member?.value;
    const position = positionFromRow(vote.chamber, entry);
    if (!uri || !position) throw invalidVoteData(vote.chamber);
    const member = matchMemberId(uri);
    if (!member || member.chamber !== vote.chamber) throw invalidVoteData(vote.chamber);
    const { key: member_id } = member;
    directionWithheld ||= position.position === 'voted_direction_withheld';
    if (typeof selector === 'object') {
      if ('member_id' in selector && member_id !== selector.member_id) continue;
      if ('position' in selector && position.position !== selector.position) continue;
    }
    const exactPosition = JSON.stringify([
      member_id,
      position.published_position,
      position.published_reason,
    ]);
    if (seen.has(exactPosition)) continue;
    seen.add(exactPosition);
    const name = nameFromRow(entry);
    const group = groups?.get(uri);
    if (!group) unassigned++;
    positions.push({ member_id, ...(name === undefined ? {} : { name }), ...position, ...group });
    totals.set(position.position, (totals.get(position.position) ?? 0) + 1);
    if (includeGroups) {
      const bucket = groupTotals.get(group?.group_id) ?? {
        group: group ?? {},
        totals: new Map<Position, number>(),
      };
      bucket.totals.set(position.position, (bucket.totals.get(position.position) ?? 0) + 1);
      groupTotals.set(group?.group_id, bucket);
    }
  }
  const notices: Notice[] = [];
  if (unassigned)
    notices.push({
      code: 'unassigned_vote_group',
      message: `${unassigned} published positions have no unambiguous group adhesion on the vote date.`,
      reference_topic: 'groups',
    });
  if (!camera)
    notices.push({
      code: 'senate_roster_coverage',
      message: 'The Senate’s published lists omit senators who were absent without leave.',
    });
  const withheld = totals.get('voted_direction_withheld') ?? 0;
  if (directionWithheld)
    notices.push({
      code: 'vote_direction_withheld',
      message: 'The Camera records participation for some members and withholds how they voted.',
      reference_topic: 'vote_positions',
    });
  const mismatches = [];
  if (selector === 'all' && !withheld) {
    for (const position of ['for', 'against', 'abstained'] as const) {
      const published = row.tally[position];
      const counted = totals.get(position) ?? 0;
      if (published !== undefined && published !== counted)
        mismatches.push(`${position}: ${published} published, ${counted} roster`);
    }
  }
  const attendance = new Map<string, number>();
  if (camera) {
    const voting = (totals.get('for') ?? 0) + (totals.get('against') ?? 0) + withheld;
    attendance.set('voting', voting);
    attendance.set('present', voting + (totals.get('abstained') ?? 0));
  } else {
    for (const entry of senateAttendance?.rows ?? []) {
      const count = Number(entry.count?.value);
      if (!Number.isSafeInteger(count) || count < 0) throw invalidVoteData(vote.chamber);
      attendance.set(
        entry.attendance?.value === 'http://dati.senato.it/osr/presente' ? 'present' : 'voting',
        count,
      );
    }
  }
  if (selector === 'all') {
    for (const field of ['present', 'voting'] as const) {
      const published = row.tally[field];
      const counted = attendance.get(field);
      if (published !== undefined && counted !== undefined && published !== counted)
        mismatches.push(`${field}: ${published} published, ${counted} roster`);
    }
  }
  if (mismatches.length)
    notices.push({
      code: 'vote_tally_discrepancy',
      message: `The published tally and published member positions differ (${mismatches.join('; ')}). The tally and roster reflect separate source fields.`,
    });
  return {
    positions,
    position_counts: counts(totals),
    notices,
    ...(includeGroups
      ? {
          group_breakdown: [...groupTotals.values()].map(({ group, totals: groupCounts }) => ({
            ...group,
            counts: counts(groupCounts),
          })),
        }
      : {}),
  };
}
