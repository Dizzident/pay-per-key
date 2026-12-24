/**
 * What reading Nostr through OHTTP costs (docs/TUBE.md, "Network privacy"):
 * one read (a video's comments) over a WebSocket, as before, and through the
 * OHTTP relay and the relay's gateway, as now; and one write (a comment).
 *
 * Latency is emulated with TCP proxies that hold every chunk for half the
 * round trip each way: --rtt between the viewer and what it talks to (the
 * Nostr relay, or the OHTTP relay), --hop between the OHTTP relay and the
 * gateway. The gateway sits beside the Nostr relay (its operator runs it), so
 * that hop is loopback.
 *
 * "cold": the first read of a page load (a new WebSocket; for OHTTP, the
 * gateway key's consistency check through the relay, then the read). "warm":
 * later reads (an open WebSocket; for OHTTP every read is a fresh message).
 *
 * Usage: tsx scripts/bench-nostr-ohttp.ts [--rtt 50] [--hop 25] [--runs 20]
 */
import { createServer, connect, type Server, type Socket } from 'node:net';
import { parseArgs } from 'node:util';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { ObliviousRelayPool, relayHttpUrl } from '../src/tube/nostr-ohttp.ts';

const { values: a } = parseArgs({ options: { rtt: { type: 'string', default: '50' }, hop: { type: 'string', default: '25' }, runs: { type: 'string', default: '20' } } });
const RTT = Number(a.rtt);
const HOP = Number(a.hop);
const RUNS = Number(a.runs);

/** A TCP proxy to 127.0.0.1:port that holds each chunk `oneWay` ms in each direction (in order). */
async function delayed(port: number, oneWay: number): Promise<{ port: number; server: Server }> {
  // (No Nagle: small chunks held back for an ACK would add 40 ms steps that are the proxy's, not the protocol's.)
  const server = createServer({ noDelay: true }, (c: Socket) => {
    const up = connect({ port, host: '127.0.0.1', noDelay: true });
    const pipe = (from: Socket, to: Socket) => {
      from.on('data', (d) => setTimeout(() => to.write(d), oneWay));
      from.on('end', () => setTimeout(() => to.end(), oneWay));
      from.on('error', () => to.destroy());
    };
    pipe(c, up);
    pipe(up, c);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as { port: number }).port, server };
}
const portOf = (url: string) => Number(new URL(url).port);
const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
const ms = (x: number) => `${x.toFixed(1)} ms`;

const nostr = await startRelay({ name: 'R' });
const sk = bytesToHex(generateSecretKey());
const address = `${KIND.video}:${'ab'.repeat(32)}:v`;
const seed = new RelayPool([nostr.url]);
for (let i = 0; i < 5; i++) await seed.publish(sign({ kind: KIND.comment, content: `comment ${i}`, tags: [['A', address]] }, sk));
seed.close();

const nostrProxy = await delayed(portOf(nostr.url), RTT / 2);
// The viewer reaches the Nostr relay at the proxied address, and the gateway serves the relay under that name.
const viewedRelay = `ws://127.0.0.1:${nostrProxy.port}`;
// It runs beside the relay, and reaches it over loopback.
const gw = await startNostrGateway({ relays: [viewedRelay], connectTo: { [viewedRelay]: nostr.url } });
const gwProxy = await delayed(portOf(gw.url), HOP / 2);
const gatewayUrl = `http://127.0.0.1:${gwProxy.port}/.well-known/ohttp-gateway`;
const pins = await gw.pins();
const relay = await startOhttpRelay();
const relayProxy = await delayed(portOf(relay.url), RTT / 2);

const filters = [{ kinds: [KIND.comment], '#A': [address], limit: 200 }];
const rows: [string, string, string][] = [];

/**
 * `session` gives a pool maker for one run: pools from one maker share the
 * run's connection or OHTTP client (warm). The write is timed on a pool that
 * has read nothing, so through OHTTP it goes at once: its request's round
 * trip. In the app a post goes with the page's next poll or read instead.
 */
async function measure(label: string, session: () => () => RelayPool) {
  const cold: number[] = [];
  const warm: number[] = [];
  const post: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const make = session();
    const pool = make();
    let t = performance.now();
    const r = await pool.query(filters);
    cold.push(performance.now() - t);
    if (r.events.length < 5) throw new Error(`${label}: ${r.events.length} events (${[...r.errors.values()].join('; ')})`);
    t = performance.now();
    await pool.query(filters);
    warm.push(performance.now() - t);
    const poster = make();
    const ev: NostrEvent = sign({ kind: KIND.comment, content: `bench ${label} ${i}`, tags: [['A', address]] }, sk);
    t = performance.now();
    const ok = [...(await poster.publish(ev)).values()][0];
    post.push(performance.now() - t);
    if (!ok?.ok) throw new Error(`${label}: publish refused (${ok?.message})`);
    if (poster !== pool) poster.close();
    pool.close();
  }
  rows.push([label, `${ms(median(cold))} / ${ms(median(warm))}`, ms(median(post))]);
}

await measure('WebSocket (before)', () => {
  const pool = new RelayPool([viewedRelay]);
  return () => pool;
});
const relayUrl = `http://127.0.0.1:${relayProxy.port}`;
await measure('OHTTP (now)', () => {
  const client = new OhttpClient({ relay: relayUrl, gateways: { [new URL(relayHttpUrl(viewedRelay)).origin]: gatewayUrl }, keys: { [gatewayUrl]: pins }, check: 'first' });
  return () => new ObliviousRelayPool([viewedRelay], { fetch: (u, i) => client.fetch(u, i) });
});

console.log(`\nNostr read (a video's comments) and write (a comment), viewer RTT ${RTT} ms, relay-to-gateway RTT ${HOP} ms, median of ${RUNS}:`);
console.log('| path | read, cold / warm | write (its request; through OHTTP it goes with the next poll or read) |\n|---|---|---|');
for (const r of rows) console.log(`| ${r.join(' | ')} |`);
for (const s of [gwProxy.server, relayProxy.server, nostrProxy.server]) s.close();
await gw.close();
await relay.close();
await nostr.close();
process.exit(0);
