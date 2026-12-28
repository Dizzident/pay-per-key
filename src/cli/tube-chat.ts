/**
 * Moderate a chat from the command line (docs/CHAT.md), with the code in the creator's folder:
 *   npm run tube:chat -- --video <id> --code out/my-creator/ada/private/chat-moderator.json look
 *   … say "Welcome"   … delete <message>   … mute <who> 10   … ban <who>   … unban <who>
 *   … slow 30   … from 1   … words "one, two"   … close   … open
 */
import { noEndSlashes } from '../lib/end-slashes.ts';
import { parseArgs } from 'node:util';
import { dirname, join } from 'node:path';
import { readRecord } from '../lib/file-store.ts';
import type { SignedManifest } from '../lib/manifest.ts';
import type { LiveStart, Signed } from '../lib/live.ts';
import { chatPublic, padJson, signAsk, CHAT_REQUEST, messageId, type ChatAnswer, type ChatAsk, type Rule } from '../lib/tiers.ts';

const { values: a, positionals: [what = 'look', x = '', y = ''] } = parseArgs({ allowPositionals: true, options: { server: { type: 'string' }, video: { type: 'string' }, code: { type: 'string' } } });
const stop = (why: string): never => (console.error(why), process.exit(1));
if (!a.video || !/^[0-9a-f]{32}$/.test(a.video) || !a.code) stop('usage: npm run tube:chat -- --video <id> --code <chat-moderator.json> [--server <key server>] look | say "…" | delete <message> | mute <who> <minutes> | ban <who> | unban <who> | slow <seconds> | from <tier, 0 is the first> | words "a, b" | close | open');
const code = (await readRecord<{ code: string }>(a.code!))?.code ?? stop(`no code in ${a.code}`);
try {
  chatPublic(code);
} catch {
  stop(`no code in ${a.code}`);
}
// (Published from the folder that the code is in: what is signed there says where the chat is.)
const its = join(dirname(dirname(a.code!)), 'public', a.video!);
const server = noEndSlashes(a.server ?? (await readRecord<SignedManifest>(join(its, 'manifest.json')))?.manifest.keyServer ?? (await readRecord<Signed<LiveStart>>(join(its, 'start.json')))?.body.keyServer ?? stop('where is its key server? Say --server'));
const rules: Record<string, () => Rule> = {
  delete: () => ({ act: 'delete', id: x }),
  mute: () => ({ act: 'mute', who: x, minutes: Number(y || 10) }),
  ban: () => ({ act: 'ban', who: x }),
  unban: () => ({ act: 'unban', who: x }),
  slow: () => ({ act: 'slow', seconds: Number(x) }),
  from: () => ({ act: 'from', tier: Number(x) }),
  words: () => ({ act: 'words', words: x.split(',') }),
  close: () => ({ act: 'close' }),
  open: () => ({ act: 'open' }),
};
const ask: ChatAsk = what === 'look' ? { op: 'look' } : what === 'say' ? { op: 'say', id: messageId(), text: x } : rules[what] ? { op: 'rule', rule: rules[what]() } : stop(`no such command: ${what}`);
const res = await fetch(`${server}/chat/${a.video}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: padJson(signAsk(a.video!, ask, code, Date.now()), CHAT_REQUEST) }).catch((e: Error) => stop(`${server} does not answer: ${e.message}`));
if (!res.ok) stop(`${res.status}: ${await res.text()}`);
const r = (await res.json()) as ChatAnswer;
if (r.error) stop(r.error);
// (Names and words are others': shown as JSON strings, so that nothing in them works in a terminal.)
for (const e of r.entries ?? []) if ('id' in e) console.log(`${new Date(e.at).toISOString().slice(11, 19)}  message ${e.id}  who ${e.who}  ${JSON.stringify(e.nick)} (${e.tier ?? 'creator'}): ${JSON.stringify(e.text)}`);
if (r.state) console.log(`${r.state.closed ? 'closed' : 'open'}, ${r.state.slow} s between messages, writing from tier ${r.state.from}${r.words?.length ? `, not allowed: ${r.words.join(', ')}` : ''}`);
for (const b of r.banned ?? []) console.log(`banned: ${b.who} ${JSON.stringify(b.nick)}`);
if (what === 'say') console.log('said');
