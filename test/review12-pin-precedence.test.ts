/**
 * Review 12 (REVIEW12.md): a mirror that several creators use, and one creator whose signed record pins a key for it that it
 * no longer serves (an old record after the mirror changed its key; or a made-up one). docs/TUBE.md, "Disagreeing signers":
 * such a record takes the server out of use only for viewers who "have no pin that takes precedence". Says what should
 * hold: after one of that creator's videos, another creator's, whose record is right, is fetched as before. Needs no mint.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { Cleanup, listen } from './reviewret-lib.ts';

it('a wrong pin in one creator’s record does not shut out the mirror for the videos of another, in the same visit', { timeout: 30_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const mirror = await listen((_req, res) => void res.end('a segment'));
  clean.add(mirror.close);
  const [gw, old] = [await startOhttpGateway({ targets: [mirror.url] }), await startOhttpGateway({ targets: [mirror.url] })];
  clean.add(() => Promise.all([gw.close(), old.close()]));
  const relay = await startOhttpRelay();
  clean.add(() => relay.close());
  const [right, wrong] = [await gw.pins(), await old.pins()];
  const visit = async (creators: ('ada' | 'pete')[]) => {
    const client = new OhttpClient({ relay: relay.url, gateways: { [mirror.url]: gw.gateway } });
    // (As the app does: each record it reads is learnt from, and the creator of the video being watched is asked first.)
    client.pin(gw.gateway, right, 'ada');
    client.pin(gw.gateway, wrong, 'pete');
    const got: string[] = [];
    for (const c of creators) {
      client.focus(c);
      got.push(await client.fetch(`${mirror.url}/${c}`).then((r) => r.text(), (e: Error) => e.message));
    }
    return got;
  };
  assert.deepEqual(await visit(['ada']), ['a segment'], 'control: ada’s pins count for ada’s video, whatever pete’s record says');
  const [pete, ada] = await visit(['pete', 'ada']);
  t.diagnostic(`first pete’s video: ${pete}; then ada’s: ${ada}`);
  assert.match(pete!, /not one the gateway gives everyone/, 'control: pete’s own video is refused, rightly');
  assert.equal(ada, 'a segment', 'the mirror stays shut out for everybody’s videos until the page is loaded again');
});
