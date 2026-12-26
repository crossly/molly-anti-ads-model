<img src="assets/icon.svg" width="64" height="64" alt="Molly Anti-Ads Model">

# molly-anti-ads-model

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)
[![Models: 840 KB INT8](https://img.shields.io/badge/Models-840%20KB%20INT8%20Distilled-brightgreen.svg)](#verified-benchmark-results--v8-distilled)
[![Latency: <0.04ms](https://img.shields.io/badge/Latency-0.018--0.034%20ms-orange.svg)](#verified-benchmark-results--v8-distilled)

Ultra-compact (**839.9 KB / 0.82 MB total INT8**, **4.27× compressed via Knowledge Distillation + QAD**, zero WASM/ONNX runtime bloat) cross-platform on-device AI ad detection models (**DOM + Layout + Multilingual Semantics** & **Network Request Classification**) built for **[Molly Browser (茉莉浏览器)](https://github.com/crossly/molly-browser)** (HarmonyOS NEXT ArkWeb + ArkTS) and **Chrome Manifest V3 Extensions**.

Designed as an **L4 AI Shield** on top of rule-based blockers (EasyList / EasyPrivacy / AdGuard / uBlock): catches zero-rule native feed ads, obfuscated-class popups, Chinese/English sticky app-download bars, and unseen CNAME-cloaked ad requests in **0.018–0.032 ms** per inference — while preserving embedded video players, episode lists, and major image CDNs purely through learned features (zero site-specific hardcoding).

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Offline["Offline Weak-Supervision & Distillation Pipeline"]
        R["Upstream Filter Lists\n(EasyList / EasyPrivacy / AdGuard / uBlock / Peter Lowe)"] --> C["Full-Semantics Rule Compiler\n($domain/$from, $script/$image, $badfilter, @@)"]
        W["Playwright Desktop+Mobile Crawler\n(1,200+ Sites + 48 Video Sites + CN Mobile Media)"] --> D["Domain-Disjoint Dataset\n(80k DOM + 101k Net Train)"]
        C --> D
        D --> T["2x Wide Teacher Ensemble\n(Colab GPU, PyTorch)"]
        T --> S["Compact Student (Cross-View KD + STE INT8 QAD)"]
        S --> B[".mollybin v1 INT8\n(498 KB DOM + 349 KB Net)"]
    end

    subgraph OnDevice["Zero-Dependency On-Device Runtime (< 0.04 ms)"]
        B --> TS["@molly/anti-ads-core (TS/JS)\nChrome MV3 & ArkWeb L4 DOM"]
        B --> ARK["MollyAiNetShield (ArkTS)\nHarmonyOS onInterceptRequest"]
    end
```

### Why Custom `.mollybin` v1 Instead of Shipping ONNX Runtime?
- Shipping ONNX Runtime Web / WASM adds **10–25 MB** to a browser or extension bundle and incurs WASM startup overhead.
- `.mollybin` v1 packs symmetric **per-row INT8 quantized embeddings** + FP32 MLP/LayerNorm weights + standardization stats + L-BFGS calibrated temperature & Safe/Balanced thresholds into a single 4-byte-aligned binary (`498.3 KB` DOM + `349.1 KB` Net = **`847.4 KB`**).
- Both the TypeScript (`@molly/anti-ads-core`) and HarmonyOS ArkTS (`MollyAiNetShield`) runtimes read tensor shapes and hash bucket counts **dynamically from the `.mollybin` header**, guaranteeing bit-exact Python ↔ TS ↔ ArkTS numerical parity (`< 5e-7`) with zero external runtime dependencies.
- Standard `.onnx` graphs (`models/molly-dom-v1.onnx`, `models/molly-net-v1.onnx`) are also exported for optional ONNX Runtime / HarmonyOS MindSpore Lite NPU integration.

---

## Verified Benchmark Results — v8 Distilled

All test metrics are evaluated strictly on **domain-disjoint unseen websites** (zero eTLD+1 overlap with training):

| Model (v8 Distilled) | INT8 `.mollybin` Size | Compression vs v4 Teacher | Unseen-Domain ROC-AUC / PR-AUC | Safe Mode / Anti-FP Stress Tests | Pure JS/TS Latency | Python ↔ TS Parity |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`molly-dom-v1`** *(56-dim DOM + Layout + CN/EN Text)* | **498.3 KB** (`0.487 MB`) | **4.43×** *(2.16 MB → 0.49 MB)* | **0.9874 / 0.8642** | **Prec 85.1% / Rec 78.6% / F1 81.7% / FPR 0.79%** | **0.034 ms / elem** | `4.47e-7` |
| **`molly-net-v1`** *(32-dim URL + Hash Norm + Pure Mean-Pool)* | **341.6 KB** (`0.334 MB`) | **4.02×** *(1.34 MB → 0.33 MB)* | **0.9362 / 0.6493** *(Val **0.9787 / 0.8747**)* | **0/1,000 CDN Webpack Chunks & 0/200 Companion APIs FP!** | **0.018 ms / req** | `4.97e-7` |
| **Combined Bundle** | **839.9 KB** (`0.820 MB`) | **4.27×** *(3.50 MB → 0.82 MB)* | **Full-Semantics Rule Teacher** | **Zero Site Hardcoding** | **< 0.5 ms / page** | **Bit-Exact** |

*(Full teacher-ensemble vs `tiny` `460 KB` vs `compact` `840 KB` numbers are recorded in [`models/metrics.json`](./models/metrics.json).)*

### Live Real-Site Anti-False-Positive & Zero-Rule Checks (v8)
- **SPA Static CDN Webpack/Vite Chunks (1,000-URL Monte Carlo Stress Test across 15 CDNs)**: **`0 / 1,000`** Safe & Balanced false positives (`maxP = 0.3104`); Huawei AppTest sibling chunks `0/1/2/3/4/6/11/manifest` all score **`0.0110 – 0.0125`** (down from `0.9580`)
- **Cross-Domain Companion XHR APIs (200-URL Stress Test across 10 Cloud Gateways)**: **`0 / 200`** Safe & Balanced false positives (`maxP = 0.0460`); `dbankcloud.com/.../getInterfaceCode` = **`0.0111`** (down from `0.9298`)
- **Unseen Video Streaming Playback (`dm84.top/p/28-1-668.html`, strictly held out from training, zero player hardcoding)**:
  - Cross-origin video player `<div class="p_box">` (`hhjx.hhplayer.com`, `390×219`, `allowfullscreen`): **100% preserved** across Safe & Balanced (`iframe net p = 0.0539`)
  - Homogeneous episode `<li>` buttons: **0 hidden**; dynamically injected ad banner & `320×50` ad iframe: **both hidden immediately**
- **Chinese Mobile Social Feed (`m.weibo.cn`)**: **`0 / 25`** network images blocked (`wx1.sinaimg.cn` = **`0.0075`**), **`0 / 46`** DOM images hidden
- **Zero-Rule Obfuscated Chinese Mobile Sticky Ad** (`class="sc-8f2a9c c_77b1e"`, `"广告 · 立即下载App领188元新人福利 ×"`): **`p = 0.9651`**
- **Clean Fixed Mobile Bottom Navigation Bar** (`"首页 新闻 发现 我的"`): **`p = 0.0083`**
- **Unseen CNAME-Cloaked Ad Request** (`https://metrics-edge.brandnew-unseen-site.example/gampad/ads?...&sz=320x50`): **`p = 0.9797`**
- **Trackers & Ad Networks**: `analytics.tiktok.com/i18n/pixel/events.js` (**`p = 0.9794`**), `adsbygoogle.js` (**`0.9747`**), `googletagmanager.com/gtag/js` (**`0.9737`**)
- **Major Image/JS CDNs** (`sinaimg.cn`, `alicdn.com`, `zhimg.com`, `hdslb.com`, `dbankcdn.cn`, `imgur.com`, `cloudfront.net`, `jsdelivr.net`): **all `< 0.05`**

---

## Model & Feature Specification

### 1. `molly-dom-v1` (56 Numeric Features + Hashed Attr & Multilingual Text Embeddings)
- **Geometry & Layout**: log width/height, viewport width/height/area ratios, aspect ratio, edge docking (top/bottom/side), IAB ad-size similarity, mobile flag, `fixed`/`sticky`/`absolute` positioning, `z-index`, floating bar & overlay popup indicators, opacity, border/shadow, DOM depth & child count.
- **Content & Links**: text length buckets, link/cross-origin link counts & ratio, image count & image-area ratio, `iframe` count & cross-origin flag, `target=_blank`, `rel=sponsored`/`nofollow`, close-button heuristic, sibling count & class Jaccard dissimilarity, `data-ad-*` attr flag, `<video>`/`<canvas>` presence, id/class Shannon entropy & digit ratio, semantic tag flags, CN/EN disclosure badge signal.
- **Media Player & Homogeneous List Signals (v6+)**: `hasFullscreenIframe`, `iframeAllowMedia`, max child iframe width/height ratio, 16:9 / 4:3 widescreen video aspect similarity, pure same-origin static `<li>` flag, short episode/page index flag, large in-flow media slot flag.
- **Hashed Embeddings**: UTF-8 FNV-1a 32-bit word + char 3-gram (`attr_emb`: `8,192 × 20` INT8) and ASCII words + 3-grams + CJK 1/2-grams (`text_emb`: `10,240 × 20` INT8).

### 2. `molly-net-v1` (32 Numeric Features + Hashed URL Embeddings)
- **Context & Lexical Features**: third-party flag, normalized resource type one-hot (`script`, `image`, `sub_frame`, `xhr`, `ping`, `stylesheet`, `font`, `media`, `other`), URL/host/path/query lengths & segment counts, Shannon entropies, digit ratios, IPv4 host flag, tracking query param flag (`utm_*`, `fbclid`, `gclid`, `iu`, `sz`, `correlator`, etc.), IAB size in URL, long base64/hex tokens, UUID, extension flags (`.js`, image, `1x1`/pixel `.gif`), HTTPS flag, exact ad/tracker token hit.
- **Hashed Embeddings**: Host/path/query tokens + host/path char 4-grams (`url_emb`: `12,288 × 20` INT8, mean + max pooled).

---

## Repository Structure

```text
molly-anti-ads-model/
├── LICENSE                    # GNU General Public License v3.0 (GPL-3.0-or-later)
├── THIRD_PARTY_NOTICES.md     # Full attributions & license compliance for all upstream lists & tools
├── collector/                 # Filter list fetcher, full-semantics rule compiler & Playwright crawlers
├── training/                  # Shared 56/32-dim features, domain-disjoint dataset packer & Colab GPU KD trainer
├── models/                    # Pretrained v7 INT8 .mollybin (847 KB), .onnx graphs, metrics & parity vectors
├── packages/
│   ├── core/                  # @molly/anti-ads-core: zero-dependency TS features, INT8 runtime & live DOM scanner
│   ├── chrome-ext/            # Ready-to-load Chrome Manifest V3 extension (DOM + Network L4 + Undo popup)
│   └── molly-adapter/         # HarmonyOS NEXT Molly Browser ArkWeb L4 DOM script & ArkTS NetShield adapter
├── docs/INTEGRATION_GUIDE.md  # Step-by-step Chrome MV3 & Molly Browser (HarmonyOS NEXT) integration guide
└── tests/                     # Bit-exact Python↔TS parity, size budget, zero-rule/anti-FP & latency tests
```

---

## Quick Start

### 1. Build & Run Full Verification Suite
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
See [`docs/INTEGRATION_GUIDE.md`](./docs/INTEGRATION_GUIDE.md) for copying `packages/molly-adapter/dist/rawfile/` (`molly-dom-v1.mollybin`, `molly-net-v1.mollybin`, `molly_ai_l4_dom.js`) and wiring `MollyAiNetShield` into ArkTS + ArkWeb.

### 4. Reproduce Data Collection & Colab GPU Distillation from Scratch
```bash
# 1. Fetch fresh upstream filter lists (not stored in git)
node collector/fetch_rules.mjs

# 2. Crawl real Desktop + Mobile web pages (general, streaming, video playback)
node collector/crawl_sites.mjs
node collector/crawl_video_players.mjs

# 3. Cleanly label all samples with the full-semantics rule compiler
node collector/relabel_clean_raw.mjs

# 4. Pack strict domain-disjoint Train / Val / Test dataset
python3 training/prepare_dataset.py

# 5. Train 2x Wide Teacher Ensemble & distill compact INT8 Student on Google Colab GPU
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
