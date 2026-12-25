/**
 * The discovery pages of ppk·tube (GAPS D3): recommendations made in the
 * browser ("For you"), curators' lists, and search on this device.
 *
 * What each part tells a server:
 *  - For you, Curators, a list's page, and filling the search index all send
 *    the same requests for every viewer (discovery.ts, gatherCandidates): a
 *    relay learns that someone opened one of them, when, and from which
 *    address; not what they watched, follow or search for.
 *  - Search runs on the cached index; a query goes to relays (NIP-50) only
 *    if the viewer asks, once or always.
 *  - With "Search the whole index" on (full-search.ts), search runs on the
 *    index downloaded to this device, and a search makes no request that
 *    depends on its words: results' previews are not fetched by themselves (a
 *    mirror would see which videos the words found), and "Send searches to
 *    relays too" is set aside.
 *  - Following a list, the watch history and the choices below stay in this
 *    browser (local-state.ts). Nothing reports views or clicks.
 *  - Crediting a curator (off by default) tells the creator's key server,
 *    with each key bought, which curator's list led here.
 *
 * The app passes in its own helpers (DiscoverContext), so this module keeps
 * its logic out of app.ts.
 */
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../../lib/iso.ts';
import { KIND, parseProfile, parseVideo, pubkeyOf, type NostrEvent, type RelayPool, type VideoInfo } from '../../tube/nostr.ts';
import { gatherCandidates, recommend, popularity, type Candidates, type Recommendation } from '../../tube/discovery.ts';
import { curationTemplate, curatorCommission, type CuratedList } from '../../tube/curation.ts';
import { LocalIndex, type StoredIndex } from '../../tube/search-index.ts';
import { asIdentity } from '../../tube/identity.ts';
import type { EngineHit, FullSearch } from './full-search.ts';
import { judgeVideo, type CommissionTerms, type SitePolicy } from '../../tube/site.ts';
import { LocalState } from './local-state.ts';
import { powFor, progressText, signWithWork } from './pow-client.ts';
import { postTooLarge } from '../../tube/nostr-ohttp.ts';
import { Drafts, KEPT_TEXT, askBeforeClosing, postOutcome, waitingText } from './post-status.ts';

/** A list not sent (the viewer left its page before the relay's poll, or a relay refused it): offered again there only. */
type ListDraft = { title: string; description: string; videos: string[] };
const listDrafts = new Drafts<ListDraft>();

type Child = Node | string | number | null | undefined | false;
type H = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, unknown>, ...children: (Child | Child[])[]) => HTMLElementTagNameMap[K];
export type Entry = { v: VideoInfo; seenOn: string[] };
/** How a card is drawn: `preview: false`, without fetching its picture; `by`, the creator's name where no profile is known; `where`, in place of the relays it was seen on. */
export interface CardOptions {
  preview?: boolean;
  by?: string;
  where?: string;
}

export interface DiscoverContext {
  h: H;
  show: (...c: Child[]) => void;
  card: (e: Entry, compact?: boolean, o?: CardOptions) => HTMLElement;
  relayErrors: (errors: Map<string, string>) => Node | null;
  pool: () => RelayPool;
  enabledRelays: () => string[];
  relayName: (url: string) => string;
  /** Creators the viewer subscribes to (kept in this browser). */
  subs: Set<string>;
  site: SitePolicy;
  /** Give the app the videos and profiles fetched (its caches for the watch page and names). */
  remember: (entries: Entry[], profiles: NostrEvent[]) => void;
  nameOf: (pubkey: string) => string;
  /** NIP-50 search on the relays: sends the query. */
  relaySearch: (q: string) => Promise<{ list: Entry[]; errors: Map<string, string> }>;
  /** The downloaded index (full-search.ts), if the viewer turned it on. */
  full?: Pick<FullSearch, 'search' | 'on'>;
}

