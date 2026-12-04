/* Nika Kayıt v3 — tarayıcı tabanlı oyun/ekran kayıt uygulaması
 *
 * Görüntü yolu: ekran ve kamera kareleri ayrı bir iş parçacığına (render-worker.js)
 * aktarılır; orada sabit 60 FPS ile çıkış tuvaline çizilip kodlayıcıya gönderilir.
 * Bu dosya arayüzü, sesi, dönüştürme/kırpma düzenlemesini ve kayıt dosyasını yönetir.
 */
'use strict';

const $ = (id) => document.getElementById(id);
const FPS = 60;
const MIN_BITRATE = 10000000; // en düşük 10000 kbps
const OUT_SIZES = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440], 2160: [3840, 2160], 4320: [7680, 4320] };
const RECOMMENDED = { 720: 10000000, 1080: 10000000, 1440: 20000000, 2160: 50000000, 4320: 120000000 };
const SUPPORTED = 'MediaStreamTrackProcessor' in window && 'VideoEncoder' in window && 'AudioEncoder' in window
  && 'VideoFrame' in window && !!HTMLCanvasElement.prototype.transferControlToOffscreen;

const canvas = $('canvas');
const overlay = $('overlay');
const octx = overlay.getContext('2d');
let outW = 1920, outH = 1080;

/* Kaynaklar: dönüştürme (t) çıkış tuvali koordinatlarında, kırpma (crop) kaynak pikselinde */
function makeSource(kind) {
  return { kind, stream: null, natW: 0, natH: 0, t: null, crop: { n: 0, e: 0, s: 0, w: 0 },
    fitMode: kind === 'screen' ? 'fit' : null };
}
const sources = { screen: makeSource('screen'), cam: makeSource('cam') };

const state = {
  selected: 'screen', cropMode: false,
  gameAudioStream: null, micStream: null,
  audioCtx: null, dest: null, gateNode: null, highpass: null, micInput: null,
  desktop: { source: null, gain: null, analyser: null, muted: false },
  mic: { source: null, gain: null, analyser: null, muted: false },
  recorder: null, bytes: 0, dirHandle: null,
  recStart: 0, pausedTotal: 0, pauseStart: 0, timerId: null,
  busy: false, extConnected: false,
};

