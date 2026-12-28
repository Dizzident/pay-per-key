import { noEndSlashes } from './end-slashes.ts';
import {
  Amount,
  HttpResponseError,
  Wallet,
  MeltQuoteState,
  MintQuoteState,
  NetworkError,
  OutputData,
  RateLimitError,
  StaleKeysetError,
  deserializeProofs,
  getDecodedToken,
  verifyMintSignatures,
  getEncodedToken,
  getTokenMetadata,
  isMintOperationError,
  serializeProofs,
  type MeltProofsResponse,
  type OutputDataLike,
  type OutputType,
  type P2PKOptions,
  type Proof,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
  type SerializedOutputData,
  type SwapPreview,
  type CounterSource,
} from '@cashu/cashu-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { checkedProof } from './spilman/channel.ts';
import { SpilmanError } from './spilman/params.ts';
import { restoreOwnOutputs, swapSaved } from './spilman/settle.ts';
import { Resends, pendingAtMint } from './keysets.ts';
import { holdIfFree, holdLock, ifFree, lateWrites } from './viewing-lock.ts';
import { scanSeed } from './seed-wallet.ts';

const total = (proofs: Proof[]) => proofs.reduce((sum, p) => sum + p.amount.toNumber(), 0);

/**
 * The largest proof a top-up (or a token received) makes, if the mint has
 * that amount. A proof's amount is visible when it is made and when it is
 * spent; one few wallets hold (a single 4,096 from a 4,096-sat top-up) can
 * be followed from the top-up to the viewing that spends it, and its change
 * (2,048, 1,024, ...) on to the next (test/linkability.test.ts, "amounts (b),
 * (c)"). Capped, every wallet holds the same few amounts. 64: above one
 * 16-key channel's funding at 1–3 sat a key, so a channel is funded from
 * one or a few such proofs.
 */
export const STANDARD_PROOF_CAP = 64;
/** At most this many outputs in one mint request: a top-up so large that it would need more raises the cap (to a power of two) for that top-up. */
export const MAX_STANDARD_OUTPUTS = 500;

/**
 * `amount` as proofs of at most `cap` (the largest amount the mint has at or
 * under it), the rest split into powers of two, largest first.
 */
export function standardDenominations(amount: number, mintAmounts: number[], cap = STANDARD_PROOF_CAP, maxOutputs = MAX_STANDARD_OUTPUTS): number[] {
  const desc = [...new Set(mintAmounts)].sort((a, b) => b - a);
  let top = desc.find((a) => a <= cap) ?? desc[desc.length - 1]!;
  // Too many outputs: raise the cap, as little as it takes.
  while (Math.floor(amount / top) > maxOutputs && desc.some((a) => a > top)) top = desc.filter((a) => a > top).pop()!;
  const out: number[] = [];
  let rest = amount;
  for (let n = Math.floor(rest / top); n > 0; n--) out.push(top);
  rest -= out.length * top;
  for (const a of desc) while (a <= rest && a < top) {
    out.push(a);
    rest -= a;
  }
  if (rest !== 0) throw new Error(`cannot split ${amount} into the mint's amounts`);
  return out;
}

/** A Lightning payment (NUT-05 melt) whose outcome the mint has not told us yet: its proofs are held aside, not spendable, not lost. */
interface PendingMelt {
  quote: string;
  proofs: string[];
  /** The outputs for the change (NUT-08), saved before the payment is sent: a lost answer does not lose it. */
  change?: SerializedOutputData[];
}

/** What came of paying an invoice. `fee` is what it cost beyond the invoice amount (Lightning fee plus input fees). */
export interface InvoicePayment {
  state: 'paid' | 'failed' | 'pending';
  amount: number;
  fee: number;
  quote: string;
  detail?: string;
}

/**
 * Where a wallet keeps its proofs (and a ChannelPayer its channels): a file
 * in Node, localStorage in the browser, or nothing.
 *
 * With `entries` (the browser's store, src/web/local-store.ts), each item
 * has an entry of its own: each proof, each Lightning payment in flight, each
 * channel. Several tabs of an origin share the store, each with its own copy
 * in memory, and a tab writes only the entries of what it added, changed or
 * removed. Two tabs that write at the same moment then write different
 * entries, so neither write can erase the other (audit 2026-12-22, R1). The
 * single entry (`load`/`save`) then only holds data from before entries,
 * which is moved into them on load.
 *
 * Without `entries`, everything is one entry (a file in Node). A writer never
 * puts its whole list over what is stored: it reads the entry again and
 * writes back only its own changes. `read` reads what is stored now, at once:
 * only for a store whose `save` also writes at once. The read and the write
 * then happen together. Without it, the entry is read with `load` first and
 * written after that answer, one write at a time. That is safe for one
 * process, and for tabs whose writes come apart; tabs of one browser that
 * write at the same moment each merge into their own stale copy (R1), which
 * is why the browser uses `entries`.
 */
export interface ProofStore {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
  read?(): string | null;
  entries?: Entries;
}

/**
 * A store's items, one entry each, each read and written alone and at once
 * (localStorage: one key each). One writer's change to an item is one entry
 * written or removed, never a rewrite of what other writers own.
 */
export interface Entries {
  /** Every entry now, by id. */
  all(): Map<string, string>;
  get(id: string): string | null;
  set(id: string, data: string): void;
  remove(id: string): void;
  /**
   * Operations finished lately, by id: in a store whose reads and writes are
   * ordered over all tabs (IndexedDB), as those above are not (another
   * renderer's copy may be behind by any time). Written once an operation's
   * outcome is stored and before its lock is let go, so whoever holds the
   * lock next sees it, however old its copy of the entries (audit B4, F3).
   */
  finished?: { add(id: string): Promise<void>; has(id: string): Promise<boolean> };
  /**
   * One program's alone (lib/file-store.ts, fileWallet): nobody is there to
   * press "Take it back", and no other tab may be at work, so what is found
   * unfinished is settled with the mint at once, and again until it answers.
   */
  sole?: boolean;
  /** Several writes as one: all of them, or none. */
  together?<T>(fn: () => T): T;
}

/** Let an operation's lock go once every tab can tell that it is finished (Entries.finished). If that cannot be written, as before it. */
function letGo(e: Entries | undefined, id: string, release: (() => void) | undefined): Promise<void> {
  if (!e?.finished) return Promise.resolve(release?.());
  return e.finished.add(id).catch(() => undefined).then(() => release?.());
}

/** A writer's changes applied to what is stored now: the data to write, and what to note once it is written. */
export interface Merged {
  data: string;
  written(): void;
}

/**
 * Write `merge(what is stored now)`: at once if the store can be read at
 * once (the read and the write before this returns, for localStorage),
 * otherwise after reading it, one write at a time (`chain`).
 */
export function writeMerged(store: ProofStore, merge: (current: string | null) => Merged, chain: { last: Promise<unknown> }): Promise<void> {
  if (store.read) {
    try {
      const m = merge(store.read());
      return store.save(m.data).then(() => m.written());
    } catch (e) {
      return Promise.reject(e);
    }
  }
  const p = chain.last.then(async () => {
    const m = merge(await store.load());
    await store.save(m.data);
    m.written();
  });
  chain.last = p.catch(() => undefined);
  return p;
}

/**
 * Minimal ecash wallet for a viewer (Node or browser): holds bearer proofs
 * from one mint in a pluggable store. The mint cannot link a withdrawal (top-up) to a later spend: that
 * unlinkability is what makes the viewer anonymous to the key server.
 */
/** Entry ids in a wallet store with `entries`: one per proof (by secret), one per Lightning payment in flight (by quote). */
const proofEntry = (secret: string) => `p:${secret}`;
const meltEntry = (quote: string) => `m:${quote}`;

/**
 * A mint operation written down before the mint is asked (audit Q2): the
 * outputs that will be this wallet's (secret and blinding factor, as
 * cashu-ts serializes them), the blinded messages of the others (a payee's,
 * a channel's: only to ask the mint whether it signed them), and the inputs
 * it spends; room for its result is kept beside it (roomEntry). Written
 * before the request, so a full storage stops the operation before the
 * mint acts; removed once its proofs are stored. One left behind by a page that went waits, its
 * inputs set aside, until the viewer takes it back (takeBackInterrupted).
 * A top-up has no inputs: its quote, to ask the mint whether it was issued
 * (carriedOut).
 */
interface OpRecord {
  at: number;
  inputs: string[];
  outputs: SerializedOutputData[];
  others?: SerializedBlindedMessage[];
  quote?: string;
  /** Earlier claims of the same quote that the mint refused for their keyset, kept until one is signed (mintQuote): their ids. */
  over?: string[];
  /** A claim whose outputs come from the words: "Restore from words" finds them without this record. */
  words?: true;
}
const opEntry = (id: string) => `o:${id}`;
/**
 * The room an operation's proofs will take: padding in an entry of its own
 * (not in its record), let go of just before they are written, also when
 * one left behind is taken back (so that always fits). The record itself is
 * never rewritten, so a tab whose copy of storage is behind another
 * renderer's (lib/viewing-lock.ts, lateWrites) never writes back a record
 * that tab has finished and removed.
 */
const roomEntry = (op: string) => `r:${op}`;
/**
 * The outputs, in full, of a token this wallet makes to hand over (pay,
 * withdraw). While they are written here the token is still this wallet's,
 * and comes back with the rest of its operation; they go before it is handed
 * over, whether or not the operation's result could be stored.
 */
const tokenEntry = (op: string) => `t:${op}`;
/** What an unfinished operation's inputs become when they are taken back (swapBack): outputs of ours, written down before the mint sees them. */
const backEntry = (op: string) => `b:${op}`;
/** Everything of an operation but its record: worth nothing without it. */
const besides = (op: string) => [roomEntry(op), tokenEntry(op), backEntry(op)];
const isBesides = (id: string) => /^[rtb]:/.test(id);
/** Outputs written down in full (tokenEntry, backEntry), if any are. */
const outputsIn = (e: Entries, key: string): SerializedOutputData[] | undefined => {
  const json = e.get(key);
  return json === null ? undefined : (JSON.parse(json) as SerializedOutputData[]);
};
/** The Web Lock a tab holds while one of its operations is written down and not finished (lib/viewing-lock.ts). */
const OP_LOCK = 'ppk-op:';
/**
 * Room kept per proof an operation will add: its entry's key (the store's
 * key, `#p:` and the 64-character secret: about 110 characters) and value
 * (about 370 with a DLEQ proof), with a margin for a longer mint URL.
 */
const ROOM_PER_PROOF = 700;
/** And per output written down for a take-back (backEntry), before the mint is asked for it: about 425 characters. */
const ROOM_PER_OUTPUT = 450;
/** Without Web Locks, a record is taken for its page's only after this long (seconds). */
const ORPHAN_AFTER = 86_400;
/** Waits before a request is sent again of which nothing tells what came of it (atMint). */
const AGAIN_MS = [300, 1_000, 2_500];
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** Another program has this wallet now (lib/file-store.ts, fileWallet): nothing more is written or paid from here. */
export class WalletTaken extends Error {}

/**
 * There was no room on the device to write a payment down before it went
 * to the mint (audit Q2): the mint was not asked, nothing was spent.
 */
export class StorageFull extends Error {
  override name = 'StorageFull';
}

/**
 * Mint error codes (NUTs, error_codes.md; Nutshell 0.22 and CDK send these)
 * that say the request was invalid in itself, so the mint did nothing with
 * it, and that no earlier attempt of the same request can have caused:
 * cashu-ts sends a NUT-19 cached request (a swap, a mint) again after a
 * network error or a 5xx, and that retry may meet what the first attempt did.
 */
const INVALID_REQUEST = new Set([
  10001, // a proof does not verify
  11005, // inputs and outputs not balanced (the fee)
  11006, // an amount outside the mint's limits
  11007, // duplicate inputs
  11008, // duplicate outputs
  11009, // inputs or outputs of several units
  11010, // inputs and outputs of different units
  11013, // unit not supported
  12001, // keyset not known
  12002, // keyset inactive
  20001, // mint quote not paid
  20003, // minting disabled
  20008, // mint quote signature invalid (NUT-20)
  20009, // mint quote needs a pubkey (NUT-20)
  30001, // clear authentication required (NUT-21)
  30002, // clear authentication failed
  31001, // blind authentication required (NUT-22)
  31002, // blind authentication failed
]);

/**
 * The mint refused the request (a swap or a mint is all or nothing): this
 * attempt did nothing, though an earlier attempt of it may have (atMint asks
 * of its inputs or quote, carriedOut). Only an invalid request
 * (INVALID_REQUEST) or a stale keyset;
 * everything else is unknown, perhaps carried out, and is settled by asking
 * the mint (NUT-09) for the operation's own outputs (audit round 4, B1):
 * - any 2xx (cashu-ts reports one whose body is cut off or unreadable as
 *   HttpResponseError, with its status);
 * - a 400 with code 0 or none (Nutshell 0.22 answers that to any exception,
 *   even one raised after the swap committed);
 * - inputs already spent or pending, outputs already signed or pending
 *   (11001 to 11004), a quote issued, pending or expired (20002, 20005,
 *   20007): a retry of a request the mint carried out meets these too;
 * - a 429: Nutshell's rate limit comes before its NUT-19 cache, so a retry
 *   of a swap already done can get one;
 * - a 5xx, a network error.
 */
