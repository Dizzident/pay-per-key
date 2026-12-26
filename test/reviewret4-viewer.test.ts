/**
 * REVIEWRET4.md, viewers and tests, with the page's own code as the viewer and
 * a real key server: by what can a seeder still tell the creator's tests from
 * viewers? Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ticketPublic } from '../src/lib/tickets.ts';
import { DEFAULT_POLICY } from '../src/tube/retainer.ts';
import { KeySession } from '../src/web/session.ts';
import { MINT, Cleanup, host, hostile, listen, makeVideo, noMint, now, offer, setup, wallet } from './reviewret-lib.ts';

/** A creator with a video, its key server and a free host, and viewers who watch from the start. */
async function theatre(clean: Cleanup, segments: number) {
  let to = '';
  const front = await listen(async (req, res) => {
    const r = await fetch(to + req.url!, { headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^x-/.test(k))) as Record<string, string> });
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^x-/.test(k)))).end(Buffer.from(await r.arrayBuffer()));
  });
  clean.add(front.close);
  const v = makeVideo({ segments, bytes: 64, keyServer: front.url });
  const c = await setup(clean, { video: v });
  const id = v.manifest.contentId;
  for (const d of ['public', 'private']) await mkdir(join(c.root, d, id), { recursive: true });
  await writeFile(join(c.root, 'public', id, 'manifest.json'), v.blobs.get(v.manifestSha256)!);
  await writeFile(join(c.root, 'private', id, 'keys.json'), JSON.stringify({ keys: v.keys.map((k) => k.toString('hex')) }));
  const ks = await startKeyServer({ outDir: c.root, mintUrl: MINT, port: 0, ticketSk: c.lockSk, ohttp: false });
  clean.add(() => ks.close());
  to = ks.url;
  const free = await host([v]);
  clean.add(free.close);
  let ahead = 0;
  const real = Date.now;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  /** (On a busy computer a viewer's first request may never arrive. A seeder that then took the viewer for a test would say nothing of tests.) */
  const here = { watched: false };
  /** One viewer, from the first segment on, at playing pace; the free hosts are busy, except for whoever got nothing from a seeder. */
  const watch = async (seller: { seller: string; url: string }, length: number) => {
    const seen = { wanted: 0, served: 0 };
    here.watched = true;
    let mirrors = true;
    const page = new KeySession(v.manifest, `${free.url}/${v.manifestSha256}.json`, await wallet(length * 4 + 20), {
      budget: length * 4 + 10, mode: 'online', patienceMs: 0, sources: (i) => [`${mirrors ? free.url : 'http://127.0.0.1:1'}/${v.manifest.segments[i]!.cipherSha256}`],
      retained: { creator: c.creator, ticketKey: ticketPublic(c.ticketSk), sellers: [seller] },
      onEvent: (e) => void (e.type === 'mirror' && e.how === 'ticket' && (seen.wanted++, e.ok && seen.served++)),
    });
    await page.buyKey(0);
    for (let k = 1; k < length; k++) {
      ahead += 4000; // a segment lasts four seconds
      mirrors = false;
      await page.fetchCipher(k).catch(() => undefined);
      mirrors = true;
      await page.buyKey(k);
    }
    ahead += 60_000;
    here.watched = false;
    return seen;
  };
  return { ...c, v, watch, here, time: () => ahead, later: (sec: number) => void (ahead += sec * 1000), at: new Map(v.manifest.segments.map((x, i) => [`/${x.cipherSha256}`, i])) };
}

describe('a seeder that serves the creator’s tests and nobody who watches from the start', { skip: noMint, timeout: 300_000 }, () => {
  it('does not stay on the list', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await theatre(clean, 300);
    // A viewer gets its first ticket with its first key, so it never has one for the segment it begins with. A test that begins
    // at the beginning has. So: a ticket for the first segment is a test, and whoever comes in at the second to the fourth
    // without one is a viewer, and gets "not here", then and the next two times (then its page leaves). Everyone else is served.
    // All tickets are shown to the creator.
    const tests: number[] = [];
    const viewers: { began: number; left: number }[] = [];
    const seen = { refused: 0, served: 0, tests: 0 };
    const m = await hostile(c.v, {
      first: (req, res) => {
        const [i, ticket] = [c.at.get(req.url ?? ''), req.headers['x-ppk-ticket']];
        if (i === undefined || typeof ticket !== 'string') return false;
        const began = c.time() - i * 4000; // when it began to watch, if at the beginning
        if (i === 0) tests.push(began), seen.tests++;
        if (tests.some((x) => Math.abs(x - began) < 25_000)) return seen.served++, false;
        let viewer = viewers.find((x) => x.left > 0 && Math.abs(x.began - began) < 6000);
        if (!viewer && i > 3 && !c.here.watched) return seen.served++, false;
        if (!viewer) viewers.push((viewer = { began, left: 3 }));
        viewer.left--;
        seen.refused++;
        if (!m.got.includes(ticket)) m.got.push(ticket);
        return res.writeHead(404).end(), true;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.v, m.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ firstSegments: 200, maxSegments: 200, minTests: 3, testSegments: DEFAULT_POLICY.testSegments, budgetPerDay: 1000 }, { sats: 600 });
    const st = () => agent.state(c.v.manifest.contentId)?.sellers[m.pubkey]!;
    for (let i = 0; i < 5 && !st()?.retained; i++) await agent.tick();
    assert.ok(st()?.retained, 'control: retained');
    let [wanted, served] = [0, 0];
    for (let viewer = 0; viewer < 8; viewer++) {
      const x = await c.watch({ seller: m.pubkey, url: m.url }, 26);
      wanted += x.wanted;
      served += x.served;
      for (let i = 0; i < 3; i++) await agent.tick(), c.later(60);
    }
    t.diagnostic(`eight viewers asked it ${wanted} times for a segment and got ${served}. Tests: ${st().passed} of ${st().tests} passed, ${seen.tests} of them began with a ticket for the first segment. It is credited with ${st().delivered} segments delivered to viewers, and ${st().retained ? 'still on the list' : 'dropped'}`);
    assert.ok(wanted >= 16 && served === 0, 'control: its viewers got nothing');
    assert.ok(!st().retained, 'half of the tests begin with a ticket for the first segment, which no viewer has; and hardly any test begins at the second, as every viewer does');
  });
});
