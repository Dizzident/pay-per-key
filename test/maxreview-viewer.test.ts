/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the viewer's side: asking again for a paid segment (4d552c0)
 * and what fake seeders can cost a device (a7c544b). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaymentRequest } from '@cashu/cashu-ts';
import { kvCounters, newMnemonic, seedOptions } from '../src/lib/seed-wallet.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { DAY_LOSSES, SeederBook } from '../src/web/seeder-book.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { MINT, Cleanup, host, listen, makeVideo, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { mintProxy, putVideo } from './maxreview-lib.ts';

const asks = (mint: string) => new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA();

describe('asking again for a segment that was paid for', { skip: noMint, timeout: 90_000 }, () => {
  it('also works while the seeder is still waiting for the mint: it has the money, so it serves', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-mr-viewer-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const video = makeVideo({ segments: 3 });
    const free = await host([video]);
    clean.add(free.close);
    let paid = 0;
    let slowed = 0;
    // The mint takes the seeder's token in at once; its answer takes 3 s (a busy mint, a slow line, one retry).
    const slow = await mintProxy({ after: async (c) => void (c.path.startsWith('/v1/swap') && paid === 1 && !slowed++ && (await sleep(3000))) });
    clean.add(slow.close);
    const h = await startSeeder({ name: 'H', dir: join(root, 's'), nostrSk: newSk(), channelSk: newSk(), mintUrl: slow.url, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
    clean.add(() => h.close());
    await h.seed(video.manifestSha256, [free.url]);
    // The viewer's connection to it drops a second after the paid request (a tunnel, a phone changing networks).
    const way = await listen(async (req, res) => {
      const token = req.headers['x-cashu'];
      const r = fetch(h.url + req.url!, { headers: typeof token === 'string' ? { 'X-Cashu': token } : {} });
      if (typeof token === 'string' && ++paid === 1) return void (void r.catch(() => undefined), await sleep(1000), res.destroy());
      const a = await r;
      res.writeHead(a.status, { 'X-Cashu': a.headers.get('x-cashu') ?? '', 'X-Reason': a.headers.get('x-reason') ?? '' }).end(Buffer.from(await a.arrayBuffer()));
    });
    clean.add(way.close);
    const w = await ViewerWallet.open(slow.url);
    await w.topUp(30);
    const events: SessionEvent[] = [];
    let kept: unknown;
    const book = new SeederBook({ get: () => kept, set: (d) => void (kept = d) });
    const s = new KeySession(video.manifest, 'http://127.0.0.1:1/manifest.json', w, {
      budget: 20, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e), sources: () => [], seeders: () => [{ url: way.url, price: 1 }], seederBook: book,
    });
    const got = await s.fetchCipher(0).then(() => 'served', (e: Error) => e.message);
    const told = events.flatMap((e) => (e.type === 'mirror' && e.detail ? [e.detail] : [])).join('; ');
    t.diagnostic(`${got}; the seeder earned ${h.stats.earned}, sold ${h.stats.segmentsSold}; ${told}; ${JSON.stringify(kept ?? {})}`);
    assert.equal(h.stats.earned, 1, 'control: the seeder was paid');
    assert.equal(got, 'served', 'SEEDING.md, "Asking again": "The seeder knows the token by its hash and serves the segment again"');
    assert.equal(book.refuses(way.url), undefined, 'and an honest seeder is not blamed');
  });
});

describe('a segment that was paid for, when the viewer’s whole line fails', { skip: noMint, timeout: 120_000 }, () => {
  it('for 40 seconds (a tunnel) is asked for again once the line is back', async (t) => {
    const viewing = async (downMs: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const root = await mkdtemp(join(tmpdir(), 'ppk-mr-tunnel-'));
      clean.add(() => rm(root, { recursive: true, force: true }));
      const video = makeVideo({ segments: 3 });
      const free = await host([video]);
      clean.add(free.close);
      const h = await startSeeder({ name: 'H', dir: join(root, 's'), nostrSk: newSk(), channelSk: newSk(), mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
      clean.add(() => h.close());
      await h.seed(video.manifestSha256, [free.url]);
      // One line to the mint and to the seeder, as in the app (through its OHTTP relay). It fails as the paid answer is on its way.
      let until = 0;
      let paid = 0;
      const line = (to: string) =>
        listen(async (req, res) => {
          if (Date.now() < until) return void res.destroy();
          const chunks: Buffer[] = [];
          for await (const x of req) chunks.push(x as Buffer);
          const token = req.headers['x-cashu'];
          const r = await fetch(to + req.url!, { method: req.method, headers: { ...(typeof token === 'string' && { 'X-Cashu': token }), ...(req.method === 'POST' && { 'Content-Type': 'application/json' }) }, ...(req.method === 'POST' && { body: new Uint8Array(Buffer.concat(chunks)) }) });
          const b = Buffer.from(await r.arrayBuffer());
          if (typeof token === 'string' && !paid++) return void ((until = Date.now() + downMs), res.destroy());
          res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '', 'X-Cashu': r.headers.get('x-cashu')?.replaceAll(MINT, mint.url) ?? '', 'X-Reason': r.headers.get('x-reason') ?? '' }).end(b);
        });
      const mint = await listen((req, res) => handler(req, res));
      clean.add(mint.close);
      const direct = await line(MINT);
      clean.add(direct.close);
      const handler: Parameters<typeof listen>[0] = (req, res) => {
        if (Date.now() < until) return void res.destroy();
        const chunks: Buffer[] = [];
        req.on('data', (x: Buffer) => chunks.push(x)).on('end', () =>
          void fetch(MINT + req.url!, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(req.method === 'POST' && { body: new Uint8Array(Buffer.concat(chunks)) }) }).then(async (r) => res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text()), () => res.destroy()),
        );
      };
      const seeder = await line(h.url);
      clean.add(seeder.close);
      const w = await wallet(30);
      const events: SessionEvent[] = [];
      const s = new KeySession(video.manifest, 'http://127.0.0.1:1/manifest.json', Object.assign(w, {}), {
        budget: 20, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e), sources: () => [], seeders: () => [{ url: seeder.url, price: 1 }],
      });
      // (The wallet's own way to the mint is that line too.)
      const real = globalThis.fetch;
      globalThis.fetch = ((u: Parameters<typeof fetch>[0], o?: RequestInit) => (String(u instanceof Request ? u.url : u).startsWith(`${MINT}/v1/`) && Date.now() < until ? Promise.reject(new TypeError('fetch failed')) : real(u, o))) as typeof fetch;
      clean.add(() => void (globalThis.fetch = real));
      const start = Date.now();
      let got = 'nothing';
      // The player asks for the segment again and again, as it does.
      while (got !== 'served' && Date.now() - start < downMs + 12_000) (got = await s.fetchCipher(0).then(() => 'served', (e: Error) => e.message)), got !== 'served' && (await sleep(500));
      const said = events.flatMap((e) => (e.type === 'mirror' && e.detail ? [e.detail] : []));
      s.pageGone();
      const out = { got, sec: Math.round((Date.now() - start) / 1000), earned: h.stats.earned, spent: s.spent, said: [...new Set(said)].slice(0, 5) };
      await clean.run();
      return out;
    };
    const [dropped, tunnel] = [await viewing(0), await viewing(40_000)];
    t.diagnostic(`only the answer lost: ${JSON.stringify(dropped)}`);
    t.diagnostic(`the line down for 40 s: ${JSON.stringify(tunnel)}`);
    assert.deepEqual([dropped.got, dropped.earned], ['served', 1], 'control: a connection that drops');
    assert.equal(tunnel.earned, 1, 'control: the seeder was paid');
    assert.equal(tunnel.got, 'served', 'SEEDING.md, "Asking again", names "a tunnel, a relay that restarts"; the seeder knows the token for five minutes, but it is never asked');
  });
});

