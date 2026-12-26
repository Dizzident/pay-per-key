/**
 * Backup endowments, the creator's and auditors' sides (GAPS D10; the locks
 * are in lib/endowment.ts).
 *
 * `endowBackup`: the creator pays for N future periods of a backup at once.
 * Each host is handed its locked payments up front; each auditor gets the
 * record and copies of every payment, sealed to it.
 *
 * Auditors: hired parties who check a
 * backup's hosts after the creator has gone, and who together (any
 * `threshold` of them) can move a failed host's future payments to the host
 * that replaces it. Hosts are paid by default: an auditor that does nothing,
 * or disappears, changes nothing for a host that keeps its piece.
 *
 * Each auditor:
 * - keeps the backup's public record (pieces' hashes, Merkle roots, sizes)
 *   and copies of every period's locked payment, sealed to it;
 * - challenges every host a few times per period, with the backup agent's own
 *   chunk check (backup.ts `challengeHost`), recording each result in a
 *   HostLedger;
 * - takes only a record signed by the key the endowment's id commits to;
 * - signs a proposal to move a payment only after its own checks: the paid
 *   host fails *its* challenge (or has been silent through its own looks for
 *   a quarter of a period, three days at most), the new host passes it and owns the key named,
 *   the outputs are what they claim, and there is time left before the
 *   locktime (`checkRedirect`);
 * - claims its own fee for each period after that period's locktime, like a
 *   host.
 *
 * One auditor (the `lead`) also repairs: rebuilds the lost piece from k
 * others, places it on a new host whose price fits what is locked, gathers
 * signatures, submits the redirects, and hands the new proofs to the new host.
 *
 *   GET  /auditor/info        its key
 *   PUT  /auditor/endowment   a creator hands over { record, box } (box: slots sealed to this auditor)
 *   POST /auditor/review      a redirect proposal: 200 { signature } or 409 { refused }
 */
import { aboutPayment, restMs } from '../lib/mint-manners.ts';
import { keysetRefused, knowKeysets, onceMintAnswers } from '../lib/keysets.ts';
import { jsonAtMost, said } from '../lib/read-limit.ts';
import { readBody } from '../lib/channel-receiver.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { OutputData, Wallet, serializeProofs, verifyMintSignatures, type Proof } from '@cashu/cashu-ts';
import { rebuild } from '../lib/erasure.ts';
import { HostLedger } from '../lib/market.ts';
import { secpPublicKey } from '../lib/locked.ts';
import {
  afterSwaps,
  budget,
  fundEndowment,
  grossFor,
  sealSlots,
  type EndowmentBudget,
  type Funder,
  type Funding,
  type SlotSpec,
  checkRedirect,
  checkSlotProofs,
  checkTerms,
  claimSaved,
  claimSlot,
  cosignRedirect,
  openSlots,
  proposalDigest,
  proposalInputs,
  proposeRedirect,
  redirectedProofs,
  restoreClaim,
  slotFromJSON,
  slotLocktime,
  slotState,
  slotToJSON,
  submitRedirect,
  termsId,
  type EndowmentTerms,
  type RedirectProposal,
  type Slot,
  type SlotJSON,
} from '../lib/endowment.ts';
import { mayAsk, plainAddress, saysPrivate } from './address.ts';
import { HOST_CHECK_WHY, challengeHost, fetchPiece, transferMs, type BackupDescriptor, type HostCheck, type Store } from './backup.ts';

/** What the creator gives every auditor besides the sealed slots. */
export interface EndowmentRecord {
  terms: EndowmentTerms;
  descriptor: BackupDescriptor;
  /** Who stores each piece now, and the key its payments refund to. */
  placements: { piece: number; url: string; payee: string }[];
  /** Where to reach each auditor (same order as terms.auditors), for the lead to gather signatures. */
  auditorUrls?: string[];
  /** Hash of every payment (`paymentsHash`), and `terms.creator`'s signature over all of the above. */
  payments?: string;
  sig?: string;
}

const paymentsHash = (slots: Slot[]) => sha256(new TextEncoder().encode(JSON.stringify(slots.map((s) => [s.period, s.role, s.piece ?? null, s.payee, s.proofs.map((p) => [p.id, p.amount.toNumber(), p.secret, p.C])]))));
const recordDigest = ({ sig: _, ...r }: EndowmentRecord) => createHash('sha256').update(`ppk-endowment-record-v1${JSON.stringify(r)}`).digest();

/** The record with its payments' hash, signed with the endowment's one-off key. */
export function signRecord(record: EndowmentRecord, slots: Slot[], secretKey: Uint8Array): EndowmentRecord {
  // (Through JSON first: what is signed is what auditors will read.)
  const r = JSON.parse(JSON.stringify({ ...record, payments: paymentsHash(slots) })) as EndowmentRecord;
  return { ...r, sig: Buffer.from(schnorr.sign(recordDigest(r), secretKey)).toString('hex') };
}
function signedByCreator(r: EndowmentRecord): boolean {
  try {
    return !!r.sig && schnorr.verify(Buffer.from(r.sig, 'hex'), recordDigest(r), Buffer.from(r.terms.creator, 'hex'));
  } catch {
    return false;
  }
}

/** Anyone who can be asked to co-sign a redirect: an auditor here, or one over HTTP. */
export interface Cosigner {
  pubkey: string;
  review(p: RedirectProposal): Promise<{ signature: string } | { refused: string }>;
}

