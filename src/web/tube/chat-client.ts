/**
 * A viewer's part in a chat (docs/CHAT.md): buys a pass, goes in with it under a key and a name made for this chat
 * alone, reads and writes. A pass is always paid for with fresh ecash, whatever way the video is paid: that shows the
 * key server nothing of the viewing. What is under way is kept on the device before it is sent, so that an answer that
 * is lost costs nothing: the same is asked again.
 */
import { jsonAtMost } from '../../lib/read-limit.ts';
import { checkTicket, requestTicket, type Ticket } from '../../lib/tickets.ts';
import { CHAT_ANSWER, CHAT_REQUEST, anyNick, chatKey, chatPublic, cleanNick, messageId, padJson, passFor, signAsk, whoIs, type ChatAnswer, type ChatAsk, type ChatMessage, type ChatState, type ChatTerms, type Rule } from '../../lib/tiers.ts';
import type { TakeBack } from '../../lib/viewer-wallet.ts';
import { holdIfFree } from '../../lib/viewing-lock.ts';

export interface ChatStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}
export interface ChatWallet {
  balance: number;
  pay(amount: number): Promise<{ token: string }>;
  takeBack(token: string): Promise<TakeBack>;
}
/** Of one video, on this device. */
interface Kept {
  sk: string;
  nick: string;
  tier?: number;
  pass?: Ticket;
  /** Paid, or about to be; not answered yet. */
  pending?: { tier: number; price: number; token: string; made?: { nonce: string; blind: string }; /** The mint says that its money is gone, and there is no pass yet. */ taken?: true };
}

/** Nothing came back: whether it arrived is not known. */
export class NoAnswer extends Error {}

export class ChatClient {
  readonly messages: ChatMessage[] = [];
  state: ChatState = { slow: 0, from: 0, closed: false };
  private last: number | undefined;
  /** Their clock less ours (ms), once they have told. */
  private skew: number | undefined;
  private lastAt = 0;
  /** The key that has gone in from this page. */
  private inside = '';
  private busy = false;
  private readonly key: string;

  constructor(private readonly o: { contentId: string; keyServer: string; terms: ChatTerms; unit: string; store: ChatStore; wallet?: ChatWallet; /** The code of a moderator. */ code?: string }) {
    this.key = `tube:chat:${o.contentId}`;
  }

  /** What the device holds now: another tab may have written since. */
  private get kept(): Kept | undefined {
    try {
      return (JSON.parse(this.o.store.get(this.key) ?? 'null') as Kept | null) ?? undefined;
    } catch {
      return undefined;
    }
  }
  private set kept(k: Kept | undefined) {
    if (k) this.o.store.set(this.key, JSON.stringify(k));
    else this.o.store.remove(this.key);
  }

  get tier() {
    return this.kept?.tier;
  }
  get nick() {
    return this.kept?.nick;
  }
  get pending() {
    return this.kept?.pending;
  }
  /** Us, as others see it in this chat. */
  get who() {
    return this.kept && whoIs(this.o.contentId, chatPublic(this.kept.sk));
  }
  /** What this tier costs now: the difference, for who has a lower one. */
  price(tier: number) {
    const has = this.kept?.tier;
    return this.o.terms.tiers[tier]!.price - (has !== undefined && has < tier ? this.o.terms.tiers[has]!.price : 0);
  }