describe('fake seeders', { skip: noMint, timeout: 90_000 }, () => {
  it('that keep a token in a payment under way cost a device four prices a day as well, not two for each viewing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const video = makeVideo({ segments: 6 });
    // What a mint says of a token that is in a Lightning payment held open (test/token-seeder-pending.test.ts does it with
    // a real one): the swap is refused with 11002, the state is PENDING.
    let taken = 0;
    const m = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const json = (status: number, x: unknown) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
      if (holding && req.url === '/v1/swap') return json(400, { detail: 'proofs are pending.', code: 11002 });
      if (holding && req.url === '/v1/checkstate') return json(200, { states: (JSON.parse(body.toString()) as { Ys: string[] }).Ys.map((Y) => ({ Y, state: 'PENDING', witness: null })) });
      if (holding && req.url === '/v1/restore') return json(200, { outputs: [], signatures: [] });
      const r = await fetch(MINT + req.url!, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(req.method === 'GET' ? {} : { body: new Uint8Array(body) }) });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
    });
    let holding = false;
    clean.add(m.close);
    const fake = async () => {
      const f = await listen((req, res) => {
        if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': asks(m.url) }).end('payment required');
        taken++;
        holding = true;
        res.writeHead(503).end('busy');
      });
      clean.add(f.close);
      return { url: f.url, price: 1 };
    };
    const w = await ViewerWallet.open(m.url);
    await w.topUp(60);
    let kept: unknown;
    const viewings = 6;
    for (let v = 0; v < viewings; v++) {
      const fakes = [await fake(), await fake()];
      const s = new KeySession(video.manifest, 'http://127.0.0.1:1/manifest.json', w, {
        budget: 30, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined, sources: () => [], seeders: () => fakes,
        seederBook: new SeederBook({ get: () => kept, set: (d) => void (kept = JSON.parse(JSON.stringify(d))) }),
      });
      for (const i of [0, 1]) {
        holding = false;
        await assert.rejects(s.fetchCipher(i));
      }
      s.pageGone(); // the page is closed
    }
    clean.add(async () => ((holding = false), await sleep(3000))); // (so that the take-backs still waiting end, and the process with them)
    t.diagnostic(`${taken} tokens of 1 sat taken in ${viewings} viewings, each with two new names; written down on the device: ${JSON.stringify(kept ?? {})}`);
    assert.ok(taken <= DAY_LOSSES, `SEEDING.md, "Fake seeders": "four prices a day for each device, not two for each viewing"`);
  });
});

