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

describe('a chat with tiers', { skip: noMint, timeout: 120_000 }, () => {
  it('a pass lets its holder write; everybody reads; a higher tier costs the difference', async (t) => {
    const s = await setUp(t);
    const w = await wallet(40);
    const ada = s.viewer(s.m, w);
    const anyone = s.viewer();
    await ada.c.buy(1, 4, 'Ada');
    assert.equal(s.ks().purse() > 0, true);
    await ada.c.say('hello');
    await anyone.c.look();
    assert.deepEqual(texts(anyone.c), ['Ada: hello']);
    assert.equal(anyone.c.messages[0]!.tier, 'Chat');
    await assert.rejects(ada.c.say('look at me', { highlight: true }), /no highlighted messages/);
    assert.equal(ada.c.price(2), 6);
    const before = w.balance;
    await ada.c.buy(2, 6);
    assert.ok(before - w.balance >= 6 && before - w.balance < 10, `paid ${before - w.balance}`);
    await sleep(1100);
    await ada.c.say('look at me', { highlight: true });
    const creator = s.viewer(s.m, undefined, memory(), s.code);
    await creator.c.say('welcome', { as: 'Grace' });
    await anyone.c.look();
    assert.deepEqual(texts(anyone.c), ['Ada: hello', 'Ada!: look at me', 'Grace: welcome']);
    assert.equal(anyone.c.messages[2]!.tier, undefined, 'marked as the creator');
    // On another day, on the same device: still in, at the higher tier.
    const later = s.viewer(s.m, w, ada.store);
    await sleep(1100);
    await later.c.say('back again');
    assert.equal(later.c.tier, 2);
  });

  it('nobody writes without a pass that is good for this video, this tier and this key', async (t) => {
    const s = await setUp(t, TIERS, { videos: 2 });
    const id = s.m.contentId;
    const say = (): ChatAsk => ({ op: 'say', id: messageId(), text: 'let me in' });
    const sk = chatKey();
    const good = (tier: number, key = sk, video = 0) => ownTicket(hexToBytes(s.videos[video]!.secrets[tier]!), passFor(s.videos[video]!.m.contentId, tier, chatPublic(key)));
    const join = (tier: number, p: { nonce: string; sig: string }, key = sk) => s.ask({ op: 'join', tier, ...p, nick: 'Eve' }, key);
    assert.match((await s.ask(say(), sk)).error!, /needs a pass/);
    assert.match((await s.ask(say())).error!, /not signed/);
    const refused = /not good here/;
    assert.match((await join(1, good(1, sk, 1))).error!, refused, 'of another video');
    assert.match((await join(1, good(0))).error!, refused, 'of a lower tier');
    assert.match((await join(1, good(1, chatKey()))).error!, refused, 'made out to another key');
    assert.match((await join(1, ownTicket(hexToBytes(chatKey()), passFor(id, 1, chatPublic(sk))))).error!, refused, 'forged');
    assert.match((await s.ask({ op: 'upgrade', tier: 2, token: 'x' }, sk)).error!, /needs a pass/);
    assert.match((await s.ask({ op: 'rule', rule: { act: 'show' } }, sk)).error!, /needs a pass|no such request/);
    // Control: the right one is taken; and a reader's pass does not write.
    assert.equal((await join(0, good(0))).error, undefined);
    assert.match((await s.ask(say(), sk)).error!, /read, not write/);
    assert.equal((await join(1, good(1))).error, undefined);
    assert.equal((await s.ask(say(), sk)).error, undefined);
    // A message is its writer's: neither changed, nor said in another's name, nor sent again, nor in another chat.
    const mine = signAsk(id, say(), sk, Date.now() + 10);
    assert.match((await s.ask(say(), undefined, { raw: { ...mine, text: 'other words' } })).error!, /not signed/);
    assert.match((await s.ask(say(), undefined, { raw: { ...mine, pubkey: chatPublic(chatKey()) } })).error!, /not signed/);
    assert.match((await s.ask(say(), sk, { chat: s.videos[1]!.m.contentId })).error!, /not signed/);
    assert.match((await s.ask(say(), sk, { at: Date.now() - 3_600_000 })).error!, /time on this request/);
    await sleep(3100);
    assert.equal((await s.ask(say(), undefined, { raw: mine })).error, undefined);
    const n = (await s.ask({ op: 'look' })).entries!.length;
    assert.equal((await s.ask(say(), undefined, { raw: mine })).error, undefined, 'sent again (its answer was lost): said so');
    assert.equal((await s.ask({ op: 'look' })).entries!.length, n, 'and it is there once');
    // What was deleted does not come back by sending it again once its writer has written something else.
    await sleep(3100);
    assert.equal((await s.ask(say(), sk)).error, undefined);
    await sleep(3100);
    const there = async () => (await s.ask({ op: 'look' })).entries!.map((e) => ('id' in e ? e.id : e.gone));
    const had = await there();
    assert.equal((await s.ask(say(), undefined, { raw: mine })).error, undefined, 'an older one sent again: it is in');
    assert.deepEqual(await there(), had, 'and is not written again');
  });

  it('what the key server sees of a purchase is not in what it sees of the pass; and a pass signed with a key of the buyer’s own is found out', async (t) => {
    const s = await setUp(t);
    const [a, b] = [s.viewer(s.m, await wallet(20)), s.viewer(s.m, await wallet(20))];
    await a.c.buy(1, 4, 'A');
    await b.c.buy(1, 4, 'B');
    const of = (op: string) => s.seen.filter((x) => JSON.parse(x.asked).op === op);
    const parts = (x: string) => new Set((x.match(/[0-9a-f]{12,}/g) ?? []).filter((h) => h !== s.m.contentId));
    assert.equal(of('buy').length, 2);
    for (const buy of of('buy')) {
      const its = parts(buy.asked + buy.answered);
      assert.ok(its.size >= 2, 'control: a purchase has a blinded number and a signature');
      for (const join of of('join')) assert.deepEqual([...parts(join.asked + join.answered)].filter((h) => its.has(h)), [], 'nothing of the purchase is in the pass');
      assert.ok(!JSON.parse(buy.asked).pubkey, 'a purchase names nobody');
    }
    const [other] = makeChat(TIERS).secrets;
    const { signBlinded } = await import('../src/lib/tickets.ts');
    s.front.change = (x) => (x.signature ? { ...x, signature: signBlinded(JSON.parse(s.seen.at(-1)!.asked).blinded, hexToBytes(other!)) } : x);
    const c = s.viewer(s.m, await wallet(20));
    await assert.rejects(c.c.buy(1, 4, 'C'), /not the one it signed for everybody/);
    assert.equal(of('join').length, 2, 'it is not shown');
  });

  it('what makes no sense is refused, and gets nothing', async (t) => {
    const s = await setUp(t);
    const sk = chatKey();
    const pass = ownTicket(hexToBytes(s.secrets[1]!), passFor(s.m.contentId, 1, chatPublic(sk)));
    assert.equal((await s.ask({ op: 'join', tier: 1, ...pass, nick: 'Eve' }, sk)).error, undefined);
    const { token } = await (await wallet(20)).pay(1);
    for (const tier of ['length', 'at', '2', 1.5, -1, 9, null, [2], {}]) {
      const a = await s.ask({ op: 'upgrade', tier: tier as number, token }, sk);
      assert.ok(a.error, `a step up to ${JSON.stringify(tier)}`);
      const b = await s.ask({ op: 'buy', tier: tier as number, blinded: 'a'.repeat(96), token });
      assert.ok(b.error && !b.signature, `a pass for ${JSON.stringify(tier)}`);
    }
    assert.equal(s.ks().purse(), 0, 'and nothing was taken');
    assert.equal((await s.ask({ op: 'join', tier: 1, ...pass, nick: 'Eve' }, sk)).you!.tier, 1);
    for (const raw of [null, [], 7, 'x', {}, { op: 'rule' }, { op: 'look', after: 'x' }, { op: 'say', text: {} }, { op: 'buy', tier: 1, blinded: 'f'.repeat(96), token }]) assert.ok((await s.ask({ op: 'look' }, undefined, { raw: { op: 'none', ...(raw as object), chat: s.m.contentId } })).now > 0, JSON.stringify(raw));
    assert.equal((await s.ask({ op: 'rule' } as never, s.code)).error, 'no such rule');
    const big = await fetch(`${s.m.keyServer}/chat/${s.m.contentId}`, { method: 'POST', body: padJson({ op: 'look' }, CHAT_REQUEST) + ' ' });
    assert.equal(((await big.json()) as ChatAnswer).error, 'malformed request', 'one byte too many');
  });

  it('through an OHTTP relay it works the same, and the key server never meets the viewer', async (t) => {
    const s = await setUp(t, TIERS, { server: { ohttp: true } });
    const relay = await startOhttpRelay({});
    t.after(() => relay.close());
    const base = s.ks().url;
    const paths: string[] = [];
    const oblivious = installOhttp({ relay: relay.url, check: 'off', keys: { [`${base}${GATEWAY_PATH}`]: await fetchGatewayPins(`${base}${GATEWAY_PATH}`) }, mode: 'prefer', fetch: (input, init) => (paths.push(new Request(input, init).url), directFetch(input, init)) });
    t.after(oblivious.uninstall);
    const c = new ChatClient({ contentId: s.m.contentId, keyServer: base, terms: s.m.chat!, unit: 'sat', store: memory(), wallet: await wallet(20) });
    await c.buy(1, 4, 'Ada');
    await c.say('hello');
    await c.look();
    assert.deepEqual(texts(c), ['Ada: hello']);
    assert.ok(paths.some((p) => p.startsWith(relay.url)), 'control: the relay was used');
    assert.deepEqual(paths.filter((p) => p.includes('/chat/')), [], 'no chat request went directly');
  });

  it('every request is of one size, and every answer; and a look at an open chat names nobody', async (t) => {
    const s = await setUp(t);
    const a = s.viewer(s.m, await wallet(40));
    await a.c.look();
    await a.c.buy(1, 4, 'A');
    await a.c.say('x'.repeat(900));
    await a.c.look();
    await a.c.buy(2, 6);
    await a.c.say('yes', { highlight: true }).catch(() => undefined);
    assert.ok(s.seen.length >= 7);
    for (const x of s.seen) assert.deepEqual([Buffer.byteLength(x.asked), Buffer.byteLength(x.answered)], [CHAT_REQUEST, CHAT_ANSWER]);
    for (const x of s.seen.filter((y) => JSON.parse(y.asked).op === 'look')) assert.deepEqual(Object.keys(JSON.parse(x.asked)).filter((k) => !['op', 'chat', 'after', 'pad'].includes(k)), []);
  });
});