/* ---------- Yardımcılar ---------- */
function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (ms) => { const s = Math.floor(ms / 1000); return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`; };
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
function stopStream(s) { if (s) s.getTracks().forEach((t) => t.stop()); }
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* yoksay */ } }

/* ---------- Çizim iş parçacığı ---------- */
let worker = null;
const workerWaiters = {};
function initWorker() {
  const off = canvas.transferControlToOffscreen();
  worker = new Worker('render-worker.js');
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'nat') updateNat(sources[m.key], m.w, m.h);
    else if (m.type === 'stats') {
      $('fpsInfo').textContent = state.recorder ? `${m.rec} FPS kayıt` : `${m.render} FPS`;
    } else if (m.type === 'data') onRecData(m.buf, m.position);
    else if (m.type === 'warn') toast(m.msg, 6000);
    else if (m.type === 'recError' && state.recorder) { toast('Kayıt hatası: ' + m.msg, 9000); abortRecording(); }
    if (workerWaiters[m.type]) { workerWaiters[m.type](m); delete workerWaiters[m.type]; }
  };
  worker.postMessage({ type: 'init', canvas: off, fps: FPS }, [off]);
}
const waitWorker = (type) => new Promise((r) => (workerWaiters[type] = r));
function sync(key) {
  const s = sources[key];
  worker?.postMessage({ type: 'transform', key, t: s.t && { ...s.t }, crop: { ...s.crop } });
  if (key === state.selected) showCropInputs();
}
const syncAll = () => { sync('screen'); sync('cam'); };

/* ---------- Format desteği (WebCodecs) ---------- */
async function detectFormats() {
  const sel = $('format');
  sel.innerHTML = '';
  const audioOk = async (codec) => {
    try { return (await AudioEncoder.isConfigSupported({ codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 })).supported; }
    catch { return false; }
  };
  let videoOk = false;
  for (const c of ['avc1.64002A', 'avc1.4D002A', 'avc1.42002A']) {
    try {
      if ((await VideoEncoder.isConfigSupported({ codec: c, width: 1920, height: 1080, framerate: 60, bitrate: 10000000 })).supported) { videoOk = true; break; }
    } catch { /* sonraki */ }
  }
  if (!videoOk) return false;
  if (await audioOk('mp4a.40.2')) sel.add(new Option('MP4 (H.264 + AAC)', 'aac'));
  if (await audioOk('opus')) sel.add(new Option('MP4 (H.264 + Opus)', 'opus'));
  if (!sel.options.length) sel.add(new Option('MP4 (H.264, sessiz)', 'none'));
  return true;
}

/* ---------- Çıkış boyutu ---------- */
function outSize() { return OUT_SIZES[$('resolution').value] || OUT_SIZES[1080]; }
function applyOutSize() {
  const [W, H] = outSize();
  if (outW === W && outH === H) return;
  const k = W / outW;
  for (const s of Object.values(sources)) if (s.t) { s.t.x *= k; s.t.y *= k; s.t.w *= k; s.t.h *= k; }
  outW = overlay.width = W; outH = overlay.height = H;
  worker?.postMessage({ type: 'size', w: W, h: H });
  for (const s of Object.values(sources)) if (s.fitMode && s.t) applyFit(s, s.fitMode);
  syncAll();
}

/* ---------- Dönüştürme ---------- */
const visW = (s) => Math.max(1, s.natW - s.crop.w - s.crop.e);
const visH = (s) => Math.max(1, s.natH - s.crop.n - s.crop.s);
const isSide = (s) => s.t && s.t.rot % 180 !== 0;
const rotatedNat = (s) => (isSide(s) ? [visH(s), visW(s)] : [visW(s), visH(s)]);
function defaultT(s) {
  const [W, H] = outSize();
  if (s.kind === 'screen') return { x: 0, y: 0, w: W, h: H, rot: 0, flipH: false, flipV: false };
  const w = Math.round(W * 0.25), h = Math.round(w * (visH(s) / visW(s) || 9 / 16)), m = Math.round(W * 0.015);
  return { x: W - w - m, y: H - h - m, w, h, rot: 0, flipH: false, flipV: false };
}
function applyFit(s, mode) {
  if (!s.natW) return;
  const [W, H] = outSize();
  const [nw, nh] = rotatedNat(s);
  const t = s.t;
  if (mode === 'stretch') { t.w = W; t.h = H; }
  else {
    const k = mode === 'cover' ? Math.max(W / nw, H / nh) : Math.min(W / nw, H / nh);
    t.w = nw * k; t.h = nh * k;
  }
  t.x = (W - t.w) / 2; t.y = (H - t.h) / 2;
  s.fitMode = mode;
}
function doAction(act, key = state.selected) {
  if (act === 'cropMode') return setCropMode(!state.cropMode);
  const s = sources[key];
  if (!s.stream || !s.t) return toast(key === 'cam' ? 'Önce web kamerasını açın.' : 'Önce ekran/oyun seçin.');
  const [W, H] = outSize();
  const t = s.t;
  const rotate = (deg) => {
    const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    t.rot = (t.rot + deg + 360) % 360;
    if (deg % 180) [t.w, t.h] = [t.h, t.w];
    t.x = cx - t.w / 2; t.y = cy - t.h / 2;
    if (s.fitMode) applyFit(s, s.fitMode);
  };
  let keepFit = false;
  switch (act) {
    case 'fit': case 'cover': case 'stretch': applyFit(s, act); keepFit = true; break;
    case 'center': t.x = (W - t.w) / 2; t.y = (H - t.h) / 2; break;
    case 'centerV': t.y = (H - t.h) / 2; break;
    case 'centerH': t.x = (W - t.w) / 2; break;
    case 'rotR': rotate(90); keepFit = true; break;
    case 'rotL': rotate(-90); keepFit = true; break;
    case 'rot180': rotate(180); keepFit = true; break;
    case 'flipH': t.flipH = !t.flipH; keepFit = true; break;
    case 'flipV': t.flipV = !t.flipV; keepFit = true; break;
    case 'cropReset': resetCrop(s); keepFit = true; break;
    case 'reset':
      s.crop = { n: 0, e: 0, s: 0, w: 0 };
      s.t = defaultT(s);
      s.fitMode = null;
      if (s.kind === 'screen') applyFit(s, 'fit');
      keepFit = true;
      break;
  }
  if (!keepFit) s.fitMode = null;
  sync(key);
}
function selectSource(key) {
  state.selected = key;
  document.querySelectorAll('#srcSeg button').forEach((b) => b.classList.toggle('on', b.dataset.src === key));
  showCropInputs();
}

/* ---------- Kırpma ---------- */
const DIRS = { n: [0, -1], e: [1, 0], s: [0, 1], w: [-1, 0] };
const vecToEdge = ([x, y]) => (Math.abs(x) > Math.abs(y) ? (x > 0 ? 'e' : 'w') : (y > 0 ? 's' : 'n'));
// Kaynağın bir kenarı, döndürme/çevirme sonrası ekranda hangi kenara denk geliyor?
function srcToScreenEdge(t, edge) {
  let [x, y] = DIRS[edge];
  if (t.flipH) x = -x;
  if (t.flipV) y = -y;
  const a = (t.rot * Math.PI) / 180;
  return vecToEdge([x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
}
function screenToSrcEdge(t, edge) {
  const [x, y] = DIRS[edge];
  const a = (-t.rot * Math.PI) / 180;
  let X = x * Math.cos(a) - y * Math.sin(a), Y = x * Math.sin(a) + y * Math.cos(a);
  if (t.flipH) X = -X;
  if (t.flipV) Y = -Y;
  return vecToEdge([X, Y]);
}
// Kaynak kenarından d piksel kırp (negatif = geri aç). Görüntü ölçeği korunur, kutu küçülür.
function applyCropDelta(s, edge, d) {
  const c = s.crop, t = s.t;
  const horiz = edge === 'e' || edge === 'w';
  const nat = horiz ? s.natW : s.natH;
  const other = horiz ? (edge === 'e' ? c.w : c.e) : (edge === 'n' ? c.s : c.n);
  const nv = Math.round(Math.min(Math.max(0, c[edge] + d), nat - other - 16));
  const actual = nv - c[edge];
  if (!actual) return;
  const [rnw, rnh] = rotatedNat(s);
  const he = srcToScreenEdge(t, edge);
  const k = he === 'e' || he === 'w' ? t.w / rnw : t.h / rnh;
  c[edge] = nv;
  const px = actual * k;
  if (he === 'e') t.w -= px;
  else if (he === 'w') { t.x += px; t.w -= px; }
  else if (he === 'n') { t.y += px; t.h -= px; }
  else t.h -= px;
  if (s.fitMode) applyFit(s, s.fitMode);
}
function resetCrop(s) { for (const e of ['n', 'e', 's', 'w']) applyCropDelta(s, e, -s.crop[e]); }
function setCropMode(on) {
  state.cropMode = on;
  $('btnCropMode').classList.toggle('on', on);
  if (on) toast('Kırpma modu açık: kenar tutamaçlarını sürükleyerek kırpın.');
}
function showCropInputs() {
  const s = sources[state.selected];
  document.querySelectorAll('.crop-in').forEach((inp) => {
    if (document.activeElement !== inp) inp.value = s.crop[inp.dataset.crop];
    inp.disabled = !s.stream;
  });
}
document.querySelectorAll('.crop-in').forEach((inp) => {
  inp.onchange = () => {
    const s = sources[state.selected];
    if (!s.stream || !s.t) return;
    applyCropDelta(s, inp.dataset.crop, (+inp.value || 0) - s.crop[inp.dataset.crop]);
    sync(state.selected);
  };
});

/* ---------- Kaynak bağlama ---------- */
function attachVideo(src, stream) {
  src.stream = stream;
  const track = stream.getVideoTracks()[0];
  const proc = new MediaStreamTrackProcessor({ track });
  worker.postMessage({ type: 'source', key: src.kind, readable: proc.readable }, [proc.readable]);
  sync(src.kind);
}
function updateNat(src, w, h) {
  if (!w || !h || (w === src.natW && h === src.natH)) return;
  const first = !src.natW;
  src.natW = w; src.natH = h;
  if (!src.t) { src.t = defaultT(src); if (src.kind === 'screen') applyFit(src, 'fit'); }
  else if (src.fitMode) applyFit(src, src.fitMode);
  if (first && src.kind === 'cam' && src.t) { // kamera oranına göre yüksekliği ayarla
    const [rnw, rnh] = rotatedNat(src);
    src.t.h = src.t.w * (rnh / rnw);
  }
  sync(src.kind);
  updateEstimate();
}
function detachVideo(src) {
  worker?.postMessage({ type: 'remove', key: src.kind });
  stopStream(src.stream); src.stream = null;
  src.natW = src.natH = 0;
}

/* ---------- Seçim çerçevesi (ana pencerede, kayda girmez) ---------- */
function handles(t) {
  const xs = { w: t.x, c: t.x + t.w / 2, e: t.x + t.w };
  const ys = { n: t.y, c: t.y + t.h / 2, s: t.y + t.h };
  return [['nw', xs.w, ys.n], ['n', xs.c, ys.n], ['ne', xs.e, ys.n], ['e', xs.e, ys.c],
    ['se', xs.e, ys.s], ['s', xs.c, ys.s], ['sw', xs.w, ys.s], ['w', xs.w, ys.c]];
}
const uiScale = () => overlay.width / (overlay.clientWidth || overlay.width);
let altDown = false;
function renderOverlay() {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const s = sources[state.selected];
  if (s.stream && s.t) {
    const k = uiScale(), t = s.t;
    const cropping = state.cropMode || altDown;
    const col = cropping ? '#ffa502' : '#ff4757';
    octx.lineWidth = 2 * k; octx.strokeStyle = col;
    if (cropping) octx.setLineDash([10 * k, 6 * k]);
    octx.strokeRect(t.x, t.y, t.w, t.h);
    octx.setLineDash([]);
    octx.fillStyle = col;
    const hs = 9 * k;
    for (const [id, x, y] of handles(t)) {
      if (cropping && id.length === 2) continue; // kırpmada köşe yerine kenar tutamaçları
      octx.fillRect(x - hs / 2, y - hs / 2, hs, hs);
    }
  }
  requestAnimationFrame(renderOverlay);
}

/* ---------- Fare: taşıma / boyutlandırma / kırpma ---------- */
function toCanvas(e) {
  const r = overlay.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * overlay.width, ((e.clientY - r.top) / r.height) * overlay.height];
}
const inside = (t, x, y) => t && x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h;
function hitHandle(s, x, y, cropping) {
  if (!s.stream || !s.t) return null;
  const r = 12 * uiScale();
  for (const [id, hx, hy] of handles(s.t)) {
    if (cropping && id.length === 2) continue;
    if (Math.abs(x - hx) <= r && Math.abs(y - hy) <= r) return id;
  }
  return null;
}
function hitSource(x, y) {
  for (const key of ['cam', 'screen']) if (sources[key].stream && inside(sources[key].t, x, y)) return key;
  return null;
}
const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' };
let drag = null;
overlay.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  hideMenu();
  const [x, y] = toCanvas(e);
  const cropping = state.cropMode || e.altKey;
  let key = state.selected;
  let h = hitHandle(sources[key], x, y, cropping);
  if (!h) {
    const hit = hitSource(x, y);
    if (!hit) return;
    key = hit; selectSource(key);
  }
  const s = sources[key];
  const [rnw, rnh] = rotatedNat(s);
  drag = { key, handle: h, crop: !!h && cropping, x0: x, y0: y, b: { ...s.t }, c0: { ...s.crop },
    kx: s.t.w / rnw, ky: s.t.h / rnh };
  overlay.setPointerCapture(e.pointerId);
});
overlay.addEventListener('pointermove', (e) => {
  altDown = e.altKey;
  const [x, y] = toCanvas(e);
  if (!drag) {
    const h = hitHandle(sources[state.selected], x, y, state.cropMode || e.altKey);
    overlay.style.cursor = h ? CURSORS[h] : hitSource(x, y) ? 'move' : 'default';
    return;
  }
  const s = sources[drag.key], t = s.t, b = drag.b;
  const dx = x - drag.x0, dy = y - drag.y0;
  const [W, H] = outSize();

  if (drag.crop) {
    const he = drag.handle;
    const inward = he === 'e' ? -dx : he === 'w' ? dx : he === 'n' ? dy : -dy;
    const k = he === 'e' || he === 'w' ? drag.kx : drag.ky;
    const se = screenToSrcEdge(t, he);
    const target = drag.c0[se] + inward / k;
    applyCropDelta(s, se, target - s.crop[se]);
    sync(drag.key);
    return;
  }

  s.fitMode = null;
  const snap = 16 * uiScale();
  if (!drag.handle) {
    t.x = b.x + dx; t.y = b.y + dy;
    if (Math.abs(t.x) < snap) t.x = 0;
    if (Math.abs(t.y) < snap) t.y = 0;
    if (Math.abs(t.x + t.w - W) < snap) t.x = W - t.w;
    if (Math.abs(t.y + t.h - H) < snap) t.y = H - t.h;
  } else {
    const hd = drag.handle, min = 20;
    let { x: nx, y: ny, w: nw, h: nh } = b;
    if (hd.includes('e')) nw = Math.max(min, b.w + dx);
    if (hd.includes('w')) { nw = Math.max(min, b.w - dx); nx = b.x + b.w - nw; }
    if (hd.includes('s')) nh = Math.max(min, b.h + dy);
    if (hd.includes('n')) { nh = Math.max(min, b.h - dy); ny = b.y + b.h - nh; }
    if (e.shiftKey && hd.length === 2) {
      const ratio = b.w / b.h;
      if (nw / nh > ratio) nh = nw / ratio; else nw = nh * ratio;
      if (hd.includes('w')) nx = b.x + b.w - nw;
      if (hd.includes('n')) ny = b.y + b.h - nh;
    }
    Object.assign(t, { x: nx, y: ny, w: nw, h: nh });
  }
  sync(drag.key);
});
overlay.addEventListener('pointerup', () => { drag = null; });
document.addEventListener('keydown', (e) => { if (e.key === 'Alt') altDown = true; });
document.addEventListener('keyup', (e) => { if (e.key === 'Alt') altDown = false; });
window.addEventListener('blur', () => { altDown = false; });

/* ---------- Sağ tık menüsü ---------- */
function hideMenu() { $('ctxMenu').classList.add('hidden'); }
overlay.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const [x, y] = toCanvas(e);
  const hit = hitSource(x, y);
  if (hit) selectSource(hit);
  if (!sources[state.selected].stream) return;
  const m = $('ctxMenu');
  $('ctxTitle').textContent = state.selected === 'cam' ? 'Web kamerası' : 'Ekran / Oyun';
  m.classList.remove('hidden');
  m.style.left = Math.min(e.clientX, innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 8) + 'px';
});
$('ctxMenu').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) { doAction(b.dataset.act); hideMenu(); }
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctxMenu') && e.target !== overlay) hideMenu(); });

/* ---------- Ses mikseri ---------- */
const GATE_CODE = `
class NoiseGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'threshold', defaultValue: -50 }, { name: 'enabled', defaultValue: 1 }];
  }
  constructor() { super(); this.g = 0; this.hold = 0; }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || !inp.length) return true;
    const n = inp[0].length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += inp[0][i] * inp[0][i];
    const db = 10 * Math.log10(sum / n + 1e-12);
    const enabled = p.enabled[0] > 0.5;
    if (db > p.threshold[0]) this.hold = Math.round(0.25 * sampleRate / n);
    else if (this.hold > 0) this.hold--;
    const target = !enabled || this.hold > 0 ? 1 : 0;
    for (let i = 0; i < n; i++) {
      this.g += (target - this.g) * (target > this.g ? 0.02 : 0.0008);
      for (let c = 0; c < out.length; c++) out[c][i] = (inp[c] || inp[0])[i] * this.g;
    }
    return true;
  }
}
registerProcessor('noise-gate', NoiseGate);

