/** The chat beside a video or a stream (docs/CHAT.md). Everything others wrote goes on the page as text, never as HTML. */
import type { Manifest } from '../../lib/manifest.ts';
import { MAX_NICK, anyNick, chatPublic, cleanNick, may, messageId, type ChatAnswer, type ChatMessage, type Rule } from '../../lib/tiers.ts';
import { ChatClient, NoAnswer, type ChatWallet } from './chat-client.ts';

const POLL_MS = 4000;
const NICK = 'tube:chat-nick';

type Kid = string | Node | false | undefined;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k): k is string | Node => !!k)); // (a string becomes a text node)
  return e;
}

/** Draws the chat into `box`, and asks nothing of anybody before the viewer opens it. Returns how to stop. */
export function mountChat(box: HTMLElement, m: Manifest, o: { wallet: () => ChatWallet | undefined; creator: string; live: boolean; paid: () => void }): () => void {
  const terms = m.chat!;
  const store = { get: (k: string) => localStorage.getItem(k), set: (k: string, v: string) => localStorage.setItem(k, v), remove: (k: string) => localStorage.removeItem(k) };
  const codeAt = `tube:chat-code:${m.creator}`;
  const make = () => new ChatClient({ contentId: m.contentId, keyServer: m.keyServer, terms, unit: m.unit, store, get wallet() { return o.wallet(); }, code: store.get(codeAt) ?? undefined });
  let chat = make();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const note = el('div', { className: 'small chat-note' });
  const tell = (text: string, bad = false) => ((note.textContent = text), note.classList.toggle('bad', bad));
  const list = el('ul', { className: 'chat-list' });
  const below = el('div', { className: 'chat-below' });
  const show = el('button', { className: 'chat-open' }, 'Open the chat');
  const rights = (t: (typeof terms.tiers)[number]) => [may(t, 'post') ? 'write' : 'read', may(t, 'highlight') && 'highlighted messages', may(t, 'fast') && 'no slow mode'].filter(Boolean).join(', ');
  const offer = terms.tiers.map((t) => `${t.name}: ${t.price} ${m.unit}`).join(' · ');
  box.replaceChildren(el('h3', {}, 'Chat'), el('p', { className: 'muted small' }, `${terms.open ? 'Free to read' : 'For holders of a pass'}. ${offer}.`), show);

  const did = async (what: () => Promise<unknown>, done = '') => {
    try {
      await what();
      tell(done);
      return true;
    } catch (e) {
      tell(e instanceof NoAnswer && chat.pending ? `${e.message}. Your payment is kept here: press "Finish my purchase".` : (e as Error).message, true);
      return false;
    }
  };

  const rule = (r: Rule, done: string) => void did(async () => void drawRules(await chat.rule(r)), done).then(poll);
  function row(x: ChatMessage) {
    const mod = !!store.get(codeAt);
    const own = !x.tier ? mod : x.who === mine;
    const small = (text: string, act: () => void) => el('button', { className: 'secondary small', onclick: act }, text);
    return el(
      'li',
      { className: `${x.highlight ? 'highlight' : ''}${x.tier ? '' : ' creator'}` },
      el('strong', {}, x.nick),
      el('span', { className: 'chat-tier small' }, x.tier ?? 'creator'),
      // (Names are free to choose: this tells two of the same name apart.)
      !!x.tier && el('span', { className: 'muted small' }, `#${x.who.slice(0, 4)}`),
      !!own && el('span', { className: 'muted small' }, ' (you)'),
      el('span', { className: 'chat-text' }, x.text),
      mod && el('span', { className: 'chat-mod' }, small('Delete', () => rule({ act: 'delete', id: x.id }, 'Deleted.')), !!x.tier && small('Mute 10 min', () => rule({ act: 'mute', who: x.who, minutes: 10 }, `${x.nick} is muted for 10 minutes.`)), !!x.tier && small('Ban', () => rule({ act: 'ban', who: x.who }, `${x.nick} is banned.`))),
    );
  }
  let mine = '';
  let gave = '';
  function drawList() {
    const end = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.replaceChildren(...(chat.messages.length ? chat.messages.map(row) : [el('li', { className: 'muted small' }, 'No messages yet.')]));
    if (end) list.scrollTop = list.scrollHeight;
  }

  let drawn = '';
  function drawBelow(force = false) {
    const code = store.get(codeAt);
    const now = JSON.stringify([chat.tier, !!chat.pending, !!chat.pending?.taken, chat.state, !!code]);
    if (!force && now === drawn) return; // (nothing that somebody is typing in is taken away)
    drawn = now;
    const has = chat.tier === undefined ? undefined : terms.tiers[chat.tier];
    const kids: Kid[] = [];
    if (chat.pending) {
      const { price, taken } = chat.pending;
      kids.push(el('button', { onclick: () => void did(() => chat.finish(), 'You are in.').then(after) }, `Finish my purchase (${price} ${m.unit} already paid)`), el('button', { className: 'secondary', onclick: () => void did(() => chat.giveUp().then((got) => void (gave = got === 'pass' ? 'The payment had arrived: you are in.' : 'Taken back.'))).then((ok) => (ok && tell(gave), after())) }, 'Take the money back'));
      if (taken) kids.push(el('button', { className: 'secondary', onclick: () => confirmed(`Let go of this purchase: the ${price} ${m.unit} are lost`, () => void did(() => chat.dropPurchase()).then(after)) }, 'Let go of it'));
    } else {
      if (code || may(has, 'post')) kids.push(writing(!!code, may(has, 'highlight')));
      if (!code && !chat.state.closed) kids.push(shop());
      if (has) kids.push(el('p', { className: 'muted small' }, `You are ${chat.nick} (${has.name}). `, el('button', { className: 'secondary small', onclick: () => confirmed('Forget it: the pass is lost', () => (chat.forget(), after())) }, 'Forget this pass')));
    }
    if (chat.state.closed) kids.unshift(el('p', { className: 'muted small' }, 'This chat is closed.'));
    else if (chat.state.from) kids.unshift(el('p', { className: 'muted small' }, `Only "${terms.tiers[chat.state.from]?.name}" and above may write for now.`));
    if (code) kids.push(rules);
    else kids.push(codeForm());
    below.replaceChildren(...kids.filter((k): k is string | Node => !!k));
    if (code) void did(async () => drawRules(await chat.rule({ act: 'show' })));
  }
  const after = () => (o.paid(), drawBelow(true), poll());

  /** A second press, for what cannot be undone. (No browser dialog.) */
  let sure = '';
  function confirmed(text: string, act: () => void) {
    if (sure !== text) return (sure = text), tell(`${text}? Press again to confirm.`, true);
    sure = '';
    act();
  }

  function writing(asCreator: boolean, mayHighlight: boolean) {
    const text = el('input', { type: 'text', maxLength: 500, placeholder: asCreator ? 'Write as the creator' : 'Write a message', className: 'chat-input' });
    const mark = el('input', { type: 'checkbox' });
    let id = messageId();
    const send = el('button', { type: 'submit' }, 'Send');
    const form = el('form', { className: 'chat-form' }, text, mayHighlight && el('label', { className: 'small' }, mark, ' highlight'), send);
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!text.value.trim()) return;
      send.disabled = true;
      void did(() => chat.say(text.value, { highlight: mark.checked, id, ...(asCreator && { as: cleanNick(o.creator) }) })).then((ok) => {
        send.disabled = false;
        if (!ok) return; // (kept, with its id: sent again, it is not there twice)
        id = messageId();
        text.value = '';
        mark.checked = false;
        poll();
      });
    };
    return form;
  }

  function shop() {
    const name = el('input', { type: 'text', maxLength: MAX_NICK, value: store.get(NICK) ?? anyNick(), className: 'chat-nick', ariaLabel: 'Your name in this chat' });
    const keep = el('input', { type: 'checkbox', checked: store.get(NICK) !== null });
    const first = chat.tier === undefined;
    const keepName = () => (keep.checked ? store.set(NICK, cleanNick(name.value)) : store.remove(NICK));
    keep.onchange = name.onchange = keepName;
    const buttons = terms.tiers.flatMap((t, i) => {
      if (!first && i <= chat.tier!) return [];
      const price = chat.price(i);
      const b = el('button', { className: 'chat-buy' }, `${t.name}: pay ${price} ${m.unit}${first ? '' : ' more'}`);
      const buy = () => {
        b.disabled = true;
        void did(() => chat.buy(i, price, name.value)).then((ok) => (ok && tell(`You are in as ${chat.nick}.`), after()));
      };
      b.onclick = buy;
      return [el('div', {}, b, el('span', { className: 'muted small' }, ` ${rights(t)}`))];
    });
    if (!buttons.length) return undefined;
    return el(
      'div',
      { className: 'chat-shop' },
      ...(first ? [el('label', { className: 'small' }, 'Name: ', name), el('label', { className: 'small' }, keep, ' use this name in other chats too (whoever reads both can then see that it is you)')] : []),
      ...buttons,
      el('p', { className: 'muted small' }, `For this ${o.live ? 'stream' : 'video'} only, not paid back, and on top of your limit for the video. The pass is kept on this device. Nobody can tell from it who paid, but all you write here is under one name.`),
    );
  }

  const rules = el('div', { className: 'chat-rules' });
  function drawRules(a: ChatAnswer) {
    if (!a.state) return;
    const num = (value: number, max: number) => el('input', { type: 'number', min: '0', max: String(max), value: String(value) });
    const slow = num(a.state.slow, 86_400);
    const from = el('select', {}, ...terms.tiers.map((t, i) => el('option', { value: String(i), selected: i === a.state!.from }, t.name)));
    const words = el('input', { type: 'text', value: (a.words ?? []).join(', '), placeholder: 'words, with commas between' });
    slow.onchange = () => rule({ act: 'slow', seconds: Math.max(0, Math.round(Number(slow.value) || 0)) }, 'Saved.');
    from.onchange = () => rule({ act: 'from', tier: Number(from.value) }, 'Saved.');
    words.onchange = () => rule({ act: 'words', words: words.value.split(',') }, 'Saved.');
    rules.replaceChildren(
      el('strong', {}, 'You moderate this chat'),
      el('label', {}, 'Seconds between messages ', slow),
      el('label', {}, 'May write: from ', from),
      el('label', {}, 'Not allowed ', words),
      el('button', { className: 'secondary small', onclick: () => rule({ act: a.state!.closed ? 'open' : 'close' }, 'Saved.') }, a.state.closed ? 'Open the chat' : 'Close the chat'),
      ...(a.banned ?? []).map((b) => el('button', { className: 'secondary small', onclick: () => rule({ act: 'unban', who: b.who }, 'Allowed again.') }, `Allow ${b.nick} again`)),
      el('button', { className: 'secondary small', onclick: () => (store.remove(codeAt), (chat = make()), drawBelow(true), drawList()) }, 'Stop moderating here'),
    );
  }
  function codeForm() {
    const code = el('input', { type: 'password', placeholder: 'moderator code', autocomplete: 'off' });
    const go = el('button', { className: 'secondary small' }, 'Use');
    go.onclick = () => {
      let c = code.value.trim();
      try {
        chatPublic(c);
      } catch {
        c = '';
      }
      if (!c) return tell('That is no moderator code.', true);
      store.set(codeAt, c);
      chat = make();
      void did(() => chat.rule({ act: 'show' }), 'You moderate this chat.').then((ok) => {
        if (!ok) (store.remove(codeAt), (chat = make()));
        drawBelow(true);
        poll();
      });
    };
    return el('details', { className: 'small muted' }, el('summary', {}, 'I am the creator'), code, go);
  }

  let asking = false;
  let failed = false;
  async function look() {
    if (asking || stopped || document.hidden) return;
    // (A chat for holders of a pass is not asked for by anybody else.)
    if (!terms.open && chat.tier === undefined && !store.get(codeAt)) return drawBelow();
    asking = true;
    try {
      await chat.look();
      if (failed) tell('');
      failed = false;
    } catch (e) {
      failed = true;
      tell((e as Error).message, true);
    } finally {
      asking = false;
    }
    mine = chat.who ?? '';
    drawList();
    drawBelow();
  }
  function poll() {
    clearTimeout(timer);
    if (!stopped) void look().finally(() => (clearTimeout(timer), stopped || (timer = setTimeout(poll, POLL_MS))));
  }
  show.onclick = () => {
    show.remove();
    box.append(list, note, below);
    poll();
  };
  return () => ((stopped = true), clearTimeout(timer));
}