describe('what is lost when an answer is', { skip: noMint, timeout: 120_000 }, () => {
  it('a purchase whose answer is lost is finished later, also by the next page and after a restart, and is paid once', async (t) => {
    const s = await setUp(t);
    const w = await wallet(40);
    const a = s.viewer(s.m, w);
    s.front.lose = 1;
    await assert.rejects(a.c.buy(1, 4, 'A'), NoAnswer);
    const [had, left] = [s.ks().purse(), w.balance];
    assert.ok(had > 0, 'control: it was paid');
    await assert.rejects(a.c.buy(1, 4, 'A'), /earlier purchase/);
    await s.stop();
    await s.start();
    const b = s.viewer(s.m, w, a.store);
    assert.equal(b.c.pending?.tier, 1);
    await b.c.finish();
    await b.c.say('in');
    assert.deepEqual([s.ks().purse(), w.balance], [had, left], 'nothing was paid again');
    // The step up, the same.
    s.front.lose = 1;
    await assert.rejects(b.c.buy(2, 6), NoAnswer);
    const [had2, left2] = [s.ks().purse(), w.balance];
    await b.c.finish();
    assert.deepEqual([b.c.tier, s.ks().purse(), w.balance], [2, had2, left2]);
  });

  it('also when the key server stops between taking the money and writing down what for', async (t) => {
    const s = await setUp(t, TIERS, { server: { crashAfterMintOnce: true } });
    const a = s.viewer(s.m, await wallet(20));
    await assert.rejects(a.c.buy(1, 4, 'A'), /simulated crash/);
    assert.ok(a.c.pending, 'it is kept, not taken for lost');
    await s.stop();
    await s.start({ crashAfterMintOnce: false });
    await a.c.finish();
    await a.c.say('in');
  });

  it('a request that did not arrive costs nothing: the money can be taken back', async (t) => {
    const s = await setUp(t);
    const w = await wallet(20);
    const a = s.viewer(s.m, w);
    s.front.drop = 1;
    await assert.rejects(a.c.buy(1, 4, 'A'), NoAnswer);
    assert.ok(w.balance <= 16);
    await a.c.giveUp();
    assert.ok(w.balance >= 18, `${w.balance} back`);
    assert.equal(a.c.pending, undefined);
    assert.equal(a.store.m.size, 0);
  });

  it('nothing is sold for money that is spent, too little, or was for something else; and what was refused comes back', async (t) => {
    const s = await setUp(t);
    const w = await wallet(60);
    const blinded = async (tier: number) => (await import('../src/lib/tickets.ts')).requestTicket(passFor(s.m.contentId, tier, chatPublic(chatKey()))).blinded;
    const { token } = await w.pay(4);
    const [one, two] = [await blinded(1), await blinded(1)];
    assert.ok((await s.ask({ op: 'buy', tier: 1, blinded: one, token })).signature, 'control');
    assert.ok((await s.ask({ op: 'buy', tier: 1, blinded: one })).signature, 'what is paid is given again, without a token');
    assert.match((await s.ask({ op: 'buy', tier: 1, blinded: two, token })).error!, /something else/);
    assert.match((await s.ask({ op: 'buy', tier: 2, blinded: await blinded(2), token: (await w.pay(4)).token })).error!, /insufficient/);
    const spent = (await w.pay(4)).token;
    await (await wallet(0)).receive(spent);
    const no = await s.ask({ op: 'buy', tier: 1, blinded: two, token: spent });
    assert.ok(no.error && !no.signature, 'spent elsewhere');
    const again = await s.ask({ op: 'buy', tier: 1, blinded: two, token: spent });
    assert.ok(again.error && !again.signature, 'also when it is asked for again');
    assert.match((await s.ask({ op: 'buy', tier: 1, blinded: two })).error!, /it costs 4/);
    // A chat that closes meanwhile: the payment comes back by itself.
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    await mod.c.rule({ act: 'close' });
    const before = w.balance;
    await assert.rejects(s.viewer(s.m, w).c.buy(1, 4, 'late'), /closed/);
    assert.ok(before - w.balance <= 2, // (the fees of two swaps)
      `${before - w.balance} lost`);
  });
});

