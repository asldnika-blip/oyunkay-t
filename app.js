/* OyunKayıt Studio — tarayıcı tabanlı oyun/ekran kayıt uygulaması
 * Kullanılan API'ler: getDisplayMedia, getUserMedia, Web Audio, MediaRecorder,
 * Canvas captureStream, File System Access API (Chrome/Edge).
 */
'use strict';

const $ = (id) => document.getElementById(id);
const FPS = 60;              // tüm kayıtlar 60 FPS
const MIN_BITRATE = 10000000; // en düşük 10000 kbps

const state = {
  screenStream: null,
  screenVideo: null,
  micStream: null,
  camStream: null,
  camVideo: null,
  audioCtx: null,
  dest: null,
  desktop: { source: null, gain: null, analyser: null, muted: false },
  mic: { source: null, gain: null, analyser: null, muted: false },
  recorder: null,
  bytes: 0,
  writable: null,       // klasöre doğrudan yazma akışı
  fileHandle: null,
  dirHandle: null,
  recStart: 0,
  pausedTotal: 0,
  pauseStart: 0,
  timerId: null,
  ticker: null,         // arka planda da çalışan çizim zamanlayıcısı (Worker)
  usingCanvas: false,
  canvasStream: null,
  currentExt: 'webm',
};

const canvas = $('canvas');
const ctx = canvas.getContext('2d', { alpha: false });

/* ---------- Yardımcılar ---------- */
function toast(msg, ms = 2800) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const pad = (n) => String(n).padStart(2, '0');
function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
function fmtSize(b) {
  return b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB';
}
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/* ---------- Çözünürlük önerileri & boyut tahmini ---------- */
const RECOMMENDED = { 720: 10000000, 1080: 10000000, 1440: 20000000, 2160: 50000000, 4320: 120000000 };
function updateEstimate() {
  const res = +$('resolution').value, br = Math.max(MIN_BITRATE, +$('bitrate').value);
  const gbPer30 = ((br + 192000) * 1800) / 8 / 1e9;
  let txt = `Tahmini boyut: 30 dk ≈ ${gbPer30.toFixed(1)} GB, 1 saat ≈ ${(gbPer30 * 2).toFixed(1)} GB.`;
  const src = state.screenVideo?.videoHeight;
  if (src && src < res) txt += ` Ekranınız ${src}p; görüntü ${res}p'ye büyütülecek (netlik artmaz).`;
  if (res >= 4320) txt += ' 8K60 çoğu ekran kartında tarayıcıdan kaydedilemez; kayıt başlamazsa 4K seçin.';
  else if (res >= 2160) txt += ' 4K60 güçlü bir ekran kartı ister.';
  $('sizeEstimate').textContent = txt;
}
function onResolutionChange() {
  const rec = RECOMMENDED[+$('resolution').value];
  if (+$('bitrate').value < rec) $('bitrate').value = String(rec);
  updateEstimate();
}

