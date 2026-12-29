#!/usr/bin/env node
/**
 * Stage 2 Scalable Mobile Hijack / Clickjack / Popunder / WebSocket Corpus Crawler (2,000+ sites).
 *
 * Key engineering features:
 *   - Reads verified live vertical seeds from data/audit/mobile_vertical_2000_seeds.json
 *   - Streams results to JSONL (data/audit/mobile_vertical_2000_hijacks.jsonl) with automatic resume
 *   - Spoofs mobile navigator.platform ('Linux armv8l' / 'iPhone') + maxTouchPoints=5 so
 *     mobile-only ad alliances (`!/^Mac|Win/.test(navigator.platform)`) fire faithfully
 *   - Vertical-aware interaction for movie_tv, anime, novel, and manga sites:
 *     dismiss notice modal -> scroll 80px -> tap primary item/chapter/play -> visit inner page ->
 *     tap player/reader center + bottom trap zone (y=760)
 *   - Captures BOTH hijack positives (popups, main-frame redirects, 3P WS, high-port/1P obf scripts,
 *     global touch/click listeners, transparent/full-screen/custom-tag/after-body/tiled overlays)
 *     AND benign mobile samples (for zero-regression v13 training!)
 *   - Recycles Chromium every 150 sites + blocks media/font streams + strict 28s per-site timeout
 *
 * Usage:
 *   node collector/crawl_2000_mobile_hijacks.mjs [--limit 2200] [--concurrency 12]
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { MollyNetModel } from '../packages/core/dist/index.js';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

process.on('uncaughtException', (err) => {
  if (err && (err.code === 'UND_ERR_SOCKET' || err.code === 'ECONNRESET' || /socket|closed|Target closed|Session closed/i.test(String(err.message)))) return;
  console.error('[crawl2000] Non-fatal uncaughtException:', err?.message || err);
});
process.on('unhandledRejection', () => {});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const RULES_DIR = path.join(ROOT, 'data/rules');
const SEEDS_PATH = path.join(AUDIT_DIR, 'mobile_vertical_2000_seeds.json');
const OUT_JSONL = path.join(AUDIT_DIR, 'mobile_vertical_2000_hijacks.jsonl');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const UA_PROFILES = {
  android_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  },
  iphone_mobile: {
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    platform: 'iPhone'
  },
  huawei_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 12; ALN-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 Mobile Safari/537.36 HuaweiBrowser/15.0.2.301',
    platform: 'Linux armv8l'
  }
};
const UA_CYCLE = ['android_mobile', 'iphone_mobile', 'huawei_mobile', 'android_mobile'];

function getUrlPort(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.port ? Number(u.port) : 0;
  } catch {
    return 0;
  }
}

/** Pre-execution forensic instrumentation injected into main frame and ALL iframes. */
function forensicInitScript(platformValue) {
  if (window.__mollyForensic) return;
  try {
    Object.defineProperty(navigator, 'platform', { get: () => platformValue, configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
  } catch {}

  const log = {
    frameUrl: '',
    isMain: false,
    windowOpens: [],
    syntheticClicks: [],
    formSubmits: [],
    webSockets: [],
    globalListeners: []
  };
  try {
    log.frameUrl = location.href;
    log.isMain = window.top === window;
  } catch {}

  const shortStack = () => {
    try {
      return (new Error().stack || '').split('\n').slice(2, 6).map((l) => l.trim()).join(' | ').slice(0, 320);
    } catch { return ''; }
  };

  const origOpen = window.open;
  try {
    window.open = function (url, target, features) {
      if (log.windowOpens.length < 15) {
        log.windowOpens.push({
          url: String(url || '').slice(0, 260),
          target: String(target || '').slice(0, 30),
          frameUrl: location.href.slice(0, 140),
          stack: shortStack()
        });
      }
      return origOpen.apply(this, arguments);
    };
  } catch {}

  const origAClick = HTMLAnchorElement.prototype.click;
  try {
    HTMLAnchorElement.prototype.click = function () {
      if (log.syntheticClicks.length < 15) {
        log.syntheticClicks.push({
          href: String(this.href || this.getAttribute('href') || '').slice(0, 260),
          target: String(this.target || '').slice(0, 30),
          isConnected: Boolean(this.isConnected),
          frameUrl: location.href.slice(0, 140),
          stack: shortStack()
        });
      }
      return origAClick.apply(this, arguments);
    };
  } catch {}

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    try {
      window.WebSocket = function (url, protocols) {
        if (log.webSockets.length < 15) {
          log.webSockets.push({
            url: String(url || '').slice(0, 240),
            frameUrl: location.href.slice(0, 140),
            stack: shortStack()
          });
        }
        return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      };
      window.WebSocket.prototype = OrigWS.prototype;
      window.WebSocket.CONNECTING = OrigWS.CONNECTING;
      window.WebSocket.OPEN = OrigWS.OPEN;
      window.WebSocket.CLOSING = OrigWS.CLOSING;
      window.WebSocket.CLOSED = OrigWS.CLOSED;
    } catch {}
  }

  const WATCH_EV = new Set(['click', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']);
  const origAddEL = EventTarget.prototype.addEventListener;
  try {
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (WATCH_EV.has(String(type).toLowerCase()) && listener) {
        const isGlobal =
          this === window ||
          this === document ||
          this === document.documentElement ||
          this === document.body;
        if (isGlobal && log.globalListeners.length < 30) {
          let fnStr = '';
          try { fnStr = String(listener).replace(/\s+/g, ' ').slice(0, 260); } catch {}
          const suspicious = /(window\.open|location\.href|top\.location|location\.assign|location\.replace|createElement\(['"]a['"]\)|_blank|popunder|clickunder|hiheight|gougou|is_not|target=1|e\.open\(|t\.open\(|afu\.php|atob\(|fromCharCode)/i.test(fnStr);
          if (suspicious) {
            log.globalListeners.push({
              target: this === window ? 'window' : this === document ? 'document' : (this.tagName || 'el'),
              type: String(type),
              capture: typeof options === 'boolean' ? options : Boolean(options && options.capture),
              fnSnippet: fnStr,
              frameUrl: location.href.slice(0, 140),
              stack: shortStack()
            });
          }
        }
      }
      return origAddEL.apply(this, arguments);
    };
  } catch {}

  window.__mollyForensic = log;
}

/** Scans frame for clickjack overlays, after-body traps, random custom tags, tiled banners & benign anchors. */
function scanFrameOverlaysAndSamples(pageEtld) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const STANDARD_TAGS = new Set([
    'html', 'head', 'body', 'div', 'span', 'a', 'img', 'p', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
    'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'iframe', 'video', 'audio', 'canvas', 'svg', 'path', 'g', 'rect', 'circle', 'polygon', 'line', 'polyline',
    'style', 'script', 'noscript', 'link', 'meta', 'title', 'form', 'input', 'button', 'label', 'select', 'option',
    'textarea', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'br', 'hr', 'b', 'i', 'em', 'strong', 'small', 'ins',
    'figure', 'figcaption', 'source', 'picture', 'pre', 'code', 'blockquote', 'center', 'font', 'marquee', 'dialog',
    'template', 'slot', 'time', 'mark', 'abbr', 'sub', 'sup', 'u', 's', 'del'
  ]);
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp'].includes(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const safeHost = (u) => { try { return new URL(u, location.href).hostname.toLowerCase(); } catch { return ''; } };
  const safeHref = (u) => { try { return new URL(u, location.href).href; } catch { return ''; } };

  const overlays = [];
  let fixedLowOpacityTiles = 0;
  let fixedMaxZElements = 0;
  let afterBodyElements = 0;
  let customTagFixedElements = 0;

  // 1. After-</body> elements (direct children of <html> other than head/body)
  const htmlChildren = Array.from(document.documentElement ? document.documentElement.children : []);
  for (const hc of htmlChildren) {
    const t = hc.tagName.toLowerCase();
    if (t !== 'head' && t !== 'body' && t !== 'script' && t !== 'style' && t !== 'link') {
      afterBodyElements++;
      const cs = getComputedStyle(hc);
      const r = hc.getBoundingClientRect();
      if (r.width >= 10 && r.height >= 10 && overlays.length < 18) {
        overlays.push({
          frameUrl: location.href.slice(0, 120),
          isMain: window.top === window,
          tag: t,
          id: (hc.id || '').slice(0, 40),
          cls: (typeof hc.className === 'string' ? hc.className : '').slice(0, 50),
          pos: cs.position,
          z: parseInt(cs.zIndex || '0', 10) || 0,
          op: Number(parseFloat(cs.opacity || '1').toFixed(3)),
          w: Math.round(r.width), h: Math.round(r.height),
          x: Math.round(r.left), y: Math.round(r.top),
          vw, vh,
          href: '',
          is3pHref: false,
          isAfterBody: true,
          isCustomRandomTag: !STANDARD_TAGS.has(t) && !t.includes('-'),
          reason: 'after_body_sibling_trap',
          domScannerWouldSkip: (parseFloat(cs.opacity || '1') < 0.05) || (r.width < 28) || (r.width > vw * 0.99 && r.height > vh * 0.92) || (!STANDARD_TAGS.has(t))
        });
      }
    }
  }

  // 2. Scan DOM nodes for clickjack overlays, custom tags, tiled banners, blanket links
  const all = document.querySelectorAll('*');
  for (let i = 0; i < Math.min(all.length, 1100); i++) {
    const el = all[i];
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'head' || tag === 'body' || tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link' || tag === 'path' || tag === 'svg') continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) continue;
    const pos = cs.position;
    if (pos !== 'fixed' && pos !== 'absolute') continue;

    const z = parseInt(cs.zIndex || '0', 10) || 0;
    const op = parseFloat(cs.opacity || '1');
    const bg = cs.backgroundColor || '';
    const bgImg = cs.backgroundImage || 'none';
    const isTransparentBg = (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') && bgImg === 'none';
    const isCustomRandomTag = !STANDARD_TAGS.has(tag) && !tag.includes('-');
    const isCustomWebComp = !STANDARD_TAGS.has(tag) && tag.includes('-');
    const isTiledMicro = (pos === 'fixed') && (r.width <= vw * 0.16 && r.height <= 60) && (op <= 0.05 || z >= 100000 || bgImg.startsWith('url("data:image'));
    if (isTiledMicro && op <= 0.05) fixedLowOpacityTiles++;
    if (pos === 'fixed' && z >= 2000000000) fixedMaxZElements++;
    if (isCustomRandomTag) customTagFixedElements++;

    const href = tag === 'a' ? (el.getAttribute('href') || '') : (el.querySelector('a[href]')?.getAttribute('href') || '');
    const fullHref = href ? safeHref(href) : '';
    const hrefHost = href ? safeHost(href) : '';
    const is3pHref = Boolean(hrefHost && getEtld(hrefHost) !== pageEtld);
    const hasOnclick = Boolean(el.getAttribute('onclick') || el.onclick);
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const isLargeFixedOrAbs = r.width >= vw * 0.5 && r.height >= vh * 0.25;

    const reasons = [];
    if (isCustomRandomTag && (z >= 100 || isLargeFixedOrAbs || is3pHref)) reasons.push('custom_random_tag_overlay');
    if (isCustomWebComp && (is3pHref || (isLargeFixedOrAbs && isTransparentBg))) reasons.push('custom_redirect_layer');
    if (op < 0.08 && (z >= 50 || isLargeFixedOrAbs || is3pHref || hasOnclick)) reasons.push('near_zero_opacity_overlay');
    if (isTransparentBg && text.length === 0 && !el.querySelector('img, svg, video, input, button') && (z >= 99999 || (isLargeFixedOrAbs && (tag === 'a' || is3pHref || hasOnclick)))) reasons.push('transparent_high_z_trap');
    if (tag === 'a' && is3pHref && (r.width >= vw * 0.45 && r.height >= 80)) reasons.push('blanket_external_link');
    if (pos === 'fixed' && z >= 2000000000 && bgImg.startsWith('url("data:image') && r.width <= vw * 0.2) reasons.push('tiled_base64_banner_shard');

    if (reasons.length > 0 && overlays.length < 18) {
      overlays.push({
        frameUrl: location.href.slice(0, 120),
        isMain: window.top === window,
        tag,
        id: (el.id || '').slice(0, 40),
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 50),
        pos, z, op: Number(op.toFixed(3)),
        w: Math.round(r.width), h: Math.round(r.height),
        x: Math.round(r.left), y: Math.round(r.top),
        vw, vh,
        href: fullHref.slice(0, 150),
        is3pHref,
        isAfterBody: false,
        isCustomRandomTag,
        reason: reasons.join('+'),
        domScannerWouldSkip: (op < 0.05) || (r.width < 28 || r.height < 20) || (r.width > vw * 0.99 && r.height > vh * 0.92) || !['div', 'aside', 'section', 'iframe', 'ins', 'li', 'figure'].includes(tag)
      });
    }
  }
  return {
    overlays,
    counters: { fixedLowOpacityTiles, fixedMaxZElements, afterBodyElements, customTagFixedElements }
  };
}

function dismissSiteAnnouncementModal() {
  const selectors = ['.notice_btn', '.notice_close', '#notice_close', '.popup-close', '.modal-close', '.announcement-close', '.btn-close-notice'];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) { try { el.click(); } catch {} }
  }
  const modalEls = document.querySelectorAll('#mask, .notice_box, .notice_mask, .site-notice');
  for (const el of modalEls) {
    const cs = getComputedStyle(el);
    if (cs.display !== 'none' && (cs.position === 'fixed' || cs.position === 'absolute')) {
      const txt = (el.innerText || '').trim();
      if (el.id === 'mask' || /公告|通知|收藏|发布页|备用域名/.test(txt)) el.style.display = 'none';
    }
  }
}

function pickVerticalTargetLinks(pageEtld, vertical) {
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp'].includes(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const BAD_RE = /(login|register|signup|search|javascript:|mailto:|#|logout|privacy|terms|dmca)/i;
  const PLAY_OR_CHAPTER_RE =
    vertical === 'novel'
      ? /(\/chapter|\/read|\/book\/\d+\/\d+|\/\d+\/\d+\.html|\/txt\/|\/xs\/)/i
      : vertical === 'manga'
        ? /(\/chapter|\/comic|\/manga|\/manhua|\/read|\/\d+\/\d+\.html)/i
        : /(\/p\/|vodplay|\/play\/|\/play-|\/watch\/|\/video\/|-\d+-\d+\.html|episode)/i;
  const DETAIL_RE =
    vertical === 'novel'
      ? /(\/book\/|\/novel\/|\/xs\/|\/shu\/|\/\d+_\d+\/|\/\d+\/$)/i
      : vertical === 'manga'
        ? /(\/comic\/|\/manga\/|\/manhua\/|\/mh\/|\/book\/)/i
        : /(\/v\/|voddetail|\/detail\/|\/show\/|\/movie\/|\/anime\/|\/drama\/|\/tv\/|\/film\/)/i;
  const TEXT_RE =
    vertical === 'novel'
      ? /^(第?\d{1,4}[章回节]|开始阅读|立即阅读|下一章|Chapter\s?\d+)/i
      : vertical === 'manga'
        ? /^(第?\d{1,4}[话回卷]|开始阅读|下一话|Ch\.?\s?\d+)/i
        : /^(第?\d{1,3}[集话期]?|上一集|下一集|EP\s?\d+|HD|正片|立即播放|播放|\d{1,3})$/i;

  const anchors = Array.from(document.querySelectorAll('a[href]'));
  let bestInner = null;
  let bestAction = null;
  for (let i = 0; i < Math.min(anchors.length, 300); i++) {
    const a = anchors[i];
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD_RE.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http') || getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/') continue;
    const r = a.getBoundingClientRect();
    const visible = r.width >= 20 && r.height >= 16 && r.top >= 40 && r.top < 780;
    const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
    if (PLAY_OR_CHAPTER_RE.test(u.pathname + u.search) || TEXT_RE.test(txt)) {
      const score = (PLAY_OR_CHAPTER_RE.test(u.pathname) ? 8 : 0) + (TEXT_RE.test(txt) ? 6 : 0) + (visible ? 3 : 0);
      if (!bestAction || score > bestAction.score) bestAction = { href: u.href, score, x: r.left + r.width / 2, y: r.top + r.height / 2, visible };
    }
    if (DETAIL_RE.test(u.pathname) || (a.querySelector('img') && /\d{2,}/.test(u.pathname))) {
      const score = (DETAIL_RE.test(u.pathname) ? 6 : 0) + (a.querySelector('img') ? 4 : 0) + (visible ? 3 : 0);
      if (!bestInner || score > bestInner.score) bestInner = { href: u.href, score, x: r.left + r.width / 2, y: r.top + r.height / 2, visible };
    }
  }
  let playerBox = null;
  if (vertical === 'movie_tv' || vertical === 'anime') {
    const els = Array.from(document.querySelectorAll('iframe, video, .MacPlayer, #playleft, .player, .p_box, .video-box, [id*="play"], [class*="player"]'));
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width >= 220 && r.height >= 130 && r.height <= window.innerHeight * 0.85 && r.top >= 0 && r.top < 700) {
        playerBox = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        break;
      }
    }
  }
  return { bestInner, bestAction, playerBox };
}