/** Referral terms for a viewing: the site's (as before) or, if the viewer chose, the curator's whose list led here. */
export interface Referral extends CommissionTerms {
  /** Who is credited: the site's or the curator's Nostr pubkey. */
  pubkey: string;
  /** Their name, for the page. */
  to: string;
}

/** How long fetched candidates are reused before asking relays again. */
const FRESH_MS = 60_000;
/** The search index covers the relays' listing if it was complete this recently. */
const INDEX_FRESH_MS = 10 * 60_000;

export function discovery(ctx: DiscoverContext) {
  const { h } = ctx;
  const state = new LocalState(localStorage);
  const index = LocalIndex.fromJSON(state.loadIndex<StoredIndex>());
  const pins = { get: (k: string) => localStorage.getItem(`tube:id:${k}`), set: (k: string, v: string) => localStorage.setItem(`tube:id:${k}`, v) };
  let cands: (Candidates & { at: number }) | undefined;
  /** Videos found in the downloaded index this session, by address (for the watch page, if no relay has them). */
  const foundInIndex = new Map<string, Entry>();
  /** Lists seen this session, by address (to credit a curator on the watch page). */
  const listsSeen = new Map<string, CuratedList>();

  /** The fixed, viewer-independent fetch (discovery.ts), filtered by this site's rules. */
  async function candidates(force = false): Promise<Candidates & { at: number }> {
    if (cands && !force && Date.now() - cands.at < FRESH_MS) return cands;
    const c = await gatherCandidates(ctx.pool(), { pins });
    const videos = c.videos.filter((v) => judgeVideo(ctx.site, asIdentity(v, c.identityOf(v.pubkey))).ok);
    cands = { ...c, videos, at: Date.now() };
    for (const l of c.lists) listsSeen.set(l.address, l);
    ctx.remember(
      videos.map((v) => ({ v, seenOn: c.seenOn.get(v.event.id) ?? [] })),
      c.profiles,
    );
    for (const ev of c.profiles) if (ev.kind === KIND.profile) index.setName(ev.pubkey, parseProfile(ev)?.name ?? '');
    index.add(videos, { complete: c.complete });
    state.saveIndex(index.toJSON());
    return cands;
  }

  const entry = (v: VideoInfo): Entry => ({ v, seenOn: cands?.seenOn.get(v.event.id) ?? [] });

  /** A card that opens the video "through" a list, so the watch page knows which curator to credit (if the viewer chose to). */
  function cardVia(v: VideoInfo, list?: CuratedList) {
    const c = ctx.card(entry(v));
    if (list) c.setAttribute('href', `${c.getAttribute('href')}/${encodeURIComponent(list.address)}`);
    return c;
  }

  function signals(c: Candidates) {
    return { subs: ctx.subs, lists: state.followedLists, history: state.history(), identityOf: c.identityOf };
  }

  const toggle = (label: string, on: boolean, set: (on: boolean) => void, note: string) => {
    const box = h('input', { type: 'checkbox', checked: on }) as HTMLInputElement;
    box.onchange = () => set(box.checked);
    return h('label', { class: 'small', style: 'display:block;margin:6px 0' }, box, ` ${label} `, h('span', { class: 'muted' }, note));
  };

  /** Everything the viewer controls about what discovery keeps and sends. */
  function privacyPanel(refresh: () => void) {
    const kept = state.history().length;
    const forget = h('button', { class: 'secondary small', disabled: !kept }, `Forget my history (${kept})`);
    forget.onclick = () => (state.forgetHistory(), refresh());
    const forgetIndex = h('button', { class: 'secondary small' }, `Forget cached listings (${index.size})`);
    forgetIndex.onclick = () => {
      state.forgetIndex();
      location.reload();
    };
    return h(
      'details',
      { class: 'panel' },
      h('summary', {}, 'What this page knows, and what it sends'),
      h('p', { class: 'small' }, 'Recommendations are worked out in this browser. Relays are asked for the same things whoever you are: every video, every curator list and every seeding offer, then the videos those public lists name. They see that someone opened this page, when, and from which address; not what you watched, follow or like. No view counts or clicks are reported to anyone.'),
      toggle('Keep a watch history on this device', state.keepHistory, (on) => (state.setKeepHistory(on), refresh()), '(off by default; kept only here, never sent; turning it off forgets it)'),
      h('div', {}, forget, ' ', forgetIndex),
      toggle('Send searches to relays too', state.searchRelays, (on) => (state.searchRelays = on), `(off: search uses the listings cached here; on: relays see what you search for${ctx.full?.on ? '. Set aside while “Search the whole index” is on, in Network & wallet: no search is then sent anywhere' : ''})`),
      toggle('Credit curators whose lists I watch from', state.creditCurators, (on) => (state.creditCurators = on), '(off: the site is credited as before; on: the creator’s key server learns which curator’s list led you to the video)'),
    );
  }

  function recCard(r: Recommendation) {
    return h('div', {}, cardVia(r.v, r.via), r.reasons.length ? h('div', { class: 'muted small', style: 'margin-top:4px' }, r.reasons.join(' · ')) : null);
  }

  async function forYou() {
    ctx.show(h('p', { class: 'muted' }, 'Asking relays for everything (the same request for everyone)…'));
    const c = await candidates();
    const recs = recommend(c, signals(c));
    const s = signals(c);
    const hasSignals = s.subs.size || s.lists.size || s.history.length;
    ctx.show(
      h('h1', {}, 'For you'),
      h(
        'p',
        { class: 'muted small' },
        hasSignals
          ? `Ranked in this browser from ${[s.subs.size ? `${s.subs.size} subscription${s.subs.size === 1 ? '' : 's'}` : '', s.lists.size ? `${s.lists.size} followed list${s.lists.size === 1 ? '' : 's'}` : '', s.history.length ? `${s.history.length} videos watched here` : ''].filter(Boolean).join(', ')}, and public popularity (seeders selling a video, curators listing it). Videos you watched here are left out.`
          : 'Nothing to go on yet, so this is public popularity (seeders selling a video, curators listing it) and freshness: the same page for everyone. Subscribe to creators, follow curators’ lists, or keep a history on this device, and it becomes yours, without anyone else learning it.',
        ' ',
        h('a', { href: '#/lists' }, 'Curators’ lists'),
      ),
      privacyPanel(() => void forYou()),
      recs.length ? h('div', { class: 'grid' }, recs.map(recCard)) : h('p', { class: 'muted' }, 'No videos found on the selected relays.'),
    );
  }

  function listRow(l: CuratedList, followed: boolean, carried: number) {
    const btn = h('button', { class: followed ? 'subscribe on' : 'subscribe' }, followed ? 'Following' : 'Follow');
    btn.onclick = () => {
      state.setFollowList(l.address, !followed);
      void lists();
    };
    return h(
      'div',
      { class: 'channel-row', style: 'display:flex;gap:12px;align-items:center;margin:10px 0' },
      h(
        'div',
        { style: 'flex:1' },
        h('a', { href: `#/list/${encodeURIComponent(l.address)}` }, h('strong', {}, l.title)),
        h('span', { class: 'muted small' }, ` by ${ctx.nameOf(l.curator)} · ${carried} video${carried === 1 ? '' : 's'} here${l.commission ? ` · asks ${l.commission}% commission where creators allow it` : ''}`),
        l.description ? h('div', { class: 'small' }, l.description) : null,
      ),
      btn,
    );
  }

  async function lists() {
    ctx.show(h('p', { class: 'muted' }, 'Asking relays for every list (the same request for everyone)…'));
    const c = await candidates();
    const carried = new Set(c.videos.map((v) => v.address));
    const followed = state.followedLists;
    const shown = c.lists
      .map((l) => ({ l, n: l.videos.filter((a) => carried.has(a)).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => Number(followed.has(b.l.address)) - Number(followed.has(a.l.address)) || b.n - a.n || b.l.createdAt - a.l.createdAt);
    ctx.show(
      h('h1', {}, 'Curators’ lists'),
      h(
        'p',
        { class: 'muted small' },
        'Anyone can publish a list of videos (a NIP-51 video curation set). Follow the curators whose taste you trust: their lists feed your recommendations. Which lists you follow is kept in this browser; relays are asked for every list, so they cannot tell which ones you read.',
      ),
      shown.length ? h('div', {}, shown.map((x) => listRow(x.l, followed.has(x.l.address), x.n))) : h('p', { class: 'muted' }, 'No lists name a video this site carries yet.'),
      myList(c),
    );
  }

  async function list(address: string) {
    const c = await candidates();
    const l = c.lists.find((x) => x.address === address);
    if (!l) return ctx.show(h('p', { class: 'warn' }, 'This list was not found on the selected relays.'));
    const byAddress = new Map(c.videos.map((v) => [v.address, v]));
    const vids = l.videos.map((a) => byAddress.get(a)).filter((v): v is VideoInfo => !!v);
    const pop = popularity(c);
    const followed = state.followedLists.has(l.address);
    ctx.show(
      h('h1', {}, l.title),
      h('p', { class: 'muted small' }, `A list by ${ctx.nameOf(l.curator)}. ${l.description}`),
      listRow(l, followed, vids.length),
      h('div', { class: 'grid' }, vids.map((v) => recCard({ v, score: 0, reasons: [], via: l, popularity: pop.get(v.address) ?? { seeders: 0, lists: 0 } }))),
      l.videos.length > vids.length ? h('p', { class: 'muted small' }, `${l.videos.length - vids.length} more on this list are not carried by ${ctx.site.name} or not on these relays.`) : null,
    );
  }

  /** Publish your own list, signed by a key kept for lists only (not the comment key, so the two are not linked). */
  function myList(c: Candidates) {
    const sk = state.curatorKey(() => bytesToHex(generateSecretKey()));
    const mine = c.lists.find((l) => l.curator === pubkeyOf(sk) && l.d === 'picks');
    const kept = listDrafts.get('picks');
    const title = h('input', { value: kept?.title ?? mine?.title ?? '', placeholder: 'Title of your list' }) as HTMLInputElement;
    const desc = h('input', { value: kept?.description ?? mine?.description ?? '', placeholder: 'What it is about' }) as HTMLInputElement;
    const picked = new Set(kept?.videos ?? mine?.videos ?? []);
    const boxes = c.videos
      .slice()
      .sort((a, b) => b.publishedAt - a.publishedAt)
      .map((v) => {
        const b = h('input', { type: 'checkbox', checked: picked.has(v.address) }) as HTMLInputElement;
        b.onchange = () => (b.checked ? picked.add(v.address) : picked.delete(v.address));
        return h('label', { class: 'small', style: 'display:block' }, b, ` ${v.title} `, h('span', { class: 'muted' }, `· ${ctx.nameOf(v.pubkey)}`));
      });
    const result = h('div', { class: 'muted small' }, kept ? KEPT_TEXT : '');
    const publish = h('button', {}, mine ? 'Update my list' : 'Publish my list');
    publish.onclick = async () => {
      if (!title.value.trim() || !picked.size) return void (result.textContent = 'Give it a title and pick at least one video.');
      publish.disabled = true;
      const page = ctx.pool().pageToken();
      const draft: ListDraft = { title: title.value.trim(), description: desc.value.trim(), videos: [...picked] };
      const template = curationTemplate({ d: 'picks', ...draft });
      // Every post and read to a relay is one size (review-dec F3): a list too long for it is caught here, before mining (review-dec2).
      const tooLarge = postTooLarge(template, ctx.enabledRelays());
      if (tooLarge) {
        publish.disabled = false;
        return void (result.textContent = `This list is ${tooLarge}. Pick fewer videos, or shorten the description.`);
      }
      const ev = await signWithWork(template, sk, await powFor(KIND.videoCuration, ctx.enabledRelays()), (p) => (result.textContent = progressText(p)));
      // It waits for the page's next request to each relay; leaving first, it is not sent, and kept for this page (review-dec4 2).
      result.textContent = waitingText(ctx.enabledRelays().length);
      const out = postOutcome(await askBeforeClosing(ctx.pool().publish(ev, undefined, page)), ctx.relayName);
      publish.disabled = false;
      if (!out.sent) return void (listDrafts.keep('picks', draft), (result.textContent = `${out.text}. ${KEPT_TEXT}`));
      listDrafts.drop('picks');
      result.textContent = out.text;
      cands = undefined;
    };
    return h(
      'details',
      { class: 'panel' },
      h('summary', {}, mine ? 'Your list' : 'Make your own list'),
      h('p', { class: 'small muted' }, 'Your list is public: anyone can read and follow it. It is signed with a key kept in this browser for lists only, not the one your comments use, so the two are not linked. It carries proof of work, which is what lets it count towards a video’s popularity.'),
      title,
      desc,
      h('div', { style: 'max-height:240px;overflow:auto;margin:8px 0' }, boxes),
      publish,
      result,
    );
  }

  /**
   * Results drawn without their previews: each picture is asked of a mirror
   * by its hash, so together they would show it which videos the words found.
   */
  function withoutPreviews(entries: Entry[], options: (e: Entry) => CardOptions = () => ({})) {
    const box = h('div', {});
    const draw = (preview: boolean) => {
      const show = h('button', { class: 'secondary small', id: 'show-previews' }, 'Show previews');
      show.onclick = () => draw(true);
      box.replaceChildren(
        ...(preview ? [] : [h('p', { class: 'muted small' }, show, ' (not fetched by themselves: the mirrors would see which videos your words found, and could guess the words)')]),
        h('div', { class: 'grid' }, entries.map((e) => ctx.card(e, false, { ...options(e), preview }))),
      );
    };
    draw(false);
    return box;
  }

  /**
   * The page of a search over the downloaded index. Neither it nor the search
   * asks anyone anything. (The app's own poll of the Nostr relays goes on as
   * on every page, the same whatever the page is: nostr-ohttp.ts, newPage.)
   */
  function indexPage(q: string, hits: EngineHit[], from: { by: string; event: NostrEvent }) {
    const names = new Map(hits.map((x) => [x.e.pubkey, x.n]));
    const entries = hits
      .map((x) => parseVideo(x.e))
      .filter((v): v is VideoInfo => !!v)
      .map(entry)
      .filter((e) => judgeVideo(ctx.site, e.v).ok);
    for (const e of entries) foundInIndex.set(e.v.address, e);
    // Listings cached here since the index was made: found here too, without asking anyone.
    const have = new Set(hits.map((x) => parseVideo(x.e)?.address));
    const newer = index
      .search(q)
      .map((x) => entry(x.v))
      .filter((e) => !have.has(e.v.address) && e.v.event.created_at > from.event.created_at && judgeVideo(ctx.site, e.v).ok);
    const docs = Number(from.event.tags.find((t) => t[0] === 'docs')?.[1] ?? 0);
    ctx.show(
      h('h1', {}, `Results for “${q}”`),
      h(
        'p',
        { class: 'muted small', id: 'searched' },
        `Searched ${docs.toLocaleString('en')} videos in the index of ${from.by}, made ${new Date(from.event.created_at * 1000).toLocaleString()}, on this device. Your words were not sent anywhere, and nothing sent depends on them. `,
        h('a', { href: '#/network' }, 'About this index'),
      ),
      entries.length ? withoutPreviews(entries, (e) => ({ by: names.get(e.v.pubkey), where: 'in the downloaded index' })) : h('p', { class: 'muted' }, 'Nothing matched in the index.'),
      newer.length ? h('div', {}, h('h3', {}, 'Newer than the index, from the listings cached here'), withoutPreviews(newer)) : null,
    );
  }

  async function search(q: string) {
    ctx.show(h('p', { class: 'muted' }, 'Searching on this device…'));
    const at = globalThis.location?.hash;
    const full = await ctx.full?.search(q);
    if (globalThis.location?.hash !== at) return; // (the viewer moved on meanwhile)
    if (full && 'hits' in full) return indexPage(q, full.hits, full.from);
    // On, but with no index to search: the cached listings, and still nothing sent that depends on the words.
    const quiet = !!full;
    // Fill the index with the same request everyone sends; the query itself stays here.
    if (!index.covers(INDEX_FRESH_MS)) await candidates(true).catch(() => undefined);
    const hits = index.search(q);
    const entries = hits.map((x) => entry(x.v)).filter((e) => judgeVideo(ctx.site, e.v).ok);
    const extra = h('div', {});
    const askRelays = async () => {
      extra.replaceChildren(h('p', { class: 'muted' }, `Asking relays for “${q}”…`));
      const { list, errors } = await ctx.relaySearch(q);
      const have = new Set(entries.map((e) => e.v.address));
      const more = list.filter((e) => !have.has(e.v.address));
      index.add(more.map((e) => e.v));
      state.saveIndex(index.toJSON());
      extra.replaceChildren(h('h3', {}, `From relays (they saw “${q}”)`), ctx.relayErrors(errors) ?? '', more.length ? h('div', { class: 'grid' }, more.map((e) => ctx.card(e))) : h('p', { class: 'muted' }, 'Nothing more.'));
    };
    const ask = h('button', { class: 'secondary' }, 'Also ask the relays');
    ask.onclick = () => void askRelays();
    ctx.show(
      h('h1', {}, `Results for “${q}”`),
      full ? h('p', { class: 'warn small', id: 'fallback' }, full.why, ' ', h('a', { href: '#/network' }, 'Network & wallet')) : null,
      h(
        'p',
        { class: 'muted small' },
        `Searched ${index.size} video${index.size === 1 ? '' : 's'} cached in this browser${index.covers(INDEX_FRESH_MS) ? ', a complete listing of what the relays carry under pay-per-key' : ' (the relays may carry more than these)'}. Your query was not sent anywhere. `,
        state.searchRelays && !quiet ? '' : ask,
        state.searchRelays && !quiet ? '' : h('span', { class: 'muted' }, ' (they will see what you searched for)'),
      ),
      entries.length ? (quiet ? withoutPreviews(entries) : h('div', { class: 'grid' }, entries.map((e) => ctx.card(e)))) : h('p', { class: 'muted' }, 'Nothing matched on this device.'),
      extra,
    );
    if (state.searchRelays && !quiet) await askRelays();
  }

  return {
    forYou,
    lists,
    list,
    search,
    /** A video found in the downloaded index, for a watch page no relay has it for. */
    fromIndex: (address: string) => foundInIndex.get(address),
    /** Add listings the app fetched anyway (home, topics, channels) to the local search index. */
    indexVideos(entries: Entry[]) {
      index.add(entries.map((e) => e.v));
      state.saveIndex(index.toJSON());
    },
    /** A video was opened: remembered only if the viewer keeps a history. */
    watched(v: VideoInfo) {
      state.recordWatch(v);
    },
    /**
     * Who to credit for this viewing. The site, as before, unless the viewer
     * chose to credit curators and came through a list (the last part of the
     * watch link, which stays in the browser) whose curator the creator allows.
     */
    referral(v: VideoInfo, siteTerms: CommissionTerms): Referral {
      const siteRef = { ...siteTerms, pubkey: ctx.site.pubkey, to: ctx.site.name };
      const via = decodeURIComponent(location.hash.split('/')[4] ?? '');
      const l = via ? listsSeen.get(via) : undefined;
      if (!l || !state.creditCurators) return siteRef;
      const t = curatorCommission(l, v);
      return t.percent > 0 ? { ...t, pubkey: l.curator, to: `${ctx.nameOf(l.curator)} (curator of “${l.title}”)` } : siteRef;
    },
  };
}
