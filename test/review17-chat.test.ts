/** Tiers and the chat beside a video (docs/CHAT.md): who gets in, what the key server can tell, what is lost when an answer is. Needs a test mint (PPK_MINT). */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { generateCreatorKeys, signManifest, type CreatorKeys } from '../src/lib/crypto.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, directFetch, fetchGatewayPins, installOhttp } from '../src/lib/ohttp.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { liveManifest, verifyLiveStart } from '../src/lib/live.ts';
import { packageContent } from '../src/lib/packager.ts';
import { verifyManifest, type Manifest, type SignedManifest } from '../src/lib/manifest.ts';
import { ownTicket, ticketPublic } from '../src/lib/tickets.ts';
import { hexToBytes } from '../src/lib/iso.ts';
import { CHAT_ANSWER, CHAT_REQUEST, chatKey, chatPublic, chatSetting, messageId, padJson, passFor, signAsk, type ChatAnswer, type ChatAsk, type ChatSetting } from '../src/lib/tiers.ts';
import { keepChat, makeChat, moderatorFile, moderatorKey } from '../src/tube/chat.ts';
import { ChatClient, NoAnswer, type ChatStore } from '../src/web/tube/chat-client.ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor } from './maxreview3-lib.ts';
import { Cleanup, MINT, bodyOf, listen, makeVideo, noMint, sha, sleep, until, wallet } from './reviewret-lib.ts';

const TIERS: ChatSetting = {
  tiers: [
    { name: 'Reader', price: 1, can: ['read'] },
    { name: 'Chat', price: 4, can: ['post'] },
    { name: 'Star', price: 10, can: ['post', 'highlight', 'fast'] },
  ],
  open: true,
  hours: 0,
};
const memory = (): ChatStore & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), remove: (k) => void m.delete(k) };
};

/** A creator with videos that have a chat; viewers reach its key server through `front`, which sees all, and can lose an answer. */
async function setUp(t: TestContext, setting: ChatSetting | null = TIERS, o: { videos?: number; createdAt?: string; server?: Partial<Parameters<typeof startKeyServer>[0]> } = {}) {
  const clean = new Cleanup();
  t.after(clean.run);
  const out = await dirFor(clean);
  const creator: CreatorKeys = generateCreatorKeys();
  const seen: { asked: string; answered: string; path: string }[] = [];
  const front = { lose: 0, drop: 0, change: undefined as ((x: ChatAnswer) => ChatAnswer) | undefined };
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  const log: string[] = [];
  const start = async (more: Partial<Parameters<typeof startKeyServer>[0]> = {}) => (ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: join(out, 'ks.db'), log: (m) => void log.push(m), ohttp: false, ...o.server, ...more }));
  const proxy = await listen(async (req, res) => {
    const body = await bodyOf(req);
    if (front.drop && front.drop--) return res.destroy();
    const r = await fetch(ks.url + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
    let text = await r.text();
    seen.push({ asked: body.toString(), answered: text, path: req.url! });
    if (front.lose && front.lose--) return res.destroy();
    if (front.change) text = JSON.stringify(front.change(JSON.parse(text)));
    res.writeHead(r.status).end(text);
  });
  clean.add(proxy.close);
  const videos: { m: Manifest; secrets: string[] }[] = [];
  for (let i = 0; i < (o.videos ?? 1); i++) {
    const v = makeVideo({ segments: 2, bytes: 16, creator, keyServer: proxy.url, title: `video ${i}` });
    const chat = setting && makeChat(setting);
    const signed = signManifest({ ...v.manifest, ...(o.createdAt && { createdAt: o.createdAt }), ...(chat && { chat: chat.terms }) }, creator.privateKeyPem);
    const raw = Buffer.from(JSON.stringify(signed));
    v.blobs.set((v.manifestSha256 = sha(raw)), raw);
    v.manifest = signed.manifest;
    await putVideo(out, v);
    if (chat) await keepChat(out, join(out, 'private', v.manifest.contentId), chat.secrets);
    videos.push({ m: signed.manifest, secrets: chat?.secrets ?? [] });
  }
  await start();
  clean.add(() => ks.close());
  const viewer = (m = videos[0]!.m, w?: ViewerWallet, store = memory(), code?: string) => ({ store, c: new ChatClient({ contentId: m.contentId, keyServer: proxy.url, terms: m.chat!, unit: 'sat', store, ...(w && { wallet: w }), ...(code && { code }) }) });
  const ask = async (a: ChatAsk, sk?: string, more: { chat?: string; at?: number; raw?: object } = {}): Promise<ChatAnswer> => {
    const id = videos[0]!.m.contentId;
    const body = more.raw ?? (sk ? signAsk(more.chat ?? id, a, sk, more.at ?? Date.now()) : { ...a, chat: id });
    return (await (await fetch(`${proxy.url}/chat/${id}`, { method: 'POST', body: padJson(body, CHAT_REQUEST) })).json()) as ChatAnswer;
  };
  return { videos, m: videos[0]!.m, secrets: videos[0]!.secrets, front, seen, start, stop: () => ks.close(), ks: () => ks, viewer, ask, log, out, code: setting ? await moderatorKey(out) : undefined };
}
const texts = (c: ChatClient) => c.messages.map((x) => `${x.nick}${x.highlight ? '!' : ''}: ${x.text}`);


