/* Snore Log: overnight listening, clip capture, nightly reports. All data in IndexedDB on this device. */
{
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDur = sec => {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + '\u00a0s';
  const m = Math.round(sec / 60);
  return m < 60 ? m + '\u00a0min' : Math.floor(m / 60) + '\u00a0h ' + (m % 60) + '\u00a0min';
};
const nightDate = ms => { const d = new Date(ms); if (d.getHours() < 12) d.setDate(d.getDate() - 1); return d; };
const nightLabel = (ms, opts = { weekday: 'long', month: 'short', day: 'numeric' }) => nightDate(ms).toLocaleDateString([], opts);

const PRE_S = 14;            // rolling audio kept for clip pre-roll
const CLIP_MAX_S = 25;
const CLIP_EVERY_MS = 15 * 60e3; // during a long episode, a fresh clip at most this often
const MAX_CLIPS = 20;        // per night; quietest are dropped first
const GAP_MS = 5000;         // no audio this long = listening was interrupted
const SENS = [{ k: 'Low', v: 14 }, { k: 'Medium', v: 10 }, { k: 'High', v: 7 }];
const DELAYS = [0, 10, 20, 30, 45, 60];

// ---------------- settings ----------------
const settings = (() => {
  const d = { delay: 20, stopAt: '', sens: 10, keep: 14 };
  try { return Object.assign(d, JSON.parse(localStorage.getItem('snorelog.settings') || '{}')); } catch { return d; }
})();
const saveSettings = () => { try { localStorage.setItem('snorelog.settings', JSON.stringify(settings)); } catch {} };

// ---------------- storage ----------------
const mem = { nights: new Map(), clips: new Map() };
let dbp = null;
function openDB() {
  if (!dbp) dbp = new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error('no idb'));
    const r = indexedDB.open('snorelog', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('nights', { keyPath: 'id' }); r.result.createObjectStore('clips', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }).catch(() => null);
  return dbp;
}
async function op(store, mode, fn, memFn) {
  const db = await openDB();
  if (!db) return memFn(mem[store]);
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode); let out;
    const r = fn(t.objectStore(store));
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const put = (st, v) => op(st, 'readwrite', s => s.put(v), m => m.set(v.id, v));
const get = (st, k) => op(st, 'readonly', s => s.get(k), m => m.get(k));
const all = st => op(st, 'readonly', s => s.getAll(), m => [...m.values()]);
const del = (st, k) => op(st, 'readwrite', s => s.delete(k), m => m.delete(k));

// ---------------- audio capture ----------------
const A = { ctx: null, stream: null, det: null, audioT: 0, map: { wall: 0, t: 0 }, lastChunk: 0,
  dec: 1, rate: 16000, decAcc: 0, decN: 0, ring: null, ringPos: 0, ringFill: 0, clip: null, users: new Set() };
const absTime = t => A.map.wall - (A.map.t - t) * 1000;

async function openMic(user) {
  A.users.add(user);
  if (A.ctx) { if (A.ctx.state !== 'running') await A.ctx.resume().catch(() => {}); return; }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || !navigator.mediaDevices?.getUserMedia) throw new Error('unsupported');
  const ctx = new Ctx();               // created inside the tap so iOS lets it run
  ctx.resume().catch(() => {});
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
  } catch (e) { ctx.close().catch(() => {}); A.users.delete(user); throw e; }
  A.ctx = ctx; A.stream = stream;
  const src = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain(); sink.gain.value = 0; sink.connect(ctx.destination);
  let node;
  if (ctx.audioWorklet && window.AudioWorkletNode) {
    await ctx.audioWorklet.addModule('capture-worklet.js');
    node = new AudioWorkletNode(ctx, 'capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    node.port.onmessage = e => onChunk(e.data);
  } else {
    node = ctx.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = e => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
  }
  src.connect(node); node.connect(sink);
  A.node = node;
  A.audioT = 0; A.lastChunk = 0;
  A.dec = Math.max(1, Math.round(ctx.sampleRate / 16000));
  A.rate = Math.round(ctx.sampleRate / A.dec);
  A.ring = new Float32Array(A.rate * PRE_S); A.ringPos = 0; A.ringFill = 0; A.decAcc = 0; A.decN = 0;
  A.lpA = Math.exp(-2 * Math.PI * 2500 / A.rate); A.lp1 = 0; A.lp2 = 0;   // takes the hiss of a noise machine out of clips
  const det = A.det = new SnoreDetector(ctx.sampleRate, { sensitivity: settings.sens });
  det.onSound = s => { Test.sound(s); };
  det.onEpisodeStart = ep => { Test.episode(); if (Night.recording) startClip(ep.start - 1.5, ep); };
  det.onSnore = (s, ep) => { if (Night.recording) Night.snore(s, ep); };
  det.onEpisodeEnd = ep => { if (Night.recording) Night.episodeEnd(ep); if (A.clip && A.clip.ep === ep) A.clip.endAt = A.audioT + 1.5; };
  stream.getAudioTracks().forEach(t => { t.onended = () => Night.interrupted('The microphone was interrupted (a call, or another app).'); });
}
function closeMic(user) {
  A.users.delete(user);
  if (A.users.size || !A.ctx) return;
  if (A.clip) finishClip();
  try { A.stream.getTracks().forEach(t => t.stop()); } catch {}
  try { A.ctx.close(); } catch {}
  A.ctx = null; A.stream = null; A.det = null;
}

