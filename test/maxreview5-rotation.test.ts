/**
 * Review of 9a5e633 (MAXREVIEW3.md): channels that are open when their mint changes its keyset (src/lib/spilman/receiver.ts,
 * close; src/lib/spilman/sender.ts, reclaim). The draft that the channels follow says what to do then (docs/spec/nut-xx-spilman-0b88306.md, "Keyset
 * malleability"): "if that keyset is no longer active, he will be required by the mint to choose a different keyset. He has
 * this freedom because Alice's SIG_ALL signature commits to the amounts, but not the keysets, of the outputs."
 * Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { deriveKeysetId } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { fileStore } from '../src/lib/file-store.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep } from './reviewret-lib.ts';
import { dirFor, keyServer } from './maxreview3-lib.ts';

/**
 * The test mint, until `rotate()`; after it, it has a new keyset in use and the old one is inactive: outputs of the old one
 * are refused as Nutshell refuses them (verification.py: 12002), its ecash stays good. (The new keyset has the same keys and
 * another id, as one with an expiry has, so that the mint behind can sign for it: the ids are translated on the way.)
 */
async function rotatingMint() {
  const real = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string; input_fee_ppk: number; keys: Record<string, string> }[] };
  const old = real.keysets.find((k) => k.unit === 'sat')!;
  const final_expiry = 4_102_444_800;
  const next = { ...old, final_expiry, id: deriveKeysetId(old.keys, { unit: 'sat', input_fee_ppk: old.input_fee_ppk, expiry: final_expiry, versionByte: 1 }) };
  const s = { rotated: false, refused: 0 };
  const h = await listen(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    const path = req.url ?? '/';
    const json = (status: number, x: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    const info = ({ keys: _, ...k }: typeof old, active: boolean) => ({ ...k, active });
    if (s.rotated) {
      if (path === '/v1/keysets') return json(200, { keysets: [info(old, false), info(next, true)] });
      if (path === '/v1/keys') return json(200, { keysets: [{ ...next, active: true }] });
      if (path === `/v1/keys/${next.id}`) return json(200, { keysets: [{ ...next, active: true }] });
    }
    const outputs = path === '/v1/restore' || !body ? [] : ((JSON.parse(body) as { outputs?: { id: string }[] }).outputs ?? []);
    if (s.rotated && outputs.some((o) => o.id === old.id)) return s.refused++, json(400, { detail: 'keyset is inactive', code: 12002 });
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body: body.replaceAll(next.id, old.id) }) });
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(body.includes(next.id) && outputs.length ? text.replaceAll(old.id, next.id) : text);
  });
  return Object.assign(s, { url: h.url, close: h.close });
}

describe('a key server with an open channel', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, rotates] of [['is paid what was signed (control)', false], ['is paid what was signed, also when the mint changes its keyset before the channel is closed', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await rotatingMint();
      clean.add(mint.close);
      const k = await keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, closeMarginSec: 8, checkMs: 500, sweepDelaySec: [0, 0] } });
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(60);
      const start = w.balance;
      const payer = await ChannelPayer.load(w);
      for (let i = 0; i < 3; i++) assert.equal((await payer.buy(k.ks.url, k.keyUrl(i), 4, { capacity: 16, lifetime: 16, margin: 1 })).res.status, 200);
      const { expiry } = payer.list()[0]!;
      mint.rotated = rotates;
      while (Date.now() < expiry * 1000 + 1500) await sleep(200);
      const closed = k.ks.stats.channelsClosed;
      const back = await payer.settle().then(() => w.balance, (e: Error) => e.message);
      t.diagnostic(`three keys sold for 4 sat each through a channel; at its end: closed ${closed}, refused for the old keyset ${mint.refused} times; the key server has ${k.ks.purse()} sat; the viewer had ${start} sat, and has ${back} after it asked for what is left; ${k.log.filter((m) => /closing/.test(m)).at(-1) ?? ''}`);
      assert.equal(closed, 1, 'each close sends the outputs of the channel’s own keyset, for which the mint signs nothing any more: at every change of keyset, what is signed in all open channels is lost to the key servers, seeders and storage hosts');
    });
});

describe('a viewer with an open channel to a key server that is gone', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, rotates] of [['has its money back after the end (control)', false], ['has its money back after the end, also when the mint has changed its keyset meanwhile', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await rotatingMint();
      clean.add(mint.close);
      const k = await keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000 } });
      const dir = await dirFor(clean);
      // A page: the wallet and its channels, as they are in this browser.
      const page = async () => {
        const w = await ViewerWallet.open(mint.url, { store: fileStore(join(dir, 'wallet.json')) });
        return { w, payer: await ChannelPayer.load(w, fileStore(join(dir, 'channels.json'))) };
      };
      const first = await page();
      await first.w.topUp(60);
      const start = first.w.balance;
      assert.equal((await first.payer.buy(k.ks.url, k.keyUrl(0), 1, { capacity: 32, lifetime: 8, margin: 1 })).res.status, 200);
      const { expiry } = first.payer.list()[0]!;
      k.ks.server.closeAllConnections();
      await new Promise((r) => k.ks.server.close(r));
      mint.rotated = rotates;
      while (Date.now() < expiry * 1000 + 1500) await sleep(200);
      const tries: number[] = [];
      for (let i = 0; i < 2; i++) (await first.payer.settle().catch(() => undefined), tries.push(first.w.balance));
      // The page is loaded again: its wallet knows the new keyset now.
      const again = await page();
      for (let i = 0; i < 2; i++) (await again.payer.settle().catch(() => undefined), tries.push(again.w.balance));
      t.diagnostic(`${start} sat; a channel of 32; after its end, asked for twice, and twice more after the page was loaded again: ${tries.join(', ')} sat; refused for the old keyset ${mint.refused} times; the channel is ${again.payer.list()[0]?.state ?? 'done with'}`);
      assert.ok(tries.at(-1)! >= start - 6, 'the outputs of the refund are made at the first try, of the keyset the wallet knew then, and written down: every later one sends them again, and the mint never signs them');
    });
});

describe('a watchtower that holds the close of a channel', { skip: noMint, timeout: 60_000 }, () => {
  it('closes it, also when the mint has changed its keyset since', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await rotatingMint();
    clean.add(mint.close);
    const tower = await startWatchtower({ name: 'T', dir: join(await dirFor(clean), 'tower'), mintUrl: mint.url, fee: 0, checkMs: 300 });
    clean.add(() => tower.close());
    const k = await keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000, watchtower: { url: tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, leadSec: 5 } } });
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(60);
    const start = w.balance;
    const payer = await ChannelPayer.load(w);
    for (let i = 0; i < 3; i++) assert.equal((await payer.buy(k.ks.url, k.keyUrl(i), 4, { capacity: 16, lifetime: 12, margin: 1 })).res.status, 200);
    await k.ks.uploadToTower();
    const { expiry } = payer.list()[0]!;
    k.ks.server.closeAllConnections();
    await new Promise((r) => k.ks.server.close(r));
    mint.rotated = true;
    while (Date.now() < expiry * 1000 + 1500) await sleep(200);
    for (let i = 0; i < 2; i++) await payer.settle().catch(() => undefined);
    t.diagnostic(`closed by the tower: ${tower.stats.submitted}, given up: ${tower.stats.failed}; the viewer had ${start} sat, bought for 12, and has ${w.balance}`);
    assert.equal(tower.stats.submitted, 1, 'it hands in the outputs as it got them, of the keyset of then, and gives up at the first refusal');
    assert.ok(w.balance <= start - 12 && w.balance >= start - 12 - 6, 'the viewer has its change, and no more');
  });
});
