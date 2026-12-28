// Audio-reactive visualiser drawn on a canvas from the engine's analyser.
// Styles: bars, wave, circle, record (a spinning vinyl, works without the engine)
// and heartbeat (an ECG trace that beats with the music).
import * as P from './player.js';

export const DEFAULT_COLORS = ['#D7261E', '#F6ECDD'];

/* ---------- colours from album art ---------- */
function rgb2hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
}

function pickColors(data) {
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, h: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const [h, s, l] = rgb2hsl(data[i], data[i + 1], data[i + 2]);
    if (s < 0.25 || l < 0.18 || l > 0.85) continue;
    const w = s * (1 - Math.abs(l - 0.5));
    const b = buckets[Math.min(11, Math.floor(h * 12))];
    b.w += w;
    b.h += h * w;
  }
  const ranked = buckets.filter((b) => b.w > 0).map((b) => ({ w: b.w, h: b.h / b.w })).sort((a, b) => b.w - a.w);
  if (!ranked.length || ranked[0].w < 1) return DEFAULT_COLORS;
  const h1 = ranked[0].h;
  const second = ranked.find((r, i) => i > 0 && Math.abs(r.h - h1) > 0.08 && r.w > ranked[0].w * 0.15);
  const h2 = second ? second.h : (h1 + 0.08) % 1;
  return [`hsl(${Math.round(h1 * 360)} 85% 58%)`, `hsl(${Math.round(h2 * 360)} 80% 68%)`];
}

export function extractColors(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = c.height = 24;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.drawImage(img, 0, 0, 24, 24);
        resolve(pickColors(x.getImageData(0, 0, 24, 24).data));
      } catch { resolve(DEFAULT_COLORS); }
    };
    img.onerror = () => resolve(DEFAULT_COLORS);
    img.src = url;
  });
}

// Styles that can draw without the enhanced audio engine
export const NEEDS_ENGINE = { bars: true, wave: true, circle: true, record: false, heartbeat: true };

