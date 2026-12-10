/** @fileoverview Hydrate published member biographies and independent membership timelines. */

import { z } from 'zod';
import { cameraWhere } from './camera-sparql.js';
import { cameraText } from './camera-text.js';
import {
  cameraLegislatureBase,
  cameraLegislatureUri,
  isoDate,
  type Legislature,
  legislatureSchema,
  type MemberId,
  organizationName,
} from './identifiers.js';
import {
  cameraDeputy,
  type MemberIds,
  memberRows,
  memberValues,
  resolveMemberIds,
  senateMandate,
  senateMemberRows,
  senateMembers,
} from './member-crosswalk.js';
import {
  type Chamber,
  encodePublishedLinkSpaces,
  type SelectResult,
  senateFallbackReason,
} from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

type Row = SelectResult['rows'][number];
const url = z
  .string()
  .refine((value) => /^https?:$/u.test(URL.parse(value)?.protocol ?? ''))
  .describe('Published HTTP or HTTPS URL.');
const dates = {
  start_on: z.iso.date().optional().describe('Published start date.'),
  end_on: z.iso.date().optional().describe('Published end date.'),
};

export const memberIdentitySchema = z.strictObject({
  member_id: z.string().describe('Canonical member ID.'),
  alternate_member_id: z.string().optional().describe('Verified ID in the other chamber.'),
  name: z.string().describe('Published member name.'),
  photo_url: url.optional().describe('Official member photo.'),
});
const mandateSchema = z
  .strictObject({
    chamber: z.enum(['camera', 'senato']).describe('Mandate chamber.'),
    legislature: legislatureSchema.describe('Published legislature.'),
    key: z.string().describe('Stable mandate URI.'),
    ...dates,
    constituency: z.string().optional().describe('Published constituency.'),
    region: z.string().optional().describe('Published election region.'),
    election_type: z.string().optional().describe('Published election or mandate type.'),
    end_reason: z.string().optional().describe('Published reason the mandate ended.'),
  })
  .describe('A parliamentary mandate held by the member.');
export const membershipSchema = z
  .strictObject({
    chamber: z.enum(['camera', 'senato']).describe('Organization chamber.'),
    legislature: legislatureSchema.describe('Published legislature.'),
    key: z.string().describe('Chamber-qualified organization key.'),
    name: z
      .string()
      .describe(
        'Organization name in force over the row dates. A Senate organization renamed during the membership has one row per name.',
      ),
    role: z.string().optional().describe('Published membership role.'),
    ...dates,
  })
  .describe('A dated membership in a parliamentary organization.');
const governmentPostSchema = z
  .strictObject({
    key: z.string().describe('Government URI.'),
    legislature: legislatureSchema.optional().describe('Published legislature.'),
    role: z.string().optional().describe('Published government role.'),
    ...dates,
  })
  .describe('A published government appointment.');
export const memberProfileSchema = memberIdentitySchema.extend({
  birth_date: z.iso.date().optional().describe('Published birth date.'),
  birth_place: z.string().optional().describe('Published birthplace.'),
  gender: z.string().optional().describe('Published gender value.'),
  education: z.string().optional().describe('Separately identified education.'),
  profession: z.string().optional().describe('Separately identified profession.'),
  description: z.string().optional().describe('Published biographical description.'),
  official_pages: z.array(url).describe('Published member and linked-data pages.'),
  mandates: z.array(mandateSchema).describe('Published mandates in both chambers.'),
  group_adhesions: z.array(membershipSchema).describe('Published group memberships.'),
  committee_memberships: z.array(membershipSchema).describe('Published committee memberships.'),
  government_posts: z
    .array(governmentPostSchema)
    .optional()
    .describe('Government posts from the Camera.'),
});
export type MemberProfile = z.infer<typeof memberProfileSchema>;
type Mandate = z.infer<typeof mandateSchema>;
type Membership = z.infer<typeof membershipSchema>;

