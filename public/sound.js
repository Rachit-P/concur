// Tiny synthesised sound effects (Web Audio, no files): a sad trombone and a dhol beat.
// Browsers only allow audio after a user gesture, so the context is created on the first tap.
// Muting is remembered on this device.
const MUTE_KEY = 'concur.muted';
let ctx = null;

export const isMuted = () => localStorage.getItem(MUTE_KEY) === '1';
export function setMuted(on) {
  if (on) localStorage.setItem(MUTE_KEY, '1');
  else localStorage.removeItem(MUTE_KEY);
}

function unlock() {
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
  } catch { /* no audio on this device */ }
}
document.addEventListener('pointerdown', unlock, { passive: true });
document.addEventListener('keydown', unlock);

// Test hook: which cue was asked for, and how many so far.
function mark(name) {
  document.body.dataset.lastSound = name;
  document.body.dataset.soundCount = String(Number(document.body.dataset.soundCount || 0) + 1);
}

function ready() {
  if (isMuted() || !ctx) return null;
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

// "Wah wah wah waaah": four falling notes, the last one long with a wobble.
export function playTrombone() {
  mark('trombone');
  const c = ready();
  if (!c) return;
  const t0 = c.currentTime + 0.05;
  const out = c.createGain();
  out.gain.value = 0.22;
  const lp = c.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 1100;
  lp.connect(out).connect(c.destination);
  const notes = [[293.7, 0, 0.42], [277.2, 0.45, 0.42], [261.6, 0.9, 0.42], [246.9, 1.35, 1.25]];
  notes.forEach(([f, at, dur], i) => {
    const o = c.createOscillator();
    o.type = 'sawtooth';
    const g = c.createGain();
    const s = t0 + at;
    o.frequency.setValueAtTime(f, s);
    if (i === notes.length - 1) {
      // wobble and droop on the final note
      const lfo = c.createOscillator();
      const depth = c.createGain();
      lfo.frequency.value = 6;
      depth.gain.value = 7;
      lfo.connect(depth).connect(o.frequency);
      lfo.start(s); lfo.stop(s + dur);
      o.frequency.linearRampToValueAtTime(f * 0.94, s + dur);
    }
    g.gain.setValueAtTime(0.0001, s);
    g.gain.exponentialRampToValueAtTime(1, s + 0.04);
    g.gain.setValueAtTime(1, s + dur - 0.12);
    g.gain.exponentialRampToValueAtTime(0.0001, s + dur);
    o.connect(g).connect(lp);
    o.start(s); o.stop(s + dur + 0.02);
  });
}

// Dhol: "Tim Luck Luck Tim" three times (~2.6 s). Tim = deep bass hit, Luck = sharp treble slap.
export function playDhol() {
  mark('dhol');
  const c = ready();
  if (!c) return;
  const out = c.createGain();
  out.gain.value = 0.6;
  out.connect(c.destination);
  const bass = (t) => {
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(48, t + 0.28);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + 0.4);
  };
  const slap = (t) => {
    // short noise burst through a band-pass, plus a quick high "tak" tone
    const len = Math.floor(c.sampleRate * 0.09);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const n = c.createBufferSource();
    n.buffer = buf;
    const bp = c.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800;
    bp.Q.value = 1.2;
    const gn = c.createGain();
    gn.gain.value = 0.7;
    n.connect(bp).connect(gn).connect(out);
    n.start(t);
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(520, t);
    o.frequency.exponentialRampToValueAtTime(330, t + 0.08);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + 0.12);
  };
  const t0 = c.currentTime + 0.05;
  const bar = 0.86; // one "Tim Luck Luck Tim"
  for (let b = 0; b < 3; b++) {
    const s = t0 + b * bar;
    bass(s);            // Tim
    slap(s + 0.2);      // Luck
    slap(s + 0.36);     // Luck
    bass(s + 0.56);     // Tim
  }
}