function onChunk(x) {
  if (!A.det) return;
  const now = Date.now();
  if (A.lastChunk && now - A.lastChunk > GAP_MS) Night.gap(A.lastChunk, now);
  A.lastChunk = now;
  A.audioT += x.length / A.ctx.sampleRate;
  A.map = { wall: now, t: A.audioT };
  A.det.process(x);
  const dec = A.dec, ring = A.ring;
  for (let i = 0; i < x.length; i++) {
    A.decAcc += x[i];
    if (++A.decN === dec) {
      const raw = A.decAcc / dec; A.decAcc = 0; A.decN = 0;
      A.lp1 = A.lpA * A.lp1 + (1 - A.lpA) * raw; A.lp2 = A.lpA * A.lp2 + (1 - A.lpA) * A.lp1;
      const v = A.lp2;
      ring[A.ringPos] = v; A.ringPos = (A.ringPos + 1) % ring.length;
      if (A.ringFill < ring.length) A.ringFill++;
      const c = A.clip;
      if (c) { c.buf[c.n++] = v; if (c.n >= c.buf.length) { finishClip(); } }
    }
  }
  if (A.clip && A.clip.endAt && A.audioT >= A.clip.endAt) finishClip();
  Test.level();
}

// ---------------- clips ----------------
function startClip(fromT, ep) {
  if (A.clip) return;
  const back = Math.min(A.audioT - fromT, A.ringFill / A.rate, PRE_S);
  const pre = Math.max(0, Math.floor(back * A.rate));
  const buf = new Float32Array(A.rate * CLIP_MAX_S);
  const L = A.ring.length;
  for (let i = 0; i < pre; i++) buf[i] = A.ring[(A.ringPos - pre + i + L) % L];
  A.clip = { buf, n: pre, startAbs: absTime(A.audioT - pre / A.rate), ep, loud: ep.peak, snores: 0, endAt: 0 };
  Night.lastClipAt = Date.now();
}
function finishClip() {
  const c = A.clip; A.clip = null;
  if (!c || c.n < A.rate * 2) return;
  const dur = c.n / A.rate;
  const meta = { id: 'c' + Math.round(c.startAbs) + Math.random().toString(36).slice(2, 6), t: Math.round(c.startAbs), dur: Math.round(dur * 10) / 10,
    loud: Math.round(Math.max(c.loud, c.ep.peak)), snores: c.ep.snores.filter(s => absTime(s.start) >= c.startAbs && absTime(s.start) <= c.startAbs + dur * 1000).length };
  Night.addClip(meta, wav(c.buf, c.n, A.rate));
}
function wav(f, n, rate) {
  const b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  let pk = 1e-6; for (let i = 0; i < n; i++) { const a = Math.abs(f[i]); if (a > pk) pk = a; }
  const g = Math.min(0.9 / pk, 40);   // snores are quiet: boost so the clip is easy to hear
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, f[i] * g)) * 32767, true);
  return b;
}

