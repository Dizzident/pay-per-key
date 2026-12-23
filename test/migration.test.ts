/**
 * Audit M1 and FS1: the move from a store's single entry (the code from
 * before the per-item store) into entries happens once per item. A tab
 * still running the old code writes its whole stale list to the single
 * entry; the next load takes only what it has never moved (the old tab's
 * own new proofs or channels), never again a proof or channel the new
 * code has spent, given away or forgotten. The move is recorded in one
 * entry (MOVED_ENTRY) of 64-bit hashes, never the secrets themselves.
 * The wallet part runs main's own wallet code (c7fd8b8) as the old tab and
 * needs the test mint; the channels part writes the old format by hand
 * (main's ChannelPayer needs too many of main's modules to load beside the
 * new ones).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDecodedToken, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet, MOVED_ENTRY, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const secretsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs.map((p) => p.secret);
/** The same store with its marker unwritable (storage full just then). */
const noMarks = (st: ProofStore & { m: Map<string, string> }): ProofStore & { m: Map<string, string> } => ({
  ...st,
  entries: { ...st.entries!, set: (id, v) => (id === MOVED_ENTRY ? (() => { throw Object.assign(new Error('the quota has been exceeded'), { name: 'QuotaExceededError' }); })() : st.entries!.set(id, v)) },
});

