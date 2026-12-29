#!/usr/bin/env node
/**
 * Mobile Click-Hijack, Popunder, Transparent-Overlay, WebSocket & Hidden-Redirect Forensic Probe (v2):
 *   - Runs real mobile touch emulation (390x844, isMobile=true, hasTouch=true) WITH spoofed
 *     `navigator.platform` ('Linux armv8l' / 'iPhone') so mobile-only ad alliances that gate on
 *     `!/^Mac|Win/.test(navigator.platform)` actually activate!
 *   - Injects pre-execution instrumentation into MAIN frame AND ALL IFRAMES (`addInitScript`):
 *       1) `window.open` + stack trace
 *       2) Programmatic `HTMLAnchorElement.prototype.click()` + `form.submit()`
 *       3) `window.WebSocket` (catches `wss://` stealth ad payload loaders!)
 *       4) Global `click`/`touchstart`/`touchend`/`mousedown`/`pointerdown` listeners on window/document/body
 *       5) Invisible/transparent/high-z-index/custom-tag/after-body/tiled clickjack overlay scanner
 *       6) `document.elementsFromPoint(x, y)` before every tap
 *   - Auto-dismisses first-visit announcement modals, scrolls down (`scrollY >= 60`) to arm
 *     scroll-gated traps (`scrollTop >= 10`), then taps card -> episode -> player -> bottom zone -> episode!
 *
 * Usage:
 *   node collector/probe_mobile_hijacks.mjs --dm84-only
 *   node collector/probe_mobile_hijacks.mjs --limit 60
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
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const RULES_DIR = path.join(ROOT, 'data/rules');
const MOVIE_SITES_PATH = path.join(__dirname, 'movie_sites.json');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const UA_PROFILES = {
  harmony_mobile: {
    ua: 'Mozilla/5.0 (Phone; OpenHarmony 6.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ArkWeb/6.0.0.46 Mobile',
    platform: 'Linux armv8l'
  },
  android_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  },
  huawei_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 12; ALN-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 Mobile Safari/537.36 HuaweiBrowser/15.0.2.301',
    platform: 'Linux armv8l'
  },
  iphone_mobile: {
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    platform: 'iPhone'
  }
};

const ANIME_AND_MOVIE_SEEDS = [
  'https://dm84.top/',
  'https://www.dm84.net/',
  'https://www.agedm.org/',
  'https://www.yhdmz.org/',
  'https://www.girigirilove.com/',
  'https://www.mandao.tv/',
  'https://www.cycdm01.top/',
  'https://www.mxdm.xyz/',
  'https://www.yhdmp.net/',
  'https://www.dm233.me/',
  'https://www.ntdm9.com/',
  'https://www.qimiqimi.net/',
  'https://www.bimibimi.cc/',
  'https://www.olevod.com/',
  'https://www.iyf.tv/',
  'https://www.dbkk.cc/',
  'https://www.juchangtv.cc/',
  'https://www.kkys14.com/',
  'https://tv.lxyy.club/',
  'https://www.kankanya.me/',
  'https://www.kanmovie.com/',
  'https://4k01.pianku.online/',
  'https://haopianwang.com/',
  'https://dhvideo.cc/',
  'https://zhuiju.me/',
  'https://www.libvio.cc/',
  'https://www.nfyingshi.com/',
  'https://www.czzy77.com/',
  'https://www.ddys.pro/',
  'https://www.gaze.run/'
];

/** Injected BEFORE any page script runs, in main frame AND every iframe. */
function buildForensicInitScript(spoofPlatform) {
  return (platformValue) => {
    if (window.__mollyForensic) return;
    // CRITICAL: spoof mobile navigator.platform so `!/^Mac|Win/.test(navigator.platform)` ad alliances trigger!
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
        return (new Error().stack || '').split('\n').slice(2, 7).map((l) => l.trim()).join(' | ').slice(0, 420);
      } catch { return ''; }
    };

    // 1. Hook window.open
    const origOpen = window.open;
    try {
      window.open = function (url, target, features) {
        log.windowOpens.push({
          ts: Date.now(),
          url: String(url || '').slice(0, 300),
          target: String(target || ''),
          features: String(features || '').slice(0, 80),
          frameUrl: location.href.slice(0, 180),
          stack: shortStack()
        });
        return origOpen.apply(this, arguments);
      };
    } catch {}

    // 2. Hook programmatic HTMLAnchorElement.prototype.click
    const origAClick = HTMLAnchorElement.prototype.click;
    try {
      HTMLAnchorElement.prototype.click = function () {
        log.syntheticClicks.push({
          ts: Date.now(),
          href: String(this.href || this.getAttribute('href') || '').slice(0, 300),
          target: String(this.target || ''),
          isConnected: Boolean(this.isConnected),
          id: this.id || '',
          cls: typeof this.className === 'string' ? this.className.slice(0, 80) : '',
          frameUrl: location.href.slice(0, 180),
          stack: shortStack()
        });
        return origAClick.apply(this, arguments);
      };
    } catch {}

    // 3. Hook HTMLFormElement.prototype.submit
    const origFormSubmit = HTMLFormElement.prototype.submit;
    try {
      HTMLFormElement.prototype.submit = function () {
        log.formSubmits.push({
          ts: Date.now(),
          action: String(this.action || '').slice(0, 300),
          target: String(this.target || ''),
          frameUrl: location.href.slice(0, 180),
          stack: shortStack()
        });
        return origFormSubmit.apply(this, arguments);
      };
    } catch {}

    // 4. Hook WebSocket (catches wss:// stealth ad payload loaders like gglm/y41gqns!)
    const OrigWS = window.WebSocket;
    if (OrigWS) {
      try {
        window.WebSocket = function (url, protocols) {
          log.webSockets.push({
            ts: Date.now(),
            url: String(url || '').slice(0, 260),
            frameUrl: location.href.slice(0, 180),
            stack: shortStack()
          });
          return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
        };
        window.WebSocket.prototype = OrigWS.prototype;
        window.WebSocket.CONNECTING = OrigWS.CONNECTING;
        window.WebSocket.OPEN = OrigWS.OPEN;
        window.WebSocket.CLOSING = OrigWS.CLOSING;
        window.WebSocket.CLOSED = OrigWS.CLOSED;
      } catch {}
    }

    // 5. Hook global click/touch/pointer addEventListener on window / document / html / body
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
          if (isGlobal && log.globalListeners.length < 50) {
            let fnStr = '';
            try { fnStr = String(listener).replace(/\s+/g, ' ').slice(0, 300); } catch {}
            const suspicious = /(window\.open|location\.href|top\.location|location\.assign|location\.replace|createElement\(['"]a['"]\)|_blank|pop|jump|redirect|atob|fromCharCode|eval\(|setAttribute\(['"]href|hiheight|gougou|is_not|target=1|e\.open\(|t\.open\()/i.test(fnStr);
            log.globalListeners.push({
              ts: Date.now(),
              target: this === window ? 'window' : this === document ? 'document' : (this.tagName || 'el'),
              type: String(type),
              capture: typeof options === 'boolean' ? options : Boolean(options && options.capture),
              suspicious,
              fnSnippet: fnStr,
              frameUrl: location.href.slice(0, 180),
              stack: shortStack()
            });
          }
        }
        return origAddEL.apply(this, arguments);
      };
    } catch {}

    window.__mollyForensic = log;
  };
}

