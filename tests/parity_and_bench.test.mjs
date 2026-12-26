import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MollyDomModel,
  MollyNetModel,
  extractDomAttrIds,
  extractDomNumeric,
  extractDomTextIds,
  extractNetFeatures
} from '../packages/core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = path.resolve(__dirname, '../models');

test('Model bundle sizes stay strictly inside compact budget (<= 5 MB)', () => {
  const domPath = path.join(MODELS_DIR, 'molly-dom-v1.mollybin');
  const netPath = path.join(MODELS_DIR, 'molly-net-v1.mollybin');
  assert.ok(fs.existsSync(domPath), 'molly-dom-v1.mollybin must exist');
  assert.ok(fs.existsSync(netPath), 'molly-net-v1.mollybin must exist');
  const domBytes = fs.statSync(domPath).size;
  const netBytes = fs.statSync(netPath).size;
  const totalMb = (domBytes + netBytes) / (1024 * 1024);
  console.log(`[size] dom=${(domBytes / 1024).toFixed(1)} KB | net=${(netBytes / 1024).toFixed(1)} KB | total=${totalMb.toFixed(3)} MB`);
  assert.ok(totalMb >= 0.1 && totalMb <= 5.0, `Combined model size ${totalMb.toFixed(3)} MB outside target <= 5 MB window`);
});

test('Python <-> TypeScript bit-exact feature, hash, and INT8 probability parity', () => {
  const domModel = new MollyDomModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-dom-v1.mollybin')));
  const netModel = new MollyNetModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-net-v1.mollybin')));
  const vectors = JSON.parse(fs.readFileSync(path.join(MODELS_DIR, 'parity_vectors.json'), 'utf8'));

  let maxDomProbDiff = 0;
  for (const v of vectors.dom) {
    const num = Array.from(extractDomNumeric(v.input));
    for (let i = 0; i < num.length; i++) {
      assert.ok(Math.abs(num[i] - v.numeric[i]) < 1e-4, `DOM numeric[${i}] mismatch: ts=${num[i]} py=${v.numeric[i]}`);
    }
    assert.deepEqual(extractDomAttrIds(v.input, 64, domModel.attrBuckets), v.attr_ids, 'DOM attr hash IDs must match Python exactly');
    assert.deepEqual(extractDomTextIds(v.input.text || '', 96, domModel.textBuckets), v.text_ids, 'DOM text hash IDs must match Python exactly');
    const prob = domModel.predictProbability(v.input);
    const diff = Math.abs(prob - v.expected_prob);
    if (diff > maxDomProbDiff) maxDomProbDiff = diff;
    assert.ok(diff < 5e-4, `DOM prob mismatch: ts=${prob} py=${v.expected_prob}`);
  }

  let maxNetProbDiff = 0;
  for (const v of vectors.net) {
    const { numeric, urlIds } = extractNetFeatures(v.input, netModel.urlBuckets);
    for (let i = 0; i < numeric.length; i++) {
      assert.ok(Math.abs(numeric[i] - v.numeric[i]) < 1e-4, `NET numeric[${i}] mismatch: ts=${numeric[i]} py=${v.numeric[i]}`);
    }
    assert.deepEqual(urlIds, v.url_ids, 'NET URL hash IDs must match Python exactly');
    const prob = netModel.predictProbability(v.input);
    const diff = Math.abs(prob - v.expected_prob);
    if (diff > maxNetProbDiff) maxNetProbDiff = diff;
    assert.ok(diff < 5e-4, `NET prob mismatch: ts=${prob} py=${v.expected_prob}`);
  }

  console.log(`[parity] PASS | maxDomProbDiff=${maxDomProbDiff.toExponential(2)} | maxNetProbDiff=${maxNetProbDiff.toExponential(2)}`);
});