interface Held {
  record: EndowmentRecord;
  slots: (SlotJSON & { outputs?: ReturnType<typeof OutputData.serialize>[] })[];
  lastCheck: Record<number, number>;
  /** Checks in a row a piece's host could not be reached. */
  unreachable: Record<number, number>;
  /** Pieces whose host is silent: since when, the last look (ms), and how many looks. */
  silent?: Record<number, { since: number; last: number; looks: number }>;
  /** Moves this auditor agreed to, as "piece:from:to". */
  approved: string[];
  /** Proposals it signed, until their outcome is known. */
  signed: RedirectProposal[];
  /** Moved pieces whose new host has not taken its payments yet. */
  untold?: number[];
}

export interface AuditorOptions {
  sk: string;
  /** A loaded wallet on the endowments' mint (it only reads keysets, swaps and restores). */
  wallet: Wallet;
  ledger?: HostLedger;
  /** Chunks per challenge. Default 16. */
  samples?: number;
  /** Checks of each host per period. Default 2. */
  checksPerPeriod?: number;
  /** Stop signing redirects this long before a locktime. Default: half the grace time, at least 1 s. */
  marginSec?: number;
  store?: Store;
  /** Where the auditor's own fees go once claimed. */
  deposit?: (proofs: Proof[]) => Promise<unknown>;
  /** May this address be asked? (Hosts are named by whoever sends an endowment.) Default: any plain http(s) address. */
  mayAsk?: (url: string) => Promise<boolean>;
  /** The shortest period taken on: each is checked `checksPerPeriod` times in it. Default 1 s. */
  minPeriodSec?: number;
  log?: (m: string) => void;
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const sum = (ps: Proof[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
const nowSec = () => Math.floor(Date.now() / 1000);

export class EndowmentAuditor implements Cosigner {
  readonly pubkey: string;
  private held = new Map<string, Held>();

  private constructor(private readonly o: AuditorOptions) {
    this.pubkey = secpPublicKey(o.sk);
  }

  static async load(o: AuditorOptions): Promise<EndowmentAuditor> {
    const a = new EndowmentAuditor(o);
    const raw = await o.store?.load();
    if (raw) for (const h of JSON.parse(raw) as Held[]) a.held.set(h.record.terms.id, h);
    return a;
  }

  private log(m: string) {
    this.o.log?.(`auditor ${this.pubkey.slice(2, 10)}: ${m}`);
  }
  private async save() {
    await this.o.store?.save(JSON.stringify([...this.held.values()]));
  }
  private margin(t: EndowmentTerms) {
    return this.o.marginSec ?? Math.max(1, Math.floor(t.graceSec / 2));
  }

  /** How long (ms) a host must be silent before its pay may be moved. An outage is not a loss. */
  private silenceLimit(t: EndowmentTerms) {
    return Math.min(3 * 86_400_000, t.periodSec * 250);
  }
  /** Silent for that long, by our own looks: at least three, none far apart (between two looks a host may have been back). */
  private silentLongEnough(h: Held, piece: number) {
    const s = h.silent?.[piece];
    return !!s && s.looks >= 3 && s.last - s.since >= this.silenceLimit(h.record.terms);
  }

  /** The endowments held, with each piece's current host. */
  get endowments() {
    return [...this.held.values()].map((h) => ({ id: h.record.terms.id, placements: h.record.placements.map((p) => ({ ...p })), slots: h.slots.length }));
  }
  /** This auditor's copy of an endowment's slots (as the mint last told it). */
  slots(id: string): Slot[] {
    return (this.held.get(id)?.slots ?? []).map(slotFromJSON);
  }

  private fine = async (url: string) => plainAddress(url) && (await (this.o.mayAsk?.(url) ?? true));

  /** Take on an endowment: its record and this auditor's copies of the slots. Returns what is wrong, if anything. */
  async adopt(given: EndowmentRecord, slots: Slot[]): Promise<string | undefined> {
    const record = structuredClone(given); // ours to update as hosts are replaced
    const t = record.terms;
    const why = checkTerms(t);
    if (why) return why;
    if (!signedByCreator(record)) return 'the record is not signed by the creator of this endowment';
    if (record.payments !== paymentsHash(slots)) return 'these are not the payments the creator signed for';
    if (!t.auditors.includes(this.pubkey)) return 'these terms do not name this auditor';
    if (t.mint !== this.o.wallet.mint.mintUrl) return 'another mint';
    if (t.periodSec < (this.o.minPeriodSec ?? 1)) return `a period must last ${this.o.minPeriodSec} s at least`;
    if (record.placements.length !== record.descriptor.n) return 'a placement for every piece is needed';
    for (const s of slots) {
      const payee = s.role === 'host' ? record.placements.find((p) => p.piece === s.piece)?.payee : t.auditors.find((a) => a === s.payee);
      if (payee !== s.payee) return `period ${s.period}: paid to someone the record does not name`;
      if (s.role === 'host' && t.auditors.some((a) => a.slice(2) === s.payee.slice(2))) return 'a host is also an auditor';
      const sha = s.role === 'host' ? record.descriptor.pieces[s.piece!]?.sha256 : undefined;
      if (s.sha !== sha) return `period ${s.period}: for a piece the record does not name`;
      const bad = checkSlotProofs(t, s.period, s.payee, s.proofs, sha);
      if (bad) return `period ${s.period}: ${bad}`;
    }
    for (const p of record.placements) if (!(await this.fine(p.url))) return `no address of a storage host: ${p.url}`;
    // Is there any money? Signed by the mint, and not all of it spent (else whoever sends records has this auditor work for nothing).
    const proofs = slots.flatMap((s) => s.proofs);
    const { invalid } = await knowKeysets(this.o.wallet, proofs).then(() => verifyMintSignatures(proofs, (id) => this.o.wallet.getKeyset(id), { require: true }));
    if (invalid.length || !proofs.length) return 'missing or invalid DLEQ (not signed by the mint)';
    const left = (await this.o.wallet.checkProofsStates(proofs)).filter((s) => s.state === 'UNSPENT').length;
    if (!left) return 'these payments are all spent';
    const h = this.held.get(t.id);
    if (h && JSON.stringify(h.record.terms) !== JSON.stringify(t)) return 'different terms for the same endowment';
    const held: Held = h ?? { record, slots: [], lastCheck: {}, unreachable: {}, approved: [], signed: [] };
    const have = new Set(held.slots.map((s) => slotFromJSON(s).proofs[0]!.secret));
    for (const s of slots) if (!have.has(s.proofs[0]!.secret)) held.slots.push(slotToJSON(s));
    this.held.set(t.id, held);
    await this.save();
    this.log(`auditing endowment ${t.id.slice(0, 8)}: ${record.descriptor.n} pieces, ${t.periods} periods of ${t.periodSec} s, ${held.slots.length} payments held (any ${t.threshold} of ${t.auditors.length} auditors move one)`);
    return undefined;
  }

  /**
   * Challenge each piece's host, `checksPerPeriod` times a period (or now,
   * with `force`), while the endowment lasts. Returns the failures.
   */
  async check(force = false): Promise<{ id: string; piece: number; url: string; result: HostCheck; inARow: number }[]> {
    const out: { id: string; piece: number; url: string; result: HostCheck; inARow: number }[] = [];
    for (const h of this.held.values()) {
      const t = h.record.terms;
      if (nowSec() > slotLocktime(t, t.periods - 1)) continue; // over
      const every = (t.periodSec * 1000) / (this.o.checksPerPeriod ?? 2);
      const d = h.record.descriptor;
      h.silent ??= {};
      const limit = this.silenceLimit(t);
      const looks = await Promise.all(
        h.record.placements.map(async (pl) => {
          // A silent host is looked at more often, so that its return is not missed.
          if (!force && Date.now() - (h.lastCheck[pl.piece] ?? 0) < (h.silent![pl.piece] ? Math.min(every, limit / 8) : every)) return undefined;
          h.lastCheck[pl.piece] = Date.now();
          return { pl, r: await challengeHost(pl.url, d.pieces[pl.piece]!, d.chunkSize, this.o.samples ?? 16) };
        }),
      );
      const done = looks.filter((x) => !!x);
      // Nobody answers, the mint included: we are offline, and no host is to blame.
      if (done.length && done.every((x) => x.r === 'unreachable') && !(await this.mintAnswers())) {
        this.log('no host answers, nor the mint: this auditor seems to be offline');
        h.silent = {};
        continue;
      }
      for (const { pl, r } of done) {
          const now = Date.now();
          const was = h.silent[pl.piece];
          if (r === 'ok') h.approved = h.approved.filter((m) => !m.startsWith(`${pl.piece}:${pl.payee}:`)); // it is back: a move must be argued anew
          if (r !== 'unreachable') delete h.silent[pl.piece];
          else h.silent[pl.piece] = was && now - was.last <= limit / 2 ? { since: was.since, last: now, looks: was.looks + 1 } : { since: now, last: now, looks: 1 };
          this.o.ledger?.record(pl.payee, r === 'ok');
          h.unreachable[pl.piece] = r === 'unreachable' ? (h.unreachable[pl.piece] ?? 0) + 1 : 0;
          if (r !== 'ok') {
            this.log(`piece ${pl.piece} on ${pl.url}: ${HOST_CHECK_WHY[r]}`);
            out.push({ id: t.id, piece: pl.piece, url: pl.url, result: r, inARow: h.unreachable[pl.piece] || 1 });
          }
      }
    }
    await this.save();
    return out;
  }

  private async mintAnswers() {
    return fetch(`${this.o.wallet.mint.mintUrl}/v1/info`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);
  }

  /** Our own check of a host, retried once if it could not be reached (a blip should not cost a host its pay). */
  private async ownCheck(url: string, h: Held, piece: number): Promise<HostCheck> {
    const d = h.record.descriptor;
    let r = await challengeHost(url, d.pieces[piece]!, d.chunkSize, this.o.samples ?? 16);
    if (r === 'unreachable') {
      await new Promise((res) => setTimeout(res, 1000));
      r = await challengeHost(url, d.pieces[piece]!, d.chunkSize, this.o.samples ?? 16);
    }
    return r;
  }

  /**
   * Asked to co-sign moving one period's payment. Signs only after its own
   * checks; never on the proposer's word.
   */
  async review(p: RedirectProposal): Promise<{ signature: string } | { refused: string }> {
    const h = this.held.get(p.endowment);
    if (!h) return { refused: 'unknown endowment' };
    const t = h.record.terms;
    if (p.piece !== undefined && p.sha !== h.record.descriptor.pieces[p.piece]?.sha256) return { refused: 'for another piece' };
    try {
      await knowKeysets(this.o.wallet, proposalInputs(p), p.outputs.map((x) => x.blindedMessage.id));
    } catch {
      return { refused: 'malformed proposal' };
    }
    const bad = checkRedirect(this.o.wallet, t, p, { marginSec: this.margin(t) });
    if (bad) return { refused: bad };
    if (p.piece === undefined) return { refused: 'only a host’s payments are moved' };
    const move = `${p.piece}:${p.from}:${p.to}`;
    if (!h.approved.includes(move)) {
      await this.sync(); // an earlier move of this piece may have gone through
      const cur = h.record.placements.find((x) => x.piece === p.piece);
      if (!cur || cur.payee !== p.from) return { refused: 'that is not the host paid for this piece' };
      const old = await this.ownCheck(cur.url, h, p.piece);
      this.o.ledger?.record(cur.payee, old === 'ok');
      if (old === 'ok') return { refused: 'the host passed my own check' };
      if (old === 'unreachable' && !this.silentLongEnough(h, p.piece)) return { refused: 'the host has not been silent for long enough' };
      if (!p.toUrl || !(await this.fine(p.toUrl))) return { refused: 'no new host named' };
      if (h.record.placements.some((x) => x.url === p.toUrl)) return { refused: 'the new host already holds a piece of this video' };
      const info = (await fetch(`${p.toUrl}/storage/info`, { signal: AbortSignal.timeout(15_000), redirect: 'error' }).then((r) => jsonAtMost(r), () => undefined)) as { endowKey?: string } | undefined;
      if (info?.endowKey !== p.to) return { refused: 'the new host does not own the key named' };
      if ((await this.ownCheck(p.toUrl, h, p.piece)) !== 'ok') return { refused: 'the new host does not hold the piece' };
      h.approved.push(move); // (the placement changes once the mint has moved a payment: others may refuse)
      this.log(`agreed: piece ${p.piece} moves to ${p.toUrl} (${HOST_CHECK_WHY[old]})`);
    }
    // (The same one again, for one who has not had enough signatures yet: once is enough to remember it.)
    if (!h.signed.some((x) => proposalDigest(x) === proposalDigest(p))) {
      h.signed.push(p);
      await this.save();
    }
    return { signature: cosignRedirect(p, this.o.sk) };
  }

  /**
   * Bring our copies up to date with the mint: redirects we signed that went
   * through (their outputs, fetched by NUT-09, become the new payee's slot),
   * and payments that are over (claimed, or past their locktime by a period).
   * One question to the mint for all of an endowment's open proposals, and
   * (`rarely`) ever longer between two if nothing comes of them.
   */
  async sync(rarely = false): Promise<void> {
    for (const h of this.held.values()) {
      const t = h.record.terms;
      const asked = this.asked.get(h);
      const wait = rarely && !!asked && asked.last === h.signed.at(-1) && asked.next > Date.now();
      const open = wait ? [] : [...h.signed];
      const states = open.length ? await this.o.wallet.checkProofsStates(open.map((p) => proposalInputs(p)[0]!)).catch(() => undefined) : [];
      for (const [j, p] of open.entries()) {
        const first = proposalInputs(p)[0]!.secret;
        const i = h.slots.findIndex((s) => slotFromJSON(s).proofs[0]!.secret === first);
        const got = i >= 0 && states?.[j]?.state === 'SPENT' ? await redirectedProofs(this.o.wallet, p).catch(() => undefined) : undefined;
        if (got) {
          h.slots[i] = slotToJSON({ ...slotFromJSON(h.slots[i]!), payee: p.to, proofs: got });
          if (p.piece !== undefined) this.toHandOver(h, p.piece); // (whoever proposed it may have ended before it told the host)
          const cur = h.record.placements.find((x) => x.piece === p.piece);
          if (cur && cur.payee === p.from && p.toUrl) {
            cur.url = p.toUrl;
            cur.payee = p.to;
            delete h.silent?.[cur.piece];
          }
        }
        if (got || i < 0 || nowSec() > slotLocktime(t, p.period)) h.signed = h.signed.filter((x) => x !== p);
      }
      if (!wait) {
        const last = h.signed.at(-1);
        const times = last && asked?.last === last ? asked.times + 1 : 0;
        this.asked.set(h, { last, times, next: Date.now() + Math.min(600_000, 5000 * 2 ** times) });
      }
      h.slots = h.slots.filter((s) => s.payee === this.pubkey || nowSec() <= slotLocktime(t, s.period) + t.periodSec);
    }
    await this.save();
  }

  private readonly asked = new WeakMap<Held, { last?: RedirectProposal; times: number; next: number }>();
  /** Fees that could not be claimed, and when they are tried again. */
  private readonly again = new WeakMap<object, { times: number; next: number }>();
  /** Claim our own fee for every period whose locktime has passed. Returns what was claimed. */
  async claimFees(): Promise<number> {
    let total = 0;
    for (const h of this.held.values()) {
      for (const s of h.slots.filter((x) => x.payee === this.pubkey && slotLocktime(h.record.terms, x.period) < Date.now() / 1000 - 1 && (this.again.get(x)?.next ?? 0) <= Date.now())) {
        if (restMs(this.o.wallet.mint.mintUrl)) return total; // (asking now would keep its limit up)
        const proofs = slotFromJSON(s).proofs;
        let got: Proof[] | undefined;
        try {
          got = await claimSaved(this.o.wallet, proofs, this.o.sk, s, () => this.save());
        } catch (e) {
          if (restMs(this.o.wallet.mint.mintUrl)) return total;
          got = await (s.outputs ? restoreClaim(this.o.wallet, s.outputs) : Promise.resolve(undefined)).catch(() => undefined);
          if (!got && (await slotState(this.o.wallet, proofs).catch(() => 'unknown')) !== 'spent') {
            this.log(`could not claim the fee for period ${s.period} yet: ${(e as Error).message}`);
            const times = (this.again.get(s)?.times ?? 0) + 1;
            this.again.set(s, { times, next: Date.now() + Math.min(3_600_000, 15_000 * 2 ** times) });
            if (aboutPayment(e)) continue;
            return total; // (the mint's fault: the others would fare no better now)
          }
        }
        h.slots = h.slots.filter((x) => x !== s);
        if (got) {
          await this.o.deposit?.(got);
          total += sum(got);
        }
        await this.save();
      }
    }
    return total;
  }

  /** A piece's payments to `from` that can still be moved. */
  private movable(h: Held, piece: number, from: string) {
    const t = h.record.terms;
    return h.slots.map(slotFromJSON).filter((s) => s.role === 'host' && s.piece === piece && s.payee === from && slotLocktime(t, s.period) - this.margin(t) > nowSec());
  }

  /** Moves these payments, each with enough signatures; one that fails is tried again at the next round (`tick`). How many were moved. */
  private async movePayments(h: Held, piece: number, from: string, to: { url: string; payee: string }, peers: Cosigner[], reason: string): Promise<number> {
    const t = h.record.terms;
    const cur = h.record.placements.find((x) => x.piece === piece)!;
    const move = async (s: Slot): Promise<Proof[] | undefined> => {
      // One proposal for each payment and host, however often it is offered: every one that is signed is kept and asked about.
      const p = h.signed.find((x) => x.to === to.payee && x.toUrl === to.url && proposalInputs(x)[0]!.secret === s.proofs[0]!.secret) ?? proposeRedirect(this.o.wallet, t, s, to.payee, { reason, toUrl: to.url });
      const sigs: string[] = [];
      for (const c of [this as Cosigner, ...peers]) {
        if (sigs.length >= t.threshold) break;
        const r = await c.review(p).catch((e: Error) => ({ refused: e.message }));
        if ('signature' in r) sigs.push(r.signature);
        else this.log(`auditor ${c.pubkey.slice(2, 10)} refused to move period ${s.period}: ${r.refused}`);
      }
      return sigs.length < t.threshold ? undefined : submitRedirect(this.o.wallet, p, sigs);
    };
    let moved = 0;
    for (const s of this.movable(h, piece, from)) {
      let proofs: Proof[] | undefined;
      try {
        proofs = await move(s).catch(async (e) => {
          // The mint has changed its keyset: it signed nothing, and wants outputs in the new one (which the others must sign anew).
          if (!keysetRefused(e)) throw e;
          await this.o.wallet.loadMint(true);
          h.signed = h.signed.filter((x) => proposalInputs(x)[0]!.secret !== s.proofs[0]!.secret);
          return move(s);
        });
      } catch (e) {
        this.log(`period ${s.period} of piece ${piece} could not be moved yet: ${(e as Error).message}`);
        if (restMs(this.o.wallet.mint.mintUrl) || !aboutPayment(e)) break; // (the mint is away or busy: so it is for the others)
        continue;
      }
      if (!proofs) break;
      const i = h.slots.findIndex((x) => slotFromJSON(x).proofs[0]!.secret === s.proofs[0]!.secret);
      if (i >= 0) h.slots[i] = slotToJSON({ ...s, payee: to.payee, proofs });
      cur.url = to.url;
      cur.payee = to.payee;
      delete h.silent?.[piece];
      this.toHandOver(h, piece);
      await this.save();
      moved++;
    }
    return moved;
  }

  private toHandOver(h: Held, piece: number) {
    h.untold = [...new Set([...(h.untold ?? []), piece])];
  }

  /** Tells the hosts of moved pieces of their payments, until each has taken them: they are locked to its key, and it drops a piece that it thinks unpaid. */
  private async handOver(h: Held): Promise<void> {
    const t = h.record.terms;
    for (const piece of h.untold ?? []) {
      const pl = h.record.placements.find((x) => x.piece === piece)!;
      const slots = h.slots.filter((s) => s.role === 'host' && s.piece === piece && s.payee === pl.payee).map((s) => ({ period: s.period, proofs: s.proofs }));
      if (slots.length) {
        const r = await fetch(`${pl.url}/storage/${h.record.descriptor.pieces[piece]!.sha256}/endow`, { method: 'POST', body: JSON.stringify({ terms: t, slots }), signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
        if (!r?.ok) {
          this.log(`${pl.url} did not take the moved payments (${r?.status} ${r && (await said(r))}): told again at the next round`);
          continue;
        }
      }
      h.untold = h.untold!.filter((x) => x !== piece);
      await this.save();
    }
  }

  private readonly stalled = new Map<string, { times: number; next: number }>();
  /** As the lead: what an earlier move left undone, payments still locked to the host before and a new host not told of its own. */
  private async finishMoves(peersOf: (r: EndowmentRecord) => Cosigner[]): Promise<void> {
    for (const h of this.held.values()) {
      for (const pl of h.record.placements) {
        const before = new Set(h.slots.filter((s) => s.role === 'host' && s.piece === pl.piece && s.payee !== pl.payee).map((s) => s.payee));
        for (const from of before) {
          const key = `${h.record.terms.id}:${pl.piece}:${from}:${pl.payee}`;
          const was = this.stalled.get(key) ?? { times: 0, next: 0 };
          if (restMs(this.o.wallet.mint.mintUrl) || was.next > Date.now() || !this.movable(h, pl.piece, from).length) continue;
          // (The others may be away for long, or refuse: asked ever more rarely, up to an hour apart.)
          if (await this.movePayments(h, pl.piece, from, { url: pl.url, payee: pl.payee }, peersOf(h.record), 'the rest of an earlier move')) this.stalled.delete(key);
          else this.stalled.set(key, { times: was.times + 1, next: Date.now() + Math.min(3_600_000, 5000 * 2 ** was.times) });
        }
      }
      await this.handOver(h);
    }
  }

  /**
   * As the lead: move a failed piece. Rebuild it from k others, place it on
   * the first candidate host whose price fits what is locked for each period
   * (after the fee for moving it), move every period not yet claimable with
   * `threshold` signatures (ours first, then `peers`), and hand the moved
   * payments to the new host. Returns the new host's URL, or undefined.
   */
  async replace(id: string, piece: number, candidates: string[], peers: Cosigner[], reason: string): Promise<string | undefined> {
    const h = this.held.get(id);
    if (!h) return undefined;
    const t = h.record.terms;
    const d = h.record.descriptor;
    const cur = h.record.placements.find((x) => x.piece === piece)!;
    const from = cur.payee;
    // The payments still movable: this piece's, to its current host, before their locktime.
    const due = this.movable(h, piece, from);
    const shards: (Uint8Array | undefined)[] = Array(d.n).fill(undefined);
    let got = 0;
    for (const pl of h.record.placements) {
      if (pl.piece === piece || got >= d.k) continue;
      const b = await fetchPiece(pl.url, d.pieces[pl.piece]!.sha256);
      if (b) {
        shards[pl.piece] = b;
        got++;
      }
    }
    if (got < d.k) {
      this.log(`cannot rebuild piece ${piece}: only ${got} of the ${d.k} pieces needed are reachable`);
      return undefined;
    }
    const shard = rebuild(shards, d.k, d.n, piece);
    if (sha256(shard) !== d.pieces[piece]!.sha256) throw new Error('rebuilt piece does not match its hash');
    const fee = this.o.wallet.getKeyset().fee;
    const net = due.length ? Math.min(...due.map((s) => afterSwaps(sum(s.proofs), fee, 2))) : Infinity;
    for (const url of candidates) {
      if (h.record.placements.some((x) => x.url === url)) continue;
      const info = (await fetch(`${url}/storage/info`, { signal: AbortSignal.timeout(15_000) }).then((r) => jsonAtMost(r), () => undefined)) as { endowKey?: string; mint?: string; unit?: string } | undefined;
      if (!info?.endowKey || info.mint !== t.mint || info.unit !== t.unit) continue;
      const put = await fetch(`${url}/storage/${d.pieces[piece]!.sha256}`, { method: 'PUT', body: shard as unknown as BodyInit, signal: AbortSignal.timeout(transferMs(shard.length)) }).catch(() => undefined);
      if (!put?.ok) continue;
      const c = await jsonAtMost<{ root: string; price: number; periodSec: number }>(put);
      if (c.root !== d.pieces[piece]!.root) continue;
      const need = Math.ceil((c.price * t.periodSec) / c.periodSec);
      if (need > net) {
        this.log(`${url} wants ${need} ${t.unit} a period; ${net} is locked`);
        continue; // it drops the piece, unpaid, after its grace time
      }
      const moved = await this.movePayments(h, piece, from, { url, payee: info.endowKey }, peers, reason);
      await this.sync();
      if (due.length && !moved) return undefined;
      if (cur.payee === from) {
        // Nothing was left to move: record the new host ourselves.
        cur.url = url;
        cur.payee = info.endowKey;
      }
      d.pieces[piece]!.hosts = [url];
      await this.save();
      await this.handOver(h);
      this.log(`rebuilt piece ${piece} onto ${url}; moved ${moved} of its payments there (${reason})`);
      return url;
    }
    this.log(`no candidate host takes piece ${piece} at what is locked`);
    return undefined;
  }

  /**
   * One round: sync with the mint, claim our fees, check every host; as the
   * lead, replace hosts that failed (or were silent for long enough).
   */
  async tick(o: { lead?: boolean; peers?: (r: EndowmentRecord) => Cosigner[]; candidates?: () => Promise<string[]> } = {}) {
    await this.sync(true);
    await this.claimFees();
    const peersOf = o.peers ?? ((r: EndowmentRecord) => httpPeers(r, this.pubkey));
    if (o.lead) await this.finishMoves(peersOf).catch((e: Error) => this.log(`error: finishing earlier moves: ${e.message}`));
    const failed = await this.check();
    if (!o.lead) return failed;
    for (const f of failed) {
      const h = this.held.get(f.id)!;
      if (f.result === 'unreachable' && !this.silentLongEnough(h, f.piece)) continue;
      const peers = peersOf(h.record);
      await this.replace(f.id, f.piece, (await o.candidates?.()) ?? [], peers, HOST_CHECK_WHY[f.result as Exclude<HostCheck, 'ok'>]).catch((e: Error) => this.log(`repair of piece ${f.piece} failed: ${e.message}`));
    }
    return failed;
  }
}

/** An auditor reached over HTTP. */
export const httpCosigner = (url: string, pubkey: string): Cosigner => ({
  pubkey,
  review: async (p) => {
    const r = await fetch(`${url}/auditor/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    return await jsonAtMost<{ signature: string } | { refused: string }>(r);
  },
});

/** The other auditors of a record, over HTTP (if the record says where they are). */
export const httpPeers = (r: EndowmentRecord, self: string): Cosigner[] =>
  (r.auditorUrls ?? []).flatMap((url, i) => (r.terms.auditors[i] && r.terms.auditors[i] !== self ? [httpCosigner(url, r.terms.auditors[i]!)] : []));

export interface AuditorServerOptions {
  name: string;
  dir: string;
  mintUrl: string;
  unit?: string;
  sk: string;
  port?: number;
  host?: string;
  /** Repair failed pieces (one lead per endowment is enough). */
  lead?: boolean;
  /** Storage hosts to repair onto (e.g. from storage offers on the relays). */
  candidates?: () => Promise<string[]>;
  tickMs?: number;
  /** Hosts on this computer or its network are asked too, and short periods taken (a demo, tests). Default: when the mint is on this network itself. */
  local?: boolean;
  log?: (m: string) => void;
}

/** An auditor as a service: the endpoints above, and a round every `tickMs`. */
export async function startAuditor(o: AuditorServerOptions) {
  const log = o.log ?? (() => {});
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const wallet = new Wallet(o.mintUrl, { unit: o.unit ?? 'sat' });
  await onceMintAnswers(() => wallet.loadMint(), log);
  const local = o.local ?? saysPrivate(o.mintUrl);
  const file = join(o.dir, 'auditor.json');
  const ledgerFile = join(o.dir, 'hosts.json');
  const ledger = HostLedger.from(await readFile(ledgerFile, 'utf8').catch(() => null));
  const earnedFile = join(o.dir, 'earned.json');
  const auditor = await EndowmentAuditor.load({
    sk: o.sk, wallet, ledger, log,
    mayAsk: (url) => mayAsk(url, local),
    minPeriodSec: local ? 1 : 3600,
    store: { load: () => readFile(file, 'utf8').catch(() => null), save: (d) => writeWhole(file, d) },
    // A real auditor would keep these in its wallet; the demo keeps them in a file.
    deposit: async (ps) => {
      const had = JSON.parse(await readFile(earnedFile, 'utf8').catch(() => '[]')) as string[];
      await writeWhole(earnedFile, JSON.stringify([...had, ...serializeProofs(ps)]));
    },
  });
  const body = (req: IncomingMessage) => readBody(req, 16_000_000);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/auditor/info') return json(200, { name: o.name, pubkey: auditor.pubkey, mint: o.mintUrl, endowments: auditor.endowments.length });
    if (path === '/auditor/endowment' && req.method === 'PUT') {
      let x: { record: EndowmentRecord; box: { from: string; sealed: string[] } };
      let slots: Slot[];
      try {
        x = JSON.parse(await body(req)) as typeof x;
        slots = openSlots(x.box, o.sk);
      } catch {
        return json(400, { error: 'expected { record, box } with slots sealed to this auditor' });
      }
      const why = await auditor.adopt(x.record, slots);
      return why ? json(400, { error: why }) : json(200, { held: slots.length });
    }
    if (path === '/auditor/review' && req.method === 'POST') {
      let p: RedirectProposal;
      try {
        p = JSON.parse(await body(req)) as RedirectProposal;
      } catch {
        return json(400, { refused: 'malformed proposal' });
      }
      const r = await auditor.review(p);
      return json('signature' in r ? 200 : 409, r);
    }
    return json(404, { error: 'not found' });
  }
  const server = createServer((req, res) =>
    void handle(req, res).catch((e) => {
      log(`${o.name}: error: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end('internal error');
    }),
  );
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  const url = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void auditor
      .tick({ lead: o.lead, candidates: o.candidates })
      .then(() => writeWhole(ledgerFile, JSON.stringify(ledger)))
      .catch((e: Error) => log(`${o.name}: ${e.message}`))
      .finally(() => (busy = false));
  }, o.tickMs ?? 5_000);
  timer.unref();
  log(`${o.name}: endowment auditor at ${url}${o.lead ? ' (lead: repairs)' : ''}`);
  return {
    url,
    pubkey: auditor.pubkey,
    auditor,
    close: async () => {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// ---- the creator's side

export interface EndowOptions {
  /** The creator's wallet (pays), and a loaded cashu-ts wallet on the same mint (keysets). */
  funder: Funder;
  wallet: Wallet;
  descriptor: BackupDescriptor;
  /** Each piece's host and its contract (price per host period), e.g. from BackupAgent.report.pieces. */
  pieces: { index: number; host: string; price: number; periodSec: number }[];
  auditors: { pubkey: string; url?: string }[];
  threshold: number;
  periods: number;
  periodSec: number;
  graceSec: number;
  /** Each auditor's fee per period, net of the mint fee. Default 1. 0: unpaid auditors. */
  auditorFee?: number;
  /** Lock enough to survive one redirect as well as the claim (default true). */
  movable?: boolean;
  start?: number;
}

/** The terms and every payment an endowment would lock, with each host's endowment key (asked of the host). */
export async function planEndowment(o: Omit<EndowOptions, 'funder'>): Promise<{ terms: EndowmentTerms; specs: SlotSpec[]; record: EndowmentRecord; budget: EndowmentBudget; secretKey: Uint8Array }> {
  if (o.descriptor.unique) throw new Error('auditors could not rebuild this backup’s pieces (each is encrypted under a key of its own): back it up with plain pieces to endow it');
  const fee = o.wallet.getKeyset().fee;
  const infos = await Promise.all(
    o.pieces.map(async (p) => {
      const info = (await fetch(`${p.host}/storage/info`).then((r) => jsonAtMost(r))) as { endowKey?: string };
      if (!info.endowKey) throw new Error(`${p.host} does not take endowments`);
      return { ...p, payee: info.endowKey };
    }),
  );
  const { secretKey, publicKey } = schnorr.keygen();
  const terms: EndowmentTerms = {
    id: '', creator: Buffer.from(publicKey).toString('hex'), mint: o.wallet.mint.mintUrl, unit: o.wallet.unit,
    auditors: o.auditors.map((a) => a.pubkey), threshold: o.threshold, start: o.start ?? nowSec(), periodSec: o.periodSec, periods: o.periods, graceSec: o.graceSec,
  };
  terms.id = termsId(terms);
  const swaps = o.movable === false ? 1 : 2;
  const specs: SlotSpec[] = [];
  for (let period = 0; period < o.periods; period++) {
    // A host's price per its own period, scaled to the endowment's period; enough left after the fees.
    for (const p of infos) specs.push({ period, payee: p.payee, role: 'host', piece: p.index, sha: o.descriptor.pieces[p.index]!.sha256, amount: grossFor(Math.ceil((p.price * o.periodSec) / p.periodSec), fee, swaps) });
    if ((o.auditorFee ?? 1) > 0) for (const a of o.auditors) specs.push({ period, payee: a.pubkey, role: 'auditor', amount: grossFor(o.auditorFee ?? 1, fee) });
  }
  const record: EndowmentRecord = {
    terms, descriptor: o.descriptor,
    placements: infos.map((p) => ({ piece: p.index, url: p.host, payee: p.payee })),
    ...(o.auditors.every((a) => a.url) && { auditorUrls: o.auditors.map((a) => a.url!) }),
  };
  return { terms, specs, record, budget: budget(specs, fee), secretKey };
}

/**
 * An endowment under way, to be kept (it is secret) until every host and
 * auditor has its payments: they are locked for good, to payees that do not
 * know of them until they are told.
 */
export interface EndowmentDraft {
  terms: EndowmentTerms;
  specs: SlotSpec[];
  record: EndowmentRecord;
  budget: EndowmentBudget;
  /** The endowment's own key, which signs its record (hex). */
  secretKey: string;
  auditors: { pubkey: string; url?: string }[];
  funding?: Funding;
  /** Hosts and auditors (by address) that have taken theirs. */
  told: string[];
}
export interface Endowed {
  terms: EndowmentTerms;
  slots: Slot[];
  record: EndowmentRecord;
  budget: EndowmentBudget;
  /** Who has not taken its payments, and why: told again by `continueEndowment` with the same draft. */
  refused: string[];
}
type DraftKeeper = { save?: (d: EndowmentDraft | undefined) => Promise<unknown>; log?: (m: string) => void };

/**
 * Fund an endowment for a backup and hand it out: each host its own locked
 * payments (POST /storage/<sha>/endow), each auditor with a URL the record
 * and every payment sealed to it (PUT /auditor/endowment). `save` is given
 * the draft before any money is locked and at every step (undefined: it
 * failed, and nothing was locked); `continueEndowment` goes on from it.
 */
export async function endowBackup(o: EndowOptions & DraftKeeper, plan?: Awaited<ReturnType<typeof planEndowment>>): Promise<Endowed> {
  const { secretKey, ...rest } = plan ?? (await planEndowment(o));
  return continueEndowment(o, { ...rest, secretKey: Buffer.from(secretKey).toString('hex'), auditors: o.auditors.map(({ pubkey, url }) => ({ pubkey, ...(url && { url }) })), told: [] });
}

export async function continueEndowment(o: { funder: Funder; wallet: Wallet } & DraftKeeper, d: EndowmentDraft): Promise<Endowed> {
  const { terms, specs, budget: b } = d;
  const slots = await fundEndowment(o.funder, o.wallet, terms, specs, undefined, { saved: d.funding, log: o.log, save: async (f) => ((d.funding = f), o.save?.(f && d)) });
  const record = signRecord(d.record, slots, Buffer.from(d.secretKey, 'hex'));
  const refused: string[] = [];
  const tell = async (who: string, url: string, method: string, body: unknown) => {
    if (d.told.includes(who)) return;
    try {
      const r = await fetch(url, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) return void refused.push(`${who}: ${r.status} ${await said(r)}`);
    } catch (e) {
      return void refused.push(`${who}: ${(e as Error).message}`);
    }
    d.told.push(who);
    await o.save?.(d);
  };
  for (const pl of record.placements) {
    const mine = slots.filter((s) => s.role === 'host' && s.piece === pl.piece);
    const url = `${pl.url}/storage/${record.descriptor.pieces[pl.piece]!.sha256}/endow`;
    await tell(url, url, 'POST', { terms, slots: mine.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) })) });
  }
  for (const a of d.auditors) if (a.url) await tell(a.url, `${a.url}/auditor/endowment`, 'PUT', { record, box: sealSlots(slots, a.pubkey) });
  return { terms, slots, record, budget: b, refused };
}