/* ---------- Format desteği ---------- */
const FORMATS = [
  { label: 'MP4 (H.264)', mime: 'video/mp4;codecs=avc1.640033,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4 (H.264)', mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
  { label: 'MP4', mime: 'video/mp4', ext: 'mp4' },
  { label: 'WebM (H.264)', mime: 'video/webm;codecs=h264,opus', ext: 'webm' },
  { label: 'WebM (VP9)', mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { label: 'WebM (VP8)', mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
];
function fillFormats() {
  const sel = $('format');
  const seen = new Set();
  FORMATS.forEach((f, i) => {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported(f.mime) || seen.has(f.label)) return;
    seen.add(f.label);
    const o = document.createElement('option');
    o.value = i; o.textContent = f.label;
    sel.appendChild(o);
  });
  if (!sel.options.length) {
    toast('Bu tarayıcı video kaydını desteklemiyor. Chrome veya Edge kullanın.', 8000);
  }
}

/* ---------- Ses (Web Audio mikseri) ---------- */
function ensureAudio() {
  if (state.audioCtx) return;
  state.audioCtx = new AudioContext({ latencyHint: 'interactive' });
  state.dest = state.audioCtx.createMediaStreamDestination();
  for (const ch of [state.desktop, state.mic]) {
    ch.gain = state.audioCtx.createGain();
    ch.analyser = state.audioCtx.createAnalyser();
    ch.analyser.fftSize = 512;
    ch.gain.connect(ch.analyser);
    ch.gain.connect(state.dest);
  }
  state.desktop.gain.gain.value = +$('volDesktop').value;
  state.mic.gain.gain.value = +$('volMic').value;
  requestAnimationFrame(updateMeters);
}
function connectAudio(ch, stream) {
  ensureAudio();
  if (ch.source) { ch.source.disconnect(); ch.source = null; }
  if (stream && stream.getAudioTracks().length) {
    ch.source = state.audioCtx.createMediaStreamSource(stream);
    ch.source.connect(ch.gain);
  }
}
const meterBuf = new Uint8Array(512);
function level(an) {
  if (!an) return 0;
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
function setVolume(ch, slider) {
  if (!ch.gain) return;
  ch.gain.gain.value = ch.muted ? 0 : +slider.value;
}

/* ---------- Ekran yakalama ---------- */
async function pickScreen() {
  try {
    const fps = FPS;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: fps, max: fps }, cursor: 'always' },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
    if (state.recorder) await stopRecording();
    stopStream(state.screenStream);
    state.screenStream = stream;

    const v = state.screenVideo || document.createElement('video');
    v.muted = true; v.playsInline = true;
    v.srcObject = stream;
    await v.play();
    state.screenVideo = v;

    connectAudio(state.desktop, stream);
    if (!stream.getAudioTracks().length) {
      toast('Sistem sesi alınmadı. Ses için seçim penceresinde “Sistem sesini paylaş” kutusunu işaretleyin.', 6000);
    }

    stream.getVideoTracks()[0].addEventListener('ended', onScreenEnded);
    resizeCanvas();
    updateEstimate();
    $('placeholder').classList.add('hidden');
    $('btnRecord').disabled = false;
    $('btnShot').disabled = false;
    startTicker();
    toast('Kaynak hazır. F9 ile kayda başlayabilirsiniz.');
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Ekran yakalanamadı: ' + e.message, 5000);
  }
}
function onScreenEnded() {
  if (state.recorder) stopRecording();
  state.screenStream = null;
  connectAudio(state.desktop, null);
  $('placeholder').classList.remove('hidden');
  $('btnRecord').disabled = true;
  $('btnShot').disabled = true;
  toast('Ekran paylaşımı sona erdi.');
}
function stopStream(s) { if (s) s.getTracks().forEach((t) => t.stop()); }

function targetSize() {
  const v = state.screenVideo;
  let w = v?.videoWidth || 1920, h = v?.videoHeight || 1080;
  const res = +$('resolution').value; // 720 veya 1080
  w = Math.round(w * (res / h)); h = res;
  return { w: w & ~1, h: h & ~1 };
}
function resizeCanvas() {
  const { w, h } = targetSize();
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
}

/* ---------- Mikrofon & kamera ---------- */
async function listDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, fallback) => {
      const cur = sel.value;
      sel.innerHTML = '';
      devs.filter((d) => d.kind === kind).forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId; o.textContent = d.label || `${fallback} ${i + 1}`;
        sel.appendChild(o);
      });
      if (cur) sel.value = cur;
    };
    fill($('micSelect'), 'audioinput', 'Mikrofon');
    fill($('camSelect'), 'videoinput', 'Kamera');
  } catch { /* yoksay */ }
}
async function toggleMic() {
  stopStream(state.micStream); state.micStream = null;
  if ($('chkMic').checked) {
    try {
      const id = $('micSelect').value;
      state.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: id ? { exact: id } : undefined, echoCancellation: true, noiseSuppression: true },
      });
      await listDevices();
    } catch (e) {
      $('chkMic').checked = false;
      toast('Mikrofon açılamadı: ' + e.message, 5000);
    }
  }
  connectAudio(state.mic, state.micStream);
}
async function toggleCam() {
  stopStream(state.camStream); state.camStream = null;
  if ($('chkCam').checked) {
    try {
      const id = $('camSelect').value;
      state.camStream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      const v = state.camVideo || document.createElement('video');
      v.muted = true; v.playsInline = true; v.srcObject = state.camStream;
      await v.play();
      state.camVideo = v;
      await listDevices();
    } catch (e) {
      $('chkCam').checked = false;
      toast('Kamera açılamadı: ' + e.message, 5000);
    }
  }
}