describe('a wallet from words', { skip: noMint, timeout: 60_000 }, () => {
  it('can tell, as any wallet, that a token it gave was spent by the other side', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const answers: Record<string, unknown> = {};
    const kv = new Map<string, string>();
    for (const words of [false, true]) {
      const w = await ViewerWallet.open(MINT, words ? { walletOptions: seedOptions(newMnemonic(), kvCounters({ get: (k) => kv.get(k) ?? null, set: (k, v) => void kv.set(k, v) }, 'c:')) } : {});
      await w.topUp(20);
      const { token, takeBack } = await w.pay(3);
      await (await wallet(0)).receive(token); // the other side takes it
      answers[words ? 'words' : 'random'] = await takeBack();
    }
    t.diagnostic(JSON.stringify(answers));
    assert.deepEqual(answers.random, { spent: true }, 'control');
    assert.deepEqual(answers.words, { spent: true }, '"unsure" for ever: whoever asks back tries again and again, and never learns that the money is gone');
  });
});

describe('a key paid for with a token (the default way)', { skip: noMint, timeout: 90_000 }, () => {
  /** A viewing through a line that ends the first paid request: before the key server has it, or before its answer is back. */
  const viewing = async (clean: Cleanup, cut: 'request' | 'answer' | 'none') => {
    const out = await mkdtemp(join(tmpdir(), 'ppk-mr-key-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    let ks: Awaited<ReturnType<typeof startKeyServer>> | undefined;
    let paid = 0;
    const line = await listen(async (req, res) => {
      const token = req.headers['x-cashu'];
      const first = typeof token === 'string' && ++paid === 1;
      if (first && cut === 'request') return res.destroy();
      const r = await fetch(ks!.url + req.url!, { headers: typeof token === 'string' ? { 'X-Cashu': token } : {} });
      const body = Buffer.from(await r.arrayBuffer());
      if (first && cut === 'answer') return res.destroy();
      res.writeHead(r.status, { ...(r.headers.get('x-cashu') && { 'X-Cashu': r.headers.get('x-cashu')! }) }).end(body);
    });
    clean.add(line.close);
    const video = makeVideo({ segments: 3, keyServer: line.url });
    await putVideo(out, video);
    ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:' });
    clean.add(() => ks!.close());
    const free = await host([video]);
    clean.add(free.close);
    const w = await wallet(30);
    const s = new KeySession(video.manifest, 'http://127.0.0.1:1/manifest.json', w, { budget: 20, mode: 'online', onEvent: () => undefined, sources: (i) => [`${free.url}/${video.manifest.segments[i]!.cipherSha256}`] });
    const got = await s.buyKey(0).then(() => 'bought', (e: Error) => e.message);
    await sleep(1000);
    return { got, gone: 30 - w.balance, inBudget: s.spent, earned: ks.stats.keysSold };
  };

  it('is not lost, nor left out of the viewer’s budget, when the line fails before the key server has it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const fine = await viewing(clean, 'none');
    assert.ok(fine.got === 'bought' && fine.inBudget === 1, `control: ${JSON.stringify(fine)}`);
    const [request, answer] = [await viewing(clean, 'request'), await viewing(clean, 'answer')];
    t.diagnostic(`the request never arrived: ${JSON.stringify(request)}; the answer was lost: ${JSON.stringify(answer)}`);
    // (A take-back costs the mint's fee, so one sat may go.)
    const wrong = [
      request.gone > 1 && `nobody has the money: ${request.gone} sat are in a token that is unspent and written down nowhere`,
      answer.earned === 1 && answer.inBudget < 1 && `the key server took 1 sat, and the budget for this video counts ${answer.inBudget}`,
    ].filter(Boolean);
    assert.deepEqual(wrong, []);
  });
});
