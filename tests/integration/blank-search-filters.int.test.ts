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
  expectParity,
  installSparqlFixture,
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
    blanks: { group_id: ' ', query: '\t' },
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
