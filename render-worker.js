/* Nika Kayıt — çizim, kodlama ve MP4 yazma iş parçacığı.
 *
 * - Ekran/kamera kareleri burada çıkış tuvaline çizilir (ana pencere meşgul olsa da kesintisiz).
 * - Kayıtta her kare WebCodecs VideoEncoder'a tam 1/60 sn aralıklı zaman damgasıyla verilir.
 *   Bilgisayar bir anlığına gecikse bile eksik kareler son görüntüyle tamamlanır → dosya tam 60 FPS.
 * - Görüntü zaman çizelgesi ses kartının saatine bağlıdır → uzun kayıtlarda ses/görüntü kayması olmaz.
 */
'use strict';
importScripts('mp4-muxer.js');

let canvas = null, ctx = null, fps = 60, interval = 1000 / 60;
const sources = {};
let rec = null;
let running = false, next = 0;
let stat = { t0: 0, draws: 0, encoded: 0 };
let clockPort = null, lastClock = 0, lastFrame = 0;

/* ---------- çizim ---------- */
function drawSource(key) {
  const s = sources[key];
  if (!s || !s.frame || !s.t) return;
  const f = s.frame, t = s.t, c = s.crop || { n: 0, e: 0, s: 0, w: 0 };
  const sw = Math.max(1, f.displayWidth - c.w - c.e), sh = Math.max(1, f.displayHeight - c.n - c.s);
  ctx.save();
  ctx.translate(t.x + t.w / 2, t.y + t.h / 2);
  ctx.rotate((t.rot * Math.PI) / 180);
  ctx.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
  const side = t.rot % 180 !== 0;
  const dw = side ? t.h : t.w, dh = side ? t.w : t.h;
  ctx.drawImage(f, c.w, c.n, sw, sh, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}
function render() {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawSource('screen');
  drawSource('cam');
}

/* ---------- kayıt saati ---------- */
function clockUs(now) {
  const r = rec;
  if (r.aStarted) {
    const since = now - r.aArrival;
    return r.aUs + (since < 500 ? Math.min(since, 50) : since) * 1000;
  }
  return (now - r.t0) * 1000;
}

function frame(now) {
  // Önceki kare yeni bittiyse kuyrukta biriken eski tikleri atla (yavaş bilgisayarda birikme olmasın).
  // Atlanan anlar için kareler aşağıda zaman damgasıyla tamamlanır, dosya yine 60 FPS olur.
  if (now - lastFrame < interval * 0.5) return;
  render();
  stat.draws++;
  const r = rec;
  if (r && r.ready && !r.paused && !r.stopping) {
    const due = Math.floor((clockUs(now) * fps) / 1e6);
    if (due - r.next > 6) r.next = due - 6; // çok uzun donma: en fazla 6 kare tamamla
    while (r.next <= due) {
      if (r.venc.encodeQueueSize > 12) { r.next = due + 1; r.dropped++; break; } // kodlayıcı yetişemiyor
      const idx = r.next++;
      const vf = new VideoFrame(canvas, { timestamp: Math.round((idx * 1e6) / fps), duration: Math.round(1e6 / fps) });
      r.venc.encode(vf, { keyFrame: idx % (fps * 2) === 0 });
      vf.close();
      r.frames++;
      stat.encoded++;
    }
  }
  lastFrame = performance.now();
  if (now - stat.t0 >= 1000) {
    const k = 1000 / (now - stat.t0);
    postMessage({ type: 'stats', render: Math.round(stat.draws * k), rec: rec ? Math.round(stat.encoded * k) : 0 });
    stat = { t0: now, draws: 0, encoded: 0 };
  }
}
function fallbackTick() {
  if (!running) return;
  next += interval;
  const now = performance.now();
  if (!clockPort || now - lastClock > 100) frame(now);
  if (next < now - interval * 4) next = now;
  setTimeout(fallbackTick, Math.max(0, next - performance.now()));
}

/* ---------- kaynak kareleri ---------- */
async function readLoop(key, readable) {
  const reader = readable.getReader();
  const s = sources[key] || (sources[key] = { t: null, crop: null });
  s.reader = reader;
  let lw = 0, lh = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (s.reader !== reader) { value.close(); break; }
      if (s.frame) s.frame.close();
      s.frame = value;
      if (value.displayWidth !== lw || value.displayHeight !== lh) {
        lw = value.displayWidth; lh = value.displayHeight;
        postMessage({ type: 'nat', key, w: lw, h: lh });
      }
    }
  } catch { /* akış kapandı */ }
}
function removeSource(key) {
  const s = sources[key];
  if (!s) return;
  try { s.reader?.cancel(); } catch { /* yoksay */ }
  s.reader = null;
  if (s.frame) { s.frame.close(); s.frame = null; }
}

