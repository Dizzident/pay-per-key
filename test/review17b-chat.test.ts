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
describe('review 17, second look: chat', { skip: noMint, timeout: 100_000 }, () => {
  it('S1: who has paid gets in, also with a name that has a blocked word in it', async (t) => {
    const s = await setUp(t);
    await s.viewer(s.m, undefined, memory(), s.code).c.rule({ act: 'words', words: ['ass'] });
    const w = await wallet(20);
    const a = s.viewer(s.m, w);
    const e = await a.c.buy(1, 4, 'Cassandra').then(() => undefined, (x: Error) => x);
    const again = s.viewer(s.m, w, a.store);
    const e2 = await again.c.say('hello').then(() => undefined, (x: Error) => x);
    assert.equal(e2, undefined, `paid ${20 - w.balance}; on buying: ${e?.message}; on the next page: ${e2?.message}`);
  });
  it('S3: a message sent again after another one from a second tab is not an error', async (t) => {
    const s = await setUp(t);
    const a = s.viewer(s.m, await wallet(30));
    await a.c.buy(2, 10, 'Ada');
    const id = messageId();
    s.front.lose = 1;
    await assert.rejects(a.c.say('one', { id }), NoAnswer);
    await sleep(1100);
    await s.viewer(s.m, undefined, a.store).c.say('two');
    await sleep(1100);
    await a.c.say('one', { id });
  });
});
