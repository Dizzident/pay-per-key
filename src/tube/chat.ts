/**
 * The chat of a creator's videos and streams (docs/CHAT.md), run by its key server: sells passes, takes members in by
 * them, keeps the messages, and does what the creator says. It knows a member by the key made for that one chat, and
 * nothing of who bought which pass, nor anybody's address. Everything it keeps is in the key server's database, and
 * bounded.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { bytesToHex, hexToBytes } from '../lib/iso.ts';
import { checkOwnTicket, signBlinded, ticketPublic } from '../lib/tickets.ts';
import { readRecord } from '../lib/file-store.ts';
import { writeFirst, writeWhole } from '../lib/write-whole.ts';
import { readBytes } from '../lib/channel-receiver.ts';
import type { StateDb, Table } from '../lib/state-db.ts';
import { CHAT_ANSWER, CHAT_REQUEST, MAX_TEXT, anyNick, askIsFrom, chatKey, chatPublic, cleanNick, chatSetting, cleanText, may, padJson, passFor, whoIs, type ChatAnswer, type ChatEntry, type ChatMessage, type ChatSetting, type ChatState, type ChatTerms, type SignedAsk } from '../lib/tiers.ts';

/** Entries kept of a chat, chats kept in memory, and how long a closed one is kept (s). */
const HISTORY = 300;
const LOADED = 64;
const KEEP_CLOSED = 30 * 86_400;
/** How far a request's time may be from ours (ms). The app goes by our clock. */
const WINDOW = 600_000;
/** Between two messages of one member, whatever its tier (ms). */
const FASTEST = 1000;
const DEFAULT_SLOW = 3;

/** For a video or stream that is being made: what is signed with it, and the secrets of its passes. */
export function makeChat(c: ChatSetting): { terms: ChatTerms; secrets: string[] } {
  const secrets = c.tiers.map(() => bls.utils.randomSecretKey());
  return { terms: { ...c, tiers: c.tiers.map((t, i) => ({ ...t, key: ticketPublic(secrets[i]!) })) }, secrets: secrets.map((s) => bytesToHex(s)) };
}
export const chatFile = (privateDir: string) => join(privateDir, 'chat.json');

/** The key that moderates a creator's chats: not the creator's own, so that it can be put into a browser, or given to somebody. */
export const moderatorFile = (outDir: string) => join(outDir, 'private', 'chat-moderator.json');
export async function moderatorKey(outDir: string): Promise<string> {
  const file = moderatorFile(outDir);
  if (!existsSync(file)) await writeFirst(file, JSON.stringify({ code: chatKey() }));
  const code = (await readRecord<{ code: string }>(file))?.code;
  if (!code || !/^[0-9a-f]{64}$/.test(code)) throw new Error(`no code in ${file}`);
  return code;
}

/** The secrets of a video's passes, beside its keys; and there is somebody to moderate it. */
export async function keepChat(outDir: string, privateDir: string, secrets: string[]) {
  await writeWhole(chatFile(privateDir), JSON.stringify({ secrets }));
  await moderatorKey(outDir);
}

/** What --chat says: yes, no, or a file with the tiers. */
export async function chatOf(x: string | undefined): Promise<ChatSetting | undefined> {
  if (x === undefined || x === 'no' || x === 'yes') return chatSetting(x === 'yes');
  const its = await readRecord<unknown>(x).catch((e: Error) => Promise.reject(new Error(`--chat: ${e.message}`)));
  if (!its) throw new Error(`--chat is yes, no, or a file with the tiers: there is no file ${x}`);
  return chatSetting(its);
}

interface Member {
  nick: string;
  tier: number;
  /** The time on its last request (theirs), and that request's message: neither can be sent again. */
  at: number;
  id?: string;
  /** When it last wrote (ours). */
  said: number;
  mutedUntil?: number;
  banned?: true;
}
interface Row extends ChatState {
  last: number;
  words: string[];
  /** Time on the moderator's last request. */
  modAt: number;
  /** When it closes or closed (unix s), if that is known. */
  ends?: number;
}
interface Loaded {
  row: Row;
  log: ChatEntry[];
  logT: Table<ChatEntry>;
  members: Table<Member>;
}

