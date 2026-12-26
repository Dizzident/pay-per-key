/**
 * What a creator publishes about the seeders it retains (docs/RETAINERS.md),
 * and how anyone reads it. No Node code: the app uses it too.
 *
 * - The list (addressable, one per video): the video's ticket key and the
 *   seeders holding capacity the creator has paid for, each with the
 *   seeder's own signed receipt. Being on it is the creator's endorsement.
 * - Records (ordinary events, which relays keep and nobody can replace): the
 *   video's statistics, one after another, each naming the one before by its
 *   id, which is a hash of all of it. Changing or dropping one breaks every
 *   later one, and two different records with the same number are proof,
 *   signed by the creator, that it told two stories.
 */
import { verifyEvent } from 'nostr-tools/pure';
import { KIND, sign, tagValue, type NostrEvent } from './nostr.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** A seeder's receipt for capacity bought in advance: segments it owes for tickets. */
export interface Receipt {
  id: string;
  contentId: string;
  manifestSha256: string;
  creator: string;
  segments: number;
  /** Paid per segment, after the mint's fee. */
  price: number;
  unit: string;
  until: number;
}
export const receiptEvent = (r: Receipt, sk: string) => sign({ kind: KIND.capacityReceipt, content: JSON.stringify(r), tags: [['p', r.creator], ['x', r.manifestSha256]] }, sk);
/** The fields of a receipt, and no others: each creator's list carries it to every viewer, so it must not be of any size. */
const RECEIPT = ['id', 'contentId', 'manifestSha256', 'creator', 'segments', 'price', 'unit', 'until'];
export function parseReceipt(ev: NostrEvent): (Receipt & { seller: string }) | undefined {
  try {
    if (ev.kind !== KIND.capacityReceipt || !verifyEvent(ev)) return undefined;
    if (JSON.stringify(ev).length > 2048) return undefined;
    const r = JSON.parse(ev.content) as Receipt;
    if (Object.keys(r).some((k) => !RECEIPT.includes(k)) || [r.id, r.contentId, r.manifestSha256, r.creator, r.unit].some((x) => typeof x !== 'string')) return undefined;
    if (!HEX64.test(r.manifestSha256) || !HEX64.test(r.creator) || !count(r.segments) || !(r.price >= 0) || !count(r.until)) return undefined;
    return { ...r, seller: ev.pubkey };
  } catch {
    return undefined;
  }
}

export interface Retained {
  seller: string;
  name?: string;
  url: string;
  /** Retained without a break since (unix seconds). */
  since: number;
  receipt: NostrEvent;
}
export interface RetainerList {
  creator: string;
  contentId: string;
  manifestSha256: string;
  ticketKey: string;
  retained: Retained[];
  /** The loyalty bonus it promises: percent of the price, paid after so many days in a row. Its word: nobody can enforce it. */
  bonus?: { pct: number; days: number };
}
/** On the lists and records of every live stream: what a stream's page asks for, so that the question names no stream. */
const LIVE_TAG = ['t', 'ppk-live'];
/** What to ask a relay for: this video's list, or (`contentId` left out) those of all of the creator's live streams. */
export const listFilter = (creator: string, contentId?: string) => ({ kinds: [KIND.retainers], authors: [creator], ...(contentId ? { '#d': [contentId] } : { '#t': [LIVE_TAG[1]!] }) });
export const recordFilter = (creator: string, manifestSha256?: string) => ({ kinds: [KIND.deliveryRecord], authors: [creator], ...(manifestSha256 ? { '#x': [manifestSha256] } : { '#t': [LIVE_TAG[1]!] }) });

