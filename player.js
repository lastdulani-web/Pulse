// Pulse playback engine.
//  - Two audio "decks" so the next song can be loaded ahead of time (gapless) and
//    overlapped with the current one (crossfade).
//  - Optional Web Audio graph ("enhanced audio engine") for crossfade, the volume
//    leveller and the visualiser. It is only created when one of those is used, so
//    plain playback stays exactly as simple as before.
//  - Silence trimming, queue, shuffle/repeat, MediaSession and resume.
//  - Recovery after interruptions (phone calls, Siri, alarms): if the sound engine
//    does not come back, it is rebuilt with fresh audio decks.
import * as db from './db.js';

export const cfg = { engine: true, crossfade: 0, trim: false, trimSense: 'normal', level: 'off' };

export const S = {
  map: new Map(),   // id -> track
  list: [],         // ids in the order the user was browsing
  queue: [],        // ids in actual play order (shuffled or not)
  idx: -1,
  shuffle: false,
  repeat: 'off',    // 'off' | 'all' | 'one'
};

// iPhone / iPad (iPadOS reports itself as a Mac with a touch screen)
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// iOS ignores audio.volume (it is read-only there), so the UI hides the slider.
export const volumeSupported = (() => { const a = new Audio(); a.volume = 0.5; return a.volume === 0.5; })();

const listeners = { track: [], state: [], time: [], queue: [], error: [] };
export const on = (ev, fn) => listeners[ev].push(fn);
const emit = (ev, arg) => listeners[ev].forEach((fn) => fn(arg));

const waitFor = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

/* ---------- interruption tracking ---------- */
let userPaused = false;       // the listener (or the app on their behalf) paused
let callPausedAt = 0;         // when a phone call / Siri interrupted playback
let lastInterruptAt = 0;      // when iPhone last put the engine on hold
let suspect = false;          // the engine may be stuck after an interruption
const CALL_RESUME_WINDOW = 30 * 60000;

/* ---------- decks ---------- */
function makeDeck() {
  const el = new Audio();
  el.preload = 'auto';
  el.setAttribute('playsinline', '');
  const d = { el, url: null, id: null, tok: 0, src: null, lvl: null, fade: null, agcOn: false, agcDb: 0, smooth: null };
  wireDeck(d);
  return d;
}
const decks = [makeDeck(), makeDeck()];
let ai = 0;
export let audio = decks[0].el;          // always the deck that is currently audible
const act = () => decks[ai];
const idle = () => decks[1 - ai];
export const current = () => S.map.get(S.queue[S.idx]);

/* ---------- covers ---------- */
const covers = new Map();
export function coverURL(t) {
  if (!t || !t.cover) return null;
  if (!covers.has(t.id)) covers.set(t.id, URL.createObjectURL(t.cover));
  return covers.get(t.id);
}
function dropCover(id) {
  if (covers.has(id)) { URL.revokeObjectURL(covers.get(id)); covers.delete(id); }
  artData.delete(id);
}