/* ---------- Çizim döngüsü (Worker zamanlayıcı: sekme arka plandayken de çalışır) ---------- */
function startTicker() {
  if (state.ticker) state.ticker.terminate();
  const fps = FPS;
  const code = `let id; onmessage = (e) => { clearInterval(id); id = setInterval(() => postMessage(0), e.data); };`;
  state.ticker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  state.ticker.onmessage = draw;
  state.ticker.postMessage(1000 / fps);
}
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function draw() {
  const v = state.screenVideo;
  if (!state.screenStream || !v || v.readyState < 2) return;
  if (!state.recorder) resizeCanvas();
  const W = canvas.width, H = canvas.height;
  ctx.drawImage(v, 0, 0, W, H);

  const cv = state.camVideo;
  if (state.camStream && cv && cv.readyState >= 2) {
    const cw = Math.round(W * +$('camSize').value);
    const ch = Math.round(cw * (cv.videoHeight / cv.videoWidth || 9 / 16));
    const m = Math.round(W * 0.015);
    const pos = $('camPos').value;
    const x = pos.includes('r') ? W - cw - m : m;
    const y = pos.includes('b') ? H - ch - m : m;
    ctx.save();
    roundRect(x, y, cw, ch, 12);
    ctx.clip();
    ctx.drawImage(cv, x, y, cw, ch);
    ctx.restore();
    ctx.lineWidth = 3; ctx.strokeStyle = '#4f8cff';
    roundRect(x, y, cw, ch, 12); ctx.stroke();
  }
}

