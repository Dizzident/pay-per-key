/**
 * Many viewers who begin at the same moment (a premiere, a stream that starts) at a key server whose mint limits it: they
 * all hear that there is room for a channel, and more of them pay for one than there is room for. Says what should hold:
 * whoever gets none pays key by key. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { limitedBy } from '../src/lib/mint-manners.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import type { SpilmanSender } from '../src/lib/spilman/sender.ts';
import { encodePaymentHeader } from '../src/lib/channel-wire.ts';
import { KeySession } from '../src/web/session.ts';
import { putVideo } from './maxreview-lib.ts';
import { front } from './maxreview3-lib.ts';
import { Cleanup, listen, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { clock } from './maxreview11-lib.ts';

/** More than the 26 places that there are for channels of a quarter of an hour. */
const VIEWERS = 40;

describe('viewers who all begin at once, at a key server whose mint limits it', { skip: noMint, timeout: 240_000 }, () => {
  it('watch, by the key if there is no channel for them', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const out = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 16, bytes: 16, price: 1 });
    await putVideo(out, v);
    const ks = await startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: join(out, 'ks.db'), channels: { privkey: newSecpKey().sk, maxLifetime: 900, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    clean.add(() => ks.close().catch(() => undefined));
    const files = await listen((req, res) => {
      const seg = v.manifest.segments.find((x) => req.url === `/${x.uri}`);
      return seg ? res.writeHead(200).end(v.blobs.get(seg.cipherSha256)) : res.writeHead(404).end();
    });
    clean.add(files.close);
    const manifest = { ...v.manifest, keyServer: ks.url, mints: [mint.url] };
    const wallets: ViewerWallet[] = [];
    while (wallets.length < VIEWERS)
      wallets.push(...(await Promise.all(Array.from({ length: 20 }, async () => {
        const w = await ViewerWallet.open(mint.url);
        await w.topUp(64);
        return w;
      }))));
    const c = clock(clean);
    limitedBy(mint.url);
    c.stop();
    c.at += 200_000; // (its rest is over; that it limits the key server is known for a day)
    // (So many swaps at once take a mint some seconds. All of these viewers are in one program, one after the other: this has them ask together.)
    let swaps = 0;
    mint.after = async (path) => void (path === '/v1/swap' && swaps++ < VIEWERS && (await sleep(5000)));
    const seen = await Promise.all(wallets.map(async (w) => {
      const payer = await ChannelPayer.load(w, undefined, { changeDelaySec: [0, 0] });
      const before = w.balance;
      const session = new KeySession(manifest, `${files.url}/manifest.json`, w, { budget: 1000, mode: 'channel', channels: payer, onEvent: () => undefined });
      const e = await session.buyKey(0).then(() => undefined, (x: Error) => x);
      return { e, paid: before - w.balance, state: payer.list()[0]?.state, w, before, payer };
    }));
    const stopped = seen.filter((x) => x.e);
    t.diagnostic(`${VIEWERS} viewers: ${ks.stats.channelsOpened} channels; ${stopped.length} were stopped, each with ${stopped[0]?.paid} sat locked for an hour (its channel: "${stopped[0]?.state}"): ${stopped[0]?.e?.message}`);
    assert.equal(stopped.length, 0, 'stopped, though the key server sells each key by itself');
    // Those who came too late have their money back when their viewing ends, not at the end of the channel.
    const away = seen.filter((x) => x.state === 'closed-remote');
    assert.ok(away.length > 0, 'control: some came too late');
    const one = away[0]!;
    // And nobody has it back and buys keys with it as well.
    const inside = one.payer as unknown as { channels: { channel_id: string; scope: string }[]; sender(s: unknown): SpilmanSender };
    const sender = inside.sender(inside.channels[0]);
    const again = await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(sender.openMessage()) });
    assert.equal(again.status, 503, 'opened after all, once its payer can take everything back');
    assert.equal(typeof ((await again.json()) as { cancel?: string }).cancel, 'string', 'asked again (its answer was lost, say): the same answer');
    const paid = await fetch(`${ks.url}/content/${v.manifest.contentId}/key/5`, { headers: { 'X-PPK-Channel': encodePaymentHeader(sender.signBalance(5)) } });
    assert.notEqual(paid.status, 200, 'a key for a payment that its payer takes back');
    await one.payer.settle(undefined, { scope: inside.channels[0]!.scope }); // (as the player does when the video ends or is left)
    t.diagnostic(`${away.length} came too late; the first had ${one.before - one.w.balance} of ${one.before} sat less after its viewing`);
    // (One key, and the fees of the swaps there and back.)
    assert.ok(one.before - one.w.balance <= 8, `${one.before - one.w.balance} sat are still locked`);
    assert.equal(one.payer.list().length, 0);
  });
});
