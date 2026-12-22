import Hls from 'hls.js';
import { hlsMaster, hlsPlaylist, levelCount, verifyManifest, type SignedManifest } from '../lib/manifest.ts';
import { ViewerWallet, type ProofStore } from '../lib/viewer-wallet.ts';
import type { CatalogEntry } from '../lib/packager.ts';
import { KeySession, type SessionEvent } from './session.ts';
import { payingLoader } from './paying-loader.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const status = $('status');
const strip = $('strip');
const log = $('log');

let wallet: ViewerWallet | undefined;
let session: KeySession | undefined;
let hls: Hls | undefined;
let playlists: string[] = []; // blob: URLs of the current video's playlists

const localStore = (key: string): ProofStore => ({
  load: async () => localStorage.getItem(key),
  save: async (data) => localStorage.setItem(key, data),
  // Read at once, so a write merges with what other tabs wrote (ProofStore).
  read: () => localStorage.getItem(key),
});

function setStatus(text: string, bad = false) {
  status.textContent = text;
  status.classList.toggle('bad', bad);
}

function addLog(text: string, cls: '' | 'ok' | 'bad' = '') {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (cls) li.className = cls;
  log.prepend(li);
}

function refreshLedger() {
  $('balance').textContent = wallet ? String(wallet.balance) : '–';
  $('keys').textContent = String(session?.keys.size ?? 0);
  $('spent').textContent = `${session?.spent ?? 0} sat`;
  $('cost').textContent = `${session?.cost ?? 0} sat`;
  $('unused').textContent = `${session?.purse?.proofs.length ?? 0}`;
}

async function openWallet() {
  const mint = $<HTMLInputElement>('mint').value.trim().replace(/\/$/, '');
  try {
    wallet = await ViewerWallet.open(mint, { store: localStore(`ppk-wallet:${mint}`) });
    addLog(`wallet ready at ${mint}`);
  } catch (e) {
    wallet = undefined;
    addLog(`cannot reach mint ${mint}: ${(e as Error).message}`, 'bad');
  }
  refreshLedger();
}

$('topup').addEventListener('click', async () => {
  if (!wallet) await openWallet();
  if (!wallet) return;
  const btn = $<HTMLButtonElement>('topup');
  btn.disabled = true;
  try {
    await wallet.topUp(50, (inv) => addLog(`invoice ${inv.slice(0, 24)}… (settled by the test mint)`));
    addLog('topped up 50 sat', 'ok');
  } catch (e) {
    addLog(`top-up failed: ${(e as Error).message}`, 'bad');
  } finally {
    btn.disabled = false;
    refreshLedger();
  }
});

$('clear').addEventListener('click', async () => {
  await wallet?.clear();
  addLog('wallet emptied');
  refreshLedger();
});

$('mint').addEventListener('change', openWallet);

function onSessionEvent(e: SessionEvent) {
  if (e.type === 'segment') {
    const cell = strip.children[e.index] as HTMLElement | undefined;
    if (cell) {
      cell.className = `cell ${e.state}`;
      cell.title = `segment ${e.index}: ${e.state}${e.detail ? ` (${e.detail})` : ''}`;
    }
    if (e.state === 'verified') addLog(`segment ${e.index}: paid ${e.detail}, key verified, ${e.ms?.toFixed(0)} ms`, 'ok');
    if (e.state === 'failed') addLog(`segment ${e.index}: ${e.detail}`, 'bad');
  } else if (e.type === 'prepaid') {
    addLog(`prepaid ${e.count} keys (${e.amount} sat) in one swap, locked to the creator`, 'ok');
  } else if (e.type === 'stopped') {
    setStatus(`Stopped: ${e.reason}`, true);
    hls?.stopLoad();
  }
  refreshLedger();
}

