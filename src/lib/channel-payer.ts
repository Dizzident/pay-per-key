import { deserializeProofs, getEncodedToken, serializeProofs } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  commitmentsFor,
  openChannel,
  payHeader,
  refundChannel,
  swapFee,
  type ChannelOffer,
  type Commitments,
  type SenderChannel,
} from './channel.ts';
import type { ProofStore, ViewerWallet } from './viewer-wallet.ts';

/** What the receiver signs back on a cooperative close. */
export interface CloseReply {
  balance: number;
  sender: { amount: number; sig: { id: string; amount: number; C_: string; dleq?: { e: string; s: string } } }[];
}

interface Stored extends Omit<SenderChannel, 'funding'> {
  keyServer: string;
  funding: string[];
  /** closed-remote: the key server closed it; our change is still to be collected. */
  state: 'open' | 'closed-remote' | 'closed';
}

/** The message a sender signs to ask for a cooperative close. */
export const closeMessage = (id: string) => bytesToHex(sha256(utf8ToBytes(`ppk-channel-close/${id}`)));
export const verifyCloseRequest = (id: string, sig: string, senderPub: string) => {
  try {
    return schnorr.verify(hexToBytes(sig), hexToBytes(closeMessage(id)), hexToBytes(senderPub).slice(1));
  } catch {
    return false;
  }
};

/**
 * The viewer's side of payment channels: at most one open channel per key
 * server, opened on first use, paid by signing ever larger balances, and
 * settled (closed, change swept back into the wallet) when the viewer is done.
 * The channel keys are money: they are persisted next to the wallet's proofs.
 */
export class ChannelPayer {
  private readonly channels: Stored[];
  private readonly cms = new Map<string, Commitments>();

  private constructor(
    readonly wallet: ViewerWallet,
    channels: Stored[],
    private readonly store?: ProofStore,
  ) {
    this.channels = channels;
  }

  static async load(wallet: ViewerWallet, store?: ProofStore): Promise<ChannelPayer> {
    const saved = await store?.load();
    return new ChannelPayer(wallet, saved ? (JSON.parse(saved) as Stored[]) : [], store);
  }

  private async save() {
    await this.store?.save(JSON.stringify(this.channels));
  }

  private sender(s: Stored): SenderChannel {
    return { ...s, funding: deserializeProofs(s.funding) };
  }

  private commitments(s: Stored) {
    const id = `${s.params.salt}`;
    let cm = this.cms.get(id);
    if (!cm) this.cms.set(id, (cm = commitmentsFor(this.sender(s))));
    return cm;
  }

  /** Open channels, with what is still unspent in each. */
  list() {
    return this.channels.map((s) => ({ keyServer: s.keyServer, state: s.state, capacity: s.params.capacity, balance: s.balance, expiry: s.params.expiry, unit: s.params.unit }));
  }

  /** Total value locked in open channels and not yet signed over. */
  get lockedRemaining() {
    return this.channels.filter((s) => s.state === 'open').reduce((t, s) => t + s.params.capacity - s.balance, 0);
  }

