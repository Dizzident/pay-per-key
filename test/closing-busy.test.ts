/** A key server closes its channels in time while strangers keep it busy with channels that they never paid for. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, noMint } from './reviewret-lib.ts';
import { LIFETIME, clock, shop, viewers } from './maxreview11-lib.ts';

const N = 12;
/** Clients in a program of their own, eight at a time without a pause. Says how many answers of each status it got. */
const CLIENTS = `
const { url, bodies } = JSON.parse(process.argv[1]);
const got = {}; let on = true, i = 0;
process.on('SIGTERM', () => (on = false));
await Promise.all(Array.from({ length: 8 }, async () => {
  while (on) {
    const s = await fetch(url, { method: 'POST', body: bodies[i++ % bodies.length] }).then(async (r) => (await r.arrayBuffer(), r.status), () => 'none');
    if (on && !Object.keys(got).length) console.log("started");
    got[s] = (got[s] ?? 0) + 1;
  }
}));
console.log(JSON.stringify(got));
process.exit(0);`;

describe('closing channels', { skip: noMint, timeout: 120_000 }, () => {
  it('is done in time while others keep asking for channels that nobody paid for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    await viewers(s, N);
    assert.equal(s.ks.stats.channelsOpened, N, 'control: channels to close');
    const w = await ViewerWallet.open(MINT);
    const offer = (await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer;
    const bodies = await Promise.all(Array.from({ length: 20 }, async () => {
      const a = await SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: 'sat', keyset: keysetInfoFromWallet(w.wallet), capacity: 700, setup_timestamp: offer.now!, expiry_timestamp: offer.now! + 2 * LIFETIME });
      return JSON.stringify({ params: a.state.params, funding: a.channel.fundingOutputs().map(() => ({})) });
    }));
    // The last two minutes of all of them.
    c.stop();
    c.at = (LIFETIME - 120) * 1000;
    const crowd = spawn(process.execPath, ['--input-type=module', '-e', CLIENTS, JSON.stringify({ url: `${s.ks.url}/channel/open`, bodies })], { stdio: ['ignore', 'pipe', 'inherit'] });
    clean.add(() => void crowd.kill('SIGKILL'));
    let said = '';
    const ended = new Promise<void>((r) => crowd.on('close', () => r()));
    await new Promise<void>((r) => crowd.stdout.on('data', (d: Buffer) => ((said += d), r())));
    const from = performance.now();
    await s.ks.closeExpiringChannels();
    const took = performance.now() - from;
    crowd.kill('SIGTERM');
    await ended;
    const got = JSON.parse(said.split('\n')[1]!) as Record<string, number>;
    t.diagnostic(`${s.ks.stats.channelsClosed} of ${N} closed in ${(took / 1000).toFixed(1)} s; meanwhile it answered ${JSON.stringify(got)}`);
    assert.ok((got[400] ?? 0) > 20, 'control: it was kept busy');
    assert.equal(s.ks.stats.channelsClosed, N);
    assert.ok(took < 30_000, `${(took / 1000).toFixed(0)} s, of the two minutes it has`);
  });
});