// ---------------- the night ----------------
const Night = {
  active: false, recording: false, rec: null, wake: null, timer: 0, lastSave: 0, lastClipAt: 0, stopAtMs: 0, saving: Promise.resolve(),

  async start() {
    $('#startErr').classList.add('hidden');
    try { await openMic('night'); }
    catch (e) { return showStartErr(e); }
    const now = Date.now();
    const listenStart = now + settings.delay * 60e3;
    this.rec = { id: 'n' + now, created: now, listenStart, end: 0, saved: now, sens: settings.sens,
      snores: 0, loudest: 0, episodes: [], bins: {}, gaps: [], clips: [], done: false };
    this.stopAtMs = 0;
    if (settings.stopAt) {
      const [h, m] = settings.stopAt.split(':').map(Number);
      const d = new Date(listenStart); d.setHours(h, m, 0, 0);
      if (d.getTime() <= listenStart) d.setDate(d.getDate() + 1);
      this.stopAtMs = d.getTime();
    }
    this.active = true; this.recording = settings.delay === 0; this.lastClipAt = 0;
    await this.lock();
    show('night');
    this.save();
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  },

  async lock() {
    try { if (navigator.wakeLock) { this.wake = await navigator.wakeLock.request('screen'); return true; } } catch {}
    this.wake = null; return false;
  },

  tick() {
    const now = Date.now(), r = this.rec;
    const clock = $('#clock');
    clock.textContent = new Date(now).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M/i, '');
    if (new Date(now).getSeconds() === 0) clock.style.transform = `translate(${(Math.random() * 30 - 15) | 0}px,${(Math.random() * 40 - 20) | 0}px)`; // no burn-in
    if (!this.recording && now >= r.listenStart) { this.recording = true; this.save(); }
    let state, sub;
    if (!this.recording) {
      const left = Math.ceil((r.listenStart - now) / 1000);
      state = `Starts in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      sub = 'Go to sleep. Nothing counts until then.';
    } else {
      state = 'Listening';
      sub = r.snores ? `${r.snores} snore${r.snores > 1 ? 's' : ''} so far` : 'All quiet so far';
    }
    if (this.stopAtMs) sub += ` · stops at ${fmtTime(this.stopAtMs)}`;
    if (!this.wake && !navigator.wakeLock) sub += ' · keep the screen from locking';
    if (A.lastChunk && now - A.lastChunk > GAP_MS) {
      state = 'Paused';
      if (A.ctx && A.ctx.state !== 'running') A.ctx.resume().catch(() => {});
      if (now - A.lastChunk > 15000 && document.visibilityState === 'visible') this.interrupted('Listening paused. Tap to carry on.');
    }
    $('#nState').textContent = state; $('#nSub').textContent = sub;
    $('#dot').classList.toggle('on', !!(A.det && A.det.inSound));
    if (this.stopAtMs && now >= this.stopAtMs) return this.stop();
    if (this.recording && now - this.lastSave > 30e3) this.save();
  },

  snore(s, ep) {
    const r = this.rec, at = absTime(s.start);
    if (at < r.listenStart) return;
    r.snores++;
    r.loudest = Math.max(r.loudest, Math.round(s.loud));
    const bin = Math.floor((at - r.listenStart) / 60e3);
    const b = r.bins[bin] || (r.bins[bin] = [0, 0]);
    b[0]++; b[1] = Math.max(b[1], Math.round(s.loud));
    if (A.clip && A.clip.ep === ep) { A.clip.loud = Math.max(A.clip.loud, s.loud); }
    else if (!A.clip && Date.now() - this.lastClipAt > CLIP_EVERY_MS) startClip(s.start - 6, ep);
  },
  episodeEnd(ep) {
    if (absTime(ep.end) <= this.rec.listenStart) return;
    const s = Math.max(absTime(ep.start), this.rec.listenStart);
    this.rec.episodes.push({ s: Math.round(s), e: Math.round(absTime(ep.end)), n: ep.snores.length, peak: Math.round(ep.peak) });
    this.save();
  },
  gap(from, to) { if (this.recording && this.rec) { this.rec.gaps.push({ s: from, e: to }); this.save(); } },

  async addClip(meta, data) {
    const r = this.rec; if (!r) return;
    if (r.clips.length >= MAX_CLIPS) {
      const q = r.clips.reduce((a, b) => (b.loud < a.loud ? b : a));
      if (q.loud >= meta.loud) return;
      r.clips = r.clips.filter(c => c !== q);
      del('clips', q.id).catch(() => {});
    }
    try { await put('clips', { id: meta.id, night: r.id, data }); r.clips.push(meta); }
    catch { r.clipErr = true; }
    this.save();
  },

  save() {
    if (!this.rec) return;
    this.lastSave = Date.now();
    this.rec.saved = Date.now();
    const copy = JSON.parse(JSON.stringify(this.rec));
    this.saving = this.saving.then(() => put('nights', copy)).catch(() => {});
    return this.saving;
  },

  interrupted(msg) {
    if (!this.active) return;
    $('#nAlertText').textContent = msg;
    $('#nAlert').classList.remove('hidden');
  },
  async resume() {
    $('#nAlert').classList.add('hidden');
    const dead = !A.stream || A.stream.getAudioTracks().every(t => t.readyState === 'ended');
    if (dead) { A.users.clear(); A.users.add('x'); closeMic('x'); }
    try { await openMic('night'); } catch { this.interrupted('Couldn’t get the microphone back. Check that this site still has microphone permission.'); return; }
    if (!this.wake || this.wake.released) await this.lock();
  },

  async stop() {
    if (!this.active) return;
    clearInterval(this.timer);
    this.active = false;
    if (A.det) A.det.flush();
    if (A.clip) finishClip();
    this.recording = false;
    const r = this.rec;
    r.end = Date.now(); r.done = true;
    try { await this.wake?.release(); } catch {}
    this.wake = null;
    closeMic('night');
    await this.saving;
    if (r.end <= r.listenStart) { await del('nights', r.id).catch(() => {}); this.rec = null; show('home'); return renderHome(); }
    await this.save();
    this.rec = null;
    await prune();
    location.hash = r.id;
  },
};

function showStartErr(e) {
  const el = $('#startErr');
  el.textContent = e && e.name === 'NotAllowedError'
    ? 'Microphone access was blocked. Allow it for this site in your browser settings, then try again.'
    : !window.isSecureContext ? 'The microphone only works over https.'
    : 'This browser can’t record audio here. Try Safari on iPhone or Chrome on Android.';
  el.classList.remove('hidden');
}

// hold-to-stop
{
  const b = $('#holdBtn'); let t = 0;
  const down = e => { e.preventDefault(); b.classList.add('holding'); t = setTimeout(() => { b.classList.remove('holding'); Night.stop(); }, 1200); };
  const up = () => { clearTimeout(t); b.classList.remove('holding'); };
  b.addEventListener('pointerdown', down); ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => b.addEventListener(ev, up));
  b.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') down(e); });
  b.addEventListener('keyup', up);
  b.addEventListener('contextmenu', e => e.preventDefault());
}
$('#nAlertBtn').addEventListener('click', () => Night.resume());
document.addEventListener('visibilitychange', () => {
  if (!Night.active) return;
  if (document.visibilityState === 'visible') {
    if (!Night.wake || Night.wake.released) Night.lock();
    if (A.ctx && A.ctx.state !== 'running') A.ctx.resume().catch(() => Night.interrupted('Listening paused while the screen was off. Tap to carry on.'));
  } else Night.save();
});
addEventListener('pagehide', () => { if (Night.active) Night.save(); });
addEventListener('beforeunload', e => { if (Night.active) { Night.save(); e.preventDefault(); e.returnValue = ''; } });

// ---------------- mic test ----------------
const Test = {
  on: false, heard: [],
  async toggle() {
    if (this.on) return this.stop();
    try { await openMic('test'); } catch (e) { return showStartErr(e); }
    this.on = true; this.heard = [];
    $('#testBtn').textContent = 'Stop test';
    $('#testOut').classList.remove('hidden');
    this.render();
  },
  stop() { this.on = false; closeMic('test'); $('#testBtn').textContent = 'Start test'; $('#testOut').classList.add('hidden'); },
  level() {
    if (!this.on || !A.det) return;
    const d = A.det, f = d.floor ?? -70, lo = f - 10, span = 50;
    $('#mBar').style.width = Math.max(0, Math.min(100, (d.level - lo) / span * 100)) + '%';
    $('#mThr').style.left = ((d.threshold - lo) / span * 100) + '%';
    $('#mText').textContent = d.floor === null || d.t < 2 ? 'Measuring the room…' : d.inEpisode ? 'Snoring detected' : d.inSound ? 'Hearing something…' : 'Steady. The red line is where sounds start to count.';
    const noisy = d.t > 4 && d.floorAll > -50;
    $('#noisyHint').classList.toggle('hidden', !noisy);
  },
  sound(s) {
    if (!this.on) return;
    const why = s.snoreLike ? 'snore-like' : s.dur < 0.3 ? 'too short' : s.dur > 4 ? 'too long' : 'not low enough to be a snore';
    this.heard.unshift({ t: Date.now(), txt: `${why} · ${s.dur.toFixed(1)} s · +${Math.round(s.loud)} dB`, ok: s.snoreLike });
    this.heard.length = Math.min(this.heard.length, 5);
    this.render();
  },
  episode() { if (this.on) { this.heard.unshift({ t: Date.now(), txt: 'Three in a row: counted as snoring', ok: true, ep: true }); this.heard.length = Math.min(this.heard.length, 5); this.render(); } },
  render() {
    $('#heard').innerHTML = this.heard.map(h => `<div><span style="color:${h.ok ? 'var(--snore)' : 'var(--mute)'}">${h.ep ? '<b>' : ''}${esc(h.txt)}${h.ep ? '</b>' : ''}</span><span class="mute">${esc(fmtTime(h.t))}</span></div>`).join('') || '<p class="mute small">Nothing heard yet.</p>';
  },
};
$('#testBtn').addEventListener('click', () => Test.toggle());
$('#testBox').addEventListener('toggle', () => { if (!$('#testBox').open && Test.on) Test.stop(); });

// ---------------- stats ----------------
function summarize(n) {
  const end = n.end || n.saved;
  const listened = Math.max(0, (end - n.listenStart) / 1000);
  const gapS = n.gaps.reduce((a, g) => a + Math.max(0, (g.e - g.s) / 1000), 0);
  const snoreS = n.episodes.reduce((a, e) => a + Math.max(0, (e.e - e.s) / 1000), 0);
  const heard = Math.max(1, listened - gapS);
  return { end, listened, gapS, snoreS, pct: Math.round(snoreS / heard * 100), longest: Math.max(0, ...n.episodes.map(e => (e.e - e.s) / 1000)) };
}

// ---------------- home ----------------
function chips(el, items, cur, onPick) {
  el.innerHTML = items.map(i => `<button class="chip" aria-pressed="${i.v === cur}" data-v="${i.v}">${esc(i.k)}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('.chip'); if (!b) return; onPick(Number(b.dataset.v)); [...el.children].forEach(c => c.setAttribute('aria-pressed', c === b)); };
}
chips($('#delayChips'), DELAYS.map(v => ({ k: v ? `In ${v} min` : 'Now', v })), settings.delay, v => { settings.delay = v; saveSettings(); });
chips($('#sensChips'), SENS, settings.sens, v => { settings.sens = v; saveSettings(); if (A.det) A.det.sensitivity = v; });
$('#stopAt').value = settings.stopAt;
$('#stopAt').addEventListener('change', e => { settings.stopAt = e.target.value; saveSettings(); });
$('#keep').value = String(settings.keep);
$('#keep').addEventListener('change', async e => { settings.keep = Number(e.target.value); saveSettings(); await prune(); renderHome(); });
$('#startBtn').addEventListener('click', () => { if (Test.on) Test.stop(); Night.start(); });