describe('the creator decides', { skip: noMint, timeout: 120_000 }, () => {
  it('delete, mute, ban, words, slow mode, tiers, close; kept over a restart; nobody else may', async (t) => {
    const s = await setUp(t);
    const enter = async (tier: number, nick: string) => {
      const sk = chatKey();
      const r = await s.ask({ op: 'join', tier, ...ownTicket(hexToBytes(s.secrets[tier]!), passFor(s.m.contentId, tier, chatPublic(sk))), nick }, sk);
      assert.equal(r.error, undefined);
      return { who: r.you!.who, say: (text: string, id = messageId()) => s.ask({ op: 'say', id, text }, sk).then((x) => x.error), sk };
    };
    const [bob, eve, star] = [await enter(1, 'Bob'), await enter(1, 'Eve'), await enter(2, 'Star')];
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    const reader = s.viewer();
    const ids = [messageId(), messageId()];
    assert.equal(await bob.say('one', ids[0]), undefined);
    assert.equal(await eve.say('two', ids[1]), undefined);
    await reader.c.look();
    assert.deepEqual(texts(reader.c), ['Bob: one', 'Eve: two']);
    assert.match((await bob.say('at once'))!, /slow mode/);
    await mod.c.rule({ act: 'slow', seconds: 0 });
    await sleep(1100);
    assert.equal(await bob.say('three'), undefined);
    assert.match((await bob.say('four'))!, /slow mode/, 'never faster than one a second');

    await assert.rejects(s.viewer(s.m, undefined, memory(), bob.sk).c.rule({ act: 'slow', seconds: 9 }), /./, 'a member is no moderator');
    await mod.c.rule({ act: 'delete', id: ids[0]! });
    await reader.c.look();
    assert.deepEqual(texts(reader.c), ['Eve: two', 'Bob: three'], 'gone from who had read it');
    await mod.c.rule({ act: 'words', words: ['Badword', ' '] });
    await sleep(1100);
    assert.match((await bob.say('a bADwordy thing'))!, /not allowed/);
    await mod.c.rule({ act: 'mute', who: bob.who, minutes: 5 });
    assert.match((await bob.say('five'))!, /in 5 min/);
    const r = await mod.c.rule({ act: 'ban', who: eve.who });
    assert.deepEqual(r.banned, [{ who: eve.who, nick: 'Eve' }]);
    assert.match((await eve.say('six'))!, /banned/);
    await reader.c.look();
    assert.deepEqual(texts(reader.c), ['Bob: three'], 'with all it wrote');
    await mod.c.rule({ act: 'from', tier: 2 });

    await s.stop();
    await s.start();
    assert.match((await eve.say('seven'))!, /banned/);
    assert.match((await s.ask({ op: 'join', tier: 1, ...ownTicket(hexToBytes(s.secrets[1]!), passFor(s.m.contentId, 1, chatPublic(eve.sk))), nick: 'Not Eve' }, eve.sk)).error!, /banned/);
    assert.equal(await star.say('stars only'), undefined);
    await mod.c.rule({ act: 'unban', who: bob.who });
    assert.match((await bob.say('eight'))!, /only "Star"/);
    await mod.c.rule({ act: 'from', tier: 0 });
    assert.match((await bob.say('badword'))!, /not allowed/);
    assert.equal(await bob.say('nine'), undefined);
    const fresh = s.viewer();
    await fresh.c.look();
    assert.deepEqual(texts(fresh.c), ['Bob: three', 'Star: stars only', 'Bob: nine']);
    await mod.c.rule({ act: 'close' });
    await sleep(1100);
    assert.match((await star.say('ten'))!, /closed/);
    await fresh.c.look();
    assert.equal(fresh.c.state.closed, true);
    // The code is taken back: its file deleted, and the program started again.
    await s.stop();
    await rm(moderatorFile(s.out));
    await s.start();
    assert.ok(await until(() => existsSync(moderatorFile(s.out))), 'there is a new code');
    await assert.rejects(mod.c.rule({ act: 'open' }), /needs a pass/);
    const next = s.viewer(s.m, undefined, memory(), await moderatorKey(s.out));
    assert.equal((await next.c.rule({ act: 'open' })).state!.closed, false);
  });

  it('a chat for holders of a pass is read by nobody else', async (t) => {
    const s = await setUp(t, { ...TIERS, open: false });
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    await mod.c.say('for members');
    await assert.rejects(s.viewer().c.look(), /needs a pass/);
    assert.match((await s.ask({ op: 'look' }, chatKey())).error!, /needs a pass/);
    const a = s.viewer(s.m, await wallet(10));
    await a.c.buy(0, 1, 'R');
    await a.c.look();
    assert.deepEqual(texts(a.c), ['Creator: for members']);
  });

  it('it closes when the creator said it would', async (t) => {
    const s = await setUp(t, { ...TIERS, hours: 1 }, { createdAt: new Date(Date.now() - 3_601_000).toISOString() });
    assert.match((await s.ask({ op: 'buy', tier: 1, blinded: 'a'.repeat(96), token: 'cashuB' })).error!, /closed/);
    assert.equal((await s.ask({ op: 'look' })).state!.closed, true);
  });

  it('what is written is one line of text, of a size; and what is kept is bounded', async (t) => {
    const s = await setUp(t);
    const mod = s.viewer(s.m, undefined, memory(), s.code);
    await mod.c.say('<img src=x onerror=alert(1)>\n\u202egnp.exe\u0007\u200b', { as: '<b>\u202eA</b>' });
    const r = s.viewer();
    await r.c.look();
    assert.deepEqual([r.c.messages[0]!.text, r.c.messages[0]!.nick], ['<img src=x onerror=alert(1)> gnp.exe', '<b>A</b>'], 'as it was written, without what hides or turns text around');
    await assert.rejects(mod.c.say('é'.repeat(501)), /1 to 1000 bytes/);
    await assert.rejects(mod.c.say(' \u200b '), /1 to 1000 bytes/);
    for (let i = 0; i < 320; i++) await mod.c.say(`${i} ${'y'.repeat(300)}`);
    await r.c.look();
    assert.equal(r.c.messages.at(-1)!.text.split(' ')[0], '319', 'one that was away reads on to the newest, some at a time');
    const late = s.viewer();
    await late.c.look();
    assert.ok(late.c.messages.length > 20 && late.c.messages.at(-1)!.text.startsWith('319 '));
    const { StateDb } = await import('../src/lib/state-db.ts');
    await s.stop();
    const db = new StateDb(join(s.out, 'ks.db'));
    assert.equal(db.table(`chat-log:${s.m.contentId}`).size(), 300);
    db.close();
  });
});