// Kare saati: ses kartı saatine göre saniyede tam 60 tik üretir
class FrameClock extends AudioWorkletProcessor {
  constructor() {
    super(); this.acc = 0; this.out = null; this.step = 800;
    this.port.onmessage = (e) => { this.out = e.data.port; this.step = sampleRate / e.data.fps; };
  }
  process() {
    if (this.out) {
      this.acc += 128;
      while (this.acc >= this.step) { this.acc -= this.step; this.out.postMessage(0); }
    }
    return true;
  }
}
registerProcessor('frame-clock', FrameClock);`;

async function ensureAudio() {
  if (state.audioCtx) return;
  const ac = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
  state.audioCtx = ac;
  state.dest = ac.createMediaStreamDestination();
  for (const ch of [state.desktop, state.mic]) {
    ch.gain = ac.createGain();
    ch.analyser = ac.createAnalyser(); ch.analyser.fftSize = 512;
    ch.gain.connect(ch.analyser); ch.gain.connect(state.dest);
  }
  state.micInput = ac.createGain();
  state.highpass = ac.createBiquadFilter();
  state.highpass.type = 'highpass';
  state.micInput.connect(state.highpass);
  try {
    await ac.audioWorklet.addModule(URL.createObjectURL(new Blob([GATE_CODE], { type: 'text/javascript' })));
    state.gateNode = new AudioWorkletNode(ac, 'noise-gate', { outputChannelCount: [1] });
    state.highpass.connect(state.gateNode);
    state.gateNode.connect(state.mic.gain);
    // Kare saatini çizim iş parçacığına bağla (sessiz bir çıkışa bağlı olmalı ki çalışsın)
    const clock = new AudioWorkletNode(ac, 'frame-clock', { numberOfInputs: 0, outputChannelCount: [1] });
    const silent = ac.createGain(); silent.gain.value = 0;
    clock.connect(silent); silent.connect(ac.destination);
    const ch = new MessageChannel();
    clock.port.postMessage({ port: ch.port1, fps: FPS }, [ch.port1]);
    worker?.postMessage({ type: 'clockPort', port: ch.port2 }, [ch.port2]);
    state.clockNode = clock;
  } catch {
    state.highpass.connect(state.mic.gain);
  }
  applyFilters();
  setVolume(state.desktop, $('volDesktop'));
  setVolume(state.mic, $('volMic'));
  requestAnimationFrame(updateMeters);
}
function applyFilters() {
  if (!state.audioCtx) return;
  state.highpass.frequency.value = $('fHigh').checked ? 100 : 10;
  if (state.gateNode) {
    state.gateNode.parameters.get('enabled').value = $('fGate').checked ? 1 : 0;
    state.gateNode.parameters.get('threshold').value = +$('gateTh').value;
  }
}
function connect(ch, stream, entry) {
  if (ch.source) { ch.source.disconnect(); ch.source = null; }
  if (stream && stream.getAudioTracks().length) {
    ch.source = state.audioCtx.createMediaStreamSource(stream);
    ch.source.connect(entry);
  }
}
const meterBuf = new Uint8Array(512);
function level(an) {
  an.getByteTimeDomainData(meterBuf);
  let peak = 0;
  for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i] - 128));
  return Math.min(1, peak / 100);
}
function updateMeters() {
  $('meterDesktop').style.width = (state.desktop.source ? level(state.desktop.analyser) * 100 : 0) + '%';
  $('meterMic').style.width = (state.mic.source ? level(state.mic.analyser) * 100 : 0) + '%';
  requestAnimationFrame(updateMeters);
}
function setVolume(ch, slider) { if (ch.gain) ch.gain.gain.value = ch.muted ? 0 : +slider.value; }

// Kısa bip (yalnızca hoparlöre gider, kayıt mikserine bağlı değildir)
function beep(freq = 880, ms = 120, times = 1) {
  if (!$('chkBeep').checked || !state.audioCtx) return;
  const ac = state.audioCtx;
  for (let i = 0; i < times; i++) {
    const o = ac.createOscillator(), g = ac.createGain();
    const t0 = ac.currentTime + i * (ms / 1000 + 0.06);
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.2, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
    o.connect(g); g.connect(ac.destination);
    o.start(t0); o.stop(t0 + ms / 1000 + 0.02);
  }
}

async function connectGameAudio() {
  await ensureAudio();
  stopStream(state.gameAudioStream); state.gameAudioStream = null;
  const mode = $('gameAudio').value;
  let stream = null;
  if (mode === 'display') stream = sources.screen.stream;
  else if (mode !== 'none') {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: mode }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
      });
      state.gameAudioStream = stream;
    } catch (e) { toast('Ses aygıtı açılamadı: ' + e.message, 5000); }
  }
  connect(state.desktop, stream, state.desktop.gain);
  updateDesktopStatus();
}
function updateDesktopStatus() {
  const el = $('desktopStatus');
  const mode = $('gameAudio').value;
  if (state.desktop.source) {
    el.className = 'small ok';
    el.textContent = mode === 'display' ? '✔ Sistem sesi alınıyor' : '✔ Ses aygıtından alınıyor';
  } else if (mode === 'none') {
    el.className = 'small muted'; el.textContent = 'Oyun sesi kapalı';
  } else if (mode === 'display' && sources.screen.stream) {
    el.className = 'small warn';
    el.textContent = '⚠ Sistem sesi gelmedi. “Ekran / Oyun Seç”e tekrar basın, “Tüm ekran” sekmesini seçip alttaki “Sistem sesini de paylaş” kutusunu işaretleyin.';
  } else {
    el.className = 'small warn'; el.textContent = 'Ses kaynağı yok';
  }
}

/* ---------- Ekran yakalama ---------- */
async function pickScreen() {
  startMediaKeys(); // kullanıcı tıklaması geçerliyken başlat
  try {
    const p = navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: FPS, max: FPS }, width: { max: 7680 }, height: { max: 4320 }, cursor: 'always' },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, channelCount: 2 },
      systemAudio: 'include',
      windowAudio: 'system',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    });
    ensureAudio(); // kullanıcı tıklaması geçerliyken sesi de hazırla
    const stream = await p;
    if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();
    const s = sources.screen;
    const keepT = s.t;
    detachVideo(s);
    s.t = keepT;
    attachVideo(s, stream);
    stream.getVideoTracks()[0].addEventListener('ended', onScreenEnded);
    if ($('gameAudio').value === 'display') await connectGameAudio();
    const surface = stream.getVideoTracks()[0].getSettings().displaySurface;
    if (!stream.getAudioTracks().length && $('gameAudio').value === 'display') {
      toast(surface === 'window'
        ? 'Pencere paylaşımında Windows sistem sesi vermez. “Tüm ekran”ı seçip “Sistem sesini de paylaş”ı işaretleyin veya “Oyun sesi kaynağı”ndan Stereo Mix seçin.'
        : 'Sistem sesi alınmadı. Seçim penceresinde “Sistem sesini de paylaş” kutusunu işaretleyin.', 9000);
    }
    $('placeholder').classList.add('hidden');
    $('btnRecord').disabled = false;
    $('btnShot').disabled = false;
    selectSource('screen');
    toast('Kaynak hazır. F9 ile kayda başlayabilirsiniz.');
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Ekran yakalanamadı: ' + e.message, 5000);
  }
}
function onScreenEnded() {
  if (state.recorder) stopRecording();
  detachVideo(sources.screen);
  if ($('gameAudio').value === 'display') { connect(state.desktop, null); updateDesktopStatus(); }
  $('placeholder').classList.remove('hidden');
  $('btnRecord').disabled = true;
  $('btnShot').disabled = true;
  toast('Ekran paylaşımı sona erdi.');
}

/* ---------- Aygıtlar, mikrofon, kamera ---------- */
async function listDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, fallback, extra = []) => {
      const cur = sel.value; sel.innerHTML = '';
      for (const [v, l] of extra) { const o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); }
      devs.filter((d) => d.kind === kind && d.deviceId !== 'communications').forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId; o.textContent = d.label || `${fallback} ${i + 1}`; sel.appendChild(o);
      });
      if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
    };
    fill($('micSelect'), 'audioinput', 'Mikrofon');
    fill($('camSelect'), 'videoinput', 'Kamera');
    fill($('gameAudio'), 'audioinput', 'Ses girişi', [['display', 'Ekran paylaşımından (sistem sesi)'], ['none', 'Kapalı']]);
  } catch { /* yoksay */ }
}
async function toggleMic() {
  await ensureAudio();
  stopStream(state.micStream); state.micStream = null;
  if ($('chkMic').checked) {
    try {
      const id = $('micSelect').value;
      state.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: id ? { exact: id } : undefined,
          noiseSuppression: $('fNoise').checked,
          echoCancellation: $('fEcho').checked,
          autoGainControl: $('fAgc').checked,
          channelCount: 1,
        },
      });
      await listDevices();
    } catch (e) {
      $('chkMic').checked = false;
      toast('Mikrofon açılamadı: ' + e.message, 5000);
    }
  }
  connect(state.mic, state.micStream, state.micInput);
}
async function toggleCam() {
  const s = sources.cam;
  const keepT = s.t;
  detachVideo(s);
  s.t = keepT;
  if ($('chkCam').checked) {
    try {
      const id = $('camSelect').value;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
      });
      attachVideo(s, stream);
      selectSource('cam');
      await listDevices();
    } catch (e) {
      $('chkCam').checked = false;
      toast('Kamera açılamadı: ' + e.message, 5000);
    }
  } else {
    sync('cam');
    if (state.selected === 'cam') selectSource('screen');
  }
}

/* ---------- Kayıt ---------- */
let out = null; // { writable, fileHandle, parts, chain, name }
function onRecData(buf, position) {
  if (!out) return;
  state.bytes += position === 0 ? 0 : buf.length;
  $('sizeInfo').textContent = fmtSize(state.bytes);
  if (out.writable) {
    const w = out.writable;
    out.chain = out.chain.then(() => (position === 0 ? w.write({ type: 'write', position: 0, data: buf }) : w.write(buf)))
      .catch((e) => { if (!out.failed) { out.failed = true; toast('Diske yazılamadı: ' + e.message, 8000); } });
  } else if (position === 0) out.parts[0] = buf;
  else out.parts.push(buf);
}
async function startRecording() {
  if (state.busy || state.recorder) return;
  if (!sources.screen.stream) return toast('Önce bir ekran/oyun seçin.');
  state.busy = true;
  try {
    await ensureAudio();
    if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();
    applyOutSize();
    if (!state.desktop.source && $('gameAudio').value !== 'none') toast('Uyarı: oyun sesi alınmıyor, kayıtta oyun sesi olmayacak.', 6000);

    const name = `Kayit_${stamp()}.mp4`;
    state.bytes = 0;
    out = { writable: null, fileHandle: null, parts: [], chain: Promise.resolve(), name, failed: false };
    if (state.dirHandle && (await verifyPermission(state.dirHandle))) {
      try {
        out.fileHandle = await state.dirHandle.getFileHandle(name, { create: true });
        out.writable = await out.fileHandle.createWritable();
      } catch { toast('Klasöre yazılamadı, kayıt bellekte tutulacak.'); }
    }
    if (!out.writable) toast('Uyarı: kayıt klasörü seçilmedi. Uzun kayıtlar bellekte tutulur. “Kayıt klasörü seç” önerilir.', 7000);

    // Mikserin çıkışı (oyun sesi + mikrofon) çizim iş parçacığına aktarılır
    const audioCodec = $('format').value;
    let audioReadable = null;
    if (audioCodec !== 'none') {
      state.recAudioTrack = state.dest.stream.getAudioTracks()[0].clone();
      audioReadable = new MediaStreamTrackProcessor({ track: state.recAudioTrack }).readable;
    }
    const started = Promise.race([waitWorker('recStarted'), waitWorker('recError')]);
    worker.postMessage({
      type: 'startRec', audioCodec, audioReadable,
      bitrate: Math.max(MIN_BITRATE, +$('bitrate').value), bitrateMode: $('brMode').value,
    }, audioReadable ? [audioReadable] : []);
    const res = await started;
    if (res.type === 'recError') {
      toast('Kayıt başlatılamadı: ' + res.msg, 9000);
      await cleanupOut(true);
      return;
    }
    state.recInfo = res;
    state.recorder = { state: 'recording' };
    state.recStart = performance.now(); state.pausedTotal = 0; state.pauseStart = 0;
    state.timerId = setInterval(() => ($('timer').textContent = fmtTime(elapsed())), 250);
    setRecordingUI(true);
    toast(`Kayıt başladı ⏺ (${res.hw === 'prefer-hardware' ? 'donanım kodlayıcı' : 'kodlayıcı'}, ${res.mode === 'constant' ? 'sabit bitrate' : 'değişken bitrate'})`);
  } finally {
    state.busy = false;
  }
}
async function cleanupOut(discard) {
  if (state.recAudioTrack) { state.recAudioTrack.stop(); state.recAudioTrack = null; }
  if (!out) return null;
  const o = out; out = null;
  await o.chain;
  if (o.writable) {
    if (discard) { try { await o.writable.abort(); } catch { /* yoksay */ } return null; }
    await o.writable.close();
    return { file: await o.fileHandle.getFile(), name: o.name, saved: true };
  }
  if (discard) return null;
  return { file: new Blob(o.parts, { type: 'video/mp4' }), name: o.name, saved: false };
}
async function abortRecording() {
  state.recorder = null;
  clearInterval(state.timerId);
  setRecordingUI(false);
  worker.postMessage({ type: 'stopRec' });
  await waitWorker('recDone');
  const r = await cleanupOut(false);
  if (r && r.file.size) addRecording({ name: r.name, url: URL.createObjectURL(r.file), size: r.file.size, type: 'video', saved: r.saved });
}
function elapsed() {
  if (!state.recStart) return 0;
  return (state.pauseStart || performance.now()) - state.recStart - state.pausedTotal;
}
async function stopRecording() {
  if (!state.recorder || state.busy) return;
  state.busy = true;
  try {
    const duration = elapsed();
    state.recorder = null;
    clearInterval(state.timerId);
    setRecordingUI(false);
    $('sizeInfo').textContent = 'Kaydediliyor…';
    const done = waitWorker('recDone');
    worker.postMessage({ type: 'stopRec' });
    const info = await done;
    const r = await cleanupOut(false);
    if (r) addRecording({ name: r.name, url: URL.createObjectURL(r.file), size: r.file.size, duration: info.ms || duration, type: 'video', saved: r.saved });
    $('sizeInfo').textContent = r ? fmtSize(r.file.size) : '0 MB';
    toast(info.dropped ? `Kayıt kaydedildi ✔ (kodlayıcı ${info.dropped} kez yetişemedi — daha düşük çözünürlük/bitrate deneyin)` : 'Kayıt kaydedildi ✔', 6000);
  } finally {
    state.busy = false;
  }
}
function togglePause() {
  const rec = state.recorder;
  if (!rec) return;
  const ind = $('recIndicator');
  if (rec.state === 'recording') {
    rec.state = 'paused';
    worker.postMessage({ type: 'pause', paused: true });
    state.pauseStart = performance.now();
    $('btnPause').textContent = '▶ Devam Et';
    ind.className = 'rec-ind paused'; ind.textContent = '❚❚ DURAKLATILDI';
  } else {
    rec.state = 'recording';
    worker.postMessage({ type: 'pause', paused: false });
    state.pausedTotal += performance.now() - state.pauseStart; state.pauseStart = 0;
    $('btnPause').textContent = '⏸ Duraklat';
    ind.className = 'rec-ind on'; ind.textContent = '● KAYIT';
  }
  updateMediaSession();
}
function setRecordingUI(on) {
  const b = $('btnRecord');
  b.textContent = on ? '⏹ Kaydı Durdur' : '⏺ Kaydı Başlat';
  b.classList.toggle('stop', on);
  $('btnPause').disabled = !on;
  $('btnPause').textContent = '⏸ Duraklat';
  $('recIndicator').className = on ? 'rec-ind on' : 'rec-ind';
  $('recIndicator').textContent = '● KAYIT';
  for (const id of ['format', 'resolution', 'bitrate', 'brMode']) $(id).disabled = on;
  if (!on) { $('timer').textContent = '00:00:00'; state.recStart = 0; }
  document.title = on ? '⏺ Kayıt — Nika Kayıt' : 'Nika Kayıt';
  updateMediaSession();
}

/* Kısayol komutları (klavye veya eklenti). Bipler kayda girmesin diye sıralı çalınır. */
async function cmdRecord() {
  if (state.recorder) { await stopRecording(); beep(520, 120, 2); }
  else if (!$('btnRecord').disabled) { beep(880, 120); await sleep(250); await startRecording(); }
}
async function cmdPause() {
  const rec = state.recorder;
  if (!rec) return;
  if (rec.state === 'recording') { togglePause(); beep(660, 90, 1); }
  else { beep(660, 90, 1); await sleep(250); togglePause(); }
}
async function cmdShot() { await screenshot(); }

/* ---------- Boyut tahmini ---------- */
function updateEstimate() {
  const res = +$('resolution').value, br = Math.max(MIN_BITRATE, +$('bitrate').value);
  const gb = ((br + 192000) * 1800) / 8 / 1e9;
  let txt = `Tahmini boyut (en fazla): 30 dk ≈ ${gb.toFixed(1)} GB, 1 saat ≈ ${(gb * 2).toFixed(1)} GB.`;
  const src = sources.screen.natH;
  if (src && src < res) txt += ` Ekranınız ${src}p; görüntü ${res}p'ye büyütülecek (netlik artmaz).`;
  if (res >= 4320) txt += ' 8K60 çoğu ekran kartında tarayıcıdan kaydedilemez; kayıt başlamazsa 4K seçin.';
  else if (res >= 2160) txt += ' 4K60 güçlü bir ekran kartı ister.';
  $('sizeEstimate').textContent = txt;
}
function onResolutionChange() {
  const rec = RECOMMENDED[+$('resolution').value];
  if (+$('bitrate').value < rec) $('bitrate').value = String(rec);
  applyOutSize();
  updateEstimate();
}