/** `pins`: `ohttp` tags with the retained seeders' gateway keys (for the addresses in the list only: pinScope). */
export function retainerListTemplate(l: Omit<RetainerList, 'creator'>, live = false, pins: string[][] = []) {
  const { contentId, manifestSha256, ...rest } = l;
  return { kind: KIND.retainers as number, content: JSON.stringify(rest), tags: [['d', contentId], ['x', manifestSha256], ...l.retained.flatMap((r) => [['p', r.seller], ['r', r.url]]), ...pins, ...(live ? [LIVE_TAG] : [])] };
}
/** `at`: its time, later than the last one's, which it replaces. */
export const retainerListEvent = (l: Omit<RetainerList, 'creator'>, sk: string, at?: number, live = false): NostrEvent => sign({ ...(at && { created_at: at }), ...retainerListTemplate(l, live) }, sk);
/** A list, with only the entries whose receipt the seeder signed for this creator and video and which is still good. */
export function parseRetainerList(ev: NostrEvent, at = Date.now() / 1000): RetainerList | undefined {
  try {
    if (ev.kind !== KIND.retainers) return undefined;
    const c = JSON.parse(ev.content) as Pick<RetainerList, 'ticketKey' | 'retained' | 'bonus'>;
    const contentId = tagValue(ev, 'd') ?? '';
    const manifestSha256 = tagValue(ev, 'x') ?? '';
    if (!/^[0-9a-f]{32}$/.test(contentId) || !HEX64.test(manifestSha256) || !/^[0-9a-f]{192}$/.test(c.ticketKey) || !Array.isArray(c.retained)) return undefined;
    const retained = c.retained.slice(0, 20).filter((r) => {
      const got = r && typeof r.url === 'string' && /^https?:\/\//.test(r.url) && r.receipt ? parseReceipt(r.receipt) : undefined;
      return got && got.seller === r.seller && got.creator === ev.pubkey && got.manifestSha256 === manifestSha256 && got.until > at;
    });
    return { creator: ev.pubkey, contentId, manifestSha256, ticketKey: c.ticketKey, retained, ...(c.bonus && c.bonus.pct > 0 && c.bonus.days >= 0 && { bonus: { pct: c.bonus.pct, days: c.bonus.days } }) };
  } catch {
    return undefined;
  }
}

/** One seeder's part of a record. All counts are since the record before. */
export interface SellerPeriod {
  seller: string;
  /** Segments served for viewers' tickets, each backed by a ticket in the file `tickets` (its sha256; on the creator's mirrors). */
  delivered: number;
  tickets?: string;
  /** The creator's test purchases: made, and passed (it answered in time with the right bytes). */
  tests: number;
  passed: number;
  /** Median time of the passed ones, ms. */
  medianMs?: number;
  /** Segments the creator paid for in advance. */
  bought: number;
  /** Loyalty bonus paid, in the video's unit (the creator's word). */
  bonus?: number;
}
export interface StatRecord {
  v: 1;
  contentId: string;
  manifestSha256: string;
  ticketKey: string;
  seq: number;
  /** Id of record seq − 1 (none for the first). */
  prev?: string;
  from: number;
  to: number;
  sellers: SellerPeriod[];
  /** What the records before this one add up to: a reader that got only the newest still knows the sums, by the creator's word. */
  before?: Sums[];
  /** This chain goes on from one signed with the creator's earlier key: that key, and the id of its last record. */
  after?: { creator: string; head: string };
}
export interface Sums {
  seller: string;
  delivered: number;
  tests: number;
  passed: number;
  bought: number;
}
/** The sums after a record, given those before it. */
export function addUp(before: Sums[], sellers: SellerPeriod[]): Sums[] {
  const by = new Map(before.map((x) => [x.seller, { ...x }]));
  for (const s of sellers) {
    const t = by.get(s.seller) ?? { seller: s.seller, delivered: 0, tests: 0, passed: 0, bought: 0 };
    by.set(s.seller, { seller: s.seller, delivered: t.delivered + s.delivered, tests: t.tests + s.tests, passed: t.passed + s.passed, bought: t.bought + s.bought });
  }
  return [...by.values()];
}
export const recordTemplate = (r: StatRecord, live = false) => ({ kind: KIND.deliveryRecord as number, content: JSON.stringify(r), tags: [['x', r.manifestSha256], ['n', String(r.seq)], ...(r.prev ? [['e', r.prev]] : []), ...(live ? [LIVE_TAG] : [])] });
export const recordEvent = (r: StatRecord, sk: string) => sign(recordTemplate(r), sk);