async function nights() {
  const list = (await all('nights').catch(() => [])) || [];
  return list.sort((a, b) => b.created - a.created);
}

async function renderHome() {
  const list = await nights();
  // A night that never got a proper stop (tab closed, phone died): close it at its last save.
  for (const n of list) if (!n.done && !(Night.rec && Night.rec.id === n.id)) { n.end = n.saved; n.done = true; n.cutShort = true; put('nights', n).catch(() => {}); }
  const real = list.filter(n => (n.end || n.saved) > n.listenStart);
  const latest = real[0];
  $('#latest').innerHTML = latest ? (() => {
    const s = summarize(latest);
    return `<button class="hero" style="width:100%;text-align:left" data-open="${esc(latest.id)}">
      <span class="mute small">Last night · ${esc(nightLabel(latest.listenStart))}</span>
      <span class="row"><span class="big">${esc(fmtDur(s.snoreS))}</span><span class="mute" style="text-align:right">of snoring<br>${esc(s.pct)}% of ${esc(fmtDur(s.listened))}</span></span>
      <span class="row small"><span>${esc(latest.snores)} snores · ${esc(latest.clips.length)} clips</span><span style="color:var(--moon);font-weight:800">See the report ›</span></span>
    </button>`;
  })() : '';
  const recent = real.slice(0, 14).reverse();
  const maxS = Math.max(60, ...recent.map(n => summarize(n).snoreS));
  $('#trend').innerHTML = recent.length > 1 ? recent.map(n => {
    const s = summarize(n);
    return `<div title="${esc(nightLabel(n.listenStart))}: ${esc(fmtDur(s.snoreS))}"><i style="height:${Math.max(2, s.snoreS / maxS * 70)}px"></i>${esc(nightDate(n.listenStart).getDate())}</div>`;
  }).join('') : '';
  $('#trend').classList.toggle('hidden', recent.length < 2);
  $('#hist').innerHTML = real.length ? real.map(n => {
    const s = summarize(n);
    return `<button class="hrow" data-open="${esc(n.id)}"><b>${esc(nightLabel(n.listenStart, { weekday: 'short', month: 'short', day: 'numeric' }))}</b><span style="color:var(--snore);font-weight:800">${esc(fmtDur(s.snoreS))}</span>
      <span class="mute small">${esc(fmtTime(n.listenStart))} – ${esc(fmtTime(s.end))} · ${esc(n.snores)} snores</span><span class="mute small">${n.clips.length ? esc(n.clips.length) + ' clips' : ''}</span>
      <span class="bar"><i style="width:${Math.min(100, s.pct)}%"></i></span></button>`;
  }).join('') : '<p class="mute">No nights yet. Your first report shows up here in the morning.</p>';
  try { const est = await navigator.storage?.estimate?.(); if (est && est.usage) $('#storeUse').textContent = `${(est.usage / 1e6).toFixed(0)} MB used`; } catch {}
}
document.addEventListener('click', e => { const b = e.target.closest('[data-open]'); if (b) location.hash = b.dataset.open; });

