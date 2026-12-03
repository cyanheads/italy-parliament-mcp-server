/** @fileoverview Render complete source data and clickable published links for text clients. */

import { markdownLink } from '@cyanheads/mcp-ts-core/utils';

function collectLinks(value: unknown, links: Map<string, string>, field: string) {
  if (typeof value === 'string') {
    if (!links.has(value) && /^https?:\/\/[^\s]+$/iu.test(value)) {
      const url = URL.parse(value);
      if (url)
        links.set(value, `${field.replaceAll('_', ' ')} ${links.size + 1} · ${url.hostname}`);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) collectLinks(entry, links, field);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      collectLinks(entry, links, key === 'url' || key === 'value' ? field : key);
    }
  }
}

/** Fence the full JSON envelope so publisher text remains inert and machine-readable. */
export function formatResult(value: unknown): { type: 'text'; text: string }[] {
  const links = new Map<string, string>();
  collectLinks(value, links, 'link');
  const json = JSON.stringify(value, null, 2);
  const linked = [...links].map(([url, label]) => `- ${markdownLink(label, url)}`).join('\n');
  return [
    {
      type: 'text',
      text: `Source data\n\n\`\`\`json\n${json}\n\`\`\`${linked ? `\n\n${linked}` : ''}`,
    },
  ];
}