describe('making a video or a stream with a chat', { timeout: 60_000 }, () => {
  it('its tiers are signed with it, and the secrets of the passes stay with the creator', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const source = join(dir, 'in.mp4');
    await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-t', '4', '-pix_fmt', 'yuv420p', source]);
    const creator = generateCreatorKeys();
    const make = (chat?: ChatSetting) => packageContent({ input: source, title: 'a video', keyServer: 'http://127.0.0.1:1', mints: ['http://127.0.0.1:2'], unit: 'sat', segmentSeconds: 4, pricePerSegment: 1, creator, outDir: dir, chat });
    const { contentId } = await make(chatSetting(true));
    const pub = await readFile(join(dir, 'public', contentId, 'manifest.json'), 'utf8');
    const signed = JSON.parse(pub) as SignedManifest;
    assert.equal(verifyManifest(signed).ok, true);
    assert.deepEqual(signed.manifest.chat!.tiers.map((x) => [x.name, x.price]), [['Chat', 10], ['Supporter', 50]]);
    const { secrets } = JSON.parse(await readFile(join(dir, 'private', contentId, 'chat.json'), 'utf8')) as { secrets: string[] };
    assert.deepEqual(secrets.map((x) => ticketPublic(hexToBytes(x))), signed.manifest.chat!.tiers.map((x) => x.key));
    for (const x of [...secrets, await moderatorKey(dir)]) assert.ok(!pub.includes(x));
    if (process.platform !== 'win32') for (const f of [join(dir, 'private', contentId, 'chat.json'), moderatorFile(dir)]) assert.equal((await stat(f)).mode & 0o077, 0, `${f} is the creator's alone`);
    const none = await make();
    assert.equal('chat' in none.signed.manifest, false);
    assert.equal(existsSync(join(dir, 'private', none.contentId, 'chat.json')), false);
  });

  it('a stream has one while it runs and after; a changed price is found out', { skip: noMint }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const creator = generateCreatorKeys();
    const ks = await startKeyServer({ outDir: dir, mintUrl: MINT, stateFile: ':memory:', log: () => {}, ohttp: false });
    clean.add(() => ks.close());
    const live = await startLive({ generateSeconds: 3, segmentSeconds: 1, title: 't', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: dir, chat: chatSetting({ tiers: [{ name: 'Chat', price: 2 }] }) });
    await live.firstSegment;
    assert.equal(verifyLiveStart(live.start, creator.publicKey).ok, true);
    assert.equal(verifyLiveStart({ ...live.start, body: { ...live.start.body, chat: { ...live.start.body.chat!, open: false } } }, creator.publicKey).ok, false);
    const terms = liveManifest(live.start.body).chat!;
    const c = new ChatClient({ contentId: live.streamId, keyServer: ks.url, terms, unit: 'sat', store: memory(), wallet: await wallet(10) });
    await c.buy(0, 2, 'Ada');
    await c.say('while it runs');
    await live.done;
    await c.look();
    assert.deepEqual([texts(c), c.state.closed], [['Ada: while it runs'], false]);
  });
});

