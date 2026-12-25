# Molly AI Anti-Ads 集成指南（Chrome MV3 + 茉莉浏览器 HarmonyOS NEXT）

本仓库提供一套 **零外部运行时依赖（无需 ONNX/WASM 巨型运行时）** 的端侧 AI 广告检测引擎（`@molly/anti-ads-core`）及两个经过知识蒸馏与量化感知压缩（QAD）的 INT8 模型（**v7 蒸馏版总计仅 `847.4 KB` / `0.83 MB`**）：

- `models/molly-dom-v1.mollybin`（**`498.3 KB`**，56 维 DOM 特征 + 属性/中英文词元嵌入）：检测规则漏拦的原生信息流广告、悬浮诱导下载条、混淆 class 弹窗、跨域广告 iframe，同时纯靠模型特征保护跨域/同源视频播放器与剧集列表（零站点硬编码）。
- `models/molly-net-v1.mollybin`（**`349.1 KB`**，32 维 URL 词法/上下文特征 + URL 嵌入）：检测未知广告域名、动态追踪脚本与 CNAME 第一方伪装广告请求，单次推理仅 **`0.018 ms`**。

> `.mollybin` v1 运行时会自动从文件头动态读取张量维度、哈希桶数与 Safe/Balanced 校准阈值，后续升级任意压缩尺寸的模型均无需修改端侧推理代码。

---

## 一、跨平台 Chrome / Edge 插件（Manifest V3）

先执行构建生成完整产物：
```bash
npm install
npm run build
```

构建完成后，完整可加载的插件目录位于 `packages/chrome-ext/dist/`：

1. 打开 Chrome / Edge 地址栏输入 `chrome://extensions/`；
2. 打开右上角 **开发者模式（Developer mode）**；
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择目录 `packages/chrome-ext/dist`；
4. 即可在任意网页生效：
   - **页面层（Content Script）**：页面空闲期自动以 `safe`（精准防误杀）模式扫描，优先处理动态新增 DOM 节点并分片续扫长页面；支持弹窗一键切换「精准 / 均衡 / 强力」、按站暂停，以及**一键撤销本页隐藏**。
   - **网络层（Service Worker）**：对未命中静态规则的第三方请求进行亚毫秒级 AI 评分；高置信度新发现的广告域名会自动沉淀为 Chrome 原生 `declarativeNetRequest` 动态规则，后续请求零耗时直拦。

---

## 二、集成到茉莉浏览器（HarmonyOS NEXT ArkWeb + ArkTS）

[茉莉浏览器](https://github.com/crossly/molly-browser) 的 `AdBlocker.ets` 采用四层协同架构：
- `L1`：ArkWeb 原生 C++ EasyList（`webview.AdsBlockManager`）
- `L2`：ArkTS 规则兜底 + `$popup` 拦截
- `L3`：Document-Start Cosmetic CSS + 交互式元素拾取器（`__mollyAdBlockBridge`）
- **`L4`（本仓库产物）**：端侧 AI 智能补漏层（ArkWeb DOM + ArkTS Network）

### 1. 复制构建产物至鸿蒙工程
运行 `npm run build` 后，将以下 3 个文件复制到 `molly-browser/entry/src/main/resources/rawfile/`：
- `packages/molly-adapter/dist/rawfile/molly_ai_l4_dom.js`（`~20 KB`）
- `packages/molly-adapter/dist/rawfile/molly-dom-v1.mollybin`（`498 KB`）
- `packages/molly-adapter/dist/rawfile/molly-net-v1.mollybin`（`349 KB`）

### 2. 页面 DOM 补漏（ArkWeb L4 注入）
- 复用现有 `__mollyAdBlockBridge` 通道，在页面 `onPageEnd` 后注入 `molly_ai_l4_dom.js` 并传入 Base64 编码的 `molly-dom-v1.mollybin`：
  ```ts
  controller.runJavaScript(`window.__mollyAiShield?.initFromBase64("${domModelBase64}", "safe")`);
  ```
- 识别到规则漏拦广告时，脚本会通过 `window.__mollyAdBlockBridge.report(...)` 回传命中事件：
  ```json
  {
    "type": "aiHit",
    "host": "example.com",
    "uid": "molly-ad-1",
    "probability": 0.9651,
    "suggestedSelector": "div.promo-card-wrap",
    "previewText": "广告 · 立即下载App..."
  }
  ```
- 若用户点击“撤销 AI 隐藏”，调用 `window.__mollyAiShield?.restoreAll()` 即可无刷新瞬时恢复。

### 3. 网络请求补漏（ArkTS `onInterceptRequest` L4）
- 使用 `MollyAiNetShield` 从 `rawfile/molly-net-v1.mollybin` 动态加载模型（按 `.mollybin` header 中的 `tensors[].shape` 与 `threshold_safe`/`threshold_balanced` 自动初始化推理缓冲区）；
- 仅在 `L1`/`L2` 未命中、非 `@@` 白名单、且请求为第三方非流媒体资源（优先识别 `.m3u8`/`.ts`/`.m4s`/`.mp4`/`.mpd` 为 `media` 以避免中断 HLS/DASH 播放）时调用 `netShield.evaluate(url, resourceType, true)`；
- 内置 2048 条 LRU 缓存，端侧与 `@molly/anti-ads-core` 数值对齐误差 `< 1e-6`，单次推理 `< 0.05 ms`。

---

## 三、开源协议提醒

本仓库代码及预训练模型权重采用 **GNU GPL v3.0 或更高版本（`GPL-3.0-or-later`）** 开源，集成至下游项目时请遵守 [`LICENSE`](../LICENSE) 及 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 中的相关开源协议与署名要求。