const surname = { camera: 'foaf:surname', senato: 'foaf:lastName' } as const;
export function memberNamePattern(chamber: Chamber): string {
  return `?person foaf:firstName ?given; ${surname[chamber]} ?surname .`;
}
export function termSelector(chamber: Chamber, term: Legislature): string {
  if (chamber === 'camera') return `<${cameraLegislatureUri(term)}>`;
  return String(term === 'consulta_nazionale' ? -2 : term === 'costituente' ? -1 : term);
}
function parseTerm(value: string | undefined): Legislature | undefined {
  if (!value) return;
  const slug = value.replace(cameraLegislatureBase, '');
  const kingdom = /^regno_0*(\d+)$/u.exec(slug);
  const republic = /^(?:repubblica_)?(\d+)$/u.exec(slug);
  return legislatureSchema.safeParse(
    kingdom
      ? `k${kingdom[1]}`
      : republic
        ? Number(republic[1])
        : slug === '-1'
          ? 'costituente'
          : slug === '-2'
            ? 'consulta_nazionale'
            : slug,
  ).data;
}
function interval(row: Row) {
  const start_on = isoDate(row.start?.value);
  const end_on = isoDate(row.end?.value);
  return { ...(start_on && { start_on }), ...(end_on && { end_on }) };
}
function pages(rows: Row[]): string[] {
  return [
    ...new Set(
      rows.flatMap((row) => {
        const page = url.safeParse(row.page?.value).data;
        return page ? [encodePublishedLinkSpaces(page)] : [];
      }),
    ),
  ];
}

const cameraMandateDates = `${cameraDeputy}
  OPTIONAL { ?mandate ocd:startDate ?start }
  OPTIONAL { ?mandate ocd:endDate ?end }`;
const cameraMandateDetails = `${cameraMandateDates}
  OPTIONAL { ?mandate ocd:motivoTermine ?reason }
  OPTIONAL { ?mandate ocd:rif_elezione ?election .
    OPTIONAL { ?election dc:coverage ?constituency }
    OPTIONAL { ?election ocd:collegio ?district }
    OPTIONAL { ?election ocd:tipoElezione ?electionType }
  }
  OPTIONAL { ?deputy dcterms:isReferencedBy ?page }`;
const senateMandateDates = `${senateMandate} OPTIONAL { ?mandate osr:inizio ?start } OPTIONAL { ?mandate osr:fine ?end }`;
const senateMandateDetails = `${senateMandateDates} OPTIONAL { ?mandate osr:tipoFineMandato ?reason } OPTIONAL { ?mandate osr:tipoElezione ?elected } OPTIONAL { ?mandate osr:tipoMandato ?electionType } OPTIONAL { ?mandate osr:regioneElezione ?region } OPTIONAL { ?mandate osr:collegioElezione ?constituency }`;

const publishedTerms = {
  camera: {
    bio: `OPTIONAL { ?person bio:Birth ?birth . OPTIONAL { ?birth bio:date ?born } OPTIONAL { ?birth ocd:rif_luogo ?placeNode . ?placeNode rdfs:label ?place } }
      OPTIONAL { ?person dc:description ?description }`,
    group: `${cameraDeputy} ?deputy ocd:aderisce ?membership . ?membership ocd:rif_gruppoParlamentare ?org .
      OPTIONAL { ?org dc:title ?name } OPTIONAL { ?membership rdfs:label ?label }
      OPTIONAL { ?membership ocd:startDate ?start } OPTIONAL { ?membership ocd:endDate ?end }
      OPTIONAL { ?membership dc:type ?role }`,
    committee: `${cameraDeputy} ?deputy ocd:membro ?membership . ?membership ocd:rif_organo ?org .
      OPTIONAL { ?org dc:title ?name } OPTIONAL { ?membership rdfs:label ?label }
      OPTIONAL { ?membership ocd:startDate ?start } OPTIONAL { ?membership ocd:endDate ?end }
      OPTIONAL { ?membership dc:type ?role }`,
  },
  senato: {
    bio: 'OPTIONAL { ?person osr:dataNascita ?born } OPTIONAL { ?person osr:cittaNascita ?place } OPTIONAL { ?person osr:professione ?occupation . ?occupation rdfs:label ?profession }',
    group:
      '?person ocd:aderisce ?membership . ?membership osr:gruppo ?org . OPTIONAL { ?membership osr:legislatura ?term } OPTIONAL { ?membership osr:inizio ?start } OPTIONAL { ?membership osr:fine ?end } OPTIONAL { ?membership rdfs:label ?label }',
    committee:
      '?person osr:afferisce ?membership . ?membership osr:commissione ?org . OPTIONAL { ?membership osr:legislatura ?term } OPTIONAL { ?membership osr:inizio ?start } OPTIONAL { ?membership osr:fine ?end } OPTIONAL { ?membership osr:carica ?role } OPTIONAL { ?membership rdfs:label ?label }',
  },
};