async function prune() {
  const list = (await nights()).filter(n => n.clips.length);
  for (const n of list.slice(settings.keep)) {
    for (const c of n.clips) await del('clips', c.id).catch(() => {});
    n.clips = []; n.clipsPruned = true;
    await put('nights', n).catch(() => {});
  }
}

// ---------------- report ----------------
let player = null, playing = null;
async function renderReport(id) {
  const n = await get('nights', id).catch(() => null);
  if (!n) { location.hash = ''; return; }
  const s = summarize(n);
  const bins = Object.entries(n.bins).map(([k, v]) => ({ m: Number(k), c: v[0], p: v[1] }));
  let busiest = '';
  if (n.snores) {
    const byHour = {};
    for (const b of bins) { const h = new Date(n.listenStart + b.m * 60e3).getHours(); byHour[h] = (byHour[h] || 0) + b.c; }
    const h = Number(Object.entries(byHour).sort((a, b) => b[1] - a[1])[0][0]);
    const f = x => new Date(2000, 0, 1, x % 24).toLocaleTimeString([], { hour: 'numeric' });
    busiest = ` Most of it came between ${f(h)} and ${f(h + 1)}.`;
  }
  const verdict = !n.snores ? 'No snoring heard. A quiet night.'
    : s.snoreS < 60 ? `Just a little snoring: ${n.snores} snores in ${n.episodes.length} short bout${n.episodes.length > 1 ? 's' : ''}.`
    : `You snored for ${fmtDur(s.snoreS)}, ${s.pct}% of the night.${busiest}`;
  const clips = [...n.clips].sort((a, b) => a.t - b.t);
  $('#repBody').innerHTML = `
    <div class="hero">
      <div><p class="mute small">Night of</p><h1>${esc(nightLabel(n.listenStart))}</h1>
      <p class="mute small" style="margin-top:4px">Listened ${esc(fmtTime(n.listenStart))} – ${esc(fmtTime(s.end))} · ${esc(fmtDur(s.listened))}</p></div>
      <div class="row" style="align-items:flex-end"><span class="big">${esc(fmtDur(s.snoreS))}</span><span class="mute" style="text-align:right">of snoring</span></div>
      <p>${esc(verdict)}</p>
      <div class="stats">
        <div class="stat"><b>${esc(n.snores)}</b><span>snores</span></div>
        <div class="stat"><b>${esc(n.episodes.length)}</b><span>bouts · longest ${esc(fmtDur(s.longest))}</span></div>
        <div class="stat"><b>+${esc(n.loudest)} dB</b><span>loudest, over room noise</span></div>
      </div>
    </div>
    ${n.cutShort ? '<p class="note">This night ended without a stop (the page closed or the phone slept), so it may be cut short.</p>' : ''}
    ${s.gapS > 60 ? `<p class="note">Listening was paused for ${esc(fmtDur(s.gapS))} in total (shaded on the chart).</p>` : ''}
    ${n.clipErr ? '<p class="note">Some clips couldn’t be saved: the phone may be low on storage.</p>' : ''}
    <div class="card stack"><h2>Through the night</h2><div class="fig" id="fig"><svg id="chart" role="img" aria-label="Snores per 10 minutes through the night"></svg></div>
      <p class="mute small">Snores per 10 minutes. Brighter bars were louder.</p></div>
    <div class="card stack"><div class="row"><h2>Clips</h2><span class="mute small">${clips.length ? 'volume boosted to be easy to hear' : ''}</span></div>
      <div class="clips">${clips.length ? clips.map(c => `
        <div class="clip" data-clip="${esc(c.id)}">
          <button class="play" aria-label="Play clip from ${esc(fmtTime(c.t))}">${playIcon}</button>
          <div><time>${esc(fmtTime(c.t))}</time><p class="mute small">${esc(Math.round(c.dur))} s · ${esc(c.snores)} snores · +${esc(c.loud)} dB</p></div>
          <div class="acts"><button data-share aria-label="Share or save clip">${shareIcon}</button><button data-del aria-label="Delete clip">${trashIcon}</button></div>
          <div class="prog"><i></i></div>
        </div>`).join('') : `<p class="mute">${n.clipsPruned ? 'Clips from this night were cleared to save space.' : n.snores ? 'No clips were saved.' : 'Nothing to play. No snoring heard.'}</p>`}</div></div>
    <button class="btn ghost small danger" id="delNight" style="justify-self:start">Delete this night</button>`;
  const svg = $('#chart');
  const draw = () => drawChart(svg, n, bins, s.end);
  if (window.ResizeObserver) { const ro = new ResizeObserver(draw); ro.observe($('#fig')); } else draw();
  $('#delNight').onclick = () => confirmDo('Delete this night and its clips?', async () => {
    for (const c of n.clips) await del('clips', c.id).catch(() => {});
    await del('nights', n.id); location.hash = '';
  });
  $('#repBody').querySelectorAll('.clip').forEach(el => {
    const meta = n.clips.find(c => c.id === el.dataset.clip);
    el.querySelector('.play').onclick = () => play(meta, el);
    el.querySelector('[data-share]').onclick = () => shareClip(meta);
    el.querySelector('[data-del]').onclick = () => confirmDo('Delete this clip?', async () => {
      await del('clips', meta.id).catch(() => {});
      n.clips = n.clips.filter(c => c.id !== meta.id); await put('nights', n); renderReport(n.id);
    });
  });
}
const playIcon = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg>';
const pauseIcon = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4.5" height="16" rx="1" fill="currentColor"/><rect x="13.5" y="4" width="4.5" height="16" rx="1" fill="currentColor"/></svg>';
const shareIcon = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>';
const trashIcon = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';

