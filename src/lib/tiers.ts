/**
 * Tiers and chat (docs/CHAT.md): what a creator offers beside a video or a stream, signed with it, so it is the same
 * for everybody. A pass for a tier is a blind-signed ticket (lib/tickets.ts) made out to the key that its holder
 * chats with: the key server cannot tell which purchase it came from, and it is worth nothing with another key.
 * Runs in the browser and in Node.
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalJson } from './canonical.ts';
import { bytesToHex, hexToBytes, sha256Hex } from './iso.ts';
import type { TicketFor } from './tickets.ts';

/** `post` includes reading; `fast`: slow mode does not count for it. */
export const RIGHTS = ['read', 'post', 'highlight', 'fast'] as const;
export type Right = (typeof RIGHTS)[number];

export interface TierSetting {
  name: string;
  /** For the whole video or stream, in its unit. */
  price: number;
  can: Right[];
}
export interface ChatSetting {
  /** Cheapest first. */
  tiers: TierSetting[];
  /** Everybody may read, without a pass. */
  open: boolean;
  /** How long it stays open: hours after a video is published, or after a stream has ended. 0: for as long as the video is sold (a stream: a day). */
  hours: number;
}
/** As signed: with the public key of each tier's passes. */
export interface ChatTerms extends ChatSetting {
  tiers: (TierSetting & { key: string })[];
}

export const DEFAULT_CHAT: ChatSetting = {
  tiers: [
    { name: 'Chat', price: 10, can: ['post'] },
    { name: 'Supporter', price: 50, can: ['post', 'highlight', 'fast'] },
  ],
  open: true,
  hours: 0,
};

/** What is wrong with these, or undefined. */
export function chatProblem(c: unknown, signed = false): string | undefined {
  const x = c as Partial<ChatTerms> | null;
  if (!x || typeof x !== 'object' || !Array.isArray(x.tiers) || !x.tiers.length || x.tiers.length > 8) return 'a chat has one to eight tiers';
  if (typeof x.open !== 'boolean') return '"open" must be true or false';
  if (!Number.isInteger(x.hours) || x.hours! < 0 || x.hours! > 8760) return '"hours" must be a whole number from 0 to 8760';
  let last = 0;
  for (const t of x.tiers) {
    if (!t || typeof t.name !== 'string' || !t.name.trim() || t.name.length > 40) return 'a tier needs a name of 40 letters at most';
    if (!Number.isInteger(t.price) || t.price <= last || t.price > 1_000_000) return `the price of "${t.name}" must be a whole number, higher than that of the tier before it`;
    if (!Array.isArray(t.can) || !t.can.length || !t.can.every((r) => RIGHTS.includes(r))) return `"${t.name}" may be allowed: ${RIGHTS.join(', ')}`;
    if (signed && !/^[0-9a-f]{192}$/.test(t.key)) return `"${t.name}" has no key`;
    last = t.price;
  }
  return undefined;
}

/** What a creator wrote: true for the defaults; or tiers, of which only name and price are needed. Throws if it makes no sense. */
export function chatSetting(x: unknown): ChatSetting | undefined {
  if (x === undefined || x === null || x === false) return undefined;
  if (x === true) return DEFAULT_CHAT;
  const o = x as Partial<ChatSetting>;
  const c = {
    tiers: Array.isArray(o.tiers) ? o.tiers.map((t, i) => ({ name: String(t?.name ?? '').trim(), price: t?.price, can: t?.can ?? (i ? ['post', 'highlight', 'fast'] : ['post']) })) : DEFAULT_CHAT.tiers,
    open: o.open ?? true,
    hours: o.hours ?? 0,
  } as ChatSetting;
  const wrong = chatProblem(c);
  if (wrong) throw new Error(`chat: ${wrong}`);
  return c;
}

export const may = (t: TierSetting | undefined, r: Right) => !!t && (t.can.includes(r) || (r === 'read' && t.can.includes('post')));

/** Whom a pass is made out to: a tier of one video, and a key to chat with. */
export const passFor = (contentId: string, tier: number, pubkey: string): TicketFor => ({ creator: sha256Hex(`ppk-chat-pass-v1:${contentId}:${tier}`), seller: pubkey });

// ---- the wire (docs/CHAT.md): POST <keyServer>/chat/<contentId>, every request and every answer of one size

export const CHAT_REQUEST = 8192;
export const CHAT_ANSWER = 16_384;
/** Of a message (UTF-8 bytes), and of a name (letters). */
export const MAX_TEXT = 1000;
export const MAX_NICK = 24;