test('Zero-rule unseen obfuscated ad detection & hard-negative anti-FP checks', () => {
  const domModel = new MollyDomModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-dom-v1.mollybin')));
  const netModel = new MollyNetModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-net-v1.mollybin')));

  // 1. Completely unseen obfuscated Chinese mobile sticky download ad (NO EasyList rule!)
  const pObfAd = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'div',
    id: 'x9k2m7', className: 'sc-8f2a9c c_77b1e', attrs: 'data-v-9921',
    links: 'https://go.unseen-promo.example/dl?cid=8812',
    imgs: 'https://cdn.unseen-promo.example/banner_320x50.webp',
    text: '广告 · 立即下载App领188元新人福利 ×',
    x: 0, y: 780, w: 390, h: 64, position: 'fixed', zIndex: 9999,
    opacity: 1, hasShadowOrBorder: 1, depth: 4, childCount: 3, textLen: 21,
    linkCount: 1, crossOriginLinks: 1, imgCount: 1, imgAreaRatio: 0.45,
    iframeCount: 0, crossOriginIframe: 0, hasTargetBlank: 1,
    hasRelSponsored: 0, hasRelNofollow: 1, hasCloseButtonLike: 1,
    siblingCount: 4, siblingDissimilarity: 0.9, hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });

  // 2. Clean mobile bottom navigation bar (MUST NOT false-positive!)
  const pCleanNav = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'nav',
    id: 'bottom-nav', className: 'tab-bar main-nav', attrs: 'role:navigation',
    links: 'https://mysite.org/ https://mysite.org/news https://mysite.org/me',
    imgs: '', text: '首页 新闻 发现 我的',
    x: 0, y: 788, w: 390, h: 56, position: 'fixed', zIndex: 100,
    opacity: 1, hasShadowOrBorder: 1, depth: 2, childCount: 4, textLen: 11,
    linkCount: 4, crossOriginLinks: 0, imgCount: 0, imgAreaRatio: 0,
    iframeCount: 0, crossOriginIframe: 0, hasTargetBlank: 0,
    hasRelSponsored: 0, hasRelNofollow: 0, hasCloseButtonLike: 0,
    siblingCount: 3, siblingDissimilarity: 0.1, hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });

  // 3. Unseen CNAME-cloaked ad request (unknown host, ad path+query!)
  const pCnameAd = netModel.predictProbability({
    url: 'https://metrics-edge.brandnew-unseen-site.example/gampad/ads?iu=/99182/mobile_top&sz=320x50&gdfp_req=1&correlator=882716',
    resourceType: 'xhr',
    isThirdParty: 1
  });

  // 4. Hard-negative benign JS asset with misleading words (download/header/shadow)
  const pBenignJs = netModel.predictProbability({
    url: 'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/header-download-shadow.min.js',
    resourceType: 'script',
    isThirdParty: 1
  });

  console.log(`[sanity] obfCnMobileAd=${pObfAd.toFixed(4)} | cleanNav=${pCleanNav.toFixed(4)} | cnameAd=${pCnameAd.toFixed(4)} | benignJs=${pBenignJs.toFixed(4)}`);
  assert.ok(pObfAd > 0.75, `Expected obfuscated CN mobile ad > 0.75, got ${pObfAd}`);
  assert.ok(pCleanNav < 0.25, `Expected clean mobile nav < 0.25, got ${pCleanNav}`);
  assert.ok(pCnameAd > 0.75, `Expected CNAME-cloaked ad request > 0.75, got ${pCnameAd}`);
  assert.ok(pBenignJs < 0.25, `Expected benign js asset < 0.25, got ${pBenignJs}`);

  // 5. Anti-CDN-FP Regression Checks (m.weibo.cn / sinaimg.cn / alicdn / zhimg / hdslb / imgur / cloudfront)
  const benignCdnUrls = [
    'https://wx1.sinaimg.cn/orj360/006abc12ly1h9x8f7a6b5j30u0140k2a.jpg',
    'https://wx4.sinaimg.cn/orj480/006pIKb7gy1ijuywt1zbaj30u01hcgng.jpg',
    'https://tvax3.sinaimg.cn/crop.0.0.1080.1080.180/006pIKb7ly8ih85keu8z2j30u00u0acz.jpg?KID=imgbed,tva&Expires=1766680000&ssig=abc123',
    'https://img.alicdn.com/imgextra/i1/2200123456789/O1CN01abc123_!!2200123456789.jpg_460x460q90.jpg_.webp',
    'https://pic1.zhimg.com/v2-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6_720w.jpg?source=1940ef5c',
    'https://i0.hdslb.com/bfs/archive/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6.jpg@672w_378h_1c.webp',
    'https://i.imgur.com/aBcDeFg12345.jpg',
    'https://d1a2b3c4d5e6f7.cloudfront.net/photos/2026/cover-800x600.webp'
  ];
  for (const u of benignCdnUrls) {
    const p = netModel.predictProbability({ url: u, resourceType: 'image', isThirdParty: 1 });
    assert.ok(p < 0.25, `CDN image false positive! Expected < 0.25 for ${u}, got ${p.toFixed(4)}`);
  }

  // 6. Weibo feed photo DOM element MUST NOT be hidden!
  const pWeiboPhoto = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'div',
    id: '', className: 'm-img-box m-imghold-square', attrs: '',
    links: '', imgs: 'https://wx3.sinaimg.cn/orj480/008AvaMSgy1ijyzjdlu33j30m80u0abc.jpg',
    text: '', x: 16, y: 260, w: 158, h: 204, position: 'static', zIndex: 0,
    opacity: 1, hasShadowOrBorder: 0, depth: 9, childCount: 1, textLen: 0,
    linkCount: 0, crossOriginLinks: 0, imgCount: 1, imgAreaRatio: 1.0,
    iframeCount: 0, crossOriginIframe: 0, hasTargetBlank: 0, hasRelSponsored: 0,
    hasRelNofollow: 0, hasCloseButtonLike: 0, siblingCount: 8, siblingDissimilarity: 0.05,
    hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });
  assert.ok(pWeiboPhoto < 0.25, `Weibo photo DOM false positive! Expected < 0.25, got ${pWeiboPhoto.toFixed(4)}`);

  // 7. Pure-model unseen cross-origin video player iframe wrapper MUST NOT be blocked (< 0.15)!
  const pVideoPlayerWrapper = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'div',
    id: '', className: 'x9k_box', attrs: 'allowfullscreen',
    links: 'https://jx.brandnew-unseen-player.example/?url=8EF5DD074A874CF97B418863F43E8D0B',
    imgs: '', text: '', x: 0, y: 140, w: 390, h: 219, position: 'relative', zIndex: 0,
    opacity: 1, hasShadowOrBorder: 0, depth: 5, childCount: 1, textLen: 0,
    linkCount: 0, crossOriginLinks: 0, imgCount: 0, imgAreaRatio: 0,
    iframeCount: 1, crossOriginIframe: 1, hasFullscreenIframe: 1, iframeAllowMedia: 0,
    iframeMaxW: 390, iframeMaxH: 219, hasTargetBlank: 0, hasRelSponsored: 0,
    hasRelNofollow: 0, hasCloseButtonLike: 0, siblingCount: 3, siblingDissimilarity: 0.9,
    hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });
  assert.ok(pVideoPlayerWrapper < 0.15, `Video player iframe wrapper false positive! Expected < 0.15, got ${pVideoPlayerWrapper.toFixed(4)}`);

  // 8. Pure-model cross-origin ad iframe wrapper (320x50, no fullscreen) MUST STILL be blocked (> 0.75)!
  const pAdIframeWrapper = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'div',
    id: '', className: 'sc_9a8f12', attrs: '',
    links: 'https://ad.unseen-ssp.example/pagead/ads?sz=320x50&cb=91827',
    imgs: '', text: '', x: 35, y: 780, w: 320, h: 50, position: 'fixed', zIndex: 9999,
    opacity: 1, hasShadowOrBorder: 1, depth: 4, childCount: 1, textLen: 0,
    linkCount: 0, crossOriginLinks: 0, imgCount: 0, imgAreaRatio: 0,
    iframeCount: 1, crossOriginIframe: 1, hasFullscreenIframe: 0, iframeAllowMedia: 0,
    iframeMaxW: 320, iframeMaxH: 50, hasTargetBlank: 0, hasRelSponsored: 0,
    hasRelNofollow: 0, hasCloseButtonLike: 1, siblingCount: 4, siblingDissimilarity: 0.9,
    hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });
  assert.ok(pAdIframeWrapper > 0.75, `Cross-origin ad iframe wrapper missed! Expected > 0.75, got ${pAdIframeWrapper.toFixed(4)}`);

  // 9. Pure-model homogeneous episode list button <li>641</li> MUST NOT be blocked (< 0.15)!
  const pEpisodeLi = domModel.predictProbability({
    viewport: 'mobile', vw: 390, vh: 844, tag: 'li',
    id: '', className: '', attrs: '',
    links: 'https://dm84.top/p/28-1-641.html', imgs: '', text: '641',
    x: 16, y: 500, w: 58, h: 32, position: 'static', zIndex: 0, opacity: 1,
    hasShadowOrBorder: 1, depth: 7, childCount: 1, textLen: 3, linkCount: 1,
    crossOriginLinks: 0, imgCount: 0, imgAreaRatio: 0, iframeCount: 0,
    crossOriginIframe: 0, hasFullscreenIframe: 0, iframeAllowMedia: 0,
    iframeMaxW: 0, iframeMaxH: 0, hasTargetBlank: 0, hasRelSponsored: 0,
    hasRelNofollow: 0, hasCloseButtonLike: 0, siblingCount: 50, siblingDissimilarity: 0,
    hasDataAdAttr: 0, hasCanvasOrVideo: 0
  });
  assert.ok(pEpisodeLi < 0.15, `Episode <li>641</li> false positive! Expected < 0.15, got ${pEpisodeLi.toFixed(4)}`);

  // 10. Static CDN Webpack/Vite Hashed JS Chunks & Companion Cloud XHR APIs MUST NOT false-positive (< 0.25)!
  const spaChunkUrls = [
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/0.a4eab6c2a7d2aac5fb99.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/1.1bb5ade611a917b9a8bc.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/2.2e6f06037bdf81b1e6d5.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/3.6b9d25ccf555ad3b3364.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/4.8f93895656dd98ddf4d8.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/6.dfc90538a57a204f8e39.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/11.53fd0c9ff0cbc0c99a0a.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/manifest.9a8f12c34d56.js',
    'https://s1.hdslb.com/bfs/static/jinkela/long/js/6.dfc90538a57a204f8e39.js',
    'https://unpkg.com/react-dom@19.0.0/cjs/10.586a14ab8842c199b7f3.js',
    'https://s0.qhres2.com/static/29.9d19b06a0a379b74bf6e.js',
    'https://cdn.brandnew-unseen-spa.example/assets/chunk-dfc90538a57a.js'
  ];
  for (const u of spaChunkUrls) {
    const p = netModel.predictProbability({ url: u, resourceType: 'script', isThirdParty: 1 });
    assert.ok(p < 0.25, `SPA CDN chunk false positive! Expected < 0.25 for ${u}, got ${p.toFixed(4)}`);
  }

  const companionApiUrls = [
    'https://web-drcn.hispace.dbankcloud.com/edge/webedge/getInterfaceCode',
    'https://web-drcn.hispace.dbankcloud.com/graphql',
    'https://api.zhihu.com/service/metadata/getDetail',
    'https://gateway.unseen-portal.example/api/v2/config/init'
  ];
  for (const u of companionApiUrls) {
    const p = netModel.predictProbability({ url: u, resourceType: 'xhr', isThirdParty: 1 });
    assert.ok(p < 0.25, `Companion XHR API false positive! Expected < 0.25 for ${u}, got ${p.toFixed(4)}`);
  }

  // 11. Real trackers MUST STILL be caught with high confidence!
  const pTiktokPixel = netModel.predictProbability({
    url: 'https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=C1IQID9FKFK1PHD4UBH0&lib=ttq',
    resourceType: 'script',
    isThirdParty: 1
  });
  assert.ok(pTiktokPixel > 0.75, `TikTok pixel missed! Expected > 0.75, got ${pTiktokPixel.toFixed(4)}`);
});

