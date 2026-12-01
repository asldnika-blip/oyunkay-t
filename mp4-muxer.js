/* Nika Kayıt — parçalı (fragmented) MP4 yazıcı.
 * H.264 görüntü + AAC veya Opus ses. Dosya parça parça diske yazılır (uzun kayıtlarda RAM dolmaz);
 * kayıt bitince baştaki başlık, toplam süre bilgisiyle aynı boyutta yeniden yazılır.
 */
'use strict';

const u16 = (n) => [(n >> 8) & 255, n & 255];
const u24 = (n) => [(n >> 16) & 255, (n >> 8) & 255, n & 255];
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n) => [...u32(Math.floor(n / 4294967296)), ...u32(n >>> 0)];
const str = (s) => [...s].map((c) => c.charCodeAt(0));
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(u32);

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function box(type, ...parts) {
  const body = concat(parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
  const out = new Uint8Array(8 + body.length);
  out.set(u32(out.length), 0);
  out.set(str(type), 4);
  out.set(body, 8);
  return out;
}
const fbox = (type, version, flags, ...parts) => box(type, [version, ...u24(flags)], ...parts);

class Mp4Muxer {
  /** opts: { width, height, fps, audio (bool), onData(Uint8Array, position|undefined) } */
  constructor(opts) {
    this.o = opts;
    this.v = null; this.a = null;
    this.vq = []; this.aq = [];
    this.seq = 1;
    this.started = false;
    this.audioWanted = !!opts.audio;
    this.vEnd = 0; this.aEnd = 0;
    this.firstVideoAt = 0;
  }
  setVideoConfig(desc) {
    if (!this.v && desc) this.v = { id: 1, timescale: this.o.fps * 1000, desc: new Uint8Array(desc) };
  }
  setAudioConfig(codec, desc, sampleRate, channels) {
    if (this.a || this.started) return; // zaten ayarlı ya da ses olmadan başladı
    let d = null;
    if (desc instanceof ArrayBuffer) d = new Uint8Array(desc.slice(0));
    else if (desc && desc.buffer) d = new Uint8Array(desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
    if (codec === 'aac' && !d) { // AAC-LC AudioSpecificConfig
      const fi = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(sampleRate);
      const v = (2 << 11) | ((fi < 0 ? 3 : fi) << 7) | (channels << 3);
      d = Uint8Array.from([v >> 8, v & 255]);
    }
    this.a = { id: 2, timescale: sampleRate, codec, desc: d, sampleRate, channels };
  }
  addVideo(chunk) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const ts = Math.round((chunk.timestamp * this.o.fps) / 1e6) * 1000;
    const key = chunk.type === 'key';
    if (key && this.started && this.vq.length) this.flush();
    this.vq.push({ data, ts, dur: 1000, key });
    if (!this.firstVideoAt) this.firstVideoAt = performance.now();
    this.tryStart();
    if (this.started && this.vq.length >= this.o.fps * 4) this.flush();
  }
  addAudio(chunk) {
    if (this.started && !this.a) return; // ses olmadan başladı
    const sr = this.a ? this.a.sampleRate : 48000;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const ts = Math.round((chunk.timestamp * sr) / 1e6);
    const dur = Math.max(1, Math.round(((chunk.duration || 0) * sr) / 1e6)) || 1024;
    this.aq.push({ data, ts, dur, key: true });
    this.tryStart();
  }
  tryStart() {
    if (this.started || !this.v) return;
    // Ses yapılandırması gelmediyse 2 sn bekle, sonra sessiz devam et
    if (this.audioWanted && !this.a && performance.now() - this.firstVideoAt < 2000) return;
    if (!this.a) this.aq = [];
    // İlk video örneği anahtar kare olmalı
    while (this.vq.length && !this.vq[0].key) this.vq.shift();
    if (!this.vq.length) return;
    this.started = true;
    const hdr = this.header(0, 0, 0);
    this.headerSize = hdr.length;
    this.o.onData(hdr);
  }

  /* ---------- başlık (ftyp + moov) ---------- */
  header(movieDurMs, vDur, aDur) {
    const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso2'), str('avc1'), str('mp41'), str('iso6'));
    const mvhd = fbox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDurMs), u32(0x00010000), u16(0x0100),
      new Array(10).fill(0), MATRIX, new Array(24).fill(0), u32(3));
    const traks = [this.trak(this.v, movieDurMs, vDur)];
    const trexs = [this.trex(this.v.id)];
    if (this.a) { traks.push(this.trak(this.a, movieDurMs, aDur)); trexs.push(this.trex(this.a.id)); }
    const mvex = box('mvex', fbox('mehd', 0, 0, u32(movieDurMs)), ...trexs);
    return concat([ftyp, box('moov', mvhd, ...traks, mvex)]);
  }
  trex(id) { return fbox('trex', 0, 0, u32(id), u32(1), u32(0), u32(0), u32(0)); }
  trak(t, movieDurMs, trackDur) {
    const video = t === this.v;
    const w = video ? this.o.width : 0, h = video ? this.o.height : 0;
    const tkhd = fbox('tkhd', 0, 3, u32(0), u32(0), u32(t.id), u32(0), u32(movieDurMs), new Array(8).fill(0),
      u16(0), u16(0), u16(video ? 0 : 0x0100), u16(0), MATRIX, u32(w << 16), u32(h << 16));
    const mdhd = fbox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(trackDur), u16(0x55c4), u16(0));
    const hdlr = fbox('hdlr', 0, 0, u32(0), str(video ? 'vide' : 'soun'), new Array(12).fill(0),
      str(video ? 'NikaVideo' : 'NikaAudio'), [0]);
    const mhd = video ? fbox('vmhd', 0, 1, new Array(8).fill(0)) : fbox('smhd', 0, 0, u16(0), u16(0));
    const dinf = box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1)));
    const stbl = box('stbl',
      fbox('stsd', 0, 0, u32(1), video ? this.avc1() : this.audioEntry()),
      fbox('stts', 0, 0, u32(0)), fbox('stsc', 0, 0, u32(0)),
      fbox('stsz', 0, 0, u32(0), u32(0)), fbox('stco', 0, 0, u32(0)));
    return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mhd, dinf, stbl)));
  }
  avc1() {
    const name = new Array(32).fill(0);
    return box('avc1', new Array(6).fill(0), u16(1), u16(0), u16(0), new Array(12).fill(0),
      u16(this.o.width), u16(this.o.height), u32(0x00480000), u32(0x00480000), u32(0), u16(1), name,
      u16(0x0018), u16(0xffff), box('avcC', this.v.desc));
  }
  audioEntry() {
    const a = this.a;
    const head = [new Array(6).fill(0), u16(1), new Array(8).fill(0), u16(a.channels), u16(16), u16(0), u16(0), u32(a.sampleRate << 16)];
    if (a.codec === 'opus') {
      let preSkip = 312;
      if (a.desc && a.desc.length >= 12) preSkip = a.desc[10] | (a.desc[11] << 8); // OpusHead (little-endian)
      const dOps = box('dOps', [0, a.channels], u16(preSkip), u32(a.sampleRate), u16(0), [0]);
      return box('Opus', ...head, dOps);
    }
    const asc = Array.from(a.desc);
    const dsi = [0x05, asc.length, ...asc];
    const dcd = [0x04, 13 + dsi.length, 0x40, 0x15, ...u24(0), ...u32(192000), ...u32(192000), ...dsi];
    const esd = [0x03, 3 + dcd.length + 3, ...u16(1), 0, ...dcd, 0x06, 1, 0x02];
    return box('mp4a', ...head, fbox('esds', 0, 0, esd));
  }

  /* ---------- parça (moof + mdat) ---------- */
  traf(t, q, dataOffset) {
    const n = q.length;
    const entries = [];
    for (let i = 0; i < n; i++) {
      const s = q[i];
      const dur = i < n - 1 ? Math.max(1, q[i + 1].ts - s.ts) : s.dur;
      const flags = s.key ? 0x02000000 : 0x01010000;
      entries.push(...u32(dur), ...u32(s.data.length), ...u32(flags));
    }
    const last = q[n - 1];
    const end = last.ts + (n > 1 ? last.dur : last.dur);
    if (t === this.v) this.vEnd = Math.max(this.vEnd, end); else this.aEnd = Math.max(this.aEnd, end);
    return box('traf',
      fbox('tfhd', 0, 0x020000, u32(t.id)),
      fbox('tfdt', 1, 0, u64(q[0].ts)),
      fbox('trun', 0, 0x000701, u32(n), u32(dataOffset), entries));
  }
  flush() {
    if (!this.started) return;
    const parts = [];
    if (this.vq.length) parts.push([this.v, this.vq]);
    if (this.a && this.aq.length) parts.push([this.a, this.aq]);
    if (!parts.length) return;
    const build = (offsets) => box('moof', fbox('mfhd', 0, 0, u32(this.seq)),
      ...parts.map(([t, q], i) => this.traf(t, q, offsets[i])));
    const moofSize = build(parts.map(() => 0)).length;
    const offsets = [];
    let off = moofSize + 8;
    for (const [, q] of parts) { offsets.push(off); for (const s of q) off += s.data.length; }
    const moof = build(offsets);
    const mdatLen = off - moofSize;
    const out = new Uint8Array(moofSize + mdatLen);
    out.set(moof, 0);
    out.set(u32(mdatLen), moofSize);
    out.set(str('mdat'), moofSize + 4);
    let p = moofSize + 8;
    for (const [, q] of parts) for (const s of q) { out.set(s.data, p); p += s.data.length; }
    this.seq++;
    this.vq = []; this.aq = [];
    this.o.onData(out);
  }
  /** Kalan örnekleri yazar ve başlığı süre bilgisiyle günceller. Süreyi (ms) döndürür. */
  finalize() {
    if (!this.started) {
      // Ses gelmeden çok kısa bir kayıt: sesi bekleme
      this.audioWanted = false; this.firstVideoAt = 0; this.tryStart();
      if (!this.started) return 0;
    }
    this.flush();
    const vSec = this.vEnd / this.v.timescale;
    const aSec = this.a ? this.aEnd / this.a.timescale : 0;
    const ms = Math.round(Math.max(vSec, aSec) * 1000);
    const hdr = this.header(ms, this.vEnd, this.a ? this.aEnd : 0);
    if (hdr.length === this.headerSize) this.o.onData(hdr, 0);
    return ms;
  }
}
self.Mp4Muxer = Mp4Muxer;
