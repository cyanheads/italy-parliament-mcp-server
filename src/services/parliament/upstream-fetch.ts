/** @fileoverview HTTP transport for the two parliamentary data publishers. */
import { Agent, fetch as nodeFetch } from 'undici';

const dispatcher = process.versions.bun ? undefined : new Agent({ allowH2: false });

export type ParliamentRequest = {
  headers: Headers;
  signal: AbortSignal;
  credentials: 'omit';
  redirect: 'manual';
  method?: 'POST';
  body?: URLSearchParams;
};

/** Use the transport's own dispatcher so Node's HTTP/2 idle timer cannot terminate the server. */
export function fetchUpstream(endpoint: URL, init: ParliamentRequest) {
  if (!dispatcher) return fetch(endpoint, init);
  return nodeFetch(endpoint, { ...init, headers: [...init.headers], dispatcher });
}
