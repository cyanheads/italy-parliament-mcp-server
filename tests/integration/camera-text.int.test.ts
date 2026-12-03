/** @fileoverview Camera display text and official identifiers on both MCP surfaces. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import {
  camera,
  expectParity,
  installSparqlFixture,
  literal,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['plain', 'Città & scuola', 'Città & scuola', 3511],
  [
    'encoded',
    '  maternit&agrave; e l&amp;#39;infanzia &#65533; &missing;  ',
    "maternità e l'infanzia � &missing;",
    3512,
  ],
])(
  'reads a %s Camera title and retains the publisher URL',
  async (_name, sourceTitle, title, number) => {
    const root = uri(`${camera}attocamera.rdf/ac12_${number}`);
    const page = 'https://documenti.camera.it/atto?lang=it&amp;term=12';
    installSparqlFixture((query) =>
      query.includes('SELECT DISTINCT ?root ?date')
        ? [{ root, date: literal('1995-12-30') }]
        : [{ root, title: literal(String(sourceTitle)), page: uri(page) }],
    );
    const result = expectParity(
      await runToolContract(searchBillsTool, { legislature: 12, query: String(number), limit: 1 }),
    );
    expect(result.items).toMatchObject([{ title, records: [{ page_url: page }] }]);
  },
);
