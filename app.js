/* OyunKayıt Studio v2 — tarayıcı tabanlı oyun/ekran kayıt uygulaması
 *
 * Görüntü yolu: ekran ve kamera kareleri sabit 60 FPS'lik bir zamanlayıcıyla
 * çıkış tuvaline (seçilen çözünürlükte) çizilir; her tik bir kare olarak kodlayıcıya
 * gönderilir. Böylece Windows ekran yakalaması kare atlasa bile kayıt sabit 60 FPS olur.
 */
'use strict';

const $ = (id) => document.getElementById(id);
const FPS = 60;
const MIN_BITRATE = 10000000; // en düşük 10000 kbps
const OUT_SIZES = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440], 2160: [3840, 2160], 4320: [7680, 4320] };
const RECOMMENDED = { 720: 10000000, 1080: 10000000, 1440: 20000000, 2160: 50000000, 4320: 120000000 };

const canvas = $('canvas');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
const overlay = $('overlay');
const octx = overlay.getContext('2d');

/* Kaynaklar: her biri bir dönüştürme (t) taşır — çıkış tuvali koordinatlarında */
function makeSource(kind) {
  return { kind, stream: null, video: null, reader: null, frame: null, natW: 0, natH: 0,
    t: null, fitMode: kind === 'screen' ? 'fit' : null };
}
const sources = { screen: makeSource('screen'), cam: makeSource('cam') };