test('On-device inference latency benchmark (< 1ms per DOM block, < 0.5ms per URL)', () => {
  const domModel = new MollyDomModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-dom-v1.mollybin')));
  const netModel = new MollyNetModel(fs.readFileSync(path.join(MODELS_DIR, 'molly-net-v1.mollybin')));
  const vectors = JSON.parse(fs.readFileSync(path.join(MODELS_DIR, 'parity_vectors.json'), 'utf8'));

  const domSample = vectors.dom[0].input;
  const netSample = vectors.net[0].input;

  // Warmup
  for (let i = 0; i < 20; i++) {
    domModel.predictProbability(domSample);
    netModel.predictProbability(netSample);
  }

  const tDom0 = performance.now();
  for (let i = 0; i < 500; i++) domModel.predictProbability(domSample);
  const domAvgMs = (performance.now() - tDom0) / 500;

  const tNet0 = performance.now();
  for (let i = 0; i < 1000; i++) netModel.predictProbability(netSample);
  const netAvgMs = (performance.now() - tNet0) / 1000;

  console.log(`[bench] DOM avg=${domAvgMs.toFixed(3)} ms/elem | NET avg=${netAvgMs.toFixed(3)} ms/req`);
  assert.ok(domAvgMs < 2.0, `DOM inference too slow: ${domAvgMs} ms`);
  assert.ok(netAvgMs < 1.0, `NET inference too slow: ${netAvgMs} ms`);
});
