/**
 * Permanent Historical Bug Zero-Regression Guard (v1 -> v12+).
 * Automatically runs under `npm test` to guarantee that NO previously fixed real-world bug
 * across Weibo, dm84.top, Huawei AppTest, Top-50 CDNs, World Top-500 Subdomains,
 * Amazon Prime Video, Google GSI, Baidu Mobile Logo, Captchas, or Global/NEV Auto sites ever regresses!
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MollyDomModel, MollyNetModel } from '../packages/core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const domModel = new MollyDomModel(fs.readFileSync(path.join(ROOT, 'models/molly-dom-v1.mollybin')));
const netModel = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));

const dSafe = domModel.meta.threshold_safe;
const dBal = domModel.meta.threshold_balanced;
const dAgg = Math.max(0.45, dBal - 0.12);
const nSafe = netModel.meta.threshold_safe;
const nBal = netModel.meta.threshold_balanced;

test('Guard 0: Strictly monotonic thresholds & compact size budget (<= 2.5 MB)', () => {
  assert.ok(dAgg < dBal && dBal < dSafe, `DOM thresholds must be monotonic: agg=${dAgg}, bal=${dBal}, safe=${dSafe}`);
  assert.ok(nBal >= 0.45 && nBal < nSafe, `Net thresholds must be monotonic: bal=${nBal}, safe=${nSafe}`);
  const domBytes = fs.statSync(path.join(ROOT, 'models/molly-dom-v1.mollybin')).size;
  const netBytes = fs.statSync(path.join(ROOT, 'models/molly-net-v1.mollybin')).size;
  assert.ok((domBytes + netBytes) / (1024 * 1024) <= 2.5, `Combined size too large: ${((domBytes + netBytes) / 1048576).toFixed(2)} MB`);
});

test('Guard 1: Weibo Mobile (m.weibo.cn) CDN images & avatars never blocked', () => {
  const urls = [
    'https://wx1.sinaimg.cn/orj480/006pIKb7gy1ijuywt1zbaj30u01hcgng.jpg',
    'https://wx3.sinaimg.cn/orj360/008AvaMSgy1ijyzjdlu33j30m80u0abc.jpg',
    'https://wx4.sinaimg.cn/mw2000/0079c57Wly1iijfjxn1e8j30u0140k2a.jpg',
    'https://tvax2.sinaimg.cn/crop.0.0.1080.1080.180/006pIKb7ly8ih85keu8z2j30u00u0acz.jpg?KID=imgbed,tva&Expires=1766680000&ssig=abc123',
    'https://h5.sinaimg.cn/upload/2017/04/27/319/logo-wap.png'
  ];
  for (const url of urls) {
    const p = netModel.predictProbability({ url, resourceType: 'image', isThirdParty: 1 });
    assert.ok(p < 0.20, `Weibo image FP! Expected < 0.20 for ${url}, got ${p.toFixed(4)}`);
  }
});

test('Guard 2: Huawei AppTest SPA chunks, Bilibili CDN & dbankcloud companion API', () => {
  const chunks = [
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/0.a4eab6c2a7d2aac5fb99.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/1.1bb5ade611a917b9a8bc.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/2.2e6f06037bdf81b1e6d5.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/3.6b9d25ccf555ad3b3364.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/4.8f93895656dd98ddf4d8.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/6.dfc90538a57a204f8e39.js',
    'https://appportal-drcn.dbankcdn.cn/static/apptest/202611261723/js/11.53fd0c9ff0cbc0c99a0a.js',
    'https://s1.hdslb.com/bfs/static/jinkela/long/js/6.dfc90538a57a204f8e39.js',
    'https://s0.qhres2.com/static/29.9d19b06a0a379b74bf6e.js'
  ];
  for (const url of chunks) {
    const p = netModel.predictProbability({ url, resourceType: 'script', isThirdParty: 1 });
    assert.ok(p < 0.25, `SPA chunk FP! Expected < 0.25 for ${url}, got ${p.toFixed(4)}`);
  }
  const pApi = netModel.predictProbability({
    url: 'https://web-drcn.hispace.dbankcloud.com/edge/webedge/getInterfaceCode',
    resourceType: 'xhr',
    isThirdParty: 1
  });
  assert.ok(pApi < 0.25, `Huawei companion API FP! Expected < 0.25, got ${pApi.toFixed(4)}`);
});

test('Guard 3: Apex 2-label CDNs, Top-500 Debiased Subdomains, Amazon Prime Video & Google GSI', () => {
  const benignNet = [
    ['https://cdn-go.cn/static/i18n/zh-CN.20261226.json', 'xhr', 0.25],
    ['https://cdn-apple.com/config/manifest.v2.json', 'xhr', 0.25],
    ['https://unpkg.com/static/i18n/zh-CN.20261226.json', 'xhr', 0.25],
    ['https://esm.sh/config/manifest.v2.json', 'xhr', 0.25],
    ['https://mall.microsoft.com/item/v2/sku?id=10086', 'xhr', 0.30],
    ['https://video.samsung.com/api/playurl?cid=881273&qn=80', 'xhr', 0.30],
    ['https://files.tencent.com/files/v2/metadata/doc_9912', 'xhr', 0.30],
    ['https://ws.tencent.com/msg/unread/count', 'xhr', 0.30],
    ['https://help.linkedin.com/help/faq/list.json', 'xhr', 0.30],
    ['https://release.microsoft.com/update/check?version=2.4.1', 'xhr', 0.30],
    ['https://mall.siemens.com/item/v2/sku?id=10086', 'xhr', 0.30],
    ['https://video.toyota.com/api/playurl?cid=881273&qn=80', 'xhr', 0.30],
    ['https://pay.visa.com/billing/invoice/list', 'xhr', 0.30],
    ['https://m.media-amazon.com/images/S/sash/abic94FC9gdsU0J.js?DVWebClient_page-landing.7ef0c46a.js', 'script', nBal],
    ['https://accounts.google.com/gsi/client?hl=en', 'script', nBal],
    ['https://qcloudimg.tencent-cloud.cn/raw/05cbe5689a5c53168867ae309b6a1d06.mp4', 'media', nBal]
  ];
  for (const [url, rt, maxAllowed] of benignNet) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p < maxAllowed, `Benign Net FP! Expected < ${maxAllowed} for ${url}, got ${p.toFixed(4)}`);
  }

  const adNet = [
    ['https://cdn-go.cn/tam/aegis-sdk/latest/aegis.f.min.js', 'script', nSafe],
    ['https://m.media-amazon.com/images/G/01/csm/showads.v2.js?wpstealthadsjs=1&_=-banner-ads-', 'fetch', nSafe],
    ['https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'script', nSafe],
    ['https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=ABC123', 'script', nSafe],
    ['https://px.ads.linkedin.com/collect?pid=12345&fmt=gif', 'image', nSafe]
  ];
  for (const [url, rt, minExpected] of adNet) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p >= minExpected, `Ad Net Recall drop! Expected >= ${minExpected} for ${url}, got ${p.toFixed(4)}`);
  }
});

test('Guard 4: Global-500 Auto & China Top-100 NEV Network separation (Benign vs Self-Hosted Trackers)', () => {
  const autoBenign = [
    ['https://live-status.ampmake.com/prodpagecdn/d0c9e63c9ea44209be6cad4c081bcc9e/b1137387-4bc8-4732-9e0d-62c22eb055cc.json', 'xhr', 0.25],
    ['https://p.ampmake.com/fed/image/png/d4e456eef7dbf961f28cba4f4c42b7a2.png', 'image', 0.25],
    ['https://site-api.byd.com/yangwang-manage/auto/retention-open/config/1914852587515076608', 'xhr', 0.25],
    ['https://webapi.amap.com/loader.js', 'script', nBal],
    ['https://webapi.amap.com/maps/ipLocation?platform=JS&s=rsv3&logversion=2.0&key=3222a2ca', 'script', nBal],
    ['https://palm.nio.com/web3_8/profile.json?partner=nio&app_name=alps_h5_login&token_id=nio-1798300768505', 'script', nBal],
    ['https://www.onelink-edge.com/xapis/PretranslateConfig/PE065-56C9-59DE-5734.json', 'fetch', nBal],
    ['https://cdns.gigya.com/js/gigya.js?apikey=4_F99Ib9s6HyEWOtKOTWnrVA', 'script', nBal]
  ];
  for (const [url, rt, maxAllowed] of autoBenign) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p < maxAllowed, `Auto/NEV benign Net FP! Expected < ${maxAllowed} for ${url}, got ${p.toFixed(4)}`);
  }

  const autoTrackers = [
    ['https://p.ampmake.com/fed/tracker/5.0.9/tracker-sdk.min.js', 'script', nSafe],
    ['https://activity-sdk.byd.com/webid', 'xhr', nSafe],
    ['https://ubacollect.mychery.com/v3/projects/969accfffa4dde13/collect?stm=1798300783132&compress=1', 'ping', nSafe],
    ['https://ubpdata.geely.com/sa.gif?project=lynkcoapp', 'ping', nSafe],
    ['https://analytics.faw.cn/matomo.js', 'script', nSafe],
    ['https://sensors.nio.com/sa.gif?project=nioapp_prod', 'ping', nBal]
  ];
  for (const [url, rt, minExpected] of autoTrackers) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p >= minExpected, `Auto tracker recall drop! Expected >= ${minExpected} for ${url}, got ${p.toFixed(4)}`);
  }
});

test('Guard 5: Baidu Mobile/Wide Logo, Captcha, Video Players (dm84), Auto DOM & Zero-Rule Ad Recall', () => {
  const baseDom = {
    viewport: 'mobile', vw: 366, vh: 812, tag: 'div', id: '', className: '', attrs: '',
    links: '', imgs: '', text: '', x: 0, y: 110, w: 366, h: 57, position: 'static', zIndex: 0,
    opacity: 1, hasShadowOrBorder: 0, depth: 6, childCount: 1, textLen: 0, linkCount: 1,
    crossOriginLinks: 0, imgCount: 1, imgAreaRatio: 0.4, iframeCount: 0, crossOriginIframe: 0,
    hasFullscreenIframe: 0, iframeAllowMedia: 0, iframeMaxW: 0, iframeMaxH: 0, hasTargetBlank: 0,
    hasRelSponsored: 0, hasRelNofollow: 0, hasCloseButtonLike: 0, siblingCount: 3,
    siblingDissimilarity: 0.9, hasDataAdAttr: 0, hasCanvasOrVideo: 0
  };

  // Baidu Logo 366vp & 440vp (outer wrapper + inner #logo, with & without ch_ attrs)
  const baiduCases = [
    { ...baseDom, className: 'result-molecule new-pmd', attrs: 'm-name:__result_module_logo/wise/static/index.san ch_id:logo ch_cls:index_logo__sglDk ch_id:wiseindex-bdlogo', links: 'https://m.baidu.com/s?word=hot', imgs: 'https://psstatic.cdn.bcebos.com/basics/2025_wiseindex/wiseindex-logo.png alt:百度一下,你就知道' },
    { ...baseDom, vw: 440, w: 440, className: 'result-molecule new-pmd', attrs: 'm-name:__result_module_logo/wise/static/index.san ch_id:logo ch_cls:index_logo__sglDk ch_id:wiseindex-bdlogo', links: 'https://m.baidu.com/s?word=hot', imgs: 'https://psstatic.cdn.bcebos.com/basics/2025_wiseindex/wiseindex-logo.png alt:百度一下,你就知道' },
    { ...baseDom, vw: 440, w: 440, className: 'result-molecule new-pmd', attrs: '', links: 'https://m.baidu.com/s?word=hot', imgs: 'https://psstatic.cdn.bcebos.com/basics/2025_wiseindex/wiseindex-logo.png alt:百度一下,你就知道' },
    { ...baseDom, vw: 440, w: 440, id: 'logo', className: 'index_logo__sglDk', attrs: 'ch_id:wiseindex-bdlogo', links: 'https://m.baidu.com/s?word=hot', imgs: 'https://psstatic.cdn.bcebos.com/basics/2025_wiseindex/wiseindex-logo.png alt:百度一下,你就知道' }
  ];
  for (const obs of baiduCases) {
    const p = domModel.predictProbability(obs);
    assert.ok(p < dAgg, `Baidu Logo FP! Expected < ${dAgg}, got ${p.toFixed(4)}`);
  }

  // Captcha iframe, NEV CSS-bg car gallery, Hyptec fixed navbar with "下载APP", dm84 fullscreen video player
  const benignDomCases = [
    ['Tencent Captcha', { ...baseDom, tag: 'iframe', id: 'tcaptcha_iframe_dy', w: 398, h: 398, linkCount: 0, imgCount: 0, iframeCount: 1, crossOriginIframe: 1, iframeMaxW: 398, iframeMaxH: 398, links: 'https://turing.captcha.qcloud.com/cap_union_new_show' }, dBal],
    ['Li Auto CSS bg showcase', { ...baseDom, className: 'scene-multi-grid-bg', w: 366, h: 275, linkCount: 0, imgCount: 0, imgAreaRatio: 0 }, dAgg],
    ['Hyptec fixed top navbar', { ...baseDom, viewport: 'desktop', vw: 1440, vh: 900, id: 'head', w: 1440, h: 56, y: 0, position: 'fixed', zIndex: 999, linkCount: 8, imgCount: 10, text: '车型 科技 服务 昊铂 预约试驾 下载APP 购车指南', textLen: 26 }, dAgg],
    ['Cross-origin video player iframe', { ...baseDom, tag: 'iframe', w: 366, h: 206, linkCount: 0, imgCount: 0, iframeCount: 1, crossOriginIframe: 1, hasFullscreenIframe: 1, iframeAllowMedia: 1, iframeMaxW: 366, iframeMaxH: 206, attrs: 'allowfullscreen allow:autoplay; fullscreen; encrypted-media', links: 'https://jx.player-edge.net/?url=ABCDEF123456' }, dAgg]
  ];
  for (const [name, obs, maxAllowed] of benignDomCases) {
    const p = domModel.predictProbability(obs);
    assert.ok(p < maxAllowed, `${name} DOM FP! Expected < ${maxAllowed}, got ${p.toFixed(4)}`);
  }

  // Real crawled unseen dm84.top full check (if local data exists)
  const vpPath = path.join(ROOT, 'data/clean_raw/video_players_dom.jsonl');
  if (fs.existsSync(vpPath)) {
    const dmBenign = fs.readFileSync(vpPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((r) => (r.siteDomain === 'dm84.top' || r.pageEtld1 === 'dm84.top') && r.label === 0);
    const dmFPs = dmBenign.filter((r) => domModel.predictProbability(r) >= dAgg);
    assert.equal(dmFPs.length, 0, `dm84.top video player/episode regression: ${dmFPs.length}/${dmBenign.length} flagged >= ${dAgg}`);
  }

  // Real ad recall check (IAB 3P image ad + sticky mobile app nag)
  const iabAdP = domModel.predictProbability({
    ...baseDom, className: 'x9a1_b2', w: 360, h: 55, crossOriginLinks: 1, hasTargetBlank: 1, imgAreaRatio: 0.96,
    links: 'https://promo.adnetwork.xyz/click?slot=1', imgs: 'https://cdn.adnetwork.xyz/320x50.jpg'
  });
  assert.ok(iabAdP >= dSafe, `Mobile IAB ad recall drop! Expected >= ${dSafe}, got ${iabAdP.toFixed(4)}`);
});

test('Guard 6: Mobile Clickjack Traps, High-Port Redirects & Stealth WebSockets vs Benign Hidden UI / WS (v13)', () => {
  // 1. Net: zero-shot held-out high-port redirects, popunders & stealth WebSockets must block at Safe
  const hijackNetPos = [
    ['https://www.hm9988t.vip:9527/', 'sub_frame'],
    ['https://www.ha1476t.vip:9527/', 'sub_frame'],
    ['wss://6bccebb2f7edbd929gw.06k3zie.com:20095/8063', 'websocket'],
    ['https://17985135000008063gc.qiq15od.com:8005/cc/8063?abc=defgh&is_not=1&target=1', 'sub_frame'],
    ['https://298063g.82gd88v.com:8005/sc/8063?n=smlhsjnm', 'script'],
    ['https://mb35c69e.fkl28l39c.cc:17888/?agent_id=101201', 'sub_frame'],
    ['https://www.plpyvxfgxbz6nuhh.app:20110/js/in-static.js', 'script'],
    ['https://s8ey.com/afu.php?zoneid=12347303&var=11234240&rb=PPzK9nIg7DDnQEGpmXo', 'sub_frame'],
    ['https://cerdma.com/pu/?psid=ed_dbpmp0ww&utm_source=tr&utm_medium=network&ms_rnd=1234', 'sub_frame'],
    ['https://djedforce.net/go/3536389?ref=&subid1=&subid2=dm233.me', 'sub_frame']
  ];
  for (const [url, rt] of hijackNetPos) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p >= nSafe, `v13 Hijack Net miss! Expected >= ${nSafe} for ${url}, got ${p.toFixed(4)}`);
  }

  // 2. Net: benign WebSockets, enterprise :8443 APIs & streaming players must stay low-score ALLOW
  const hijackNetNeg = [
    ['wss://ws-ap1.pusher.com/app/a1b2c3d4e5f60718?protocol=7&client=js', 'websocket'],
    ['wss://broadcastlv.chat.bilibili.com/sub', 'websocket'],
    ['wss://gateway.discord.gg/?v=10&encoding=json', 'websocket'],
    ['https://api.microsoft.com:8443/v2/status/health', 'xhr'],
    ['https://hhjx.hhplayer.com/?url=8EF5DD074A874CF97B418863F43E8D0B', 'sub_frame'],
    ['https://registry.npmmirror.com/artplayer/5.4.0/files/dist/artplayer.legacy.js', 'script'],
    ['https://svip.tyghyj.com/wug/cloud/flv/f54b6938fd1fcc6bb6647d04880b2bb9/13322ff27799301eb52e1e3ace737278/6b3344de348b3.m3u8?auth_key=1798522082-0-0-0123456789abcdef', 'xhr']
  ];
  for (const [url, rt] of hijackNetNeg) {
    const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
    assert.ok(p < 0.25, `v13 Benign WS/Player FP! Expected < 0.25 for ${url}, got ${p.toFixed(4)}`);
  }

  // 3. DOM: after-body traps, 4x10 low-opacity/base64 tiles, random custom tags & fullscreen 3P blanket links must hide at Safe
  const domTrapPos = [
    ['after-body trap', { viewport: 'mobile', vw: 390, vh: 844, tag: 'div', id: 'kFLQIIh_10', x: 351, y: 629, w: 39, h: 91, position: 'fixed', zIndex: 2147483646, opacity: 1, isAfterBody: 1, fixedTileClusterCount: 10, depth: 1, siblingCount: 10 }],
    ['4x10 opacity:0.01 tile', { viewport: 'mobile', vw: 390, vh: 844, tag: 'div', x: 0, y: 813, w: 37, h: 31, position: 'fixed', zIndex: 100, opacity: 0.01, isAfterBody: 0, fixedTileClusterCount: 40, depth: 2, siblingCount: 40 }],
    ['random tag <kkgavpc>', { viewport: 'mobile', vw: 390, vh: 844, tag: 'kkgavpc', x: 10, y: 200, w: 98, h: 98, position: 'fixed', zIndex: 2147483647, opacity: 1, linkCount: 1, crossOriginLinks: 1, links: 'https://jjfjtz.jjwdo3c.com/c.php?id=2662' }],
    ['fullscreen <a> blanket 3P', { viewport: 'mobile', vw: 390, vh: 844, tag: 'a', x: 0, y: 0, w: 390, h: 844, position: 'absolute', zIndex: 0, opacity: 1, linkCount: 1, crossOriginLinks: 1, hasTargetBlank: 1, textLen: 0, imgCount: 0, links: 'https://ctjdmar.com/?params=tr' }],
    ['<pt-redirect-layer> 3P', { viewport: 'mobile', vw: 390, vh: 844, tag: 'pt-redirect-layer', x: 0, y: 0, w: 390, h: 844, position: 'absolute', zIndex: 0, opacity: 1, linkCount: 1, crossOriginLinks: 1, textLen: 0, imgCount: 0, links: 'https://ctjdmar.com/?params=tr' }]
  ];
  for (const [name, obs] of domTrapPos) {
    const p = domModel.predictProbability(obs);
    assert.ok(p >= dSafe, `v13 DOM Trap miss! Expected >= ${dSafe} for ${name}, got ${p.toFixed(4)}`);
  }

  // 4. DOM: benign hidden UI (opacity:0 back-to-top) & hyphenated Web Components must stay below Aggressive
  const domHardNeg = [
    ['hongxiu opacity:0 back-to-top', { viewport: 'mobile', vw: 390, vh: 844, tag: 'a', id: 'gotop', className: 'back-top', x: 330, y: 760, w: 46, h: 46, position: 'fixed', zIndex: 100, opacity: 0, linkCount: 1, crossOriginLinks: 0, text: '' }],
    ['dreametrip <video-cover>', { viewport: 'mobile', vw: 390, vh: 844, tag: 'video-cover', className: 'player-wrap', x: 0, y: 80, w: 338, h: 188, position: 'absolute', zIndex: 1, opacity: 1, hasCanvasOrVideo: 1 }],
    ['uni-swiper-item', { viewport: 'mobile', vw: 390, vh: 844, tag: 'uni-swiper-item', className: 'swiper-item', x: 0, y: 120, w: 390, h: 200, position: 'relative', zIndex: 0, opacity: 1, imgCount: 1, imgAreaRatio: 0.9 }]
  ];
  for (const [name, obs] of domHardNeg) {
    const p = domModel.predictProbability(obs);
    assert.ok(p < dAgg, `v13 Benign Hidden UI / WebComp FP! Expected < ${dAgg} for ${name}, got ${p.toFixed(4)}`);
  }
});

test('Guard 7: Benign Cross-Origin Navigations (Short Links, Cloud Shares, PaaS Previews, OAuth, NAS)', () => {
  const benignNavs = [
    'https://youtu.be/dQw4w9WgXcQ',
    'https://t.co/AbCdEfGhIj',
    'https://dwz.cn/12345678',
    'https://pr-1234-myapp-7a8b9c1d.vercel.app/',
    'https://bit.ly/3xYzAbC',
    'https://m.tb.cn/h.5abcdef?tk=123456',
    'https://pan.quark.cn/s/123456789abc',
    'https://8f3a9c12b4e7.ngrok-free.app/webhook/test',
    'https://pr-1234-myapp-7a8b9c1d.vercel.app/api/auth/callback?code=abc123def456&state=xyz789',
    'https://mp.weixin.qq.com/s/AbCdEfGhIjKlMnOpQrStUv',
    'https://u.jd.com/1234567',
    'http://xhslink.com/a/1234567890ab',
    'https://nas.myfamily.synology.me:5001/',
    'https://b23.tv/BV1xx411c7mD',
    'https://pan.baidu.com/s/1abcDEF23456789?pwd=moly',
    'https://a1b2c3d4e5.pages.dev/docs'
  ];
  for (const url of benignNavs) {
    const p = netModel.predictProbability({ url, resourceType: 'sub_frame', isThirdParty: 1 });
    assert.ok(p < nBal, `Benign Navigation FP! Expected < ${nBal} for ${url}, got ${p.toFixed(4)}`);
  }
});