const state = {
  selected: 'screen',
  gameAudioStream: null,
  micStream: null,
  audioCtx: null, dest: null, gateNode: null, highpass: null, micInput: null,
  desktop: { source: null, gain: null, analyser: null, muted: false },
  mic: { source: null, gain: null, analyser: null, muted: false },
  recorder: null, bytes: 0,
  dirHandle: null,
  recStart: 0, pausedTotal: 0, pauseStart: 0, timerId: null,
  ticker: null,
  gen: null, genWriter: null, genPending: 0, capTrack: null,
  frameCount: 0, fpsT0: 0,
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
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
function stopStream(s) { if (s) s.getTracks().forEach((t) => t.stop()); }

/* ---------- Format desteği (AAC ses öncelikli: Windows'ta her oynatıcıda açılır) ---------- */
const FORMATS = [
  { label: 'MP4 (H.264 + AAC)', mime: 'video/mp4;codecs=avc1.640034,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4 (H.264 + AAC)', mime: 'video/mp4;codecs=avc1.640033,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4 (H.264 + AAC)', mime: 'video/mp4;codecs=avc1.64002A,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4 (H.264 + AAC)', mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4 (H.264 + Opus)', mime: 'video/mp4;codecs=avc1,opus', ext: 'mp4' },
  { label: 'MP4', mime: 'video/mp4', ext: 'mp4' },
  { label: 'WebM (H.264)', mime: 'video/webm;codecs=h264,opus', ext: 'webm' },
  { label: 'WebM (VP9)', mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { label: 'WebM (VP8)', mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
];
function fillFormats() {
  const sel = $('format'); const seen = new Set();
  FORMATS.forEach((f, i) => {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported(f.mime) || seen.has(f.label)) return;
    seen.add(f.label);
    const o = document.createElement('option'); o.value = i; o.textContent = f.label; sel.appendChild(o);
  });
  if (!sel.options.length) toast('Bu tarayıcı video kaydını desteklemiyor. Chrome veya Edge kullanın.', 8000);
}

/* ---------- Çıkış boyutu ---------- */
function outSize() { return OUT_SIZES[$('resolution').value] || OUT_SIZES[1080]; }
function applyOutSize() {
  const [W, H] = outSize();
  if (canvas.width === W && canvas.height === H) return;
  const k = W / canvas.width;
  for (const s of Object.values(sources)) {
    if (s.t) { s.t.x *= k; s.t.y *= k; s.t.w *= k; s.t.h *= k; }
  }
  canvas.width = overlay.width = W;
  canvas.height = overlay.height = H;
  for (const s of Object.values(sources)) if (s.fitMode && s.t) applyFit(s, s.fitMode);
}

/* ---------- Dönüştürme (transform) ---------- */
const isSide = (s) => s.t && s.t.rot % 180 !== 0;
function rotatedNat(s) { return isSide(s) ? [s.natH, s.natW] : [s.natW, s.natH]; }
function defaultT(s) {
  const [W, H] = outSize();
  if (s.kind === 'screen') return { x: 0, y: 0, w: W, h: H, rot: 0, flipH: false, flipV: false };
  const w = Math.round(W * 0.25), h = Math.round(w * (s.natH / s.natW || 9 / 16)), m = Math.round(W * 0.015);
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
  const s = sources[key];
  if (!s.stream || !s.t) return toast(key === 'cam' ? 'Önce web kamerasını açın.' : 'Önce ekran/oyun seçin.');
  const [W, H] = outSize();
  const t = s.t;
  const rotate = (deg) => {
    const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    t.rot = (t.rot + deg + 360) % 360;
    if (deg % 180) { [t.w, t.h] = [t.h, t.w]; }
    t.x = cx - t.w / 2; t.y = cy - t.h / 2;
    if (s.fitMode) applyFit(s, s.fitMode);
  };
  switch (act) {
    case 'fit': case 'cover': case 'stretch': applyFit(s, act); return;
    case 'center': t.x = (W - t.w) / 2; t.y = (H - t.h) / 2; break;
    case 'centerV': t.y = (H - t.h) / 2; break;
    case 'centerH': t.x = (W - t.w) / 2; break;
    case 'rotR': rotate(90); return;
    case 'rotL': rotate(-90); return;
    case 'rot180': rotate(180); return;
    case 'flipH': t.flipH = !t.flipH; return;
    case 'flipV': t.flipV = !t.flipV; return;
    case 'reset':
      s.t = defaultT(s);
      if (s.kind === 'screen') applyFit(s, 'fit'); else s.fitMode = null;
      return;
  }
  s.fitMode = null;
}
function selectSource(key) {
  state.selected = key;
  document.querySelectorAll('#srcSeg button').forEach((b) => b.classList.toggle('on', b.dataset.src === key));
}

/* ---------- Kare okuma ---------- */
async function attachVideo(src, stream) {
  src.stream = stream;
  const track = stream.getVideoTracks()[0];
  if ('MediaStreamTrackProcessor' in window) {
    // Kareler doğrudan okunur — uygulama penceresi arka plandayken de çalışır
    const proc = new MediaStreamTrackProcessor({ track });
    const reader = proc.readable.getReader();
    src.reader = reader;
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (src.frame) src.frame.close();
          src.frame = value;
          updateNat(src, value.displayWidth, value.displayHeight);
        }
      } catch { /* akış kapandı */ }
    })();
  } else {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.srcObject = stream;
    await v.play();
    src.video = v;
    v.addEventListener('resize', () => updateNat(src, v.videoWidth, v.videoHeight));
    updateNat(src, v.videoWidth, v.videoHeight);
  }
}
function updateNat(src, w, h) {
  if (!w || !h || (w === src.natW && h === src.natH)) return;
  src.natW = w; src.natH = h;
  if (!src.t) { src.t = defaultT(src); if (src.kind === 'screen') applyFit(src, 'fit'); }
  else if (src.fitMode) applyFit(src, src.fitMode);
  updateEstimate();
}
function detachVideo(src) {
  try { src.reader?.cancel(); } catch { /* yoksay */ }
  src.reader = null;
  if (src.frame) { src.frame.close(); src.frame = null; }
  if (src.video) { src.video.srcObject = null; src.video = null; }
  stopStream(src.stream); src.stream = null;
  src.natW = src.natH = 0;
}
const imageOf = (s) => s.frame || (s.video && s.video.readyState >= 2 ? s.video : null);