const refused = (e: unknown) => (isMintOperationError(e) && INVALID_REQUEST.has(e.code)) || e instanceof StaleKeysetError;

/**
 * What an error says of a swap of which the mint has signed nothing so far.
 * That alone does not say that it never will: its request may still be on
 * its way (a gateway that gave up waiting, a line that broke), or the mint
 * at work on it.
 * - `never`: refused for what it is, or its inputs are spent, by another
 *   then. The same request sent earlier can fare no better.
 * - `notNow`: this try did nothing: a limit on requests, a proxy's 4xx,
 *   Nutshell's code 0, "pending" (the mint is at work on another with its
 *   inputs), an error of our own before it was sent. Of a try before it, it
 *   says nothing: that may be the other one.
 * - `maybe`: no answer, a 5xx, an answer that cannot be read.
 */
const saysOf = (e: unknown): 'never' | 'notNow' | 'maybe' => {
  if (e instanceof StaleKeysetError) return 'never';
  if (isMintOperationError(e)) return !e.code || pendingAtMint(e) ? 'notNow' : e.code === 11003 ? 'maybe' : 'never';
  if (e instanceof HttpResponseError) return e.status >= 400 && e.status < 500 ? 'notNow' : 'maybe';
  return e instanceof NetworkError ? 'maybe' : 'notNow';
};

/**
 * A top-up the mint did not carry out, whose quote reads PAID: paid, not
 * claimed, and still claimable (audit round 7 check, D2, D3). Its record
 * (with the quote) is kept, and its lock held, for mintQuote:
 * - `same`: nothing signed; the same request is sent again, under the same
 *   record (round 9, E2);
 * - `collided`: its outputs signed by another request (another copy of the
 *   words, D2); a claim on new, random outputs, whose record replaces this
 *   one (round 9, E1);
 * - `keyset`: nothing signed, and its outputs on a keyset the mint no
 *   longer signs on (refused, 12001 or 12002); they never can be signed
 *   now. The keysets are loaded again, and a claim on new outputs replaces
 *   this record (round 10, F1).
 */
class ClaimAgain extends Error {
  override name = 'ClaimAgain';
  constructor(
    readonly op: string | undefined,
    override readonly cause: unknown,
    readonly kind: 'same' | 'collided' | 'keyset',
  ) {
    super('the quote is paid and not claimed: claimed again');
  }
}

/** The mint refused outputs for their keyset (not known, or inactive: rotated out), or cashu-ts found the keyset stale. */
const keysetRefused = (e: unknown) => (isMintOperationError(e) && (e.code === 12001 || e.code === 12002)) || e instanceof StaleKeysetError;

/** How many times one claim of a paid quote is sent before it is left for "Take it back" (mintQuote). */
const CLAIMS = 3;

/**
 * A top-up whose invoice is paid but whose ecash the mint has not given
 * yet: its quote is kept on this device, and "Take it back" claims it
 * (audit round 7 check, D2, D3). Not a failed top-up: nothing is lost.
 */
export class PaidNotReceived extends Error {
  override name = 'PaidNotReceived';
}

/** Errors after which the mint is known to have done nothing, now or later (atMint marks them): a refusal with an input unspent or the quote unpaid, or one that says `never` (saysOf) with none of the operation's outputs signed when asked. */
const nothingDone = new WeakSet<object>();
const didNothing = (e: unknown) => typeof e === 'object' && e !== null && nothingDone.has(e);
const nothingWasDone = <T extends object>(e: T): T => (nothingDone.add(e), e);
const markNothingDone = (e: unknown) => void (typeof e === 'object' && e !== null && nothingDone.add(e));

/**
 * What became of a token taken back (ViewerWallet.pay's `takeBack`):
 * - `back`: the mint swapped it for this wallet: this much (after its fee) is here again;
 * - `spent`: the mint did not carry the take-back out, and says (NUT-07) the token is spent: by
 *   whoever it was given to;
 * - `unsure`: the mint could not be asked, or could not tell whether it carried the take-back
 *   out (so a later "spent" may be this take-back's own doing), or refused it for another
 *   reason with the token unspent. Not the payee's doing: try again later. `idle`: this
 *   take-back is known to have done nothing (refused with nothing signed, or stopped before
 *   the mint); `pending`: an input is PENDING at the mint, and was when this take-back came
 *   to it the first time (in the payee's hands: a Lightning payment under way, say; the mint
 *   at work on a take-back of ours says so only to one sent after it); `noRoom`: stopped
 *   before the mint for want of room to write it down (StorageFull), the token held in memory
 *   only.
 */
export type TakeBack = { back: number } | { spent: true } | { unsure: string; idle?: true; pending?: true; noRoom?: true };

const asOutputData = (o: OutputDataLike) => (o instanceof OutputData ? o : OutputData.deserialize(OutputData.serialize(o)));

/**
 * Which of these outputs the mint has signed (NUT-09 restore, read-only):
 * a proof for each of `own` it signed (undefined for the others), and how
 * many of all it signed (`probe`: blinded messages whose secrets we do not
 * hold). Shows the mint only blinded messages it saw in the operation.
 * A signature that is not for this output as it was asked (another amount:
 * a copy of the same words had the same blinded message signed for another
 * amount, audit round 6, C1b) is counted signed, with no proof: that
 * request was not this one.
 */
async function restoreSigned(wallet: Wallet, own: OutputData[], probe: SerializedBlindedMessage[] = []): Promise<{ own: (Proof | undefined)[]; signed: number }> {
  const all = [...own.map((o) => o.blindedMessage), ...probe];
  const byB = new Map<string, SerializedBlindedSignature>();
  for (let i = 0; i < all.length; i += 100) {
    const res = await wallet.mint.restore({ outputs: all.slice(i, i + 100) });
    res.outputs.forEach((o, j) => byB.set(o.B_, res.signatures[j]!));
  }
  const proofs: (Proof | undefined)[] = [];
  for (const o of own) {
    const sig = byB.get(o.blindedMessage.B_);
    if (sig) await wallet.ensureOperableKeysets([sig.id]).catch(() => undefined);
    proofs.push(sig ? notOurs(() => checkedProof(o, sig, wallet.getKeyset(sig.id))) : undefined);
  }
  return { own: proofs, signed: byB.size };
}
const notOurs = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch (e) {
    if (e instanceof SpilmanError && e.code === 'bad_signatures') return undefined;
    throw e;
  }
};

/**
 * Whether the mint carried out an operation, asked of the operation itself.
 * True or false only on a definite answer; undefined when it cannot be told
 * (audit round 7, D1):
 * - a swap's inputs (NUT-07): all SPENT, true; one UNSPENT and none in
 *   another state, false (a swap is all or nothing); one PENDING, or a state
 *   not known, undefined;
 * - a top-up's quote (NUT-04), the state word as the mint sent it: ISSUED,
 *   true; UNPAID, false; anything else (PENDING: the mint signs and then
 *   marks the quote issued, and a crash in between leaves it pending for
 *   good; or PAID), undefined. Not cashu-ts's state, which reads a pending
 *   quote as PAID.
 * A restore (NUT-09) shows only that the operation's outputs were signed,
 * not that this request was: a wallet whose secrets come from words (the
 * vault) can send outputs another copy of the same words already had
 * signed, and the mint refuses it (11003) and does nothing (audit round 6,
 * C1). Shows the mint only what the operation showed it.
 */
async function carriedOut(wallet: Wallet, inputs: Pick<Proof, 'secret'>[], quote: string | undefined): Promise<boolean | undefined> {
  if (inputs.length) {
    const states = await wallet.checkProofsStates(inputs);
    if (states.length !== inputs.length || states.some((st) => st.state !== 'UNSPENT' && st.state !== 'SPENT')) return undefined;
    return !states.some((st) => st.state === 'UNSPENT');
  }
  if (quote === undefined) return undefined;
  return issued(await quoteState(wallet, quote));
}

/** Whether a top-up was carried out, by its quote's state word (carriedOut): ISSUED, yes; UNPAID, no; anything else, cannot tell. */
const issued = (state: string | undefined) => (state === 'ISSUED' ? true : state === 'UNPAID' ? false : undefined);

/** The headers cashu-ts 4.15 sends with a GET (src/transport/request.ts): outside a browser, a User-Agent too. */
const CASHU_TS_GET_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  ...(typeof (globalThis as { document?: unknown }).document === 'undefined' && typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === 'undefined' && { 'User-Agent': 'Mozilla/5.0' }),
};

/** The fetch options cashu-ts 4.15 sends with a GET: a browser reaching the mint directly then marks the two alike (no Referer, the same cache headers). */
const CASHU_TS_FETCH: RequestInit = { cache: 'no-store', credentials: 'omit', referrer: '', referrerPolicy: 'no-referrer' };

/**
 * A mint quote's state word as the mint sent it (NUT-04), or undefined if
 * the answer is not for this quote. Sent as cashu-ts sends its own polling
 * of the quote (claimQuote), headers and fetch options, so the mint cannot
 * tell the two apart (audit round 7 check, a nit; round 8 check, a nit).
 */
async function quoteState(wallet: Wallet, quote: string): Promise<string | undefined> {
  const res = await fetch(`${noEndSlashes(wallet.mint.mintUrl)}/v1/mint/quote/bolt11/${encodeURIComponent(quote)}`, { headers: CASHU_TS_GET_HEADERS, ...CASHU_TS_FETCH });
  if (!res.ok) return undefined;
  const q = (await res.json()) as { quote?: unknown; state?: unknown };
  return q.quote === quote && typeof q.state === 'string' ? q.state : undefined;
}

/**
 * A kept-alive socket the mint's server closed just as it was reused (its
 * keep-alive timeout ran out): Node's fetch fails with UND_ERR_SOCKET or
 * ECONNRESET, where a browser sends the request again itself.
 */