  /**
   * An `X-PPK-Channel` header paying `price` more to `keyServer`. Opens a
   * channel (one mint swap) if there is none with room left; otherwise no
   * mint call at all.
   */
  async pay(keyServer: string, price: number, want: { capacity: number; lifetime: number; margin?: number }): Promise<{ header: string; opened?: { capacity: number } }> {
    const now = Math.floor(Date.now() / 1000);
    const margin = want.margin ?? 120;
    let s = this.channels.find((c) => c.keyServer === keyServer && c.state === 'open' && c.params.capacity - c.balance >= price && c.params.expiry - now > margin);
    let opened: { capacity: number } | undefined;
    if (!s) {
      const offer = (await fetch(`${keyServer}/channel/info`).then((r) => (r.ok ? r.json() : undefined))) as ChannelOffer | undefined;
      if (!offer) throw new Error('this key server does not take channel payments');
      const c = await openChannel(this.wallet, offer, { capacity: Math.max(want.capacity, price), lifetime: want.lifetime });
      const res = await fetch(`${keyServer}/channel/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: c.params, funding: serializeProofs(c.funding) }),
      });
      s = { ...c, funding: serializeProofs(c.funding), keyServer, state: 'open' };
      this.channels.push(s);
      await this.save();
      if (!res.ok) throw new Error(`key server refused the channel: ${await res.text()} (the funding is refundable after expiry)`);
      opened = { capacity: c.params.capacity };
    }
    const sc = this.sender(s);
    const header = payHeader(sc, this.commitments(s), s.balance + price);
    s.balance = sc.balance;
    s.sig = sc.sig;
    await this.save();
    return { header, opened };
  }

  /** Ask each key server about our open channels, and note any it has closed (their change is collected by `settle`). */
  async refresh(): Promise<number> {
    let found = 0;
    for (const s of this.channels.filter((c) => c.state === 'open')) {
      const st = await fetch(`${s.keyServer}/channel/${this.commitments(s).id}`)
        .then((r) => (r.ok ? (r.json() as Promise<{ closed: unknown }>) : undefined))
        .catch(() => undefined);
      if (st?.closed) {
        s.state = 'closed-remote';
        found++;
      }
    }
    if (found) await this.save();
    return found;
  }

  /**
   * Buy one key: pay `price` more through the channel to `keyServer` and fetch
   * `keyUrl`. If the key server has closed the channel in the meantime (e.g.
   * to collect its earnings), mark it closed (its change is collected by
   * `settle`) and pay through a new one.
   */
  async buy(
    keyServer: string,
    keyUrl: string,
    price: number,
    want: { capacity: number; lifetime: number },
    headers: Record<string, string> = {},
  ): Promise<{ res: Response; opened?: { capacity: number } }> {
    let opened: { capacity: number } | undefined;
    for (let attempt = 0; ; attempt++) {
      const p = await this.pay(keyServer, price, want);
      opened ??= p.opened;
      const res = await fetch(keyUrl, { headers: { ...headers, 'X-PPK-Channel': p.header } });
      if (res.status === 400 && attempt === 0) {
        const why = await res.text();
        if (/channel closed|unknown channel/.test(why)) {
          const s = this.channels.find((c) => c.keyServer === keyServer && c.state === 'open' && `${this.commitments(c).id}.${c.balance}.${c.sig}` === p.header);
          if (s) {
            s.state = 'closed-remote';
            s.balance -= price; // that last signature bought nothing
            await this.save();
          }
          continue;
        }
        // Some other refusal: hand back an equivalent response (the body was read).
        return { res: new Response(why, { status: res.status, headers: res.headers }), opened };
      }
      return { res, opened };
    }
  }

  /**
   * Ask each key server (or just one) to close now at the latest balance, and
   * sweep our change back into the wallet. If the key server already closed,
   * recover the change from the mint instead. Expired channels are refunded.
   */
  async settle(keyServer?: string, opts: { dueWithin?: number } = {}): Promise<{ closed: number; returned: number }> {
    let closed = 0;
    let returned = 0;
    const now = Math.floor(Date.now() / 1000);
    const due = (c: Stored) => opts.dueWithin === undefined || c.params.expiry - now <= opts.dueWithin;
    for (const s of this.channels.filter((c) => (c.state === 'closed-remote' || (c.state === 'open' && due(c))) && (!keyServer || c.keyServer === keyServer))) {
      const cm = this.commitments(s);
      const expired = now >= s.params.expiry;
      let proofs: Awaited<ReturnType<Commitments['recoverSender']>> = [];
      let done = false;
      if (s.balance > 0) {
        // 1. Ask the key server to close now and hand back our outputs' signatures.
        const reply = await fetch(`${s.keyServer}/channel/${cm.id}/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sig: bytesToHex(schnorr.sign(hexToBytes(closeMessage(cm.id)), hexToBytes(s.senderSk))) }),
        }).then((r) => (r.ok ? (r.json() as Promise<CloseReply>) : undefined), () => undefined);
        if (reply) {
          proofs = cm.unblindSender(this.wallet.wallet, reply.sender.map((x) => ({ amount: x.amount, sig: x.sig as never })));
          done = true;
        } else {
          // 2. The key server is gone or silent: ask the mint whether it closed.
          proofs = await cm.recoverSender(this.wallet.wallet).catch(() => []);
          done = proofs.length > 0;
        }
      }
      // 3. Never closed and past expiry: take everything back with the refund key.
      if (!done && expired) {
        const back = await refundChannel(this.wallet.wallet, this.sender(s)).catch(() => undefined);
        if (back) {
          await this.wallet.add(back);
          returned += back.reduce((t, p) => t + p.amount.toNumber(), 0);
        }
        done = true; // refunded, or already spent by a close that left us nothing
      }
      if (!done) continue; // still open on the key server; try again later
      // Sweep our (still locked) change into the wallet, unless the fee would eat all of it.
      const change = proofs.reduce((t, p) => t + p.amount.toNumber(), 0);
      if (change - swapFee(s.params.feePpk, proofs.length) > 0) returned += await this.wallet.receive(getEncodedToken({ mint: s.params.mint, unit: s.params.unit, proofs }), s.senderSk);
      s.state = 'closed';
      closed++;
      await this.save();
    }
    return { closed, returned };
  }
}