/* ---------- queue ---------- */
function shuffleArr(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildQueue(startId) {
  if (S.shuffle) {
    const rest = shuffleArr(S.list.filter((i) => i !== startId));
    S.queue = startId != null ? [startId, ...rest] : rest;
    S.idx = startId != null ? 0 : -1;
  } else {
    S.queue = S.list.slice();
    S.idx = startId != null ? S.queue.indexOf(startId) : -1;
  }
}

export function setCatalog(tracks) {
  S.map = new Map(tracks.map((t) => [t.id, t]));
}

export async function playList(ids, startId) {
  userPaused = false;
  S.list = ids.slice();
  buildQueue(startId);
  emit('queue');
  await switchTo(S.idx, { play: true });
}

export async function jumpTo(queueIndex) {
  userPaused = false;
  emit('queue');
  await switchTo(queueIndex, { play: true });
}

export function setShuffle(v) {
  const cur = S.queue[S.idx];
  S.shuffle = v;
  buildQueue(cur);
  emit('queue');
  save();
}

export function cycleRepeat() {
  S.repeat = S.repeat === 'off' ? 'all' : S.repeat === 'all' ? 'one' : 'off';
  emit('queue');
  save();
}

/* ---------- queue editing (Up Next) ---------- */
// The queue is S.queue; everything after S.idx is "Up Next".
export const queueInfo = () => ({ queue: S.queue.slice(), idx: S.idx, shuffle: S.shuffle, repeat: S.repeat });

function queueChanged() {
  pendingQueue = null;          // a hand-edited queue replaces any planned reshuffle
  emit('queue');
  save();
}

// Play this song right after the current one
export function playNext(id) {
  if (!S.map.has(id)) return;
  if (!current()) { playList([id], id); return; }
  if (!S.list.includes(id)) S.list.push(id);
  S.queue.splice(S.idx + 1, 0, id);
  queueChanged();
}

// Add this song to the end of Up Next
export function addToQueue(id) {
  if (!S.map.has(id)) return;
  if (!current()) { playList([id], id); return; }
  if (!S.list.includes(id)) S.list.push(id);
  S.queue.push(id);
  queueChanged();
}

// Remove an upcoming song (by its position in the queue)
export function removeFromQueue(qi) {
  if (qi <= S.idx || qi >= S.queue.length) return;
  S.queue.splice(qi, 1);
  queueChanged();
}

// Move an upcoming song to another upcoming position
export function moveInQueue(from, to) {
  if (from <= S.idx || to <= S.idx || from >= S.queue.length || to >= S.queue.length || from === to) return;
  const [id] = S.queue.splice(from, 1);
  S.queue.splice(to, 0, id);
  queueChanged();
}

// Empty Up Next (the current song keeps playing)
export function clearUpNext() {
  if (S.idx < 0) return;
  S.queue = S.queue.slice(0, S.idx + 1);
  queueChanged();
}

/* ---------- silence trimming ---------- */
const SENSE = { gentle: 0, normal: 1, aggressive: 2 };
function trimOf(t) {
  if (!cfg.trim || !t || !t.an || !Array.isArray(t.an.s)) return null;
  const i = SENSE[cfg.trimSense] ?? 1;
  return { s: t.an.s[i] || 0, e: t.an.e[i] || 0 };
}
const startOf = (t) => { const tr = trimOf(t); return tr && tr.s > 0.25 ? tr.s : 0; };
const endOf = (t, dur) => { const tr = trimOf(t); return tr && tr.e > 0 && tr.e < dur - 0.25 ? tr.e : dur; };

/* ---------- audio engine (Web Audio) ---------- */
let ctx = null;
let nodes = null;
let vizWanted = false;
let transitioning = false;
const LEVEL_TARGET = -18; // dBFS RMS that songs are levelled towards

export const engineSupported = () => !!(window.AudioContext || window.webkitAudioContext);
export const engineActive = () => !!(ctx && nodes && cfg.engine);
export const getAnalyser = () => (nodes ? nodes.an : null);
export const sampleRate = () => (ctx ? ctx.sampleRate : 0);
export function setVizWanted(v) { vizWanted = !!v; }
const needsEngine = () => cfg.engine && (cfg.crossfade > 0 || cfg.level !== 'off' || vizWanted);

const setComp = (n, [th, knee, ratio, attack, release]) => {
  n.threshold.value = th; n.knee.value = knee; n.ratio.value = ratio;
  n.attack.value = attack; n.release.value = release;
};
const NEUTRAL = [0, 0, 1, 0.01, 0.2];
const DYN = {
  off:    { comp: NEUTRAL,                   lim: [0, 0, 1, 0.003, 0.1] },
  light:  { comp: NEUTRAL,                   lim: [-3, 3, 12, 0.003, 0.15] },
  normal: { comp: [-26, 12, 2.5, 0.02, 0.3], lim: [-2, 3, 12, 0.003, 0.15] },
  strong: { comp: [-32, 10, 5, 0.015, 0.25], lim: [-2, 3, 14, 0.003, 0.15] },
};
function applyDynamics() {
  if (!nodes) return;
  const d = DYN[cfg.engine ? cfg.level : 'off'] || DYN.off;
  setComp(nodes.comp, d.comp);
  setComp(nodes.lim, d.lim);
}

function setDeckLevel(d, t) {
  if (!d.lvl || !ctx) return;
  let db = 0;
  d.agcOn = false;
  d.agcDb = 0;
  d.smooth = null;
  if (cfg.engine && cfg.level !== 'off' && t) {
    if (t.an && typeof t.an.rms === 'number' && t.an.rms > -90) {
      const amount = cfg.level === 'light' ? 0.5 : 1;
      db = Math.max(-12, Math.min(9, (LEVEL_TARGET - t.an.rms) * amount));
      if (typeof t.an.peak === 'number' && t.an.peak + db > -1) db = -1 - t.an.peak;  // keep headroom
    } else {
      d.agcOn = true; // not analysed yet: follow the loudness live instead
    }
  }
  d.lvl.gain.setTargetAtTime(Math.pow(10, db / 20), ctx.currentTime, 0.05);
}

// Live fallback for songs that have not been analysed: nudges the gain towards the target.
const agcBuf = new Float32Array(2048);
setInterval(() => {
  if (!nodes || !cfg.engine || cfg.level === 'off' || transitioning) return;
  const d = act();
  if (!d.agcOn || d.el.paused || !ctx || ctx.state !== 'running') return;
  nodes.an.getFloatTimeDomainData(agcBuf);
  let sum = 0;
  for (let i = 0; i < agcBuf.length; i++) sum += agcBuf[i] * agcBuf[i];
  const db = 10 * Math.log10(sum / agcBuf.length + 1e-12);
  if (db < -52) return;                                  // quiet passage: leave the gain alone
  d.smooth = d.smooth == null ? db : d.smooth * 0.9 + db * 0.1;
  const err = LEVEL_TARGET - d.smooth;
  if (Math.abs(err) < 1.5) return;
  const step = (cfg.level === 'light' ? 0.06 : 0.12) * err;
  d.agcDb = Math.max(-12, Math.min(9, d.agcDb + step));
  d.lvl.gain.setTargetAtTime(Math.pow(10, d.agcDb / 20), ctx.currentTime, 0.4);
}, 250);

function ensureEngine() {
  if (!cfg.engine || !engineSupported()) return false;
  if (!ctx) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const c = new AC({ latencyHint: 'playback' });
      ctx = c;
      const n = {};
      n.mix = c.createGain();
      n.comp = c.createDynamicsCompressor();
      n.lim = c.createDynamicsCompressor();
      n.an = c.createAnalyser();
      n.an.fftSize = 2048;
      n.an.smoothingTimeConstant = 0.72;
      n.an.minDecibels = -88;
      n.an.maxDecibels = -12;
      n.mix.connect(n.comp); n.comp.connect(n.lim); n.lim.connect(n.an); n.an.connect(c.destination);
      decks.forEach((d) => {
        d.src = c.createMediaElementSource(d.el);
        d.lvl = c.createGain();
        d.fade = c.createGain();
        d.src.connect(d.lvl); d.lvl.connect(d.fade); d.fade.connect(n.mix);
      });
      nodes = n;
      c.onstatechange = () => {
        if (c !== ctx) return;                               // an old engine that was replaced
        if (c.state === 'interrupted') {
          // iPhone puts the engine on hold both when the app is minimised and during a call.
          // Minimised: the music is still meant to be playing, so wake the engine straight away.
          // Call: iPhone also pauses the music (see the 'pause' handler), so we wait for it to end.
          suspect = true;
          lastInterruptAt = Date.now();
          if (!audio.paused && !userPaused) c.resume().catch(() => {});
          if (Date.now() - lastSystemPause < 3000) callPausedAt = Date.now();
        } else if (c.state === 'suspended') {
          suspect = true;
          if (!audio.paused) c.resume().catch(() => {});
        } else if (c.state === 'running') {
          resumeAfterCall();
        }
      };
      applyDynamics();
      decks.forEach((d) => setDeckLevel(d, S.map.get(d.id)));
    } catch (e) {
      console.error('Audio engine unavailable', e);
      ctx = null; nodes = null;
      return false;
    }
  }
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  return true;
}