describe('without tiers', { timeout: 60_000 }, () => {
  it('there is no chat, and nothing else is different', { skip: noMint }, async (t) => {
    const s = await setUp(t, null);
    assert.equal('chat' in s.m, false);
    const r = await fetch(`${s.m.keyServer}/chat/${s.m.contentId}`, { method: 'POST', body: padJson({ op: 'look', chat: s.m.contentId }, CHAT_REQUEST) });
    assert.equal(r.status, 404);
    assert.equal((await fetch(`${s.m.keyServer}/chat/${'0'.repeat(32)}`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${s.m.keyServer}/content/${s.m.contentId}/key/0`)).status, 402);
  });
  it('a creator writes a name and a price; what makes no sense is refused, also in a signed manifest', async () => {
    assert.equal(chatSetting(undefined), undefined);
    assert.equal(chatSetting(false), undefined);
    assert.equal(chatSetting(true)!.tiers.length, 2);
    assert.deepEqual(chatSetting({ tiers: [{ name: 'In', price: 5 }, { name: 'Up', price: 9 }] }), { tiers: [{ name: 'In', price: 5, can: ['post'] }, { name: 'Up', price: 9, can: ['post', 'highlight', 'fast'] }], open: true, hours: 0 });
    for (const bad of [{ tiers: [] }, { tiers: [{ name: 'A', price: 0 }] }, { tiers: [{ name: 'A', price: 5 }, { name: 'B', price: 5 }] }, { tiers: [{ name: '', price: 5 }] }, { tiers: [{ name: 'A', price: 1, can: ['rule'] }] }, { hours: -1 }, { open: 'yes' }]) assert.throws(() => chatSetting(bad), /chat: /, JSON.stringify(bad));
    const keys = generateCreatorKeys();
    const v = makeVideo({ segments: 1, bytes: 16, creator: keys });
    const { terms } = makeChat(TIERS);
    assert.equal(verifyManifest(signManifest({ ...v.manifest, chat: terms }, keys.privateKeyPem)).ok, true);
    assert.equal(verifyManifest(signManifest({ ...v.manifest, chat: { ...terms, tiers: terms.tiers.map((x) => ({ ...x, key: 'no' })) } }, keys.privateKeyPem)).ok, false);
    const signed = signManifest({ ...v.manifest, chat: terms }, keys.privateKeyPem);
    signed.manifest.chat!.tiers[0]!.price = 0.5;
    assert.equal(verifyManifest(signed).ok, false, 'nobody but the creator changes a price');
  });
});