/** Scans the current frame DOM for invisible/transparent/custom-tag/after-body/tiled clickjack overlays. */
function scanFrameOverlays(pageEtld) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const STANDARD_TAGS = new Set([
    'html', 'head', 'body', 'div', 'span', 'a', 'img', 'p', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
    'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'iframe', 'video', 'audio', 'canvas', 'svg', 'path', 'g', 'rect', 'circle', 'style', 'script', 'noscript',
    'link', 'meta', 'title', 'form', 'input', 'button', 'label', 'select', 'option', 'textarea',
    'table', 'thead', 'tbody', 'tr', 'td', 'th', 'br', 'hr', 'b', 'i', 'em', 'strong', 'small', 'ins',
    'figure', 'figcaption', 'source', 'picture', 'pre', 'code', 'blockquote', 'center', 'font', 'marquee'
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

  // Check elements outside <body> (e.g., `document.body.insertAdjacentElement("afterend", div)`!)
  const htmlChildren = Array.from(document.documentElement ? document.documentElement.children : []);
  for (const hc of htmlChildren) {
    const t = hc.tagName.toLowerCase();
    if (t !== 'head' && t !== 'body') {
      afterBodyElements++;
      const cs = getComputedStyle(hc);
      const r = hc.getBoundingClientRect();
      if (overlays.length < 30) {
        overlays.push({
          frameUrl: location.href.slice(0, 150),
          isMain: window.top === window,
          tag: t,
          id: (hc.id || '').slice(0, 50),
          cls: (typeof hc.className === 'string' ? hc.className : '').slice(0, 60),
          pos: cs.position,
          z: parseInt(cs.zIndex || '0', 10) || 0,
          op: Number(parseFloat(cs.opacity || '1').toFixed(3)),
          w: Math.round(r.width), h: Math.round(r.height),
          x: Math.round(r.left), y: Math.round(r.top),
          vw, vh,
          reason: 'after_body_sibling_trap',
          domScannerWouldSkip: (parseFloat(cs.opacity || '1') < 0.05) || (r.width < 40) || (r.width > vw * 0.99 && r.height > vh * 0.92)
        });
      }
    }
  }

  const all = document.querySelectorAll('*');
  for (let i = 0; i < Math.min(all.length, 1500); i++) {
    const el = all[i];
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'head' || tag === 'body' || tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link') continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) continue;
    const pos = cs.position;
    const z = parseInt(cs.zIndex || '0', 10) || 0;
    const op = parseFloat(cs.opacity || '1');
    const bg = cs.backgroundColor || '';
    const bgImg = cs.backgroundImage || 'none';
    const isTransparentBg = (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') && bgImg === 'none';
    const isCustomTag = !STANDARD_TAGS.has(tag) && !tag.includes('-');
    const isTiledMicroFixed = (pos === 'fixed') && (r.width <= vw * 0.16 && r.height <= 60) && (op <= 0.05 || z >= 100000 || bgImg.startsWith('url("data:image'));
    if (isTiledMicroFixed && op <= 0.05) fixedLowOpacityTiles++;
    if (pos === 'fixed' && z >= 2000000000) fixedMaxZElements++;
    if (isCustomTag && (pos === 'fixed' || pos === 'absolute')) customTagFixedElements++;

    const href = tag === 'a' ? (el.getAttribute('href') || '') : (el.querySelector('a[href]')?.getAttribute('href') || '');
    const fullHref = href ? safeHref(href) : '';
    const hrefHost = href ? safeHost(href) : '';
    const is3pHref = Boolean(hrefHost && getEtld(hrefHost) !== pageEtld);
    const hasOnclick = Boolean(el.getAttribute('onclick') || el.onclick);
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const isFullOrLargeFixed = (pos === 'fixed' || pos === 'absolute') && (r.width >= vw * 0.5 && r.height >= vh * 0.25);

    const reasons = [];
    if (isCustomTag && (pos === 'fixed' || pos === 'absolute') && (z >= 100 || isFullOrLargeFixed)) reasons.push('custom_random_tag_overlay');
    if ((pos === 'fixed' || pos === 'absolute') && op < 0.08 && (z >= 50 || isFullOrLargeFixed || is3pHref || hasOnclick)) reasons.push('near_zero_opacity_overlay');
    if ((pos === 'fixed' || pos === 'absolute') && isTransparentBg && text.length === 0 && !el.querySelector('img, svg, video, input, button') && (z >= 99999 || (isFullOrLargeFixed && (tag === 'a' || is3pHref || hasOnclick)))) reasons.push('transparent_high_z_trap');
    if (tag === 'a' && is3pHref && (r.width >= vw * 0.5 && r.height >= 100) && (pos === 'fixed' || pos === 'absolute' || z >= 10 || op < 0.2)) reasons.push('blanket_external_link');
    if (pos === 'fixed' && z >= 2000000000 && bgImg.startsWith('url("data:image') && r.width <= vw * 0.2) reasons.push('tiled_base64_banner_shard');

    if (reasons.length > 0 && overlays.length < 25) {
      overlays.push({
        frameUrl: location.href.slice(0, 150),
        isMain: window.top === window,
        tag,
        id: (el.id || '').slice(0, 50),
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 60),
        pos, z, op: Number(op.toFixed(3)),
        bg: bg.slice(0, 32),
        w: Math.round(r.width), h: Math.round(r.height),
        x: Math.round(r.left), y: Math.round(r.top),
        vw, vh,
        href: fullHref.slice(0, 160),
        is3pHref,
        hasOnclick,
        text: text.slice(0, 40),
        reason: reasons.join('+'),
        domScannerWouldSkip: (op < 0.05) || (r.width < 28 || r.height < 20) || (r.width > vw * 0.99 && r.height > vh * 0.92) || isCustomTag
      });
    }
  }
  return {
    overlays,
    counters: { fixedLowOpacityTiles, fixedMaxZElements, afterBodyElements, customTagFixedElements }
  };
}

/** Auto-dismiss benign site announcement modals (e.g. dm84's #mask/.notice_box) before testing taps. */
function dismissSiteAnnouncementModal() {
  const closed = [];
  // 1. Click explicit close buttons inside notice/modal dialogs (only first-party non-external buttons)
  const selectors = ['.notice_btn', '.notice_close', '#notice_close', '.popup-close', '.modal-close', '.announcement-close'];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) {
      try { el.click(); closed.push(`clicked:${sel}`); } catch {}
    }
  }
  // 2. Hide obvious first-visit notice backdrops if still visible
  const modalEls = document.querySelectorAll('#mask, .notice_box, .notice_mask, .site-notice');
  for (const el of modalEls) {
    const cs = getComputedStyle(el);
    if (cs.display !== 'none' && (cs.position === 'fixed' || cs.position === 'absolute')) {
      const txt = (el.innerText || '').trim();
      if (el.id === 'mask' || /公告|通知|收藏|发布页|备用域名/.test(txt)) {
        el.style.display = 'none';
        closed.push(`hid:${el.id || el.className}`);
      }
    }
  }
  return closed;
}

