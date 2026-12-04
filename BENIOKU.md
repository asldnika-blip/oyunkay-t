# Nika Kayıt

Ücretsiz, tarayıcı tabanlı oyun/ekran kayıt programı (OBS benzeri). Chrome veya Edge ile çalışır, uygulama olarak kurulabilir (PWA).
Kayıtlar yalnızca sizin bilgisayarınıza kaydedilir; buluta veya GitHub'a gönderilmez.

## Özellikler
- Tam ekran / pencere / sekme kaydı + oyun (sistem) sesi; oyun sesi için ses aygıtı (Stereo Mix / VB-CABLE) seçeneği
- 720p, 1080p, 2K, 4K, 8K — hepsi sabit 60 FPS (WebCodecs + kendi MP4 yazıcısı; her kare tam 1/60 sn)
- Bitrate 10000–200000 kbps, sabit (CBR) veya değişken (VBR), donanım kodlayıcı öncelikli
- Ses/görüntü zaman çizelgesi ses kartı saatine bağlı (uzun kayıtlarda kayma olmaz)
- Ekran ve kamera için: taşıma, serbest boyutlandırma, kenarlardan kırpma (Alt+sürükle, kırpma modu, piksel kutuları),
  90°/180° döndürme, yatay/dikey çevirme, sığdır/genişlet/uzat/ortala, sağ tık menüsü
- Mikrofon filtreleri: gürültü bastırma, yankı engelleme, düşük frekans filtresi, gürültü kapısı
- Sağ paneli gizle/göster (Ctrl+B)
- Kayıt klasörü seçilirse kayıt doğrudan diske yazılır (uzun kayıtlarda RAM dolmaz)

## Kısayollar
- Uygulama penceresi aktifken: F9 kayıt, F10 duraklat, F11 ekran görüntüsü
- Oyun içindeyken, program başka ekrandayken bile (kurulum gerekmez): klavyedeki medya tuşları
  ⏯ Oynat/Duraklat = kayıt başlat/durdur, ⏮ Önceki = duraklat/devam, ⏭ Sonraki = ekran görüntüsü
  (dizüstünde genelde Fn + ilgili tuş). Aynı anda Spotify/YouTube çalıyorsa tuşlar en son çalan uygulamaya gidebilir.

## Yayınlama
Bu klasördeki dosyaları GitHub deposuna yükleyip Settings → Pages'ten yayınlayın.
