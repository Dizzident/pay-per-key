/** A relay that strangers fill: it makes room by itself, from the day of the flood, and what came on other days stays. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { KIND, pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';

const newSk = () => bytesToHex(generateSecretKey());
const video = (d: string, o: { sk?: string; bytes?: number; at?: number } = {}) => sign({ kind: KIND.video, content: '', ...(o.at && { created_at: o.at }), tags: [['d', d], ['title', 'x'.repeat(o.bytes ?? 100)]] }, o.sk ?? newSk());

async function publish(url: string, events: (NostrEvent & { day?: number })[]) {
  const ws = new WebSocket(url);
  await new Promise((r) => ws.once('open', r));
  const said: [boolean, string][] = [];
  for (const ev of events) {
    const answer = new Promise<[boolean, string]>((r) => ws.once('message', (m: Buffer) => r((JSON.parse(m.toString()) as [string, string, boolean, string]).slice(2) as [boolean, string])));
    ws.send(JSON.stringify(['EVENT', ev]));
    said.push(await answer);
  }
  ws.terminate();
  return said;
}

describe('a relay that a stranger fills', { timeout: 60_000 }, () => {
  it('takes new events afterwards by itself, keeps what came on other days, and its file stays small', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-full-'));
    const real = Date.now;
    let days = 0;
    Date.now = () => real() + days * 86_400_000;
    t.after(async () => ((Date.now = real), await rm(dir, { recursive: true, force: true })));
    const dataFile = join(dir, 'relay.jsonl');
    const named = newSk();
    const start = () => startRelay({ name: 'R', dataFile, crowdedPow: 0 /* (a flood that did the work) */, maxBytes: 200_000, lasting: () => (ev) => ev.pubkey === pubkeyOf(named) });
    let r = await start();
    const has = (...ds: string[]) => ds.filter((d) => r.events().some((e) => e.tags[0]![1] === d));
    await publish(r.url, [video('old-1'), video('old-2')]);
    days = 1;
    await publish(r.url, [video('named', { sk: named })]);
    const flood = await publish(r.url, Array.from({ length: 700 }, (_, i) => video(`flood-${i}`, { bytes: 3000 })));
    assert.ok(flood.every(([ok]) => ok), 'it never says that it is full');
    days = 2;
    assert.deepEqual((await publish(r.url, [{ ...video('new'), day: 1 }]))[0], [true, '']);
    await publish(r.url, Array.from({ length: 40 }, (_, i) => video(`more-${i}`, { bytes: 1000 })));
    const kept = ['old-1', 'old-2', 'named', 'new'];
    const bytes = (await stat(dataFile)).size;
    t.diagnostic(`2 MB sent to a relay that holds 200 kB: it holds ${r.events().length} events; its file has ${bytes} bytes`);
    assert.deepEqual(has(...kept), kept);
    assert.ok(bytes < 1_700_000, `the file: ${bytes}`);
    await r.close();
    await appendFile(dataFile, '{"id":"cut sho');
    r = await start();
    assert.deepEqual(has(...kept), kept, 'after a restart, and a line cut short');
    assert.equal((await publish(r.url, [video('after')]))[0]![0], true);
    await r.close();
    r = await start();
    assert.deepEqual(has('after', ...kept), ['after', ...kept]);
    // Nothing but lasting ones: then it is full.
    assert.match((await publish(r.url, [video('huge', { bytes: 210_000 })]))[0]![1], /full/);
    await r.close();
  });

  it('keeps the old version of an event for which there is no room any more', async () => {
    const sk = newSk();
    const r = await startRelay({ name: 'R', crowdedPow: 0, maxBytes: 5_000 });
    const at = Math.floor(Date.now() / 1000);
    await publish(r.url, [video('v', { sk, at })]);
    assert.match((await publish(r.url, [video('v', { sk, at: at + 1, bytes: 6_000 })]))[0]![1], /full/);
    assert.equal(r.events()[0]?.created_at, at);
    await r.close();
  });
});