async function collectAllFrameForensics(page, pageEtld) {
  const frameLogs = [];
  const allOverlays = [];
  const totalCounters = { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 };
  for (const fr of page.frames()) {
    try {
      const fl = await fr.evaluate(() => window.__mollyForensic || null);
      if (fl) frameLogs.push(fl);
      const ovRes = await fr.evaluate(scanFrameOverlaysAndSamples, pageEtld);
      if (ovRes && Array.isArray(ovRes.overlays)) {
        allOverlays.push(...ovRes.overlays);
        for (const k of Object.keys(totalCounters)) totalCounters[k] += ovRes.counters?.[k] || 0;
      }
    } catch {}
  }
  return { frameLogs, allOverlays, totalCounters };
}

async function probeOneSite(browser, seed, uaName, netModel, teacher) {
  const profile = UA_PROFILES[uaName];
  const siteUrl = seed.url;
  const siteEtld = seed.etld || getEtld1(extractHost(siteUrl));

  const rec = {
    url: siteUrl,
    etld: siteEtld,
    vertical: seed.vertical,
    region: seed.region,
    uaName,
    ok: false,
    innerVisited: false,
    popups: [],
    redirects: [],
    webSockets: [],
    scripts3p: [],
    suspiciousScripts: [],
    overlays: [],
    overlayCounters: { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 },
    listeners: [],
    windowOpens: [],
    syntheticClicks: [],
    hijackTaps: []
  };

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: profile.ua,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true
  });

  const seenScripts = new Set();
  const seenPopups = new Set();
  const seenRedirects = new Set();
  let curStage = 'home';

  try {
    // Block heavy video/audio streams & fonts to keep RAM & bandwidth tiny across 2,000 sites
    await ctx.route('**/*', (route) => {
      const rt = route.request().resourceType();
      if (rt === 'media' || rt === 'font') return route.abort();
      return route.continue();
    });
    await ctx.addInitScript(forensicInitScript, profile.platform);

    const page = await ctx.newPage();

    ctx.on('page', async (newPage) => {
      if (newPage === page) return;
      try {
        await newPage.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(() => {});
        await newPage.waitForTimeout(450).catch(() => {});
        const pUrl = newPage.url();
        const pHost = extractHost(pUrl);
        const pEtld = getEtld1(pHost);
        const isCrossOrigin = Boolean(pEtld && pEtld !== siteEtld);
        if (pUrl && pUrl !== 'about:blank' && isCrossOrigin && !seenPopups.has(pUrl) && rec.popups.length < 10) {
          seenPopups.add(pUrl);
          rec.popups.push({
            url: pUrl.slice(0, 240),
            host: pHost,
            etld: pEtld,
            port: getUrlPort(pUrl),
            stage: curStage,
            v12NetProb: Number(netModel.predictProbability({ url: pUrl, resourceType: 'sub_frame', isThirdParty: 1 }).toFixed(4)),
            ruleBlocked: teacher.matchNetwork(pUrl, siteUrl, 'sub_frame').blocked
          });
        }
        await newPage.close().catch(() => {});
      } catch {}
    });

    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('http')) return;
      const rt = req.resourceType();
      if (rt === 'script' && !seenScripts.has(u)) {
        seenScripts.add(u);
        const is3p = isThirdPartyRequest(u, page.url() || siteUrl);
        if (is3p && rec.scripts3p.length < 30) {
          const ruleRes = teacher.matchNetwork(u, page.url() || siteUrl, 'script');
          rec.scripts3p.push({
            url: u.slice(0, 220),
            host: extractHost(u),
            port: getUrlPort(u),
            v12NetProb: Number(netModel.predictProbability({ url: u, resourceType: 'script', isThirdParty: 1 }).toFixed(4)),
            ruleBlocked: ruleRes.blocked
          });
        }
      }
    });

    page.on('response', async (res) => {
      if (rec.suspiciousScripts.length >= 10) return;
      const u = res.url();
      if (!u.startsWith('http')) return;
      if (res.request().resourceType() !== 'script') return;
      const is3p = isThirdPartyRequest(u, page.url() || siteUrl);
      const port = getUrlPort(u);
      const isObf1P = !is3p && (/\/[A-Z0-9]{7,}\.js/i.test(u) || /\/(ad|gg|tj|lm|pop|jump|stat)[0-9a-z_-]*\.js/i.test(u));
      const isSuspUrl = port > 0 && port !== 80 && port !== 443 || /\/sc\/\d+|\/d\/\d+|\/api\/[sr]\//i.test(u);
      if (!is3p && !isObf1P) return;
      try {
        const txt = await res.text();
        if (txt.length < 180 || txt.length > 220000) return;
        const hasHijackSig = /(gougou|hiheight|compel_click|false_clo|touchstart[\s\S]{0,180}(location|open)|touchend[\s\S]{0,180}(location|open)|window\.open\(|insertAdjacentHTML[\s\S]{0,180}opacity:\s*0\.0|new WebSocket\(|z-index:\s*214748364|popunder|clickunder|!\s*\/\^Mac\|Win\/|!\s*\/\^Win\|Mac\/)/i.test(txt);
        if (hasHijackSig || isSuspUrl) {
          const ruleRes = teacher.matchNetwork(u, page.url() || siteUrl, 'script');
          rec.suspiciousScripts.push({
            url: u.slice(0, 220),
            host: extractHost(u),
            port,
            is3p,
            isObf1P,
            hasHijackSig,
            len: txt.length,
            v12NetProb: Number(netModel.predictProbability({ url: u, resourceType: 'script', isThirdParty: is3p ? 1 : 0 }).toFixed(4)),
            ruleBlocked: ruleRes.blocked,
            head: txt.replace(/\s+/g, ' ').slice(0, 180)
          });
        }
      } catch {}
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      const navUrl = frame.url();
      if (!navUrl.startsWith('http')) return;
      const navHost = extractHost(navUrl);
      const navEtld = getEtld1(navHost);
      if (navEtld && navEtld !== siteEtld && !navUrl.includes('cloudflare') && !seenRedirects.has(navUrl) && rec.redirects.length < 10) {
        seenRedirects.add(navUrl);
        rec.redirects.push({
          url: navUrl.slice(0, 240),
          host: navHost,
          etld: navEtld,
          port: getUrlPort(navUrl),
          stage: curStage,
          v12NetProb: Number(netModel.predictProbability({ url: navUrl, resourceType: 'sub_frame', isThirdParty: 1 }).toFixed(4)),
          ruleBlocked: teacher.matchNetwork(navUrl, siteUrl, 'sub_frame').blocked
        });
      }
    });

    const tapCheck = async (stage, x, y) => {
      curStage = stage;
      const pBefore = rec.popups.length;
      const rBefore = rec.redirects.length;
      const topEl = await page.evaluate(([tx, ty]) => {
        const el = document.elementFromPoint(tx, ty);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { tag: el.tagName.toLowerCase(), cls: (typeof el.className === 'string' ? el.className : '').slice(0, 40), pos: cs.position, z: cs.zIndex, op: cs.opacity };
      }, [x, y]).catch(() => null);
      try { await page.touchscreen.tap(x, y); } catch { await page.mouse.click(x, y).catch(() => {}); }
      await page.waitForTimeout(1150);
      if (rec.popups.length > pBefore || rec.redirects.length > rBefore) {
        rec.hijackTaps.push({
          stage,
          xy: [Math.round(x), Math.round(y)],
          topEl,
          newPopups: rec.popups.length - pBefore,
          newRedirects: rec.redirects.length - rBefore
        });
      }
    };

    // 1. Load landing page
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 11000 });
    await page.waitForTimeout(2100);
    await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 80)).catch(() => {});
    await page.waitForTimeout(450);
    rec.ok = true;

    const snap1 = await collectAllFrameForensics(page, siteEtld);
    const links1 = await page.evaluate(pickVerticalTargetLinks, siteEtld, seed.vertical).catch(() => ({}));

    // Tap primary item/card/chapter on homepage
    if (links1.bestAction && links1.bestAction.visible) {
      await tapCheck('home_tap_action', links1.bestAction.x, links1.bestAction.y);
    } else if (links1.bestInner && links1.bestInner.visible) {
      await tapCheck('home_tap_card', links1.bestInner.x, links1.bestInner.y);
    } else {
      await tapCheck('home_tap_center', 195, 360);
    }

    // 2. Ensure we visit an inner play / chapter page if available
    const targetInner = links1.bestAction?.href || links1.bestInner?.href;
    if (targetInner && (getEtld1(extractHost(page.url())) !== siteEtld || page.url() === siteUrl)) {
      curStage = 'inner_goto';
      await page.goto(targetInner, { waitUntil: 'domcontentloaded', timeout: 9500 }).catch(() => {});
      await page.waitForTimeout(1900);
      await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
      await page.evaluate(() => window.scrollTo(0, 80)).catch(() => {});
      await page.waitForTimeout(350);
    }

    let snap2 = { frameLogs: [], allOverlays: [], totalCounters: { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 } };
    if (getEtld1(extractHost(page.url())) === siteEtld && page.url() !== siteUrl) {
      rec.innerVisited = true;
      snap2 = await collectAllFrameForensics(page, siteEtld);
      const links2 = await page.evaluate(pickVerticalTargetLinks, siteEtld, seed.vertical).catch(() => ({}));
      if (links2.playerBox) {
        await tapCheck('inner_tap_player', links2.playerBox.x, links2.playerBox.y);
      } else if (links2.bestAction && links2.bestAction.visible) {
        await tapCheck('inner_tap_action', links2.bestAction.x, links2.bestAction.y);
      }
      if (getEtld1(extractHost(page.url())) === siteEtld) {
        await tapCheck('inner_tap_bottom_zone', 195, 760);
      }
    } else if (getEtld1(extractHost(page.url())) === siteEtld) {
      // Still on home -> test bottom trap zone!
      await tapCheck('home_tap_bottom_zone', 195, 760);
    }

    const snap3 = await collectAllFrameForensics(page, siteEtld);

    // Merge deduplicated overlays & frame logs
    const seenOv = new Set();
    for (const ov of [...snap1.allOverlays, ...snap2.allOverlays, ...snap3.allOverlays]) {
      const k = `${ov.tag}|${ov.reason}|${ov.w}x${ov.h}|${ov.z}`;
      if (!seenOv.has(k) && rec.overlays.length < 18) {
        seenOv.add(k);
        rec.overlays.push(ov);
      }
    }
    for (const k of Object.keys(rec.overlayCounters)) {
      rec.overlayCounters[k] = Math.max(snap1.totalCounters[k] || 0, snap2.totalCounters[k] || 0, snap3.totalCounters[k] || 0);
    }
    const seenWS = new Set(), seenGL = new Set(), seenWO = new Set(), seenSC = new Set();
    for (const fl of [...snap1.frameLogs, ...snap2.frameLogs, ...snap3.frameLogs]) {
      for (const w of fl.webSockets || []) {
        if (seenWS.has(w.url)) continue;
        seenWS.add(w.url);
        const httpLike = w.url.replace(/^wss?:/i, 'https:');
        const is3p = isThirdPartyRequest(httpLike, siteUrl);
        if (is3p) {
          rec.webSockets.push({
            url: w.url,
            host: extractHost(httpLike),
            port: getUrlPort(httpLike),
            v12NetProb: Number(netModel.predictProbability({ url: httpLike, resourceType: 'xhr', isThirdParty: 1 }).toFixed(4)),
            stack: w.stack
          });
        }
      }
      for (const l of fl.globalListeners || []) {
        const k = l.target + l.type + l.fnSnippet.slice(0, 50);
        if (!seenGL.has(k) && rec.listeners.length < 12) { seenGL.add(k); rec.listeners.push(l); }
      }
      for (const wo of fl.windowOpens || []) {
        const k = wo.url + wo.stack.slice(0, 40);
        if (!seenWO.has(k) && rec.windowOpens.length < 10) { seenWO.add(k); rec.windowOpens.push(wo); }
      }
      for (const sc of fl.syntheticClicks || []) {
        const k = sc.href + sc.stack.slice(0, 40);
        if (!seenSC.has(k) && rec.syntheticClicks.length < 10) { seenSC.add(k); rec.syntheticClicks.push(sc); }
      }
    }
  } catch (e) {
    rec.err = String(e.message || e).slice(0, 90);
  } finally {
    await ctx.close().catch(() => {});
  }
  return rec;
}