function pickLinksForStreaming(pageEtld) {
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp'].includes(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const PLAY_RE = /(\/p\/|vodplay|\/play\/|\/play-|\/watch\/|\/video\/|-\d+-\d+\.html|episode)/i;
  const DETAIL_RE = /(\/v\/|voddetail|\/detail\/|\/show\/|\/movie\/|\/anime\/|\/drama\/|\/tv\/|\/film\/)/i;
  const BAD_RE = /(login|register|search|javascript:|mailto:|#)/i;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  let bestDetail = null, bestPlay = null;
  for (const a of anchors) {
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD_RE.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http') || getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/') continue;
    const r = a.getBoundingClientRect();
    const visible = r.width >= 20 && r.height >= 16 && r.top >= 0 && r.top < window.innerHeight * 2;
    const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
    const isEpText = /^(第?\d{1,3}[集话期]?|上一集|下一集|EP\s?\d+|HD|BD|正片|立即播放|播放|\d{1,3})$/i.test(txt);
    if (PLAY_RE.test(u.pathname + u.search) || isEpText) {
      const score = (PLAY_RE.test(u.pathname) ? 8 : 0) + (isEpText ? 6 : 0) + (visible ? 3 : 0);
      if (!bestPlay || score > bestPlay.score) bestPlay = { href: u.href, txt: txt.slice(0, 30), score, x: r.left + r.width / 2, y: r.top + r.height / 2, visible };
    }
    if (DETAIL_RE.test(u.pathname) || (a.querySelector('img') && /\d{2,}/.test(u.pathname))) {
      const score = (DETAIL_RE.test(u.pathname) ? 6 : 0) + (a.querySelector('img') ? 4 : 0) + (visible ? 3 : 0);
      if (!bestDetail || score > bestDetail.score) bestDetail = { href: u.href, txt: txt.slice(0, 30), score, x: r.left + r.width / 2, y: r.top + r.height / 2, visible };
    }
  }
  let playerBox = null;
  const framesAndVideos = Array.from(document.querySelectorAll('iframe, video, .MacPlayer, #playleft, .player, .p_box, .video-box, [id*="play"], [class*="player"]'));
  for (const el of framesAndVideos) {
    const r = el.getBoundingClientRect();
    if (r.width >= 220 && r.height >= 130 && r.height <= window.innerHeight * 0.85) {
      playerBox = {
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        cls: typeof el.className === 'string' ? el.className.slice(0, 60) : '',
        src: (el.getAttribute('src') || '').slice(0, 160),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        w: Math.round(r.width),
        h: Math.round(r.height)
      };
      break;
    }
  }
  return { bestDetail, bestPlay, playerBox };
}

