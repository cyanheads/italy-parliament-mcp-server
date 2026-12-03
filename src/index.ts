#!/usr/bin/env node
/**
 * @fileoverview MCP access to the linked open data of Italy’s two parliamentary chambers.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getBillTool } from './mcp-server/tools/definitions/get-bill.tool.js';
import { getMemberTool } from './mcp-server/tools/definitions/get-member.tool.js';
import { getVoteTool } from './mcp-server/tools/definitions/get-vote.tool.js';
import { listReferenceTool } from './mcp-server/tools/definitions/list-reference.tool.js';
import { querySparqlTool } from './mcp-server/tools/definitions/query-sparql.tool.js';
import { searchBillsTool } from './mcp-server/tools/definitions/search-bills.tool.js';
import { searchDebatesTool } from './mcp-server/tools/definitions/search-debates.tool.js';
import { searchMembersTool } from './mcp-server/tools/definitions/search-members.tool.js';
import { searchQuestionsTool } from './mcp-server/tools/definitions/search-questions.tool.js';
import { searchVotesTool } from './mcp-server/tools/definitions/search-votes.tool.js';

await createApp({
  name: 'italy-parliament-mcp-server',
  title: 'italy-parliament-mcp-server',
  sessionMode: 'stateless',
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions:
    'Search the Camera dei deputati and Senato della Repubblica with Italian terms. Pass returned chamber-qualified keys to the corresponding lookup, and follow next_cursor with the same filters. Electronic votes begin with legislature 13. Debate records link to proceedings. Check notices for source coverage and use itparl_list_reference for identifiers, vocabularies and supported query syntax.',
  tools: [
    searchBillsTool,
    getBillTool,
    searchVotesTool,
    getVoteTool,
    searchMembersTool,
    getMemberTool,
    searchQuestionsTool,
    searchDebatesTool,
    querySparqlTool,
    listReferenceTool,
  ],
});
