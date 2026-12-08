// Synthetic-audio checks for site/detector.js.  Run: node test/detector.test.js
const assert = require('assert');
const { SnoreDetector } = require('../site/detector.js');

const SR = 48000;
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

function render(seconds, add) {
  const x = new Float32Array(SR * seconds);
  for (let i = 0; i < x.length; i++) x[i] = 0.003 * rnd();        // room noise
  add && add(x);
  return x;
}
// Snore: ~100 Hz buzz, harmonics rolling off fast, breathy envelope.
function snore(x, at, dur, amp, f0 = 100) {
  const s0 = Math.floor(at * SR), n = Math.floor(dur * SR);
  let lp = 0;
  for (let i = 0; i < n && s0 + i < x.length; i++) {
    const t = i / SR, env = Math.sin(Math.PI * i / n) ** 1.5;
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / (h * h);
    v += 0.15 * rnd();
    lp = 0.9 * lp + 0.1 * v;
    x[s0 + i] += amp * env * (0.7 * v + 0.3 * lp);
  }
}
// Speech-ish: 180 Hz voice with energy pushed into 700-2500 Hz formants.
function talk(x, at, dur, amp) {
  const s0 = Math.floor(at * SR), n = Math.floor(dur * SR);
  for (let i = 0; i < n && s0 + i < x.length; i++) {
    const t = i / SR, env = Math.sin(Math.PI * i / n);
    let v = 0;
    for (let h = 1; h <= 16; h++) {
      const f = 180 * h, formant = Math.exp(-(((f - 900) / 300) ** 2)) + Math.exp(-(((f - 2200) / 400) ** 2));
      v += (0.15 / h + formant) * Math.sin(2 * Math.PI * f * t);
    }
    x[s0 + i] += amp * env * v * 0.4;
  }
}
function run(x, sens = 10) {
  const d = new SnoreDetector(SR, { sensitivity: sens });
  const out = { sounds: [], snores: [], episodes: [] };
  d.onSound = s => out.sounds.push(s);
  d.onSnore = s => out.snores.push(s);
  d.onEpisodeEnd = e => out.episodes.push(e);
  for (let i = 0; i < x.length; i += 2048) d.process(x.subarray(i, i + 2048)); // like the worklet
  d.flush();
  return out;
}

// 1. Rhythmic snoring is found: 10 snores, every 4 s, starting at 10 s.
{
  const r = run(render(60, x => { for (let k = 0; k < 10; k++) snore(x, 10 + k * 4, 1.2, 0.06); }));
  console.log('snoring:', r.snores.length, 'snores,', r.episodes.length, 'episode(s); lowRatio',
    r.sounds.map(s => s.lowRatio.toFixed(2)).join(' '));
  assert.ok(r.snores.length >= 9, 'should count nearly all 10 snores');
  assert.strictEqual(r.episodes.length, 1);
  assert.ok(Math.abs(r.episodes[0].start - 10) < 0.3, 'episode starts at the first snore');
}
// 2. Quiet snoring (about 14 dB over a quiet room) is still found at default sensitivity.
{
  const r = run(render(60, x => { for (let k = 0; k < 8; k++) snore(x, 5 + k * 5, 1.0, 0.012); }));
  console.log('quiet snoring:', r.snores.length, 'snores, loud', r.snores.map(s => s.loud.toFixed(1)).join(' '));
  assert.ok(r.snores.length >= 6);
}
// 3. Talking is not snoring.
{
  const r = run(render(60, x => { let t = 5; while (t < 55) { talk(x, t, 0.25 + Math.abs(rnd()) * 0.4, 0.05); t += 0.4 + Math.abs(rnd()) * 0.8; } }));
  console.log('talking:', r.sounds.length, 'sounds,', r.snores.length, 'snores; lowRatio',
    r.sounds.slice(0, 8).map(s => s.lowRatio.toFixed(2)).join(' '));
  assert.strictEqual(r.snores.length, 0);
}
// 4. A few random low thumps (not rhythmic) are not snoring.
{
  const r = run(render(90, x => { for (const at of [10, 31, 33.2, 60, 75]) snore(x, at, 0.6, 0.06, 70); }));
  console.log('random thumps:', r.snores.length, 'snores');
  assert.strictEqual(r.snores.length, 0);
}
// 5. A loud steady fan turning on raises the floor; nothing is counted.
{
  const r = run(render(90, x => { for (let i = SR * 20; i < x.length; i++) x[i] += 0.03 * rnd(); }));
  console.log('fan on:', r.sounds.length, 'sounds,', r.snores.length, 'snores');
  assert.strictEqual(r.snores.length, 0);
}
// 6. Snoring over that fan is still found once the floor settles.
{
  const r = run(render(120, x => {
    for (let i = 0; i < x.length; i++) x[i] += 0.01 * rnd();
    for (let k = 0; k < 12; k++) snore(x, 60 + k * 4.5, 1.3, 0.08);
  }));
  console.log('snoring over fan:', r.snores.length, 'snores');
  assert.ok(r.snores.length >= 10);
}
// 7. Two separate bouts make two episodes.
{
  const r = run(render(120, x => { for (let k = 0; k < 5; k++) snore(x, 5 + k * 4, 1, 0.05); for (let k = 0; k < 5; k++) snore(x, 70 + k * 4, 1, 0.05); }));
  console.log('two bouts:', r.episodes.length, 'episodes');
  assert.strictEqual(r.episodes.length, 2);
}