// Call from a tap/click so the browser allows audio to start.
export function requestEngine() { return ensureEngine(); }

export function reapply() {
  applyDynamics();
  decks.forEach((d) => setDeckLevel(d, S.map.get(d.id)));
}
export function configure(patch) {
  Object.assign(cfg, patch);
  reapply();
}

/* ---------- interruption recovery ---------- */
// True when the engine's clock is actually moving (iOS can report "running" while stuck).
async function engineHealthy() {
  if (!ctx) return true;
  if (ctx.state !== 'running') await waitFor(ctx.resume().catch(() => {}), 1500);
  if (!ctx || ctx.state !== 'running') return false;
  const t0 = ctx.currentTime;
  await new Promise((r) => setTimeout(r, 150));
  return !!ctx && ctx.currentTime > t0;
}

// Throws away the stuck engine and both audio elements, then reloads the current song
// at the same position on fresh ones. The old elements can't be reused: once an element
// is joined to an engine it can only ever play through that engine.
async function rebuildAudio(andPlay) {
  const t = current();
  const old = act();
  const pos = old.el.currentTime || 0;
  const vol = old.el.volume;
  switchToken++;
  transitioning = false;
  const oldCtx = ctx;
  ctx = null; nodes = null; suspect = false;
  decks.forEach((d) => {
    d.tok++;
    try { d.el.pause(); } catch {}
    d.el.removeAttribute('src');
    try { d.el.load(); } catch {}
    if (d.url) { URL.revokeObjectURL(d.url); d.url = null; }
    d.id = null;
  });
  if (oldCtx) { oldCtx.onstatechange = null; oldCtx.close().catch(() => {}); }
  decks[0] = makeDeck();
  decks[1] = makeDeck();
  if (volumeSupported) decks.forEach((d) => { d.el.volume = vol; });
  ai = 0;
  audio = decks[0].el;
  if (needsEngine()) ensureEngine();
  if (!t) { emit('state'); emit('time'); return false; }
  const ok = await prepare(decks[0], t.id);
  if (!ok) return false;
  await place(decks[0], t, pos);
  setDeckLevel(decks[0], t);
  emit('state'); emit('time');
  updateSession(t);
  if (!andPlay) return true;
  return playEl(decks[0].el);
}

