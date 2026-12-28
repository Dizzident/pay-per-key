/**
 * Whether a viewing may make its first payment for something with a minimum to start (lib/min-buy.ts): at once up to
 * what the viewer has set, else only once they have said yes to that amount, for this viewing. All of it happens on
 * this device before the key server is asked for anything: no request says what the setting is, or that one was asked.
 */
export class StartGate {
  private agreed = 0;
  private agreedChannel = false;
  private waiting?: { amount: number; byChannel: boolean; done: (yes: boolean) => void };

  constructor(
    /** The setting ("Start without asking up to"), and the most this viewing may spend: a minimum above that is asked about too. */
    private readonly limits: () => { auto: number; budget: number },
    /** Show the question; undefined: it is answered. */
    private readonly show: (q: { amount: number; byChannel: boolean } | undefined) => void,
  ) {}

  /** Would this be asked about? */
  asks(amount: number, byChannel = false): boolean {
    const { auto, budget } = this.limits();
    if (byChannel && !this.agreedChannel) return true;
    return !(amount <= this.agreed || (amount <= auto && amount <= budget));
  }

  /** For KeySession (approveStart): true when it may be paid; it waits for the viewer if they have to say so. */
  approve(amount: number, byChannel = false): Promise<boolean> {
    if (!this.asks(amount, byChannel)) return Promise.resolve(true);
    this.waiting?.done(false);
    return new Promise((done) => {
      this.waiting = { amount, byChannel, done };
      this.show({ amount, byChannel });
    });
  }

  /** The viewer's yes to exactly this. */
  yes(amount: number, byChannel = false) {
    this.agreed = Math.max(this.agreed, amount);
    this.agreedChannel ||= byChannel;
    this.show(undefined);
    const w = this.waiting;
    if (!w) return;
    this.waiting = undefined;
    if (this.asks(w.amount, w.byChannel)) return void this.approve(w.amount, w.byChannel).then(w.done);
    w.done(true);
  }

  /** The viewer has left: whatever waits is not paid. */
  close() {
    this.waiting?.done(false);
    this.waiting = undefined;
  }
}
