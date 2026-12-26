#!/usr/bin/env node
/**
 * Large-Scale Real-World Audit for v8 `molly-net-v1.mollybin`:
 *   Part A: Live Playwright crawl of ~120 real websites from Tranco Top-500 + Major CN Top Portals
 *           capturing real third-party subresources & business subdomains, cross-checked against
 *           our full-semantics EasyList/EasyPrivacy/AdGuard/uBlock TeacherRuleEngine.
 *   Part B: Top-50 Global & China CDN Providers comprehensive multi-asset stress audit
 *           (combining live crawled CDN requests + realistic production asset URLs across all 50 CDNs).
 *   Part C: World Top-500 Enterprise 15-Category Business Subdomain Matrix + Ad/Tracker Control Group.
 *
 * Outputs structured report to `data/audit/v8_top50_cdn_top500_report.json` and concise analysis to stdout.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { MollyNetModel } from '../packages/core/dist/index.js';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from '../collector/rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const CONCURRENCY = Number(process.env.AUDIT_CONCURRENCY || 12);

// ---------------------------------------------------------------------------
// 1. Top-50 Global & China CDN Providers Registry
// ---------------------------------------------------------------------------
const TOP_50_CDNS = [
  { id: 1, name: 'Cloudflare', region: 'Global', hosts: ['cdnjs.cloudflare.com', 'challenges.cloudflare.com', 'static.cloudflareinsights.com'] },
  { id: 2, name: 'Akamai', region: 'Global', hosts: ['cdn.akamaized.net', 'a248.e.akamai.net', 'static.akamaihd.net'] },
  { id: 3, name: 'Amazon CloudFront', region: 'Global', hosts: ['d1a2b3c4d5e6f7.cloudfront.net', 'd3c3cq33003psk.cloudfront.net'] },
  { id: 4, name: 'Fastly', region: 'Global', hosts: ['cdn.global.ssl.fastly.net', 'assets.fastly.net'] },
  { id: 5, name: 'Google Cloud / gstatic', region: 'Global', hosts: ['www.gstatic.com', 'fonts.gstatic.com', 'ajax.googleapis.com', 'lh3.googleusercontent.com'] },
  { id: 6, name: 'Microsoft Azure CDN', region: 'Global', hosts: ['cdn.azureedge.net', 'az416426.vo.msecnd.net', 'ajax.aspnetcdn.com', 'res-1.cdn.office.net'] },
  { id: 7, name: 'Alibaba Cloud (Alicdn)', region: 'China', hosts: ['g.alicdn.com', 'img.alicdn.com', 'gw.alicdn.com', 'oss-cn-hangzhou.aliyuncs.com'] },
  { id: 8, name: 'Tencent Cloud (GTImg/QPic)', region: 'China', hosts: ['mat1.gtimg.com', 'mmbiz.qpic.cn', 'res.wx.qq.com', 'cdn-go.cn', 'static-1251234567.cos.ap-guangzhou.myqcloud.com'] },
  { id: 9, name: 'Huawei Cloud (DBankCDN)', region: 'China', hosts: ['appportal-drcn.dbankcdn.cn', 'res-static.hc-cdn.cn', 'obs.cn-south-1.myhuaweicloud.com'] },
  { id: 10, name: 'ByteDance Volcengine', region: 'China', hosts: ['lf3-cdn-tos.bytescm.com', 'p3-juejin.byteimg.com', 's3.pstatp.com', 'lf1-cdn-tos.bytegoofy.com'] },
  { id: 11, name: 'Baidu Cloud (BDStatic)', region: 'China', hosts: ['pss.bdstatic.com', 'dss0.bdstatic.com', 'bce.bdstatic.com', 'static.bj.bcebos.com'] },
  { id: 12, name: 'Qiniu Cloud', region: 'China', hosts: ['cdn.staticfile.net', '7xabcd.com1.z0.glb.clouddn.com', 'static.qiniucdn.com'] },
  { id: 13, name: 'Upyun', region: 'China', hosts: ['assets.b0.upaiyun.com', 'cdn.aicdn.com'] },
  { id: 14, name: 'Wangsu / ChinaNetCenter', region: 'China', hosts: ['cdn.wscloudcdn.com', 'static.wscdns.com'] },
  { id: 15, name: 'Kingsoft Cloud', region: 'China', hosts: ['static.ks-cdn.com', 'ks3-cn-beijing.ksyun.com'] },
  { id: 16, name: 'JD Cloud (360buyimg)', region: 'China', hosts: ['storage.360buyimg.com', 'img14.360buyimg.com', 'misc.360buyimg.com'] },
  { id: 17, name: 'NetEase Cloud (126/127)', region: 'China', hosts: ['s1.music.126.net', 'static.ws.126.net', 'nos.netease.com', 'img.nosdn.127.net'] },
  { id: 18, name: 'Sina / Weibo CDN', region: 'China', hosts: ['wx1.sinaimg.cn', 'tvax3.sinaimg.cn', 'h5.sinaimg.cn', 'n.sinaimg.cn', 'mjs.sinaimg.cn'] },
  { id: 19, name: 'Bilibili CDN (HDSLB)', region: 'China', hosts: ['s1.hdslb.com', 'i0.hdslb.com', 's2.hdslb.com'] },
  { id: 20, name: 'Zhihu CDN (Zhimg)', region: 'China', hosts: ['static.zhimg.com', 'pic1.zhimg.com', 'picx.zhimg.com'] },
  { id: 21, name: 'Xiaomi CDN', region: 'China', hosts: ['cdn.cnbj1.fds.api.mi-img.com', 's02.mifile.cn'] },
  { id: 22, name: 'Qihoo 360 CDN', region: 'China', hosts: ['s0.qhres2.com', 'p1.qhimg.com', 's.ssl.qhres2.com'] },
  { id: 23, name: 'Meituan / Dianping CDN', region: 'China', hosts: ['s3plus.meituan.net', 'p0.meituan.net', 'www.dpfile.com'] },
  { id: 24, name: 'Douban CDN', region: 'China', hosts: ['img9.doubanio.com', 'img1.doubanio.com'] },
  { id: 25, name: 'CSDN CDN', region: 'China', hosts: ['csdnimg.cn', 'g.csdnimg.cn', 'img-blog.csdnimg.cn'] },
  { id: 26, name: 'jsDelivr', region: 'Global', hosts: ['cdn.jsdelivr.net', 'fastly.jsdelivr.net'] },
  { id: 27, name: 'unpkg', region: 'Global', hosts: ['unpkg.com'] },
  { id: 28, name: 'esm.sh', region: 'Global', hosts: ['esm.sh'] },
  { id: 29, name: 'Skypack', region: 'Global', hosts: ['cdn.skypack.dev'] },
  { id: 30, name: 'BootCDN', region: 'China', hosts: ['cdn.bootcdn.net', 'cdn.bootcss.com'] },
  { id: 31, name: 'Staticfile', region: 'China', hosts: ['cdn.staticfile.org'] },
  { id: 32, name: 'NPMMirror', region: 'China', hosts: ['registry.npmmirror.com'] },
  { id: 33, name: 'BunnyCDN', region: 'Global', hosts: ['static.b-cdn.net', 'assets.b-cdn.net'] },
  { id: 34, name: 'Gcore', region: 'Global', hosts: ['cdn.gcdn.co', 'static.gcorelabs.com'] },
  { id: 35, name: 'KeyCDN', region: 'Global', hosts: ['assets.kxcdn.com'] },
  { id: 36, name: 'StackPath / NetDNA', region: 'Global', hosts: ['cdn.stackpathcdn.com', 'maxcdn.bootstrapcdn.com'] },
  { id: 37, name: 'Edgio / Limelight', region: 'Global', hosts: ['cdn.llnwd.net', 'assets.edg.io'] },
  { id: 38, name: 'Imperva / Incapsula', region: 'Global', hosts: ['cdn.incapdns.net'] },
  { id: 39, name: 'Sucuri', region: 'Global', hosts: ['cdn.sucuri.net'] },
  { id: 40, name: 'Vercel Edge', region: 'Global', hosts: ['assets.vercel.com', 'cdn.vercel-dns.com'] },
  { id: 41, name: 'Netlify CDN', region: 'Global', hosts: ['d33wubrfki0l68.cloudfront.net', 'cdn.netlify.com'] },
  { id: 42, name: 'GitHub Assets', region: 'Global', hosts: ['github.githubassets.com', 'avatars.githubusercontent.com', 'raw.githubusercontent.com'] },
  { id: 43, name: 'Cloudinary', region: 'Global', hosts: ['res.cloudinary.com'] },
  { id: 44, name: 'Imgix', region: 'Global', hosts: ['assets.imgix.net', 'images.unsplash.com'] },
  { id: 45, name: 'Apple CDN', region: 'Global', hosts: ['is1-ssl.mzstatic.com', 'www.apple.com', 'cdn-apple.com'] },
  { id: 46, name: 'Meta / Facebook CDN', region: 'Global', hosts: ['static.xx.fbcdn.net', 'scontent.cdninstagram.com'] },
  { id: 47, name: 'X / Twitter CDN', region: 'Global', hosts: ['abs.twimg.com', 'pbs.twimg.com'] },
  { id: 48, name: 'YouTube Static (ytimg)', region: 'Global', hosts: ['s.ytimg.com', 'i.ytimg.com'] },
  { id: 49, name: 'Shopify CDN', region: 'Global', hosts: ['cdn.shopify.com'] },
  { id: 50, name: 'Payment/Auth Infra CDN', region: 'Global', hosts: ['js.stripe.com', 'www.paypalobjects.com', 'cdn.auth0.com', 'browser.sentry-cdn.com'] }
];

// ---------------------------------------------------------------------------
// 2. Non-web infra/ad domains to exclude when picking live consumer sites from Tranco Top-550
// ---------------------------------------------------------------------------
const INFRA_SKIP_RE = /(akadns|akamaiedge|akamai\.net|akamaized|cloudfront|amazonaws|root-servers|gtld-servers|arpa|googleapis|gstatic|fbcdn|googlevideo|googletagmanager|doubleclick|googlesyndication|google-analytics|appsflyer|adjust\.com|branch\.io|crashlytics|sentry|telemetry|scorecardresearch|quantserve|rubiconproject|pubmatic|adnxs|criteo|taboola|outbrain|fastly|cloudflare\.net|azureedge|msecnd|digicert|letsencrypt|verisign|windowsupdate|msftncsi|icloud\.com|apple-dns|ezviz|hicloudcam|triplinkintl|gwfb|centinel-analytica|trafficmanager|office365|live\.com|bing\.net|cdninstagram|twimg|ytimg|whatsapp\.net|tiktokv\.com|byteoversea|ibytedtos|bdstatic|alicdn|gtimg|qpic|sinaimg|hdslb|zhimg|360buyimg)/i;

const EXTRA_CN_AND_GLOBAL_TOP = [
  'huawei.com', 'appgallery.huawei.com', 'bilibili.com', 'weibo.cn', 'zhihu.com',
  'taobao.com', 'jd.com', 'baidu.com', 'qq.com', '163.com', 'sina.com.cn', 'sohu.com',
  'douban.com', 'mi.com', 'meituan.com', 'ctrip.com', 'csdn.net', 'juejin.cn',
  'aliyun.com', 'cloud.tencent.com', 'huaweicloud.com', 'volcengine.com', 'smzdm.com',
  'ithome.com', 'hupu.com', 'github.com', 'stackoverflow.com', 'wikipedia.org',
  'reddit.com', 'apple.com', 'microsoft.com', 'amazon.com', 'cloudflare.com',
  'openai.com', 'stripe.com', 'shopify.com', 'vercel.com', 'netlify.com',
  'figma.com', 'notion.so', 'bbc.com', 'cnn.com', 'nytimes.com', 'reuters.com',
  'theguardian.com', 'espn.com', 'imdb.com', 'spotify.com', 'netflix.com', 'twitch.tv'
];

function selectLiveTopSites(limit = 110) {
  const sites = [];
  const seen = new Set();
  const addSite = (d, src) => {
    const clean = d.trim().toLowerCase();
    if (!clean || !clean.includes('.') || INFRA_SKIP_RE.test(clean)) return;
    const etld = getEtld1(clean);
    if (seen.has(etld)) return;
    seen.add(etld);
    sites.push({ domain: clean, etld, url: `https://${clean}/`, source: src });
  };
  for (const d of EXTRA_CN_AND_GLOBAL_TOP) addSite(d, 'curated_top');
  if (fs.existsSync('/tmp/tranco_top550.csv')) {
    const lines = fs.readFileSync('/tmp/tranco_top550.csv', 'utf8').trim().split('\n');
    for (const line of lines) {
      const [, dom] = line.split(',');
      if (dom) addSite(dom, 'tranco_top500');
      if (sites.length >= limit) break;
    }
  }
  return sites.slice(0, limit);
}

// ---------------------------------------------------------------------------
// 3. Part A: Live Playwright Crawl of Top Websites
// ---------------------------------------------------------------------------
async function crawlLiveTopSites(sites, teacher) {
  console.log(`[Part A] Crawling ${sites.length} live World Top-500 + CN Top websites (concurrency=${CONCURRENCY})...`);
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  const allReqs = [];
  const siteSummaries = [];
  let done = 0;

  async function visitOne(site) {
    const isMobile = done % 2 === 0;
    const ctx = await browser.newContext({
      viewport: isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      userAgent: isMobile
        ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
        : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      isMobile,
      hasTouch: isMobile,
      ignoreHTTPSErrors: true
    });
    const reqs = [];
    const seenU = new Set();
    try {
      const page = await ctx.newPage();
      page.on('request', (req) => {
        const url = req.url();
        if (!url.startsWith('http') || seenU.has(url)) return;
        seenU.add(url);
        const rt = req.resourceType();
        const pageUrl = page.url() && page.url().startsWith('http') ? page.url() : site.url;
        const is3p = isThirdPartyRequest(url, pageUrl);
        if (!is3p) return; // MollyAiNetShield only evaluates third-party requests!
        const ruleRes = teacher.matchNetwork(url, pageUrl, rt);
        reqs.push({
          site: site.domain,
          pageUrl: pageUrl.slice(0, 160),
          url: url.slice(0, 420),
          host: extractHost(url),
          etld: getEtld1(extractHost(url)),
          rt,
          ruleBlocked: ruleRes.blocked,
          ruleReason: ruleRes.reason
        });
      });
      await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await page.waitForTimeout(2200);
      siteSummaries.push({ site: site.domain, ok: true, thirdPartyReqs: reqs.length });
    } catch (e) {
      siteSummaries.push({ site: site.domain, ok: false, thirdPartyReqs: reqs.length, err: String(e.message).slice(0, 80) });
    } finally {
      await ctx.close().catch(() => {});
    }
    for (const r of reqs) allReqs.push(r);
    done++;
    if (done % 20 === 0 || done === sites.length) {
      console.log(`  [Part A] ${done}/${sites.length} sites done | live 3p requests collected: ${allReqs.length}`);
    }
  }

  let idx = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (idx < sites.length) {
        const cur = idx++;
        await visitOne(sites[cur]);
      }
    })
  );
  await browser.close();
  return { allReqs, siteSummaries };
}

// ---------------------------------------------------------------------------
// 4. Part B: Top-50 CDN Providers Audit (Realistic Production Assets + Live Hits)
// ---------------------------------------------------------------------------
function runTop50CdnAudit(model, liveReqs) {
  const assetTemplates = [
    { rt: 'script', path: '/static/app/202612261122/js/6.dfc90538a57a204f8e39.js' },
    { rt: 'script', path: '/assets/vendor.a9f3e12c8b44.min.js' },
    { rt: 'script', path: '/dist/chunks/chunk-8b7c6d5e.mjs' },
    { rt: 'script', path: '/npm/react-dom@19.0.0/umd/react-dom.production.min.js' },
    { rt: 'stylesheet', path: '/static/css/main.91ab23cd45ef.css' },
    { rt: 'image', path: '/images/2026/12/hero-banner-1280x720.webp' },
    { rt: 'image', path: '/avatar/crop.0.0.1080.1080/a1b2c3d4e5f6a7b8.jpg' },
    { rt: 'font', path: '/fonts/Inter-Regular.woff2' },
    { rt: 'xhr', path: '/static/i18n/zh-CN.20261226.json' },
    { rt: 'xhr', path: '/config/manifest.v2.json' }
  ];

  const safeT = model.meta.threshold_safe;
  const balT = model.meta.threshold_balanced;
  const perCdn = [];
  let totalTested = 0, totalSafeFP = 0, totalBalFP = 0;
  const allFlagged = [];

  for (const cdn of TOP_50_CDNS) {
    let tested = 0, safeFP = 0, balFP = 0, maxP = 0, maxUrl = '';
    const hostSuffixes = cdn.hosts.map((h) => getEtld1(h));

    // 1. Synthetic realistic production assets across all hosts of this CDN
    for (const h of cdn.hosts) {
      for (const tpl of assetTemplates) {
        // Skip known telemetry/analytics host in Vercel/Cloudflare insights for benign CDN FP count?
        // No! Keep them and inspect transparently!
        const url = `https://${h}${tpl.path}`;
        const p = model.predictProbability({ url, resourceType: tpl.rt, isThirdParty: 1 });
        tested++;
        if (p > maxP) { maxP = p; maxUrl = url; }
        if (p >= safeT) {
          safeFP++;
          allFlagged.push({ cdn: cdn.name, tier: 'SAFE', rt: tpl.rt, p: Number(p.toFixed(4)), url, src: 'probe' });
        } else if (p >= balT) {
          balFP++;
          allFlagged.push({ cdn: cdn.name, tier: 'BAL', rt: tpl.rt, p: Number(p.toFixed(4)), url, src: 'probe' });
        }
      }
    }

    // 2. Also match live-crawled benign requests from Part A hitting this CDN!
    let liveBenign = 0, liveSafeFP = 0, liveBalFP = 0;
    for (const r of liveReqs) {
      if (r.ruleBlocked) continue;
      if (hostSuffixes.includes(r.etld)) {
        liveBenign++;
        const p = model.predictProbability({ url: r.url, resourceType: r.rt, isThirdParty: 1 });
        if (p > maxP) { maxP = p; maxUrl = r.url; }
        if (p >= safeT) {
          liveSafeFP++;
          allFlagged.push({ cdn: cdn.name, tier: 'SAFE', rt: r.rt, p: Number(p.toFixed(4)), url: r.url, src: `live:${r.site}` });
        } else if (p >= balT) {
          liveBalFP++;
          allFlagged.push({ cdn: cdn.name, tier: 'BAL', rt: r.rt, p: Number(p.toFixed(4)), url: r.url, src: `live:${r.site}` });
        }
      }
    }

    totalTested += tested + liveBenign;
    totalSafeFP += safeFP + liveSafeFP;
    totalBalFP += balFP + liveBalFP;
    perCdn.push({
      id: cdn.id,
      name: cdn.name,
      region: cdn.region,
      probeTested: tested,
      liveBenign,
      safeFP: safeFP + liveSafeFP,
      balFP: safeFP + liveSafeFP + balFP + liveBalFP,
      maxP: Number(maxP.toFixed(4)),
      maxUrl: maxUrl.slice(0, 110)
    });
  }

  return { totalTested, totalSafeFP, totalBalFP: totalSafeFP + totalBalFP, perCdn, allFlagged };
}

// ---------------------------------------------------------------------------
// 5. Part C: World Top-500 Enterprise 15-Category Business Subdomains + Ad Control
// ---------------------------------------------------------------------------
function runTop500SubdomainMatrix(model) {
  const topCompanies = [
    'google.com', 'apple.com', 'microsoft.com', 'amazon.com', 'meta.com',
    'netflix.com', 'github.com', 'cloudflare.com', 'stripe.com', 'shopify.com',
    'openai.com', 'nvidia.com', 'adobe.com', 'salesforce.com', 'oracle.com',
    'huawei.com', 'dbankcloud.com', 'alibaba.com', 'taobao.com', 'aliyun.com',
    'tencent.com', 'qq.com', 'baidu.com', 'bytedance.com', 'bilibili.com',
    'weibo.cn', 'zhihu.com', 'jd.com', '163.com', 'mi.com',
    'meituan.com', 'ctrip.com', 'reddit.com', 'linkedin.com', 'spotify.com',
    'paypal.com', 'uber.com', 'airbnb.com', 'booking.com', 'samsung.com'
  ];

  const categories = [
    { name: 'API / Gateway', isAd: false, subs: ['api', 'gw', 'gateway', 'edge', 'webapi'], rt: 'xhr', paths: ['/v1/user/profile', '/v2/config/init', '/graphql', '/edge/webedge/getInterfaceCode', '/service/metadata/getDetail'] },
    { name: 'Auth / SSO / Login', isAd: false, subs: ['auth', 'login', 'sso', 'passport', 'oauth', 'accounts', 'id'], rt: 'xhr', paths: ['/oauth2/token', '/api/v1/session/check', '/login/qrcode/poll', '/sso/verify', '/auth/csrf'] },
    { name: 'Payment / Checkout', isAd: false, subs: ['pay', 'checkout', 'billing', 'cashier', 'wallet'], rt: 'xhr', paths: ['/v1/checkout/session', '/api/pay/methods', '/billing/invoice/list', '/wallet/balance'] },
    { name: 'Static JS/CSS Bundles', isAd: false, subs: ['cdn', 'static', 'assets', 'res', 's1'], rt: 'script', paths: ['/static/app/202612261122/js/6.dfc90538a57a204f8e39.js', '/assets/vendor.a1b2c3d4e5f6.min.js', '/dist/runtime.8a7b6c5d.js'] },
    { name: 'Images & Avatars', isAd: false, subs: ['img', 'pic', 'images', 'avatar', 'media'], rt: 'image', paths: ['/upload/2026/cover-800x600.webp', '/avatar/u12345_180x180.jpg', '/photos/product_main.png'] },
    { name: 'Video / Live Streaming', isAd: false, subs: ['video', 'live', 'stream', 'play', 'vod'], rt: 'xhr', paths: ['/api/playurl?cid=881273&qn=80', '/live/room/info?room_id=9912', '/vod/v2/manifest.json'] },
    { name: 'Search & Suggest', isAd: false, subs: ['search', 'suggest', 'so'], rt: 'xhr', paths: ['/api/search/suggest?q=harmonyos', '/v2/query?keyword=browser&page=1'] },
    { name: 'Upload & Object Storage', isAd: false, subs: ['upload', 'oss', 'storage', 'files'], rt: 'xhr', paths: ['/v1/upload/presign', '/files/v2/metadata/doc_9912'] },
    { name: 'Docs & Help Center', isAd: false, subs: ['docs', 'help', 'support', 'wiki'], rt: 'xhr', paths: ['/api/v1/articles/getting-started', '/help/faq/list.json'] },
    { name: 'Enterprise Console / Portal', isAd: false, subs: ['console', 'portal', 'dashboard', 'cloud'], rt: 'xhr', paths: ['/portal/apptest/inviteInfo', '/console/v1/projects/list', '/dashboard/overview'] },
    { name: 'Realtime / IM / Push', isAd: false, subs: ['ws', 'im', 'chat', 'msg', 'push'], rt: 'xhr', paths: ['/im/v1/conversations', '/msg/unread/count', '/chat/history?limit=20'] },
    { name: 'Downloads & Updates', isAd: false, subs: ['dl', 'download', 'update', 'release'], rt: 'xhr', paths: ['/releases/latest/manifest.json', '/update/check?version=2.4.1'] },
    { name: 'Security / Captcha / WAF', isAd: false, subs: ['captcha', 'verify', 'sec', 'risk'], rt: 'script', paths: ['/captcha/v2/widget.min.js', '/verify/sdk/challenge.js'] },
    { name: 'Config / i18n / Feature Flags', isAd: false, subs: ['config', 'i18n', 'flags'], rt: 'xhr', paths: ['/i18n/zh-CN/common.json', '/config/v2/bootstrap', '/flags/sdk/eval'] },
    { name: 'E-Commerce / Cart / Order', isAd: false, subs: ['shop', 'cart', 'order', 'mall'], rt: 'xhr', paths: ['/cart/v1/summary', '/order/list?status=paid', '/item/v2/sku?id=10086'] },
    { name: '[CONTROL] True Ads & Trackers', isAd: true, subs: ['ads', 'adservice', 'analytics', 'telemetry', 'beacon', 'pixel', 'track', 'metrics'], rt: 'script', paths: ['/gampad/ads?iu=/123/top&sz=320x50&correlator=99182', '/i18n/pixel/events.js?sdkid=ABC123', '/v2/collect?tid=G-918273&cid=1122&beacon=1', '/pagead/js/adsbygoogle.js'] }
  ];

  const safeT = model.meta.threshold_safe;
  const balT = model.meta.threshold_balanced;
  const summary = [];
  const worstFPByCat = {};

  for (const cat of categories) {
    let total = 0, safeHit = 0, balHit = 0, maxP = 0;
    const flagged = [];
    for (const comp of topCompanies) {
      for (const sub of cat.subs) {
        const pth = cat.paths[(total) % cat.paths.length];
        const url = `https://${sub}.${comp}${pth}`;
        const p = model.predictProbability({ url, resourceType: cat.rt, isThirdParty: 1 });
        total++;
        if (p > maxP) maxP = p;
        if (p >= safeT) { safeHit++; flagged.push({ p: Number(p.toFixed(4)), url }); }
        if (p >= balT) { balHit++; if (p < safeT) flagged.push({ p: Number(p.toFixed(4)), url }); }
      }
    }
    flagged.sort((a, b) => b.p - a.p);
    worstFPByCat[cat.name] = flagged.slice(0, 8);
    summary.push({
      category: cat.name,
      isAd: cat.isAd,
      total,
      safeHit,
      safePct: Number(((safeHit / total) * 100).toFixed(2)),
      balHit,
      balPct: Number(((balHit / total) * 100).toFixed(2)),
      maxP: Number(maxP.toFixed(4))
    });
  }
  return { summary, worstFPByCat };
}

async function main() {
  await fsp.mkdir(AUDIT_DIR, { recursive: true });
  const replayMode = process.argv.includes('--replay');
  const model = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));
  const safeT = model.meta.threshold_safe;
  const balT = model.meta.threshold_balanced;

  let allReqs, siteSummaries, sitesCount;
  if (replayMode && fs.existsSync(path.join(AUDIT_DIR, 'top500_live_requests.jsonl'))) {
    console.log(`[Part A] Replaying saved live Top-500 requests with ${model.meta.version} (safe=${safeT}, bal=${balT})...`);
    allReqs = fs.readFileSync(path.join(AUDIT_DIR, 'top500_live_requests.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    sitesCount = new Set(allReqs.map((r) => r.site)).size;
    siteSummaries = Array.from({ length: sitesCount }, () => ({ ok: true }));
  } else {
    const teacher = await TeacherRuleEngine.loadFromDir(path.join(ROOT, 'data/rules'));
    const sites = selectLiveTopSites(110);
    sitesCount = sites.length;
    ({ allReqs, siteSummaries } = await crawlLiveTopSites(sites, teacher));
  }

  // Score every live request with v8
  const liveRuleBlocked = [];
  const liveRuleAllowed = [];
  for (const r of allReqs) {
    const p = model.predictProbability({ url: r.url, resourceType: r.rt, isThirdParty: 1 });
    r.v8Prob = Number(p.toFixed(4));
    if (r.ruleBlocked) liveRuleBlocked.push(r);
    else liveRuleAllowed.push(r);
  }

  // Separate live rule-allowed flagged into likely true zero-rule trackers vs likely business FPs!
  const ZERO_RULE_TRACKER_HINT = /(analytics|telemetry|beacon|pixel|track|metrics|collect|gtag|doubleclick|adservice|adsystem|ads\.|adnxs|criteo|taboola|outbrain|pubmatic|rubicon|openx|casalemedia|smartadserver|prebid|bidswitch|sharethrough|3lift|id5|crwdcntrl|demdex|omtrdc|hotjar|clarity|datadog|sentry|newrelic|mixpanel|amplitude|segment|braze|appsflyer|branch\.io|cnzz|umeng|miaozhen|talkingdata|sensorsdata|growingio|gio\.ren|bdstat|hm\.baidu|log\.|stat\.|report|event|rum\b|perf|monitor)/i;

  const liveAllowedSafe = liveRuleAllowed.filter((r) => r.v8Prob >= safeT).sort((a, b) => b.v8Prob - a.v8Prob);
  const liveAllowedBal = liveRuleAllowed.filter((r) => r.v8Prob >= balT).sort((a, b) => b.v8Prob - a.v8Prob);
  const liveSafeLikelyTracker = liveAllowedSafe.filter((r) => ZERO_RULE_TRACKER_HINT.test(r.url));
  const liveSafeSuspectedFP = liveAllowedSafe.filter((r) => !ZERO_RULE_TRACKER_HINT.test(r.url));
  const liveBalLikelyTracker = liveAllowedBal.filter((r) => ZERO_RULE_TRACKER_HINT.test(r.url));
  const liveBalSuspectedFP = liveAllowedBal.filter((r) => !ZERO_RULE_TRACKER_HINT.test(r.url));

  const liveRecallSafe = liveRuleBlocked.length ? liveRuleBlocked.filter((r) => r.v8Prob >= safeT).length / liveRuleBlocked.length : 0;
  const liveRecallBal = liveRuleBlocked.length ? liveRuleBlocked.filter((r) => r.v8Prob >= balT).length / liveRuleBlocked.length : 0;

  // Part B: Top-50 CDNs
  const cdnAudit = runTop50CdnAudit(model, allReqs);

  // Part C: Top-500 Enterprise Subdomains Matrix
  const subAudit = runTop500SubdomainMatrix(model);

  const report = {
    generatedAt: new Date().toISOString(),
    modelVersion: model.meta.version,
    thresholds: { safe: safeT, balanced: balT },
    partA_liveTopSites: {
      sitesAttempted: sitesCount,
      sitesLoadedOk: siteSummaries.filter((s) => s.ok).length,
      totalThirdPartyReqs: allReqs.length,
      ruleBlockedTotal: liveRuleBlocked.length,
      ruleAllowedTotal: liveRuleAllowed.length,
      v8RecallOnRuleBlocked_safe: Number((liveRecallSafe * 100).toFixed(2)),
      v8RecallOnRuleBlocked_bal: Number((liveRecallBal * 100).toFixed(2)),
      ruleAllowedFlaggedSafe: liveAllowedSafe.length,
      ruleAllowedFlaggedSafe_likelyTracker: liveSafeLikelyTracker.length,
      ruleAllowedFlaggedSafe_suspectedFP: liveSafeSuspectedFP.length,
      ruleAllowedFlaggedBal: liveAllowedBal.length,
      ruleAllowedFlaggedBal_likelyTracker: liveBalLikelyTracker.length,
      ruleAllowedFlaggedBal_suspectedFP: liveBalSuspectedFP.length,
      suspectedSafeFPs: liveSafeSuspectedFP.slice(0, 60),
      suspectedBalFPs: liveBalSuspectedFP.slice(0, 80),
      likelyZeroRuleTrackersSafe: liveSafeLikelyTracker.slice(0, 30)
    },
    partB_top50Cdns: {
      totalTested: cdnAudit.totalTested,
      totalSafeFP: cdnAudit.totalSafeFP,
      totalBalFP: cdnAudit.totalBalFP,
      flaggedSamples: cdnAudit.allFlagged.sort((a, b) => b.p - a.p).slice(0, 80),
      perCdn: cdnAudit.perCdn
    },
    partC_top500Subdomains: subAudit
  };

  const outFile = replayMode
    ? `${model.meta.version.split('.')[0]}_top50_cdn_top500_report.json`.replace(/^(\d)/, 'v$1')
    : 'v8_top50_cdn_top500_report.json';
  await fsp.writeFile(path.join(AUDIT_DIR, outFile), JSON.stringify(report, null, 2), 'utf8');
  if (!replayMode) {
    await fsp.writeFile(path.join(AUDIT_DIR, 'top500_live_requests.jsonl'), allReqs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }

  console.log('\n==================== AUDIT SUMMARY ====================');
  console.log('[Part A] Live Top Sites:', JSON.stringify({
    sitesLoadedOk: report.partA_liveTopSites.sitesLoadedOk,
    total3pReqs: report.partA_liveTopSites.totalThirdPartyReqs,
    ruleBlocked: report.partA_liveTopSites.ruleBlockedTotal,
    v8RecallSafePct: report.partA_liveTopSites.v8RecallOnRuleBlocked_safe,
    v8RecallBalPct: report.partA_liveTopSites.v8RecallOnRuleBlocked_bal,
    ruleAllowed: report.partA_liveTopSites.ruleAllowedTotal,
    safeFlagged_total: report.partA_liveTopSites.ruleAllowedFlaggedSafe,
    safeFlagged_zeroRuleTracker: report.partA_liveTopSites.ruleAllowedFlaggedSafe_likelyTracker,
    safeFlagged_suspectedFP: report.partA_liveTopSites.ruleAllowedFlaggedSafe_suspectedFP,
    balFlagged_total: report.partA_liveTopSites.ruleAllowedFlaggedBal,
    balFlagged_zeroRuleTracker: report.partA_liveTopSites.ruleAllowedFlaggedBal_likelyTracker,
    balFlagged_suspectedFP: report.partA_liveTopSites.ruleAllowedFlaggedBal_suspectedFP
  }, null, 2));

  console.log('\n[Part A] Top 25 Suspected Real-World Safe FPs on Live Top Sites:');
  for (const x of liveSafeSuspectedFP.slice(0, 25)) {
    console.log(`  p=${x.v8Prob.toFixed(4)} [${x.rt}] (on ${x.site}) ${x.url.slice(0, 110)}`);
  }

  console.log('\n[Part B] Top-50 CDNs Summary:', {
    totalTested: cdnAudit.totalTested,
    totalSafeFP: cdnAudit.totalSafeFP,
    safeFPPct: ((cdnAudit.totalSafeFP / Math.max(cdnAudit.totalTested, 1)) * 100).toFixed(2) + '%',
    totalBalFP: cdnAudit.totalBalFP,
    balFPPct: ((cdnAudit.totalBalFP / Math.max(cdnAudit.totalTested, 1)) * 100).toFixed(2) + '%'
  });
  const riskyCdns = cdnAudit.perCdn.filter((c) => c.balFP > 0).sort((a, b) => b.balFP - a.balFP);
  console.log(`[Part B] CDNs with ANY Bal/Safe flag (${riskyCdns.length}/50):`);
  for (const c of riskyCdns.slice(0, 20)) {
    console.log(`  #${c.id} ${c.name.padEnd(26)} safeFP=${c.safeFP} balFP=${c.balFP} maxP=${c.maxP} (${c.maxUrl})`);
  }

  console.log('\n[Part C] World Top-500 15-Category Business Subdomains Matrix:');
  for (const s of subAudit.summary) {
    console.log(`  ${s.category.padEnd(32)} total=${String(s.total).padStart(3)} | Safe=${String(s.safeHit).padStart(3)} (${String(s.safePct).padStart(5)}%) | Bal=${String(s.balHit).padStart(3)} (${String(s.balPct).padStart(5)}%) | maxP=${s.maxP.toFixed(4)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
