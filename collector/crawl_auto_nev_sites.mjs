#!/usr/bin/env node
/**
 * Global Fortune-500 Automotive + China Top-100 NEV & Auto Ecosystem Dual Collector (DOM + Network):
 *   - Visits ~135 real automotive OEM, NEV brand, battery/charging/smart-driving & auto media websites
 *     across Mobile (366x812, 440x920) and Desktop (1440x900) viewports.
 *   - Captures BOTH:
 *       1) DOM observations (`data/clean_raw/auto_nev_dom.jsonl`) using exact `dom_scanner.ts` logic
 *          (shallow child semantic propagation, Logo/Hero/Canvas/3D Configurator/Model Cards/Booking Forms).
 *       2) Third-party Network requests (`data/clean_raw/auto_nev_net.jsonl`) including JS/GSAP/Three.js,
 *          CSS, CDN images, hero MP4/WebM videos, 3D GLB/GLTF models, dealer/spec APIs, and real ads/trackers.
 *   - Audits current v10 DOM + v9 Net models on all crawled auto/NEV samples (`data/audit/auto_nev_baseline_audit.json`).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { MollyDomModel, MollyNetModel } from '../packages/core/dist/index.js';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const CLEAN_DIR = path.join(ROOT, 'data/clean_raw');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 12);

// Fortune Global 500 Automotive OEMs & Tier-1 Suppliers (40 sites)
const GLOBAL_500_AUTO = [
  'https://www.toyota.com/',
  'https://global.toyota/en/',
  'https://www.vw.com/',
  'https://www.volkswagen-group.com/en',
  'https://www.mercedes-benz.com/en/',
  'https://www.mercedes-benz.com.cn/',
  'https://www.bmw.com/en/index.html',
  'https://www.bmw.com.cn/',
  'https://www.audi.com/en.html',
  'https://www.porsche.com/',
  'https://www.ford.com/',
  'https://www.gm.com/',
  'https://www.chevrolet.com/',
  'https://www.cadillac.com/',
  'https://www.stellantis.com/en',
  'https://www.jeep.com/',
  'https://www.honda.com/',
  'https://global.honda/',
  'https://www.hyundai.com/worldwide/en',
  'https://www.kia.com/',
  'https://www.nissan-global.com/EN/',
  'https://www.renaultgroup.com/en/',
  'https://www.volvocars.com/',
  'https://www.lexus.com/',
  'https://www.subaru.com/',
  'https://www.mazda.com/',
  'https://www.globalsuzuki.com/',
  'https://www.tesla.com/',
  'https://www.tesla.cn/',
  'https://rivian.com/',
  'https://lucidmotors.com/',
  'https://www.ferrari.com/',
  'https://www.lamborghini.com/en-en',
  'https://www.landrover.com/',
  'https://www.bosch.com/',
  'https://www.continental.com/en/',
  'https://www.zf.com/',
  'https://www.denso.com/global/en/',
  'https://www.magna.com/',
  'https://www.michelin.com/en/'
];

// China Top-100 NEV OEMs, Sub-Brands, Battery/Charging/Smart-Driving & Auto Portals (~95 sites)
const CHINA_TOP100_NEV = [
  // Core NEV OEMs & Sub-brands
  'https://www.bydauto.com.cn/',
  'https://www.byd.com/cn',
  'https://www.tengshiauto.com/',
  'https://www.fangchengbao.com/',
  'https://www.yangwangauto.com/',
  'https://www.lixiang.com/',
  'https://www.nio.cn/',
  'https://www.onvo.cn/',
  'https://www.xiaopeng.com/',
  'https://www.xiaomiev.com/',
  'https://hima.auto/',
  'https://aito.auto/',
  'https://www.avatr.com/',
  'https://www.deepal.com.cn/',
  'https://www.changan.com.cn/',
  'https://www.zeekrlife.com/',
  'https://www.lynkco.com.cn/',
  'https://www.geely.com/',
  'https://www.polestar.cn/',
  'https://www.lotuscars.com.cn/',
  'https://www.aion.com.cn/',
  'https://www.hyptec.com/',
  'https://www.gacmotor.com/',
  'https://www.gac.com.cn/',
  'https://www.immotors.com/',
  'https://www.saicmotor.com/',
  'https://www.roewe.com.cn/',
  'https://www.saicmg.com/',
  'https://www.voyah.com.cn/',
  'https://www.m-hero.com/',
  'https://www.dfmc.com.cn/',
  'https://www.arcfox.com.cn/',
  'https://www.baicgroup.com.cn/',
  'https://www.leapmotor.com/',
  'https://www.chery.cn/',
  'https://www.exeedcars.com/',
  'https://www.jetour.com.cn/',
  'https://www.gwm.com.cn/',
  'https://www.haval.com.cn/',
  'https://www.wey.com/',
  'https://www.tanksuv.com/',
  'https://www.oraev.com/',
  'https://www.faw.com.cn/',
  'https://hongqi.faw.com.cn/',
  'https://www.sgmw.com.cn/',
  'https://www.jac.com.cn/',
  'https://www.jmc.com.cn/',
  'https://www.seres.cn/',
  'https://www.skyworthauto.com/',
  'https://www.roxmotor.com/',
  'https://www.yutong.com/',
  'https://www.king-long.com.cn/',
  'https://www.foton.com.cn/',
  'https://www.kaiyiauto.com/',
  'https://www.hozonauto.com/',
  'https://www.livanauto.com/',
  // Battery, Charging, Smart Driving, Chips & Tier-1 NEV Ecosystem
  'https://www.catl.com/',
  'https://www.evebattery.com/',
  'https://www.gotion.com.cn/',
  'https://www.svolt.cn/',
  'https://www.sunwoda.com/',
  'https://www.calb-tech.com/',
  'https://www.chinarept.com/',
  'https://www.teld.cn/',
  'https://www.starcharge.com/',
  'https://digitalpower.huawei.com/cn/',
  'https://www.horizon.auto/',
  'https://www.bst.ai/',
  'https://www.hesaitech.com/',
  'https://www.robosense.cn/',
  'https://www.momenta.cn/',
  'https://www.pony.ai/',
  'https://www.weride.ai/',
  'https://www.ecarxgroup.com/',
  'https://www.desaysv.com/',
  'https://www.foryougroup.com/',
  'https://www.joyson.cn/',
  'https://www.inovance.com/',
  'https://www.sanhuagroup.com/',
  'https://www.tuopu.com/',
  'https://www.fuyaogroup.com/',
  'https://www.apollo.baidu.com/',
  'https://www.ebanma.com/',
  // Major China Auto Portals & NEV Media (real car listings + real auto ads!)
  'https://www.dongchedi.com/',
  'https://www.autohome.com.cn/',
  'https://m.autohome.com.cn/',
  'https://www.yiche.com/',
  'https://m.yiche.com/',
  'https://www.pcauto.com.cn/',
  'https://www.xcar.com.cn/',
  'https://www.12365auto.com/',
  'https://auto.gasgoo.com/',
  'https://www.d1ev.com/'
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

function buildTasks() {
  const tasks = [];
  const topPriority = new Set([
    'bydauto.com.cn', 'byd.com', 'lixiang.com', 'nio.cn', 'xiaopeng.com', 'xiaomiev.com',
    'hima.auto', 'aito.auto', 'zeekrlife.com', 'geely.com', 'aion.com.cn', 'leapmotor.com',
    'tesla.com', 'tesla.cn', 'toyota.com', 'bmw.com.cn', 'mercedes-benz.com.cn', 'vw.com',
    'porsche.com', 'ford.com', 'dongchedi.com', 'autohome.com.cn', 'yiche.com', 'catl.com'
  ]);
  const all = [
    ...GLOBAL_500_AUTO.map((u) => ({ url: u, group: 'global500_auto' })),
    ...CHINA_TOP100_NEV.map((u) => ({ url: u, group: 'cn_top100_nev' }))
  ];
  for (let i = 0; i < all.length; i++) {
    const item = all[i];
    const etld = getEtld1(extractHost(item.url));
    if (topPriority.has(etld)) {
      tasks.push({ ...item, vpKey: 'mobile_366' });
      tasks.push({ ...item, vpKey: 'desktop' });
    } else {
      tasks.push({ ...item, vpKey: i % 3 === 0 ? 'mobile_440' : (i % 2 === 0 ? 'mobile_366' : 'desktop') });
    }
  }
  return tasks;
}

function extractAutoPageDom({ domainSelectors, globalSelectors, blockedUrls, pageHost, vpTag, group }) {
  const titleLower = (document.title || '').toLowerCase();
  if (
    titleLower.includes('just a moment') ||
    titleLower.includes('attention required') ||
    titleLower.includes('access denied') ||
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

  const cosmeticMatched = new Set();
  const applySelectors = (sels) => {
    for (const sel of sels) {
      if (!sel || sel.length > 180) continue;
      try {
        const nodes = document.querySelectorAll(sel);
        for (let i = 0; i < Math.min(nodes.length, 40); i++) cosmeticMatched.add(nodes[i]);
      } catch { /* ignore */ }
    }
  };
  applySelectors(domainSelectors);
  applySelectors(globalSelectors.slice(0, 600));

  const AD_BADGE_RE = /(?:^|[\s·|•[(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\])）】])/i;
  const BRAND_HERO_RE = /\b(logo|brand|navbar[-_]?brand|header[-_]?logo|site[-_]?logo|car[-_]?logo|vehicle|configurator|test[-_]?drive|swiper|hero|kv)\b/i;

  const candidates = Array.from(document.querySelectorAll('div, aside, section, iframe, ins, li, figure'));
  const records = [];
  const MAX_PER_PAGE = 90;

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

    // Exact dom_scanner.ts attribute extraction + shallow child semantic propagation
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
    const isBrandLogoOrShowcase =
      crossOriginLinks === 0 &&
      iframeCount === 0 &&
      hasDataAdAttr === 0 &&
      BRAND_HERO_RE.test(`${el.id || ''} ${clsStr} ${attrsJoined} ${imgTokens.join(' ')}`);

    let label = 0;
    let labelSource = `${group}_benign`;
    if (!isBrandLogoOrShowcase) {
      if (cosmeticMatched.has(el)) {
        label = 1;
        labelSource = `${group}_cosmetic_ad`;
      } else if (hasBlocked3pUrl && (crossOriginLinks > 0 || crossOriginIframe > 0)) {
        label = 1;
        labelSource = `${group}_network_ad`;
      } else if (rawText.length > 0 && rawText.length <= 120 && AD_BADGE_RE.test(rawText) && (crossOriginLinks > 0 || position === 'fixed' || hasCloseButtonLike)) {
        label = 1;
        labelSource = `${group}_ad_badge`;
      }
    } else {
      labelSource = `${group}_brand_hero`;
    }

    const zRaw = parseInt(style.zIndex || '0', 10);
    records.push({
      label,
      labelSource,
      matchedByRule: label === 1 && !labelSource.endsWith('_ad_badge') ? 1 : 0,
      autoGroup: group,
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
  const domModel = new MollyDomModel(fs.readFileSync(path.join(ROOT, 'models/molly-dom-v1.mollybin')));
  const netModel = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));
  const tasks = buildTasks();

  console.log(`[crawl-auto-nev] Visiting ${tasks.length} Global-500 Auto & China Top-100 NEV page-viewports (concurrency=${CONCURRENCY})...`);

  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  const domRecords = [];
  const netRecords = [];
  const netSeenGlobal = new Set();
  const siteStats = [];
  let done = 0;
  let okPages = 0;

  async function runOne(task) {
    const vp = VIEWPORTS[task.vpKey];
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      userAgent: vp.userAgent,
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      ignoreHTTPSErrors: true
    });
    const pageBlockedUrls = [];
    let pageNetCount = 0;
    try {
      const page = await ctx.newPage();
      page.on('request', (req) => {
        const u = req.url();
        if (!u.startsWith('http')) return;
        const rt = req.resourceType();
        const pageUrl = page.url() && page.url().startsWith('http') ? page.url() : task.url;
        const is3p = isThirdPartyRequest(u, pageUrl);
        if (!is3p) return;
        const ruleRes = teacher.matchNetwork(u, pageUrl, rt);
        if (ruleRes.blocked) pageBlockedUrls.push(u);
        if (rt === 'document') return; // Subresource net shield only
        const reqHost = extractHost(u);
        const reqEtld = getEtld1(reqHost);
        const key = `${u.slice(0, 320)}|${rt}`;
        if (!netSeenGlobal.has(key)) {
          netSeenGlobal.add(key);
          pageNetCount++;
          netRecords.push({
            url: u.slice(0, 420),
            resourceType: rt,
            isThirdParty: 1,
            label: ruleRes.blocked ? 1 : 0,
            matchedByRule: ruleRes.blocked ? 1 : 0,
            labelSource: ruleRes.blocked ? `auto_rule:${ruleRes.reason.slice(0, 48)}` : `${task.group}_net_benign`,
            reqHost,
            reqEtld1: reqEtld,
            pageHost: extractHost(pageUrl),
            pageEtld1: getEtld1(extractHost(pageUrl)),
            autoGroup: task.group
          });
        }
      });

      await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForTimeout(2400);
      const finalUrl = page.url();
      const host = extractHost(finalUrl) || extractHost(task.url);
      const cos = teacher.getCosmeticSelectorsForHost(host);
      const res = await page.evaluate(extractAutoPageDom, {
        domainSelectors: cos.domainSelectors || [],
        globalSelectors: cos.generichide ? [] : (cos.globalSelectors || []),
        blockedUrls: pageBlockedUrls,
        pageHost: host,
        vpTag: vp.tag,
        group: task.group
      });
      if (!res.skipped && res.records.length > 0) {
        okPages++;
        for (const r of res.records) domRecords.push(r);
        siteStats.push({ url: task.url, host, group: task.group, vp: vp.tag, dom: res.records.length, net: pageNetCount, ok: true });
      } else {
        siteStats.push({ url: task.url, host, group: task.group, vp: vp.tag, dom: 0, net: pageNetCount, ok: false });
      }
    } catch (e) {
      siteStats.push({ url: task.url, group: task.group, vp: vp.tag, ok: false, err: String(e.message).slice(0, 60) });
    } finally {
      await ctx.close().catch(() => {});
    }
    done++;
    if (done % 25 === 0 || done === tasks.length) {
      console.log(`  [crawl-auto-nev] ${done}/${tasks.length} done | ok=${okPages} | DOM=${domRecords.length} | 3P Net=${netRecords.length}`);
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

  // Save raw DOM & Net JSONL
  await fsp.writeFile(path.join(CLEAN_DIR, 'auto_nev_dom.jsonl'), domRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  await fsp.writeFile(path.join(CLEAN_DIR, 'auto_nev_net.jsonl'), netRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // Baseline Audit: current v10 DOM + v9 Net on crawled Auto/NEV samples
  const dSafe = domModel.meta.threshold_safe;
  const dBal = domModel.meta.threshold_balanced;
  const dAgg = Math.max(0.45, dBal - 0.12);

  const domBenign = domRecords.filter((r) => r.label === 0).map((r) => ({ r, p: domModel.predictProbability(r) }));
  const domPos = domRecords.filter((r) => r.label === 1).map((r) => ({ r, p: domModel.predictProbability(r) }));
  const domSafeFP = domBenign.filter((x) => x.p >= dSafe);
  const domBalFP = domBenign.filter((x) => x.p >= dBal);
  const domAggFP = domBenign.filter((x) => x.p >= dAgg);

  const nSafe = netModel.meta.threshold_safe;
  const nBal = netModel.meta.threshold_balanced;
  const netBenign = netRecords.filter((r) => r.label === 0).map((r) => ({ r, p: netModel.predictProbability({ url: r.url, resourceType: r.resourceType, isThirdParty: 1 }) }));
  const netPos = netRecords.filter((r) => r.label === 1).map((r) => ({ r, p: netModel.predictProbability({ url: r.url, resourceType: r.resourceType, isThirdParty: 1 }) }));
  const netSafeFP = netBenign.filter((x) => x.p >= nSafe);
  const netBalFP = netBenign.filter((x) => x.p >= nBal);

  const audit = {
    generatedAt: new Date().toISOString(),
    models: { dom: domModel.meta.version, net: netModel.meta.version },
    pagesAttempted: tasks.length,
    pagesOk: okPages,
    uniqueHostsOk: new Set(siteStats.filter((s) => s.ok).map((s) => s.host)).size,
    domSummary: {
      total: domRecords.length,
      benign: domBenign.length,
      ads: domPos.length,
      safeFP: domSafeFP.length,
      safeFPR: Number(((domSafeFP.length / Math.max(domBenign.length, 1)) * 100).toFixed(2)),
      balFP: domBalFP.length,
      balFPR: Number(((domBalFP.length / Math.max(domBenign.length, 1)) * 100).toFixed(2)),
      aggFP: domAggFP.length,
      aggFPR: Number(((domAggFP.length / Math.max(domBenign.length, 1)) * 100).toFixed(2)),
      adRecallSafe: Number(((domPos.filter((x) => x.p >= dSafe).length / Math.max(domPos.length, 1)) * 100).toFixed(2)),
      adRecallBal: Number(((domPos.filter((x) => x.p >= dBal).length / Math.max(domPos.length, 1)) * 100).toFixed(2))
    },
    netSummary: {
      total: netRecords.length,
      benign: netBenign.length,
      ads: netPos.length,
      safeFP: netSafeFP.length,
      safeFPR: Number(((netSafeFP.length / Math.max(netBenign.length, 1)) * 100).toFixed(2)),
      balFP: netBalFP.length,
      balFPR: Number(((netBalFP.length / Math.max(netBenign.length, 1)) * 100).toFixed(2)),
      adRecallSafe: Number(((netPos.filter((x) => x.p >= nSafe).length / Math.max(netPos.length, 1)) * 100).toFixed(2)),
      adRecallBal: Number(((netPos.filter((x) => x.p >= nBal).length / Math.max(netPos.length, 1)) * 100).toFixed(2))
    },
    topDomFPs: [...domAggFP].sort((a, b) => b.p - a.p).slice(0, 50).map(({ r, p }) => ({
      p: Number(p.toFixed(4)), site: r.pageHost, vp: r.viewportTag, tag: r.tag,
      id: r.id, cls: r.className.slice(0, 40), w: r.w, h: r.h, pos: r.position,
      ifr: r.iframeCount, img: r.imgCount, txt: r.text.slice(0, 36), attrs: r.attrs.slice(0, 60)
    })),
    topNetFPs: [...netBalFP].sort((a, b) => b.p - a.p).slice(0, 50).map(({ r, p }) => ({
      p: Number(p.toFixed(4)), site: r.pageHost, rt: r.resourceType, host: r.reqHost, url: r.url.slice(0, 130)
    }))
  };

  await fsp.writeFile(path.join(AUDIT_DIR, 'auto_nev_baseline_audit.json'), JSON.stringify(audit, null, 2), 'utf8');
  console.log('\n=== AUTO & NEV BASELINE AUDIT (v10 DOM + v9 Net) ===');
  console.log(JSON.stringify({
    pagesOk: audit.pagesOk,
    uniqueHostsOk: audit.uniqueHostsOk,
    domSummary: audit.domSummary,
    netSummary: audit.netSummary,
    topDomFPs_15: audit.topDomFPs.slice(0, 15),
    topNetFPs_15: audit.topNetFPs.slice(0, 15)
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