function senateTitles(activeOn?: string): string {
  if (activeOn) {
    const day = rdfLiteral(activeOn);
    return `OPTIONAL { ?org osr:denominazione ?denomination . ?denomination osr:titolo ?name; osr:inizio ?nameStart . OPTIONAL { ?denomination osr:fine ?nameEnd } FILTER(STR(?nameStart) <= ${day} && (!BOUND(?nameEnd) || STR(?nameEnd) = "" || STR(?nameEnd) >= ${day})) }`;
  }
  return 'OPTIONAL { ?org osr:denominazione ?denomination . ?denomination osr:titolo ?name . OPTIONAL { ?denomination osr:inizio ?nameStart } OPTIONAL { ?denomination osr:fine ?nameEnd } FILTER((!BOUND(?start) || !BOUND(?nameEnd) || STR(?nameEnd) >= STR(?start)) && (!BOUND(?end) || !BOUND(?nameStart) || STR(?nameStart) <= STR(?end))) }';
}

const government = `?post a ocd:membroGoverno; ocd:rif_persona ?person; ocd:rif_governo ?org .
  OPTIONAL { ?post ocd:incaricoGovernativo ?role } OPTIONAL { ?post rdfs:label ?label }
  OPTIONAL { ?post ocd:rif_leg ?term } OPTIONAL { ?post ocd:startDate ?start } OPTIONAL { ?post ocd:endDate ?end }`;
const governmentLabelDateSuffix = / \(\d{2}\.\d{2}\.\d{4}(?:-\d{2}\.\d{2}\.\d{4})?\)$/u;

/** Resolve a Camera government appointment role, falling back to its dated rdfs:label. */
export function governmentRole(
  role: string | undefined,
  label: string | undefined,
): string | undefined {
  if (role) return role;
  if (!label) return undefined;
  const stripped = cameraText(label).replace(governmentLabelDateSuffix, '').trim();
  return stripped || undefined;
}

function selectPeople(
  chamber: Chamber,
  ids: readonly MemberId[],
  fields: string,
  body: string,
  signal: AbortSignal,
) {
  if (chamber === 'senato') {
    return senateMemberRows(
      ids,
      (batch) =>
        `SELECT DISTINCT ?person ${fields} WHERE { ${senateMembers(batch)} ${body} } ORDER BY ?person ${fields}`,
      signal,
    );
  }
  return memberRows(
    chamber,
    `SELECT DISTINCT ?person ${fields} ${cameraWhere(`VALUES ?person { ${memberValues(ids)} } ${body}`)} ORDER BY ?person ${fields}`,
    signal,
  );
}

