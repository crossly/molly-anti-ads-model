# Third-Party Notices & Attributions

`molly-anti-ads-model` is released under the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — see [`LICENSE`](./LICENSE).

This repository does **not** redistribute raw third-party filter lists or crawled web pages in Git (`data/` is excluded via `.gitignore`). Instead, [`collector/fetch_rules.mjs`](./collector/fetch_rules.mjs) downloads upstream filter lists directly from their official distribution endpoints at collection time to serve as weak-supervision teacher signals during offline training.

In full compliance with the licenses and attribution requirements of every referenced project, we gratefully acknowledge the following upstream filter lists, projects, and open-source tools:

---

## 1. Upstream Filter Lists (Weak-Supervision Teacher Corpus)

| Project / Filter List | Authors / Maintainers | Homepage / Source | License |
| :--- | :--- | :--- | :--- |
| **EasyList** | EasyList Authors | https://easylist.to/ · https://github.com/easylist/easylist | Dual-licensed: **GPL-3.0** / **CC BY-SA 3.0** |
| **EasyPrivacy** | EasyList Authors | https://easylist.to/ · https://github.com/easylist/easylist | Dual-licensed: **GPL-3.0** / **CC BY-SA 3.0** |
| **EasyList China** | EasyList China Authors | https://github.com/easylist/easylistchina | Dual-licensed: **GPL-3.0** / **CC BY-SA 3.0** |
| **AdGuard Filters** *(Base, Chinese, Mobile Ads)* | AdGuard Software Ltd & Contributors | https://github.com/AdguardTeam/AdGuardFilters | **GPL-3.0** |
| **uBlock Origin Filters (`uAssets`)** | Raymond Hill (`gorhill`) & uBlock Origin Contributors | https://github.com/uBlockOrigin/uAssets | **GPL-3.0** |
| **Peter Lowe's Ad and Tracking Server List** | Peter Lowe | https://pgl.yoyo.org/adservers/ | Custom attribution license (*free for non-commercial/open use with attribution*) |

### Filter List Compliance Notes
- **GPL-3.0 Compatibility**: Because the pretrained INT8/ONNX model weights in `models/` are distilled from weak-supervision labels derived from GPL-3.0 filter lists (EasyList, EasyPrivacy, EasyList China, AdGuard Filters, uBlock Origin uAssets), this entire repository — including source code and pretrained model weights — is licensed under **GPL-3.0-or-later** to preserve copyleft compatibility and downstream clarity.
- **No Raw List Redistribution**: Upstream `.txt` filter lists are intentionally not checked into version control. Users reproducing the dataset run `node collector/fetch_rules.mjs` to retrieve the latest upstream lists directly.

---

## 2. Companion Project

| Project | Homepage | Description |
| :--- | :--- | :--- |
| **Molly Browser (茉莉浏览器)** | https://github.com/crossly/molly-browser | HarmonyOS NEXT ArkWeb + ArkTS browser integrating `molly-anti-ads-model` as its L4 on-device AI anti-ads shield. |

---

## 3. Open-Source Software & Tooling Dependencies

| Package / Tool | Homepage | License | Usage |
| :--- | :--- | :--- | :--- |
| **TypeScript** | https://www.typescriptlang.org/ | Apache-2.0 | Type-safe core SDK, Chrome MV3 extension & Molly adapter |
| **esbuild** | https://esbuild.github.io/ | MIT | Zero-bloat bundling of `@molly/anti-ads-core` and ArkWeb L4 script |
| **Playwright (`playwright-core`)** | https://playwright.dev/ | Apache-2.0 | Offline Desktop + Mobile live DOM & network crawler for dataset collection |
| **PyTorch** | https://pytorch.org/ | BSD-3-Clause | Teacher-ensemble training & Knowledge Distillation + QAD on GPU |
| **NumPy** | https://numpy.org/ | BSD-3-Clause | Feature vectorization, quantization & parity verification |
| **ONNX / onnxscript** | https://onnx.ai/ | Apache-2.0 | Optional `.onnx` graph export for MindSpore Lite / ONNX Runtime |
| **Google Colab CLI (`google-colab-cli`)** | https://github.com/googlecolab | Apache-2.0 | Optional automated GPU training orchestration on Google Colab |

---

## 4. Academic & Technical References

- **Hashing Trick (Feature Hashing)**: Weinberger et al., *"Feature Hashing for Large Scale Multitask Learning"*, ICML 2009 (FNV-1a 32-bit UTF-8 hashed token/n-gram embeddings shared bit-exactly between Python and TypeScript/ArkTS).
- **Knowledge Distillation**: Hinton, Vinyals & Dean, *"Distilling the Knowledge in a Neural Network"*, 2015 (temperature-scaled soft-target distillation from 2-model wide teacher ensembles into compact students).
- **Quantization-Aware Training (STE)**: Bengio et al., *"Estimating or Propagating Gradients Through Stochastic Neurons for Conditional Computation"*, 2013 (per-row symmetric INT8 Straight-Through Estimator fake quantization).
- **Temperature Scaling Calibration**: Guo et al., *"On Calibration of Modern Neural Networks"*, ICML 2017 (L-BFGS post-hoc logit calibration on unseen validation domains).
- **Focal Loss**: Lin et al., *"Focal Loss for Dense Object Detection"*, ICCV 2017 (class-imbalanced hard-example focusing).