/* ---------- Ekran görüntüsü ---------- */
async function screenshot() {
  if (!sources.screen.stream) return;
  const wait = waitWorker('shot');
  worker.postMessage({ type: 'shot' });
  const { blob } = await wait;
  const name = `Goruntu_${stamp()}.png`;
  let saved = false;
  if (state.dirHandle && (await verifyPermission(state.dirHandle))) {
    try {
      const fh = await state.dirHandle.getFileHandle(name, { create: true });
      const w = await fh.createWritable(); await w.write(blob); await w.close();
      saved = true;
    } catch { /* yoksay */ }
  }
  addRecording({ name, url: URL.createObjectURL(blob), size: blob.size, type: 'image', saved });
  beep(1200, 60);
  toast('Ekran görüntüsü alındı 📸');
}

/* ---------- Kayıt listesi ---------- */
function addRecording(r) {
  const list = $('recList');
  if (list.querySelector('p.muted')) list.innerHTML = '';
  const el = document.createElement('div');
  el.className = 'rec-item';
  const media = r.type === 'video' ? `<video src="${r.url}" controls preload="metadata"></video>` : `<img src="${r.url}" alt="">`;
  el.innerHTML = `${media}
    <div class="meta"><div class="name">${r.name}</div>
      <div class="muted">${fmtSize(r.size)}${r.duration ? ' · ' + fmtTime(r.duration) : ''}${r.saved ? ' · klasöre kaydedildi' : ''}</div></div>
    <div class="actions">
      <a class="btn" href="${r.url}" download="${r.name}">⬇ İndir</a>
      <button class="btn del">🗑 Listeden kaldır</button>
    </div>`;
  el.querySelector('.del').onclick = () => {
    URL.revokeObjectURL(r.url); el.remove();
    if (!list.children.length) list.innerHTML = '<p class="muted">Henüz kayıt yok.</p>';
  };
  list.prepend(el);
}

