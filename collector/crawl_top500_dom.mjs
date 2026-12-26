#!/usr/bin/env node
/**
 * Real-World Top-500 & Global/China Enterprise Multi-Viewport DOM Crawler & Audit:
 *   - Visits ~110 live World Top-500 + major CN & Global enterprise portals and business sub-sites
 *     across 3 real viewports:
 *       1) mobile_366 (366x812 — HarmonyOS phone standard)
 *       2) mobile_440 (440x920 — HarmonyOS wide/Mate 90 Pro viewport)
 *       3) desktop    (1440x900)
 *   - Extracts candidate DOM blocks using the EXACT same logic as `packages/core/src/dom_scanner.ts`
 *     (including shallow descendant semantic propagation for compact wrapper containers).
 *   - Cross-checks every DOM element against full-semantics EasyList/AdGuard/uBlock `TeacherRuleEngine`
 *     (domain + global cosmetic selectors + blocked 3P ad URLs + ad disclosure badges).
 *   - Scores every crawled DOM element with the current `models/molly-dom-v1.mollybin` to produce
 *     an exact audit report (`data/audit/v7_top500_dom_audit.json`) and clean training/eval JSONL
 *     (`data/clean_raw/top500_enterprise_dom.jsonl`).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { MollyDomModel } from '../packages/core/dist/index.js';
import { TeacherRuleEngine, extractHost, getEtld1 } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const CLEAN_DIR = path.join(ROOT, 'data/clean_raw');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 10);

const CURATED_ENTERPRISE_SITES = [
  // Search Engines & China Portals (Mobile + Wide + Desktop)
  { url: 'https://m.baidu.com/', vps: ['mobile_366', 'mobile_440'] },
  { url: 'https://www.baidu.com/', vps: ['mobile_366', 'mobile_440', 'desktop'] },
  { url: 'https://www.google.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.bing.com/', vps: ['mobile_366', 'mobile_440', 'desktop'] },
  { url: 'https://www.sogou.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.so.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://duckduckgo.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.yahoo.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://sina.cn/', vps: ['mobile_366', 'mobile_440'] },
  { url: 'https://www.sina.com.cn/', vps: ['desktop'] },
  { url: 'https://m.sohu.com/', vps: ['mobile_366'] },
  { url: 'https://m.163.com/', vps: ['mobile_366'] },
  { url: 'https://www.qq.com/', vps: ['mobile_366', 'desktop'] },
  // China Major Tech, Commerce, Video, Community & Business Subsites
  { url: 'https://www.taobao.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://m.jd.com/', vps: ['mobile_366', 'mobile_440'] },
  { url: 'https://www.jd.com/', vps: ['desktop'] },
  { url: 'https://www.aliyun.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://cloud.tencent.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.huawei.com/cn/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://consumer.huawei.com/cn/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.huaweicloud.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.volcengine.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://m.bilibili.com/', vps: ['mobile_366', 'mobile_440'] },
  { url: 'https://www.bilibili.com/', vps: ['desktop'] },
  { url: 'https://www.zhihu.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://m.weibo.cn/', vps: ['mobile_366', 'mobile_440'] },
  { url: 'https://www.meituan.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.ctrip.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://m.douban.com/', vps: ['mobile_366'] },
  { url: 'https://www.douban.com/', vps: ['desktop'] },
  { url: 'https://www.csdn.net/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://juejin.cn/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.mi.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.smzdm.com/', vps: ['mobile_366'] },
  { url: 'https://www.ithome.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.hupu.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.xiaohongshu.com/explore', vps: ['mobile_366', 'desktop'] },
  // Global Top-500 & Fortune 500 Tech / Cloud / Commerce / Media / Dev Subsites
  { url: 'https://www.apple.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://support.apple.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.microsoft.com/zh-cn/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://learn.microsoft.com/en-us/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://azure.microsoft.com/en-us/', vps: ['desktop'] },
  { url: 'https://www.amazon.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.primevideo.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://github.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://docs.github.com/en', vps: ['mobile_366', 'desktop'] },
  { url: 'https://stackoverflow.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://en.wikipedia.org/wiki/Main_Page', vps: ['mobile_366', 'desktop'] },
  { url: 'https://zh.wikipedia.org/wiki/Wikipedia:%E9%A6%96%E9%A1%B5', vps: ['mobile_366'] },
  { url: 'https://www.reddit.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.youtube.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.netflix.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://open.spotify.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.bbc.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.cnn.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.nytimes.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.theguardian.com/international', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.espn.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.imdb.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://stripe.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://docs.stripe.com/', vps: ['desktop'] },
  { url: 'https://www.shopify.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://vercel.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.cloudflare.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://developers.cloudflare.com/', vps: ['desktop'] },
  { url: 'https://www.figma.com/', vps: ['desktop'] },
  { url: 'https://www.notion.so/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.adobe.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.nvidia.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.oracle.com/', vps: ['desktop'] },
  { url: 'https://www.salesforce.com/', vps: ['desktop'] },
  { url: 'https://www.samsung.com/us/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.paypal.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.booking.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.airbnb.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.ebay.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.walmart.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.roblox.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://vimeo.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.npmjs.com/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://developer.mozilla.org/en-US/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://docs.python.org/3/', vps: ['mobile_366', 'desktop'] },
  { url: 'https://www.rust-lang.org/', vps: ['mobile_366', 'desktop'] }
];

const VIEWPORTS = {
  mobile_366: {
    name: 'mobile',
    tag: 'mobile_366',
    width: 366,
    height: 812,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Phone; OpenHarmony 6.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ArkWeb/6.0.0.46 Mobile'
  },
  mobile_440: {
    name: 'mobile',
    tag: 'mobile_440',
    width: 440,
    height: 920,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Phone; OpenHarmony 6.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ArkWeb/6.0.0.46 Mobile'
  },
  desktop: {
    name: 'desktop',
    tag: 'desktop',
    width: 1440,
    height: 900,
    isMobile: false,
    hasTouch: false,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
  }
};

const INFRA_SKIP_RE = /(akadns|akamaiedge|akamai\.net|akamaized|cloudfront|amazonaws|root-servers|gtld-servers|arpa|googleapis|gstatic|fbcdn|googlevideo|googletagmanager|doubleclick|googlesyndication|google-analytics|appsflyer|adjust\.com|branch\.io|crashlytics|sentry|telemetry|scorecardresearch|quantserve|rubiconproject|pubmatic|adnxs|criteo|taboola|outbrain|fastly|cloudflare\.net|azureedge|msecnd|digicert|letsencrypt|verisign|windowsupdate|msftncsi|icloud\.com|apple-dns|office365|live\.com|bing\.net|cdninstagram|twimg|ytimg|whatsapp\.net|tiktokv\.com|byteoversea|ibytedtos|bdstatic|alicdn|gtimg|qpic|sinaimg|hdslb|zhimg|360buyimg)/i;

function buildTaskList() {
  const tasks = [];
  const seenEtld = new Set();
  for (const item of CURATED_ENTERPRISE_SITES) {
    const etld = getEtld1(extractHost(item.url));
    seenEtld.add(etld);
    for (const vp of item.vps) {
      tasks.push({ url: item.url, vpKey: vp, source: 'curated' });
    }
  }
  // Supplement with ~35 more consumer domains from Tranco Top-550 CSV!
  if (fs.existsSync('/tmp/tranco_top550.csv')) {
    const lines = fs.readFileSync('/tmp/tranco_top550.csv', 'utf8').trim().split('\n');
    let added = 0;
    for (const line of lines) {
      const [, dom] = line.split(',');
      if (!dom) continue;
      const clean = dom.trim().toLowerCase();
      if (!clean.includes('.') || INFRA_SKIP_RE.test(clean)) continue;
      const etld = getEtld1(clean);
      if (seenEtld.has(etld)) continue;
      seenEtld.add(etld);
      tasks.push({ url: `https://${clean}/`, vpKey: added % 2 === 0 ? 'mobile_366' : 'desktop', source: 'tranco' });
      added++;
      if (added >= 35) break;
    }
  }
  return tasks;
}

function extractPageDomCandidates({ domainSelectors, globalSelectors, blockedUrls, pageHost, vpTag }) {
  const titleLower = (document.title || '').toLowerCase();
  if (
    titleLower.includes('just a moment') ||
    titleLower.includes('attention required') ||
    document.querySelector('#cf-challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')
  ) {
    return { skipped: true, records: [] };
  }

  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const blockedUrlSet = new Set(blockedUrls);
  const PROTECTED_TAGS = new Set(['html', 'body', 'head', 'main', 'article', 'nav', 'header', 'footer', 'form', 'script', 'style', 'noscript', 'link', 'meta', 'video']);
  const MULTI_PART_TLDS = new Set(['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw']);
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (MULTI_PART_TLDS.has(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const pageEtld = getEtld(pageHost);
  const safeHost = (raw) => { try { return new URL(raw, location.href).hostname.toLowerCase(); } catch { return ''; } };
  const safeHref = (raw) => { try { return new URL(raw, location.href).href; } catch { return ''; } };

  // Collect elements matched by EasyList/AdGuard/uBlock cosmetic rules
  const cosmeticMatched = new Set();
  const applySelectors = (sels) => {
    for (const sel of sels) {
      if (!sel || sel.length > 180) continue;
      try {
        const nodes = document.querySelectorAll(sel);
        for (let i = 0; i < Math.min(nodes.length, 40); i++) cosmeticMatched.add(nodes[i]);
      } catch { /* ignore unsupported extended CSS */ }
    }
  };
  applySelectors(domainSelectors);
  applySelectors(globalSelectors.slice(0, 600));

  const AD_BADGE_RE = /(?:^|[\s·|•[(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\])）】])/i;
  const BRAND_HERO_RE = /\b(logo|brand|bdlogo|hplogo|doodle|site[-_]?title|navbar[-_]?brand|search[-_]?logo)\b/i;

  const candidates = Array.from(document.querySelectorAll('div, aside, section, iframe, ins, li, figure'));
  const records = [];
  const MAX_PER_PAGE = 95;

  for (let idx = 0; idx < candidates.length && records.length < MAX_PER_PAGE; idx++) {
    const el = candidates[idx];
    const tag = el.tagName.toLowerCase();
    if (PROTECTED_TAGS.has(tag)) continue;
    if (el.querySelector('main, article, nav, header, footer, video')) continue;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 28 || rect.height < 20) continue;
    if (rect.width > vw * 0.99 && rect.height > vh * 0.92) continue;

    let depth = 0;
    let p = el.parentElement;
    while (p && depth < 32) { depth++; p = p.parentElement; }

    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const links = el.querySelectorAll('a[href]');
    const imgs = el.querySelectorAll('img');
    const iframes = el.querySelectorAll('iframe');
    const videos = el.querySelectorAll('video, canvas');

    let crossOriginLinks = 0;
    let hasTargetBlank = 0;
    let hasRelSponsored = 0;
    let hasRelNofollow = 0;
    const linkTokens = [];
    let hasBlocked3pUrl = false;

    const inspectLink = (a) => {
      const href = a.getAttribute('href') || '';
      const full = safeHref(href);
      const h = safeHost(href);
      const is3p = Boolean(h && getEtld(h) !== pageEtld);
      if (is3p) crossOriginLinks++;
      if (is3p && full && blockedUrlSet.has(full)) hasBlocked3pUrl = true;
      if ((a.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
      const rel = (a.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('sponsored')) hasRelSponsored = 1;
      if (rel.includes('nofollow')) hasRelNofollow = 1;
      if (linkTokens.length < 6 && href && !href.startsWith('#') && !href.startsWith('javascript:')) {
        linkTokens.push(full.slice(0, 120));
      }
    };
    if (tag === 'a' && el.getAttribute('href')) inspectLink(el);
    for (let i = 0; i < Math.min(links.length, 25); i++) inspectLink(links[i]);

    let imgArea = 0;
    const imgTokens = [];
    for (let i = 0; i < Math.min(imgs.length, 12); i++) {
      const im = imgs[i];
      const ir = im.getBoundingClientRect();
      imgArea += Math.max(0, ir.width * ir.height);
      const src = im.getAttribute('src') || im.getAttribute('data-src') || '';
      const full = safeHref(src);
      if (imgTokens.length < 4 && src && !src.startsWith('data:')) imgTokens.push(full.slice(0, 120));
      if (full && blockedUrlSet.has(full)) hasBlocked3pUrl = true;
      const alt = (im.getAttribute('alt') || '').trim();
      if (alt && imgTokens.length < 6) imgTokens.push(`alt:${alt.slice(0, 40)}`);
    }

    let crossOriginIframe = 0;
    let hasFullscreenIframe = 0;
    let iframeAllowMedia = 0;
    let iframeMaxW = 0;
    let iframeMaxH = 0;
    const extraIframeAttrs = [];
    const inspectIframe = (fr) => {
      const src = fr.getAttribute('src') || fr.getAttribute('data-src') || '';
      const full = safeHref(src);
      const h = safeHost(src);
      const is3p = Boolean(h && getEtld(h) !== pageEtld);
      if (is3p) crossOriginIframe = 1;
      if (is3p && full && blockedUrlSet.has(full)) hasBlocked3pUrl = true;
      if (linkTokens.length < 6 && src) linkTokens.push(full.slice(0, 120));
      const frRect = fr.getBoundingClientRect();
      if (frRect.width * frRect.height >= iframeMaxW * iframeMaxH) {
        iframeMaxW = Math.round(frRect.width);
        iframeMaxH = Math.round(frRect.height);
      }
      const allow = (fr.getAttribute('allow') || '').toLowerCase();
      if (
        fr.hasAttribute('allowfullscreen') ||
        fr.hasAttribute('webkitallowfullscreen') ||
        fr.hasAttribute('mozallowfullscreen') ||
        /\bfullscreen\b/.test(allow)
      ) {
        hasFullscreenIframe = 1;
        extraIframeAttrs.push('allowfullscreen');
      }
      if (/\b(autoplay|encrypted-media|picture-in-picture|fullscreen)\b/.test(allow)) {
        iframeAllowMedia = 1;
        extraIframeAttrs.push(`allow:${allow.slice(0, 40)}`);
      }
    };
    if (tag === 'iframe') inspectIframe(el);
    for (let i = 0; i < Math.min(iframes.length, 5); i++) inspectIframe(iframes[i]);

    let hasCloseButtonLike = 0;
    const btns = el.querySelectorAll('button, a, span, div, i');
    for (let i = 0; i < Math.min(btns.length, 20); i++) {
      const b = btns[i];
      if (b.children.length > 1) continue;
      const bt = (b.textContent || '').trim();
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      const cls = typeof b.className === 'string' ? b.className.toLowerCase() : '';
      if (
        /^(×|✕|✖|x|关闭|跳过|跳过广告|关闭广告|不感兴趣|close|skip)$/i.test(bt) ||
        aria.includes('close') || aria.includes('关闭') || aria.includes('skip') ||
        cls.includes('close') || cls.includes('dismiss')
      ) {
        const br = b.getBoundingClientRect();
        if (br.width > 0 && br.width <= 90 && br.height > 0 && br.height <= 45) {
          hasCloseButtonLike = 1;
          break;
        }
      }
    }

    const parent = el.parentElement;
    let siblingCount = 0;
    let siblingDissimilarity = 0;
    const myClasses = new Set((typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean));
    if (parent && parent.children.length > 1) {
      siblingCount = parent.children.length - 1;
      let diffSum = 0;
      let compared = 0;
      for (let i = 0; i < Math.min(parent.children.length, 14); i++) {
        const sib = parent.children[i];
        if (sib === el) continue;
        compared++;
        const sibClasses = new Set((typeof sib.className === 'string' ? sib.className : '').trim().split(/\s+/).filter(Boolean));
        let inter = 0;
        for (const c of myClasses) if (sibClasses.has(c)) inter++;
        const union = myClasses.size + sibClasses.size - inter;
        const jaccard = union > 0 ? inter / union : (sib.tagName === el.tagName ? 1 : 0);
        diffSum += 1 - jaccard;
      }
      siblingDissimilarity = compared > 0 ? diffSum / compared : 0;
    }

    // Mirror EXACTLY packages/core/src/dom_scanner.ts attribute extraction + shallow child semantic propagation
    const attrNames = [...extraIframeAttrs];
    let hasDataAdAttr = 0;
    const pushAttrFromEl = (target, prefix) => {
      for (let i = 0; i < target.attributes.length; i++) {
        const a = target.attributes[i];
        const an = a.name.toLowerCase();
        if (
          an.startsWith('data-') ||
          an === 'aria-label' ||
          an === 'role' ||
          an === 'name' ||
          an === 'm-name' ||
          an === 'title' ||
          an === 'allowfullscreen' ||
          an === 'allow'
        ) {
          const keepVal =
            an === 'aria-label' ||
            an === 'role' ||
            an === 'allow' ||
            an === 'm-name' ||
            an === 'title' ||
            an === 'data-module' ||
            an === 'data-component' ||
            an === 'data-testid';
          attrNames.push(keepVal ? `${prefix}${an}:${a.value.slice(0, 48)}` : `${prefix}${an}`);
        }
        if (!prefix && /^data-(ad|google|slot|sponsor|promo|banner|dfp|gpt|bid|native|campaign)/i.test(an)) {
          hasDataAdAttr = 1;
        }
      }
    };
    pushAttrFromEl(el, '');

    if (el.childElementCount >= 1 && el.childElementCount <= 6) {
      const desc = el.querySelectorAll('*');
      if (desc.length <= 12) {
        for (let i = 0; i < Math.min(desc.length, 6); i++) {
          const d = desc[i];
          if (d.id) attrNames.push(`ch_id:${d.id.slice(0, 40)}`);
          if (typeof d.className === 'string' && d.className.trim()) {
            attrNames.push(`ch_cls:${d.className.trim().slice(0, 64)}`);
          }
          pushAttrFromEl(d, 'ch_');
          if (attrNames.length >= 24) break;
        }
      }
    }

    const linkCount = links.length + (tag === 'a' ? 1 : 0);
    const imgCount = imgs.length + (tag === 'img' ? 1 : 0);
    const iframeCount = iframes.length + (tag === 'iframe' ? 1 : 0);
    const position = style.position || 'static';
    const clsStr = typeof el.className === 'string' ? el.className : '';

    // Skip blank structural spacers identically to dom_scanner.ts
    if (
      linkCount === 0 &&
      imgCount === 0 &&
      iframeCount === 0 &&
      rawText.length === 0 &&
      position !== 'fixed' &&
      position !== 'sticky' &&
      !hasDataAdAttr &&
      !el.id &&
      !(clsStr && /ad|banner|sponsor|promo|slot|float|pop|tutu/i.test(clsStr))
    ) {
      if (!style.backgroundImage || style.backgroundImage === 'none') continue;
    }

    const attrsJoined = attrNames.slice(0, 24).join(' ');
    const isBrandLogoLike =
      crossOriginLinks === 0 &&
      iframeCount === 0 &&
      hasDataAdAttr === 0 &&
      BRAND_HERO_RE.test(`${el.id || ''} ${clsStr} ${attrsJoined} ${imgTokens.join(' ')}`);

    let label = 0;
    let labelSource = 'top500_benign';
    if (!isBrandLogoLike) {
      if (cosmeticMatched.has(el)) {
        label = 1;
        labelSource = 'top500_cosmetic_rule';
      } else if (hasBlocked3pUrl && (crossOriginLinks > 0 || crossOriginIframe > 0)) {
        label = 1;
        labelSource = 'top500_network_ad';
      } else if (rawText.length > 0 && rawText.length <= 120 && AD_BADGE_RE.test(rawText) && (crossOriginLinks > 0 || position === 'fixed' || hasCloseButtonLike)) {
        label = 1;
        labelSource = 'top500_ad_badge';
      }
    } else {
      labelSource = 'top500_brand_logo';
    }

    const zRaw = parseInt(style.zIndex || '0', 10);
    records.push({
      label,
      labelSource,
      matchedByRule: label === 1 && labelSource !== 'top500_ad_badge' ? 1 : 0,
      pageUrl: location.href.slice(0, 180),
      pageHost,
      pageEtld1: pageEtld,
      viewportTag: vpTag,
      viewport: vw < 600 ? 'mobile' : 'desktop',
      vw,
      vh,
      tag,
      id: (el.id || '').slice(0, 80),
      className: clsStr.slice(0, 160),
      attrs: attrsJoined,
      links: linkTokens.join(' '),
      imgs: imgTokens.join(' '),
      text: rawText.slice(0, 260),
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      position,
      zIndex: Number.isFinite(zRaw) ? zRaw : 0,
      opacity: parseFloat(style.opacity || '1') || 1,
      hasShadowOrBorder:
        (style.boxShadow && style.boxShadow !== 'none') ||
        (parseFloat(style.borderTopWidth || '0') > 0 && style.borderTopStyle !== 'none') ? 1 : 0,
      depth,
      childCount: el.childElementCount,
      textLen: rawText.length,
      linkCount,
      crossOriginLinks,
      imgCount,
      imgAreaRatio: rect.width * rect.height > 0 ? Math.min(2, imgArea / (rect.width * rect.height)) : 0,
      iframeCount,
      crossOriginIframe,
      hasFullscreenIframe,
      iframeAllowMedia,
      iframeMaxW,
      iframeMaxH,
      hasTargetBlank,
      hasRelSponsored,
      hasRelNofollow,
      hasCloseButtonLike,
      siblingCount,
      siblingDissimilarity,
      hasDataAdAttr,
      hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0
    });
  }
  return { skipped: false, records };
}