async function collectAllFrameForensics(page, pageEtld) {
  const frameLogs = [];
  const allOverlays = [];
  const totalCounters = { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 };
  for (const fr of page.frames()) {
    try {
      const fl = await fr.evaluate(() => window.__mollyForensic || null);
      if (fl) frameLogs.push(fl);
      const ovRes = await fr.evaluate(scanFrameOverlays, pageEtld);
      if (ovRes && Array.isArray(ovRes.overlays)) {
        allOverlays.push(...ovRes.overlays);
        for (const k of Object.keys(totalCounters)) totalCounters[k] += ovRes.counters?.[k] || 0;
      }
    } catch {}
  }
  return { frameLogs, allOverlays, totalCounters };
}

async function probeSite(browser, siteUrl, uaName, netModel, teacher) {
  const profile = UA_PROFILES[uaName] || UA_PROFILES.android_mobile;
  const siteHost = extractHost(siteUrl);
  const siteEtld = getEtld1(siteHost);
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: profile.ua,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true
  });
  await ctx.addInitScript(buildForensicInitScript(profile.platform), profile.platform);

  const report = {
    siteUrl,
    siteEtld,
    uaName,
    platformSpoof: profile.platform,
    ok: false,
    stagesVisited: [],
    popupsOpened: [],
    unexpectedRedirects: [],
    webSocketsOpened: [],
    allScriptsLoaded: [],
    suspiciousScriptSnippets: [],
    overlaysFound: [],
    overlayCounters: { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 },
    suspiciousGlobalListeners: [],
    windowOpenCalls: [],
    syntheticAnchorClicks: [],
    tapEvents: []
  };

  const seenScripts = new Set();
  const seenPopupUrls = new Set();
  const seenRedirectUrls = new Set();

  try {
    const page = await ctx.newPage();

    ctx.on('page', async (newPage) => {
      if (newPage === page) return;
      try {
        await newPage.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
        await newPage.waitForTimeout(700).catch(() => {});
        const pUrl = newPage.url();
        const pHost = extractHost(pUrl);
        const pEtld = getEtld1(pHost);
        const isCrossOrigin = Boolean(pEtld && pEtld !== siteEtld);
        if (pUrl && pUrl !== 'about:blank' && !seenPopupUrls.has(pUrl)) {
          seenPopupUrls.add(pUrl);
          report.popupsOpened.push({
            url: pUrl.slice(0, 260),
            host: pHost,
            etld: pEtld,
            isCrossOrigin,
            v12NetProb: Number(netModel.predictProbability({ url: pUrl, resourceType: 'sub_frame', isThirdParty: isCrossOrigin ? 1 : 0 }).toFixed(4)),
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
        const h = extractHost(u);
        const is3p = isThirdPartyRequest(u, page.url() || siteUrl);
        const ruleRes = teacher.matchNetwork(u, page.url() || siteUrl, 'script');
        report.allScriptsLoaded.push({
          url: u.slice(0, 220),
          host: h,
          is3p,
          v12NetProb: Number(netModel.predictProbability({ url: u, resourceType: 'script', isThirdParty: is3p ? 1 : 0 }).toFixed(4)),
          ruleBlocked: ruleRes.blocked,
          ruleReason: ruleRes.reason.slice(0, 50)
        });
      }
    });

    // Inspect response bodies of suspicious scripts (high-port, random uppercase 1P JS, or hijack keywords!)
    page.on('response', async (res) => {
      const u = res.url();
      if (!u.startsWith('http') || report.suspiciousScriptSnippets.length >= 12) return;
      const rt = res.request().resourceType();
      if (rt !== 'script') return;
      const is3p = isThirdPartyRequest(u, page.url() || siteUrl);
      const looksObfOrHighPort = /:\d{4,5}\//.test(u) || /\/[A-Z0-9]{6,}\.js/.test(u) || /\/sc\/\d+|\/d\/\d+/.test(u);
      if (!is3p && !looksObfOrHighPort) return;
      try {
        const txt = await res.text();
        if (txt.length < 200 || txt.length > 250000) return;
        const hasHijackSig = /(gougou|hiheight|compel_click|false_clo|touchstart[\s\S]{0,180}(location|open)|touchend[\s\S]{0,180}(location|open)|window\.open\(|insertAdjacentHTML[\s\S]{0,180}opacity:\s*0\.0|new WebSocket\(|z-index:\s*214748364|popunder|atob\()/i.test(txt);
        if (hasHijackSig || looksObfOrHighPort) {
          report.suspiciousScriptSnippets.push({
            url: u.slice(0, 220),
            is3p,
            len: txt.length,
            hasHijackSig,
            v12NetProb: Number(netModel.predictProbability({ url: u, resourceType: 'script', isThirdParty: is3p ? 1 : 0 }).toFixed(4)),
            head: txt.replace(/\s+/g, ' ').slice(0, 260)
          });
        }
      } catch {}
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      const navUrl = frame.url();
      if (!navUrl.startsWith('http')) return;
      const navEtld = getEtld1(extractHost(navUrl));
      if (navEtld && navEtld !== siteEtld && !navUrl.includes('cloudflare') && !seenRedirectUrls.has(navUrl)) {
        seenRedirectUrls.add(navUrl);
        report.unexpectedRedirects.push({
          url: navUrl.slice(0, 260),
          host: extractHost(navUrl),
          etld: navEtld,
          v12NetProb: Number(netModel.predictProbability({ url: navUrl, resourceType: 'sub_frame', isThirdParty: 1 }).toFixed(4)),
          ruleBlocked: teacher.matchNetwork(navUrl, siteUrl, 'sub_frame').blocked
        });
      }
    });

    const tapAndObserve = async (stageLabel, x, y) => {
      const popBefore = report.popupsOpened.length;
      const redBefore = report.unexpectedRedirects.length;
      const beforeUrl = page.url();
      const underPoint = await page.evaluate(([tx, ty]) => {
        const els = document.elementsFromPoint(tx, ty) || [];
        return els.slice(0, 5).map((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            id: (el.id || '').slice(0, 40),
            cls: (typeof el.className === 'string' ? el.className : '').slice(0, 50),
            pos: cs.position,
            z: cs.zIndex,
            op: cs.opacity,
            w: Math.round(r.width),
            h: Math.round(r.height),
            href: (el.getAttribute('href') || '').slice(0, 100)
          };
        });
      }, [x, y]).catch(() => []);

      try {
        await page.touchscreen.tap(x, y);
      } catch {
        await page.mouse.click(x, y).catch(() => {});
      }
      await page.waitForTimeout(1600);
      const afterUrl = page.url();
      const popped = report.popupsOpened.slice(popBefore);
      const redirected = report.unexpectedRedirects.slice(redBefore);
      report.tapEvents.push({
        stage: stageLabel,
        x: Math.round(x),
        y: Math.round(y),
        beforeUrl: beforeUrl.slice(0, 140),
        afterUrl: afterUrl.slice(0, 140),
        underPoint,
        popupsTriggered: popped.length,
        redirectsTriggered: redirected.length,
        popups: popped,
        redirects: redirected
      });
    };

    // Stage 1: Homepage -> dismiss modal -> wait for delayed hijack scripts (2.8s) -> scroll 60px!
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(2800);
    await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 60)).catch(() => {});
    await page.waitForTimeout(600);
    report.ok = true;
    report.stagesVisited.push({ stage: 'home', url: page.url().slice(0, 160) });

    // Snapshot overlays & forensics BEFORE tapping (in case tap redirects main frame away!)
    const snap1 = await collectAllFrameForensics(page, siteEtld);

    const links1 = await page.evaluate(pickLinksForStreaming, siteEtld).catch(() => ({}));
    if (links1.bestDetail && links1.bestDetail.visible && links1.bestDetail.y > 40 && links1.bestDetail.y < 760) {
      await tapAndObserve('home_tap_card', links1.bestDetail.x, links1.bestDetail.y);
    } else {
      await tapAndObserve('home_tap_center', 195, 360);
    }

    // Navigate cleanly to detail/play page even if tap #1 hijacked us away!
    const curEtld1 = getEtld1(extractHost(page.url()));
    if (curEtld1 !== siteEtld || page.url() === siteUrl) {
      const targetDetail = links1.bestPlay?.href || links1.bestDetail?.href;
      if (targetDetail) {
        await page.goto(targetDetail, { waitUntil: 'domcontentloaded', timeout: 14000 }).catch(() => {});
        await page.waitForTimeout(2800);
        await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
        await page.evaluate(() => window.scrollTo(0, 60)).catch(() => {});
        await page.waitForTimeout(500);
      }
    }

    if (getEtld1(extractHost(page.url())) === siteEtld && page.url() !== siteUrl) {
      report.stagesVisited.push({ stage: 'detail_or_play', url: page.url().slice(0, 160) });
      const links2 = await page.evaluate(pickLinksForStreaming, siteEtld).catch(() => ({}));
      if (links2.bestPlay && links2.bestPlay.visible && links2.bestPlay.y > 40 && links2.bestPlay.y < 780) {
        await tapAndObserve('detail_tap_episode', links2.bestPlay.x, links2.bestPlay.y);
      }
      if (links2.bestPlay && (getEtld1(extractHost(page.url())) !== siteEtld || !page.url().includes(new URL(links2.bestPlay.href).pathname))) {
        await page.goto(links2.bestPlay.href, { waitUntil: 'domcontentloaded', timeout: 14000 }).catch(() => {});
        await page.waitForTimeout(3000);
        await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
        await page.evaluate(() => window.scrollTo(0, 60)).catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    // Stage 3: Play page -> snapshot forensics -> tap player -> tap episode -> tap bottom zone (where hidden traps live!)
    let snap2 = { frameLogs: [], allOverlays: [], totalCounters: { fixedLowOpacityTiles: 0, fixedMaxZElements: 0, afterBodyElements: 0, customTagFixedElements: 0 } };
    if (getEtld1(extractHost(page.url())) === siteEtld) {
      await page.waitForTimeout(1800);
      report.stagesVisited.push({ stage: 'play_page', url: page.url().slice(0, 160) });
      snap2 = await collectAllFrameForensics(page, siteEtld);
      const links3 = await page.evaluate(pickLinksForStreaming, siteEtld).catch(() => ({}));
      const playUrl = page.url();

      if (links3.playerBox && links3.playerBox.y > 0 && links3.playerBox.y < 760) {
        await tapAndObserve('play_tap_player_1', links3.playerBox.x, links3.playerBox.y);
        if (getEtld1(extractHost(page.url())) === siteEtld) {
          await tapAndObserve('play_tap_player_2', links3.playerBox.x, links3.playerBox.y);
        }
      }
      // Restore play page if player tap hijacked us away, then test episode & bottom-zone hidden trap!
      if (getEtld1(extractHost(page.url())) !== siteEtld) {
        await page.goto(playUrl, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(2500);
        await page.evaluate(dismissSiteAnnouncementModal).catch(() => {});
        await page.evaluate(() => window.scrollTo(0, 60)).catch(() => {});
      }
      if (getEtld1(extractHost(page.url())) === siteEtld && links3.bestPlay && links3.bestPlay.visible && links3.bestPlay.y > 40 && links3.bestPlay.y < 780) {
        await tapAndObserve('play_tap_episode_btn', links3.bestPlay.x, links3.bestPlay.y);
      }
      if (getEtld1(extractHost(page.url())) === siteEtld) {
        // Test bottom-zone hidden strip (`hiheight` / bottom 100px where episode lists sit!)
        await tapAndObserve('play_tap_bottom_zone', 195, 760);
      }
    }

    // Merge snapshots + final frame forensics
    const snap3 = await collectAllFrameForensics(page, siteEtld);
    const seenOv = new Set();
    for (const ov of [...snap1.allOverlays, ...snap2.allOverlays, ...snap3.allOverlays]) {
      const key = `${ov.tag}|${ov.reason}|${ov.w}x${ov.h}|${ov.z}`;
      if (!seenOv.has(key) && report.overlaysFound.length < 30) {
        seenOv.add(key);
        report.overlaysFound.push(ov);
      }
    }
    for (const k of Object.keys(report.overlayCounters)) {
      report.overlayCounters[k] = Math.max(snap1.totalCounters[k] || 0, snap2.totalCounters[k] || 0, snap3.totalCounters[k] || 0);
    }
    const seenWO = new Set(), seenSC = new Set(), seenWS = new Set(), seenGL = new Set();
    for (const fl of [...snap1.frameLogs, ...snap2.frameLogs, ...snap3.frameLogs]) {
      for (const wo of fl.windowOpens || []) {
        const k = wo.url + wo.stack.slice(0, 60);
        if (!seenWO.has(k)) { seenWO.add(k); report.windowOpenCalls.push(wo); }
      }
      for (const sc of fl.syntheticClicks || []) {
        const k = sc.href + sc.stack.slice(0, 60);
        if (!seenSC.has(k)) { seenSC.add(k); report.syntheticAnchorClicks.push(sc); }
      }
      for (const ws of fl.webSockets || []) {
        if (!seenWS.has(ws.url)) {
          seenWS.add(ws.url);
          const httpLike = ws.url.replace(/^wss?:/i, 'https:');
          const is3p = isThirdPartyRequest(httpLike, siteUrl);
          report.webSocketsOpened.push({
            ...ws,
            is3p,
            v12NetProb: Number(netModel.predictProbability({ url: httpLike, resourceType: 'xhr', isThirdParty: is3p ? 1 : 0 }).toFixed(4))
          });
        }
      }
      for (const gl of fl.globalListeners || []) {
        const k = gl.target + gl.type + gl.fnSnippet.slice(0, 60);
        if (gl.suspicious && !seenGL.has(k)) { seenGL.add(k); report.suspiciousGlobalListeners.push(gl); }
      }
    }
  } catch (e) {
    report.err = String(e.message).slice(0, 100);
  } finally {
    await ctx.close().catch(() => {});
  }
  return report;
}

async function main() {
  await fsp.mkdir(AUDIT_DIR, { recursive: true });
  const dm84Only = process.argv.includes('--dm84-only');
  const limitArg = process.argv.indexOf('--limit');
  const limit = limitArg >= 0 ? Number(process.argv[limitArg + 1]) : 60;

  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const netModel = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));

  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--disable-popup-blocking']
  });

  const results = [];
  if (dm84Only) {
    console.log('[probe v2] Deep dm84.top forensics WITH spoofed mobile navigator.platform (HarmonyOS / HuaweiBrowser / iPhone)...');
    for (const uaName of ['harmony_mobile', 'huawei_mobile', 'iphone_mobile']) {
      const r = await probeSite(browser, 'https://dm84.top/', uaName, netModel, teacher);
      results.push(r);
      console.log(`\n=== dm84.top (${uaName}, platform=${r.platformSpoof}) ===`);
      console.log(JSON.stringify({
        ok: r.ok,
        stagesVisited: r.stagesVisited,
        popupsOpened: r.popupsOpened,
        unexpectedRedirects: r.unexpectedRedirects,
        webSocketsOpened: r.webSocketsOpened,
        overlayCounters: r.overlayCounters,
        overlaysFound: r.overlaysFound.slice(0, 8),
        suspiciousGlobalListeners: r.suspiciousGlobalListeners,
        suspiciousScriptSnippets: r.suspiciousScriptSnippets,
        tapSummary: r.tapEvents.map((t) => ({
          stage: t.stage, xy: [t.x, t.y], popups: t.popupsTriggered, redirects: t.redirectsTriggered,
          topEl: t.underPoint[0], afterUrl: t.afterUrl
        }))
      }, null, 2));
    }
    await fsp.writeFile(path.join(AUDIT_DIR, 'dm84_mobile_hijack_forensics_v2.json'), JSON.stringify(results, null, 2), 'utf8');
  } else {
    const siteList = [];
    const seen = new Set();
    const add = (u) => {
      const e = getEtld1(extractHost(u));
      if (!e || seen.has(e)) return;
      seen.add(e);
      siteList.push(u);
    };
    for (const u of ANIME_AND_MOVIE_SEEDS) add(u);
    if (fs.existsSync(MOVIE_SITES_PATH)) {
      const ms = JSON.parse(fs.readFileSync(MOVIE_SITES_PATH, 'utf8'));
      for (const s of ms.sites || []) add(s.url);
    }
    const targetSites = siteList.slice(0, limit);
    console.log(`[probe v2] Batch mobile hijack forensics across ${targetSites.length} streaming sites (spoofed mobile platform, concurrency=6)...`);
    const uaCycle = ['android_mobile', 'iphone_mobile', 'huawei_mobile'];
    let cursor = 0, done = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (cursor < targetSites.length) {
          const i = cursor++;
          const u = targetSites[i];
          const uaName = uaCycle[i % uaCycle.length];
          const r = await probeSite(browser, u, uaName, netModel, teacher);
          results.push(r);
          done++;
          if (done % 10 === 0 || done === targetSites.length) {
            const hijacked = results.filter((x) =>
              x.popupsOpened.some((p) => p.isCrossOrigin) ||
              x.unexpectedRedirects.length > 0 ||
              x.webSocketsOpened.some((w) => w.is3p) ||
              x.windowOpenCalls.length > 0 ||
              x.suspiciousGlobalListeners.length > 0 ||
              x.overlaysFound.length > 0
            ).length;
            console.log(`  [probe v2] ${done}/${targetSites.length} done | ok=${results.filter((x) => x.ok).length} | sitesWithHijackSignals=${hijacked}`);
          }
        }
      })
    );
    await fsp.writeFile(path.join(AUDIT_DIR, 'mobile_streaming_hijack_corpus.json'), JSON.stringify(results, null, 2), 'utf8');
    const summary = {
      sitesAttempted: targetSites.length,
      sitesOk: results.filter((r) => r.ok).length,
      sitesWithCrossOriginPopup: results.filter((r) => r.popupsOpened.some((p) => p.isCrossOrigin)).length,
      sitesWithMainFrameRedirectHijack: results.filter((r) => r.unexpectedRedirects.length > 0).length,
      sitesWith3pWebSocketLoader: results.filter((r) => r.webSocketsOpened.some((w) => w.is3p)).length,
      sitesWithWindowOpen: results.filter((r) => r.windowOpenCalls.length > 0).length,
      sitesWithSyntheticAClick: results.filter((r) => r.syntheticAnchorClicks.length > 0).length,
      sitesWithSuspiciousGlobalListener: results.filter((r) => r.suspiciousGlobalListeners.length > 0).length,
      sitesWithInvisibleOrTrapOverlay: results.filter((r) => r.overlaysFound.length > 0).length,
      sitesWithSuspiciousHijackScript: results.filter((r) => r.suspiciousScriptSnippets.some((s) => s.hasHijackSig)).length
    };
    console.log('\n=== BATCH MOBILE HIJACK FORENSIC SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
  }
  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