  private async post(ask: ChatAsk, sk?: string): Promise<ChatAnswer> {
    // (Their time first, asked for as nobody: what this device's clock says could tell the same device in two chats.)
    if (sk && this.skew === undefined) await this.post({ op: 'look' });
    for (let i = 0; ; i++) {
      const at = (this.lastAt = Math.max(this.lastAt + 1, Date.now() + Math.round(this.skew ?? 0)));
      const body = padJson(sk ? signAsk(this.o.contentId, ask, sk, at) : { ...ask, chat: this.o.contentId }, CHAT_REQUEST);
      let a: ChatAnswer;
      try {
        const res = await fetch(`${this.o.keyServer}/chat/${this.o.contentId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`${res.status}`);
        a = await jsonAtMost<ChatAnswer>(res, CHAT_ANSWER);
      } catch (e) {
        throw new NoAnswer(`the chat does not answer (${(e as Error).message})`);
      }
      if (Number.isFinite(a.now)) this.skew = a.now - Date.now();
      if (i || a.error !== 'the time on this request is wrong') return a;
      this.lastAt = 0; // (our clock is wrong: again, by theirs)
    }
  }
  private need(a: ChatAnswer) {
    if (a.error) throw new Error(a.error);
    if (a.state) this.state = a.state;
    return a;
  }

  /** What is new. A chat that is open to all is read as nobody. */
  async look(): Promise<void> {
    const { terms, code } = this.o;
    if (!terms.open && !code) await this.enter();
    for (let more = true, i = 0; more && i < 30; i++) {
      const a = this.need(await this.post({ op: 'look', ...(this.last !== undefined && { after: this.last }) }, terms.open ? undefined : (code ?? this.kept?.sk)));
      for (const e of a.entries ?? []) {
        const gone = 'gone' in e ? e.gone : undefined;
        const i = this.messages.findIndex((m) => m.id === (gone ?? (e as ChatMessage).id));
        if (i >= 0 && gone === undefined && this.messages[i]!.who !== (e as ChatMessage).who) continue; // (nobody replaces another's)
        if (i >= 0) this.messages.splice(i, 1);
        if (gone === undefined) this.messages.push(e as ChatMessage);
      }
      this.messages.splice(0, this.messages.length - 300);
      more = !!a.more && (a.last ?? 0) > (this.last ?? 0);
      this.last = a.last ?? this.last;
    }
  }

  /** One purchase at a time on this device, in whatever tab. */
  private async alone<T>(what: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('one at a time');
    this.busy = true;
    let release: (() => void) | false | undefined;
    try {
      release = await holdIfFree(`ppk-chat:${this.o.contentId}`);
      if (release === false) throw new Error('a purchase for this chat is under way in another tab');
      return await what();
    } finally {
      this.busy = false;
      if (release) release();
    }
  }

  /** Buy a pass, or a higher one. Only on the viewer's word; `price` is what the viewer was shown. */
  buy(tier: number, price: number, nick?: string): Promise<void> {
    return this.alone(async () => {
      const wallet = this.o.wallet;
      const check = () => {
        if (this.kept?.pending) throw new Error('an earlier purchase is not finished: finish it first');
        if (price !== this.price(tier) || price < 1) throw new Error('the price is another by now');
      };
      check();
      if (!wallet) throw new Error('no wallet');
      if (wallet.balance < price) throw new Error(`your wallet holds ${wallet.balance} ${this.o.unit}`);
      const step = this.kept?.tier !== undefined;
      if (step) await this.enter();
      const { token } = await wallet.pay(price);
      try {
        check(); // (without Web Locks another tab may have bought meanwhile)
        const its: Kept = step ? this.kept! : { sk: chatKey(), nick: cleanNick(nick) || anyNick() };
        const made = step ? undefined : requestTicket(passFor(this.o.contentId, tier, chatPublic(its.sk))).made;
        this.kept = { ...its, pending: { tier, price, token, ...(made && { made }) } };
      } catch (e) {
        await wallet.takeBack(token);
        throw e;
      }
      await this.go();
    });
  }
  /** Go on with what was paid and not answered. Nothing is paid twice. */
  finish(): Promise<void> {
    return this.alone(() => this.go());
  }
  private async go(refused?: string): Promise<void> {
    const k = this.kept;
    const p = k?.pending;
    if (!p) return;
    const ticket = p.made && requestTicket(passFor(this.o.contentId, p.tier, chatPublic(k.sk)), p.made);
    const a = await this.post(ticket ? { op: 'buy', tier: p.tier, blinded: ticket.blinded, token: p.token } : { op: 'upgrade', tier: p.tier, token: p.token }, ticket ? undefined : k.sk);
    if (a.error) {
      // (It says that it has not taken it. Whether that is so, the mint knows.)
      if (a.unpaid && !(await this.back())) throw new Error(`${refused ?? a.error}; but the payment has been taken. It is kept here: try again later`);
      throw new Error(a.error);
    }
    const { pending: _, ...rest } = this.kept!;
    if (ticket) {
      const pass = ticket.open(a.signature ?? '', this.o.terms.tiers[p.tier]!.key);
      if (!pass) throw new Error('the key server sent a pass that is not the one it signed for everybody');
      this.kept = { ...rest, tier: p.tier, pass };
    } else this.kept = { ...rest, tier: a.you?.tier ?? p.tier };
    await this.enter();
  }
  /** The money of an unfinished purchase, if it was not taken: false if it was. What was paid for is then kept, to be asked for again. */
  private async back(): Promise<boolean> {
    const p = this.kept?.pending;
    if (!p || !this.o.wallet) return true;
    const r = await this.o.wallet.takeBack(p.token);
    if ('unsure' in r) throw new Error(`the money could not be taken back yet: ${r.unsure}`);
    if ('spent' in r) return (this.kept = { ...this.kept!, pending: { ...p, taken: true } }), false;
    this.dropPending();
    return true;
  }
  private dropPending() {
    const { pending: _, ...rest } = this.kept!;
    this.kept = rest.tier === undefined ? undefined : rest;
  }
  /** Take the money of an unfinished purchase back; if the key server has it already, the pass it is for. */
  giveUp(): Promise<'back' | 'pass'> {
    return this.alone(async () => {
      if (await this.back()) return 'back';
      await this.go('it could not be taken back');
      return 'pass';
    });
  }
  /** Let go of a purchase that was paid and never answered. */
  dropPurchase(): Promise<void> {
    return this.alone(async () => {
      if (this.kept?.pending?.taken) this.dropPending();
    });
  }

  /** Go in with the pass (once in each page). */
  private async enter() {
    const k = this.kept;
    if (!k?.pass || this.inside === k.sk) return;
    // (A pass is for the tier it was bought for; the server knows of a step up since.)
    for (const [tier, t] of this.o.terms.tiers.entries()) {
      if (tier > k.tier! || !checkTicket(k.pass, t.key, passFor(this.o.contentId, tier, chatPublic(k.sk)))) continue;
      const a = this.need(await this.post({ op: 'join', tier, ...k.pass, nick: k.nick }, k.sk));
      const now = this.kept; // (another tab may have gone on meanwhile)
      if (now?.sk === k.sk) this.kept = { ...now, tier: Math.max(a.you!.tier, now.tier ?? 0), nick: a.you!.nick };
      this.inside = k.sk;
      return;
    }
  }
  /** `code`: as the creator. The id lets the same message be sent again safely. */
  async say(text: string, more: { highlight?: boolean; id?: string; as?: string } = {}): Promise<void> {
    const sk = this.o.code ?? this.kept?.sk;
    if (!sk) throw new Error('this needs a pass');
    if (!this.o.code) await this.enter();
    this.need(await this.post({ op: 'say', id: more.id ?? messageId(), text, ...(more.highlight && { highlight: true as const }), ...(more.as && { nick: more.as }) }, sk));
  }
  async rule(rule: Rule): Promise<ChatAnswer> {
    if (!this.o.code) throw new Error('only a moderator may do this');
    return this.need(await this.post({ op: 'rule', rule }, this.o.code));
  }
  /** Forget it on this device: the pass goes with it. */
  forget() {
    if (this.kept?.pending) throw new Error('finish the purchase first');
    this.kept = undefined;
    this.inside = '';
  }
}