// Play when the engine may be stuck: try the quick way first (still inside the tap,
// which iPhone needs), then check, and rebuild if the sound didn't come back.
async function recoverAndPlay() {
  const el = audio;
  const c = ctx;
  if (c) c.resume().catch(() => {});
  const playP = el.play().catch(() => {});
  if (await engineHealthy()) {
    suspect = false;
    await waitFor(playP, 3000);
    if (!el.paused) return true;
  }
  console.warn('Audio engine stuck after an interruption: rebuilding');
  const ok = await rebuildAudio(true);
  if (!ok) emit('error', 'Tap play again to continue.');
  return ok;
}

// After a phone call: carry on if the call interrupted playback, the listener hasn't
// paused since, and the call didn't last more than half an hour.
function resumeAfterCall() {
  if (!callPausedAt || userPaused || !audio.paused || !current()) return;
  if (Date.now() - callPausedAt > CALL_RESUME_WINDOW) { callPausedAt = 0; return; }
  callPausedAt = 0;
  play();
}

// Keep the engine awake while music should be playing (minimised, locked screen...)
function keepAlive() {
  if (callPausedAt) {
    // During a call: leave the engine alone, but carry on as soon as iPhone lets go of it
    if (ctx && ctx.state === 'running') resumeAfterCall();
    return;
  }
  if (ctx && ctx.state !== 'running' && !audio.paused && !userPaused) ctx.resume().catch(() => {});
}
setInterval(keepAlive, 1500);

document.addEventListener('visibilitychange', () => {
  keepAlive();
  if (document.hidden) return;
  if (ctx && ctx.state !== 'running' && !audio.paused) ctx.resume().catch(() => {});
  if (callPausedAt) resumeAfterCall();
});
window.addEventListener('pageshow', () => { if (callPausedAt) resumeAfterCall(); });