async function probeWithTimeout(browser, seed, uaName, netModel, teacher, timeoutMs = 28000) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({
        url: seed.url,
        etld: seed.etld,
        vertical: seed.vertical,
        region: seed.region,
        uaName,
        ok: false,
        err: 'site_hard_timeout',
        popups: [], redirects: [], webSockets: [], scripts3p: [], suspiciousScripts: [],
        overlays: [], overlayCounters: { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 },
        listeners: [], windowOpens: [], syntheticClicks: [], hijackTaps: []
      });
    }, timeoutMs);
  });
  const res = await Promise.race([probeOneSite(browser, seed, uaName, netModel, teacher), timeoutPromise]);
  clearTimeout(timer);
  return res;
}

function hasAnyHijack(r) {
  return (
    (r.popups && r.popups.length > 0) ||
    (r.redirects && r.redirects.length > 0) ||
    (r.webSockets && r.webSockets.length > 0) ||
    (r.overlays && r.overlays.length > 0) ||
    (r.listeners && r.listeners.length > 0) ||
    (r.windowOpens && r.windowOpens.length > 0) ||
    (r.suspiciousScripts && r.suspiciousScripts.some((s) => s.hasHijackSig))
  );
}

async function main() {
  const limitIdx = process.argv.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(process.argv[limitIdx + 1]) : 2400;
  const concIdx = process.argv.indexOf('--concurrency');
  const concurrency = concIdx >= 0 ? Number(process.argv[concIdx + 1]) : 12;

  const seedFile = JSON.parse(fs.readFileSync(SEEDS_PATH, 'utf8'));
  const allSeeds = (seedFile.sites || []).slice(0, limit);

  // Resume support: skip already crawled eTLD+1s in OUT_JSONL
  const doneEtlds = new Set();
  if (fs.existsSync(OUT_JSONL)) {
    const lines = fs.readFileSync(OUT_JSONL, 'utf8').split('\n').filter(Boolean);
    for (const l of lines) {
      try { const j = JSON.parse(l); if (j.etld) doneEtlds.add(j.etld); } catch {}
    }
  }
  const todo = allSeeds.filter((s) => !doneEtlds.has(s.etld));
  console.log(`[crawl2000] Total target=${allSeeds.length} | alreadyDone=${doneEtlds.size} | remaining=${todo.length} | concurrency=${concurrency}`);
  if (todo.length === 0) {
    console.log('[crawl2000] All target seeds already crawled!');
    return;
  }

  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const netModel = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));
  const outStream = fs.createWriteStream(OUT_JSONL, { flags: 'a' });

  const BATCH_SIZE = 150;
  let processed = 0;
  let okCount = 0;
  let hijackCount = 0;
  const t0 = Date.now();

  for (let bStart = 0; bStart < todo.length; bStart += BATCH_SIZE) {
    const batch = todo.slice(bStart, bStart + BATCH_SIZE);
    const browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--disable-popup-blocking', '--disable-gpu', '--disable-dev-shm-usage']
    });

    let cursor = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < batch.length) {
          const idx = cursor++;
          const seed = batch[idx];
          const uaName = UA_CYCLE[(bStart + idx) % UA_CYCLE.length];
          const rec = await probeWithTimeout(browser, seed, uaName, netModel, teacher, 28000);
          outStream.write(JSON.stringify(rec) + '\n');
          processed++;
          if (rec.ok) okCount++;
          if (hasAnyHijack(rec)) hijackCount++;
          if (processed % 50 === 0 || processed === todo.length) {
            const elapsedMin = (Date.now() - t0) / 60000;
            const rate = processed / Math.max(0.01, elapsedMin);
            const etaMin = ((todo.length - processed) / Math.max(1, rate)).toFixed(1);
            console.log(
              `  [crawl2000] ${doneEtlds.size + processed}/${allSeeds.length} | ok=${okCount}/${processed} (${(okCount / processed * 100).toFixed(1)}%) | hijackSites=${hijackCount} (${(hijackCount / Math.max(1, okCount) * 100).toFixed(1)}%) | ${rate.toFixed(0)} sites/min | ETA ${etaMin}m`
            );
          }
        }
      })
    );

    await browser.close().catch(() => {});
  }

  await new Promise((resolve) => outStream.end(resolve));
  console.log(`\n[crawl2000] COMPLETE! Processed=${processed}, ok=${okCount}, hijackSites=${hijackCount} -> ${OUT_JSONL}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
