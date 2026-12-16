/** @fileoverview Blank-filter diagnostics across Parliament search tool contracts. */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import { searchDebatesTool } from '@/mcp-server/tools/definitions/search-debates.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import { searchQuestionsTool } from '@/mcp-server/tools/definitions/search-questions.tool.js';
import { searchVotesTool } from '@/mcp-server/tools/definitions/search-votes.tool.js';
import { noticeSchema } from '@/services/parliament/pagination.js';
import {
  camera,
  continuation,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

const cases = [
  {
    tool: searchBillsTool,
    filters: { legislature: 11, query: 'bilancio' },
    blanks: { date_from: '', date_to: '', member_id: ' ', status: '\t' },
  },
  {
    tool: searchVotesTool,
    filters: { legislature: 12 },
    blanks: { bill_key: ' ', date_from: '', date_to: '', member_id: ' ', outcome: '' },
  },
  {
    tool: searchDebatesTool,
    filters: { chamber: 'camera', legislature: 12 },
    blanks: { bill_key: ' ', query: '  ', sitting_key: '\t', speaker_id: '' },
  },
  {
    tool: searchMembersTool,
    filters: { chamber: 'camera', legislature: 14 },
    blanks: { cursor: ' ', group_id: ' ', query: '\t' },
  },
  {
    tool: searchQuestionsTool,
    filters: { legislature: 19, date_from: '2026-12-03' },
    blanks: { addressee: '   ', member_id: ' ', number: '\t', type: '' },
  },
] as const;

it.each(cases)(
  'gives the same effective result when blank filters are omitted for $tool.name',
  async ({ tool, filters, blanks }) => {
    installSparqlFixture((query) =>
      query.includes('SELECT ?term')
        ? [{ term: uri(`${camera}legislatura.rdf/repubblica_19`) }]
        : [],
    );
    const omitted = expectParity(await runToolContract(tool, filters));
    const supplied = expectParity(await runToolContract(tool, { ...filters, ...blanks }));
    expect(supplied).toEqual({
      ...omitted,
      notices: [
        ...noticeSchema.array().parse(omitted.notices),
        {
          code: 'blank_filter_ignored',
          message: `Ignored blank filters: ${Object.keys(blanks).join(', ')}.`,
        },
      ],
    });
  },
);

it.each([searchBillsTool, searchVotesTool, searchDebatesTool, searchQuestionsTool])(
  'rejects whitespace-only ISO dates for $name',
  async (tool) => {
    const requests = installSparqlFixture(() => []);
    const result = await runToolContract(tool, { date_to: '  ' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(resultText(result)).toContain('date_to');
    expect(requests).toHaveLength(0);
  },
);

it.each(['', '   '])(
  'returns page 1 and names a blank itparl_search_members cursor %j in the notice (#59)',
  async (cursor) => {
    const people = [
      { person: `${camera}persona.rdf/p590001`, surname: 'Bianchi' },
      { person: `${camera}persona.rdf/p590002`, surname: 'Rossi' },
    ];
    installSparqlFixture((query) => {
      if (query.includes('SELECT DISTINCT ?person ?last'))
        return people
          .filter(({ surname }) => surname === 'Rossi' || !query.includes('"bianchi"'))
          .map(({ person, surname }) => ({
            person: uri(person),
            last: literal(surname.toLowerCase()),
            first: literal('ada'),
            uri: literal(person),
          }));
      return people
        .filter(({ person }) => query.includes(`<${person}>`) && query.includes('?given ?surname'))
        .map(({ person, surname }) => ({
          person: uri(person),
          given: literal('Ada'),
          surname: literal(surname),
        }));
    });
    const filters = { chamber: 'camera', legislature: 15, limit: 1 } as const;
    const omitted = expectParity(await runToolContract(searchMembersTool, filters));
    const supplied = expectParity(await runToolContract(searchMembersTool, { ...filters, cursor }));
    const blankNotice = {
      code: 'blank_filter_ignored',
      message: 'Ignored blank filters: cursor.',
    };
    expect(omitted.items).toMatchObject([{ member_id: 'camera:590001' }]);
    expect(omitted.notices).not.toContainEqual(blankNotice);
    expect(supplied).toEqual({
      ...omitted,
      notices: [...noticeSchema.array().parse(omitted.notices), blankNotice],
    });

    // A valid cursor still pages, padded or not, with no notice about it.
    const next = continuation(omitted);
    const second = expectParity(
      await runToolContract(searchMembersTool, { ...filters, cursor: next }),
    );
    expect(
      expectParity(await runToolContract(searchMembersTool, { ...filters, cursor: ` ${next} ` })),
    ).toEqual(second);
    expect(second.items).toMatchObject([{ member_id: 'camera:590002' }]);
    expect(second.notices).not.toContainEqual(
      expect.objectContaining({ code: 'blank_filter_ignored' }),
    );
  },
);

it('rejects a malformed itparl_search_members cursor before any request', async () => {
  const requests = installSparqlFixture(() => []);
  const result = await runToolContract(searchMembersTool, { cursor: 'not-a-cursor' });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
  });
  expect(requests).toHaveLength(0);
});