function dedupe<T>(rows: T[]): T[] {
  return [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
}

/** A name an organization carried, with the dates its row covers. */
interface NamePeriod {
  end: string | undefined;
  name: string;
  start: string | undefined;
}

/** Rows of one adhesion share its organization, legislature, role, and dates. */
function adhesionKey(row: Row): string {
  return JSON.stringify([
    row.org?.value,
    row.term?.value,
    row.role?.value,
    row.start?.value,
    row.end?.value,
  ]);
}

/**
 * Split an adhesion at its organization's renames: one row per name in force, in published start
 * order, with consecutive periods under one title merged. The first row keeps the adhesion's start
 * and the last its end; at each rename the outgoing row ends on its name's published end and the
 * next starts on its name's published start.
 */
function renamePeriods(
  start: string | undefined,
  end: string | undefined,
  names: readonly (NamePeriod & { start: string })[],
): NamePeriod[] {
  const periods: NamePeriod[] = [];
  const ordered = names.toSorted(
    (a, b) =>
      a.start.localeCompare(b.start) ||
      (a.end ?? '9999-12-31').localeCompare(b.end ?? '9999-12-31') ||
      a.name.localeCompare(b.name),
  );
  for (const { name, start: from, end: to } of ordered) {
    const previous = periods.at(-1);
    if (previous?.name !== name) periods.push({ name, start: from, end: to });
    // A repeated title extends the period it continues; an open end stays open.
    else if (previous.end && (!to || to > previous.end)) previous.end = to;
  }
  return periods.map((period, index) => ({
    name: period.name,
    start: index === 0 ? start : period.start,
    end: index === periods.length - 1 ? end : period.end,
  }));
}

function memberships(chamber: Chamber, rows: Row[], mandates: Mandate[]): Membership[] {
  // Senate names carry their own dates; an undated name (Camera titles, labels) spans its row.
  const renames = Map.groupBy(
    rows.flatMap((row) => {
      const name = row.name?.value;
      const start = isoDate(row.nameStart?.value);
      if (!name || !start) return [];
      const end = isoDate(row.nameEnd?.value);
      return [{ adhesion: adhesionKey(row), name: organizationName(chamber, name), start, end }];
    }),
    ({ adhesion }) => adhesion,
  );
  return dedupe(
    rows.flatMap((row) => {
      const org = row.org?.value;
      const name = row.name?.value ?? row.label?.value;
      if (!org || !name || row.org?.type !== 'uri') return [];
      const { start_on, end_on } = interval(row);
      const term = parseTerm(row.term?.value);
      const related = mandates.filter(
        (mandate) =>
          mandate.chamber === chamber &&
          (!start_on || !mandate.end_on || mandate.end_on >= start_on) &&
          (!end_on || !mandate.start_on || mandate.start_on <= end_on),
      );
      const terms =
        term === undefined ? [...new Set(related.map(({ legislature }) => legislature))] : [term];
      const role = row.role?.value;
      // Every dated row of an adhesion yields the same periods; dedupe keeps the first set.
      const named = isoDate(row.nameStart?.value) && renames.get(adhesionKey(row));
      const periods = named
        ? renamePeriods(start_on, end_on, named)
        : [{ name: organizationName(chamber, name), start: start_on, end: end_on }];
      return terms.flatMap((legislature) =>
        periods.map((period) => ({
          chamber,
          legislature,
          key: `${chamber}:${org.slice(org.lastIndexOf('/') + 1)}`,
          name: period.name,
          ...(role && { role }),
          ...(period.start && { start_on: period.start }),
          ...(period.end && { end_on: period.end }),
        })),
      );
    }),
  );
}

/** Batch distinct timelines. Search requests skip the detailed-only collections. */
export async function memberProfiles(
  chamber: Chamber,
  ids: readonly MemberId[],
  detail: boolean,
  signal: AbortSignal,
  activeOn?: string,
) {
  const profiles = new Map<string, MemberProfile>();
  if (!ids.length) return profiles;
  const terms = publishedTerms[chamber];
  const bio = `${memberNamePattern(chamber)} OPTIONAL { ?person foaf:depiction ?photo }`;
  const bioDetails = `OPTIONAL { ?person foaf:gender ?gender } OPTIONAL { ?person foaf:homepage ?page } ${terms.bio}`;
  const mandateFields = '?mandate ?term ?start ?end';
  const mandateDates = chamber === 'camera' ? cameraMandateDates : senateMandateDates;
  const mandateDetails = chamber === 'camera' ? cameraMandateDetails : senateMandateDetails;
  // Senate organization names carry their own dates, which split a renamed membership.
  const fields =
    chamber === 'senato'
      ? '?org ?term ?name ?label ?role ?start ?end ?nameStart ?nameEnd'
      : '?org ?term ?name ?label ?role ?start ?end';
  const groupFields =
    chamber === 'senato' && !detail ? '?org ?term ?name ?label ?start ?end' : fields;
  const groupRole =
    chamber === 'senato' && detail ? 'OPTIONAL { ?membership osr:carica ?role }' : '';
  const groupTitles = chamber === 'senato' ? senateTitles(detail ? undefined : activeOn) : '';
  const [identities, mandates, groups, committees, governmentPosts] = await Promise.all([
    selectPeople(
      chamber,
      ids,
      detail
        ? '?given ?surname ?photo ?gender ?page ?born ?place ?description ?profession'
        : '?given ?surname ?photo',
      detail ? `${bio} ${bioDetails}` : bio,
      signal,
    ),
    selectPeople(
      chamber,
      ids,
      detail
        ? `${mandateFields} ?reason ?constituency ?district ?region ?electionType ?elected ?page`
        : mandateFields,
      detail ? mandateDetails : mandateDates,
      signal,
    ),
    selectPeople(
      chamber,
      ids,
      groupFields,
      [terms.group, groupRole, groupTitles].filter(Boolean).join(' '),
      signal,
    ),
    detail
      ? selectPeople(
          chamber,
          ids,
          fields,
          [terms.committee, chamber === 'senato' ? senateTitles() : ''].filter(Boolean).join(' '),
          signal,
        )
      : [],
    detail && chamber === 'camera'
      ? selectPeople(chamber, ids, '?org ?term ?role ?label ?start ?end', government, signal)
      : [],
  ]);
  for (const id of ids) {
    const belongs = (row: Row) => row.person?.value === id.uri;
    const bios = identities.filter(belongs);
    const identity = bios[0];
    if (!identity?.given || !identity.surname) continue;
    const ownMandates = mandates.filter(belongs);
    const mandateRecords = dedupe(
      ownMandates.flatMap((row): Mandate[] => {
        const legislature = parseTerm(row.term?.value);
        const key = row.mandate?.value;
        if (legislature === undefined || !key || row.mandate?.type !== 'uri') return [];
        const constituency = row.constituency?.value || row.district?.value;
        const region = row.region?.value;
        const election_type = row.elected?.value || row.electionType?.value;
        const end_reason = row.reason?.value;
        return [
          {
            chamber,
            legislature,
            key,
            ...interval(row),
            ...(constituency && { constituency }),
            ...(region && { region }),
            ...(election_type && { election_type }),
            ...(end_reason && { end_reason }),
          },
        ];
      }),
    );
    const photo = url.safeParse(identity.photo?.value).data;
    const photo_url = photo && encodePublishedLinkSpaces(photo);
    const birth_date = isoDate(identity.born?.value);
    const birth_place = identity.place?.value;
    const publishedDescription = identity.description?.value;
    const description =
      chamber === 'camera' && publishedDescription
        ? cameraText(publishedDescription)
        : publishedDescription;
    const split =
      description &&
      /^(?<education>(?:Diplom[ai]|Laurea)\b[^;]+);\s*(?<profession>[^;]+)$/iu.exec(description)
        ?.groups;
    const education = split ? split.education : undefined;
    const profession = identity.profession?.value || (split ? split.profession : undefined);
    const gender = identity.gender?.value;
    profiles.set(id.key, {
      member_id: id.key,
      name: `${identity.given.value} ${identity.surname.value}`,
      ...(photo_url && { photo_url }),
      ...(birth_date && { birth_date }),
      ...(birth_place && { birth_place }),
      ...(gender && { gender }),
      ...(education && { education }),
      ...(profession && { profession }),
      ...(description && { description }),
      official_pages: [
        ...new Set([id.uri.replace(/^http:/u, 'https:'), ...pages(bios), ...pages(ownMandates)]),
      ],
      mandates: mandateRecords,
      group_adhesions: memberships(chamber, groups.filter(belongs), mandateRecords),
      committee_memberships: memberships(chamber, committees.filter(belongs), mandateRecords),
      ...(detail &&
        chamber === 'camera' && {
          government_posts: dedupe(
            governmentPosts.filter(belongs).flatMap((row) => {
              const key = row.org?.value;
              if (!key || row.org?.type !== 'uri') return [];
              const legislature = parseTerm(row.term?.value);
              const role = governmentRole(row.role?.value, row.label?.value);
              return [
                {
                  key,
                  ...interval(row),
                  ...(legislature !== undefined && { legislature }),
                  ...(role && { role }),
                },
              ];
            }),
          ),
        }),
    });
  }
  return profiles;
}

async function combineMemberProfiles(
  ids: MemberIds,
  signal: AbortSignal,
): Promise<MemberProfile | null> {
  const entries = await Promise.all(
    [ids.camera, ids.senato].map(async (id) =>
      id ? (await memberProfiles(id.chamber, [id], true, signal)).get(id.key) : undefined,
    ),
  );
  const requested = entries[ids.requested.chamber === 'camera' ? 0 : 1];
  if (!requested) return null;
  const camera = entries[0];
  const senato = entries[1];
  if (!camera || !senato) return requested;
  const combined = { ...senato, ...camera };
  return {
    ...combined,
    member_id: camera.member_id,
    alternate_member_id: senato.member_id,
    official_pages: [...new Set([...camera.official_pages, ...senato.official_pages])],
    mandates: [...camera.mandates, ...senato.mandates],
    group_adhesions: [...camera.group_adhesions, ...senato.group_adhesions],
    committee_memberships: [...camera.committee_memberships, ...senato.committee_memberships],
  };
}

/** Retain the requested Camera profile if the optional Senate lookup is unavailable. */
export async function getMemberProfile(requested: MemberId, signal: AbortSignal) {
  try {
    const ids = await resolveMemberIds(requested, signal);
    return { ids, profile: await combineMemberProfiles(ids, signal) };
  } catch (error) {
    const reason = senateFallbackReason(error, signal);
    if (requested.chamber !== 'camera' || !reason) throw error;
    const ids: MemberIds = {
      requested,
      camera: requested,
      notices: [
        {
          code: 'incomplete_member_crosswalk',
          message: `The Senate source could not verify alternate identities and cross-chamber history (${reason}). The result shows the Camera record.`,
          reference_topic: 'identifiers',
        },
      ],
    };
    return { ids, profile: await combineMemberProfiles(ids, signal) };
  }
}