/* ---------- Kayıt klasörü ---------- */
const DB = 'oyunkayit', STORE = 'kv'; // eski sürümden seçilen klasör korunsun diye ad değişmedi
function idb(mode, fn) {
  return new Promise((res, rej) => {
    const o = indexedDB.open(DB, 1);
    o.onupgradeneeded = () => o.result.createObjectStore(STORE);
    o.onsuccess = () => {
      const tx = o.result.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    };
    o.onerror = () => rej(o.error);
  });
}
async function verifyPermission(h) {
  const opts = { mode: 'readwrite' };
  if ((await h.queryPermission(opts)) === 'granted') return true;
  return (await h.requestPermission(opts)) === 'granted';
}
async function pickFolder() {
  if (!window.showDirectoryPicker) return toast('Bu tarayıcı klasör seçmeyi desteklemiyor (Chrome/Edge gerekli).', 5000);
  try {
    const h = await window.showDirectoryPicker({ id: 'nikakayit', mode: 'readwrite', startIn: 'videos' });
    state.dirHandle = h;
    await idb('readwrite', (s) => s.put(h, 'dir'));
    $('folderInfo').textContent = `Kayıt klasörü: ${h.name}`;
    toast('Kayıtlar artık otomatik olarak bu klasöre kaydedilecek.');
  } catch { /* iptal */ }
}
async function loadFolder() {
  try {
    const h = await idb('readonly', (s) => s.get('dir'));
    if (h) { state.dirHandle = h; $('folderInfo').textContent = `Kayıt klasörü: ${h.name}`; }
  } catch { /* yoksay */ }
}