/* ---------- first-tap unlock ---------- */
// Phones only let a media element start playing after a tap. Starting the spare deck
// silently once means it can take over later (next song, lock screen) without a tap.
let unlocked = false;
let silentUrl = null;
function makeSilentWav() {
  const n = 800, sr = 8000;
  const b = new ArrayBuffer(44 + n * 2);
  const v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
export function unlock() {
  if (!unlocked) {
    unlocked = true;
    try {
      const d = idle();
      if (!d.el.getAttribute('src')) {
        if (!silentUrl) silentUrl = makeSilentWav();
        d.el.src = silentUrl;
        const p = d.el.play();
        if (p && p.then) {
          p.then(() => { d.el.pause(); d.el.removeAttribute('src'); d.el.load(); })
            .catch(() => { d.el.removeAttribute('src'); });
        }
      }
    } catch { /* not critical */ }
  }
  if (needsEngine()) ensureEngine();
}

/* ---------- loading and switching tracks ---------- */
let switchToken = 0;
let pendingQueue = null;
let failStreak = 0;

async function prepare(d, id) {
  if (d.id === id && d.url) return true;
  const tok = ++d.tok;
  const blob = await db.getFile(id);
  if (d.tok !== tok) return false;
  if (!blob) return false;
  if (d.url) URL.revokeObjectURL(d.url);
  d.url = URL.createObjectURL(blob);
  d.id = id;
  d.el.src = d.url;
  d.el.load();
  return true;
}

function whenMeta(el) {
  return new Promise((resolve) => {
    if (el.readyState >= 1) return resolve();
    const done = () => { el.removeEventListener('loadedmetadata', done); clearTimeout(tm); resolve(); };
    const tm = setTimeout(done, 4000);
    el.addEventListener('loadedmetadata', done);
  });
}

async function place(d, t, startAt) {
  await whenMeta(d.el);
  const st = startAt != null ? startAt : startOf(t);
  try { d.el.currentTime = st || 0; } catch { /* ignore */ }
}

// el.play() is called straight away (so it still counts as part of a tap), and is
// never waited on for more than 4 seconds: after a call iPhone can leave it hanging
// forever, which used to freeze the player.
async function playEl(el) {
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  let p;
  try { p = el.play(); } catch { return false; }
  if (!p || !p.then) return !el.paused;
  const res = await waitFor(p.then(() => true, () => false), 4000);
  return res === true || !el.paused;
}

const CURVE_IN = new Float32Array(64).map((_, i) => Math.sin((i / 63) * Math.PI / 2));
const CURVE_OUT = new Float32Array(64).map((_, i) => Math.cos((i / 63) * Math.PI / 2));

// Never let a failure leave the scheduler stuck in the middle of a switch
async function switchTo(...args) {
  try { return await doSwitch(...args); } catch (e) {
    console.error(e);
    transitioning = false;
    emit('error', 'Couldn’t load that song.');
  }
}

async function doSwitch(idx, { play = true, fade = 0, startAt = null } = {}) {
  const q = pendingQueue || S.queue;
  const id = q[idx];
  const t = S.map.get(id);
  if (!t) return resetPlayer();

  const token = ++switchToken;
  transitioning = true;
  const outD = act();
  const wasPlaying = !outD.el.paused;
  const sameDeck = !play || !wasPlaying;      // only use the spare deck when overlapping or handing off
  const inD = sameDeck ? outD : idle();

  const commit = () => {
    if (pendingQueue) { S.queue = pendingQueue; pendingQueue = null; }
    S.idx = idx;
  };

  const ok = await prepare(inD, id);
  if (token !== switchToken) return;
  if (!ok) {
    transitioning = false;
    emit('error', `“${t.title}” is missing from storage.`);
    if (play && S.queue.length > 1 && ++failStreak <= S.queue.length) { commit(); return next(true); }
    return;
  }
  failStreak = 0;
  await place(inD, t, startAt);
  if (token !== switchToken) return;
  setDeckLevel(inD, t);

  const useFade = !sameDeck && fade > 0 && engineActive() && ctx.state === 'running';
  if (nodes) {
    const now = ctx.currentTime;
    inD.fade.gain.cancelScheduledValues(now);
    outD.fade.gain.cancelScheduledValues(now);
    if (useFade) {
      inD.fade.gain.setValueAtTime(0, now);
      inD.fade.gain.setValueCurveAtTime(CURVE_IN, now, fade);
      outD.fade.gain.setValueCurveAtTime(CURVE_OUT, now, fade);
    } else {
      inD.fade.gain.setValueAtTime(1, now);
    }
  }

  if (!play) {
    commit();
    transitioning = false;
    emit('queue'); emit('track'); emit('state'); emit('time');
    updateSession(t);
    save();
    return;
  }

  const started = await playEl(inD.el);
  if (token !== switchToken) return;

  if (!started && !sameDeck) {
    // The spare deck was not allowed to start: take over on the deck that is already playing.
    const ok2 = await prepare(outD, id);
    if (token !== switchToken) return;
    if (!ok2) { transitioning = false; return; }
    await place(outD, t, startAt);
    setDeckLevel(outD, t);
    if (nodes) { const n = ctx.currentTime; outD.fade.gain.cancelScheduledValues(n); outD.fade.gain.setValueAtTime(1, n); }
    await playEl(outD.el);
    commit();
    transitioning = false;
    emit('queue'); emit('track'); emit('state'); emit('time');
    updateSession(t);
    save();
    return;
  }

  if (sameDeck) {
    commit();
    transitioning = false;
    emit('queue'); emit('track');
    updateSession(t);
    save();
    return;
  }

  // Hand over to the other deck
  ai = 1 - ai;
  audio = inD.el;
  commit();
  emit('queue'); emit('track'); emit('state'); emit('time');
  updateSession(t);
  setPlayback('playing');
  save();

  const finish = () => {
    outD.el.pause();
    if (nodes) { outD.fade.gain.cancelScheduledValues(0); outD.fade.gain.value = 1; }
    if (token === switchToken) transitioning = false;
  };
  if (useFade) setTimeout(finish, fade * 1000 + 80); else finish();
}

function resetPlayer() {
  switchToken++;
  transitioning = false;
  pendingQueue = null;
  userPaused = true;
  callPausedAt = 0;
  decks.forEach((d) => {
    d.tok++;
    d.el.pause();
    d.el.removeAttribute('src');
    d.el.load();
    if (d.url) { URL.revokeObjectURL(d.url); d.url = null; }
    d.id = null;
  });
  S.idx = -1;
  if ('mediaSession' in navigator) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; }
  emit('track'); emit('state'); emit('time'); emit('queue');
}