/* ---------- Kayıt ---------- */
async function startRecording() {
  if (!state.screenStream) return toast('Önce bir ekran/oyun seçin.');
  const fmt = FORMATS[+$('format').value];
  if (!fmt) return toast('Desteklenen format yok.');
  ensureAudio();
  if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();

  // Kamera yoksa ekran görüntüsünü doğrudan kaydet (en akıcı, en düşük gecikme).
  // Kamera varsa birleştirilmiş tuvali kaydet.
  state.usingCanvas = !!state.camStream;
  let videoTrack;
  if (state.usingCanvas) {
    resizeCanvas();
    state.canvasStream = canvas.captureStream(FPS);
    videoTrack = state.canvasStream.getVideoTracks()[0];
  } else {
    videoTrack = state.screenStream.getVideoTracks()[0];
    const { w, h } = targetSize();
    try { await videoTrack.applyConstraints({ width: w, height: h, frameRate: FPS }); } catch { /* yoksay */ }
    const st = videoTrack.getSettings();
    if (st.height && st.height < h) {
      // Kaynak hedef çözünürlükten küçükse tuval üzerinden büyütülerek kaydedilir
      state.usingCanvas = true;
      resizeCanvas();
      state.canvasStream = canvas.captureStream(FPS);
      videoTrack = state.canvasStream.getVideoTracks()[0];
    }
  }
  const tracks = [videoTrack];
  if (state.desktop.source || state.mic.source) tracks.push(...state.dest.stream.getAudioTracks());
  const stream = new MediaStream(tracks);

  state.currentExt = fmt.ext;
  const name = `Kayit_${stamp()}.${fmt.ext}`;
  state.bytes = 0; state.writable = null; state.fileHandle = null;

  // Klasör seçildiyse doğrudan diske yaz (uzun kayıtlarda RAM dolmaz)
  if (state.dirHandle && (await verifyPermission(state.dirHandle))) {
    try {
      state.fileHandle = await state.dirHandle.getFileHandle(name, { create: true });
      state.writable = await state.fileHandle.createWritable();
    } catch (e) { toast('Klasöre yazılamadı, kayıt bellekte tutulacak.'); }
  }

  if (!state.writable) {
    toast('Uyarı: kayıt klasörü seçilmedi. Uzun kayıtlar bellekte tutulur ve bilgisayarı yavaşlatabilir. “Kayıt klasörü seç” önerilir.', 7000);
  }

  let rec;
  try {
    rec = new MediaRecorder(stream, {
      mimeType: fmt.mime,
      videoBitsPerSecond: Math.max(MIN_BITRATE, +$('bitrate').value),
      audioBitsPerSecond: 192000,
    });
  } catch (e) {
    return toast('Kayıt başlatılamadı: ' + e.message, 5000);
  }
  const writeQueue = [];
  // Bu kayda ait değişkenler (bir sonraki kayıtla karışmasın diye yerel tutulur)
  const writable = state.writable, fileHandle = state.fileHandle, chunks = [];
  const canvasStream = state.canvasStream;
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
    if (writable) {
      await writable.close();
      file = await fileHandle.getFile();
    } else {
      file = new Blob(chunks, { type: fmt.mime.split(';')[0] });
    }
    addRecording({ name, url: URL.createObjectURL(file), size: file.size, duration: rec._duration, type: 'video', saved: !!writable });
    if (canvasStream) stopStream(canvasStream);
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
  const now = state.pauseStart || performance.now();
  return now - state.recStart - state.pausedTotal;
}
async function stopRecording() {
  const rec = state.recorder;
  if (!rec) return;
  state.recorder = null;
  rec._duration = elapsed();
  clearInterval(state.timerId);
  if (rec.state !== 'inactive') rec.stop();
  setRecordingUI(false);
  toast('Kayıt kaydedildi ✔');
}
function togglePause() {
  const rec = state.recorder;
  if (!rec) return;
  if (rec.state === 'recording') {
    rec.pause(); state.pauseStart = performance.now();
    $('btnPause').textContent = '▶ Devam Et';
    $('recIndicator').className = 'rec-ind paused';
    $('recIndicator').textContent = '❚❚ DURAKLATILDI';
  } else if (rec.state === 'paused') {
    rec.resume(); state.pausedTotal += performance.now() - state.pauseStart; state.pauseStart = 0;
    $('btnPause').textContent = '⏸ Duraklat';
    $('recIndicator').className = 'rec-ind on';
    $('recIndicator').textContent = '● KAYIT';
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
  // Kayıt sırasında kaynak yapısı değiştirilemez
  for (const id of ['chkCam', 'camSelect', 'format', 'resolution', 'bitrate']) $(id).disabled = on;
  if (!on) { $('timer').textContent = '00:00:00'; state.recStart = 0; }
  document.title = on ? '⏺ Kayıt — OyunKayıt Studio' : 'OyunKayıt Studio';
}

/* ---------- Ekran görüntüsü ---------- */
async function screenshot() {
  if (!state.screenStream) return;
  draw();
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
  const media = r.type === 'video'
    ? `<video src="${r.url}" controls preload="metadata"></video>`
    : `<img src="${r.url}" alt="">`;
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

/* ---------- Kayıt klasörü (File System Access API) ---------- */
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
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null;
  $('installBtn').classList.add('hidden');
};
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- Olaylar ---------- */
$('btnScreen').onclick = pickScreen;
$('btnRecord').onclick = () => (state.recorder ? stopRecording() : startRecording());
$('btnPause').onclick = togglePause;
$('btnShot').onclick = screenshot;
$('btnFolder').onclick = pickFolder;
$('resolution').onchange = onResolutionChange;
$('bitrate').onchange = updateEstimate;
$('chkMic').onchange = toggleMic;
$('chkCam').onchange = toggleCam;
$('micSelect').onchange = () => $('chkMic').checked && toggleMic();
$('camSelect').onchange = () => $('chkCam').checked && toggleCam();
$('volDesktop').oninput = (e) => setVolume(state.desktop, e.target);
$('volMic').oninput = (e) => setVolume(state.mic, e.target);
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
  if (e.key === 'F9') { e.preventDefault(); if (!$('btnRecord').disabled) $('btnRecord').click(); }
  else if (e.key === 'F10') { e.preventDefault(); togglePause(); }
  else if (e.key === 'F11') { e.preventDefault(); screenshot(); }
});
window.addEventListener('beforeunload', (e) => {
  if (state.recorder) { e.preventDefault(); e.returnValue = ''; }
});
navigator.mediaDevices?.addEventListener?.('devicechange', listDevices);

/* ---------- Başlangıç ---------- */
if (!navigator.mediaDevices?.getDisplayMedia) {
  toast('Bu tarayıcı ekran yakalamayı desteklemiyor. Bilgisayarda Chrome veya Edge kullanın.', 10000);
  $('btnScreen').disabled = true;
}
fillFormats();
updateEstimate();
listDevices();
loadFolder();