export interface ChatOptions {
  db: StateDb;
  outDir: string;
  /** The signed terms, and when it was published or has ended (unix s; a stream that goes on: undefined). */
  about: (contentId: string) => Promise<{ chat?: ChatTerms; live: boolean; since?: number } | undefined>;
  /** Take a token of at least this much. `spent`: it was spent before; `unsure`: nobody can say yet; `later`: the mint was not asked, or did not take it for now. */
  take: (token: string, price: number) => Promise<{ ok: true } | { error: string; spent?: true; unsure?: true; later?: true }>;
  /** What tells one token from another, however it is written. */
  tokenId: (token: string) => string | undefined;
  log?: (m: string) => void;
}

export function startChat(o: ChatOptions) {
  const log = o.log ?? (() => {});
  const rows = o.db.table<Row>('chats');
  /** What was paid for (a pass by its blinded number, a member's step up): asked for again, it is given again. `asked`: its token was sent to the mint, and no more is known. */
  const paid = o.db.table<{ token: string; done?: true }>('chat-paid');
  const tokens = o.db.table<string>('chat-tokens');
  const loaded = new Map<string, Loaded>();
  const secrets = new Map<string, Uint8Array[]>();
  const busy = new Map<string, Promise<unknown>>();
  let modKey: string | undefined;
  const isModerator = async (pubkey: string) => pubkey === (modKey ??= chatPublic(await moderatorKey(o.outDir)));
  // (Its file deleted, to take the code back: there is a new one from the start.)
  if (rows.size()) void isModerator('').catch((e: Error) => log(`chat: ${e.message}`));

  for (const [id, r] of rows.all())
    if (r.ends && r.ends + KEEP_CLOSED < Date.now() / 1000) {
      for (const t of [o.db.table(`chat-log:${id}`), o.db.table(`chat-members:${id}`)]) for (const k of t.keys()) t.delete(k);
      rows.delete(id);
    }

  function open(id: string): Loaded {
    let c = loaded.get(id);
    if (c) loaded.delete(id);
    else {
      const logT = o.db.table<ChatEntry>(`chat-log:${id}`);
      c = { row: rows.get(id) ?? { slow: DEFAULT_SLOW, from: 0, closed: false, last: 0, words: [], modAt: 0 }, log: logT.all().map(([, e]) => e), logT, members: o.db.table<Member>(`chat-members:${id}`) };
    }
    loaded.set(id, c);
    if (loaded.size > LOADED) loaded.delete(loaded.keys().next().value!);
    return c;
  }
  const place = (n: number) => String(n).padStart(12, '0');
  function add(id: string, c: Loaded, e: Omit<ChatMessage, 'n'> | { gone: string }) {
    const entry = { ...e, n: ++c.row.last } as ChatEntry;
    c.log.push(entry);
    c.logT.put(place(entry.n), entry);
    while (c.log.length > HISTORY) c.logT.delete(place(c.log.shift()!.n));
    rows.put(id, c.row);
    return entry.n;
  }
  function remove(id: string, c: Loaded, which: (m: ChatMessage) => boolean) {
    for (const m of c.log.filter((e): e is ChatMessage => 'id' in e && which(e))) {
      c.log.splice(c.log.indexOf(m), 1);
      c.logT.delete(place(m.n));
      add(id, c, { gone: m.id });
    }
  }
  async function secretsOf(id: string) {
    let s = secrets.get(id);
    if (!s) {
      s = ((await readRecord<{ secrets: string[] }>(chatFile(join(o.outDir, 'private', id))))?.secrets ?? []).map((x) => hexToBytes(x));
      secrets.set(id, s);
      if (secrets.size > 1000) secrets.delete(secrets.keys().next().value!);
    }
    return s;
  }

  /** One at a time for each thing that is paid for. */
  function pay(what: string, token: string | undefined, price: number): Promise<{ ok: true } | ChatError> {
    const run = async (): Promise<{ ok: true } | ChatError> => {
      const before = paid.get(what);
      if (before?.done) return { ok: true };
      if (!token) return no(`it costs ${price}`);
      const t = o.tokenId(token);
      if (!t) return no('malformed token', true);
      const other = tokens.get(t);
      if (other !== undefined && other !== what) return no('this payment was made for something else');
      const until = Math.floor(Date.now() / 1000) + 90 * 86_400;
      // On record before the mint has it: if its answer, or ours, is lost, the buyer asks again with the same.
      paid.put(what, { token: t }, until);
      tokens.put(t, what, until);
      const got = await o.take(token, price);
      // (Spent, and it was on record as asked for this: we took it, and were cut off.)
      if ('ok' in got || (got.spent && before?.token === t)) {
        paid.put(what, { token: t, done: true }, until);
        return { ok: true };
      }
      if (got.unsure) return no(got.error);
      if (before) paid.put(what, before, until);
      else paid.delete(what);
      if (before?.token !== t) tokens.delete(t);
      return no(got.error, !got.spent && !got.later);
    };
    const p = (busy.get(what) ?? Promise.resolve()).then(run, run);
    busy.set(what, p);
    const over = () => void (busy.get(what) === p && busy.delete(what));
    p.then(over, over);
    return p;
  }

  const barred = (c: Loaded, text: string) => c.row.words.some((w) => text.toLowerCase().includes(w));
  /** This name, or another if a word in it is not allowed: whoever has paid gets in. */
  const allowed = (c: Loaded, nick: string) => [nick, anyNick(), anyNick(), anyNick()].find((x) => !barred(c, x)) ?? 'Member';
  type ChatError = { error: string; unpaid?: true };
  const no = (error: string, unpaid = false): ChatError => ({ error, ...(unpaid && { unpaid: true as const }) });
  const whole = (x: unknown, most: number) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= most;

  async function answer(id: string, a: SignedAsk, chat: ChatTerms, live: boolean, since: number | undefined): Promise<Omit<ChatAnswer, 'now'>> {
    const c = open(id);
    const now = Date.now();
    const hours = chat.hours || (live ? 24 : 0);
    const ends = since !== undefined && hours ? since + hours * 3600 : undefined;
    if (ends !== undefined && c.row.ends !== ends) rows.put(id, Object.assign(c.row, { ends }));
    const over = c.row.closed || (ends !== undefined && ends * 1000 <= now);
    const state = (): ChatState => ({ slow: c.row.slow, from: c.row.from, closed: over });

    if ('tier' in a && !whole(a.tier, chat.tiers.length - 1)) return no('no such tier', true);
    if (a.op === 'buy') {
      const tier = chat.tiers[a.tier];
      const sk = (await secretsOf(id))[a.tier];
      if (!tier || !sk) return no('no such tier', true);
      if (typeof a.blinded !== 'string' || !/^[0-9a-f]{96}$/.test(a.blinded)) return no('malformed request', true);
      const what = `pass:${id}:${a.tier}:${a.blinded}`;
      if (over && !paid.get(what)) return no('this chat is closed', true);
      if (!a.token && !paid.get(what)?.done) return no(`it costs ${tier.price}`, true);
      let signature: string;
      try {
        signature = signBlinded(a.blinded, sk);
      } catch {
        return no('malformed request', true);
      }
      const r = await pay(what, a.token, tier.price);
      if ('error' in r) return r;
      log(`chat ${id.slice(0, 8)}: a pass "${tier.name}" sold for ${tier.price}`);
      return { signature };
    }

    // Who asks. (Nobody, for a look at a chat that is open to all.)
    const signed = a.pubkey !== undefined || a.by !== undefined;
    if (signed && (a.chat !== id || !askIsFrom(a))) return no('not signed by who asks');
    if (signed && Math.abs(a.at! - now) > WINDOW) return no('the time on this request is wrong');
    const moderator = signed && (await isModerator(a.pubkey!));
    const who = signed ? whoIs(id, a.pubkey!) : '';
    const m = signed && !moderator ? c.members.get(who) : undefined;
    const tier = m && chat.tiers[m.tier];

    if (a.op === 'look') {
      if (!chat.open && !moderator && !may(tier, 'read')) return no('reading this chat needs a pass');
      if (m?.banned && !chat.open) return no('you are banned from this chat');
      const after = a.after;
      const entries: ChatEntry[] = [];
      // The newest that fit, or the first that fit after what the reader has.
      let room = CHAT_ANSWER - 1000;
      const from = whole(after, Number.MAX_SAFE_INTEGER) ? c.log.filter((e) => e.n > after!) : [...c.log].filter((e) => 'id' in e).reverse();
      for (const e of from) {
        room -= Buffer.byteLength(JSON.stringify(e)) + 1;
        if (room < 0) break;
        entries.push(e);
      }
      entries.sort((x, y) => x.n - y.n);
      const all = entries.length === from.length || !whole(after, Number.MAX_SAFE_INTEGER);
      return { entries, last: all ? c.row.last : entries.at(-1)!.n, ...(!all && { more: true as const }), state: state(), ...(m && { you: { who, tier: m.tier, nick: m.nick } }) };
    }
    if (!signed) return no('not signed by who asks');

    if (a.op === 'join') {
      const sk = (await secretsOf(id))[a.tier];
      if (!chat.tiers[a.tier] || !sk || !checkOwnTicket({ nonce: a.nonce, sig: a.sig }, sk, passFor(id, a.tier, a.pubkey!))) return no('this pass is not good here');
      if (!cleanNick(a.nick)) return no('choose a name');
      const nick = allowed(c, cleanNick(a.nick));
      const m = c.members.get(who); // (as it is now)
      if (m?.banned) return no('you are banned from this chat');
      if (m && a.at! <= m.at) return m.tier >= a.tier ? { you: { who, tier: m.tier, nick: m.nick }, state: state() } : no('an old request');
      const its: Member = { ...(m ?? { said: 0 }), nick, tier: Math.max(a.tier, m?.tier ?? 0), at: a.at! };
      c.members.put(who, its);
      if (!rows.has(id)) rows.put(id, c.row);
      return { you: { who, tier: its.tier, nick }, state: state() };
    }

    if (moderator) {
      if (a.op === 'say' && c.log.some((e) => 'id' in e && e.id === a.id)) return { last: c.row.last }; // (its answer was lost)
      if (a.at! <= c.row.modAt) return no('an old request');
      if (a.op !== 'rule' && a.op !== 'say') return no('not for a moderator');
      if (a.op === 'say') {
        const text = cleanText(a.text);
        if (!text || Buffer.byteLength(text) > MAX_TEXT || !/^[0-9a-f]{16}$/.test(a.id)) return no(`a message has 1 to ${MAX_TEXT} bytes`);
        c.row.modAt = a.at!;
        return { last: add(id, c, { id: a.id, who: 'creator', nick: cleanNick(a.nick) || 'Creator', text, at: now }) };
      }
      const r = a.rule;
      if (!r || typeof r !== 'object') return no('no such rule');
      const them = 'who' in r ? c.members.get(String(r.who)) : undefined;
      if ('who' in r && !them) return no('nobody of that name is here');
      switch (r?.act) {
        case 'delete':
          remove(id, c, (x) => x.id === r.id);
          break;
        case 'mute':
          if (!whole(r.minutes, 525_600)) return no('for how many minutes?');
          c.members.put(r.who, { ...them!, mutedUntil: now + r.minutes * 60_000 });
          break;
        case 'ban':
          c.members.put(r.who, { ...them!, banned: true });
          remove(id, c, (x) => x.who === r.who);
          break;
        case 'unban': {
          const { banned: _, mutedUntil: __, ...rest } = them!;
          c.members.put(r.who, rest);
          break;
        }
        case 'slow':
          if (!whole(r.seconds, 86_400)) return no('how many seconds?');
          c.row.slow = r.seconds;
          break;
        case 'from':
          if (!whole(r.tier, chat.tiers.length - 1)) return no('no such tier');
          c.row.from = r.tier;
          break;
        case 'words':
          if (!Array.isArray(r.words) || r.words.length > 100) return no('100 words at most');
          c.row.words = [...new Set(r.words.map((w) => cleanText(w).toLowerCase().slice(0, 40)).filter(Boolean))];
          break;
        case 'close':
        case 'open':
          c.row.closed = r.act === 'close';
          break;
        case 'show':
          break;
        default:
          return no('no such rule');
      }
      c.row.modAt = a.at!;
      rows.put(id, c.row);
      const banned = c.members.all().filter(([, x]) => x.banned).slice(-50).map(([w, x]) => ({ who: w, nick: x.nick }));
      return { state: { slow: c.row.slow, from: c.row.from, closed: c.row.closed || (ends !== undefined && ends * 1000 <= now) }, words: c.row.words, banned };
    }

    if (!m || !tier) return no('this needs a pass', true);
    if (m.banned) return no('you are banned from this chat', true);

    if (a.op === 'upgrade') {
      const to = chat.tiers[a.tier];
      if (!to) return no('no such tier', true);
      const what = `up:${id}:${who}:${a.tier}`;
      if (m.tier >= a.tier) return { you: { who, tier: m.tier, nick: m.nick }, ...(a.token && !paid.get(what) && { unpaid: true as const, error: 'you have this tier already' }) };
      if (over && !paid.get(what)) return no('this chat is closed', true);
      const r = await pay(what, a.token, to.price - tier.price);
      if ('error' in r) return r;
      const latest = c.members.get(who)!;
      c.members.put(who, { ...latest, tier: Math.max(latest.tier, a.tier) });
      return { you: { who, tier: Math.max(latest.tier, a.tier), nick: m.nick } };
    }

    if (a.op === 'say') {
      if (a.id === m.id) return { last: c.row.last }; // (its answer was lost: it is in already)
      const same = c.log.find((e): e is ChatMessage => 'id' in e && e.id === a.id);
      if (same) return same.who === who ? { last: c.row.last } : no('there is a message of that id: send it again'); // (nobody replaces another's)
      if (a.at! <= m.at) return no('an old request');
      if (over) return no('this chat is closed');
      if (!may(tier, 'post')) return no('your tier may read, not write');
      if (m.tier < c.row.from) return no(`only "${chat.tiers[c.row.from]!.name}" and above may write for now`);
      if (m.mutedUntil && m.mutedUntil > now) return no(`you may write again in ${Math.ceil((m.mutedUntil - now) / 60_000)} min`);
      if (a.highlight && !may(tier, 'highlight')) return no('your tier has no highlighted messages');
      const wait = m.said + Math.max(FASTEST, may(tier, 'fast') ? 0 : c.row.slow * 1000) - now;
      if (wait > 0) return no(`slow mode: you may write again in ${Math.ceil(wait / 1000)} s`);
      const text = cleanText(a.text);
      if (!text || Buffer.byteLength(text) > MAX_TEXT) return no(`a message has 1 to ${MAX_TEXT} bytes`);
      if (typeof a.id !== 'string' || !/^[0-9a-f]{16}$/.test(a.id)) return no('malformed request');
      if (barred(c, text)) return no('a word in this message is not allowed here');
      const nick = allowed(c, m.nick);
      c.members.put(who, { ...m, nick, at: a.at!, id: a.id, said: now });
      return { last: add(id, c, { id: a.id, who, nick, tier: tier.name, text, at: now, ...(a.highlight && { highlight: true as const }) }) };
    }
    return no('no such request');
  }

  /** True if it was for the chat. */
  async function route(req: IncomingMessage, path: string, send: (status: number, body: string, headers?: Record<string, string>) => Promise<void>): Promise<boolean> {
    const id = /^\/chat\/([0-9a-f]{32})$/.exec(path)?.[1];
    if (!id) return false;
    const about = req.method === 'POST' ? await o.about(id) : undefined;
    if (!about?.chat) return await send(404, 'no chat here'), true;
    let a: SignedAsk | undefined;
    try {
      a = JSON.parse((await readBytes(req, CHAT_REQUEST)).toString('utf8')) as SignedAsk;
    } catch {
      /* below */
    }
    const out = a && typeof a === 'object' ? await answer(id, a, about.chat, about.live, about.since) : no('malformed request', true);
    await send(200, padJson({ ...out, now: Date.now() }, CHAT_ANSWER), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return true;
  }
  return { route };
}