/* ---------- transport ---------- */
export function play() {
  if (!current()) return Promise.resolve(false);
  userPaused = false;
  callPausedAt = 0;
  if (ctx && (suspect || ctx.state !== 'running')) return recoverAndPlay();
  return playEl(audio);
}

export function pause() {
  userPaused = true;
  callPausedAt = 0;
  audio.pause();
}

export function toggle() {
  if (!current()) return;
  if (audio.paused) play(); else pause();
}

export function seek(sec) {
  if (!isFinite(sec)) return;
  audio.currentTime = Math.max(0, Math.min(sec, audio.duration || sec));
  updatePosition();
}

// Index of the song that follows the current one, or null at the end of the queue
function targetNext() {
  if (!S.queue.length) return null;
  if (S.idx + 1 < S.queue.length) return S.idx + 1;
  if (S.repeat === 'all') {
    if (S.shuffle) {
      const cur = S.queue[S.idx];
      const ids = shuffleArr(S.list.slice());
      if (ids.length > 1 && ids[0] === cur) [ids[0], ids[1]] = [ids[1], ids[0]];
      pendingQueue = ids;     // applied once the next song is actually playing
    }
    return 0;
  }
  return null;
}
// Same, without side effects (used for preloading)
function peekNext() {
  if (!S.queue.length) return null;
  if (S.idx + 1 < S.queue.length) return S.queue[S.idx + 1];
  if (S.repeat === 'all' && !S.shuffle) return S.queue[0];
  return null;
}

export async function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') {
    audio.currentTime = startOf(current());
    audio.play().catch(() => {});
    return;
  }
  const ni = targetNext();
  if (ni == null) {
    if (auto) { pause(); audio.currentTime = startOf(current()); }
    return;
  }
  if (!auto) userPaused = false;
  await switchTo(ni, { play: true });
}

