/** @fileoverview Render complete source data and clickable published links for text clients. */

import { markdownLink } from '@cyanheads/mcp-ts-core/utils';

function collectLinks(value: unknown, links: Set<string>) {
  if (typeof value === 'string') {
    if (/^https?:\/\/[^\s]+$/iu.test(value) && URL.canParse(value)) links.add(value);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectLinks(entry, links);
  }
}

/** Fence the full JSON envelope so publisher text remains inert and machine-readable. */
export function formatResult(value: unknown): { type: 'text'; text: string }[] {
  const links = new Set<string>();
  collectLinks(value, links);
  const json = JSON.stringify(value, null, 2);
  const linked = [...links].map((url) => `- ${markdownLink(url, url)}`).join('\n');
  return [
    {
      type: 'text',
      text: `Source data\n\n\`\`\`json\n${json}\n\`\`\`${linked ? `\n\n${linked}` : ''}`,
    },
  ];
}
