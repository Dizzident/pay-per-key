/** REVIEW15: ChannelPayer.tell. Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { keyServer } from './maxreview3-lib.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, wallet } from './reviewret-lib.ts';

it('a key server that has lost its records late in a channel: the viewer watches on, through a new channel', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  // The same key, twice: the second knows nothing of the first's channels.
  const one = await keyServer(clean, MINT, 16, { channels: {} });
  const two = await keyServer(clean, MINT, 16, { sk: one.key.sk, channels: {} });
  let to = one;
  const line = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const [, , id] = new URL(to.keyUrl(0)).pathname.split('/');
    const url = req.url!.replace(/^\/content\/[^/]+/, `/content/${id}`);
    const r = await fetch(to.ks.url + url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(x-|content-type)/.test(k))) as Record<string, string>, ...(body.length && { body }) });
    res.writeHead(r.status).end(Buffer.from(await r.arrayBuffer()));
  });
  clean.add(line.close);
  const payer = await ChannelPayer.load(await wallet(200));
  const buy = () => payer.buy(line.url, one.keyUrl(0).replace(one.ks.url, line.url), 1, { capacity: 16, lifetime: 3600, scope: 'one viewing' }).then((r) => String(r.res.status), (e: Error) => e.message);
  assert.equal(await buy(), '200', 'control');
  const real = Date.now;
  clean.add(() => void (Date.now = real));
  Date.now = () => real() + 52 * 60_000; // 8 minutes left of the hour: enough to pay from, less than the 10 for an opening
  to = two;
  const got = await buy();
  t.diagnostic(`${got}; the try after it: ${await buy()}`);
  assert.equal(got, '200');
});

it('a server that does not answer an opening holds up payments to others no longer than one time limit', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const good = await keyServer(clean, MINT, 16, { channels: {} });
  const other = await keyServer(clean, MINT, 16, { channels: {} });
  const line = await listen(async (req, res) => {
    if (req.url === '/channel/open') return; // (takes it, and says nothing)
    const r = await fetch(good.ks.url + req.url);
    res.writeHead(r.status).end(Buffer.from(await r.arrayBuffer()));
  });
  clean.add(line.close);
  const payer = await ChannelPayer.load(await wallet(200), undefined, { timeoutMs: 3000 });
  const want = { capacity: 16, lifetime: 3600 };
  assert.equal((await payer.buy(other.ks.url, other.keyUrl(0), 1, want)).res.status, 200);
  const hanging = payer.buy(line.url, good.keyUrl(0).replace(good.ks.url, line.url), 1, want).catch((e: Error) => e);
  await new Promise((r) => setTimeout(r, 300));
  const began = performance.now();
  assert.equal((await payer.buy(other.ks.url, other.keyUrl(1), 1, want)).res.status, 200);
  const ms = performance.now() - began;
  await hanging;
  t.diagnostic(`a payment on an open channel to another server waited ${Math.round(ms)} ms (limit for one request: 3000; by default 30000)`);
  assert.ok(ms < 3500);
});