export async function prev() {
  if (!S.queue.length) return;
  if (audio.currentTime > startOf(current()) + 3) { audio.currentTime = startOf(current()); return; }
  userPaused = false;
  if (S.idx > 0) return switchTo(S.idx - 1, { play: true });
  if (S.repeat === 'all') return switchTo(S.queue.length - 1, { play: true });
  audio.currentTime = startOf(current());
}

export function setVolume(v) {
  decks.forEach((d) => { d.el.volume = v; });
  save();
}

/* ---------- gapless / crossfade scheduler ---------- */
function preloadNext() {
  if (transitioning) return;
  const id = peekNext();
  if (id == null) return;
  const d = idle();
  if (d.id === id && d.url) return;
  prepare(d, id).catch(() => {});
}

setInterval(() => {
  if (transitioning) return;
  const el = audio;
  if (el.paused || el.ended) return;
  const t = current();
  if (!t) return;
  const dur = el.duration;
  if (!isFinite(dur) || dur <= 0) return;
  const end = endOf(t, dur);
  const rem = end - el.currentTime;
  if (rem < 25) preloadNext();

  if (S.repeat === 'one') {
    if (rem <= 0.06) el.currentTime = startOf(t);
    return;
  }
  const fadeSec = engineActive() && ctx.state === 'running' ? cfg.crossfade : 0;
  if (rem > Math.max(fadeSec, 0.06)) return;

  const ni = targetNext();
  if (ni == null) {
    if (end < dur - 0.1) { pause(); el.currentTime = startOf(t); }   // trimmed end of the last song
    return;
  }
  switchTo(ni, { play: true, fade: fadeSec });
}, 80);

/* ---------- library changes ---------- */
export async function removeTrack(id) {
  const cur = current();
  const wasCurrent = !!cur && cur.id === id;
  const wasPlaying = !audio.paused;
  const qi = S.queue.indexOf(id);
  S.list = S.list.filter((i) => i !== id);
  S.queue = S.queue.filter((i) => i !== id);
  S.map.delete(id);
  dropCover(id);
  if (qi !== -1 && qi < S.idx) S.idx--;
  decks.forEach((d) => {
    if (d.id === id && d.el !== audio) {
      d.id = null;
      if (d.url) { URL.revokeObjectURL(d.url); d.url = null; }
      d.el.removeAttribute('src');
    }
  });
  if (wasCurrent) {
    if (!S.queue.length) return resetPlayer();
    if (S.idx >= S.queue.length) S.idx = 0;
    await switchTo(S.idx, { play: wasPlaying });
  }
  emit('queue');
}

export function clearAll() {
  covers.forEach((u) => URL.revokeObjectURL(u));
  covers.clear();
  artData.clear();
  S.map.clear(); S.list = []; S.queue = [];
  resetPlayer();
  try { localStorage.removeItem('afrobox.state'); } catch {}
}

/* ---------- MediaSession (lock screen, notification, headphones) ---------- */
const setPlayback = (state) => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state; };

// The lock screen can't always load the app's private blob: links, so cover art is
// handed over as a data: URL instead (worked out once per song, then kept).
const artData = new Map();
const APP_ART = () => new URL('icons/icon-512-v7.png', document.baseURI).href;
function coverDataURL(t) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(t.cover);
  });
}

function setMeta(t, src, type) {
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title,
    artist: t.artist || 'Unknown artist',
    album: t.album || 'Pulse Media Player',
    artwork: [
      { src, sizes: '512x512', type },
      { src, sizes: '256x256', type },
    ],
  });
}

function updateSession(t) {
  if (!('mediaSession' in navigator) || !t) return;
  if (!t.cover) { setMeta(t, APP_ART(), 'image/png'); return; }
  const type = t.cover.type || 'image/jpeg';
  const cached = artData.get(t.id);
  if (cached) { setMeta(t, cached, type); return; }
  setMeta(t, APP_ART(), 'image/png');                    // show something straight away
  coverDataURL(t).then((src) => {
    if (!src) return;
    artData.set(t.id, src);
    const cur = current();
    if (cur && cur.id === t.id) setMeta(t, src, type);
  });
}

let lastPos = 0;
function updatePosition() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = audio.duration;
  if (!isFinite(d) || d <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: d,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(audio.currentTime, d),
    });
  } catch { /* ignore */ }
}

