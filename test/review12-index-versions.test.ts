/**
 * Review 12 (REVIEW12.md): a site publishes a new version of its search index for each change (src/tube/dsearch/publisher.ts),
 * each made of the packs of the one before and some more. The search node serves 32 indexes at most, and drops one once
 * none of its packs is stored any more (src/tube/dsearch/node.ts, MAX_SERVED): of versions that share their first pack,
 * none ever is. Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { startIndexPublisher } from '../src/tube/dsearch/publisher.ts';
import { catalogue } from './lib/dsearch-fixture.ts';
import { dirFor } from './maxreview3-lib.ts';
import { Cleanup, MINT, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';

describe('a search index that changes often', { skip: noMint, timeout: 180_000 }, () => {
  it('is still published after 40 changes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await dirFor(clean);
    const relay = await startRelay({ name: 'r', port: 0 });
    clean.add(() => relay.close());
    const pool = new RelayPool([relay.url]);
    clean.add(() => pool.close());
    // (A piece nobody pays for goes after six seconds: those of old versions alone are gone at the end.)
    const node = await startSearchNode({ name: 'n', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3, graceSec: 3 } });
    clean.add(() => node.close());
    const log: string[] = [];
    const w = await wallet(3000);
    const p = await startIndexPublisher({ dir: join(root, 'publisher'), nostrSk: newSk(), index: 'videos', relays: [new RelayPool([relay.url])], nodes: [node.url], payer: await ChannelPayer.load(w), payEveryMs: 1500, log: (m) => void log.push(m) });
    clean.add(() => p.close());
    const videos = catalogue(120, 5).videos;
    for (const v of videos.slice(0, 80)) await pool.publish(v.event);
    assert.equal(await p.round(), 'published', 'control');
    let done = 0;
    for (; done < 40; done++) {
      await pool.publish(videos[80 + done]!.event);
      if ((await p.round()) !== 'published') break;
    }
    const why = log.filter((m) => /does not serve/.test(m)).at(-1);
    // Time for what only the old versions named to go; the newest is paid for meanwhile.
    await sleep(15_000);
    const pieces = node.storage.pieces().length;
    const info = (await (await fetch(`${node.url}/dsearch/info`)).json()) as { indexes: { x: string; packs: string[] }[] };
    const later = await p.round();
    t.diagnostic(`${done} changes published after the first version, then: ${why}; 15 s later the node stores ${pieces} pieces (the newest version has ${p.current!.index.manifest.packs.length}), and serves ${info.indexes.length} versions, ${info.indexes.filter((x) => x.packs.length).length} of them with a pack of theirs still there; another try: ${later}`);
    assert.equal(done, 40, 'the node takes no new version any more, and the site’s index stays as it is for good');
  });
});
