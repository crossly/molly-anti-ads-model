<img src="assets/icon.svg" width="64" height="64" alt="Molly Anti-Ads Model">

# molly-anti-ads-model

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)
[![Models: 1.00 MB INT8](https://img.shields.io/badge/Models-1.00%20MB%20INT8%20Distilled-brightgreen.svg)](#verified-benchmark-results--v13-distilled)
[![Latency: <0.04ms](https://img.shields.io/badge/Latency-0.021--0.034%20ms-orange.svg)](#verified-benchmark-results--v13-distilled)
[![Regression Guards: 12/12](https://img.shields.io/badge/Regression%20Guards-12%2F12%20PASS-success.svg)](#regression-guards--live-real-site-checks-v13)

Ultra-compact (**1.00 MB / 1,028.2 KB total INT8**, **3.48× compressed via Heterogeneous Teacher Knowledge Distillation + STE INT8 QAT**, zero WASM/ONNX runtime bloat) cross-platform on-device AI ad & mobile click-hijack detection models (**62-dim DOM + Layout + Trap Topology + Multilingual Semantics** & **38-dim Network / Navigation / WebSocket Classification**) built for **[Molly Browser (茉莉浏览器)](https://github.com/crossly/molly-browser)** (HarmonyOS NEXT ArkWeb + ArkTS) and **Chrome Manifest V3 Extensions**.

Designed as an **L4 AI Shield** on top of rule-based blockers (EasyList / EasyPrivacy / AdGuard / uBlock): catches zero-rule native feed ads, obfuscated-class popups, mobile invisible clickjack overlays (`opacity:0.01` tile grids, after-`</body>` traps, random custom tags, fullscreen `<a>` blankets), high-port rotating hijack redirects (`:9527` / `:8005` / `:17888`), stealth WebSocket ad channels (`wss://*:20095`), and unseen CNAME-cloaked trackers in **0.021–0.034 ms** per inference — while preserving embedded video players, third-party XHR `.m3u8`/`.mpd`/`.ts` streams, brand logos, CDNs, short links, cloud shares, PaaS previews, and OAuth callbacks purely through learned features (**zero site, domain, or file-extension hardcoding**).

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Offline["Offline Weak-Supervision & Heterogeneous KD Pipeline"]
        R["Upstream Filter Lists\n(EasyList / EasyPrivacy / AdGuard / uBlock / Peter Lowe)"] --> C["Full-Semantics Rule Compiler\n($domain/$from, $script/$image, $badfilter, @@)"]
        W["Desktop + Mobile Multi-Viewport Crawlers\n(World Top-500, Global-500 Auto & Top-100 CN NEV,\n2,281 Mobile Vertical Video/Anime/Novel Sites)"] --> D["Domain-Disjoint Dataset\n(127k DOM + 140k Net Train)"]
        C --> D
        D --> T["Heterogeneous Teacher Ensemble\n(2x Wide Neural + LightGBM GBDT, Colab GPU)"]
        T --> S["Compact INT8 Student\n(Cross-View KD + STE INT8 QAT + L-BFGS Calibration)"]
        S --> B[".mollybin v1 INT8\n(499.5 KB DOM + 528.7 KB Net)"]
    end

    subgraph OnDevice["Zero-Dependency On-Device Runtime (< 0.04 ms)"]
        B --> TS["@molly/anti-ads-core (TS/JS)\nChrome MV3 & ArkWeb L4 DOM Scanner"]
        B --> ARK["MollyAiNetShield (ArkTS)\nonInterceptRequest / Navigation / WebSocket"]
    end
```

### Why Custom `.mollybin` v1 Instead of Shipping ONNX Runtime?
- Shipping ONNX Runtime Web / WASM adds **10–25 MB** to a browser or extension bundle and incurs WASM startup overhead.
- `.mollybin` v1 packs symmetric **per-row INT8 quantized embeddings** + FP32 MLP/LayerNorm weights + standardization stats + L-BFGS calibrated temperature & Safe/Balanced thresholds into a single 4-byte-aligned binary (`499.5 KB` DOM + `528.7 KB` Net = **`1,028.2 KB` / `1.004 MB`**).
- Both the TypeScript (`@molly/anti-ads-core`) and HarmonyOS ArkTS (`MollyAiNetShield`) runtimes read tensor shapes, feature dimensions, and hash bucket counts **dynamically from the `.mollybin` header**, guaranteeing bit-exact Python ↔ TS ↔ ArkTS numerical parity (`< 6e-7`) with zero external runtime dependencies.
- Standard `.onnx` graphs (`models/molly-dom-v1.onnx`, `models/molly-net-v1.onnx`) are also exported for optional ONNX Runtime / HarmonyOS MindSpore Lite NPU integration.

---

## Verified Benchmark Results — v13 Distilled

All test metrics are evaluated strictly on **domain-disjoint unseen websites** (zero eTLD+1 overlap with training):

| Model (v13 Distilled) | INT8 `.mollybin` Size | Compression vs v4 Teacher | Unseen-Domain ROC-AUC / PR-AUC | Calibrated Thresholds (Safe / Bal) | Pure JS/TS Latency | Python ↔ TS Parity |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`molly-dom-v1`** *(62-dim DOM + Layout + Clickjack Traps + CN/EN Text)* | **499.5 KB** (`0.488 MB`) | **4.32×** *(2.16 MB → 0.49 MB)* | **0.9817 / 0.8062** *(Obfuscated Zero-Rule: **0.9757**)* | **`0.68` / `0.56`** *(Safe FPR **0.79%**)* | **0.034 ms / elem** | `5.43e-7` |
| **`molly-net-v1`** *(38-dim URL + Port/WS/Redirect + Mean-Pool)* | **528.7 KB** (`0.516 MB`) | **2.59×** *(1.34 MB → 0.52 MB)* | **0.9548 / 0.8008** *(CNAME-Masked: **0.9492 / 0.7806**)* | **`0.86` / `0.52`** *(Safe Prec **83.5%**)* | **0.021 ms / req** | `4.82e-7` |
| **Combined Bundle** | **1,028.2 KB** (`1.004 MB`) | **3.48×** *(3.50 MB → 1.00 MB)* | **Heterogeneous Neural + GBDT KD** | **Zero Site/Domain/Ext Hardcoding** | **< 0.5 ms / page** | **Bit-Exact** |

*(Full teacher-ensemble vs `tiny` / `compact` / `medium` Pareto curves are recorded in [`models/metrics.json`](./models/metrics.json).)*

---

## Regression Guards & Live Real-Site Checks (v13)

Every release must pass **12 / 12 automated tests** (`npm test`), including **8 permanent history regression guards** (`Guard 0`–`Guard 7`) that prevent any previously encountered real-device bug from ever regressing:

1. **Mobile Click-Hijack, High-Port Redirect & Stealth WebSocket Defense (v13, trained on 2,281 mobile anime/video/novel sites)**:
   - High-port hijack landings (`https://www.hm9988t.vip:9527/` = **`0.9763`**, `https://www.ha1476t.vip:9527/` = **`0.9714`**, `qiq15od.com:8005/cc/8063` = **`0.9892`**) and rotating loaders (`82gd88v.com:8005/sc/8063` = **`0.9868`**): **100% blocked in Safe mode**
   - Stealth high-port WebSocket ad channels (`wss://...06k3zie.com:20095/8063` = **`0.9901`**) vs benign chat/danmaku WebSockets (`pusher.com`, `bilibili.com`, `discord.gg` all `< 0.25`)
   - Live `dm84.top` mobile playback page: **40 / 40** `opacity:0.01` click-hijack tiles + after-`</body>` traps + random custom tags hidden (`remainingTrapsAfterScan = 0`), while preserving the cross-origin video player `<div class="p_box">` (`hhjx.hhplayer.com`) and episode list (`0` hidden)
   - Benign hidden UI (`opacity:0` back-to-top button) & standard hyphenated Web Components (`<video-cover>`, `<uni-swiper-item>`): **0% false positives**
2. **Zero-Hardcoding Third-Party XHR Streaming Media (`.m3u8` / `.mpd` / `.ts` / `.m4s`)**:
   - Unseen third-party `hls.js` XHR manifest (`https://svip.tyghyj.com/.../6b3344de348b3.m3u8?auth_key=...`, `resourceType='xhr'`): **`p = 0.0182`** (purely learned — zero extension-to-media hardcoding!)
3. **Benign Cross-Origin Navigations (`evaluateNavigation` / `sub_frame`)**:
   - Short links & share pages (`youtu.be` `0.0477`, unseen zero-shot `t.co` `0.1276`, `dwz.cn` `0.0329`, `bit.ly` `0.0380`, `b23.tv` `0.0234`, `m.tb.cn` `0.0222`, `u.jd.com` `0.0594`, `xhslink.com` `0.0239`, `dub.sh` `0.0578`)
   - Cloud shares & social articles (`pan.quark.cn` `0.0184`, `pan.baidu.com` `0.0834`, `mp.weixin.qq.com/s/...` `0.2221`)
   - PaaS previews, OAuth callbacks & NAS (`vercel.app` unseen zero-shot `/` `0.1413` & `/api/auth/callback?code=&state=` `0.0103`, `pages.dev` `0.0250`, `ngrok-free.app` `0.0194`, `synology.me:5001` `0.0471`)
4. **World Top-500, Top-50 CDNs, Global-500 Auto & China Top-100 NEV & Mobile Social/Search Protections**:
   - **Baidu Mobile/Wide Logo** (`#logo` / `#wiseindex-bdlogo`): preserved across Safe, Balanced & Aggressive
   - **Huawei AppTest SPA Webpack Chunks & Companion API** (`dbankcdn.cn`, `dbankcloud.com`): `0` false positives
   - **Weibo Mobile (`m.weibo.cn`) CDN Images & Avatars** (`sinaimg.cn`): `0` false positives
   - **Global-500 Auto & China Top-100 NEV OEMs** (BYD, NIO, XPeng, Li Auto, Xiaomi EV, Tesla, Toyota, BMW, etc.): hero car swipers, logos, CDN bundles preserved while self-hosted analytics trackers are cleanly separated
   - **Zero-Rule Obfuscated Chinese Mobile Sticky Ad**: **`p = 0.9873`**; **Unseen CNAME-Cloaked Ad Request**: **`p = 0.9890`**

---

## Model & Feature Specification

### 1. `molly-dom-v1` (62 Numeric Features + Hashed Attr & Multilingual Text Embeddings)
- **Geometry & Layout**: log width/height, viewport width/height/area ratios, aspect ratio, edge docking (top/bottom/side), IAB ad-size similarity, mobile flag, `fixed`/`sticky`/`absolute` positioning, `z-index`, floating bar & overlay popup indicators, opacity, border/shadow, DOM depth & child count.
- **Content & Links**: text length buckets, link/cross-origin link counts & ratio, image count & image-area ratio, `iframe` count & cross-origin flag, `target=_blank`, `rel=sponsored`/`nofollow`, close-button heuristic, sibling count & class Jaccard dissimilarity, `data-ad-*` attr flag, `<video>`/`<canvas>` presence, id/class Shannon entropy & digit ratio, semantic tag flags, CN/EN disclosure badge signal.
- **Media Player & Homogeneous List Signals**: `hasFullscreenIframe`, `iframeAllowMedia`, max child iframe width/height ratio, 16:9 / 4:3 widescreen video aspect similarity, pure same-origin static `<li>` flag, short episode/page index flag, large in-flow media slot flag.
- **Mobile Click-Hijack & Trap Topology Signals (v13)**: `isNearZeroOpOverlay` (`opacity <= 0.05` on fixed/absolute layer), `isExtremeZ` (`zIndex >= 1e7`), `isAfterBody` (injected outside `<body>`), `isCustomRandomTag` (non-standard non-hyphenated tag such as `<kkgavpc>`), `isBlanketExternalOverlay` (fullscreen/large empty 3P clickable overlay), and `fixedTileCluster` (clustered same-size fixed micro-tiles such as `4×10` grid traps).
- **Hashed Embeddings**: UTF-8 FNV-1a 32-bit word + char 3-gram (`attr_emb`: `8,192 × 20` INT8) and ASCII words + 3-grams + CJK 1/2-grams (`text_emb`: `10,240 × 20` INT8).

### 2. `molly-net-v1` (38 Numeric Features + Hashed URL Embeddings)
- **Context & Lexical Features**: third-party flag, normalized resource type one-hot (`script`, `image`, `sub_frame`, `xhr`, `ping`, `stylesheet`, `font`, `media`, `other`), URL/host/path/query lengths & segment counts, Shannon entropies, digit ratios, IPv4 host flag, tracking query param flag (`utm_*`, `fbclid`, `gclid`, `iu`, `sz`, `correlator`, etc.), IAB size in URL, long base64/hex tokens, UUID, extension flags (`.js`, image, `1x1`/pixel `.gif`), HTTPS flag, exact ad/tracker token hit.
- **High-Port Hijack, Redirect & WebSocket Signals (v13)**: `hasNonStandardPort`, `isUncommonHighPort` (outside 80/443/8080/8443/5001), `isWebSocket` (`ws://` / `wss://`), `hasPopRedirectPath` (`/afu.php`, `/pu/`, `/cc/<id>`, `/sc/<id>`, `/go/<id>`, `/zeropark/`), `hasSuspRedirectQuery` (`zoneid=`, `psid=`, `agent_id=`, `channelCode=`, `is_not=1`), and `hasRandomAlnumHost` (mixed digit+letter random host label entropy).
- **Hashed Embeddings**: Host/path/query tokens + host/path char 4-grams + port/scheme tokens (`url_emb`: `16,384 × 24` INT8, pure mean pooled to eliminate single-token hash collisions).

---

## Repository Structure

```text
molly-anti-ads-model/
├── LICENSE                    # GNU General Public License v3.0 (GPL-3.0-or-later)
├── THIRD_PARTY_NOTICES.md     # Full attributions & license compliance for all upstream lists & tools
├── collector/                 # Filter list fetcher, full-semantics rule compiler & Desktop/Mobile crawlers
├── training/                  # Shared 62/38-dim features, domain-disjoint dataset packer & Colab GPU KD trainer
├── models/                    # Pretrained v13 INT8 .mollybin (1.00 MB), .onnx graphs, metrics & parity vectors
├── packages/
│   ├── core/                  # @molly/anti-ads-core: zero-dependency TS features, INT8 runtime & live DOM scanner
│   ├── chrome-ext/            # Ready-to-load Chrome Manifest V3 extension (DOM + Network L4 + Undo popup)
│   └── molly-adapter/         # HarmonyOS NEXT Molly Browser ArkWeb L4 DOM script & ArkTS NetShield adapter
├── docs/INTEGRATION_GUIDE.md  # Step-by-step Chrome MV3 & Molly Browser (HarmonyOS NEXT) integration guide
└── tests/                     # Bit-exact Python↔TS parity, size budget, 8 regression guards & CDN/Top-500 audits
```

---

## Quick Start

### 1. Build & Run Full 12-Test Verification Suite
```bash
npm install
npm run build
npm test
```

### 2. Load the Chrome Manifest V3 Extension
1. Run `npm run build` (generates `packages/chrome-ext/dist/`).
2. Open `chrome://extensions/` and enable **Developer mode**.
3. Click **Load unpacked** and select `packages/chrome-ext/dist`.

### 3. Integrate into Molly Browser (HarmonyOS NEXT)
See [`docs/INTEGRATION_GUIDE.md`](./docs/INTEGRATION_GUIDE.md) for copying `packages/molly-adapter/dist/rawfile/` (`molly-dom-v1.mollybin`, `molly-net-v1.mollybin`, `molly_ai_l4_dom.js`) and wiring `MollyAiNetShield` (`evaluate`, `evaluateNavigation`, `evaluateWebSocket`) into ArkTS + ArkWeb.

### 4. Reproduce Data Collection & Colab GPU Distillation from Scratch
```bash
# 1. Fetch fresh upstream filter lists (not stored in git)
node collector/fetch_rules.mjs

# 2. Crawl Desktop + Mobile web pages (general, video players, Top-500/Auto, 2,281 mobile verticals)
node collector/crawl_sites.mjs
node collector/crawl_video_players.mjs
node collector/crawl_2000_mobile_hijacks.mjs
node collector/crawl_v13_mobile_hijack_deep.mjs

# 3. Cleanly label all samples with the full-semantics rule compiler
node collector/relabel_clean_raw.mjs

# 4. Pack strict domain-disjoint Train / Val / Test dataset
python3 training/prepare_dataset.py

# 5. Train Heterogeneous Teacher Ensemble & distill compact INT8 Student on Google Colab GPU
python3 training/run_colab_distill.py
```

---

## References, Credits & License Compliance

This project builds on weak-supervision labels derived from outstanding community filter lists and open-source projects. **Raw filter lists are not redistributed in this repository**; they are fetched directly from upstream by [`collector/fetch_rules.mjs`](./collector/fetch_rules.mjs).

- **EasyList, EasyPrivacy & EasyList China** — https://easylist.to/ · https://github.com/easylist/easylistchina (`GPL-3.0` / `CC BY-SA 3.0`)
- **AdGuard Filters** *(Base, Chinese, Mobile Ads)* — https://github.com/AdguardTeam/AdGuardFilters (`GPL-3.0`)
- **uBlock Origin Filters (`uAssets`)** — https://github.com/uBlockOrigin/uAssets (`GPL-3.0`)
- **Peter Lowe's Ad and Tracking Server List** — https://pgl.yoyo.org/adservers/ *(with attribution)*
- **Molly Browser (茉莉浏览器)** — https://github.com/crossly/molly-browser

For full attributions, academic references (Feature Hashing, Knowledge Distillation, STE QAT, Temperature Scaling, Focal Loss), and software dependency licenses, see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

### License
Licensed under the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — see [`LICENSE`](./LICENSE) for full terms.