function drawChart(svg, n, bins, end) {
  const W = svg.clientWidth, H = svg.clientHeight; if (W < 60 || H < 60) return;
  const padL = 8, padR = 8, padT = 10, padB = 26, cw = W - padL - padR, ch = H - padT - padB;
  const t0 = n.listenStart, span = Math.max(end - t0, 30 * 60e3);
  const X = t => padL + (t - t0) / span * cw;
  const B = 10;   // minutes per bar
  const agg = {};
  for (const b of bins) { const k = Math.floor(b.m / B); const a = agg[k] || (agg[k] = { c: 0, p: 0 }); a.c += b.c; a.p = Math.max(a.p, b.p); }
  const maxC = Math.max(4, ...Object.values(agg).map(a => a.c));
  const bw = Math.max(2, cw / (span / (B * 60e3)) - 2);
  let out = `<rect x="${padL}" y="${padT}" width="${cw}" height="${ch}" rx="10" fill="#121838"/>`;
  for (const g of n.gaps) { const x1 = Math.max(padL, X(g.s)), x2 = Math.min(W - padR, X(g.e)); if (x2 - x1 > 0.5) out += `<rect x="${x1}" y="${padT}" width="${x2 - x1}" height="${ch}" fill="#2a2410" opacity=".8"/>`; }
  // hour ticks
  const first = new Date(t0); first.setMinutes(0, 0, 0); first.setHours(first.getHours() + 1);
  const hours = []; for (let t = first.getTime(); t < t0 + span; t += 3600e3) hours.push(t);
  const every = W < 420 ? Math.ceil(hours.length / 5) : Math.ceil(hours.length / 9);
  hours.forEach((t, i) => {
    const x = X(t);
    out += `<line x1="${x}" x2="${x}" y1="${padT}" y2="${padT + ch}" stroke="#262f5e" stroke-dasharray="2 4"/>`;
    if (i % every === 0) out += `<text x="${x}" y="${H - 8}" fill="#97a0c8" font-size="12" text-anchor="middle">${esc(new Date(t).toLocaleTimeString([], { hour: 'numeric' }).replace(/\s/g, ''))}</text>`;
  });
  for (const [k, a] of Object.entries(agg)) {
    const x = X(t0 + Number(k) * B * 60e3) + 1, h = Math.max(3, a.c / maxC * (ch - 8));
    const col = a.p >= 25 ? '#ffc2ae' : a.p >= 15 ? '#ff8a6b' : '#c4604a';
    out += `<rect x="${x}" y="${padT + ch - h}" width="${bw}" height="${h}" rx="2" fill="${col}"><title>${a.c} snores</title></rect>`;
  }
  if (!bins.length) out += `<text x="${padL + cw / 2}" y="${padT + ch / 2 + 5}" fill="#97a0c8" font-size="14" text-anchor="middle">No snoring heard</text>`;
  svg.innerHTML = out;
}