function socketReset(e: unknown): boolean {
  for (let c = e, depth = 0; typeof c === 'object' && c !== null && depth < 5; c = (c as { cause?: unknown }).cause, depth++) {
    const code = (c as { code?: unknown }).code;
    if (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET') return true;
  }
  return false;
}

/**
 * The mint's info, keysets and keys (GETs only), loaded once more after a
 * socket reset (item 7): the same requests again, on a new connection, so
 * nothing new for the mint to link. Nothing else is sent again: a POST may
 * have been carried out (cashu-ts's own NUT-19 retry covers a swap, a mint
 * and a melt).
 */
async function loadMint(wallet: Wallet, force = false): Promise<void> {
  try {
    await wallet.loadMint(force);
  } catch (e) {
    if (!socketReset(e)) throw e;
    await wallet.loadMint(force);
  }
}

/** Every operation written down in the store (OpRecord), by entry id. */
function readOps(e: Entries): Map<string, OpRecord> {
  const out = new Map<string, OpRecord>();
  for (const [id, data] of e.all()) {
    if (!id.startsWith('o:')) continue;
    try {
      out.set(id, JSON.parse(data) as OpRecord);
    } catch {
      /* unreadable: skipped */
    }
  }
  return out;
}

/**
 * Settle an operation a page left unfinished, with the mint (audit Q2).
 * Signed: it happened, so its outputs are this wallet's (stored as they
 * are: the mint has seen only their blinded messages) and its inputs are
 * spent. Not signed: it may still be (saysOf), so its inputs are swapped for
 * new proofs of ours (swapBack; they too are `signed` then): after that it
 * never can. `unsigned`: it never will be, and these of its inputs are still
 * ours. Undefined: another tab has settled it already. Throws if the mint
 * does not answer (it stays for later).
 * `fromWords`: the wallet's secrets come from words, so outputs found
 * signed may be another copy's (carriedOut asks the mint about the
 * operation itself). A wallet with random secrets does not ask: only it
 * ever held those blinded messages, so signed means carried out; and asking
 * would show the mint, in the take-back, the inputs of an operation it may
 * never have received, which it then sees spent later (a link it has not).
 */
async function settleOp(wallet: Wallet, e: Entries, id: string, fromWords = false): Promise<{ signed: Proof[] } | { unsigned: Proof[] } | { again: Again } | undefined> {
  // (`again`: a top-up whose quote is still PAID and whose outputs never can be signed by this request: signed by another
  // request, round 9 E1, or on a keyset the mint no longer signs on, round 10 F1. Claimed again on new outputs by the
  // caller.)
  // As it is stored now (its tab's lock is held by the caller), once the writes of the lock's last holder have arrived.
  await lateWrites();
  const raw = e.get(id);
  const op = id.slice(2);
  const room = roomEntry(op);
  if (raw === null) return undefined;
  // Finished by another tab, whose writes have not reached this one's copy yet: nothing left to settle, nor to write.
  if (await e.finished?.has(op).catch(() => false)) return undefined;
  const rec = JSON.parse(raw) as OpRecord;
  // (A token it was to make and hand over, never handed over: ours like the rest.)
  const token = outputsIn(e, tokenEntry(op));
  // A top-up's quote (recorded since round 7; a record from before has none). Its state word is read before the
  // restore (round 9, E2): Nutshell commits a top-up's signatures before the quote reads ISSUED, so ISSUED read first
  // and nothing signed after is definite. In the other order, the record's own request could land in between.
  const quote = rec.inputs.length === 0 ? rec.quote : undefined;
  const first = quote === undefined ? undefined : await quoteState(wallet, quote);
  const restore = () =>
    restoreSigned(
      wallet,
      [...rec.outputs, ...(token ?? [])].map((o) => OutputData.deserialize(o)),
      token ? undefined : rec.others,
    );
  /** Its inputs, as far as they are this wallet's (a token taken in was never stored). */
  const inputs = rec.inputs.flatMap((s) => {
    const p = e.get(proofEntry(s));
    return p === null ? [] : deserializeProofs([p]);
  });
  const unsigned = (ours = inputs) => {
    for (const k of besides(op)) e.remove(k);
    for (const p of inputs) if (!ours.includes(p)) e.remove(proofEntry(p.secret));
    e.remove(id);
    return { unsigned: ours };
  };
  /** These proofs in place of its inputs, its record and all that goes with it. */
  const signed = (proofs: Proof[]) => {
    if (e.get(id) !== raw) return undefined; // settled (or changed) by another tab meanwhile
    // All or nothing (audit round 3, A2): its room let go of, then its proofs written; if a write fails, the
    // ones written go again and its room comes back, so nothing of it is stored half. Then its inputs and it go.
    // (A crash part-way leaves some written: they stay set aside with it at load, ownSecrets, until it is settled.)
    const one = serializeProofs(proofs);
    const wrote: string[] = [];
    const padding = e.get(room);
    try {
      if (padding !== null) e.remove(room);
      proofs.forEach((p, i) => {
        const k = proofEntry(p.secret);
        if (e.get(k) !== null) return; // written by an earlier take-back cut short (set aside since, never spent)
        e.set(k, one[i]!);
        wrote.push(k);
      });
    } catch (err) {
      for (const k of wrote) e.remove(k);
      // Its room back only with its record (item 8): a room without one is kept by nothing and freed by nothing but
      // the load (open). This copy may still show a record another renderer has removed (B4); the load frees that.
      if (padding !== null && e.get(id) !== null)
        try {
          e.set(room, padding);
        } catch {
          /* its room is taken: the record stays, without it */
        }
      throw err;
    }
    for (const s of rec.inputs) e.remove(proofEntry(s));
    for (const k of besides(op)) e.remove(k);
    e.remove(id);
    return { signed: proofs };
  };
  // Taken back before, the answer lost: that came first, so nothing else of it can have been carried out.
  const before = outputsIn(e, backEntry(op));
  const had = before && (await restoreOwnOutputs(wallet, before));
  if (had) return signed(had);
  let r = await restore();
  if (!r.signed && quote !== undefined) {
    // None of its outputs signed. A top-up whose quote read PAID was never claimed, and still can be (D3): the same
    // request is sent again, its outputs and its quote, as cashu-ts's own retry sends it. That shows the mint nothing
    // new, and this request and one of it still on its way can only both have these same outputs signed (E2). Then
    // asked again. UNPAID, or ISSUED (by another request, as read first): nothing of it is ours. Anything else
    // (PENDING, no answer for this quote): cannot tell yet.
    if (first === 'PAID') {
      const sent = await wallet.mint.mintBolt11({ quote, outputs: rec.outputs.map((o) => OutputData.deserialize(o).blindedMessage) }).then(
        () => undefined,
        (err: unknown) => err,
      );
      // Asked again whatever the answer, before anything is decided.
      r = await restore();
      // Refused for its keyset, and still nothing signed: these outputs never can be now (F1). Claimed on new ones,
      // once the keysets are loaded again.
      if (!r.signed && keysetRefused(sent)) return { again: { quote, amount: amountOf(rec), random: false, refresh: true } };
      if (!r.signed) throw new Error('the paid quote is not claimed yet');
    } else if (first !== 'UNPAID' && first !== 'ISSUED') throw new Error('the mint cannot tell yet whether the top-up was claimed');
  }
  if (!r.signed && rec.inputs.length) {
    // A token taken in: whoever gave it has it still, and may give it again (receive). Kept for a day in case its request was only late.
    if (!inputs.length) {
      if (Date.now() / 1000 - rec.at < ORPHAN_AFTER) throw new NotYet('the mint has not taken the token in so far');
      return unsigned();
    }
    const got = await swapBack(wallet, e, op, inputs);
    if (got !== 'spent') return got ? signed(got) : unsigned();
    // By this operation after all, or by another: then what is left of its inputs is ours.
    r = await restore();
    if (!r.signed) {
      const states = await wallet.checkProofsStates(inputs);
      if (states.some((x) => x.state !== 'SPENT' && x.state !== 'UNSPENT')) throw new Error('the mint cannot tell yet whether it carried the operation out');
      return unsigned(inputs.filter((_, i) => states[i]?.state === 'UNSPENT'));
    }
  }
  if (!r.signed) return unsigned();
  // Signed, all or some: by this operation only if the mint carried it out. Not carried out, it never can be now
  // (its outputs are signed already: the mint would refuse it, 11003), so its inputs are still ours. A record from
  // before quotes were recorded (a top-up's) has nothing to ask: as before, by the restore.
  if (fromWords && (rec.inputs.length > 0 || quote !== undefined)) {
    // The quote's state now, after the restore (the request sent again above may have been carried out since).
    const now = quote === undefined ? undefined : await quoteState(wallet, quote);
    const did =
      quote !== undefined
        ? issued(now)
        : await carriedOut(
            wallet,
            rec.inputs.map((secret) => ({ secret })),
            undefined,
          );
    if (did === false) return unsigned();
    // Its outputs signed by another request (another copy of the words, C1) while its quote reads PAID: this one was
    // never carried out, and the quote can still be claimed, on new outputs (D2; random ones, E1).
    if (did === undefined && quote !== undefined && now === 'PAID') return { again: { quote, amount: amountOf(rec), random: true, refresh: false } };
    if (did === undefined) throw new Error('the mint cannot tell yet whether it carried the operation out');
  }
  if (r.own.some((p) => !p)) throw new Error('the mint signed only some of the outputs');
  return signed(r.own as Proof[]);
}

/** Nothing to decide yet, though the mint answers (settleOp). */
class NotYet extends Error {}

/** A token, by the secrets of its proofs. */
const tokenKey = (secrets: string[]) => [...secrets].sort().join();

/** What an operation is, beside its inputs and outputs (beginOp, atMint). */
interface How {
  quote?: string;
  replaces?: string;
  reuse?: string;
  again?: number;
  token?: boolean;
  over?: string[];
  words?: boolean;
}

/** What taking these proofs back makes of them (swapBack): the amounts, or none if they are worth no more than the fee. */
function backAmounts(wallet: Wallet, inputs: Proof[]): number[] {
  const amount = total(inputs) - wallet.getFeesForProofs(inputs).toNumber();
  return amount > 0 ? standardDenominations(amount, Object.keys(wallet.getKeyset().keys).map(Number)) : [];
}

/**
 * The inputs of an operation the mint has signed nothing of, swapped for new
 * proofs of ours: from then on it can never be carried out, wherever its
 * request still is. The new outputs are written down first (backEntry), so
 * that one whose answer is lost is asked for, and sent, again as it was. On
 * random secrets also in a wallet from words (as a claim after a collision,
 * round 9, E1). 'spent': the inputs are; undefined: they are worth no more
 * than the fee, and stay as they are.
 */
async function swapBack(wallet: Wallet, e: Entries, op: string, inputs: Proof[]): Promise<Proof[] | 'spent' | undefined> {
  const fees = wallet.getFeesForProofs(inputs);
  const amount = total(inputs) - fees.toNumber();
  if (amount <= 0) return undefined;
  try {
    return await swapSaved(wallet, outputsIn(e, backEntry(op)), {
      make: () => OutputData.createRandomData(amount, wallet.getKeyset(), backAmounts(wallet, inputs)),
      save: (outputs) => {
        // In the operation's own room, which shrinks by as much: a take-back needs no other.
        const size = () => e.get(backEntry(op))?.length ?? 0;
        const before = size();
        const room = e.get(roomEntry(op));
        if (room !== null) e.remove(roomEntry(op));
        try {
          e.set(backEntry(op), JSON.stringify(outputs));
        } finally {
          const left = room?.slice(Math.max(0, size() - before));
          if (left)
            try {
              e.set(roomEntry(op), left);
            } catch {
              /* its room is taken: what it is for is written, or the record stays without it */
            }
        }
      },
      swap: async (keepOutputs) => (await wallet.completeSwap({ amount: Amount.from(amount), fees, keysetId: wallet.keysetId, inputs, keepOutputs, sendOutputs: [], unselectedProofs: [] })).keep,
    });
  } catch (err) {
    if (isMintOperationError(err) && err.code === 11001) return 'spent';
    throw err;
  }
}

/** A paid quote to claim again on new outputs (settleOp): random ones after a collision; with the keysets loaded again after a keyset refusal. */
interface Again {
  quote: string;
  amount: number;
  random: boolean;
  refresh: boolean;
}
/** What an operation asked the mint to sign, in all. */
const amountOf = (rec: OpRecord) => rec.outputs.reduce((t, o) => t + Number(o.blindedMessage.amount), 0);

/** The secrets of an operation's own outputs, a token's not handed over among them, and of what its inputs become when taken back: the proofs it will add (set aside with it until it is settled). */
const ownSecrets = (rec: OpRecord, e?: Entries, op?: string) =>
  [...rec.outputs, ...((e && op && outputsIn(e, tokenEntry(op))) || []), ...((e && op && outputsIn(e, backEntry(op))) || [])].map((o) => new TextDecoder().decode(OutputData.deserialize(o).secret));

/** The entry that records what was moved from the single entry into entries (moveOnce). */
export const MOVED_ENTRY = '!moved';
/** An item's mark in MOVED_ENTRY: 64 bits of SHA-256 of its entry id, not the id (a proof's secret) itself. */
const movedMark = (id: string) => bytesToHex(sha256(utf8ToBytes(id))).slice(0, 16);

/**
 * Move items from a store's single entry (from before entries) into
 * entries, each once (audit 2026-12-22, M1 and FS1). After the first move
 * the single entry is written only by a tab still running the code from
 * before, from its own stale copy: it may list items this code has since
 * spent, given away or forgotten, whose entries are gone. So the move is
 * recorded (MOVED_ENTRY, a mark per item moved), and an item already moved
 * is never moved again, whatever the single entry says later; only items
 * never seen before (the old tab's own new proofs or channels) are taken,
 * and marked in turn. Nothing is removed for being absent from the single
 * entry: a stale list leaves out what it never knew.
 *
 * `data` undefined: mark the item without taking it (nothing in it to
 * keep). Entries first, then the marks: a crash in between leaves items
 * with entries and the single entry still there, which the next load marks
 * without taking again. If the marks cannot be written (storage full), the
 * entries this call wrote are removed again and it returns false: the
 * single entry must then stay, and the next load tries again.
 */
export function moveOnce(e: Entries, items: { id: string; data?: string }[]): boolean {
  let marks: string[] = [];
  try {
    const m = JSON.parse(e.get(MOVED_ENTRY) ?? '[]') as unknown;
    if (Array.isArray(m)) marks = m.filter((x): x is string => typeof x === 'string');
  } catch {
    /* unreadable: as if none */
  }
  const moved = new Set(marks);
  const wrote: string[] = [];
  try {
    for (const { id, data } of items) {
      const mark = movedMark(id);
      if (moved.has(mark)) continue;
      if (data !== undefined && e.get(id) === null) {
        e.set(id, data);
        wrote.push(id);
      }
      moved.add(mark);
    }
    if (moved.size > marks.length) e.set(MOVED_ENTRY, JSON.stringify([...moved]));
    return true;
  } catch {
    for (const id of wrote) e.remove(id);
    return false;
  }
}

function readEntries(e: Entries): { list: string[]; pending: PendingMelt[] } {
  const list: string[] = [];
  const pending: PendingMelt[] = [];
  for (const [id, data] of e.all()) {
    try {
      if (id.startsWith('p:') && deserializeProofs([data]).length === 1) list.push(data);
      else if (id.startsWith('m:')) pending.push(JSON.parse(data) as PendingMelt);
    } catch {
      /* unreadable: skipped */
    }
  }
  return { list, pending };
}

export class ViewerWallet {
  /** The proofs (by secret) and Lightning payments in flight (by quote) as this wallet last read or wrote them: what differs now is its own change. */
  private baseProofs: Set<string>;
  private baseMelts: Set<string>;
  private readonly writes = { last: Promise.resolve() as Promise<unknown> };
  /** The mint's answers not stored yet (storage full, audit Q2): kept aside in this tab, never spent, written as soon as there is room. */
  private held: Proof[] = [];
  /** Some of `held` came from an operation whose record is not written yet (finish): a closed tab would lose it. */
  private unrecorded = false;
  /**
   * Records of paid top-ups claimed with no room to write them (beginOp),
   * by operation: kept in this tab, written as soon as there is room
   * (saveUnsaved), then settled like any other (round 9, E3).
   */
  private readonly unwritten = new Map<string, string>();
  /** Operations a page left unfinished, with their inputs (set aside: not in `proofs`), until takeBackInterrupted. */
  private readonly interrupted = new Map<string, { rec: OpRecord; inputs: Proof[] }>();
  /** This tab's operations written down (OpRecord): the padding of its room (roomEntry), and its lock. */
  private readonly ops = new Map<string, { room?: string; release?: () => void }>();
  /** Operations done: their records go once their proofs are written. */
  private readonly done = new Set<string>();
  /** Others' outputs (their `B_`) of operations left with their outcome unknown, in a wallet that keeps no records (unsettled). */
  private readonly unsure = new Set<string>();
  /** What cashu-ts has sent again by itself. */
  private resends = new Resends();
  /** Tokens taken in after all, as an operation left unfinished was settled, and how much each gave: for whoever asks for one again (takeBack). */
  private readonly cameIn = new Map<string, number>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs = RETRY_FIRST_MS;
  /** What the viewer should know about this wallet's storage now (a sentence); undefined when all is stored. */
  storageProblem?: string;
  /** Secrets from words (NUT-13, the vault): another copy of the words may have outputs signed that this one sends (carriedOut). */
  private fromWords = false;
  private readonly storageListeners = new Set<(problem: string | undefined) => void>();

  private constructor(
    readonly wallet: Wallet,
    readonly mintUrl: string,
    readonly unit: string,
    private proofs: Proof[],
    private readonly store?: ProofStore,
    private pendingMelts: PendingMelt[] = [],
  ) {
    this.baseProofs = new Set(proofs.map((p) => p.secret));
    this.baseMelts = new Set(pendingMelts.map((m) => m.quote));
  }

  static async open(
    mintUrl: string,
    opts: { store?: ProofStore; unit?: string; /** e.g. deterministic secrets from a seed (NUT-13), so the wallet can be restored from words. */ walletOptions?: Partial<ConstructorParameters<typeof Wallet>[1]> } = {},
  ): Promise<ViewerWallet> {
    const unit = opts.unit ?? 'sat';
    const resends = new Resends();
    const wallet = new Wallet(mintUrl, { ...opts.walletOptions, unit, logger: resends });
    await loadMint(wallet);
    const saved = await opts.store?.load();
    // A plain array of proofs; or, only while a Lightning payment is unresolved, { proofs, pendingMelts }.
    const data = saved ? (JSON.parse(saved) as string[] | { proofs: string[]; pendingMelts?: PendingMelt[] }) : [];
    let list = Array.isArray(data) ? data : data.proofs;
    let pending = Array.isArray(data) ? [] : (data.pendingMelts ?? []);
    const e = opts.store?.entries;
    if (e && opts.store) {
      // Proofs and payments kept in the single entry (before entries): each into its own entry, once (moveOnce, audit M1),
      // then the single entry goes. What is added comes first: a crash in between leaves both, never neither.
      const old = deserializeProofs(list);
      const one = serializeProofs(old);
      const moved = moveOnce(e, [...old.map((p, i) => ({ id: proofEntry(p.secret), data: one[i]! })), ...pending.map((m) => ({ id: meltEntry(m.quote), data: JSON.stringify(m) }))]);
      if (saved && moved) await opts.store.save('');
      ({ list, pending } = readEntries(e));
      // Operations written down and not finished (audit Q2): their inputs, and any of their own outputs already
      // stored (a take-back cut short, A2), are not spendable here, whether another tab is doing one now or a page
      // left it behind. One left behind (its tab's lock is free; without Web Locks, a day old) waits until the viewer
      // takes it back: settling it at once would tell the mint that whoever made it is back now (as a viewing's
      // left-over channel waits for "Close all"). It keeps its room meanwhile, so the take-back always fits. Whether
      // it was left behind is decided under its lock, from the record as stored then (A3): one that another tab
      // finished meanwhile is gone. The load writes nothing of it: this copy of storage may be behind another
      // renderer's (lateWrites).
      const now = Math.floor(Date.now() / 1000);
      const interrupted = new Map<string, { rec: OpRecord; inputs: Proof[] }>();
      const aside = new Set<string>();
      /** The record as stored now. */
      const leftBehind = (id: string) => {
        const raw = e.get(id);
        if (raw === null) return undefined;
        try {
          return JSON.parse(raw) as OpRecord;
        } catch {
          return undefined;
        }
      };
      for (const [id, rec] of readOps(e)) {
        for (const s of [...rec.inputs, ...ownSecrets(rec, e, id.slice(2))]) aside.add(s);
        const held = e.sole ? undefined : await ifFree(OP_LOCK + id.slice(2), async () => leftBehind(id)).catch(() => undefined);
        const left = e.sole ? leftBehind(id) : held === undefined ? (now - rec.at > ORPHAN_AFTER ? leftBehind(id) : undefined) : held.ran ? held.value : undefined;
        if (!left) continue;
        interrupted.set(id, { rec: left, inputs: deserializeProofs(list).filter((p) => left.inputs.includes(p.secret)) });
      }
      // A room whose record is gone is freed (item 8): a take-back that acted on a copy of storage behind another
      // renderer's can put it back after that one finished the operation (B4), and nothing else would free it. A
      // record is written before its room and removed after it, and never written again, so no copy, however far
      // behind, shows a room without its record otherwise; only while the operation's tab holds its lock can it put
      // the room back (saveEntries) and free it later itself.
      for (const id of [...e.all().keys()].filter(isBesides)) {
        const op = id.slice(2);
        if (e.get(opEntry(op)) !== null) continue;
        await ifFree(OP_LOCK + op, async () => {
          if (e.get(opEntry(op)) === null) e.remove(id);
        }).catch(() => undefined);
      }
      const w = new ViewerWallet(
        wallet,
        mintUrl,
        unit,
        deserializeProofs(list).filter((p) => !aside.has(p.secret)),
        opts.store,
        pending,
      );
      for (const [id, x] of interrupted) w.interrupted.set(id, x);
      w.fromWords = opts.walletOptions?.bip39seed !== undefined;
      w.resends = resends;
      if (e.sole) await w.serial(async () => undefined); // (settles what was left: settleLeft)
      return w;
    }
    const w = new ViewerWallet(wallet, mintUrl, unit, deserializeProofs(list), opts.store, pending);
    w.fromWords = opts.walletOptions?.bip39seed !== undefined;
    w.resends = resends;
    return w;
  }

  /**
   * Value set aside by payments or top-ups a page left unfinished (audit
   * Q2), until the viewer takes them back: a payment's inputs, a top-up's
   * amount.
   */
  get interruptedBalance(): number {
    // Only those still recorded (another tab may have taken one back since), as this tab's copy of storage has them.
    const e = this.store?.entries;
    if (e) for (const id of [...this.interrupted.keys()]) if (e.get(id) === null) this.interrupted.delete(id);
    // A swap's inputs; a top-up has none: what it asked the mint to sign, once per quote (two claims of one quote, kept
    // after a keyset refusal, round 11 G1, are one top-up: only one of them can be signed).
    const quotes = new Set<string>();
    return [...this.interrupted.values()].reduce((t, x) => {
      if (x.inputs.length) return t + total(x.inputs);
      if (x.rec.quote !== undefined) {
        if (quotes.has(x.rec.quote)) return t;
        quotes.add(x.rec.quote);
      }
      return t + amountOf(x.rec);
    }, 0);
  }

  /**
   * Settle, with the mint, every payment or top-up a page left unfinished:
   * what the mint signed (NUT-09 restore of that operation's own outputs)
   * comes back, or, if it has not acted, the inputs do, swapped for new
   * proofs (their fee less), so that it cannot act later. Only at the viewer's
   * word: it tells the mint that whoever made those operations is back now,
   * and that they are one viewer. The mint not answering leaves them.
   * Returns the value back.
   */
  takeBackInterrupted(): Promise<number> {
    return this.serial(() => this.settleInterrupted());
  }
  /** In a program's own store (Entries.sole): what is unfinished is settled before the next change, ever more rarely while the mint does not answer. */
  private async settleLeft() {
    if (!this.store?.entries?.sole || !this.interrupted.size) return;
    if (Date.now() < this.leftNext) return this.settleSoon(); // (the timer may have fired for an earlier moment)
    await this.settleInterrupted().catch(() => 0);
    this.leftTries = this.interrupted.size ? this.leftTries + 1 : 0;
    this.leftNext = this.interrupted.size ? Date.now() + Math.min(300_000, 2000 * 2 ** this.leftTries) : 0;
    if (this.interrupted.size) this.settleSoon();
  }
  /** Also with no payment to come: a program may look at its balance first, and find too little. */
  private settleSoon() {
    if (this.leftTimer) return;
    this.leftTimer = setTimeout(() => {
      this.leftTimer = undefined;
      void this.serial(async () => undefined).catch(() => undefined);
    }, Math.max(2000, this.leftNext - Date.now() + 50));
    (this.leftTimer as { unref?: () => void }).unref?.();
  }
  private leftTimer?: ReturnType<typeof setTimeout>;
  private leftTries = 0;
  private leftNext = 0;
  /** (Within `serial`.) */
  private async settleInterrupted(): Promise<number> {
      const e = this.store?.entries;
      if (!e) return 0;
      let back = 0;
      // (A claim before the ones it came after: see below.)
      for (const [id, { rec, inputs }] of [...this.interrupted].sort(([, a], [, b]) => (b.rec.over?.length ?? 0) - (a.rec.over?.length ?? 0))) {
        if (!this.interrupted.has(id)) continue;
        let waits = false;
        const settle = async () => {
          const r = await settleOp(this.wallet, e, id, this.fromWords);
          if (r && !('again' in r)) await letGo(e, id.slice(2), undefined);
          if (r && 'again' in r) {
            // A paid quote whose outputs never can be signed by its request: signed by another (D2), claimed now on
            // random outputs (E1); or on a keyset rotated out, claimed on the mint's keyset now (F1). Under a new record,
            // written before this one goes.
            // After a collision this record is replaced at once; after a keyset refusal it stays until the new claim is
            // signed (G1).
            const got = await this.mintQuote(r.again.quote, r.again.amount, r.again.refresh ? { supersedes: id.slice(2), refresh: true } : { replaces: id.slice(2), random: r.again.random });
            this.interrupted.delete(id);
            back += total(got);
            return;
          }
          this.interrupted.delete(id);
          // A quote is issued once. The earlier claims of it were refused; if their outputs are signed all the same, that was
          // for another device with the same words (round 11, H2). Which of the two is whose cannot be told for certain, so
          // only a claim made from the words goes: "Restore from words" finds it. One on random outputs could only be ours.
          if (r && 'signed' in r && this.fromWords)
            for (const op of rec.over ?? []) {
              if (!this.interrupted.get(opEntry(op))?.rec.words) continue;
              for (const k of besides(op)) e.remove(k);
              e.remove(opEntry(op));
              this.interrupted.delete(opEntry(op));
            }
          const have = new Set(this.proofs.map((p) => p.secret));
          const add = (!r ? [] : 'signed' in r ? r.signed : r.unsigned).filter((p) => !have.has(p.secret));
          for (const p of add) this.baseProofs.add(p.secret);
          this.proofs.push(...add);
          back += total(add);
          if (rec.inputs.length && !inputs.length && add.length) this.cameIn.set(tokenKey(rec.inputs), total(add));
        };
        const tell = (err: unknown) => {
          waits = err instanceof NotYet;
          if ((err as Error)?.name === 'QuotaExceededError')
            this.report("This site's storage on this device is full, so a payment could not be taken back: nothing of it was stored. Try again once there is room.");
        };
        const free = await ifFree(OP_LOCK + id.slice(2), () => settle().catch(tell)).catch(() => undefined);
        if (free === undefined) await settle().catch(tell); // no Web Locks: a day old already
        if (e.sole && this.interrupted.has(id) && !waits) break; // (the mint does not answer: nor would it for the others)
      }
      return back;
  }

  /** Value held aside in Lightning payments the mint has not settled or failed yet (see settlePending). */
  get pendingBalance(): number {
    return this.pendingMelts.reduce((t, m) => t + total(deserializeProofs(m.proofs)), 0);
  }

  get balance(): number {
    return total(this.proofs);
  }

  /**
   * Read the mint's keysets again (GETs only, as at every load): one rotated out since is no longer used for new
   * outputs. For requests made outside cashu-ts's own operations (a channel's sweep: wallet.mint.swap), which get
   * no refresh of their own on a refusal; a long-lived process would otherwise keep using the old keyset until it
   * restarts (review 2026-12-23 round 3).
   */
  async refreshKeysets(): Promise<void> {
    await loadMint(this.wallet, true);
  }

  private holds(proofs: Proof[]): boolean {
    const have = new Set(this.proofs.map((p) => p.secret));
    return proofs.every((p) => have.has(p.secret));
  }

  /** Are all of these proofs in this wallet, stored (as it last read or wrote its store)? Asks the mint nothing. */
  holdsStored(proofs: Proof[]): boolean {
    const have = new Set(this.proofs.filter((p) => this.baseProofs.has(p.secret)).map((p) => p.secret));
    return proofs.every((p) => have.has(p.secret));
  }

  /** Value the mint gave that is not stored yet (storage full): held in this tab, not spendable until it is written. */
  get unsavedBalance(): number {
    return total(this.held);
  }

  /** The secrets of what is not stored yet (unsavedBalance): to tell whose money it is. */
  unsavedSecrets(): Set<string> {
    return new Set(this.held.map((p) => p.secret));
  }

  /** Everything this wallet holds is stored (nothing held in memory only: proofs, or a top-up's record). */
  get allStored(): boolean {
    return this.held.length === 0 && this.unwritten.size === 0;
  }

  /** `cb` is told, in a sentence for the viewer, when storage fails, and with undefined once all is stored again. Returns the unsubscribe. */
  onStorage(cb: (problem: string | undefined) => void): () => void {
    this.storageListeners.add(cb);
    return () => void this.storageListeners.delete(cb);
  }

  private report(problem: string | undefined) {
    if (problem === this.storageProblem) return;
    this.storageProblem = problem;
    for (const cb of this.storageListeners) cb(problem);
  }

  /**
   * Write an operation down before the mint is asked (OpRecord, audit Q2),
   * with room for its result, and hold its lock. No room: StorageFull, and
   * the mint is never asked; except a top-up's first claim (its invoice is
   * paid already), which goes on without a record. Only for a store with
   * `entries` (localStorage, whose quota is small); a file store has no
   * record (as before). `replaces`: a record of the same quote, removed
   * once this one is written (mintQuote). `token`: `others` are a token of
   * this wallet's until it is handed over (tokenEntry).
   */
  private async beginOp(inputs: Proof[], own: OutputDataLike[], others: OutputDataLike[], { quote, replaces, token, over, words }: How): Promise<string | undefined> {
    const e = this.store?.entries;
    if (!e) return undefined;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    const release = await holdLock(OP_LOCK + id);
    const rec: OpRecord = { at: Math.floor(Date.now() / 1000), inputs: inputs.map((p) => p.secret), outputs: own.map((o) => OutputData.serialize(o)), ...(others.length && { others: others.map((o) => o.blindedMessage) }), ...(quote !== undefined && { quote }), ...(over?.length && { over: [...over] }), ...(words && { words: true as const }) };
    const plan = token ? JSON.stringify(others.map((o) => OutputData.serialize(o))) : undefined;
    // For what it adds, whichever way it ends: carried out, or its inputs taken back.
    const back = this.holds(inputs) ? backAmounts(this.wallet, inputs).length : 0;
    const chars = ROOM_PER_PROOF * Math.max(own.length + (token ? others.length : 0), back) + ROOM_PER_OUTPUT * back;
    const room = chars ? '.'.repeat(chars) : undefined;
    const json = JSON.stringify(rec);
    let wrote = false;
    try {
      e.set(opEntry(id), json);
      wrote = true;
      if (plan) e.set(tokenEntry(id), plan);
      if (room) e.set(roomEntry(id), room);
    } catch (err) {
      if (err instanceof WalletTaken) throw (release?.(), err);
      const free = `Free some room (closing other tabs of the site does not help; clearing other data of the site does). (${(err as Error).message})`;
      // A top-up's first claim: the invoice is paid already, so stopping here would protect nothing and forget the
      // quote. It goes on (round 8), and its record is kept (round 9, E3): in storage without its room if the record
      // fit, else in this tab (`unwritten`), written as soon as there is room (saveUnsaved) and settled from there
      // like any other. What the mint gives is kept in this tab until there is room (persist). A claim sent again
      // (`replaces`) stops instead: the record it would replace keeps the quote.
      if (quote !== undefined && !inputs.length && replaces === undefined) {
        if (!wrote) {
          this.unwritten.set(id, json);
          this.scheduleRetry();
        }
        this.ops.set(id, { room: undefined, release });
        this.report(`This site's storage on this device is full, so a paid top-up is claimed though there may be no room for it: what the mint gives is kept in this tab until there is room. ${free}`);
        return id;
      }
      try {
        e.remove(tokenEntry(id));
        e.remove(opEntry(id));
      } catch {
        /* not written */
      }
      release?.();
      const problem = `This site's storage on this device is full, so payments stop before they reach the mint: nothing was spent. ${free}`;
      this.report(problem);
      throw new StorageFull(problem);
    }
    this.ops.set(id, { room, release });
    // A claim of a paid quote sent again (mintQuote): its earlier record goes only now that this one is written.
    if (replaces !== undefined) this.dropOp(replaces);
    if (this.allStored) this.report(undefined);
    return id;
  }

  /** The mint did nothing: the record goes. */
  private dropOp(op: string | undefined) {
    if (!op) return;
    this.unwritten.delete(op);
    try {
      for (const k of besides(op)) this.store?.entries?.remove(k);
      this.store?.entries?.remove(opEntry(op));
    } catch {
      /* left: the next load finds that the mint signed nothing */
    }
    void letGo(this.store?.entries, op, this.ops.get(op)?.release);
    this.ops.delete(op);
  }

  /**
   * Whether the mint acted, or will, cannot be told now: the record stays,
   * for the viewer to take back later (takeBackInterrupted; a program does
   * by itself), and its inputs are set aside here (not spent again, not
   * removed from storage). Without a record (a file store), they stay
   * spendable, as before.
   */
  private leaveOp(op: string | undefined, inputs: Proof[]) {
    if (!op) return;
    if (this.unwritten.has(op)) this.scheduleRetry();
    const e = this.store?.entries;
    const rec = e && readOps(e).get(opEntry(op));
    if (rec) {
      // (Its own inputs only: a token taken in is still with whoever gave it, and is not this wallet's to count.)
      const mine = new Set(this.proofs.map((p) => p.secret));
      this.interrupted.set(opEntry(op), { rec, inputs: inputs.filter((p) => mine.has(p.secret)) });
      this.leftTries = this.leftNext = 0;
      if (e.sole) this.settleSoon();
    }
    const gone = new Set(inputs.map((p) => p.secret));
    this.proofs = this.proofs.filter((p) => !gone.has(p.secret));
    for (const s of gone) this.baseProofs.delete(s);
    this.ops.get(op)?.release?.();
    this.ops.delete(op);
  }

  /**
   * One request that has the mint sign outputs (a swap, a mint), safe
   * against a full storage and a lost answer (audit Q2): written down first
   * (beginOp); if the answer is lost, the mint is asked whether it signed
   * (NUT-09, the same blinded messages it just saw), and whether it carried
   * out this request (carriedOut: the same inputs, or the quote). `own` are
   * the outputs that will be this wallet's, `others` the rest; `quote` a
   * top-up's. Returns their proofs and the operation, to finish with
   * `finish` once the wallet holds them. A top-up not carried out whose
   * quote reads PAID throws ClaimAgain, its record kept (D2, D3);
   * `replaces` is such a record, removed once this one is written;
   * `reuse`, such a record kept for this same request sent again.
   * A swap of which nothing tells what came of it (saysOf) is sent again as
   * it was, a few times (`again`), and then left: "not signed" may be "not
   * yet", and the mint would take the inputs for outputs nobody remembers.
   * So may "not now", if this was not the first time it was sent.
   */
  private async atMint(inputs: Proof[], own: OutputDataLike[], others: OutputDataLike[], request: () => Promise<{ own: Proof[]; others: Proof[] }>, how: How = {}): Promise<{ own: Proof[]; others: Proof[]; op?: string }> {
    const { quote, reuse, again = 0 } = how;
    const op = reuse ?? (await this.beginOp(inputs, own, others, how));
    const sent = this.resends.n;
    let done: { own: Proof[]; others: Proof[]; op?: string };
    try {
      done = { ...(await request()), op };
    } catch (e) {
      // The record goes only on a definite answer that the mint did not carry this request out: none of its outputs
      // signed, or, asked of the request itself (carriedOut), an input unspent or its quote unpaid. Anything it cannot
      // tell (a quote or an input pending, no answer) leaves the operation for later (audit round 7, D1). carriedOut
      // is asked once at most, and shows the mint only the inputs or the quote this request has just shown it.
      let asked: Promise<boolean | undefined> | undefined;
      let stated: Promise<string | undefined> | undefined;
      const topUp = quote !== undefined && !inputs.length;
      // A top-up's quote: its state word as the mint sent it, asked once at most (and for carriedOut too).
      const state = () => (stated ??= quote !== undefined && !inputs.length ? quoteState(this.wallet, quote).catch(() => undefined) : Promise.resolve(undefined));
      const did = () => (asked ??= topUp ? state().then(issued) : carriedOut(this.wallet, inputs, quote).catch(() => undefined));
      // A refusal can meet what an earlier attempt of the same request did (cashu-ts sends it again, NUT-19): after a
      // restart of the mint that rotated its keyset (12002, StaleKeysetError, comes before 20002), or a change of its
      // settings (20003, 3xxxx). Dropped at once if an input is unspent or the quote unpaid; else (carried out, or
      // the mint cannot tell: a quote pending or paid) its outputs are asked for, as after any other error.
      if (refused(e) && (await did()) === false) {
        this.dropOp(op);
        markNothingDone(e);
        throw e;
      }
      // Rate-limited: ask once the mint says it will answer again (bounded).
      if (e instanceof RateLimitError) await new Promise((r) => setTimeout(r, Math.min(e.retryAfterMs ?? 1000, 10_000)));
      let r: Awaited<ReturnType<typeof restoreSigned>>;
      try {
        r = await restoreSigned(this.wallet, [...own, ...others].map(asOutputData));
      } catch {
        this.leaveOp(op, inputs);
        throw e;
      }
      if (!r.signed) {
        // None of its outputs signed. A top-up whose quote reads PAID was not carried out and still can be: the same
        // request is sent again, under the same record (audit round 7 check, D3; round 9, E2). UNPAID: there is
        // nothing to claim. Anything else (ISSUED while nothing of this request's is signed, PENDING, no answer):
        // cannot be told now, so left for "Take it back".
        if (topUp) {
          const st = await state();
          if (st === 'PAID') throw new ClaimAgain(op, e, keysetRefused(e) ? 'keyset' : 'same');
          if (st !== 'UNPAID') {
            this.leaveOp(op, inputs);
            throw e;
          }
        } else {
          const says = saysOf(e);
          const resent = this.resends.n !== sent;
          // (`never` for an invalid request: its inputs were asked for above, and may be in use by a try before it.)
          if (says === 'maybe' || (says === 'notNow' ? resent || again > 0 || reuse !== undefined : refused(e) && (await did()) === undefined)) {
            // No answer: sent again, unless cashu-ts has done so already, to no avail. "Pending": the same, but not for a
            // token someone else may have put into a payment: that can take long, and other payments wait for this one.
            const wait = (says === 'maybe' ? !resent : pendingAtMint(e) && this.holds(inputs)) ? AGAIN_MS[again] : undefined;
            if (wait !== undefined) {
              await new Promise((r) => setTimeout(r, wait));
              return this.atMint(inputs, own, others, request, { ...how, replaces: undefined, reuse: op, again: again + 1 });
            }
            this.leaveOp(op, inputs);
            if (!op) for (const o of others) this.unsure.add(o.blindedMessage.B_);
            throw e;
          }
        }
        this.dropOp(op);
        markNothingDone(e);
        throw e;
      }
      // Signed, all or some. With random secrets, only this wallet ever made these blinded messages: carried out,
      // nothing more to ask (D1). With words, another copy may have had them signed (C1, C1b): carried out only if
      // its inputs are spent or its quote issued; dropped only if an input is unspent or the quote unpaid (it never
      // can be carried out now: its outputs are signed already, 11003; and its counters are past them, reserved
      // before the request); otherwise left.
      if (this.fromWords) {
        const carried = await did();
        if (carried === false) {
          this.dropOp(op);
          markNothingDone(e);
          throw e;
        }
        if (carried === undefined) {
          // Signed by another request (another copy of the words, C1) while its quote reads PAID: this one was not
          // carried out, and the quote can still be claimed, on new outputs (D2): random ones (E1).
          if (topUp && (await state()) === 'PAID') throw new ClaimAgain(op, e, 'collided');
          this.leaveOp(op, inputs);
          throw e;
        }
      }
      if (r.own.some((p) => !p)) {
        this.leaveOp(op, inputs);
        throw e;
      }
      const all = r.own as Proof[];
      done = { own: all.slice(0, own.length), others: all.slice(own.length), op };
    }
    this.dropSuperseded(inputs, op);
    return done;
  }

  /**
   * The mint carried out an operation with these inputs, so no other one
   * recorded with any of them (left behind, its outcome unknown) can have
   * been carried out: the mint would have refused this one. Its record goes,
   * and what it set aside here of its other inputs comes back (audit round 4,
   * B2). Nothing is asked of the mint.
   */
  private dropSuperseded(inputs: Proof[], op: string | undefined) {
    const e = this.store?.entries;
    if (!e || !inputs.length) return;
    const spent = new Set(inputs.map((p) => p.secret));
    for (const [id, rec] of readOps(e)) {
      if (op !== undefined && id === opEntry(op)) continue;
      if (!rec.inputs.some((s) => spent.has(s))) continue;
      for (const k of besides(id.slice(2))) e.remove(k);
      e.remove(id);
      const x = this.interrupted.get(id);
      this.interrupted.delete(id);
      const have = new Set(this.proofs.map((p) => p.secret));
      const back = (x?.inputs ?? []).filter((p) => !spent.has(p.secret) && !have.has(p.secret));
      for (const p of back) this.baseProofs.add(p.secret);
      this.proofs.push(...back);
    }
  }

  /** A prepared swap (cashu-ts SwapPreview) through atMint: this wallet keeps the keep side (and the proofs it did not use); returns both sides' proofs. `token`: the send side is a token of its own to hand over (tokenEntry). */
  private async swap(preview: SwapPreview, { privkey, token }: { privkey?: string; token?: boolean } = {}): Promise<{ own: Proof[]; others: Proof[] }> {
    const unused = new Set((preview.unselectedProofs ?? []).map((p) => p.secret));
    const left = preview.sendOutputs?.length ? undefined : await this.leftFor(preview.inputs);
    if (left) preview.keepOutputs = left.outputs;
    const r = await this.atMint(preview.inputs, preview.keepOutputs ?? [], preview.sendOutputs ?? [], async () => {
      const done = await this.wallet.completeSwap(preview, privkey);
      return { own: done.keep.filter((p) => !unused.has(p.secret)), others: done.send };
    }, { reuse: left?.op, token }).catch(async (e) => {
      await this.dropSpent(e, preview.inputs);
      throw e;
    });
    const spent = new Set(preview.inputs.map((p) => p.secret));
    this.proofs = [...this.proofs.filter((p) => !spent.has(p.secret)), ...r.own];
    await this.finish(r.op);
    // (Handed over from here on, also when what the mint gave could not be stored yet, and the record stays.)
    if (token && r.op) this.store?.entries?.remove(tokenEntry(r.op));
    return r;
  }

  /**
   * A take-in of just these proofs that was left, nothing telling what came of it: its record, to be sent again as it
   * was. With other outputs, the first could still be carried out, and "spent" would then be taken for someone else's doing.
   */
  private async leftFor(inputs: Proof[]): Promise<{ op: string; outputs: OutputData[] } | undefined> {
    const e = this.store?.entries;
    if (!e) return undefined;
    for (const [id, rec] of this.takeInsOf(inputs)) {
      const op = id.slice(2);
      const release = e.sole ? undefined : await holdIfFree(OP_LOCK + op);
      if (release === false) continue; // (another tab is at it)
      if (!e.sole) await lateWrites();
      if (e.get(id) === null || (await e.finished?.has(op).catch(() => false))) {
        release?.(); // another tab has finished it meanwhile
        continue;
      }
      this.ops.set(op, { room: e.get(roomEntry(op)) ?? undefined, release });
      return { op, outputs: rec.outputs.map((o) => OutputData.deserialize(o)) };
    }
    return undefined;
  }

  /** The records of take-ins of just these proofs that are not settled. */
  private takeInsOf(inputs: Pick<Proof, 'secret'>[]): [string, OpRecord][] {
    const e = this.store?.entries;
    const want = new Set(inputs.map((p) => p.secret));
    return e ? [...readOps(e)].filter(([id, rec]) => !rec.others?.length && rec.inputs.length === want.size && rec.inputs.every((s) => want.has(s)) && !this.ops.has(id.slice(2))) : [];
  }

  /**
   * May the mint still sign any of these outputs (sendToOutputs, lockOut)?
   * They were sent to it, and what came of that is not settled: whoever has
   * the keys to them must not forget them yet.
   */
  unsettled(outputs: Pick<OutputDataLike, 'blindedMessage'>[]): boolean {
    const asked = new Set(outputs.map((o) => o.blindedMessage.B_));
    const e = this.store?.entries;
    return [...asked].some((b) => this.unsure.has(b)) || (!!e && [...readOps(e).values()].some((rec) => rec.others?.some((o) => asked.has(o.B_))));
  }

  /**
   * A program's wallet that offers spent ecash (left in its file by a crash, from before its operations were written
   * down) would offer it again for ever: the mint is asked which is spent, and that goes. Only of those it has just seen
   * together: all at once would show it which proofs are one wallet's. (Not in a browser, whose tabs settle this themselves.)
   */
  private async dropSpent(e: unknown, inputs: Proof[]) {
    if (!isMintOperationError(e) || e.code !== 11001 || !this.store || this.fromWords || (this.store.entries && !this.store.entries.sole)) return;
    const refused = new Set(inputs.map((p) => p.secret));
    const asked = this.proofs.filter((p) => refused.has(p.secret));
    if (!asked.length) return;
    const states = await this.wallet.checkProofsStates(asked).catch(() => []);
    const spent = new Set(asked.filter((_, i) => states[i]?.state === 'SPENT').map((p) => p.secret));
    if (!spent.size) return;
    this.proofs = this.proofs.filter((p) => !spent.has(p.secret));
    await this.persist();
  }

  /** An exact match among the proofs, offline (no swap: what cashu-ts's send tries first), or undefined. */
  private offlineExact(amount: number, includeFees: boolean): { keep: Proof[]; send: Proof[] } | undefined {
    try {
      const r = this.wallet.sendOffline(amount, this.proofs, { includeFees, exactMatch: true });
      const fee = includeFees ? this.wallet.getFeesForProofs(r.send).toNumber() : 0;
      return r.send.length && total(r.send) === amount + fee ? r : undefined;
    } catch {
      return undefined;
    }
  }

  /** The operation is done and the wallet holds its result: write it (its record goes with it). */
  private finish(op: string | undefined) {
    if (op) this.done.add(op);
    // Its record not written yet (a paid top-up claimed with no room, beginOp): what it gave, if it cannot be written
    // either, is in this tab only, and nothing would recover it at the next visit.
    if (op && this.unwritten.has(op)) this.unrecorded = true;
    return this.persist();
  }

  /**
   * Write after the mint has acted (audit Q2): its answer is never thrown
   * away. If the write fails (storage full), what it would have written
   * stays in this tab, aside (not spent), the viewer is told, and the write
   * is tried again. The operations' records stay stored, so a page that
   * goes first is settled with the mint at the next load.
   */
  private async persist(): Promise<void> {
    try {
      await this.save();
    } catch (e) {
      const unsaved = this.proofs.filter((p) => !this.baseProofs.has(p.secret));
      this.proofs = this.proofs.filter((p) => this.baseProofs.has(p.secret));
      this.held.push(...unsaved);
      const after = this.unrecorded ? '; keep this tab open until then: they are written down nowhere else yet' : this.store?.entries ? '; if this tab closes first, they are recovered from the mint at your next visit' : '';
      this.report(`This site's storage on this device is full: ${total(this.held)} ${this.unit} the mint gave are kept in this tab only, not saved yet. They are saved as soon as there is room${after}. (${(e as Error).message})`);
      this.scheduleRetry();
      return;
    }
    this.retryMs = RETRY_FIRST_MS;
    this.unrecorded &&= this.held.length > 0;
    if (this.allStored) this.report(undefined);
  }

  private scheduleRetry() {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.saveUnsaved().catch(() => undefined);
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  /**
   * The page goes (a browser drops its locks with it): this tab's
   * operations not finished are left behind (takeBackInterrupted), and
   * nothing more is retried. For Node, where a test or script that models a
   * page load has no page to lose (as KeySession.pageGone).
   */
  pageGone() {
    for (const { release } of this.ops.values()) release?.();
    this.ops.clear();
    this.done.clear();
    this.unwritten.clear(); // kept in the page only, so gone with it
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** Try now to write what is held in memory only (also tried on a timer). True if all is stored. */
  saveUnsaved(): Promise<boolean> {
    return this.serial(async () => {
      this.writeUnwritten();
      if (this.held.length || this.done.size) {
        this.proofs.push(...this.held);
        this.held = [];
        await this.persist();
      }
      if (this.unwritten.size) this.scheduleRetry();
      return this.allStored;
    });
  }

  /**
   * Write the records kept in this tab (`unwritten`) that now fit. One whose
   * operation was left (not in `ops`) is then shown set aside, for "Take it
   * back" in this page too.
   */
  private writeUnwritten() {
    const e = this.store?.entries;
    if (!e) return;
    for (const [id, json] of [...this.unwritten]) {
      try {
        e.set(opEntry(id), json);
      } catch {
        continue;
      }
      this.unwritten.delete(id);
      if (!this.ops.has(id)) this.interrupted.set(opEntry(id), { rec: JSON.parse(json) as OpRecord, inputs: [] });
    }
    // Every record written: what is held in the tab now has one, and the next load recovers it if the tab closes.
    if (!this.unwritten.size) this.unrecorded = false;
  }

  /** New proofs for `amount` from outside the wallet (a top-up, a token received): standard amounts (standardDenominations), the wallet's usual secrets. */
  private standardOutputs(amount: number, random = false) {
    const mintAmounts = Object.keys(this.wallet.getKeyset().keys).map(Number);
    return { ...(random ? { type: 'random' } : this.wallet.defaultOutputType()), denominations: standardDenominations(amount, mintAmounts) } as OutputType;
  }

  /**
   * Which proofs a swap paying `amount` spends: the smallest single proof that
   * covers it with its fee; else the largest ones, as few as cover it. The
   * mint sees the inputs' amounts together: several small proofs spent at
   * once (8 and 16, say, left from one top-up's odd amount) can show which
   * top-up they came from, where one proof, or several of the cap
   * (STANDARD_PROOF_CAP, which every wallet holds), shows little
   * (test/linkability.test.ts, "amounts (b), (c)"). The library spends from
   * these (it may use fewer); the others are not offered.
   */
  private inputsFor(amount: number): Proof[] | undefined {
    const fee = (ps: Proof[]) => this.wallet.getFeesForProofs(ps).toNumber();
    const asc = [...this.proofs].sort((a, b) => a.amount.toNumber() - b.amount.toNumber());
    const one = asc.find((p) => p.amount.toNumber() - fee([p]) >= amount);
    if (one) return [one];
    const out: Proof[] = [];
    let sum = 0;
    for (const p of asc.reverse()) {
      out.push(p);
      sum += p.amount.toNumber();
      if (sum - fee(out) >= amount) return out;
    }
    return undefined;
  }

  /**
   * Could the wallet send `amount` now, its input fees included? (Offline.)
   * Not the library's selection (cashu-ts 4.15): with many proofs of one
   * amount and one proof of exactly `amount`, it often finds none, because
   * its improvement step swaps in the exact proof before counting that
   * proof's fee (seen with 312 proofs of 64 and one of 32, asked for 32).
   */
  canSend(amount: number): boolean {
    return amount <= this.balance && this.inputsFor(amount) !== undefined;
  }

  private queue: Promise<unknown> = Promise.resolve();
  /** Once no change is queued or under way (a program that ends waits for it, then closes its store). */
  async idle(): Promise<void> {
    for (let q = this.queue; ; q = this.queue) {
      await q;
      if (q === this.queue) return;
    }
  }
  /**
   * Run wallet changes one at a time. Each change reads the proof list, waits
   * for the mint, then writes it back: two at once could restore proofs the
   * other just spent (counting money that is gone) or drop ones it just added.
   * Each starts from the store as it is now (see sync).
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(async () => {
      this.sync();
      await this.settleLeft();
      return fn();
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * With `entries`: drop the proofs (and Lightning payments in flight) another
   * tab has spent (or settled) since this wallet last read or wrote them, so
   * this wallet never offers them again. Proofs another tab added stay that
   * tab's until the next page load, as before.
   */
  private sync() {
    const e = this.store?.entries;
    if (!e) return;
    const gone = new Set([...this.baseProofs].filter((s) => e.get(proofEntry(s)) === null));
    // Inputs of another tab's operation written down since (being spent now, or left behind): not ours to spend or remove.
    for (const [id, rec] of readOps(e)) if (!this.ops.has(id.slice(2)) && !this.done.has(id.slice(2))) for (const s of rec.inputs) if (this.baseProofs.has(s)) gone.add(s);
    if (gone.size) {
      this.proofs = this.proofs.filter((p) => !gone.has(p.secret));
      for (const s of gone) this.baseProofs.delete(s);
    }
    const settled = new Set([...this.baseMelts].filter((q) => e.get(meltEntry(q)) === null));
    if (settled.size) {
      this.pendingMelts = this.pendingMelts.filter((m) => !settled.has(m.quote));
      for (const q of settled) this.baseMelts.delete(q);
    }
  }

  /**
   * Write this wallet's changes since it last read or wrote the store: the
   * proofs it added or spent, the payments it started or settled. Proofs
   * another tab added or spent stay as that tab left them (see ProofStore).
   * With `entries`, each change is its own entry, written at once.
   */
  private async save() {
    if (!this.store) return;
    if (this.store.entries) return this.saveEntries(this.store.entries);
    await writeMerged(this.store, (current) => this.merged(current), this.writes);
  }

  private saveEntries(e: Entries) {
    // (What this wallet takes for stored changes only once all of it is: a full disk may show at the end, as the writes are committed.)
    const stored = e.together ? e.together(() => this.writeEntries(e)) : this.writeEntries(e);
    stored();
  }
  /** Writes the changes; the function returned notes in memory that they are stored. */
  private writeEntries(e: Entries): () => void {
    const mine = new Set(this.proofs.map((p) => p.secret));
    const myMelts = new Set(this.pendingMelts.map((m) => m.quote));
    const added = this.proofs.filter((p) => !this.baseProofs.has(p.secret));
    const one = serializeProofs(added);
    const done = [...this.done].filter((id) => this.ops.has(id));
    const written: string[] = [];
    try {
      // The room the finished operations kept is let go of, their records stay until their proofs are written (Q2).
      for (const id of done) e.remove(roomEntry(id));
      // What is added first: a crash between two writes leaves a spent proof listed (the mint refuses it), never change lost.
      added.forEach((p, i) => {
        e.set(proofEntry(p.secret), one[i]!);
        written.push(p.secret);
      });
      for (const m of this.pendingMelts) if (!this.baseMelts.has(m.quote)) e.set(meltEntry(m.quote), JSON.stringify(m));
    } catch (err) {
      // No room after all: back as it was (the records with their room), and the caller keeps the proofs in memory.
      for (const s of written) e.remove(proofEntry(s));
      for (const id of done) {
        const room = this.ops.get(id)!.room;
        if (room && e.get(opEntry(id)) !== null)
          try {
            e.set(roomEntry(id), room);
          } catch {
            /* the record without its room is still there */
          }
      }
      throw err;
    }
    // What was spent goes before the records: a copy of storage with only part of these writes (another renderer's,
    // R1), or a crash part-way, then shows an operation still in progress (its inputs set aside), never its inputs
    // spendable without it.
    for (const s of this.baseProofs) if (!mine.has(s)) e.remove(proofEntry(s));
    for (const q of this.baseMelts) if (!myMelts.has(q)) e.remove(meltEntry(q));
    for (const id of done) {
      for (const k of besides(id)) e.remove(k);
      e.remove(opEntry(id));
    }
    return () => {
      this.baseProofs = mine;
      this.baseMelts = myMelts;
      for (const id of done) {
        this.unwritten.delete(id);
        void letGo(e, id, this.ops.get(id)?.release);
        this.ops.delete(id);
      }
      this.done.clear();
    };
  }

  private merged(current: string | null): Merged {
    let stored: { proofs: Proof[]; pendingMelts: PendingMelt[] } = { proofs: [], pendingMelts: [] };
    try {
      const data = current ? (JSON.parse(current) as string[] | { proofs: string[]; pendingMelts?: PendingMelt[] }) : [];
      stored = Array.isArray(data) ? { proofs: deserializeProofs(data), pendingMelts: [] } : { proofs: deserializeProofs(data.proofs), pendingMelts: data.pendingMelts ?? [] };
    } catch {
      /* unreadable: what this wallet holds is all there is */
    }
    const mine = new Set(this.proofs.map((p) => p.secret));
    const spent = new Set([...this.baseProofs].filter((s) => !mine.has(s)));
    const proofs = stored.proofs.filter((p) => !spent.has(p.secret));
    const kept = new Set(proofs.map((p) => p.secret));
    for (const p of this.proofs) if (!this.baseProofs.has(p.secret) && !kept.has(p.secret)) proofs.push(p);
    const myMelts = new Set(this.pendingMelts.map((m) => m.quote));
    const settled = new Set([...this.baseMelts].filter((q) => !myMelts.has(q)));
    const melts = stored.pendingMelts.filter((m) => !settled.has(m.quote));
    for (const m of this.pendingMelts) if (!this.baseMelts.has(m.quote) && !melts.some((x) => x.quote === m.quote)) melts.push(m);
    const list = serializeProofs(proofs);
    return {
      data: JSON.stringify(melts.length ? { proofs: list, pendingMelts: melts } : list),
      written: () => {
        this.baseProofs = mine;
        this.baseMelts = myMelts;
      },
    };
  }

  /** Drop all proofs (e.g. after switching to a fresh test mint). */
  clear() {
    return this.serial(async () => {
      this.proofs = [];
      this.held = [];
      await this.save();
      if (this.allStored) this.report(undefined);
    });
  }

  /**
   * Top up by minting ecash. Against a test mint with the FakeWallet backend the
   * Lightning invoice is settled automatically; against a real mint you would pay it.
   */
  async topUp(amount: number, onInvoice?: (bolt11: string) => void, timeoutMs = 60_000): Promise<number> {
    const quote = await this.wallet.createMintQuoteBolt11(amount);
    onInvoice?.(quote.request);
    return this.claimQuote(quote.quote, amount, timeoutMs);
  }

  /**
   * Wait for a mint quote's invoice to be paid (NUT-04), then mint its ecash
   * into this wallet. Used by top-ups, and by moves between mints: the other
   * mint pays the invoice.
   */
  async claimQuote(quote: string, amount: number, timeoutMs = 60_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const q = await this.wallet.checkMintQuoteBolt11(quote);
      if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
      if (Date.now() > deadline) throw new Error('invoice not paid in time');
      await new Promise((r) => setTimeout(r, 500));
    }
    return this.serial(async () => {
      await this.mintQuote(quote, amount);
      return this.balance;
    });
  }

  /**
   * Mint a paid quote's ecash into this wallet (in the wallet's queue
   * already): prepared, written down, then sent (audit Q2; with no room, a
   * top-up goes on all the same: beginOp). A request the mint did not carry
   * out while the quote reads PAID (ClaimAgain: audit round 7 check, D2, D3):
   * - nothing of it signed: the same request is sent again, under the same
   *   record (round 9, E2). A request of it still on its way and this one
   *   can then only both have the same outputs signed, which the record
   *   keeps;
   * - its outputs signed by another request (another copy of the words,
   *   D2): claimed on new outputs, random ones (round 9, E1: the words' next
   *   counters may be the other copy's too, and each refusal would show the
   *   mint another of its operations next to this quote). Its record is
   *   written before the old one goes: a crash in between still leaves the
   *   quote recorded, and the old record is gone before the quote can read
   *   ISSUED (else its take-back would count that as its own, and add the
   *   other copy's proofs).
   * - its outputs on a keyset the mint no longer signs on (F1): the
   *   keysets loaded again, then as after a collision, on the words' next
   *   counters (or random ones, after a collision).
   * After CLAIMS tries it is left for "Take it back". `replaces`: a record
   * of this quote left earlier (the take-back's), removed the same way;
   * `how`: claim on random outputs from the start, or load the keysets
   * again first. Fails with PaidNotReceived while a record keeps the quote.
   */
  private async mintQuote(quote: string, amount: number, how: { replaces?: string; supersedes?: string; random?: boolean; refresh?: boolean } = {}): Promise<Proof[]> {
    let kept: string | undefined; // the record the last ClaimAgain kept, its lock held
    let replaces = how.replaces;
    // Records of earlier claims of this quote refused for their keyset: kept until a claim of it is signed (round 11,
    // G1). A refusal may come from part of the mint only (one instance of several, or one still loading its keysets),
    // so a copy of such a claim can still be carried out late; while no claim is signed, each record is settled by its
    // own take-back. Once one is signed, the quote is issued, and a quote is issued once: the others never can be.
    const supersedes: string[] = how.supersedes !== undefined ? [how.supersedes] : [];
    let random = how.random ?? false;
    try {
      const prepare = () => this.wallet.prepareMint('bolt11', amount, { quote }, undefined, this.standardOutputs(amount, random));
      // The mint's keysets now (GETs only, as at every load): one rotated out is no longer picked.
      if (how.refresh) await loadMint(this.wallet, true);
      let preview = await prepare();
      let reuse: string | undefined;
      for (let tries = 1; ; tries++) {
        try {
          const r = await this.atMint([], preview.outputData, [], async () => ({ own: await this.wallet.completeMint(preview), others: [] }), { quote, replaces, reuse, over: supersedes, words: this.fromWords && !random });
          this.proofs.push(...r.own);
          await this.finish(r.op);
          for (const op of supersedes) this.dropOp(op);
          return r.own;
        } catch (e) {
          if (!(e instanceof ClaimAgain)) throw e;
          kept = e.op;
          if (tries >= CLAIMS) throw e.cause;
          if (e.kind === 'same') {
            reuse = e.op;
            replaces = undefined;
          } else if (e.kind === 'collided') {
            // Its outputs signed by another request already: never carried out now (11003), so replaced at once.
            random = true;
            preview = await prepare();
            replaces = e.op;
            reuse = undefined;
          } else {
            // Refused for its keyset: kept, its lock held, until a claim is signed (G1).
            if (e.op !== undefined) supersedes.push(e.op);
            kept = undefined;
            await loadMint(this.wallet, true);
            preview = await prepare();
            replaces = undefined;
            reuse = undefined;
          }
        }
      }
    } catch (e) {
      // A record this claim kept (ClaimAgain) and did not send again or replace (the last try; no room for the next),
      // and those kept until a claim is signed: left, each for its own take-back.
      if (kept !== undefined && this.ops.has(kept)) this.leaveOp(kept, []);
      for (const op of supersedes) if (this.ops.has(op)) this.leaveOp(op, []);
      if (didNothing(e)) throw e;
      // Paid and recorded, not received: shown set aside now, for "Take it back" (not only from the next load). A
      // record kept in this tab (no room, E3) is shown once it is written.
      const e2 = this.store?.entries;
      const stored = e2 ? [...readOps(e2)].filter(([, rec]) => rec.quote === quote && !rec.inputs.length) : [];
      for (const [id, rec] of stored) if (!this.interrupted.has(id)) this.interrupted.set(id, { rec, inputs: [] });
      const inTab = [...this.unwritten.values()].some((json) => (JSON.parse(json) as OpRecord).quote === quote);
      if (!stored.length && !inTab) throw e;
      const why = (e as Error)?.message ?? String(e);
      throw new PaidNotReceived(
        stored.length
          ? `The invoice is paid, but the mint has not given its ecash yet. It is kept on this device: "Take it back" claims it. (${why})`
          : `The invoice is paid, but the mint has not given its ecash yet, and this site's storage is full. It is kept in this tab until there is room (keep the tab open); then "Take it back" claims it. (${why})`,
        { cause: e },
      );
    }
  }

  /**
   * Pay a Lightning invoice from this wallet (NUT-05 melt). Proofs are picked
   * offline, covering the amount and the mint's fee reserve; whatever the
   * payment did not use comes back as change (NUT-08). If the mint fails the
   * payment the proofs stay ours. If it is still in flight they are held
   * aside (saved, not spendable) until settlePending() learns the outcome.
   */
  async payInvoice(bolt11: string, opts: { /** How long to wait for the mint's answer before reporting the payment in flight (default 60 s). */ waitMs?: number } = {}): Promise<InvoicePayment> {
    const q = await this.wallet.createMeltQuoteBolt11(bolt11);
    const amount = q.amount.toNumber();
    const need = amount + q.fee_reserve.toNumber();
    const base = { amount, quote: q.quote };
    const { send, held, preview } = await this.serial(async () => {
      const { keep, send } = this.wallet.selectProofsToSend(this.proofs, need, true);
      const inputFee = this.wallet.getFeesForProofs(send).toNumber();
      if (!send.length || total(send) - inputFee < need) throw new Error(`insufficient balance: have ${this.balance}, need ${need + inputFee} (invoice, fee reserve and input fee)`);
      // Held aside (and saved) before the mint sees them: a crash mid-payment leaves them pending, not lost.
      const preview = await this.wallet.prepareMelt('bolt11', q, send);
      const held: PendingMelt = { quote: q.quote, proofs: serializeProofs(send), ...(preview.outputData.length && { change: preview.outputData.map((x) => OutputData.serialize(x)) }) };
      this.proofs = keep;
      this.pendingMelts.push(held);
      await this.save();
      return { send, held, preview };
    });
    // Applied once, in the wallet's queue; a no-op for the proofs if settlePending() got there first.
    const apply = (o: { r?: MeltProofsResponse; e?: Error }) =>
      this.serial(async (): Promise<InvoicePayment> => {
        const mine = this.pendingMelts.includes(held);
        const resolve = async (back: Proof[]) => {
          if (!mine) return;
          this.pendingMelts.splice(this.pendingMelts.indexOf(held), 1);
          this.proofs.push(...back);
          await this.persist();
        };
        if (o.r?.quote.state === MeltQuoteState.PAID) {
          await resolve(o.r.change);
          return { ...base, state: 'paid', fee: total(send) - total(o.r.change) - amount };
        }
        if (o.r?.quote.state === MeltQuoteState.UNPAID) {
          await resolve(send);
          return { ...base, state: 'failed', fee: 0, detail: 'the mint could not pay the invoice' };
        }
        if (o.r) return { ...base, state: 'pending', fee: 0, detail: 'payment in flight' };
        // No answer, or an error: the proofs' state at the mint says what happened.
        const detail = o.e?.message;
        const states = await this.wallet.checkProofsStates(send).catch(() => []);
        if (states.length === send.length && states.every((st) => st.state === 'UNSPENT')) {
          await resolve(send);
          return { ...base, state: 'failed', fee: 0, detail };
        }
        if (states.length === send.length && states.every((st) => st.state === 'SPENT')) {
          // Paid, but the answer was lost. The change is asked for again; until the mint gives it, the payment stays on record.
          const change = mine ? await this.changeOf(held).catch(() => undefined) : [];
          if (!change) return { ...base, state: 'paid', fee: total(send) - amount, detail: 'the change is still to come' };
          await resolve(change);
          return { ...base, state: 'paid', fee: total(send) - total(change) - amount };
        }
        return { ...base, state: 'pending', fee: 0, detail };
      });
    // The melt runs outside the wallet's queue: over real Lightning a payment
    // can stay in flight for minutes, and the wallet must stay usable meanwhile.
    this.onTheirWay.add(q.quote);
    const answer = this.wallet.completeMelt(preview).then((r) => ({ r }), (e: Error) => ({ e }));
    let timer: Parameters<typeof clearTimeout>[0];
    const first = await Promise.race([answer, new Promise<undefined>((res) => (timer = setTimeout(res, opts.waitMs ?? 60_000)))]);
    clearTimeout(timer);
    if (first) return apply(first).finally(() => this.onTheirWay.delete(q.quote));
    // Still in flight: answer now, and apply the mint's answer (with its change) when it comes.
    void answer.then(apply).catch(() => undefined).finally(() => this.onTheirWay.delete(q.quote));
    return { ...base, state: 'pending', fee: 0, detail: 'payment in flight' };
  }

  /** Payments sent from here whose answer is still waited for: the mint may not have them yet, and says 'unpaid' then. */
  private onTheirWay = new Set<string>();

  /** The change of a payment that was made, asked for again: with its quote, or as outputs that the mint signed (NUT-09). */
  private async changeOf(m: PendingMelt): Promise<Proof[]> {
    if (!m.change?.length) return [];
    const outs = m.change.map((x) => OutputData.deserialize(x));
    let sigs = (await this.wallet.checkMeltQuoteBolt11(m.quote)).change ?? [];
    let to = outs;
    if (!sigs.length && this.wallet.getMintInfo().isSupported(9).supported) {
      const found = await this.wallet.mint.restore({ outputs: outs.map((o) => o.blindedMessage) });
      to = found.outputs.map((o) => outs.find((x) => x.blindedMessage.B_ === o.B_)!);
      sigs = found.signatures;
    }
    if (!sigs.length) return [];
    await this.wallet.ensureOperableKeysets([...new Set(sigs.map((x) => x.id))]);
    return this.wallet.createMeltChangeProofs(to, sigs);
  }

  /** Those of these proofs that are still good; undefined while the mint does not say, or is at work on one. */
  private async unspentOf(proofs: Proof[]): Promise<Proof[] | undefined> {
    const states = await this.wallet.checkProofsStates(proofs).catch(() => []);
    if (states.length !== proofs.length || states.some((x) => x.state === 'PENDING')) return undefined;
    return proofs.filter((_, i) => states[i]!.state === 'UNSPENT');
  }

  /** Ask the mint about Lightning payments still in flight: failed ones give their proofs back. Returns how many were resolved. */
  settlePending(): Promise<number> {
    return this.serial(async () => {
      let resolved = 0;
      for (const m of [...this.pendingMelts]) {
        const q = await this.wallet.checkMeltQuoteBolt11(m.quote).catch(() => undefined);
        if (!q || q.state === MeltQuoteState.PENDING || (q.state === MeltQuoteState.UNPAID && this.onTheirWay.has(m.quote))) continue;
        const back = q.state === MeltQuoteState.UNPAID ? await this.unspentOf(deserializeProofs(m.proofs)) : await this.changeOf(m).catch(() => undefined);
        // (Paid; its change is asked for again the next time. None yet: the answer that is on its way may bring it.)
        if (!back || (!back.length && m.change?.length && this.onTheirWay.has(m.quote))) continue;
        this.pendingMelts.splice(this.pendingMelts.indexOf(m), 1);
        this.proofs.push(...back);
        resolved++;
      }
      if (resolved) await this.persist();
      return resolved;
    });
  }

  /**
   * Lock `amount` (split into `denoms`) to someone else's key in a single mint
   * swap. The returned proofs are no longer spendable by this wallet except via
   * the lock's refund path.
   */
  lockOut(amount: number, lock: P2PKOptions, denoms?: number[]): Promise<Proof[]> {
    return this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      return (await this.swap(await this.wallet.ops.send(amount, this.proofs).asP2PK(lock, denoms).prepare())).others;
    });
  }

  /** Hand over `amount` (or everything, if omitted) as a cashuB token: the wallet no longer holds it. */
  async withdraw(amount?: number): Promise<string> {
    return this.serial(async () => {
      const want = amount ?? this.balance;
      if (want > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${want}`);
      let send: Proof[];
      const exact = amount === undefined ? { keep: [], send: this.proofs } : this.offlineExact(want, false);
      if (exact) {
        send = exact.send;
        this.proofs = exact.keep;
        await this.save();
      } else send = (await this.swap(await this.wallet.prepareSwapToSend(want, this.proofs), { token: true })).others;
      return getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send });
    });
  }

  /**
   * Swap `amount` into outputs someone else prepared (e.g. a payment
   * channel's deterministic funding outputs), in one mint swap. Returns the
   * mint-signed proofs for those outputs; the change stays in this wallet.
   */
  sendToOutputs(amount: number, outputs: OutputDataLike[]): Promise<Proof[]> {
    return this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      const offered = this.inputsFor(amount) ?? this.proofs;
      return (await this.swap(await this.wallet.ops.send(amount, offered).asCustom(outputs).prepare())).others;
    });
  }

  /** Add proofs this wallet already owns outright (e.g. a channel refund). */
  add(proofs: Proof[]) {
    return this.serial(async () => {
      const have = new Set([...this.proofs, ...this.held].map((p) => p.secret));
      this.proofs.push(...proofs.filter((p) => !have.has(p.secret)));
      // Made by the mint already (a sweep, a refund): never thrown away (Q2).
      await this.persist();
    });
  }

  /**
   * Take in proofs of ours restored from the mint (NUT-09) after a crash:
   * perhaps already in the wallet, perhaps spent since. They are swapped for
   * fresh proofs (dropping any copy held), so the wallet never keeps a proof
   * whose Y the mint has been shown outside a spend. Returns the value added,
   * once every one is either taken in or known spent; throws otherwise (no
   * room to write the swap down, the mint not answering), dropping nothing,
   * so the caller keeps its own record of them (audit round 3, A1).
   */
  adopt(proofs: Proof[]): Promise<number> {
    return this.serial(async () => {
      const mine = new Set(proofs.map((p) => p.secret));
      const before = this.balance;
      const swapIn = async (ps: Proof[]) => void (ps.length && (await this.swap(await this.wallet.prepareSwapToReceive(getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: ps })))));
      try {
        await swapIn(proofs);
      } catch (e) {
        // Only a swap the mint is known to have done nothing with (refused, or none of its outputs signed when
        // asked: atMint) means some are spent (taken and spent before the crash). Anything else (no room to write
        // the swap down: StorageFull; the mint not answering; an answer that cannot be read) is thrown, nothing
        // dropped: the caller keeps its record of these proofs (a channel's sweep outputs) for later (audit round
        // 3, A1; round 4, B1b).
        if (!didNothing(e)) throw e;
        // Asking about them is fine: they are swapped away next.
        const states = await this.wallet.checkProofsStates(proofs);
        await swapIn(proofs.filter((_, i) => states[i]?.state === 'UNSPENT'));
      }
      this.proofs = this.proofs.filter((p) => !mine.has(p.secret));
      await this.persist();
      return Math.max(0, this.balance - before);
    });
  }

  /**
   * Rebuild what this wallet's words hold (NUT-13; the vault's "Restore
   * from words"): the words' counters are scanned (NUT-09 restore), and the
   * proofs they derive that the mint signed are replaced by those of them
   * it shows unspent (NUT-07). Nothing else is touched (round 10, F2):
   * records of operations left unfinished, proofs on random outputs (a
   * claim after a collision, round 9 E1), proofs from other words. What a
   * record sets aside (its inputs, its own outputs) is left to its
   * take-back, even when the scan finds it unspent (round 11, G2): taken in
   * here as well, it would be counted twice, and spent twice. Nor is it
   * taken out (round 12, H1). Returns the value the words held that this
   * wallet did not.
   */
  restoreFromWords(counters: CounterSource): Promise<number> {
    if (!this.fromWords) return Promise.reject(new Error('this wallet has no words'));
    return this.serial(async () => {
      const { unspent, signed, spent } = await scanSeed(this.wallet, counters, this.unit);
      // Set aside by records, stored or kept in this tab only (as at load: ownSecrets).
      const e = this.store?.entries;
      const aside = new Set([
        ...(e ? [...readOps(e)].flatMap(([id, rec]) => [...rec.inputs, ...ownSecrets(rec, e, id.slice(2))]) : []),
        ...[...this.unwritten.values()].map((json) => JSON.parse(json) as OpRecord).flatMap((rec) => [...rec.inputs, ...ownSecrets(rec)]),
      ]);
      // Neither taken out nor put in: what a record sets aside is its take-back's, both ways (round 12, H1). Proofs held
      // in this tab (no room) for a record are its operation's result: taken out here, the save would end that
      // operation with nothing left to write, and its record would go with them. Unless the mint shows them spent (I1: by
      // another copy of the words): then there is nothing left of it, and it ends.
      const goes = (s: string) => signed.has(s) && (!aside.has(s) || spent.has(s));
      const before = new Set([...this.proofs, ...this.held].map((p) => p.secret));
      this.proofs = this.proofs.filter((p) => !goes(p.secret));
      this.held = this.held.filter((p) => !goes(p.secret));
      const have = new Set([...this.proofs, ...this.held].map((p) => p.secret));
      const add = unspent.filter((p) => !have.has(p.secret) && !aside.has(p.secret));
      this.proofs.push(...add);
      await this.persist();
      // What the words held that this wallet did not (a proof dropped and put back is not new).
      return total(add.filter((p) => !before.has(p.secret)));
    });
  }

  /**
   * Throws if the mint would refuse the token: asked before anything is
   * derived for it. A swap that fails uses up up to 500 of the words'
   * counters, and enough of those in a row would put what comes in later out
   * of reach of a restore (review 55, M5).
   */
  private async worthTaking(token: string, proven: boolean) {
    const { proofs } = getDecodedToken(token, this.wallet.keyChain.getAllKeysetIds());
    const { invalid } = await verifyMintSignatures(proofs, (id) => this.wallet.getKeyset(id), { require: proven });
    if (invalid.length) throw new Error('the token is not one this mint signed, or lacks the proof of it');
    const states = await this.wallet.checkProofsStates(proofs);
    if (states.some((s) => s.state === 'SPENT')) throw nothingWasDone(new Error('the token is already spent'));
    // (One of the viewer's own is tried, and settled later if the mint cannot tell yet.)
    if (proven && states.some((s) => s.state !== 'UNSPENT')) throw new Error('the token is in use in another payment');
  }

  /** Take in a token (e.g. a commission payout), unlocking it with `privkey` if it is P2PK-locked to us. */
  receive(token: string, privkey?: string, o: { /** From a stranger: only with proof that the mint signed it (DLEQ). */ proven?: boolean } = {}): Promise<number> {
    return this.serial(async () => {
      const { proofs } = getDecodedToken(token, this.wallet.keyChain.getAllKeysetIds());
      // (Tried before, and nothing told what came of it: then "spent" may be that try's doing, and it is sent again as it was.)
      if (this.fromWords && !this.takeInsOf(proofs).length) await this.worthTaking(token, o.proven === true);
      const amount = getTokenMetadata(token).amount.toNumber();
      // The fee the swap takes comes out of the outputs: split what is left.
      const fee = this.wallet.getFeesForProofs(proofs).toNumber();
      const r = await this.swap(await this.wallet.prepareSwapToReceive(token, undefined, this.standardOutputs(amount - fee)), { privkey });
      return total(r.own);
    });
  }

  /**
   * Split off exactly `amount` as a cashuB token. Returns the token, `cost`
   * (what left the wallet for it: the token, which carries the payee's fee
   * for redeeming it, and the fee of the swap that made it, if one did), and
   * a `refund` function that reclaims it if the payee rejected it unspent
   * (false whatever the reason it could not), and `takeBack`, which does the
   * same and tells why not (TakeBack).
   */
  async pay(amount: number): Promise<{ token: string; cost: number; refund: () => Promise<boolean>; takeBack: () => Promise<TakeBack> }> {
    let cost = 0;
    const send = await this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      const exact = this.offlineExact(amount, true);
      if (exact) {
        this.proofs = exact.keep;
        await this.save();
        cost = total(exact.send);
        return exact.send;
      }
      // Written down before the swap (audit Q2): with storage full it stops before the mint; after the swap, the token is never lost.
      const preview = await this.wallet.prepareSwapToSend(amount, this.proofs, { includeFees: true });
      const r = await this.swap(preview, { token: true });
      cost = total(preview.inputs) - total(r.own);
      return r.others;
    });
    // Without the DLEQ proofs (NUT-12): the payee redeems at the mint at once and
    // needs none, and their `r` (and e, s) would let it and the mint, together,
    // tell which earlier swap made these proofs, perhaps one for another
    // viewing (test/linkability.test.ts).
    const token = getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send.map(({ dleq: _, ...p }) => p) });
    return {
      token,
      cost,
      refund: async () => {
        try {
          await this.receive(token);
          return true;
        } catch {
          return false; // already spent by the payee
        }
      },
      takeBack: () => this.takeBack(token, send),
    };
  }

  /** Take back a token this wallet made (`pay`), also one written down before a restart. */
  async takeBack(token: string, proofs?: Proof[], privkey?: string): Promise<TakeBack> {
    try {
      return { back: await this.receive(token, privkey) };
    } catch (e) {
      const unsure = (e as Error).message;
      if (e instanceof StorageFull) return { unsure, idle: true, noRoom: true };
      // The mint did not answer, or could not tell: perhaps carried out, so never "spent" (it may be ours).
      if (!didNothing(e)) return { unsure };
      proofs ??= getDecodedToken(token, this.wallet.keyChain.getAllKeysetIds()).proofs;
      const key = tokenKey(proofs.map((p) => p.secret));
      const back = this.cameIn.get(key);
      if (back !== undefined) return (this.cameIn.delete(key), { back }); // (an earlier take-back of ours, settled since)
      const states = await this.wallet.checkProofsStates(proofs).catch(() => undefined);
      if (states?.some((x) => x.state === 'SPENT')) return { spent: true };
      return { unsure, idle: true, ...(states?.some((x) => x.state === 'PENDING') && { pending: true as const }) };
    }
  }
}