// ---- Noise machine cases: the machine is LOUDER overall than the snores. ----
function noiseMachine(kind, rms) {
  return x => {
    const y = new Float32Array(x.length);
    let b0 = 0, b1 = 0, b2 = 0, br = 0;
    for (let i = 0; i < x.length; i++) {
      const w = rnd();
      if (kind === 'white') y[i] = w;
      else if (kind === 'pink') { b0 = 0.99765 * b0 + w * 0.0990460; b1 = 0.96300 * b1 + w * 0.2965164; b2 = 0.57000 * b2 + w * 1.0526913; y[i] = b0 + b1 + b2 + w * 0.1848; }
      else { br = 0.998 * br + w * 0.05; y[i] = br; }  // brown
    }
    let e = 0; for (let i = 0; i < y.length; i++) e += y[i] * y[i];
    const g = rms / Math.sqrt(e / y.length);
    for (let i = 0; i < x.length; i++) x[i] += y[i] * g;
  };
}
const snoreRms = (() => { const x = new Float32Array(SR * 3); const save = seed; snore(x, 0.5, 1.2, 0.03); seed = save; let e = 0, n = 0; for (let i = SR * 0.5; i < SR * 1.7; i++) { e += x[i] * x[i]; n++; } return Math.sqrt(e / n); })();
// Loudness of the machine vs the snores (overall, at the phone) that each setting must cope with.
const cases = [
  { kind: 'white', rel: 9, sens: 10 },   // white hiss barely touches the snore band
  { kind: 'pink', rel: -3, sens: 10 }, { kind: 'pink', rel: 0, sens: 7 },
  { kind: 'brown', rel: -3, sens: 10 }, { kind: 'brown', rel: 3, sens: 7 },
];
for (const { kind, rel, sens } of cases) {
  const rms = snoreRms * 10 ** (rel / 20), label = `${kind} machine ${rel >= 0 ? '+' : ''}${rel} dB vs snores, sensitivity ${sens}:`;
  const r = run(render(150, x => { noiseMachine(kind, rms)(x); for (let k = 0; k < 15; k++) snore(x, 70 + k * 4.5, 1.2, 0.03); }), sens);
  const q = run(render(150, noiseMachine(kind, rms)), sens);
  const t = run(render(120, x => { noiseMachine(kind, rms)(x); let at = 65; while (at < 115) { talk(x, at, 0.25 + Math.abs(rnd()) * 0.4, 0.08); at += 0.4 + Math.abs(rnd()) * 0.8; } }), sens);
  const th = run(render(150, x => { noiseMachine(kind, rms)(x); for (const at of [70, 85, 88, 110, 131]) snore(x, at, 0.6, 0.06, 70); }), sens);
  console.log(label, `${r.snores.length}/15 snores found; false: machine alone ${q.snores.length}, talking ${t.snores.length}, thumps ${th.snores.length}`);
  assert.ok(r.snores.length >= 12, label + ' should find most snores');
  assert.strictEqual(q.snores.length + t.snores.length + th.snores.length, 0, label + ' false positives');
}
// High sensitivity in a quiet room: still no false snores from talking or thumps.
{
  const t = run(render(60, x => { let at = 5; while (at < 55) { talk(x, at, 0.25 + Math.abs(rnd()) * 0.4, 0.05); at += 0.4 + Math.abs(rnd()) * 0.8; } }), 7);
  const th = run(render(90, x => { for (const at of [10, 31, 33.2, 60, 75]) snore(x, at, 0.6, 0.06, 70); }), 7);
  console.log('high sensitivity, quiet room: talking', t.snores.length, 'thumps', th.snores.length);
  assert.strictEqual(t.snores.length + th.snores.length, 0);
}
console.log('all detector tests passed');