describe('the move from the single entry is one-time (audit M1, FS1)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('wallet: a tab still running main’s code brings back nothing the new code spent or gave away; its own new proofs are taken, once', async () => {
    const oldFile = join(repo, 'test', '.old-viewer-wallet.ts');
    await writeFile(oldFile, execFileSync('git', ['show', 'c7fd8b8:src/lib/viewer-wallet.ts'], { cwd: repo }));
    try {
      const { ViewerWallet: Old } = (await import(oldFile)) as { ViewerWallet: typeof ViewerWallet };
      const st = new Quota().store();
      // The old app's store: the whole list in the single entry (the same one the new code moves from).
      const oldTab = await Old.open(MINT, { store: { load: st.load, save: st.save } });
      await oldTab.topUp(200);
      const first = await ViewerWallet.open(MINT, { store: st });
      assert.equal(first.balance, 200);
      assert.equal(await st.load(), null, 'moved: the single entry went');
      const spent = new Set(secretsOf(first));
      await first.pay(100); // spends moved proofs at the mint
      for (const s of secretsOf(first)) spent.delete(s);

      // The old tab writes its stale list (every proof it had, some spent by now) and its own new 10.
      await oldTab.topUp(10);
      const second = await ViewerWallet.open(MINT, { store: st });
      assert.equal(second.balance, first.balance + 10, 'the old tab’s new 10 taken; nothing spent back');
      assert.ok(secretsOf(second).every((s) => !spent.has(s)));
      // The new code gives everything away (a token: unspent at the mint, but no longer this wallet's).
      const given = getDecodedToken(await second.withdraw(), second.wallet.keyChain.getAllKeysetIds()).proofs.map((p) => p.secret);
      assert.equal(second.balance, 0);

      // The old tab writes again (its list still holds the 10 it added, and every proof it ever had).
      await oldTab.topUp(5);
      const third = await ViewerWallet.open(MINT, { store: st });
      assert.equal(third.balance, 5, 'only the old tab’s newest 5');
      assert.ok(secretsOf(third).every((s) => !spent.has(s) && !given.includes(s)), 'nothing spent or given away comes back');
      const states = await third.wallet.checkProofsStates((third as unknown as { proofs: Proof[] }).proofs);
      assert.ok(states.every((x) => x.state === 'UNSPENT'));
      // And for good.
      assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, 5);
      // The marker keeps hashes, not secrets.
      const marker = st.m.get(MOVED_ENTRY)!;
      assert.ok([...spent, ...given].every((s) => !marker.includes(s)));
    } finally {
      await rm(oldFile, { force: true });
    }
  });

  it('wallet: two tabs of the new code moving at once (one browser realm): the second, having read the single entry before the first removed it, brings back nothing the first spent since (audit round 3, suspected)', async () => {
    const src = await ViewerWallet.open(MINT);
    await src.topUp(200);
    const st = new Quota().store();
    await st.save(JSON.stringify((src as unknown as { proofs: Proof[] }).proofs.map((p) => JSON.stringify(p))));
    const stale = await st.load(); // tab Y read the single entry here, before tab X moved it
    const x = await ViewerWallet.open(MINT, { store: st });
    await x.pay(100); // X spends moved proofs
    const y = await ViewerWallet.open(MINT, { store: { ...st, load: async () => stale } });
    assert.equal(y.balance, x.balance, 'Y read the marks as it moved (one synchronous run): nothing spent comes back');
    const states = await y.wallet.checkProofsStates((y as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((v) => v.state === 'UNSPENT'));
  });

  it('wallet: a Lightning payment in flight, settled since, does not come back from the single entry', async () => {
    const src = await ViewerWallet.open(MINT);
    await src.topUp(20);
    const proofs = JSON.parse(JSON.stringify((src as unknown as { proofs: Proof[] }).proofs)) as Proof[];
    const st = new Quota().store();
    const melt = { quote: 'q-' + 'a'.repeat(30), proofs: proofs.map((p) => JSON.stringify(p)) };
    const old = JSON.stringify({ proofs: [], pendingMelts: [melt] });
    await st.save(old);
    const w = await ViewerWallet.open(MINT, { store: st });
    assert.equal(w.pendingBalance, 20);
    // Settled by the new code: its entry removed.
    st.entries!.remove(`m:${melt.quote}`);
    // An old tab writes its stale view, the payment still in flight.
    await st.save(old);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.pendingBalance, 0);
    assert.equal(await st.load(), null);
  });

  it('wallet: storage full when the move is recorded: nothing taken, the single entry kept; the next load moves it', async () => {
    const src = await ViewerWallet.open(MINT);
    await src.topUp(20);
    const st = new Quota().store();
    const old = JSON.stringify((src as unknown as { proofs: Proof[] }).proofs.map((p) => JSON.stringify(p)));
    await st.save(old);
    const full = await ViewerWallet.open(MINT, { store: noMarks(st) });
    assert.equal(full.balance, 0, 'not taken without its mark');
    assert.equal(await st.load(), old, 'the single entry stays');
    assert.deepEqual([...st.m.keys()], [], 'the entries written were removed again');
    const later = await ViewerWallet.open(MINT, { store: st });
    assert.equal(later.balance, 20);
    assert.equal(await st.load(), null);
  });

  it('channels: an old tab’s list brings back no channel given away or forgotten; its own new channels are taken, once (FS1)', async () => {
    const w = await ViewerWallet.open(MINT);
    const st = new Quota().store();
    const rec = (c: string, state = 'open') => ({ channel_id: c.repeat(64), sender_secret_key: '11'.repeat(32), state, keyServer: 'http://127.0.0.1:9', params: { capacity: 16, expiry_timestamp: 2e9 }, balance: 0 });
    /** A tab running main's ChannelPayer writes its whole list to the single entry. */
    const oldTab = (...cs: ReturnType<typeof rec>[]) => st.save(JSON.stringify(cs));
    const ids = () => [...st.m.keys()].filter((k) => k !== MOVED_ENTRY).sort();

    await oldTab(rec('a'), rec('b'), rec('c', 'closed'));
    let p = await ChannelPayer.load(w, st);
    assert.deepEqual(ids(), ['a'.repeat(64), 'b'.repeat(64)], 'moved; the closed one only marked (Q1)');
    assert.equal(await st.load(), null);
    p.forget('a'.repeat(64)); // given away, then forgotten
    assert.deepEqual(ids(), ['b'.repeat(64)]);

    await oldTab(rec('a'), rec('b'), rec('c', 'closed'), rec('d'));
    p = await ChannelPayer.load(w, st);
    assert.deepEqual(ids(), ['b'.repeat(64), 'd'.repeat(64)], 'the old tab’s own new channel taken; the forgotten one not back');
    p.forget('d'.repeat(64));

    await oldTab(rec('a'), rec('b'), rec('c', 'closed'), rec('d'));
    p = await ChannelPayer.load(w, st);
    assert.deepEqual(ids(), ['b'.repeat(64)], 'nothing forgotten comes back, the old tab’s own included');
    assert.deepEqual(p.list().map((c) => c.state), ['open']);
    const marker = st.m.get(MOVED_ENTRY)!;
    assert.ok(['a', 'b', 'c', 'd'].every((c) => !marker.includes(c.repeat(64))), 'the marker keeps hashes, not channel ids');

    // Storage full when the move is recorded: nothing taken, the single entry kept.
    await oldTab(rec('e'));
    await ChannelPayer.load(w, noMarks(st));
    assert.deepEqual(ids(), ['b'.repeat(64)]);
    assert.notEqual(await st.load(), null);
    await ChannelPayer.load(w, st);
    assert.deepEqual(ids(), ['b'.repeat(64), 'e'.repeat(64)]);
  });
});
