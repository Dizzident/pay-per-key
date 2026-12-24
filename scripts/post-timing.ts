/**
 * How well the OHTTP relay can tell, by timing, which device posted a public
 * note (review-dec finding 4; test/review-dec-nostr.test.ts has the
 * assertion). A crowd of devices and "me" keep a video's page open (seed
 * offers polled every POLL ms, each from its own page's start); "me" posts a
 * wanted note now and then. The OHTTP relay sees every request towards the
 * Nostr gateway (address, size, time) and, reading the Nostr relay like
 * anyone, when each note appears. Two guesses:
 *
 *   last:   the address of the last request before the note appeared (the
 *           review's adversary);
 *   window: knowing the hold range [lo, hi], the address with the most
 *           requests in [appeared - hi, appeared - lo] (ties at random): the
 *           best guess when every device's requests look alike.
 *
 * Each is also made at random times when no note appeared (the control): if
 * a note's timing tells nothing of its poster, a guess names "me" as often
 * there as at the notes. (With the poster fixed, the last-request guess names
 * me as often as my poll phase leaves me last before a random moment: about
 * 1 in 7 on average, but anywhere from a few percent to a half in a given
 * run, as the devices' phases fall.)
 *
 * Variants: `held` (as shipped: the post goes with the next poll, and the
 * gateway holds it a random 1-8 poll intervals), and `no hold` (the post still
 * goes with a poll, so it is delayed on the device by up to one interval,
 * but the gateway sends it on at once: what a delay on the device alone buys).
 *
 *   npx tsx scripts/post-timing.ts [trials=30] [crowd=6] [poll ms=300]
 */
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, sign, wantTemplate } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { holdRange, relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const TRIALS = Number(process.argv[2] ?? 30);
const CROWD = Array.from({ length: Number(process.argv[3] ?? 6) }, (_, i) => `127.0.0.${6 + i}`);
const POLL = Number(process.argv[4] ?? 300);
const ME = '127.0.0.5';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fetchFrom =
  (ip: string): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
    return new Promise<Response>((resolve, reject) => {
      const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: ip }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
      });
      r.on('error', reject);
      req.signal?.addEventListener('abort', () => r.destroy(new Error('aborted')));
      r.end(body);
    });
  };

async function run(variant: 'held' | 'no hold') {
  const nostr = await startRelay({ name: 'R' });
  const gw = await startNostrGateway({ relays: [nostr.url] });
  const seen: { from?: string; gateway: string; arrived: number }[] = [];
  const ohttp = await startOhttpRelay({ inspect: (e) => seen.push({ from: e.remoteAddress, gateway: e.gateway, arrived: e.arrived }) });
  const keys = { [gw.gateway]: await gw.pins() };
  const hold: [number, number] = variant === 'held' ? holdRange(POLL) : [0, 0];
  const device = (ip: string) => {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    return relayPools(np, { pollMs: POLL, hold })([nostr.url]);
  };
  const crowd = CROWD.map(device);
  const me = device(ME);
  const reader = new RelayPool([nostr.url]);
  const appeared = new Map<string, number>();
  const stopReader = reader.subscribe([{ kinds: [KIND.want] }], (ev) => void (appeared.has(ev.id) || appeared.set(ev.id, performance.now())));
  await sleep(200);
  const stops: (() => void)[] = [];
  const posted: string[] = [];
  for (const p of [...crowd, me]) {
    await sleep(Math.random() * POLL);
    stops.push(p.subscribe([{ kinds: [KIND.seedOffer], '#d': ['a'.repeat(64)] }], () => undefined));
  }
  await sleep(POLL);
  for (let i = 0; i < TRIALS; i++) {
    await sleep(POLL * (0.5 + Math.random()));
    const t = wantTemplate('a'.repeat(64), ['http://127.0.0.1:7002']);
    const ev = sign({ ...t, tags: [...t.tags, ['nonce', '1234567', '18']] }, bytesToHex(generateSecretKey()));
    posted.push(ev.id);
    await me.publish(ev);
  }
  for (let i = 0; i < 300 && !posted.every((id) => appeared.has(id)); i++) await sleep(50);
  for (const s of stops) s();
  stopReader();
  reader.close();
  for (const p of [...crowd, me]) p.close();
  await ohttp.close();
  await gw.close();
  await nostr.close();

  const toGw = seen.filter((r) => r.gateway === gw.gateway);
  /** The two guesses at time t: is it me? */
  const guesses = (t: number) => {
    const before = toGw.filter((r) => r.arrived <= t);
    // (A margin either side for the gateway's and the relay's own time.)
    const inWindow = toGw.filter((r) => r.arrived >= t - hold[1] - 20 && r.arrived <= t - hold[0] + 20);
    const count = new Map<string, number>();
    for (const r of inWindow) count.set(r.from ?? '', (count.get(r.from ?? '') ?? 0) + 1);
    const most = Math.max(0, ...count.values());
    const top = [...count].filter(([, n]) => n === most).map(([a]) => a);
    return { last: before.at(-1)?.from === ME, window: !!top.length && top[Math.floor(Math.random() * top.length)] === ME };
  };
  const times = posted.map((id) => appeared.get(id));
  if (times.some((t) => t === undefined)) throw new Error('a note never appeared');
  // Control: the same guesses at random times when no note appeared. Each guess's hit rate on notes should be
  // its rate there, if a note's timing says nothing of who posted it (with the poster fixed, as here, the
  // last-request guess names me as often as my poll phase leaves me last, which varies run to run).
  const [t0, t1] = [Math.min(...(times as number[])), Math.max(...(times as number[]))];
  const control = times.map(() => guesses(t0 + Math.random() * (t1 - t0)));
  const real = (times as number[]).map(guesses);
  const n = (xs: { last: boolean; window: boolean }[], k: 'last' | 'window') => xs.filter((x) => x[k]).length;
  console.log(
    `${variant.padEnd(8)} hold ${hold[0]}-${hold[1]} ms: last-request guess named me for ${n(real, 'last')}/${TRIALS} notes (${n(control, 'last')}/${TRIALS} at random times), window guess ${n(real, 'window')}/${TRIALS} (${n(control, 'window')}/${TRIALS} at random times); 1 in ${CROWD.length + 1} devices`,
  );
}

console.log(`${TRIALS} wanted notes; crowd of ${CROWD.length} plus me, all polling every ${POLL} ms`);
await run('no hold');
await run('held');