/** Each asserts what should hold; each failed at 9852b10 (REVIEW17.md). */
describe('review 17: chat', { skip: noMint, timeout: 400_000 }, () => {
  it('F1: one pass is one member, however its key is written: a ban holds', async (t) => {
    const s = await setUp(t);
    const id = s.m.contentId;
    let sk = chatKey();
    while (!/[a-f]/.test(chatPublic(sk))) sk = chatKey();
    const pass = ownTicket(hexToBytes(s.secrets[1]!), passFor(id, 1, chatPublic(sk)));
    let at = Date.now();
    const { schnorr } = await import('@noble/curves/secp256k1.js');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { canonicalJson } = await import('../src/lib/canonical.ts');
    const { bytesToHex } = await import('../src/lib/iso.ts');
    const as = (pubkey: string, ask: ChatAsk) => {
      const a = { ...ask, chat: id, pubkey, at: ++at };
      return s.ask(ask, undefined, { raw: { ...a, by: bytesToHex(schnorr.sign(sha256(new TextEncoder().encode(`ppk-chat-v1${canonicalJson(a)}`)), hexToBytes(sk))) } });
    };
    const [low, up] = [chatPublic(sk), chatPublic(sk).toUpperCase()];
    const joined = await as(low, { op: 'join', tier: 1, ...pass, nick: 'Eve' });
    assert.ok(joined.you, 'control');
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    await mod.c.rule({ act: 'ban', who: joined.you!.who });
    assert.match((await as(low, { op: 'say', id: messageId(), text: 'x' })).error!, /banned/, 'control');
    await as(up, { op: 'join', tier: 1, ...pass, nick: 'Eve' });
    const said = await as(up, { op: 'say', id: messageId(), text: 'back again' });
    assert.ok(said.error, 'a banned viewer writes again with the same pass');
  });

  it('F2: a message cannot take the place of somebody else’s', async (t) => {
    const s = await setUp(t);
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    await mod.c.say('the rules of this chat', { as: 'Ada' });
    const reader = s.viewer();
    await reader.c.look();
    const theirs = reader.c.messages[0]!.id;
    const eve = s.viewer(s.m, await wallet(20));
    await eve.c.buy(1, 4, 'Eve');
    await eve.c.say('gone', { id: theirs }).catch(() => undefined);
    await reader.c.look();
    const fresh = s.viewer();
    await fresh.c.look();
    assert.ok(texts(reader.c).includes('Ada: the rules of this chat'), `reader sees ${JSON.stringify(texts(reader.c))}`);
    assert.ok(texts(fresh.c).includes('Ada: the rules of this chat'), `new reader sees ${JSON.stringify(texts(fresh.c))}`);
  });

  it('F4: "Take the money back" after a lost answer does not throw away a pass that is paid', async (t) => {
    const s = await setUp(t);
    const w = await wallet(20);
    const a = s.viewer(s.m, w);
    s.front.lose = 1;
    await assert.rejects(a.c.buy(1, 4, 'A'), NoAnswer);
    await a.c.giveUp().catch(() => undefined);
    await a.c.finish().catch(() => undefined);
    assert.equal(a.c.tier, 1, `paid ${20 - w.balance}, and there is neither money nor pass`);
  });

  it('F5: another tab of the same chat does not wipe a purchase under way', async (t) => {
    const s = await setUp(t);
    const w = await wallet(60);
    const a = s.viewer(s.m, w);
    await a.c.buy(1, 4, 'A');
    const other = s.viewer(s.m, w, a.store); // a second tab, opened now
    s.front.drop = 1;
    await assert.rejects(s.viewer(s.m, w, a.store).c.buy(2, 6), /./); // (enter() itself is lost: nothing paid)
    const tab = s.viewer(s.m, w, a.store);
    await tab.c.say('hi');
    s.front.drop = 1;
    await assert.rejects(tab.c.buy(2, 6), NoAnswer);
    assert.ok(JSON.parse([...a.store.m.values()][0]!).pending, 'control: 6 sat are written down');
    await sleep(3200);
    await other.c.say('from the other tab');
    assert.ok(JSON.parse([...a.store.m.values()][0]!).pending, 'the token of 6 sat is gone from the device');
  });

  it('F3: a token that the mint never took from us buys nothing, once its owner has spent it', async (t) => {
    const s = await setUp(t);
    const w = await wallet(40);
    const { requestTicket } = await import('../src/lib/tickets.ts');
    const blinded = requestTicket(passFor(s.m.contentId, 2, chatPublic(chatKey()))).blinded;
    const { token } = await w.pay(10);
    const had = s.ks().purse();
    const real = globalThis.fetch;
    let refused = 0;
    // The mint limits the key server for a moment: nothing reaches it.
    globalThis.fetch = (async (i: string | URL | Request, o?: RequestInit) => (/\/v1\/swap/.test(String(i instanceof Request ? i.url : i)) ? (refused++, new Response('{"detail":"slow down"}', { status: 429 })) : real(i, o))) as typeof fetch;
    t.after(() => void (globalThis.fetch = real));
    const first = await s.ask({ op: 'buy', tier: 2, blinded, token });
    globalThis.fetch = real;
    assert.ok(first.error && refused, 'control');
    await (await wallet(0)).receive(token); // back to its owner
    let again = await s.ask({ op: 'buy', tier: 2, blinded, token });
    for (let i = 0; i < 200 && !again.signature && !/spent/i.test(again.error ?? ''); i++) await sleep(1000), i % 20 || t.diagnostic(again.error!), (again = await s.ask({ op: 'buy', tier: 2, blinded, token }));
    t.diagnostic(`in the end: ${again.error ?? 'a pass'}`);
    assert.equal(s.ks().purse(), had, 'control: the creator got nothing');
    assert.equal(again.signature, undefined, 'a pass for 10 sat was given for nothing');
  });
});