/* ---------- drawing ---------- */
export function createViz(canvas) {
  const g = canvas.getContext('2d');
  const opts = { style: 'bars', colors: DEFAULT_COLORS, cover: null };
  let W = 0, H = 0, dpr = 1;
  let raf = 0, running = false, idleFrames = 0, rot = 0;
  let bars = [], caps = [];
  let freq = null, wave = null;
  let lastT = 0;

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = canvas.clientWidth;
    H = canvas.clientHeight;
    canvas.width = Math.max(1, Math.floor(W * dpr));
    canvas.height = Math.max(1, Math.floor(H * dpr));
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    ecg.reset();
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);

  // Group FFT bins into n log-spaced bands (0..1)
  function bands(an, n) {
    const sr = P.sampleRate() || 44100;
    const binHz = sr / an.fftSize;
    const fmin = 45, fmax = Math.min(16000, sr / 2 * 0.95);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const f0 = fmin * Math.pow(fmax / fmin, i / n);
      const f1 = fmin * Math.pow(fmax / fmin, (i + 1) / n);
      const a = Math.max(1, Math.floor(f0 / binHz));
      const b = Math.max(a + 1, Math.ceil(f1 / binHz));
      let m = 0, sum = 0;
      for (let k = a; k < b && k < freq.length; k++) { sum += freq[k]; if (freq[k] > m) m = freq[k]; }
      const v = (m * 0.6 + (sum / (b - a)) * 0.4) / 255;
      out[i] = Math.min(1, v * (0.78 + 0.45 * (i / n)));   // gentle tilt: highs are naturally quieter
    }
    return out;
  }

  // Average loudness of the lowest bands (kick drum / bass), 0..1
  function bassLevel(an) {
    if (!an || !freq) return 0;
    const sr = P.sampleRate() || 44100;
    const binHz = sr / an.fftSize;
    const a = Math.max(1, Math.floor(40 / binHz)), b = Math.max(a + 1, Math.ceil(140 / binHz));
    let s = 0;
    for (let k = a; k < b; k++) s += freq[k];
    return s / ((b - a) * 255);
  }

  function smoothBars(vals) {
    if (bars.length !== vals.length) { bars = vals.map(() => 0); caps = vals.map(() => 0); }
    for (let i = 0; i < vals.length; i++) {
      bars[i] = vals[i] > bars[i] ? vals[i] : bars[i] * 0.9 + vals[i] * 0.1;
      caps[i] = Math.max(bars[i], caps[i] - 0.007);
    }
  }

  function roundRect(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  function drawBars(an) {
    const [c1, c2] = opts.colors;
    const n = Math.max(24, Math.min(48, Math.floor(W / 11)));
    smoothBars(bands(an, n));
    const padB = Math.min(36, H * 0.1);
    const maxH = H - padB - H * 0.08;
    const gap = Math.max(2, W * 0.008);
    const bw = (W - gap * (n + 1)) / n;
    const grad = g.createLinearGradient(0, H - padB, 0, H - padB - maxH);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    for (let i = 0; i < n; i++) {
      const h = Math.max(3, bars[i] * maxH);
      const x = gap + i * (bw + gap);
      g.fillStyle = grad;
      roundRect(x, H - padB - h, bw, h, bw / 2);
      g.fill();
      g.fillStyle = c2;
      g.globalAlpha = 0.85;
      g.fillRect(x, H - padB - caps[i] * maxH - 6, bw, 2.5);
      g.globalAlpha = 1;
    }
  }

  function drawWave(an) {
    const [c1, c2] = opts.colors;
    an.getByteTimeDomainData(wave);
    const cy = (H - Math.min(36, H * 0.1)) / 2 + H * 0.04;
    const amp = H * 0.3;
    const grad = g.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    const step = Math.max(1, Math.floor(wave.length / 220));
    for (const [alpha, mirror, width] of [[1, 1, 3], [0.3, -1, 2]]) {
      g.beginPath();
      for (let i = 0, k = 0; i < wave.length; i += step, k++) {
        const x = (i / (wave.length - 1)) * W;
        const y = cy + mirror * ((wave[i] / 128) - 1) * amp;
        if (k === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.lineJoin = 'round';
      g.lineWidth = width;
      g.strokeStyle = grad;
      g.globalAlpha = alpha;
      g.shadowColor = c1;
      g.shadowBlur = alpha === 1 ? 16 : 0;
      g.stroke();
    }
    g.globalAlpha = 1;
    g.shadowBlur = 0;
  }

  function drawCircle(an) {
    const [c1, c2] = opts.colors;
    const n = 64;
    smoothBars(bands(an, n));
    const bass = (bars[0] + bars[1] + bars[2] + bars[3]) / 4;
    const cx = W / 2, cy = (H - Math.min(40, H * 0.12)) / 2;
    const size = Math.min(W, H);
    const r0 = size * 0.22 * (1 + bass * 0.1);
    rot += 0.002 + bass * 0.01;
    const grad = g.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    g.lineCap = 'round';
    g.lineWidth = Math.max(2, size * 0.014);
    g.strokeStyle = grad;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + rot - Math.PI / 2;
      const len = 3 + bars[i] * size * 0.2;
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      g.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len));
      g.stroke();
    }
    g.beginPath();
    g.arc(cx, cy, r0 - size * 0.02, 0, Math.PI * 2);
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.fill();
    g.lineWidth = 2;
    g.strokeStyle = c1;
    g.globalAlpha = 0.5 + bass * 0.5;
    g.stroke();
    g.globalAlpha = 1;
  }

  /* ---- Record: the Pulse logo come to life ---- */
  const rec = { angle: 0, speed: 0, arm: 0, glow: 0, img: null, imgUrl: null };
  const RPM = 33.333;
  function loadCover() {
    if (opts.cover === rec.imgUrl) return;
    rec.imgUrl = opts.cover;
    rec.img = null;
    if (!opts.cover) return;
    const img = new Image();
    img.onload = () => { if (rec.imgUrl === opts.cover) rec.img = img; };
    img.src = opts.cover;
  }

  // returns true while something is still moving
  function drawRecord(an, dt) {
    const [c1] = opts.colors;
    const playing = !P.audio.paused;
    loadCover();
    // spin up / slow down like a real turntable
    const target = playing ? (RPM / 60) * Math.PI * 2 : 0;
    rec.speed += (target - rec.speed) * Math.min(1, dt * (playing ? 2.2 : 1.6));
    if (Math.abs(rec.speed) < 0.002) rec.speed = 0;
    rec.angle = (rec.angle + rec.speed * dt) % (Math.PI * 2);
    rec.arm += ((playing ? 1 : 0) - rec.arm) * Math.min(1, dt * 3);
    const bass = playing && an ? bassLevel(an) : 0;
    rec.glow += (bass - rec.glow) * Math.min(1, dt * 10);

    const size = Math.min(W, H - Math.min(40, H * 0.1));
    const R = size * 0.40;
    const cx = W / 2 - size * 0.05, cy = (H - Math.min(40, H * 0.1)) / 2 + size * 0.02;

    // shadow + glowing rim
    g.save();
    g.shadowColor = c1;
    g.shadowBlur = 18 + rec.glow * 40;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2);
    g.fillStyle = '#060606'; g.fill();
    g.restore();
    g.lineWidth = Math.max(2, R * 0.025);
    g.strokeStyle = c1;
    g.globalAlpha = 0.65 + rec.glow * 0.35;
    g.beginPath(); g.arc(cx, cy, R - g.lineWidth / 2, 0, Math.PI * 2); g.stroke();
    g.globalAlpha = 1;

    // grooves (static, like the real thing: the light doesn't turn)
    g.lineWidth = 1;
    for (let r = R * 0.94; r > R * 0.40; r -= R * 0.022) {
      g.strokeStyle = `rgba(255,255,255,${0.035 + ((r / R * 37) % 3 < 1 ? 0.04 : 0)})`;
      g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
    }
    // sheen: two soft light reflections, fixed in place (stacked thin wedges = feathered edges)
    const grd = g.createRadialGradient(cx, cy, R * 0.38, cx, cy, R * 0.97);
    grd.addColorStop(0, 'rgba(255,255,255,0)');
    grd.addColorStop(0.55, 'rgba(255,255,255,0.028)');
    grd.addColorStop(1, 'rgba(255,255,255,0.008)');
    g.fillStyle = grd;
    for (const base of [-Math.PI * 0.78, Math.PI * 0.22]) {
      for (const w of [0.42, 0.32, 0.23, 0.15, 0.08]) {
        g.beginPath(); g.moveTo(cx, cy);
        g.arc(cx, cy, R * 0.97, base - w, base + w);
        g.closePath(); g.fill();
      }
    }

    // label (turns with the record)
    const L = R * 0.36;
    g.save();
    g.translate(cx, cy);
    g.rotate(rec.angle);
    g.beginPath(); g.arc(0, 0, L, 0, Math.PI * 2); g.closePath();
    g.save();
    g.clip();
    if (rec.img) {
      const s = Math.max((L * 2) / rec.img.width, (L * 2) / rec.img.height);
      g.drawImage(rec.img, -rec.img.width * s / 2, -rec.img.height * s / 2, rec.img.width * s, rec.img.height * s);
      g.fillStyle = 'rgba(0,0,0,0.12)'; g.fillRect(-L, -L, L * 2, L * 2);
    } else {
      g.fillStyle = '#0b0b0b'; g.fillRect(-L, -L, L * 2, L * 2);
      const t = L * 0.42;                                  // the red play triangle from the logo
      g.fillStyle = '#E5241C';
      g.beginPath(); g.moveTo(-t * 0.55, -t * 0.75); g.lineTo(t * 0.85, 0); g.lineTo(-t * 0.55, t * 0.75); g.closePath(); g.fill();
    }
    g.restore();
    g.lineWidth = Math.max(2, L * 0.07);
    g.strokeStyle = '#E5241C';
    g.globalAlpha = 0.9;
    g.beginPath(); g.arc(0, 0, L - g.lineWidth / 2, 0, Math.PI * 2); g.stroke();
    g.globalAlpha = 1;
    // spindle hole
    g.fillStyle = '#1a1a1a';
    g.beginPath(); g.arc(0, 0, Math.max(2, R * 0.025), 0, Math.PI * 2); g.fill();
    g.restore();

    // tonearm: lifts off the record when paused
    const px = cx + R * 1.02, py = cy - R * 0.92;          // pivot
    const restA = 1.52, playA = 2.12;                        // radians from +x (pointing down-left)
    const a = restA + (playA - restA) * rec.arm;
    const len = R * 1.18;
    const ex = px + Math.cos(a) * len, ey = py + Math.sin(a) * len;
    g.save();
    // base
    const bg2 = g.createRadialGradient(px - R * 0.04, py - R * 0.04, 1, px, py, R * 0.16);
    bg2.addColorStop(0, '#9a9a9a'); bg2.addColorStop(1, '#262626');
    g.fillStyle = bg2;
    g.beginPath(); g.arc(px, py, R * 0.15, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#cfcfcf';
    g.beginPath(); g.arc(px, py, R * 0.085, 0, Math.PI * 2); g.fill();
    // arm
    g.lineCap = 'round';
    g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = 8; g.shadowOffsetY = 3 + (1 - rec.arm) * 6;
    g.strokeStyle = '#b9b9b9'; g.lineWidth = Math.max(3, R * 0.035);
    g.beginPath(); g.moveTo(px, py); g.lineTo(ex, ey); g.stroke();
    // headshell
    g.translate(ex, ey); g.rotate(a);
    g.fillStyle = '#8c8c8c';
    roundRect(-R * 0.02, -R * 0.055, R * 0.2, R * 0.11, R * 0.02); g.fill();
    g.shadowBlur = 0; g.shadowOffsetY = 0;
    // needle light
    g.fillStyle = '#ff2a20';
    g.shadowColor = '#ff2a20'; g.shadowBlur = 10 + rec.glow * 20;
    g.globalAlpha = 0.5 + rec.arm * 0.5;
    g.beginPath(); g.moveTo(R * 0.17, R * 0.06); g.lineTo(R * 0.21, R * 0.06); g.lineTo(R * 0.19, R * 0.12); g.closePath(); g.fill();
    g.restore();

    return rec.speed !== 0 || Math.abs(rec.arm - (playing ? 1 : 0)) > 0.002 || rec.glow > 0.01;
  }

  /* ---- Heartbeat: an ECG monitor that beats with the music ---- */
  const ecg = {
    ys: [], head: 0, pending: [], avg: 0, last: 0, rings: [], acc: 0,
    reset() { this.ys = []; this.head = 0; this.pending = []; this.rings = []; this.acc = 0; },
  };
  // one heartbeat: P wave, QRS spike, T wave (values are fractions of the trace height)
  const BEAT = [0, 0.06, 0.1, 0.06, 0, 0, -0.08, 0.95, -0.35, 0, 0, 0.1, 0.18, 0.2, 0.15, 0.06, 0];

  function drawHeartbeat(an, dt) {
    const [c1, c2] = opts.colors;
    const step = 3;                                    // px per sample
    const cols = Math.ceil(W / step) + 1;
    if (ecg.ys.length !== cols) { ecg.ys = new Array(cols).fill(0); ecg.head = 0; }
    const now = performance.now();
    const playing = !P.audio.paused;

    // beat detection on the bass
    const bass = an ? bassLevel(an) : 0;
    ecg.avg = ecg.avg ? ecg.avg * 0.94 + bass * 0.06 : bass;
    if (playing && bass > 0.18 && bass > ecg.avg * 1.22 && now - ecg.last > 280) {
      ecg.last = now;
      const k = Math.min(1, 0.45 + (bass - ecg.avg) * 3);
      ecg.pending = BEAT.map((v) => v * k);
      ecg.rings.push({ r: 0, a: 0.55 * k });
    }

    // write new samples at the sweep head
    ecg.acc += dt * 140;                               // sweep speed, px per second
    let n = Math.floor(ecg.acc / step);
    ecg.acc -= n * step;
    const mid = an ? (bands(an, 8).slice(3).reduce((s, v) => s + v, 0) / 5) : 0;
    while (n-- > 0) {
      const v = ecg.pending.length ? ecg.pending.shift() : (playing ? (Math.random() - 0.5) * 0.02 * (0.3 + mid) : 0);
      ecg.ys[ecg.head] = v;
      ecg.head = (ecg.head + 1) % cols;
      // clear a small gap ahead of the head, like a hospital monitor
      for (let k = 1; k <= 4; k++) ecg.ys[(ecg.head + k) % cols] = null;
    }

    const padB = Math.min(40, H * 0.1);
    const cy = (H - padB) / 2;
    const amp = (H - padB) * 0.34;

    // faint monitor grid
    g.strokeStyle = 'rgba(255,255,255,0.045)';
    g.lineWidth = 1;
    const gs = Math.max(18, Math.round(H / 12));
    g.beginPath();
    for (let x = 0; x < W; x += gs) { g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); }
    for (let y = 0; y < H; y += gs) { g.moveTo(0, y + 0.5); g.lineTo(W, y + 0.5); }
    g.stroke();

    // pulse rings from the centre on every beat
    for (const ring of ecg.rings) {
      ring.r += dt * Math.max(W, H) * 0.55;
      ring.a *= Math.pow(0.18, dt);
      g.strokeStyle = c1;
      g.globalAlpha = Math.max(0, ring.a);
      g.lineWidth = 2;
      g.beginPath(); g.arc(W / 2, cy, ring.r, 0, Math.PI * 2); g.stroke();
    }
    g.globalAlpha = 1;
    ecg.rings = ecg.rings.filter((r) => r.a > 0.02);

    // the trace, brighter near the sweep head
    g.lineJoin = 'round';
    g.lineCap = 'round';
    g.shadowColor = c1;
    g.shadowBlur = 12;
    g.lineWidth = 2.6;
    for (let i = 0; i < cols - 1; i++) {
      const a = ecg.ys[i], b = ecg.ys[i + 1];
      if (a == null || b == null) continue;
      const age = (ecg.head - 1 - i + cols) % cols;          // 0 = newest
      const fade = Math.max(0.08, 1 - age / cols);
      g.strokeStyle = age < 40 ? c2 : c1;
      g.globalAlpha = fade;
      g.beginPath();
      g.moveTo(i * step, cy - a * amp);
      g.lineTo((i + 1) * step, cy - b * amp);
      g.stroke();
    }
    g.globalAlpha = 1;
    // glowing dot at the head
    const hi = (ecg.head - 1 + cols) % cols;
    if (ecg.ys[hi] != null) {
      g.fillStyle = c2;
      g.shadowBlur = 20;
      g.beginPath(); g.arc(hi * step, cy - ecg.ys[hi] * amp, 4, 0, Math.PI * 2); g.fill();
    }
    g.shadowBlur = 0;
    return playing || ecg.rings.length > 0;
  }

  function frame(t) {
    raf = 0;
    if (!running) return;
    const dt = lastT ? Math.min(0.1, (t - lastT) / 1000) : 1 / 60;
    lastT = t;
    const an = P.getAnalyser();
    g.clearRect(0, 0, W, H);
    if (an) {
      if (!freq || freq.length !== an.frequencyBinCount) { freq = new Uint8Array(an.frequencyBinCount); wave = new Uint8Array(an.fftSize); }
      an.getByteFrequencyData(freq);
    }
    let moving = false;
    if (opts.style === 'record') moving = drawRecord(an, dt);
    else if (an) {
      if (opts.style === 'wave') drawWave(an);
      else if (opts.style === 'circle') drawCircle(an);
      else if (opts.style === 'heartbeat') moving = drawHeartbeat(an, dt);
      else drawBars(an);
    }
    // Park the loop while nothing is playing and the graphics have settled
    if (P.audio.paused && !moving) { idleFrames++; if (idleFrames > 90) { lastT = 0; return; } } else idleFrames = 0;
    raf = requestAnimationFrame(frame);
  }

  return {
    start() { running = true; idleFrames = 0; lastT = 0; resize(); if (!raf) raf = requestAnimationFrame(frame); },
    stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; lastT = 0; g.clearRect(0, 0, W, H); },
    set(o) { Object.assign(opts, o); if (running && !raf) { idleFrames = 0; raf = requestAnimationFrame(frame); } },
    wake() { if (running && !raf) { idleFrames = 0; lastT = 0; raf = requestAnimationFrame(frame); } },
  };
}
