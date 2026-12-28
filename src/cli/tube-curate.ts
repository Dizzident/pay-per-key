/**
 * Be a curator on the network of `npm run tube:demo` (GAPS D3): publish a
 * list of videos (NIP-51) that viewers can follow, and collect the commission
 * creators allow on paid viewings that came through it (viewers credit
 * curators only if they choose to).
 *
 *   npm run tube:curate -- --name "Your Name" --list picks --title "My picks" --videos "part of a title,another" [--description …] [--commission 5]
 *   npm run tube:curate -- --name "Your Name" --claim
 */
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { fileWalletAt } from '../lib/file-store.ts';
import { KIND, PPK_TAG, RelayPool, parseVideo, type VideoInfo } from '../tube/nostr.ts';
import { latestLists } from '../tube/curation.ts';
import { claimCommission, curatorPubkey, loadOrCreateCurator, publishList } from '../tube/curator.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    list: { type: 'string', default: 'picks' },
    title: { type: 'string' },
    description: { type: 'string', default: '' },
    videos: { type: 'string', default: '' },
    commission: { type: 'string', default: '0' },
    claim: { type: 'boolean', default: false },
  },
});
if (!a.name || (!a.claim && (!a.title || !a.videos))) {
  console.error('usage: npm run tube:curate -- --name "Curator" (--title "List title" --videos "title,title" [--list d] [--commission 5] | --claim)');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { mint: string; relays: { url: string }[] };
const pool = new RelayPool(network.relays.map((r) => r.url));
const curator = await loadOrCreateCurator(a.root!, a.name);
const all = (await pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG], limit: 500 }])).events.map((e) => parseVideo(e)).filter((v): v is VideoInfo => !!v);

if (a.claim) {
  // Key servers of the videos on this curator's lists.
  const lists = latestLists((await pool.query([{ kinds: [KIND.videoCuration], authors: [curatorPubkey(curator)] }])).events);
  const named = new Set(lists.flatMap((l) => l.videos));
  const keyServers = all.filter((v) => named.has(v.address)).map((v) => v.keyServer);
  const wallet = await ViewerWallet.open(network.mint, { store: await fileWalletAt(join(a.root!, 'curators', `${curator.slug}.wallet.json`), network.mint) });
  const r = await claimCommission(curator, keyServers, wallet, join(a.root!, 'curators', `${curator.slug}.payouts.json`));
  console.log(`${curator.name}: received ${r.received} sat from ${new Set(keyServers).size} key server(s); ${r.owedMsat} msat still owed (below 1 sat, or not yet visible: key servers show commission once per epoch); wallet ${wallet.balance} sat`);
  for (const e of r.errors) console.log(`  ${e}`);
} else {
  const wanted = a.videos!.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const picks = wanted.map((w) => all.find((v) => v.title.toLowerCase().includes(w))).filter((v): v is VideoInfo => !!v);
  if (picks.length < wanted.length) console.log(`warning: found ${picks.length} of ${wanted.length} videos`);
  const ev = await publishList(curator, { d: a.list!, title: a.title!, description: a.description, commission: Number(a.commission), videos: picks.map((v) => v.address) }, pool);
  console.log(`${curator.name} (${curatorPubkey(curator)}): published “${a.title}” with ${picks.length} videos (${KIND.videoCuration}:${ev.pubkey}:${a.list})`);
}
pool.close();