/* ---------- Sağ panel aç/kapa ---------- */
function setPanel(hidden) {
  document.body.classList.toggle('panel-hidden', hidden);
  $('btnPanel').textContent = hidden ? '◧ Paneli göster' : '◨ Paneli gizle';
  lsSet('nika.panelHidden', hidden ? '1' : '0');
}

/* ---------- Medya tuşları (kurulum gerektirmeyen global kısayollar) ----------
 * Windows, klavyedeki medya tuşlarını (⏯ ⏭ ⏮) hangi pencere odakta olursa olsun
 * ses çalan tarayıcı sekmesine iletir. Bunun için sayfa duyulmayacak kadar sessiz
 * bir ses döngüsü çalar ve Media Session işleyicilerini kaydeder.
 */
const media = { el: null, active: false };
function silentWav(sec = 12, sr = 8000) {
  const n = sec * sr, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s(8, 'WAVE'); s(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.random() * 2 - 1), true); // ~-90 dB, duyulmaz
  return new Blob([buf], { type: 'audio/wav' });
}
async function startMediaKeys() {
  if (!('mediaSession' in navigator) || !$('chkMediaKeys').checked) return;
  if (!media.el) {
    media.el = new Audio(URL.createObjectURL(silentWav()));
    media.el.loop = true;
    const ms = navigator.mediaSession;
    const on = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* desteklenmiyor */ } };
    on('play', () => cmdRecord());
    on('pause', () => cmdRecord());
    on('stop', () => { if (state.recorder) cmdRecord(); });
    on('nexttrack', () => cmdShot());
    on('previoustrack', () => cmdPause());
  }
  try {
    await media.el.play();
    media.active = true;
    updateMediaSession();
  } catch { media.active = false; }
  showMediaKeyStatus();
}
function stopMediaKeys() {
  if (media.el) media.el.pause();
  media.active = false;
  try { navigator.mediaSession.metadata = null; } catch { /* yoksay */ }
  showMediaKeyStatus();
}
function updateMediaSession() {
  if (!media.active || !('MediaMetadata' in window)) return;
  const rec = state.recorder;
  const status = !rec ? 'Hazır — ⏯ ile kayda başla' : rec.state === 'paused' ? '❚❚ Duraklatıldı — ⏮ ile devam' : '● Kayıt sürüyor — ⏯ ile durdur';
  navigator.mediaSession.metadata = new MediaMetadata({
    title: 'Nika Kayıt', artist: status, album: '⏯ kayıt · ⏮ duraklat · ⏭ ekran görüntüsü',
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  navigator.mediaSession.playbackState = 'playing'; // tuşlar her zaman bize gelsin
}
function showMediaKeyStatus() {
  if (state.extConnected) return;
  const el = $('extStatus');
  if (media.active) {
    el.className = 'small ok';
    el.innerHTML = '✔ Medya tuşları aktif — oyun içindeyken: <kbd>⏯</kbd> kayıt başlat/durdur, <kbd>⏮</kbd> duraklat/devam, <kbd>⏭</kbd> ekran görüntüsü (dizüstünde <kbd>Fn</kbd> + tuş).';
  } else if ($('chkMediaKeys').checked) {
    el.className = 'small muted';
    el.innerHTML = 'Medya tuşları ekran seçildikten sonra aktif olur: <kbd>⏯</kbd> kayıt, <kbd>⏮</kbd> duraklat, <kbd>⏭</kbd> ekran görüntüsü.';
  } else {
    el.className = 'small muted'; el.textContent = 'Medya tuşlarıyla kontrol kapalı.';
  }
}

/* ---------- Global kısayol eklentisi köprüsü (isteğe bağlı) ---------- */
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data) return;
  if (e.data.nikaExt) {
    state.extConnected = true;
    const el = $('extStatus');
    el.className = 'small ok';
    el.innerHTML = '✔ Nika Kısayol eklentisi bağlı — oyun içindeyken: <kbd>Ctrl+Shift+9</kbd> kayıt, <kbd>Ctrl+Shift+8</kbd> duraklat, <kbd>Ctrl+Shift+7</kbd> ekran görüntüsü';
  }
  const cmd = e.data.nikaCommand;
  if (cmd === 'toggle-record') cmdRecord();
  else if (cmd === 'toggle-pause') cmdPause();
  else if (cmd === 'screenshot') cmdShot();
});
window.postMessage({ nikaPing: true }, location.origin);