function initSession() {
  if (!('mediaSession' in navigator)) return;
  // Clear the skip buttons first, before anything else is set up
  if (IOS) {
    try { navigator.mediaSession.setActionHandler('seekbackward', null); } catch {}
    try { navigator.mediaSession.setActionHandler('seekforward', null); } catch {}
  }
  const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported */ } };
  set('play', () => { play(); });
  set('pause', () => pause());
  set('previoustrack', () => prev());
  set('nexttrack', () => next(false));
  set('seekto', (d) => seek(d.seekTime));
  set('stop', () => { pause(); audio.currentTime = startOf(current()); });
  // iPhone shows "skip 10 seconds" buttons INSTEAD of previous/next whenever these two
  // are set, so they are only offered on other devices.
  if (IOS) {
    set('seekbackward', null);
    set('seekforward', null);
  } else {
    set('seekbackward', (d) => seek(audio.currentTime - (d.seekOffset || 10)));
    set('seekforward', (d) => seek(audio.currentTime + (d.seekOffset || 10)));
  }
}

/* ---------- audio events (only the audible deck reports) ---------- */
let lastSystemPause = 0;

function wireDeck(d) {
  const el = d.el;
  const onEl = (ev, fn) => el.addEventListener(ev, (e) => { if (el === audio) fn(e); });
  onEl('play', () => {
    setPlayback('playing');
    initSession();   // iPhone can forget the button setup when a new audio element takes over
    // iPhone sometimes drops the lock-screen details after a call or a deck change
    if ('mediaSession' in navigator && !navigator.mediaSession.metadata) updateSession(current());
    emit('state'); updatePosition();
  });
  onEl('pause', () => {
    // A pause nobody in the app asked for: a call, Siri, an alarm or headphones coming out.
    if (!userPaused && !el.ended) {
      lastSystemPause = Date.now();
      suspect = true;
      if (ctx && (ctx.state === 'interrupted' || Date.now() - lastInterruptAt < 5000)) callPausedAt = Date.now();
    }
    setPlayback('paused'); emit('state'); updatePosition(); save();
  });
  onEl('timeupdate', () => {
    emit('time');
    const now = Date.now();
    if (now - lastPos > 1000) { lastPos = now; updatePosition(); }
  });
  onEl('durationchange', () => { emit('time'); updatePosition(); });
  onEl('loadedmetadata', () => { emit('time'); updatePosition(); });
  onEl('seeked', updatePosition);
  onEl('ended', () => {
    if (S.repeat === 'one') { el.currentTime = startOf(current()); el.play().catch(() => {}); }
    else next(true);
  });
  onEl('error', () => {
    const t = current();
    if (!t || !el.getAttribute('src')) return;
    emit('error', `Couldn’t play “${t.title}”.`);
    if (S.queue.length > 1) next(true);
  });
}

/* ---------- persistence ---------- */
function save() {
  try {
    const t = current();
    localStorage.setItem('afrobox.state', JSON.stringify({
      id: t ? t.id : null,
      pos: audio.currentTime || 0,
      vol: audio.volume,
      shuffle: S.shuffle,
      repeat: S.repeat,
      list: S.list,
    }));
  } catch { /* ignore */ }
}
setInterval(() => { if (!audio.paused) save(); }, 3000);
window.addEventListener('pagehide', save);

export async function restore(resume = true) {
  initSession();
  let st = null;
  try { st = JSON.parse(localStorage.getItem('afrobox.state') || 'null'); } catch { /* ignore */ }
  if (!st) return;
  if (volumeSupported && typeof st.vol === 'number') decks.forEach((d) => { d.el.volume = st.vol; });
  if (!resume) { emit('queue'); return; }
  S.shuffle = !!st.shuffle;
  S.repeat = ['off', 'all', 'one'].includes(st.repeat) ? st.repeat : 'off';
  if (st.id != null && S.map.has(st.id)) {
    S.list = (st.list || []).filter((i) => S.map.has(i));
    if (!S.list.includes(st.id)) S.list = [...S.map.keys()];
    buildQueue(st.id);
    await switchTo(S.idx, { play: false, startAt: st.pos || 0 });
  }
  emit('queue');
}