export function parseRecord(ev: NostrEvent): StatRecord | undefined {
  try {
    const r = JSON.parse(ev.content) as StatRecord;
    const ok =
      r.v === 1 && count(r.seq) && count(r.from) && count(r.to) && Array.isArray(r.sellers) &&
      r.sellers.every((s) => HEX64.test(s.seller) && [s.delivered, s.tests, s.passed, s.bought].every(count) && (s.bonus === undefined || count(s.bonus)) && s.passed <= s.tests && (!s.delivered || HEX64.test(s.tickets ?? ''))) &&
      (r.before === undefined || (Array.isArray(r.before) && r.before.every((s) => HEX64.test(s.seller) && [s.delivered, s.tests, s.passed, s.bought].every(count))));
    return ok ? r : undefined;
  } catch {
    return undefined;
  }
}

export interface SellerTotal {
  delivered: number;
  tests: number;
  passed: number;
  bought: number;
  /** Records it appears in, and the first and last time. */
  records: number;
  since: number;
  until: number;
}
export interface History {
  /** Every record from number `first` to the last, unbroken. */
  complete: boolean;
  /** The oldest one found. Relays send only so many: if it is not 0, the sums before it are the creator's word. */
  first: number;
  problems: string[];
  records: { id: string; record: StatRecord }[];
  sellers: Map<string, SellerTotal>;
  head?: string;
}

/** Read a video's records as anyone finds them on relays: checked for signature, order, gaps and double stories. */
export function readHistory(events: NostrEvent[], creator: string, manifestSha256: string): History {
  const problems: string[] = [];
  const bySeq = new Map<number, { id: string; record: StatRecord }>();
  let ticketKey: string | undefined;
  for (const ev of events) {
    if (ev.kind !== KIND.deliveryRecord || ev.pubkey !== creator || !verifyEvent(ev)) continue; // (someone else's)
    const record = parseRecord(ev);
    if (!record || record.manifestSha256 !== manifestSha256) continue;
    const had = bySeq.get(record.seq);
    if (had && had.id !== ev.id) problems.push(`two different records number ${record.seq}, both signed by the creator`);
    else bySeq.set(record.seq, { id: ev.id, record });
    if (ticketKey && ticketKey !== record.ticketKey) problems.push('the ticket key changed');
    ticketKey ??= record.ticketKey;
  }
  const records = [...bySeq.values()].sort((a, b) => a.record.seq - b.record.seq);
  const sellers = new Map<string, SellerTotal>();
  const first = records[0]?.record.seq ?? 0;
  for (const { seller, ...x } of (first && records[0]!.record.before) || []) sellers.set(seller, { ...x, records: 0, since: records[0]!.record.from, until: records[0]!.record.from });
  records.forEach(({ record }, i) => {
    const before = records[i - 1];
    if (before && record.seq !== before.record.seq + 1) problems.push(`record ${before.record.seq + 1} is missing`);
    else if (i ? record.prev !== before!.id : !record.seq === !!record.prev) problems.push(`record ${record.seq} does not follow the one before it`);
    if (record.to < record.from || (before && record.from < before.record.to)) problems.push(`record ${record.seq} overlaps the one before it`);
    // (Both ways: a seller left out is a change too. And sums once given are given from then on.)
    if (before?.record.before && record.seq === before.record.seq + 1) {
      const [was, is] = [addUp(before.record.before, before.record.sellers), record.before ?? []].map((a) => new Map(a.map((x) => [x.seller, x])));
      if ([...new Set([...was!.keys(), ...is!.keys()])].some((id) => (['delivered', 'tests', 'passed', 'bought'] as const).some((k) => (is!.get(id)?.[k] ?? 0) !== (was!.get(id)?.[k] ?? 0)))) problems.push(`the sums in record ${record.seq} are not those of the records before it`);
    }
    for (const s of record.sellers) {
      const t = sellers.get(s.seller) ?? { delivered: 0, tests: 0, passed: 0, bought: 0, records: 0, since: record.from, until: 0 };
      sellers.set(s.seller, { delivered: t.delivered + s.delivered, tests: t.tests + s.tests, passed: t.passed + s.passed, bought: t.bought + s.bought, records: t.records + 1, since: t.since, until: record.to });
    }
  });
  return { complete: problems.length === 0, first, problems: [...new Set(problems)], records, sellers, head: records.at(-1)?.id };
}
