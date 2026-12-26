/**
 * Move a creator of the network started by `npm run tube:demo` to a new key
 * with its cold recovery key (GAPS D5; the NIP-D8 draft, see src/tube/identity.ts).
 *
 *   npm run tube:rotate -- --name "Ada Lattice" --recovery "<12 words>" [--as-of <unix seconds>]
 *   npm run tube:rotate -- --name "Ada Lattice" --status      what is unfinished, and which key each relay knows
 *   npm run tube:rotate -- --name "Ada Lattice" --announce    tells the relays again (some may have been away)
 *
 * Without --recovery the words are read from the creator's recovery.json
 * (where creation left them, to be copied offline and deleted). If it was
 * interrupted, run it again: it goes on with the same new key. Restart the
 * demo afterwards so the key server picks up the new lock key.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readRecord } from '../lib/file-store.ts';
import { RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { announceKeys, creatorDir, identityOf, keyStatus, moveBegun, recoveryFile, rotateCreator, slugify, type Creator } from '../tube/publish.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    recovery: { type: 'string' },
    /** When the old key stops counting (default now); set it before a theft to void what the thief signed. */
    'as-of': { type: 'string' },
    message: { type: 'string', default: '' },
    status: { type: 'boolean', default: false },
    announce: { type: 'boolean', default: false },
    /** Move although the relays know of a move already (someone else has the recovery words: viewers then follow neither key). */
    anyway: { type: 'boolean', default: false },
  },
});
if (!a.name) {
  console.error('usage: npm run tube:rotate -- --name "Creator Name" [--status | --announce | [--recovery "<12 words>"] [--as-of <unix seconds>] [--message "…"]]');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8').catch(() => {
  console.error('No network found: start it first with npm run tube:demo');
  process.exit(1);
})) as { mint: string; mints?: string[]; relays: { url: string }[] };
const creator = await readRecord<Creator>(join(creatorDir(a.root!, slugify(a.name)), 'creator.json'));
if (!creator) {
  console.error(`no creator named ${a.name} under ${a.root}`);
  process.exit(1);
}
const pool = new RelayPool(network.relays.map((r) => r.url));
if (a.status || a.announce) {
  if (a.announce) await announceKeys(creator, pool, console.log);
  const { move, relays } = await keyStatus(a.root!, creator, pool);
  pool.close();
  const now = pubkeyOf(creator.nostrSk);
  const next = move && !move.through ? pubkeyOf(move.next.nostrSk) : undefined;
  console.log(`${creator.name} signs with ${now} (${creator.retired?.length ? `moved ${creator.retired.length} time(s); viewers know the creator as ${identityOf(creator)}` : 'the first key'}).`);
  if (next) console.log(`UNFINISHED: a move to ${next} was begun (the old key counts until ${new Date(move!.asOf * 1000).toISOString()}). Go on with it: the same command without --status. Until then publish nothing.`);
  if (move?.through) console.log('The last move is through, but its file was left, and it has the recovery words in it: the same command without --status removes it (and begins no other move).');
  const say = (r: (typeof relays)[number]) =>
    r.away ? `cannot be asked (${r.away})`
    : r.contested ? `who reads only this relay follows no key of this creator any more: ${r.contested}`
    : r.follows === next && next ? 'has the move already'
    : r.follows !== now ? (r.follows === identityOf(creator) || creator.retired?.some((k) => k.pubkey === r.follows) ? `has not heard of the last move: who reads only this relay follows ${r.follows}, and nothing that this creator signs now` : `knows another key, ${r.follows}, that is not in creator.json: is that an older copy? Put back the newest`)
    : r.lacks && !next ? `lacks ${r.lacks} of the events about this creator's keys`
    : 'follows this key';
  for (const r of relays) console.log(`  ${r.url}: ${say(r)}`);
  const behind = relays.filter((r) => r.away || r.lacks);
  if (!next && behind.length) console.log(`To tell ${behind.length === relays.length ? 'them' : 'the others'} again, once they can be reached: the same command with --announce (publishing a video does it too).`);
  process.exit(move || behind.length || relays.some((r) => r.contested) ? 1 : 0);
}
const words = a.recovery ?? (await readRecord<{ words?: string }>(recoveryFile(a.root!, creator.slug)))?.words;
if (!words && !(await moveBegun(a.root!, creator))) {
  console.error(`no recovery words given and none in ${recoveryFile(a.root!, creator.slug)}${creator.migration ? '' : ' (this creator was made before recovery keys existed: it has none)'}`);
  process.exit(1);
}
const r = await rotateCreator(a.root!, creator, words ?? '', { relays: pool, asOf: a['as-of'] ? Number(a['as-of']) : undefined, message: a.message, mints: network.mints ?? [network.mint], anyway: a.anyway, log: console.log }).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
pool.close();
console.log(`\n${creator.name} now signs with ${r.successor}. New recovery words (write them down, then delete ${recoveryFile(a.root!, creator.slug)}):\n  ${r.recoveryWords}`);
console.log('Restart the demo so the key server uses the new lock key (and any tube:backup --watch); run entrustKeys again for videos with release agents.');