/* ---------- Çizim ---------- */
function drawSource(c, s) {
  const img = imageOf(s);
  if (!img || !s.t) return;
  const t = s.t;
  c.save();
  c.translate(t.x + t.w / 2, t.y + t.h / 2);
  c.rotate((t.rot * Math.PI) / 180);
  c.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
  const side = t.rot % 180 !== 0;
  const dw = side ? t.h : t.w, dh = side ? t.w : t.h;
  c.drawImage(img, -dw / 2, -dh / 2, dw, dh);
  c.restore();
}
function render() {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawSource(ctx, sources.screen);
  drawSource(ctx, sources.cam);
}
function handles(t) {
  const xs = { w: t.x, c: t.x + t.w / 2, e: t.x + t.w };
  const ys = { n: t.y, c: t.y + t.h / 2, s: t.y + t.h };
  return [['nw', xs.w, ys.n], ['n', xs.c, ys.n], ['ne', xs.e, ys.n], ['e', xs.e, ys.c],
    ['se', xs.e, ys.s], ['s', xs.c, ys.s], ['sw', xs.w, ys.s], ['w', xs.w, ys.c]];
}
function uiScale() { return overlay.width / (overlay.clientWidth || overlay.width); }
function renderOverlay() {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const s = sources[state.selected];
  if (!s.stream || !s.t) return;
  const k = uiScale(), t = s.t;
  octx.lineWidth = 2 * k;
  octx.strokeStyle = '#ff4757';
  octx.strokeRect(t.x, t.y, t.w, t.h);
  octx.fillStyle = '#ff4757';
  const hs = 9 * k;
  for (const [, x, y] of handles(t)) octx.fillRect(x - hs / 2, y - hs / 2, hs, hs);
}