/* ---------- kodlayıcı seçimi ---------- */
function avcLevels(w, h) {
  const px = w * h;
  if (px <= 1280 * 720) return ['640020', '4D0020', '420020', '64002A'];
  if (px <= 1920 * 1080) return ['64002A', '4D002A', '42002A', '640032'];
  if (px <= 2560 * 1440) return ['640033', '4D0033', '640034'];
  if (px <= 3840 * 2160) return ['640034', '4D0034', '640033'];
  return ['64003E', '64003D', '64003C', '4D003C'];
}
async function pickVideoConfig(w, h, bitrate, bitrateMode) {
  for (const hw of ['prefer-hardware', 'no-preference']) {
    for (const lvl of avcLevels(w, h)) {
      for (const mode of [bitrateMode, 'variable']) {
        const cfg = { codec: 'avc1.' + lvl, width: w, height: h, bitrate, framerate: fps, bitrateMode: mode,
          latencyMode: 'quality', hardwareAcceleration: hw, avc: { format: 'avc' } };
        try {
          const r = await VideoEncoder.isConfigSupported(cfg);
          if (r.supported) return cfg;
        } catch { /* sonrakini dene */ }
      }
    }
  }
  return null;
}

/* ---------- ses ---------- */
async function audioLoop(r, readable) {
  const reader = readable.getReader();
  r.aReader = reader;
  try {
    for (;;) {
      const { value: ad, done } = await reader.read();
      if (done) break;
      if (!r.ready || r.paused || r.stopping || rec !== r) { ad.close(); continue; }
      try {
        if (!r.aenc) await setupAudioEncoder(r, ad.sampleRate, ad.numberOfChannels);
        const now = performance.now();
        if (!r.aStarted) { r.aStarted = true; r.aUs = (now - r.t0) * 1000; }
        const n = ad.numberOfFrames, ch = ad.numberOfChannels;
        const buf = new Float32Array(n * ch);
        for (let c = 0; c < ch; c++) ad.copyTo(buf.subarray(c * n, (c + 1) * n), { planeIndex: c, format: 'f32-planar' });
        const out = new AudioData({ format: 'f32-planar', sampleRate: ad.sampleRate, numberOfFrames: n,
          numberOfChannels: ch, timestamp: Math.round(r.aUs), data: buf });
        if (r.aenc && r.aenc.state === 'configured') r.aenc.encode(out);
        out.close();
        r.aUs += (n / ad.sampleRate) * 1e6;
        r.aArrival = now;
      } catch (e) {
        if (!r.audioFailed) { r.audioFailed = true; postMessage({ type: 'warn', msg: 'Ses kodlanamadı: ' + e.message }); }
      }
      ad.close();
    }
  } catch { /* akış kapandı */ }
}
async function setupAudioEncoder(r, sampleRate, channels) {
  const want = r.audioCodec;
  const tryCfg = async (codec) => {
    const cfg = { codec: codec === 'aac' ? 'mp4a.40.2' : 'opus', sampleRate, numberOfChannels: channels, bitrate: 192000 };
    try { return (await AudioEncoder.isConfigSupported(cfg)).supported ? cfg : null; } catch { return null; }
  };
  let codec = want, cfg = await tryCfg(want);
  if (!cfg && want === 'aac') { codec = 'opus'; cfg = await tryCfg('opus'); }
  if (!cfg) throw new Error('desteklenen ses kodlayıcı yok');
  r.aenc = new AudioEncoder({
    output: (chunk, meta) => {
      if (meta && meta.decoderConfig) r.mux.setAudioConfig(codec, meta.decoderConfig.description, sampleRate, channels);
      else if (!r.mux.a) r.mux.setAudioConfig(codec, null, sampleRate, channels);
      r.mux.addAudio(chunk);
    },
    error: (e) => postMessage({ type: 'warn', msg: 'Ses kodlayıcı hatası: ' + e.message }),
  });
  r.aenc.configure(cfg);
}

