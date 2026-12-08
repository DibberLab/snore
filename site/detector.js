/* Snore detector. Pure JS, no DOM: runs in the browser and in Node tests.
 *
 * How it decides something is a snore:
 *  1. Everything is judged in the snore band (60-450 Hz). A white/pink noise
 *     machine puts most of its energy above that, so it barely raises the bar.
 *  2. Room noise floor, per band = 20th percentile of the last 60 s of 50 ms
 *     block levels. Steady noise (fan, AC, noise machine) becomes the floor.
 *  3. A "sound" is a run of blocks whose snore-band level is more than
 *     sensitivity dB above the snore-band floor.
 *  4. It is snore-like if it lasts 0.3-4 s and most of its energy ABOVE the
 *     floor is in the snore band. Subtracting the floor first means loud
 *     background hiss doesn't make a snore look high-pitched.
 *  5. Snoring is rhythmic: an episode starts once 3 snore-like sounds arrive
 *     1.8-10 s apart (one per breath). Lone bumps, coughs and talking don't.
 */
(function (root) {
  'use strict';

  const BLOCK_S = 0.05;
  const HIST_BLOCKS = 1200;        // 60 s of history for the noise floor
  const MIN_DUR = 0.3, MAX_DUR = 4.0;
  const GAP_MIN = 1.8, GAP_MAX = 10;
  const HANG_BLOCKS = 4;           // 200 ms of quiet ends a sound
  const SEQ_NEEDED = 3;

  class SnoreDetector {
    constructor(sampleRate, opts = {}) {
      this.sr = sampleRate;
      this.block = Math.max(1, Math.round(sampleRate * BLOCK_S));
      this.blockS = this.block / sampleRate;
      this.sensitivity = opts.sensitivity ?? 10;   // dB above room noise
      this.minLowRatio = opts.minLowRatio ?? 0.45;  // share of energy < ~450 Hz
      this.hpA = Math.exp(-2 * Math.PI * 60 / sampleRate);
      this.lpA = Math.exp(-2 * Math.PI * 450 / sampleRate);
      this.hpS = 0; this.lp1 = 0; this.lp2 = 0;
      this.acc = 0; this.accLow = 0; this.n = 0;
      this.t = 0;                                   // seconds of audio processed
      this.hist = new Float32Array(HIST_BLOCKS);      // snore-band level history
      this.histAll = new Float32Array(HIST_BLOCKS);   // full-band level history
      this.hi = 0; this.hfill = 0; this.sinceFloor = 0;
      this.floor = null;      // snore-band floor, dB
      this.floorAll = null;   // full-band floor, dB
      this.level = -100;
      this.ev = null;
      this.seq = [];
      this.episode = null;
      // callbacks
      this.onSound = null;          // (sound) every sound, snore-like or not
      this.onSnore = null;          // (sound, episode) each snore inside an episode
      this.onEpisodeStart = null;   // (episode)
      this.onEpisodeEnd = null;     // (episode)
    }

    get threshold() { return (this.floor ?? -60) + this.sensitivity; }
    get inSound() { return !!this.ev; }
    get inEpisode() { return !!this.episode; }

    process(samples) {
      const hpA = this.hpA, lpA = this.lpA;
      let hpS = this.hpS, lp1 = this.lp1, lp2 = this.lp2;
      for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        hpS = hpA * hpS + (1 - hpA) * x;
        const y = x - hpS;                  // drop < 60 Hz rumble/hum
        lp1 = lpA * lp1 + (1 - lpA) * y;
        lp2 = lpA * lp2 + (1 - lpA) * lp1;  // 2-pole low band
        this.acc += y * y;
        this.accLow += lp2 * lp2;
        if (++this.n === this.block) {
          this.hpS = hpS; this.lp1 = lp1; this.lp2 = lp2;
          this._block(this.acc, this.accLow);
          this.acc = 0; this.accLow = 0; this.n = 0;
        }
      }
      this.hpS = hpS; this.lp1 = lp1; this.lp2 = lp2;
    }

    _block(e, eLow) {
      this.t += this.blockS;
      const db = 10 * Math.log10(eLow / this.block + 1e-12);
      this.level = db;
      this.hist[this.hi] = db;
      this.histAll[this.hi] = 10 * Math.log10(e / this.block + 1e-12);
      this.hi = (this.hi + 1) % HIST_BLOCKS;
      if (this.hfill < HIST_BLOCKS) this.hfill++;
      if (this.floor === null || ++this.sinceFloor >= 20) { this._updateFloor(); this.sinceFloor = 0; }
      if (this.hfill < 40) return;          // 2 s warm-up before judging anything

      const loud = db > this.threshold;
      if (loud) {
        if (!this.ev) this.ev = { start: this.t - this.blockS, e: 0, eLow: 0, n: 0, peak: -100, quiet: 0,
          floor: this.floor, fLowE: this.block * 10 ** (this.floor / 10), fAllE: this.block * 10 ** (this.floorAll / 10) };
        this.ev.quiet = 0;
      }
      if (this.ev) {
        this.ev.e += e; this.ev.eLow += eLow; this.ev.n++;
        if (db > this.ev.peak) this.ev.peak = db;
        if (!loud && ++this.ev.quiet >= HANG_BLOCKS) this._endSound();
      }
      this._checkTimeouts();
    }

    _updateFloor() {
      const n = this.hfill, pct = h => Array.prototype.slice.call(h, 0, n).sort((x, y) => x - y)[Math.floor(n * 0.2)];
      this.floor = Math.max(pct(this.hist), -100);
      this.floorAll = Math.max(pct(this.histAll), -100);
    }

    _endSound() {
      const ev = this.ev; this.ev = null;
      const end = this.t - ev.quiet * this.blockS;
      // share of the energy above the background that is in the snore band
      const xLow = Math.max(0, ev.eLow - ev.n * ev.fLowE), xAll = ev.e - ev.n * ev.fAllE;
      const s = {
        start: ev.start, end, dur: end - ev.start,
        lowRatio: xAll > 0 ? Math.min(1, xLow / xAll) : 0,
        loud: ev.peak - ev.floor,             // dB above room noise
      };
      s.snoreLike = s.dur >= MIN_DUR && s.dur <= MAX_DUR && s.lowRatio >= this.minLowRatio;
      this.onSound && this.onSound(s);
      if (s.snoreLike) this._addSnoreLike(s);
    }

    _addSnoreLike(s) {
      const last = this.seq[this.seq.length - 1];
      if (last) {
        const gap = s.start - last.start;
        if (gap < GAP_MIN) return;            // second half of the same breath
        if (gap > GAP_MAX) { this._endEpisode(); this.seq = []; }
      }
      this.seq.push(s);
      if (this.episode) {
        this.episode.snores.push(s); this.episode.end = s.end;
        this.episode.peak = Math.max(this.episode.peak, s.loud);
        this.onSnore && this.onSnore(s, this.episode);
      } else if (this.seq.length >= SEQ_NEEDED) {
        const sn = this.seq.slice(-SEQ_NEEDED);
        this.episode = { start: sn[0].start, end: s.end, snores: sn, peak: Math.max(...sn.map(x => x.loud)) };
        this.onEpisodeStart && this.onEpisodeStart(this.episode);
        if (this.onSnore) for (const x of sn) this.onSnore(x, this.episode);
      }
      if (this.seq.length > 50) this.seq.splice(0, this.seq.length - SEQ_NEEDED);
    }

    _checkTimeouts() {
      const last = this.seq[this.seq.length - 1];
      if (last && !this.ev && this.t - last.start > GAP_MAX) { this._endEpisode(); this.seq = []; }
    }

    _endEpisode() {
      if (!this.episode) return;
      const ep = this.episode; this.episode = null;
      this.onEpisodeEnd && this.onEpisodeEnd(ep);
    }

    /** Close any open episode (call when stopping). */
    flush() { if (this.ev) this._endSound(); this._endEpisode(); this.seq = []; }
  }

  root.SnoreDetector = SnoreDetector;
  if (typeof module !== 'undefined' && module.exports) module.exports = { SnoreDetector };
})(typeof self !== 'undefined' ? self : globalThis);
