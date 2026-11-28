# OyunKayıt Studio

Ücretsiz, tarayıcı tabanlı oyun/ekran kayıt programı (OBS benzeri). Chrome veya Edge ile çalışır, uygulama olarak kurulabilir (PWA).

## Özellikler
- Tam ekran / pencere / sekme kaydı + oyun (sistem) sesi
- Mikrofon ve ses mikseri (seviye göstergesi, ses ayarı, sessize alma)
- Web kamerası katmanı (konum ve boyut seçimi)
- 720p, 1080p, 2K, 4K ve 8K (hepsi 60 FPS), bitrate 10000–200000 kbps (en düşük 10000), MP4 veya WebM
- Kayıtlar yalnızca sizin bilgisayarınıza kaydedilir; buluta veya GitHub'a gönderilmez
- Duraklat/devam, ekran görüntüsü
- Kayıt klasörü seçince doğrudan diske yazma (uzun kayıtlarda RAM dolmaz)
- Kısayollar: F9 kayıt, F10 duraklat, F11 ekran görüntüsü (uygulama penceresi aktifken)

## Çalıştırma (bilgisayarda deneme)
Dosyaları çift tıklayarak açmak (file://) yerine küçük bir sunucu ile açın:

    python -m http.server 8000

Sonra tarayıcıda http://localhost:8000 adresine gidin.

## Ücretsiz yayınlama ve uygulama olarak kurma
1. GitHub'da yeni bir depo açıp bu klasördeki dosyaları yükleyin.
2. Settings → Pages → "Deploy from a branch" → main seçin. (Alternatif: Netlify'a klasörü sürükleyip bırakın.)
3. Verilen https adresini Chrome/Edge'de açın; adres çubuğundaki "Yükle" simgesine veya sağ üstteki "Uygulama olarak kur" butonuna tıklayın.

## Bilinmesi gerekenler
- Tarayıcı kısıtlaması nedeniyle kısayol tuşları yalnızca uygulama penceresi aktifken çalışır (oyunun içindeyken değil).
- Sistem sesi için seçim penceresinde "Sistem sesini paylaş" kutusunu işaretleyin (Windows'ta tüm ekran paylaşımında çalışır).
- Kamera katmanı açıkken kayıt tuval üzerinden yapılır; kamera kapalıyken ekran doğrudan kaydedilir (en akıcı yöntem).