/* ---------- PWA kurulum ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); installEvt = e;
  $('installBtn').classList.remove('hidden');
});
$('installBtn').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt(); await installEvt.userChoice;
  installEvt = null; $('installBtn').classList.add('hidden');
};
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

/* ---------- Olaylar ---------- */
$('btnScreen').onclick = pickScreen;
$('btnRecord').onclick = () => (state.recorder ? stopRecording() : startRecording());
$('btnPause').onclick = togglePause;
$('btnShot').onclick = screenshot;
$('btnFolder').onclick = pickFolder;
$('btnPanel').onclick = () => setPanel(!document.body.classList.contains('panel-hidden'));
$('btnCropMode').onclick = () => setCropMode(!state.cropMode);
$('chkMic').onchange = toggleMic;
$('chkMediaKeys').onchange = () => ($('chkMediaKeys').checked ? startMediaKeys() : stopMediaKeys());
$('chkCam').onchange = toggleCam;
$('micSelect').onchange = () => $('chkMic').checked && toggleMic();
$('camSelect').onchange = () => $('chkCam').checked && toggleCam();
$('gameAudio').onchange = connectGameAudio;
$('resolution').onchange = onResolutionChange;
$('bitrate').onchange = updateEstimate;
$('volDesktop').oninput = (e) => setVolume(state.desktop, e.target);
$('volMic').oninput = (e) => setVolume(state.mic, e.target);
for (const id of ['fNoise', 'fEcho', 'fAgc']) $(id).onchange = () => $('chkMic').checked && toggleMic();
for (const id of ['fHigh', 'fGate']) $(id).onchange = applyFilters;
$('gateTh').oninput = (e) => { $('gateVal').textContent = e.target.value + ' dB'; applyFilters(); };
document.querySelectorAll('#srcSeg button').forEach((b) => (b.onclick = () => selectSource(b.dataset.src)));
document.querySelectorAll('.toolbar button[data-act]').forEach((b) => (b.onclick = () => doAction(b.dataset.act)));
document.querySelectorAll('.mute').forEach((b) => {
  b.onclick = () => {
    const ch = state[b.dataset.ch];
    ch.muted = !ch.muted;
    b.classList.toggle('muted-on', ch.muted);
    b.textContent = ch.muted ? '🔇' : '🔈';
    setVolume(ch, $(b.dataset.ch === 'desktop' ? 'volDesktop' : 'volMic'));
  };
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input[type=number], input[type=text], select, textarea')) return;
  if (e.key === 'F9') { e.preventDefault(); cmdRecord(); }
  else if (e.key === 'F10') { e.preventDefault(); cmdPause(); }
  else if (e.key === 'F11') { e.preventDefault(); cmdShot(); }
  else if (e.ctrlKey && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); setPanel(!document.body.classList.contains('panel-hidden')); return; }
    const act = { f: 'fit', s: 'cover', d: 'center', r: 'reset' }[k];
    if (act && sources[state.selected].stream) { e.preventDefault(); doAction(act); }
  } else if (e.key === 'Escape') { hideMenu(); if (state.cropMode) setCropMode(false); }
});
window.addEventListener('beforeunload', (e) => { if (state.recorder) { e.preventDefault(); e.returnValue = ''; } });
navigator.mediaDevices?.addEventListener?.('devicechange', listDevices);

/* ---------- Başlangıç ---------- */
function unsupported() {
  toast('Bu tarayıcı Nika Kayıt\'ı desteklemiyor. Bilgisayarda güncel Chrome veya Edge kullanın.', 15000);
  $('btnScreen').disabled = true;
}
if (!SUPPORTED || !navigator.mediaDevices?.getDisplayMedia) unsupported();
else {
  initWorker();
  detectFormats().then((ok) => { if (!ok) unsupported(); });
}
setPanel(lsGet('nika.panelHidden') === '1');
updateEstimate();
showCropInputs();
listDevices();
loadFolder();
requestAnimationFrame(renderOverlay);