/* ---------- Sabit kare hızlı zamanlayıcı (Worker: arka planda kısılmaz) ---------- */
function startTicker() {
  if (state.ticker) return;
  // Ana iş parçacığı bir önceki kareyi bitirmeden yenisi gönderilmez (yavaş bilgisayarda kuyruk birikmesin)
  const code = `let next, iv, on = false, busy = false;
    function loop(){ if(!on) return; next += iv; if(!busy){ busy = true; postMessage(0); }
      setTimeout(loop, Math.max(0, next - performance.now())); }
    onmessage = (e) => { if (e.data === 'ack') { busy = false; return; }
      iv = e.data; next = performance.now(); if(!on){ on = true; loop(); } };`;
  state.ticker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  state.ticker.onmessage = tick;
  state.ticker.postMessage(1000 / FPS);
}
let lastOverlay = 0;
function tick() {
  try { tickInner(); } finally { state.ticker.postMessage('ack'); }
}
function tickInner() {
  render();
  const now = performance.now();
  if (!document.hidden && now - lastOverlay > 33) { renderOverlay(); lastOverlay = now; }
  if (state.recorder && state.recorder.state === 'recording') pushFrame(now);
  // FPS göstergesi
  state.frameCount++;
  if (now - state.fpsT0 >= 1000) {
    $('fpsInfo').textContent = `${Math.round((state.frameCount * 1000) / (now - state.fpsT0))} FPS`;
    state.frameCount = 0; state.fpsT0 = now;
  }
}
function pushFrame(now) {
  if (state.genWriter) {
    if (state.genPending > 3) return; // kodlayıcı yetişemiyorsa kuyruğu şişirme
    const vf = new VideoFrame(canvas, { timestamp: Math.round(now * 1000), duration: Math.round(1e6 / FPS) });
    state.genPending++;
    state.genWriter.write(vf).catch(() => {}).finally(() => state.genPending--);
  } else if (state.capTrack?.requestFrame) {
    state.capTrack.requestFrame();
  }
}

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
    if (db > p.threshold[0]) this.hold = Math.round(0.25 * sampleRate / n); // 250 ms bekletme
    else if (this.hold > 0) this.hold--;
    const target = !enabled || this.hold > 0 ? 1 : 0;
    for (let i = 0; i < n; i++) {
      this.g += (target - this.g) * (target > this.g ? 0.02 : 0.0008); // hızlı aç, yumuşak kapat
      for (let c = 0; c < out.length; c++) out[c][i] = (inp[c] || inp[0])[i] * this.g;
    }
    return true;
  }
}
registerProcessor('noise-gate', NoiseGate);`;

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
  // Mikrofon zinciri: giriş → düşük frekans filtresi → gürültü kapısı → ses seviyesi
  state.micInput = ac.createGain();
  state.highpass = ac.createBiquadFilter();
  state.highpass.type = 'highpass';
  state.micInput.connect(state.highpass);
  try {
    await ac.audioWorklet.addModule(URL.createObjectURL(new Blob([GATE_CODE], { type: 'text/javascript' })));
    state.gateNode = new AudioWorkletNode(ac, 'noise-gate', { outputChannelCount: [1] });
    state.highpass.connect(state.gateNode);
    state.gateNode.connect(state.mic.gain);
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

/* Oyun sesi: ekran paylaşımından ya da bir ses giriş aygıtından (Stereo Mix / VB-CABLE) */
async function connectGameAudio() {
  await ensureAudio();
  stopStream(state.gameAudioStream); state.gameAudioStream = null;
  const mode = $('gameAudio').value;
  let stream = null;
  if (mode === 'display') {
    stream = sources.screen.stream;
  } else if (mode !== 'none') {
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
  try {
    await ensureAudio();
    if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: FPS, max: FPS }, width: { max: 7680 }, height: { max: 4320 }, cursor: 'always' },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, channelCount: 2 },
      systemAudio: 'include',
      windowAudio: 'system',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    });
    const s = sources.screen;
    const keepT = s.t;
    detachVideo(s);
    s.t = keepT;
    await attachVideo(s, stream);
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
    startTicker();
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
      await attachVideo(s, stream);
      selectSource('cam');
      await listDevices();
    } catch (e) {
      $('chkCam').checked = false;
      toast('Kamera açılamadı: ' + e.message, 5000);
    }
  } else if (state.selected === 'cam') selectSource('screen');
}

/* ---------- Fare ile taşıma / boyutlandırma ---------- */
function toCanvas(e) {
  const r = overlay.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * overlay.width, ((e.clientY - r.top) / r.height) * overlay.height];
}
const inside = (t, x, y) => t && x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h;
function hitHandle(s, x, y) {
  if (!s.stream || !s.t) return null;
  const r = 12 * uiScale();
  for (const [id, hx, hy] of handles(s.t)) if (Math.abs(x - hx) <= r && Math.abs(y - hy) <= r) return id;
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
  let key = state.selected;
  let h = hitHandle(sources[key], x, y);
  if (!h) {
    const hit = hitSource(x, y);
    if (!hit) return;
    key = hit; selectSource(key);
  }
  const s = sources[key];
  drag = { key, handle: h, x0: x, y0: y, b: { ...s.t } };
  overlay.setPointerCapture(e.pointerId);
});
overlay.addEventListener('pointermove', (e) => {
  const [x, y] = toCanvas(e);
  if (!drag) {
    const h = hitHandle(sources[state.selected], x, y);
    overlay.style.cursor = h ? CURSORS[h] : hitSource(x, y) ? 'move' : 'default';
    return;
  }
  const s = sources[drag.key], t = s.t, b = drag.b;
  const dx = x - drag.x0, dy = y - drag.y0;
  const [W, H] = outSize();
  const snap = 16 * uiScale();
  s.fitMode = null;
  if (!drag.handle) {
    t.x = b.x + dx; t.y = b.y + dy;
    // kenarlara yapışma
    if (Math.abs(t.x) < snap) t.x = 0;
    if (Math.abs(t.y) < snap) t.y = 0;
    if (Math.abs(t.x + t.w - W) < snap) t.x = W - t.w;
    if (Math.abs(t.y + t.h - H) < snap) t.y = H - t.h;
    return;
  }
  const hd = drag.handle, min = 20;
  let { x: nx, y: ny, w: nw, h: nh } = b;
  if (hd.includes('e')) nw = Math.max(min, b.w + dx);
  if (hd.includes('w')) { nw = Math.max(min, b.w - dx); nx = b.x + b.w - nw; }
  if (hd.includes('s')) nh = Math.max(min, b.h + dy);
  if (hd.includes('n')) { nh = Math.max(min, b.h - dy); ny = b.y + b.h - nh; }
  if (e.shiftKey && hd.length === 2) { // köşeden oran koruyarak
    const ratio = b.w / b.h;
    if (nw / nh > ratio) nh = nw / ratio; else nw = nh * ratio;
    if (hd.includes('w')) nx = b.x + b.w - nw;
    if (hd.includes('n')) ny = b.y + b.h - nh;
  }
  Object.assign(t, { x: nx, y: ny, w: nw, h: nh });
});
overlay.addEventListener('pointerup', () => { drag = null; });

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
  const mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.min(e.clientX, innerWidth - mw - 8) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - mh - 8) + 'px';
});
$('ctxMenu').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) { doAction(b.dataset.act); hideMenu(); }
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctxMenu') && e.target !== overlay) hideMenu(); });

/* ---------- Kayıt ---------- */
function makeVideoTrack() {
  state.genWriter = null; state.capTrack = null; state.genPending = 0;
  if ('MediaStreamTrackGenerator' in window && 'VideoFrame' in window) {
    // Her tik tam olarak bir kare: gerçek sabit 60 FPS
    state.gen = new MediaStreamTrackGenerator({ kind: 'video' });
    state.genWriter = state.gen.writable.getWriter();
    return state.gen;
  }
  const cs = canvas.captureStream(0);
  state.capTrack = cs.getVideoTracks()[0];
  return state.capTrack;
}
async function startRecording() {
  if (!sources.screen.stream) return toast('Önce bir ekran/oyun seçin.');
  const fmt = FORMATS[+$('format').value];
  if (!fmt) return toast('Desteklenen format yok.');
  await ensureAudio();
  if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();
  applyOutSize();

  const tracks = [makeVideoTrack()];
  if (state.desktop.source || state.mic.source) tracks.push(...state.dest.stream.getAudioTracks());
  if (!state.desktop.source && $('gameAudio').value !== 'none') toast('Uyarı: oyun sesi alınmıyor, kayıtta oyun sesi olmayacak.', 6000);
  const stream = new MediaStream(tracks);

  const name = `Kayit_${stamp()}.${fmt.ext}`;
  state.bytes = 0;
  let writable = null, fileHandle = null;
  if (state.dirHandle && (await verifyPermission(state.dirHandle))) {
    try {
      fileHandle = await state.dirHandle.getFileHandle(name, { create: true });
      writable = await fileHandle.createWritable();
    } catch { toast('Klasöre yazılamadı, kayıt bellekte tutulacak.'); }
  }
  if (!writable) toast('Uyarı: kayıt klasörü seçilmedi. Uzun kayıtlar bellekte tutulur. “Kayıt klasörü seç” önerilir.', 7000);

  const opts = {
    mimeType: fmt.mime,
    videoBitsPerSecond: Math.max(MIN_BITRATE, +$('bitrate').value),
    audioBitsPerSecond: 192000,
    videoBitrateMode: $('brMode').value,
    videoKeyFrameIntervalDuration: 2000,
  };
  let rec;
  try { rec = new MediaRecorder(stream, opts); }
  catch {
    try { delete opts.videoBitrateMode; delete opts.videoKeyFrameIntervalDuration; rec = new MediaRecorder(stream, opts); }
    catch (e) { return toast('Kayıt başlatılamadı: ' + e.message, 5000); }
  }

  const chunks = [], writeQueue = [];
  const gen = state.gen;
  rec.ondataavailable = (e) => {
    if (!e.data || !e.data.size) return;
    state.bytes += e.data.size;
    $('sizeInfo').textContent = fmtSize(state.bytes);
    if (writable) writeQueue.push(writable.write(e.data));
    else chunks.push(e.data);
  };
  rec.onstop = async () => {
    await Promise.allSettled(writeQueue);
    let file;
    if (writable) { await writable.close(); file = await fileHandle.getFile(); }
    else file = new Blob(chunks, { type: fmt.mime.split(';')[0] });
    addRecording({ name, url: URL.createObjectURL(file), size: file.size, duration: rec._duration, type: 'video', saved: !!writable });
    try { gen?.stop(); } catch { /* yoksay */ }
  };
  rec.onerror = (e) => {
    toast('Kayıt hatası: ' + (e.error?.message || 'kodlayıcı bu ayarı desteklemiyor') + '. Daha düşük çözünürlük deneyin.', 8000);
    stopRecording();
  };
  rec.start(1000);
  state.recorder = rec;
  state.recStart = performance.now(); state.pausedTotal = 0; state.pauseStart = 0;
  state.timerId = setInterval(() => ($('timer').textContent = fmtTime(elapsed())), 250);
  setRecordingUI(true);
  toast('Kayıt başladı ⏺');
}
function elapsed() {
  if (!state.recStart) return 0;
  return (state.pauseStart || performance.now()) - state.recStart - state.pausedTotal;
}
async function stopRecording() {
  const rec = state.recorder;
  if (!rec) return;
  state.recorder = null;
  rec._duration = elapsed();
  clearInterval(state.timerId);
  if (rec.state !== 'inactive') rec.stop();
  state.genWriter = null; state.capTrack = null;
  setRecordingUI(false);
  toast('Kayıt kaydedildi ✔');
}
function togglePause() {
  const rec = state.recorder;
  if (!rec) return;
  const ind = $('recIndicator');
  if (rec.state === 'recording') {
    rec.pause(); state.pauseStart = performance.now();
    $('btnPause').textContent = '▶ Devam Et';
    ind.className = 'rec-ind paused'; ind.textContent = '❚❚ DURAKLATILDI';
  } else if (rec.state === 'paused') {
    rec.resume(); state.pausedTotal += performance.now() - state.pauseStart; state.pauseStart = 0;
    $('btnPause').textContent = '⏸ Duraklat';
    ind.className = 'rec-ind on'; ind.textContent = '● KAYIT';
  }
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
  document.title = on ? '⏺ Kayıt — OyunKayıt Studio' : 'OyunKayıt Studio';
}

/* ---------- Boyut tahmini ---------- */
function updateEstimate() {
  const res = +$('resolution').value, br = Math.max(MIN_BITRATE, +$('bitrate').value);
  const gb = ((br + 192000) * 1800) / 8 / 1e9;
  let txt = `Tahmini boyut: 30 dk ≈ ${gb.toFixed(1)} GB, 1 saat ≈ ${(gb * 2).toFixed(1)} GB.`;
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
  render();
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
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
const DB = 'oyunkayit', STORE = 'kv';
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
    const h = await window.showDirectoryPicker({ id: 'oyunkayit', mode: 'readwrite', startIn: 'videos' });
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
$('chkMic').onchange = toggleMic;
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
  if (e.target.matches('input, select, textarea')) return;
  if (e.key === 'F9') { e.preventDefault(); if (!$('btnRecord').disabled) $('btnRecord').click(); }
  else if (e.key === 'F10') { e.preventDefault(); togglePause(); }
  else if (e.key === 'F11') { e.preventDefault(); screenshot(); }
  else if (e.ctrlKey && !e.shiftKey && !e.altKey) {
    const map = { f: 'fit', s: 'cover', d: 'center', r: 'reset' };
    const act = map[e.key.toLowerCase()];
    if (act && sources[state.selected].stream) { e.preventDefault(); doAction(act); }
  } else if (e.key === 'Escape') hideMenu();
});
window.addEventListener('beforeunload', (e) => { if (state.recorder) { e.preventDefault(); e.returnValue = ''; } });
navigator.mediaDevices?.addEventListener?.('devicechange', listDevices);

/* ---------- Başlangıç ---------- */
if (!navigator.mediaDevices?.getDisplayMedia) {
  toast('Bu tarayıcı ekran yakalamayı desteklemiyor. Bilgisayarda Chrome veya Edge kullanın.', 10000);
  $('btnScreen').disabled = true;
}
fillFormats();
applyOutSize();
updateEstimate();
listDevices();
loadFolder();