async function watch(manifestUrl: string) {
  hls?.destroy();
  playlists.forEach((u) => URL.revokeObjectURL(u));
  playlists = [];
  session = undefined;
  strip.replaceChildren();
  if (!wallet) await openWallet();
  if (!wallet) return setStatus('No wallet: is the test mint running?', true);

  const signed = (await (await fetch(manifestUrl)).json()) as SignedManifest;
  const check = verifyManifest(signed);
  if (!check.ok) return setStatus(`Manifest rejected: ${check.reason}`, true);
  const m = check.manifest;
  if (!m.mints.includes(wallet.mintUrl)) return setStatus(`The creator only accepts ecash from ${m.mints.join(', ')}`, true);

  const mode = (document.querySelector('input[name=mode]:checked') as HTMLInputElement).value as 'online' | 'locked';
  const budget = Number($<HTMLInputElement>('budget').value) || 0;
  session = new KeySession(m, manifestUrl, wallet, { budget, mode, onEvent: onSessionEvent });

  for (let i = 0; i < m.segments.length; i++) {
    const c = document.createElement('i');
    c.className = 'cell pending';
    c.title = `segment ${i}: not bought`;
    strip.append(c);
  }
  const info = $('info');
  info.replaceChildren();
  for (const [k, v] of [
    ['Title', m.title],
    ['Creator', `${m.creator.slice(0, 16)}…`],
    ['Signature', 'valid ✓'],
    ['Segments', `${m.segments.length} × ~${m.segments[0]?.duration.toFixed(0)} s`],
    ['Price', `${m.segments[0]?.price} ${m.unit} per segment`],
    ['Key server', m.keyServer],
  ] as const) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    info.append(dt, dd);
  }

  hls = new Hls({
    loader: payingLoader(session) as unknown as typeof Hls.DefaultConfig.loader,
    autoStartLoad: false, // pay nothing until the viewer presses play
    // Buy at most ~2 segments ahead of what is being watched. `?buffer=<seconds>` overrides it (scripts/bench-network.ts).
    maxBufferLength: Number(new URLSearchParams(location.search).get('buffer')) || 8,
    maxMaxBufferLength: Math.max(12, Number(new URLSearchParams(location.search).get('buffer')) * 1.5 || 0),
    // Start at the lowest quality and let hls.js step up: on a poor 3G link the first frame comes in
    // 4.2 s instead of 9.8 s, at a cost of ~0.1 s and one low-quality segment on broadband (docs/PERFORMANCE.md).
    // `?start=<level>` overrides it for scripts/bench-network.ts (-1: by bandwidth estimate).
    startLevel: new URLSearchParams(location.search).has('start') ? Number(new URLSearchParams(location.search).get('start')) : 0,
    keyLoadPolicy: { default: { maxTimeToFirstByteMs: 20_000, maxLoadTimeMs: 30_000, timeoutRetry: null, errorRetry: null } },
  });
  hls.on(Hls.Events.ERROR, (_ev, data) => {
    if (data.fatal) setStatus(`Playback error: ${data.details}`, true);
  });
  // All quality levels under a master playlist, as ppk·tube does, so hls.js can step down on a slow link
  // (index.m3u8 has the top level only). Every level uses the same keys.
  const s = session;
  const blobUrl = (text: string) => URL.createObjectURL(new Blob([text], { type: 'application/vnd.apple.mpegurl' }));
  const variants = Array.from({ length: levelCount(m) }, (_, l) => blobUrl(hlsPlaylist(m, (seg) => s.segmentUrl(seg.index, l), l)));
  playlists = variants.length > 1 ? [...variants, blobUrl(hlsMaster(m, (l) => variants[l]!))] : variants;
  hls.loadSource(playlists.at(-1)!);
  hls.on(Hls.Events.LEVEL_SWITCHING, (_e, data) => {
    s.level = Math.max(0, variants.indexOf(hls!.levels[data.level]?.uri ?? ''));
  });
  hls.attachMedia(video);
  let started = false;
  video.onplay = () => {
    if (!started && hls) {
      started = true;
      hls.startLoad();
    }
  };
  video.onplaying = () => setStatus(`Playing "${m.title}". Keys are bought just ahead of playback.`);
  video.onended = () => setStatus(`Finished "${m.title}": ${session?.keys.size} keys, ${session?.spent} sat to the creator, ${session?.cost} sat in total.`);
  setStatus(`Ready: "${m.title}". Press play to start buying keys.`);
  addLog(`loaded signed manifest for "${m.title}" (${m.segments.length} segments)`);
  refreshLedger();
}

async function loadCatalog() {
  const ul = $('catalog');
  try {
    const list = (await (await fetch('/content/catalog.json')).json()) as CatalogEntry[];
    ul.replaceChildren();
    for (const e of [...list].reverse()) {
      const li = document.createElement('li');
      const label = document.createElement('div');
      label.innerHTML = `<div></div><div class="meta"></div>`;
      label.children[0]!.textContent = e.title;
      label.children[1]!.textContent = `${Math.round(e.duration)} s · ${e.price} ${e.unit} per ${Math.round(e.duration / e.segments)} s`;
      const btn = document.createElement('button');
      btn.textContent = 'Watch';
      btn.onclick = () => void watch(new URL(`/content/${e.contentId}/manifest.json`, location.href).href);
      li.append(label, btn);
      ul.append(li);
    }
    if (!list.length) ul.innerHTML = '<li class="muted">Nothing packaged yet: run npm run package.</li>';
  } catch {
    ul.innerHTML = '<li class="muted">No catalog found at /content/catalog.json.</li>';
  }
}

const requested = new URLSearchParams(location.search).get('manifest');
await openWallet();
await loadCatalog();
if (requested) await watch(new URL(requested, location.href).href);
