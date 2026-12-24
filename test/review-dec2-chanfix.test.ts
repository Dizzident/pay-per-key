/**
 * Adversarial review, round 2 (2026-12-24): the channel fixes of ecd7fd7
 * (items 7, 9, 10, 12, 16, 17, 18) and the release-agent locktime (7ffae0c).
 * Each test asserts what should hold; a failure is a finding.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { readFile } from 'node:fs/promises';
import { generateSecretKey as nostrSk, getPublicKey } from 'nostr-tools/pure';
import { splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { startReleaseAgent } from '../src/tube/release-agent.ts';
import { KeySession } from '../src/web/session.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

/** A transparent proxy in front of the mint that can refuse swaps (the mint briefly down for swaps). */
async function mintProxy() {
  const state = { failSwaps: false };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? '/';
    if (req.method === 'POST' && path.startsWith('/v1/swap') && state.failSwaps) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ detail: 'mint unavailable (test)', code: 0 }));
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
    const up = await fetch(`${MINT}${path}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
    const out = Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
    res.end(out);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, state, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

describe('review-dec2: channel fixes (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let proxy: Awaited<ReturnType<typeof mintProxy>>;
  const servers: Awaited<ReturnType<typeof startKeyServer>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec2-chanfix-'));
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    proxy = await mintProxy();
  });
  after(async () => {
    for (const s of servers) await s.close();
    await files.close();
    await proxy.close();
    await rm(root, { recursive: true, force: true });
  });

  type Ks = Awaited<ReturnType<typeof startKeyServer>>;
  async function keyServer(channels: Record<string, unknown> = {}): Promise<Ks> {
    const ks = await startKeyServer({ outDir: root, mintUrl: proxy.url, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0], ...channels } });
    servers.push(ks);
    return ks;
  }
  async function video(ks: Ks, price: number, commission?: { max: number }): Promise<PackageResult> {
    const v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [proxy.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: price, title: 'review-dec2' });
    if (commission) await writeFile(join(root, 'private', v.contentId, 'terms.json'), JSON.stringify({ commission }));
    return v;
  }
  const payerWith = async (sats: number) => {
    const wallet = await ViewerWallet.open(proxy.url);
    await wallet.topUp(sats);
    return ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
  };
  const owed = (ks: Ks, site: string) => fetch(`${ks.url}/referrals/${site}`).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);

  it("holds, item 9 (S6): a settle that failed at the mint (the payer asked for its unused credit back) is not later counted as the payer's give-away: no commission on the credit it asked back", async () => {
    // Every channel is within the close margin: closeExpiringChannels closes it, as it would before expiry.
    const ks = await keyServer({ closeMarginSec: 7200 });
    const v = await video(ks, 10, { max: 10 });
    const site = pubkeyOf(newSk());
    const payer = await payerWith(120);
    const want = { capacity: 40, lifetime: 3600, ahead: 40, scope: "v" }; // the opt-in "signing ahead": 40 signed for one 10-sat key
    const url = `${ks.url}/content/${v.contentId}/key/0`;
    const p = await payer.pay(ks.url, 10, want, new URL(url).pathname);
    assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } })).status, 200);
    assert.equal(await owed(ks, site), 1000, '10% of the key sold');
    const id = payer.list()[0]!.channelId;
    const before = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as { balance: number; consumed: number };
    assert.ok(before.balance > before.consumed, `(precondition) signed ahead: ${before.balance} signed, ${before.consumed} used`);
    // The viewer finishes and settles: its close request offers to settle at what it used (final), getting the
    // signed-ahead credit back as change. The mint refuses swaps for the moment: both copies get 503.
    proxy.state.failSwaps = true;
    let r: Awaited<ReturnType<ChannelPayer['settle']>>;
    try {
      r = await payer.settle(undefined, { scope: 'v' });
    } finally {
      proxy.state.failSwaps = false;
    }
    const st = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as { balance: number; closed: unknown };
    assert.deepEqual({ closed: r.closed, ksClosed: st.closed }, { closed: 0, ksClosed: null }, '(precondition) the settle failed: the channel is still open');
    // The viewer does not come back before the margin; the key server closes the channel itself, at what was signed.
    await ks.closeExpiringChannels();
    const afterSt = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as { closed: { balance: number } | null };
    // (Holds: the failed close left the channel 'closing' at the payer's final, and the margin close executes that one.)
    assert.equal(afterSt.closed?.balance, before.consumed, 'the key server closed it at what the payer asked (its final), not at the credit signed ahead');
    const extra = (await owed(ks, site)) - 1000;
    assert.equal(
      extra,
      0,
      `the site was credited ${extra} msat on the ${before.balance - before.consumed} sat of credit the payer asked to get back (its failed settle set payerAsked, so the key server's own close at the margin counted as the payer's: what S6 removed)`,
    );
  });

  it('release agents: an agent whose info request (agentClock) failed is not prepaid: no money locked for it, never to come back (its purse is kept in memory only)', async () => {
    // Two agents up (fee 1) and one down (fee 0, so it is tried first), 2 of 3.
    const agents = await Promise.all([1, 2].map((i) => startReleaseAgent({ name: `agent ${i}`, dir: join(root, `agent${i}`), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000 })));
    try {
      const down = { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 0 };
      const v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec2-release' });
      const sk = nostrSk();
      const author = getPublicKey(sk);
      const t: ReleaseTerms = { contentId: v.contentId, threshold: 2, sharePrice: 1, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: [down, ...agents.map((a) => ({ url: a.url, pubkey: a.pubkey, fee: 1 }))] };
      const segKeys = (JSON.parse(await readFile(join(v.privateDir, 'keys.json'), 'utf8')) as { keys: string[] }).keys;
      const shares = await splitKeys(segKeys, 3, 2);
      const ev = keyReleaseEvent(t, bytesToHex(sk));
      for (const [i, a] of agents.entries()) {
        const r = await fetch(`${a.url}/release/${author}/${t.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: ev, shares: shares[i + 1] }) });
        assert.equal(r.status, 200, await r.text());
      }
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const start = wallet.balance;
      const prepaid: number[] = [];
      const infoFailed: string[] = [];
      const native = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        try {
          return await native(input, init);
        } catch (e) {
          if (url.endsWith('/release/info')) infoFailed.push(url);
          throw e;
        }
      }) as typeof fetch;
      let s: KeySession;
      try {
        s = new KeySession(v.signed.manifest, `${files.url}/content/${v.contentId}/manifest.json`, wallet, {
          budget: 100,
          mode: 'online',
          release: { terms: t, author, prefer: true },
          onEvent: (e) => void (e.type === 'prepaid' && prepaid.push((e as { amount: number }).amount)),
        });
        await s.buyKey(0);
      } finally {
        globalThis.fetch = native;
      }
      assert.equal(s.keys.size, 1, '(precondition) the key came from the two agents that are up');
      assert.deepEqual(infoFailed, [`${down.url}/release/info`, `${down.url}/release/info`], '(precondition) the down agent did not answer its info request, asked twice (agentClock tries again once: review-dec3)');
      const gone = start - wallet.balance;
      assert.equal(
        prepaid.length,
        2,
        `prepaid ${prepaid.length} agents (${prepaid.join(', ')} sat), one of them the agent whose info request had just failed: ` +
          `its ${prepaid[0]} sat stay locked to it and the creator, and the purse (with its refund key) lives only in this session. ` +
          `Wallet down ${gone} sat for a key the session counts at ${s.spent}`,
      );
    } finally {
      for (const a of agents) await a.close();
    }
  });
});
