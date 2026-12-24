/**
 * What reading Nostr through OHTTP costs a viewer, in bytes the OHTTP relay
 * carries (the viewer's own traffic, both ways), for a page left open: a
 * video's page (its seed offers polled) and a page with no subscription (a
 * live stream's, the home page), with three relays, as a site would name.
 * Polls run here every POLL_MS and are scaled to the app's NOSTR_POLL_MS.
 * And how long a video page's reads take (its comments and their authors'
 * names, ready to show; its seed offers, checked; its first round's answers), with the gateway's
 * fixed answer time ANSWER_MS (default NOSTR_ANSWER_MS). (Not a way to time
 * answers as they come, as before review-dec4 finding 3: the relay gets
 * only what is left of ANSWER_MS, so a short one times empty answers, and
 * the script stops. For that, run it on a checkout from before.)
 * Ephemeral ports; nothing is left running.
 *
 *   node --import tsx scripts/nostr-cost.ts
 */
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, pubkeyOf, sign } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { NOSTR_ANSWER_MS, startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import { readComments } from '../src/web/tube/comment-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const ANSWER_MS = Number(process.env.ANSWER_MS ?? NOSTR_ANSWER_MS);
const APP_POLL_MS = 15_000;
const TICKS = Number(process.env.TICKS ?? 25);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const relays = await Promise.all(['R1', 'R2', 'R3'].map((name) => startRelay({ name })));
const gw = await startNostrGateway({ relays: relays.map((r) => r.url), answerMs: ANSWER_MS });
let up = 0;
let down = 0;
let n = 0;
let answeredAt = 0;
const ohttp = await startOhttpRelay({
  inspect: (e) => {
    up += e.request.length;
    down += e.response.length;
    n++;
    answeredAt = performance.now();
  },
});
const creatorSk = bytesToHex(generateSecretKey());
const creator = pubkeyOf(creatorSk);
const manifest = 'a'.repeat(64);
const address = `${KIND.video}:${creator}:v`;
const pub = new RelayPool(relays.map((r) => r.url));
await pub.publish(sign({ kind: KIND.video, content: '', tags: [['d', 'v'], ['t', PPK_TAG], ['title', 'V'], ['x', manifest]] }, creatorSk));
await pub.publish(sign({ kind: KIND.profile, content: JSON.stringify({ name: 'Creator' }), tags: [] }, creatorSk));
// A busy video: 30 seeders' offers, 60 comments.
for (let i = 0; i < 30; i++)
  await pub.publish(sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifest], ['url', `https://seeder-${i}.example`], ['price', '1'], ['unit', 'sat'], ['mint', 'https://mint.example'], ['expires', String(Math.floor(Date.now() / 1000) + 3600)]] }, bytesToHex(generateSecretKey())));
for (let i = 0; i < 60; i++) await pub.publish(sign({ kind: KIND.comment, content: `comment ${i} `.padEnd(200, 'x'), tags: [['A', address], ['K', String(KIND.video)]] }, bytesToHex(generateSecretKey())));
pub.close();

const gateways = Object.fromEntries(relays.map((r) => [new URL(relayHttpUrl(r.url)).origin, gw.gateway]));
const client = new OhttpClient({ relay: ohttp.url, gateways, keys: { [gw.gateway]: await gw.pins() }, check: 'off' });
const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;

async function page(label: string, video: boolean) {
  const pool = relayPools(np, { pollMs: POLL_MS })(relays.map((r) => r.url)) as RelayPool & { newPage?: () => void };
  [up, down, n] = [0, 0, 0];
  const t0 = performance.now();
  pool.newPage?.();
  // As app.ts's video page: its seed offers' subscription and its comments at once, their authors' profiles asked
  // for as the comments' answers come (comment-reads.ts), and both shown once checked.
  let offers = 0;
  let offersAt = 0;
  const stop = video ? pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifest] }], () => void (offers++, (offersAt = performance.now() - t0))) : () => undefined;
  const shown = await readComments(pool, { kinds: [KIND.comment], '#A': [address], limit: 200 }, () => true);
  const named = performance.now() - t0;
  if (!shown.comments.length) throw new Error(`no comments came: ${ANSWER_MS} ms leaves the relay no time to answer`);
  // (The first round's two reads a relay, one after the other: well before the first poll slot.)
  await sleep(Math.min(POLL_MS * 0.8, 3 * ANSWER_MS + 200));
  const load = { up, down, n };
  const all = answeredAt - t0;
  [up, down, n] = [0, 0, 0];
  await sleep(POLL_MS * TICKS);
  const steady = { up, down, n };
  stop();
  pool.close();
  await sleep(100);
  const perHour = (b: number) => ((b / TICKS) * (3_600_000 / APP_POLL_MS)) / 1e6;
  console.log(
    `${label.padEnd(34)} answers held ${ANSWER_MS} ms: comments and their authors' names in ${named.toFixed(0)} ms,${video ? ` its ${offers} seed offers by ${offersAt.toFixed(0)} ms,` : ''} every read of the page's load in ${all.toFixed(0)} ms`,
  );
  console.log(
    `${''.padEnd(34)} load: ${load.n} requests, ${(load.up / 1e3).toFixed(0)} kB up, ${(load.down / 1e3).toFixed(0)} kB down;` +
      ` open: ${(steady.n / TICKS).toFixed(2)} requests a poll interval, ${perHour(steady.up).toFixed(2)} MB/h up, ${perHour(steady.down).toFixed(2)} MB/h down, ${perHour(steady.up + steady.down).toFixed(2)} MB/h in all`,
  );
}

try {
  await page('video page (3 relays)', true);
  await page('page with no subscription (3 relays)', false);
} finally {
  await ohttp.close();
  await gw.close();
  for (const r of relays) await r.close();
}