const bytes = (s: string) => new TextEncoder().encode(s).length;
/** As JSON of exactly so many bytes. */
export function padJson(x: object, size: number): string {
  const s = JSON.stringify({ ...x, pad: '' });
  const n = size - bytes(s);
  if (n < 0) throw new RangeError(`${-n} bytes too long`);
  return `${s.slice(0, -2)}${'x'.repeat(n)}"}`;
}

export interface ChatMessage {
  /** Its place in the chat: what is asked for next is what comes after. */
  n: number;
  id: string;
  /** Who, in this chat only. */
  who: string;
  nick: string;
  /** Name of the tier; none: the creator. */
  tier?: string;
  text: string;
  /** Unix ms. */
  at: number;
  highlight?: true;
}
export type ChatEntry = ChatMessage | { n: number; gone: string };
export interface ChatState {
  slow: number;
  /** Posting is for this tier and those above, for now. */
  from: number;
  closed: boolean;
}
export type ChatAnswer = { error?: string; /** The payment was not taken: it can be taken back. */ unpaid?: true; now: number; signature?: string; last?: number; /** There is more after these. */ more?: true; entries?: ChatEntry[]; state?: ChatState; you?: { who: string; tier: number; nick: string }; words?: string[]; banned?: { who: string; nick: string }[] };

export type Rule =
  | { act: 'delete'; id: string }
  | { act: 'mute'; who: string; minutes: number }
  | { act: 'ban' | 'unban'; who: string }
  | { act: 'slow'; seconds: number }
  | { act: 'from'; tier: number }
  | { act: 'words'; words: string[] }
  | { act: 'close' | 'open' }
  | { act: 'show' };
export type ChatAsk =
  | { op: 'look'; after?: number }
  | { op: 'buy'; tier: number; blinded: string; token?: string }
  | { op: 'join'; tier: number; nonce: string; sig: string; nick: string }
  | { op: 'upgrade'; tier: number; token?: string }
  | { op: 'say'; id: string; text: string; highlight?: true; nick?: string }
  | { op: 'rule'; rule: Rule };
/** With who asks: a look at a chat open to all, and a purchase, name nobody. */
export type SignedAsk = ChatAsk & { chat: string; pubkey?: string; at?: number; by?: string };

const digest = (ask: object) => {
  const { by: _, pad: __, ...rest } = ask as Record<string, unknown>;
  return sha256(new TextEncoder().encode(`ppk-chat-v1${canonicalJson(rest)}`));
};
export const chatKey = () => bytesToHex(schnorr.utils.randomSecretKey());
export const chatPublic = (sk: string) => bytesToHex(schnorr.getPublicKey(hexToBytes(sk)));
export function signAsk(chat: string, ask: ChatAsk, sk: string, at: number): SignedAsk {
  const a = { ...ask, chat, pubkey: chatPublic(sk), at };
  return { ...a, by: bytesToHex(schnorr.sign(digest(a), hexToBytes(sk))) };
}
/** (The key in one spelling only: a member is known by it.) */
export function askIsFrom(a: SignedAsk): boolean {
  try {
    return typeof a.by === 'string' && /^[0-9a-f]{64}$/.test(String(a.pubkey)) && Number.isSafeInteger(a.at) && schnorr.verify(hexToBytes(a.by), digest(a), hexToBytes(a.pubkey!));
  } catch {
    return false;
  }
}

/** Text to show: one line, without control characters or ones that turn the writing around or hide in it. */
export const cleanText = (s: unknown) => String(s ?? '').replace(/[\p{Cc}\p{Cs}\p{Co}\p{Cn}\u2028\u2029]+/gu, ' ').replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim();
export const cleanNick = (s: unknown) => [...cleanText(s).replace(/\s+/g, ' ')].slice(0, MAX_NICK).join('').trim();
/** What a member is called by, in one chat: nothing of its key can be told from it, nor its name in another. */
export const whoIs = (chat: string, pubkey: string) => sha256Hex(`${chat}:${pubkey}`).slice(0, 12);
export const messageId = () => bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
/** A name that says nothing. */
export function anyNick(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint32Array(3));
  const [how, what] = [['Quiet', 'Red', 'Early', 'Tall', 'Silver', 'Green', 'Merry', 'Swift', 'Warm', 'Brave', 'Blue', 'Late'], ['Heron', 'Maple', 'Comet', 'Otter', 'River', 'Falcon', 'Willow', 'Badger', 'Lantern', 'Finch', 'Harbor', 'Fox']];
  return `${how[a! % how.length]} ${what[b! % what.length]} ${10 + (c! % 90)}`;
}
