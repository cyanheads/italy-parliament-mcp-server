/** Observe the ClientHello on loopback without trusting a test certificate. */
import { once } from 'node:events';
import { createServer } from 'node:tls';
import { fetchUpstream } from '../../src/services/parliament/upstream-fetch.ts';

const offers = [];
const server = createServer({
  ALPNCallback({ protocols }) {
    offers.push(protocols);
    return;
  },
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `https://127.0.0.1:${server.address().port}`;
const caller = new AbortController();
server.once('tlsClientError', () => caller.abort());
try {
  await fetchUpstream(new URL(origin), {
    headers: new Headers(),
    signal: caller.signal,
    credentials: 'omit',
    redirect: 'manual',
  });
} catch (error) {
  if (!caller.signal.aborted) throw error;
} finally {
  await new Promise((resolve) => server.close(resolve));
}
process.stdout.write(JSON.stringify(offers));