/* ---------- kayıt başlat / bitir ---------- */
async function startRec(m) {
  const w = canvas.width, h = canvas.height;
  const cfg = await pickVideoConfig(w, h, m.bitrate, m.bitrateMode);
  if (!cfg) { postMessage({ type: 'recError', msg: `Bu bilgisayar ${w}×${h} 60 FPS H.264 kodlamayı desteklemiyor. Daha düşük çözünürlük seçin.` }); return; }
  const r = {
    ready: false, paused: false, stopping: false, next: 0, frames: 0, dropped: 0,
    t0: 0, aStarted: false, aUs: 0, aArrival: 0, audioCodec: m.audioCodec, aenc: null, audioFailed: false,
  };
  r.mux = new Mp4Muxer({
    width: w, height: h, fps, audio: !!m.audioReadable,
    onData: (buf, position) => postMessage({ type: 'data', buf, position }, [buf.buffer]),
  });
  r.venc = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta && meta.decoderConfig && meta.decoderConfig.description) r.mux.setVideoConfig(meta.decoderConfig.description);
      r.mux.addVideo(chunk);
    },
    error: (e) => postMessage({ type: 'recError', msg: 'Görüntü kodlayıcı hatası: ' + e.message }),
  });
  r.venc.configure(cfg);
  rec = r;
  r.t0 = performance.now();
  r.ready = true;
  if (m.audioReadable) audioLoop(r, m.audioReadable);
  postMessage({ type: 'recStarted', codec: cfg.codec, hw: cfg.hardwareAcceleration, mode: cfg.bitrateMode });
}
async function stopRec() {
  const r = rec;
  if (!r) { postMessage({ type: 'recDone', ms: 0, frames: 0 }); return; }
  r.stopping = true;
  try { r.aReader?.cancel(); } catch { /* yoksay */ }
  try { await r.venc.flush(); } catch { /* yoksay */ }
  try { if (r.aenc && r.aenc.state === 'configured') await r.aenc.flush(); } catch { /* yoksay */ }
  const ms = r.mux.finalize();
  try { r.venc.close(); } catch { /* yoksay */ }
  try { r.aenc?.close(); } catch { /* yoksay */ }
  rec = null;
  postMessage({ type: 'recDone', ms, frames: r.frames, dropped: r.dropped });
}

onmessage = async (e) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      canvas = m.canvas; fps = m.fps; interval = 1000 / fps;
      ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      running = true; next = performance.now(); stat.t0 = next;
      fallbackTick();
      break;
    case 'clockPort':
      clockPort = m.port;
      clockPort.onmessage = () => { lastClock = performance.now(); frame(lastClock); };
      break;
    case 'size':
      if (!rec) { canvas.width = m.w; canvas.height = m.h; }
      break;
    case 'source':
      removeSource(m.key);
      readLoop(m.key, m.readable);
      break;
    case 'remove':
      removeSource(m.key);
      break;
    case 'transform': {
      const s = sources[m.key] || (sources[m.key] = { t: null, crop: null });
      s.t = m.t; s.crop = m.crop;
      break;
    }
    case 'startRec':
      try { await startRec(m); } catch (err) { rec = null; postMessage({ type: 'recError', msg: err.message }); }
      break;
    case 'pause':
      if (!rec) break;
      if (m.paused) { rec.paused = true; rec.pauseAt = performance.now(); }
      else { // duraklama süresi zaman çizelgesine eklenmez
        const now = performance.now();
        rec.t0 += now - rec.pauseAt;
        rec.aArrival = now;
        rec.paused = false;
      }
      break;
    case 'stopRec':
      await stopRec();
      break;
    case 'shot': {
      render();
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      postMessage({ type: 'shot', blob });
      break;
    }
  }
};