async function clipFile(meta) {
  const rec = await get('clips', meta.id);
  if (!rec) return null;
  const d = new Date(meta.t), p = x => String(x).padStart(2, '0');
  const name = `snore-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.wav`;
  return new File([rec.data], name, { type: 'audio/wav' });
}
async function play(meta, el) {
  if (playing && playing.meta === meta) { player.paused ? player.play() : player.pause(); return; }
  stopPlayer();
  const f = await clipFile(meta); if (!f) return;
  const p = player = new Audio(URL.createObjectURL(f));
  playing = { meta, el };
  const btn = el.querySelector('.play'), bar = el.querySelector('.prog i');
  p.onplay = () => { btn.innerHTML = pauseIcon; };
  p.onpause = () => { btn.innerHTML = playIcon; };
  p.ontimeupdate = () => { bar.style.width = (p.currentTime / (p.duration || meta.dur) * 100) + '%'; };
  p.onended = () => { bar.style.width = '0'; btn.innerHTML = playIcon; };
  p.play().catch(() => {});
}
function stopPlayer() {
  if (!player) return;
  player.pause(); URL.revokeObjectURL(player.src);
  if (playing) { playing.el.querySelector('.play').innerHTML = playIcon; playing.el.querySelector('.prog i').style.width = '0'; }
  player = null; playing = null;
}
async function shareClip(meta) {
  const f = await clipFile(meta); if (!f) return;
  try { if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: 'Snore clip' }); return; } }
  catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
}

