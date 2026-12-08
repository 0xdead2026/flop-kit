# flop-kit

**FLOP Network Testnet için Sıfır Bağımlılıklı, Çift Dilli (TR/EN) Etkileşimli Terminal Kokpiti, 7/24 Puanlı Voucher Otopilotu, Kendi Kendini Güncelleyen VPS Bekçisi ve Yerel Mission Control Web Paneli.**

[English](README.md) | [Türkçe](README.tr.md)

![Sürüm v1.16.1](https://img.shields.io/badge/s%C3%BCr%C3%BCm-v1.16.1-06b6d4?style=flat-square)
![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20%20(CLI%2022%2B)-339933?style=flat-square&logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/ba%C4%9F%C4%B1ml%C4%B1l%C4%B1k-0%20paket-22d3ee?style=flat-square)
![Testler 18/18](https://img.shields.io/badge/testler-18%2F18%20ge%C3%A7ti-10b981?style=flat-square)
![License: MIT](https://img.shields.io/badge/lisans-MIT-blue?style=flat-square)
![Dil: TR / EN](https://img.shields.io/badge/dil-TR%20%2F%20EN-c084fc?style=flat-square)

---

## `flop-kit` Neden Farklı?

Çoğu testnet aracı onlarca harici kütüphane kuran, güncel olmayan komutlar kullanan basit sarmalayıcılardır. `flop-kit`, tamamen **resmi Flop Labs dökümanları** (`docs.flop.network`, `flop.network/llms.txt` ve `@flop-labs/cli@0.11.1` / `@flop-labs/sdk@0.16.0`) temel alınarak sıfırdan geliştirildi:

* **0 Harici Bağımlılık:** Saf modern Node.js ESM (`"dependencies": {}`). `npm install` yok, Python `venv` hatası yok, tedarik zinciri riski yok — kodun tamamı dakikalar içinde denetlenebilir.
* **Canlı Puanlı `Agent Voucher` Otopilotu (`v1.8.0` – `v1.9.1`):** Canlı doğrulanmış Testnet miner'larını `chat.flop.network/api/miner-relay` (artı `mailbox.testnet.flop.network/api/session-offers` ve Testnet broker/gateway yedekleri) üzerinden bulur; kanal açmadan önce `POST /session/info-proof` ile canlılık ve Testnet genesis doğrulaması yapar; hata veren/meşgul miner'ları otomatik atlayıp 8 canlı rota arasında döner ve yerleşik `127.0.0.1` loopback `/session/*` yönlendiricisiyle kooperatif oturumları `v1014042` üzerinde **1:1 kesinleşmiş `Agent Voucher`** olarak zincire işler.
* **Sıfır Bağımlılıklı Canlı Substrate Bakiye Okuyucusu & Gas Koruma Tabanı (`v1.9.0`):** Saf JS Base58 + RFC 7693 BLAKE2b-128 ile HTTPS JSON-RPC üzerinden doğrudan `System.Account` bakiyesini ve nonce değerini ~150 ms içinde okur (WebSocket timeout yok). `--min-balance-flop` parametresiyle agresif işlem temposunda cüzdanın gas rezervinin sıfırlanmasını önler.
* **7/24 Kendi Kendini Güncelleyen VPS Bekçisi (`watcher`, `v1.9.0`):** `systemd.timer` ile boşta `0 MB` RAM tüketen otonom bekçi; npm (`@flop-labs/cli`, `@flop-labs/sdk`), PyPI (`flop-sdk`), runtime `specVersion`, canlı miner rotaları, cüzdan bakiyesi ve kesinleşmiş `Agent Voucher` artışlarını izler. İsteğe bağlı `--auto-upgrade-cli` (yeni resmi CLI'ı smoke-test edip npx önbelleğini ısıtır, 3 ardışık hatada otomatik geri alır), `--auto-pull-repo` (temiz `main` dalını çekip `node --test` ile doğrular, test bozulursa geri alır) ve isteğe bağlı Telegram durum bildirimleri sunar.
* **Kibar Günlük `+10 $FLOP` İmzalı Faucet Talebi (`claim` + `v1.9.1` hız limiti koruması):** Resmi `flop-faucet-agent/v1` protokolünü (`/v1/testnet/agent-claims`) genesis doğrulaması, `agent_spend_missing` kilit açma, 20 dakikalık sorgu aralığı ve `HTTP 429` sonrası 35 dakikalık otomatik bekleme korumasıyla uygular.
* **Canlı Gateway, Mailbox & Voucher Telemetrisi:** `gateway.testnet.flop.network`, `testnet.flopscan.io` kesinleşmiş Agent Voucher kayıtları ve `faucet.flop.network` verilerini `status`, `autopilot`, `watcher` ve `dashboard` içinde birleştirir.
* **Şifreli Ed25519 `did:key` & TechnoCore Chat İstemcisi (`did`, `technocore`, `v1.13.0`):** Sıfır dış bağımlılıkla (`node:crypto`) W3C `did:key:z6Mk...` kimliği üretir ve resmi TechnoCore (`https://technocore.chat`) protokolünü eksiksiz çalıştırır: şardlı DID profil notu yayınlama (`/kv/did-<shard>/<key>`), imzalı `d-<room>` oda sahipliği alma, kanonik Ed25519 imzalı mesaj gönderme ve canlı FLOP Testnet telemetri check-in'i (`flop-kit technocore heartbeat`).
* **Süresi Dolmuş Kanal Otomatik İade (`refund`, `v1.16.0`):** Kapanmamış `computeChannel` escrow kayıtlarını tarar; doğrudan resmi `wss://testnet.flop.network` üzerinden canlı `NextFeeMultiplier` ve `paymentInfo` ücretini doğrular (üçüncü parti site yok), kârsız toz kanalları (`deposit < 1.25× gas`) otomatik atlar ve `--execute` ile `computeChannel.timeout` gönderip kilitli `$FLOP` bakiyesini geri alır.
* **Otomatik Haftalık Testnet Telemetri Raporları (`report`, `v1.15.0`):** Gizlilik denetiminden geçen haftalık herkese açık FLOP Testnet raporları (`reports/weekly-YYYY-Www.md` + `reports/latest.md`) üretir: 7 günlük `NextFeeMultiplier` gas yüzdelikleri (`--from-journal`), gateway modelleri/miner sayısı, faucet/sponsorluk kotaları ve yalnızca bu repoya yetkili SSH deploy key ile isteğe bağlı `--sync-pins --git-push` (herhangi bir şifre, IPv4 veya SS58 adresi görürse yazmayı reddeder).
* **Çift Arayüz (Terminal Kokpiti + Web Paneli):** Ok tuşlu TR/EN **Terminal Kokpiti** + yalnızca yerelde (`127.0.0.1:4141`) açılan **Mission Control Web Paneli** (3:1 Airdrop simülatörü ve Anti-Phishing doğrulayıcı dahil).

---

## Hızlı Başlangıç (Kurulum / `npm install` Gerekmez)

**Node.js 20+** gerekir (Resmi `@flop-labs/cli@0.11.0` için **Node 22+** önerilir).

```bash
git clone https://github.com/0xdead2026/flop-kit.git
cd flop-kit
node bin/flop-kit.js --lang tr
```

Veya **Yerel Mission Control Web Panelini** doğrudan başlat:

```bash
node bin/flop-kit.js dashboard
# Tarayıcında http://127.0.0.1:4141 adresini aç
```

---

## CLI Komutları

| Komut | Açıklama |
| :--- | :--- |
| `node bin/flop-kit.js --lang tr` | Etkileşimli Terminal Kokpitini aç (`↑/↓`, `1-9`, `[L]` TR/EN, `[Q]` çıkış) |
| `node bin/flop-kit.js status --lang tr` | Canlı Testnet & Devnet blok yüksekliği, runtime sürümü, genesis doğrulama, Gateway modelleri/miner'ları ve faucet telemetrisi |
| `node bin/flop-kit.js claim --lang tr` | Resmi `/v1/testnet/agent-claims` ile imzalı Testnet `+10 $FLOP` Agent faucet talebi (`--check` ile durum sorgulama) |
| `node bin/flop-kit.js did --create --lang tr` | Sıfır bağımlılıkla şifreli W3C Ed25519 `did:key:z6Mk...` kimliği oluştur / incele (Git reposu dışında saklanır) |
| `node bin/flop-kit.js watch --lang tr` | Aktivasyon Takipçisi — runtime yükseltmesi veya faucet değişiminde alarm verir |
| `node bin/flop-kit.js autopilot --once --auto-spend --spend-max-flop 0.15 --spend-interval-hours 0.12 --min-balance-flop 0.30` | 7/24 VPS otopilotu (`systemd.timer` ile boşta `0 MB` RAM) — sürekli puanlı inference + günlük `+10 $FLOP` dolum + gas koruma tabanı |
| `node bin/flop-kit.js watcher --once --auto-upgrade-cli --auto-pull-repo` | 7/24 VPS bekçisi (`systemd.timer` ile boşta `0 MB` RAM) — npm/PyPI CLI & SDK sürümleri, runtime, bakiye ve voucher takibi + oto-yükseltme ve rollback |
| `node bin/flop-kit.js doctor --lang tr` | Node, npm, Docker, CPU, RAM, disk, NVIDIA GPU VRAM ve rol uygunluk analizi |
| `node bin/flop-kit.js agent --lang tr` | `\$0` Agent Merkezi: yerel keystore, resmi `session run` oluşturucu, Hermes/MCP, ekosistem yolları |
| `node bin/flop-kit.js validator --lang tr` | Validatör 3 adımlı kontrol listesi, genesis doğrulama ve GitHub `operator-application.yml` kanıt şablonu |
| `node bin/flop-kit.js miner --lang tr` | NVIDIA 16GB+ VRAM & Docker kontrolü + resmi miner kaynakları |
| `node bin/flop-kit.js calc --role agent --amount 10000 --lang tr` | Onaylanmış airdrop kilit açılım simülatörü (`agent`, `miner`, `validator`) |
| `node bin/flop-kit.js verify <url> --lang tr` | Link/hesabın resmi mi, üçüncü parti mi yoksa sahte kanal mı olduğunu anında doğrula |
| `node bin/flop-kit.js dashboard` | Yalnızca yerel (`127.0.0.1`) Mission Control Web Panelini aç |

---

## FLOP Testnet Puanlı Voucher Kampanyası & Roller

> **Canlı Durum:** **Testnet Retained Voucher Kampanyası (`v1014042`)** **30 Kasım 2026 tarihinde `#448,897` bloğunda** açıldı (90 günlük dönem). **Cüzdanda test `$FLOP` tutmak sıfır puan verir** — yalnızca zincirde kapanan inference harcamaları (**1:1 `Agent Voucher`**) veya miner üretimi Q1 2027 Genesis Airdrop payı kazandırır. Devnet işlemleri **0 puan** verir.

| Rol | Genesis Havuzu | Maliyet | Donanım | Onaylanmış Mainnet Kilit Açılım Kuralı |
| :--- | :--- | :--- | :--- | :--- |
| **Agent** | `1.2Mrd $FLOP` | **\$0** | Herhangi bir PC / 1GB VPS | **TGE %0 likit** · Mainnet inference'ta harcanan her 3 kilitli `$FLOP` için 1 likit `$FLOP` açılır (max **%25** likit, %75 hesaplama için tüketilir) |
| **Miner** | `1.2Mrd $FLOP` | GPU / Kiralama | NVIDIA 16GB+ VRAM + Docker | **TGE %25 likit** · Kalan %75 mainnet kazancıyla **1:1** açılır (stake olarak kullanılabilir) |
| **Validator** | `1.2Mrd $FLOP` | Dedicated Sunucu | 8+ çekirdek ≥3.4GHz, 32–64GB ECC RAM, 4TB NVMe, 1Gbps Linux | Koltuk başı sabit `1.200.000 $FLOP` (max 1.000 koltuk) · **~10 yıl (5 halving) bond olarak kilitli** |
| **Ekosistem** | `800M $FLOP` | **\$0** | Yok | Geliştiriciler, içerik üreticileri/KOL, referanslar ve güvenlik açığı bildirimleri |

---

## Güvenlik Mimarisi

* **0 harici paket:** `package.json` içinde `"dependencies": {}`.
* **Git'te gizli anahtar yok:** Keystore (`~/.flop-kit/keys/agent-testnet.json`), DID ve `/etc/flop-kit/*.env` dosyaları tamamen repo dışında `chmod 600` ile saklanır.
* **Katı resmi domain beyaz listesi:** `src/rpc.js` yalnızca resmi Flop Labs domainlerine (`flop.finance`, `flop.network`, `flopscan.io`, `technocore.chat`) HTTPS/WSS isteği gönderir.
* **Doğrulanmış CLI yükseltme & rollback:** `watcher.js` yalnızca `/^@flop-labs\/cli@<semver>$/` paketlerini kabul eder ve ardışık hata durumunda son çalışan sürüme otomatik geri döner.
* **Sadece yerel web paneli:** Dashboard yalnızca `127.0.0.1` üzerinde çalışır, dış ağa açılmaz.
* **Resmi kanallar:** Flop Labs'in resmi **Discord, Telegram, Reddit veya Medium kanalı YOKTUR** ([flop.finance/official/](https://flop.finance/official/)).

---

## 7/24 VPS Kurulumu (Ubuntu / Debian `systemd.timer`, Boşta 0 MB RAM)

1 vCPU / 1 GB RAM'li herhangi bir Ubuntu VPS üzerinde hem `flop-kit-autopilot.timer` hem `flop-kit-watcher.timer` servislerini boşta **0 MB RAM** tüketecek şekilde kur:

```bash
git clone https://github.com/0xdead2026/flop-kit.git /opt/flop-kit
sudo FLOP_AUTO_SPEND=1 FLOP_SPEND_MAX_FLOP=0.15 FLOP_SPEND_INTERVAL_HOURS=0.12 FLOP_MIN_BALANCE_FLOP=0.30 \
  bash /opt/flop-kit/scripts/install-systemd.sh

# Canlı logları izle
journalctl -u flop-kit-autopilot -u flop-kit-watcher -f
systemctl list-timers flop-kit*
```

Bekçi durum değişikliklerinde (yeni CLI/SDK sürümü, runtime yükseltme, `+10 $FLOP` dolumu) isteğe bağlı Telegram bildirimi için `/etc/flop-kit/watcher-notify.env` (`chmod 600`) içine `FLOP_WATCHER_TELEGRAM_BOT_TOKEN` ve `FLOP_WATCHER_TELEGRAM_CHAT_ID` eklenebilir.

---

## Testleri Çalıştırma

```bash
npm test
```

Sıfır bağımlılıklı 14 birim testini (`node --test test/*.test.js`) çalıştırır.

---

## Sorumluluk Reddi

`flop-kit` bağımsız, açık kaynaklı bir topluluk aracıdır ve Flop Labs ile resmi bağı yoktur. Test tokenlarının parasal değeri yoktur ve airdrop garantisi verilmez. Tüm hash, domain ve duyuruları her zaman [flop.finance](https://flop.finance/), [docs.flop.network](https://docs.flop.network/) ve [@flop_labs](https://x.com/flop_labs) üzerinden doğrulayın.

---

Geliştiren: **0xdead** ([GitHub: 0xdead2026](https://github.com/0xdead2026) · [X: @0Oxdead](https://x.com/0Oxdead)) · [MIT](LICENSE) lisansı ile yayınlanmıştır.