async function main() {
  await fsp.mkdir(CLEAN_DIR, { recursive: true });
  await fsp.mkdir(AUDIT_DIR, { recursive: true });

  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const v7Model = new MollyDomModel(fs.readFileSync(path.join(ROOT, 'models/molly-dom-v1.mollybin')));
  const tasks = buildTaskList();
  console.log(`[crawl-top500-dom] Visiting ${tasks.length} Top-500 & Enterprise page-viewports (concurrency=${CONCURRENCY})...`);

  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  const allRecords = [];
  let done = 0;
  let okCount = 0;

  async function runOne(task) {
    const vp = VIEWPORTS[task.vpKey];
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      userAgent: vp.userAgent,
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      ignoreHTTPSErrors: true
    });
    try {
      const page = await ctx.newPage();
      const blockedUrls = [];
      page.on('request', (req) => {
        const u = req.url();
        if (!u.startsWith('http')) return;
        const pageUrl = page.url() && page.url().startsWith('http') ? page.url() : task.url;
        if (teacher.matchNetwork(u, pageUrl, req.resourceType()).blocked) {
          blockedUrls.push(u);
        }
      });
      await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await page.waitForTimeout(2200);
      const finalUrl = page.url();
      const host = extractHost(finalUrl) || extractHost(task.url);
      const cos = teacher.getCosmeticSelectorsForHost(host);
      const res = await page.evaluate(extractPageDomCandidates, {
        domainSelectors: cos.domainSelectors || [],
        globalSelectors: cos.generichide ? [] : (cos.globalSelectors || []),
        blockedUrls,
        pageHost: host,
        vpTag: vp.tag
      });
      if (!res.skipped && res.records.length > 0) {
        okCount++;
        for (const r of res.records) allRecords.push(r);
      }
    } catch {
      // ignore unreachable / geo-blocked sites
    } finally {
      await ctx.close().catch(() => {});
    }
    done++;
    if (done % 25 === 0 || done === tasks.length) {
      console.log(`  [crawl-top500-dom] ${done}/${tasks.length} done | ok=${okCount} | DOM samples=${allRecords.length}`);
    }
  }

  let cursor = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < tasks.length) {
        const i = cursor++;
        await runOne(tasks[i]);
      }
    })
  );
  await browser.close();

  // Save crawled clean JSONL
  const outJsonl = path.join(CLEAN_DIR, 'top500_enterprise_dom.jsonl');
  await fsp.writeFile(outJsonl, allRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // Score every crawled record with current v7 model (BOTH with new attrs AND baseline without ch_ attrs!)
  const safeT = v7Model.meta.threshold_safe;
  const balT = v7Model.meta.threshold_balanced;
  const aggT = Math.max(0.45, balT - 0.12);

  const benign = allRecords.filter((r) => r.label === 0);
  const pos = allRecords.filter((r) => r.label === 1);
  const scoredBenign = benign.map((r) => {
    const pNew = v7Model.predictProbability(r);
    const oldAttrs = (r.attrs || '').split(/\s+/).filter((t) => !t.startsWith('ch_') && !t.startsWith('m-name:')).join(' ');
    const pOld = v7Model.predictProbability({ ...r, attrs: oldAttrs });
    return { ...r, v7ProbOld: Number(pOld.toFixed(4)), v7ProbNew: Number(pNew.toFixed(4)) };
  });

  const fpOldSafe = scoredBenign.filter((r) => r.v7ProbOld >= safeT);
  const fpOldBal = scoredBenign.filter((r) => r.v7ProbOld >= balT);
  const fpOldAgg = scoredBenign.filter((r) => r.v7ProbOld >= aggT);
  const fpNewBal = scoredBenign.filter((r) => r.v7ProbNew >= balT);

  const posRecSafe = pos.length ? pos.filter((r) => v7Model.predictProbability(r) >= safeT).length / pos.length : 0;
  const posRecBal = pos.length ? pos.filter((r) => v7Model.predictProbability(r) >= balT).length / pos.length : 0;

  const topFPs = [...fpOldAgg].sort((a, b) => b.v7ProbOld - a.v7ProbOld).slice(0, 60).map((r) => ({
    site: r.pageHost,
    vp: r.viewportTag,
    v7Old: r.v7ProbOld,
    v7NewAttrs: r.v7ProbNew,
    tag: r.tag,
    id: r.id,
    cls: r.className.slice(0, 50),
    w: r.w,
    h: r.h,
    text: r.text.slice(0, 40),
    src: r.labelSource,
    imgs: r.imgs.slice(0, 70)
  }));

  const audit = {
    generatedAt: new Date().toISOString(),
    modelVersion: v7Model.meta.version,
    thresholds: { safe: safeT, balanced: balT, aggressive: aggT },
    pagesOk: okCount,
    totalDomSamples: allRecords.length,
    benignTotal: benign.length,
    posTotal: pos.length,
    v7BaselineOldAttrs: {
      safeFP: fpOldSafe.length,
      safeFPR: Number(((fpOldSafe.length / Math.max(benign.length, 1)) * 100).toFixed(2)),
      balFP: fpOldBal.length,
      balFPR: Number(((fpOldBal.length / Math.max(benign.length, 1)) * 100).toFixed(2)),
      aggFP: fpOldAgg.length,
      aggFPR: Number(((fpOldAgg.length / Math.max(benign.length, 1)) * 100).toFixed(2))
    },
    v7WithShallowAttrs: {
      balFP: fpNewBal.length,
      balFPR: Number(((fpNewBal.length / Math.max(benign.length, 1)) * 100).toFixed(2))
    },
    v7RecallOnCrawledAds: {
      safePct: Number((posRecSafe * 100).toFixed(2)),
      balPct: Number((posRecBal * 100).toFixed(2))
    },
    topBenignFPs: topFPs
  };

  await fsp.writeFile(path.join(AUDIT_DIR, 'v7_top500_dom_audit.json'), JSON.stringify(audit, null, 2), 'utf8');
  console.log('\n=== v7 TOP-500 & ENTERPRISE DOM AUDIT SUMMARY ===');
  console.log(JSON.stringify({ ...audit, topBenignFPs: topFPs.slice(0, 20) }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