function confirmDo(text, fn) {
  const d = $('#confirmDlg');
  $('#confirmText').textContent = text;
  $('#cYes').onclick = async () => { d.close(); await fn(); };
  $('#cNo').onclick = () => d.close();
  if (d.showModal) d.showModal(); else fn();
}

// ---------------- routing ----------------
function show(view) {
  $('#home').classList.toggle('hidden', view !== 'home');
  $('#report').classList.toggle('hidden', view !== 'report');
  $('#night').classList.toggle('hidden', view !== 'night');
}
$('#backBtn').addEventListener('click', () => { location.hash = ''; });
async function route() {
  if (Night.active) return show('night');
  stopPlayer();
  const id = location.hash.slice(1);
  if (id && id[0] === 'n') { show('report'); await renderReport(id); scrollTo(0, 0); }
  else { show('home'); await renderHome(); }
}
addEventListener('hashchange', route);

// ---------------- environment checks ----------------
{
  const w = [];
  if (!window.isSecureContext) w.push('This page needs https for the microphone.');
  else if (!navigator.mediaDevices?.getUserMedia) w.push('This browser can’t use the microphone. Try Safari on iPhone or Chrome on Android.');
  if (!('wakeLock' in navigator)) w.push('This browser can’t keep the screen on by itself. Before bed, set Auto-Lock / Screen timeout to Never, or the phone will stop listening when it locks.');
  if (w.length) { $('#envWarn').innerHTML = w.map(esc).join('<br>'); $('#envWarn').classList.remove('hidden'); }
  try { navigator.storage?.persist?.(); } catch {}
}
route();
}
