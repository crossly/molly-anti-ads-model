#!/usr/bin/env node
/**
 * Plan A Targeted Deep Crawler (v13):
 *   - Targets all 257 denoised high-confidence hijack sites + all 260 live CN vertical sites
 *     + ~120 clean benign vertical sites (deduplicated ~550 sites total).
 *   - Visits landing page AND aggressively drills into inner play / episode / novel-chapter / manga-chapter pages!
 *   - Extracts FULL 62-dim v13 DomObservation records for:
 *       * Positives: high-confidence clickjack traps (after-body, 4x10 low-opacity tiles, extreme-z transparent traps,
 *         blanket external links, random custom tags, tiled base64 banners) + EasyList/AdGuard cosmetic-matched mobile ads
 *       * Hard Negatives: benign opacity:0 fade-in UI buttons, hyphenated Web Components, video players,
 *         brand logos, episode lists, novel text containers, manga readers, benign announcement modals
 *   - Extracts FULL 38-dim v13 Net records for:
 *       * Positives: denoised cross-origin popups, main-frame hijack redirects, high-port wss:// ad loaders,
 *         high-port / hijack / rule-blocked 3P scripts
 *       * Hard Negatives: benign 3P CDN scripts/images/XHR/player iframes + benign WebSockets!
 *
 * Outputs directly into:
 *   - data/clean_raw/v13_mobile_hijack_dom.jsonl
 *   - data/clean_raw/v13_mobile_hijack_net.jsonl
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

process.on('uncaughtException', (err) => {
  if (err && (err.code === 'UND_ERR_SOCKET' || err.code === 'ECONNRESET' || /socket|closed|Target closed|Session closed/i.test(String(err.message)))) return;
  console.error('[v13-deep] Non-fatal uncaughtException:', err?.message || err);
});
process.on('unhandledRejection', () => {});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const CLEAN_RAW_DIR = path.join(ROOT, 'data/clean_raw');
const RULES_DIR = path.join(ROOT, 'data/rules');
const CORPUS_2000 = path.join(AUDIT_DIR, 'mobile_vertical_2000_hijacks.jsonl');
const OUT_DOM = path.join(CLEAN_RAW_DIR, 'v13_mobile_hijack_dom.jsonl');
const OUT_NET = path.join(CLEAN_RAW_DIR, 'v13_mobile_hijack_net.jsonl');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const UA_PROFILES = {
  huawei_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 12; ALN-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 Mobile Safari/537.36 HuaweiBrowser/15.0.2.301',
    platform: 'Linux armv8l'
  },
  android_mobile: {
    ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  },
  iphone_mobile: {
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    platform: 'iPhone'
  }
};
const UA_CYCLE = ['huawei_mobile', 'android_mobile', 'iphone_mobile'];

const BENIGN_DEST_RE =
  /(namecheap\.com|godaddy\.com|sedoparking|hugedomains|dan\.com|afternic|google\.com|apple\.com|play\.google\.com|facebook\.com|twitter\.com|x\.com|t\.me|telegram\.|discord\.|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|reddit\.com|github\.com|wikipedia\.org|beian\.|cloudflare\.com|paypal\.com|patreon\.com|ko-fi\.com|pan\.quark\.cn|pan\.baidu\.com|bilibili\.com|weibo\.com|zhihu\.com|douban\.com|qq\.com|baidu\.com|bing\.com|duckduckgo\.com|pinterest\.com|linkedin\.com|whatsapp\.com|line\.me|vk\.com|twitch\.tv|spotify\.com|amazon\.com|netflix\.com|crunchyroll\.com|imdb\.com|myanimelist\.net|anilist\.co|wordpress\.org|medium\.com|stripe\.com|shopify\.com|trustpilot\.com|dmca\.com|archive\.org|disqus\.com|taobao\.com|jd\.com|tmall\.com|dlsite\.com|comic-walker\.com)/i;

const BENIGN_WS_HOST_RE =
  /(pusher\.com|intercom\.io|crisp\.chat|tawk\.to|zendesk\.com|livechatinc\.com|ably\.io|pubnub\.com|firebaseio\.com|supabase\.co|cloudflare|sentry\.io|datadoghq|hotjar\.com|clarity\.ms|discord|telegram|twitch|youtube|google|facebook|bilibili|danmaku|chat|comment|socket\.io|signalr)/i;

const KNOWN_HIJACK_NET_RE =
  /(acscdn\.com|pubadx\.one|aizhantj\.com|adsco\.re|pemsrv\.com|stralia\.link|21wiz\.com|blockadsnot\.com|html-load\.com|82gd88v\.com|qiq15od\.com|y41gqns\.com|06k3zie\.com|im848v4\.com|3ubuzxg\.com|coief5g\.com|popads|popcash|propeller|monetag|hilltopads|exoclick|juicyads|trafficjunky|clickadu|adsterra|plpyvxfgxbz6nuhh|ozxuse\.icu|j22uri\.top|glaringcoast|djedforce\.net|werefilledwit\.org|luugy\.com|s8ey\.com|cerdma\.com|ctjdmar\.com|ladyoffices\.com|welcomeverification\.online|pushub\.net|beacon-palace\.site|galaxylight-lab\.info|fkl28l39c\.cc|hm99\d\dt\.vip|ha\d{4}t\.vip|ht\d{4}mt\.vip)/i;

function getUrlPort(rawUrl) {
  try { const u = new URL(rawUrl); return u.port ? Number(u.port) : 0; } catch { return 0; }
}

function initScript(platformValue) {
  if (window.__v13Deep) return;
  try {
    Object.defineProperty(navigator, 'platform', { get: () => platformValue, configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
  } catch {}
  const log = { webSockets: [], windowOpens: [] };
  const OrigWS = window.WebSocket;
  if (OrigWS) {
    try {
      window.WebSocket = function (url, protocols) {
        if (log.webSockets.length < 15) log.webSockets.push(String(url || '').slice(0, 240));
        return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      };
      window.WebSocket.prototype = OrigWS.prototype;
      window.WebSocket.CONNECTING = OrigWS.CONNECTING;
      window.WebSocket.OPEN = OrigWS.OPEN;
      window.WebSocket.CLOSING = OrigWS.CLOSING;
      window.WebSocket.CLOSED = OrigWS.CLOSED;
    } catch {}
  }
  const origOpen = window.open;
  try {
    window.open = function (url) {
      if (log.windowOpens.length < 10) log.windowOpens.push(String(url || '').slice(0, 240));
      return origOpen.apply(this, arguments);
    };
  } catch {}
  window.__v13Deep = log;
}

/**
 * Extracts BOTH high-confidence clickjack trap DomObservations (label=1) AND
 * high-value mobile vertical hard-negative DomObservations (label=0) in exact v13 62-dim schema!
 */
function extractV13DomBatchInPage([pageEtld, cosmeticSelectors]) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const STANDARD_TAGS = new Set([
    'html', 'head', 'body', 'div', 'span', 'a', 'img', 'p', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
    'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'iframe', 'video', 'audio', 'canvas', 'svg', 'path', 'g', 'rect', 'circle', 'polygon', 'line', 'polyline',
    'style', 'script', 'noscript', 'link', 'meta', 'title', 'form', 'input', 'button', 'label', 'select', 'option',
    'textarea', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'br', 'hr', 'b', 'i', 'em', 'strong', 'small', 'ins',
    'figure', 'figcaption', 'source', 'picture', 'pre', 'code', 'blockquote', 'center', 'font', 'marquee', 'dialog',
    'template', 'slot', 'time', 'mark', 'abbr', 'sub', 'sup', 'u', 's', 'del', 'details', 'summary'
  ]);
  const MULTI = new Set(['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw']);
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (MULTI.has(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const safeHost = (u) => { try { return new URL(u, location.href).hostname.toLowerCase(); } catch { return ''; } };
  const safeHref = (u) => { try { return new URL(u, location.href).href; } catch { return ''; } };

  // Pre-match cosmetic rule elements (teacher labels for visible ads)
  const cosmeticHits = new Set();
  for (const sel of (cosmeticSelectors || []).slice(0, 120)) {
    try {
      const matched = document.querySelectorAll(sel);
      for (let i = 0; i < Math.min(matched.length, 6); i++) cosmeticHits.add(matched[i]);
    } catch {}
  }

  // Pre-count fixed micro-tile clusters
  const tileBuckets = new Map();
  const tileKeyOf = (el) => {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed') return '';
    const r = el.getBoundingClientRect();
    if (r.width < 14 || r.height < 14 || r.width > vw * 0.25 || r.height > 80) return '';
    return `${Math.round(r.width / 8)}x${Math.round(r.height / 8)}:${cs.zIndex}`;
  };
  const scanNodes = Array.from(document.querySelectorAll('div, a, aside, section, iframe, ins, li, figure'));
  for (let i = 0; i < Math.min(scanNodes.length, 300); i++) {
    const tk = tileKeyOf(scanNodes[i]);
    if (tk) tileBuckets.set(tk, (tileBuckets.get(tk) || 0) + 1);
  }

  const buildObs = (el) => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 14 || rect.height < 14) return null;
    const tag = el.tagName.toLowerCase();
    const pos = style.position || 'static';
    const zIndex = parseInt(style.zIndex || '0', 10) || 0;
    const opacity = parseFloat(style.opacity || '1');
    const isAfterBody = el.parentElement === document.documentElement && tag !== 'body' && tag !== 'head';
    const tk = tileKeyOf(el);
    const fixedTileClusterCount = tk ? (tileBuckets.get(tk) || 0) : 0;

    let depth = 0, p = el.parentElement;
    while (p && depth < 32) { depth++; p = p.parentElement; }

    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const links = el.querySelectorAll('a[href]');
    const imgs = el.querySelectorAll('img');
    const iframes = el.querySelectorAll('iframe');
    const videos = el.querySelectorAll('video, canvas');

    let crossOriginLinks = 0, hasTargetBlank = 0, hasRelSponsored = 0, hasRelNofollow = 0;
    const linkTokens = [];
    const inspectA = (a) => {
      const href = a.getAttribute('href') || '';
      const h = safeHost(href);
      if (h && getEtld(h) !== pageEtld) crossOriginLinks++;
      if ((a.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
      const rel = (a.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('sponsored')) hasRelSponsored = 1;
      if (rel.includes('nofollow')) hasRelNofollow = 1;
      if (linkTokens.length < 6 && href && !href.startsWith('#') && !href.startsWith('javascript:')) {
        linkTokens.push(safeHref(href).slice(0, 120));
      }
    };
    if (tag === 'a' && el.getAttribute('href')) inspectA(el);
    for (let i = 0; i < Math.min(links.length, 20); i++) inspectA(links[i]);

    let imgArea = 0;
    const imgTokens = [];
    for (let i = 0; i < Math.min(imgs.length, 10); i++) {
      const im = imgs[i];
      const ir = im.getBoundingClientRect();
      imgArea += Math.max(0, ir.width * ir.height);
      const src = im.getAttribute('src') || im.getAttribute('data-src') || '';
      if (imgTokens.length < 4 && src && !src.startsWith('data:')) imgTokens.push(safeHref(src).slice(0, 120));
      const alt = (im.getAttribute('alt') || '').trim();
      if (alt && imgTokens.length < 6) imgTokens.push(`alt:${alt.slice(0, 40)}`);
    }

    let crossOriginIframe = 0, hasFullscreenIframe = 0, iframeAllowMedia = 0, iframeMaxW = 0, iframeMaxH = 0;
    const extraAttrs = [];
    const inspectFr = (fr) => {
      const src = fr.getAttribute('src') || fr.getAttribute('data-src') || '';
      const h = safeHost(src);
      if (h && getEtld(h) !== pageEtld) crossOriginIframe = 1;
      if (linkTokens.length < 6 && src) linkTokens.push(safeHref(src).slice(0, 120));
      const frR = fr.getBoundingClientRect();
      if (frR.width * frR.height >= iframeMaxW * iframeMaxH) {
        iframeMaxW = Math.round(frR.width);
        iframeMaxH = Math.round(frR.height);
      }
      const allow = (fr.getAttribute('allow') || '').toLowerCase();
      if (fr.hasAttribute('allowfullscreen') || /\bfullscreen\b/.test(allow)) {
        hasFullscreenIframe = 1; extraAttrs.push('allowfullscreen');
      }
      if (/\b(autoplay|encrypted-media|picture-in-picture|fullscreen)\b/.test(allow)) {
        iframeAllowMedia = 1; extraAttrs.push(`allow:${allow.slice(0, 40)}`);
      }
    };
    if (tag === 'iframe') inspectFr(el);
    for (let i = 0; i < Math.min(iframes.length, 4); i++) inspectFr(iframes[i]);

    let hasCloseButtonLike = 0;
    const btns = el.querySelectorAll('button, a, span, div, i');
    for (let i = 0; i < Math.min(btns.length, 15); i++) {
      const b = btns[i];
      if (b.children.length > 1) continue;
      const bt = (b.textContent || '').trim();
      const cls = typeof b.className === 'string' ? b.className.toLowerCase() : '';
      if (/^(×|✕|✖|x|关闭|跳过|close|skip)$/i.test(bt) || cls.includes('close')) {
        const br = b.getBoundingClientRect();
        if (br.width > 0 && br.width <= 90 && br.height > 0 && br.height <= 45) { hasCloseButtonLike = 1; break; }
      }
    }

    let hasDataAdAttr = 0;
    const attrNames = [...extraAttrs];
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      const an = a.name.toLowerCase();
      if (an.startsWith('data-') || an === 'aria-label' || an === 'role' || an === 'name' || an === 'title') {
        attrNames.push(an === 'aria-label' || an === 'role' || an === 'title' ? `${an}:${a.value.slice(0, 40)}` : an);
      }
      if (/^data-(ad|google|slot|sponsor|promo|banner|dfp|gpt|bid|native|campaign)/i.test(an)) hasDataAdAttr = 1;
    }

    const parent = el.parentElement;
    let siblingCount = 0, siblingDissimilarity = 0;
    const myCls = new Set((typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean));
    if (parent && parent.children.length > 1) {
      siblingCount = parent.children.length - 1;
      let diffSum = 0, comp = 0;
      for (let i = 0; i < Math.min(parent.children.length, 12); i++) {
        const sib = parent.children[i];
        if (sib === el) continue;
        comp++;
        const sCls = new Set((typeof sib.className === 'string' ? sib.className : '').trim().split(/\s+/).filter(Boolean));
        let inter = 0;
        for (const c of myCls) if (sCls.has(c)) inter++;
        const uni = myCls.size + sCls.size - inter;
        diffSum += 1 - (uni > 0 ? inter / uni : (sib.tagName === el.tagName ? 1 : 0));
      }
      siblingDissimilarity = comp > 0 ? diffSum / comp : 0;
    }

    const hasShadowOrBorder =
      (style.boxShadow && style.boxShadow !== 'none') ||
      (parseFloat(style.borderTopWidth || '0') > 0 && style.borderTopStyle !== 'none') ? 1 : 0;

    return {
      viewport: 'mobile',
      vw, vh,
      tag,
      id: (el.id || '').slice(0, 80),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, 140),
      attrs: attrNames.join(' ').slice(0, 220),
      links: linkTokens.join(' ').slice(0, 260),
      imgs: imgTokens.join(' ').slice(0, 240),
      text: rawText.slice(0, 260),
      x: Math.round(rect.left), y: Math.round(rect.top),
      w: Math.round(rect.width), h: Math.round(rect.height),
      position: pos, zIndex, opacity: Number(opacity.toFixed(3)),
      hasShadowOrBorder, depth,
      childCount: el.children.length,
      textLen: rawText.length,
      linkCount: links.length + (tag === 'a' ? 1 : 0),
      crossOriginLinks,
      imgCount: imgs.length + (tag === 'img' ? 1 : 0),
      imgAreaRatio: rect.width * rect.height > 0 ? Math.min(2, imgArea / (rect.width * rect.height)) : 0,
      iframeCount: iframes.length + (tag === 'iframe' ? 1 : 0),
      crossOriginIframe, hasFullscreenIframe, iframeAllowMedia, iframeMaxW, iframeMaxH,
      hasTargetBlank, hasRelSponsored, hasRelNofollow, hasCloseButtonLike,
      siblingCount, siblingDissimilarity: Number(siblingDissimilarity.toFixed(3)),
      hasDataAdAttr,
      hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0,
      isAfterBody: isAfterBody ? 1 : 0,
      fixedTileClusterCount,
      _bg: style.backgroundColor || '',
      _bgImg: style.backgroundImage || 'none',
      _isCosmetic: cosmeticHits.has(el)
    };
  };

  const results = [];
  const seenKey = new Set();
  const pushRec = (obs, label, labelSource) => {
    const k = `${label}|${obs.tag}|${obs.id}|${obs.className.slice(0, 25)}|${Math.round(obs.w / 12)}x${Math.round(obs.h / 12)}|${obs.zIndex}|${obs.isAfterBody}`;
    if (seenKey.has(k)) return;
    seenKey.add(k);
    const clean = { ...obs, label, labelSource };
    delete clean._bg; delete clean._bgImg; delete clean._isCosmetic;
    results.push(clean);
  };

  let trapPosCount = 0, adPosCount = 0, hardNegCount = 0;

  // Gather candidate elements: after-body children + body custom tags + standard scan nodes
  const allEls = [];
  if (document.documentElement) {
    for (const c of Array.from(document.documentElement.children)) {
      const t = c.tagName.toLowerCase();
      if (t !== 'head' && t !== 'body' && t !== 'script' && t !== 'style' && t !== 'link') allEls.push(c);
    }
  }
  if (document.body) {
    for (const c of Array.from(document.body.children).slice(0, 120)) {
      const t = c.tagName.toLowerCase();
      if (!STANDARD_TAGS.has(t)) allEls.push(c);
    }
  }
  for (let i = 0; i < Math.min(scanNodes.length, 320); i++) allEls.push(scanNodes[i]);

  for (const el of allEls) {
    const obs = buildObs(el);
    if (!obs) continue;
    const isFixedOrAbs = obs.position === 'fixed' || obs.position === 'absolute';
    const isTransparentBg = (obs._bg === 'rgba(0, 0, 0, 0)' || obs._bg === 'transparent') && obs._bgImg === 'none';
    const isCustomRandomTag = !STANDARD_TAGS.has(obs.tag) && !obs.tag.includes('-');
    const isCustomWebComp = !STANDARD_TAGS.has(obs.tag) && obs.tag.includes('-');

    // A. HIGH-CONFIDENCE CLICKJACK / HIDDEN TRAP POSITIVES (label = 1)
    const isAfterBodyTrap = obs.isAfterBody === 1 && (obs.position === 'fixed' || obs.zIndex >= 1000);
    const isTiledTrap = obs.position === 'fixed' && obs.fixedTileClusterCount >= 6 && (obs.opacity < 0.08 || obs.zIndex >= 100000 || obs._bgImg.startsWith('url("data:image'));
    const isNearZeroTrap = isFixedOrAbs && obs.opacity < 0.08 && (obs.crossOriginLinks > 0 || obs.zIndex >= 9999 || obs.fixedTileClusterCount >= 6);
    const isBlanket3pTrap = isFixedOrAbs && obs.crossOriginLinks > 0 && obs.textLen <= 12 && obs.imgCount === 0 && obs.w >= vw * 0.45 && obs.h >= vh * 0.25;
    const isCustomRandomTrap = isCustomRandomTag && isFixedOrAbs && (obs.zIndex >= 9999 || obs.crossOriginLinks > 0);
    const isExtremeZTransparentTrap = isFixedOrAbs && isTransparentBg && obs.textLen === 0 && obs.imgCount === 0 && obs.hasCanvasOrVideo === 0 && obs.zIndex >= 999999;

    if (trapPosCount < 10 && (isAfterBodyTrap || isTiledTrap || isNearZeroTrap || isBlanket3pTrap || isCustomRandomTrap || isExtremeZTransparentTrap)) {
      const src = isAfterBodyTrap ? 'v13_trap_after_body'
        : isTiledTrap ? 'v13_trap_tiled_grid'
        : isBlanket3pTrap ? 'v13_trap_blanket_3p'
        : isCustomRandomTrap ? 'v13_trap_random_tag'
        : isNearZeroTrap ? 'v13_trap_near_zero_op'
        : 'v13_trap_extreme_z';
      pushRec(obs, 1, src);
      trapPosCount++;
      continue;
    }

    // B. RULE-CONFIRMED VISIBLE MOBILE ADS (label = 1)
    if (adPosCount < 4 && obs._isCosmetic && obs.w >= 28 && obs.h >= 20 && !(obs.w > vw * 0.99 && obs.h > vh * 0.92)) {
      pushRec(obs, 1, 'v13_cosmetic_mobile_ad');
      adPosCount++;
      continue;
    }

    // C. HIGH-VALUE HARD NEGATIVES (label = 0) — protect benign hidden UI, Web Components, players, logos, episodes, novel chapters!
    if (hardNegCount < 10 && !obs._isCosmetic) {
      const isBenignHiddenUi = isFixedOrAbs && obs.opacity < 0.08 && obs.crossOriginLinks === 0 && obs.fixedTileClusterCount < 6 && obs.zIndex < 9999 && obs.isAfterBody === 0;
      const isBenignWebComp = isCustomWebComp && obs.crossOriginLinks === 0 && obs.zIndex < 100000;
      const isVideoPlayer = (obs.tag === 'iframe' || obs.iframeCount > 0 || obs.hasCanvasOrVideo === 1) && obs.w >= 200 && obs.h >= 120 && obs.zIndex < 100 && (obs.hasFullscreenIframe === 1 || obs.hasCanvasOrVideo === 1);
      const isSiteLogo = /(logo|brand|navbar-brand)/i.test(obs.id + ' ' + obs.className) && obs.crossOriginLinks === 0 && obs.y <= 140;
      const isEpisodeOrChapter = (obs.tag === 'li' || (obs.tag === 'div' && obs.textLen >= 40)) && obs.crossOriginLinks === 0 && obs.position === 'static' && obs.iframeCount === 0;
      if (isBenignHiddenUi) { pushRec(obs, 0, 'v13_hardneg_benign_hidden_ui'); hardNegCount++; }
      else if (isBenignWebComp) { pushRec(obs, 0, 'v13_hardneg_web_component'); hardNegCount++; }
      else if (isVideoPlayer) { pushRec(obs, 0, 'v13_hardneg_video_player'); hardNegCount++; }
      else if (isSiteLogo) { pushRec(obs, 0, 'v13_hardneg_site_logo'); hardNegCount++; }
      else if (isEpisodeOrChapter && hardNegCount < 6) { pushRec(obs, 0, 'v13_hardneg_vertical_content'); hardNegCount++; }
    }
  }
  return results;
}

function pickDeepInnerLink([pageEtld, vertical]) {
  const MULTI = new Set(['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw']);
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (MULTI.has(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const BAD = /(login|register|signup|search|javascript:|mailto:|#|logout|privacy|terms|dmca|about|contact|tag|category|page=\d+)/i;
  const PLAY_CH = vertical === 'novel'
    ? /(\/chapter|\/read|\/book\/\d+\/\d+|\/\d+\/\d+\.html|\/txt\/|\/xs\/\d+)/i
    : vertical === 'manga'
      ? /(\/chapter|\/comic|\/manga|\/manhua|\/read|\/\d+\/\d+\.html)/i
      : /(\/p\/|vodplay|\/play\/|\/play-|\/watch\/|\/video\/|-\d+-\d+\.html|episode|\/ep\/)/i;
  const DETAIL = vertical === 'novel'
    ? /(\/book\/|\/novel\/|\/xs\/|\/shu\/|\/\d+_\d+\/|\/\d+\/$)/i
    : vertical === 'manga'
      ? /(\/comic\/|\/manga\/|\/manhua\/|\/mh\/|\/book\/)/i
      : /(\/v\/|voddetail|\/detail\/|\/show\/|\/movie\/|\/anime\/|\/drama\/|\/tv\/|\/film\/)/i;
  let bestPlay = null, bestDetail = null, fallbackAny = null;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  for (let i = 0; i < Math.min(anchors.length, 400); i++) {
    const a = anchors[i];
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http') || getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/' || u.pathname.length < 4) continue;
    const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
    const r = a.getBoundingClientRect();
    const vis = r.width >= 20 && r.height >= 16;
    if (PLAY_CH.test(u.pathname + u.search) || /^(第?\d{1,4}[集话章]|上一集|下一集|下一章|开始阅读|立即播放|EP\s?\d+|Chapter\s?\d+)/i.test(txt)) {
      const sc = (PLAY_CH.test(u.pathname) ? 10 : 0) + (vis ? 4 : 0);
      if (!bestPlay || sc > bestPlay.sc) bestPlay = { href: u.href, sc };
    }
    if (DETAIL.test(u.pathname) || (a.querySelector('img') && /\d{2,}/.test(u.pathname))) {
      const sc = (DETAIL.test(u.pathname) ? 8 : 0) + (a.querySelector('img') ? 4 : 0) + (vis ? 2 : 0);
      if (!bestDetail || sc > bestDetail.sc) bestDetail = { href: u.href, sc };
    }
    if (!fallbackAny && vis && (a.querySelector('img') || txt.length >= 4) && /\d/.test(u.pathname)) {
      fallbackAny = { href: u.href, sc: 1 };
    }
  }
  return { playHref: bestPlay?.href || null, detailHref: bestDetail?.href || fallbackAny?.href || null };
}

function dismissNotice() {
  for (const sel of ['.notice_btn', '.notice_close', '#notice_close', '.popup-close', '.modal-close']) {
    const el = document.querySelector(sel);
    if (el) { try { el.click(); } catch {} }
  }
  for (const el of document.querySelectorAll('#mask, .notice_box, .notice_mask, .site-notice')) {
    const cs = getComputedStyle(el);
    if (cs.display !== 'none' && (cs.position === 'fixed' || cs.position === 'absolute')) {
      const txt = (el.innerText || '').trim();
      if (el.id === 'mask' || /公告|通知|收藏|发布页|备用域名/.test(txt)) el.style.display = 'none';
    }
  }
}

async function crawlOneDeep(browser, site, uaName, teacher) {
  const profile = UA_PROFILES[uaName];
  const siteUrl = site.url;
  const siteEtld = site.etld || getEtld1(extractHost(siteUrl));
  const domRows = [];
  const netRows = [];
  const seenNet = new Set();

  const addNet = (url, rt, is3p, label, labelSource) => {
    if (!url || (!url.startsWith('http') && !url.startsWith('ws'))) return;
    const key = `${url}|${rt}|${is3p}|${label}`;
    if (seenNet.has(key)) return;
    seenNet.add(key);
    const httpLike = url.replace(/^wss?:/i, 'https:');
    const reqHost = extractHost(httpLike);
    const reqEtld1 = getEtld1(reqHost);
    netRows.push({
      url: url.slice(0, 260),
      resourceType: rt,
      isThirdParty: is3p ? 1 : 0,
      reqHost,
      reqEtld1,
      pageEtld1: siteEtld,
      label,
      labelSource
    });
  };

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: profile.ua,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true
  });

  try {
    await ctx.route('**/*', (route) => {
      const rt = route.request().resourceType();
      if (rt === 'media' || rt === 'font') return route.abort();
      return route.continue();
    });
    await ctx.addInitScript(initScript, profile.platform);
    const page = await ctx.newPage();

    // Catch cross-origin popups
    ctx.on('page', async (np) => {
      if (np === page) return;
      try {
        await np.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
        await np.waitForTimeout(350).catch(() => {});
        const pu = np.url();
        const ph = extractHost(pu);
        const pe = getEtld1(ph);
        if (pu.startsWith('http') && pe && pe !== siteEtld && !BENIGN_DEST_RE.test(ph)) {
          const bA = siteEtld.split('.')[0], bB = pe.split('.')[0];
          if (!(bA.length >= 5 && bB.length >= 5 && (bA.includes(bB) || bB.includes(bA)))) {
            addNet(pu, 'sub_frame', 1, 1, 'v13_deep_popup_pos');
          }
        }
        await np.close().catch(() => {});
      } catch {}
    });

    let benign3pCap = 0;
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('http')) return;
      const rt = req.resourceType();
      if (rt === 'document') return;
      const is3p = isThirdPartyRequest(u, page.url() || siteUrl);
      if (!is3p) return;
      const port = getUrlPort(u);
      const isHighPort = port > 0 && port !== 80 && port !== 443 && port !== 8080 && port !== 8443;
      const ruleRes = teacher.matchNetwork(u, page.url() || siteUrl, rt);
      if (ruleRes.blocked || isHighPort || KNOWN_HIJACK_NET_RE.test(u)) {
        addNet(u, rt, 1, 1, isHighPort ? 'v13_deep_highport_pos' : ruleRes.blocked ? 'v13_deep_rule_pos' : 'v13_deep_hijack_net_pos');
      } else if (benign3pCap < 10 && !/(ad|ads|track|pixel|analytics|beacon|pop|clk|stat|union|ssp|dsp|bid)/i.test(u)) {
        benign3pCap++;
        addNet(u, rt, 1, 0, 'v13_deep_benign_3p_neg');
      }
    });

    page.on('framenavigated', (fr) => {
      if (fr !== page.mainFrame()) return;
      const nu = fr.url();
      if (!nu.startsWith('http')) return;
      const nh = extractHost(nu);
      const ne = getEtld1(nh);
      if (!ne || ne === siteEtld || BENIGN_DEST_RE.test(nh)) return;
      const bA = siteEtld.split('.')[0].replace(/\d+/g, ''), bB = ne.split('.')[0].replace(/\d+/g, '');
      if (bA.length >= 4 && bB.length >= 4 && (bA === bB || bA.includes(bB) || bB.includes(bA))) return;
      const port = getUrlPort(nu);
      const isHighPort = port > 0 && port !== 80 && port !== 443;
      const ruleHit = teacher.matchNetwork(nu, siteUrl, 'sub_frame').blocked;
      if (isHighPort || ruleHit || KNOWN_HIJACK_NET_RE.test(nu) || /(\/pu\/|\/cc\/|\/go\/|\/afu\.php|\/filter\?|zeropark|clickid|zoneid|popunder|agent_id|channelcode|impid|campaignid|subid|middle\.html|back\.html)/i.test(nu)) {
        addNet(nu, 'sub_frame', 1, 1, 'v13_deep_redirect_pos');
      }
    });

    const { domainSelectors, globalSelectors } = teacher.getCosmeticSelectorsForHost(extractHost(siteUrl));
    const cosmeticSels = [...domainSelectors.slice(0, 80), ...globalSelectors.slice(0, 80)];

    const inspectCurrentPage = async () => {
      await page.evaluate(dismissNotice).catch(() => {});
      await page.evaluate(() => window.scrollTo(0, 120)).catch(() => {});
      await page.waitForTimeout(450);
      for (const fr of page.frames()) {
        try {
          const rows = await fr.evaluate(extractV13DomBatchInPage, [siteEtld, cosmeticSels]);
          for (const r of rows || []) {
            domRows.push({ ...r, pageEtld1: siteEtld, pageHost: extractHost(siteUrl), siteVertical: site.vertical });
          }
          const log = await fr.evaluate(() => window.__v13Deep || null);
          if (log) {
            for (const wu of log.webSockets || []) {
              const hl = wu.replace(/^wss?:/i, 'https:');
              if (!isThirdPartyRequest(hl, siteUrl)) continue;
              const wh = extractHost(hl);
              const wp = getUrlPort(hl);
              const isHighPort = wp > 0 && wp !== 80 && wp !== 443;
              if ((isHighPort || KNOWN_HIJACK_NET_RE.test(wu)) && !BENIGN_WS_HOST_RE.test(wh)) {
                addNet(wu, 'websocket', 1, 1, 'v13_deep_ws_hijack_pos');
              } else if (!isHighPort && !KNOWN_HIJACK_NET_RE.test(wu)) {
                addNet(wu, 'websocket', 1, 0, 'v13_deep_ws_benign_neg');
              }
            }
          }
        } catch {}
      }
    };

    // Hop 1: Landing page
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 11000 });
    await page.waitForTimeout(2100);
    await inspectCurrentPage();

    // Find inner play/chapter link BEFORE tapping
    const links1 = await page.evaluate(pickDeepInnerLink, [siteEtld, site.vertical]).catch(() => ({}));
    await page.touchscreen.tap(195, 760).catch(() => {});
    await page.waitForTimeout(900);

    // Hop 2: Detail or Play/Chapter page
    const hop2Url = links1.playHref || links1.detailHref;
    if (hop2Url) {
      await page.goto(hop2Url, { waitUntil: 'domcontentloaded', timeout: 9500 }).catch(() => {});
      await page.waitForTimeout(2000);
      if (getEtld1(extractHost(page.url())) === siteEtld) {
        await inspectCurrentPage();
        // If hop2 was detail page, try one more hop to actual play/chapter page!
        if (!links1.playHref) {
          const links2 = await page.evaluate(pickDeepInnerLink, [siteEtld, site.vertical]).catch(() => ({}));
          if (links2.playHref) {
            await page.goto(links2.playHref, { waitUntil: 'domcontentloaded', timeout: 9000 }).catch(() => {});
            await page.waitForTimeout(1900);
            if (getEtld1(extractHost(page.url())) === siteEtld) {
              await inspectCurrentPage();
            }
          }
        }
        // Tap player/content center + bottom zone on inner page to trigger play-page traps/redirects!
        await page.touchscreen.tap(195, 250).catch(() => {});
        await page.waitForTimeout(800);
        if (getEtld1(extractHost(page.url())) === siteEtld) {
          await page.touchscreen.tap(195, 760).catch(() => {});
          await page.waitForTimeout(800);
        }
      }
    }
  } catch {} finally {
    await ctx.close().catch(() => {});
  }
  return { domRows, netRows };
}

async function crawlWithTimeout(browser, site, uaName, teacher, timeoutMs = 28000) {
  let t;
  const tp = new Promise((res) => { t = setTimeout(() => res({ domRows: [], netRows: [] }), timeoutMs); });
  const r = await Promise.race([crawlOneDeep(browser, site, uaName, teacher), tp]);
  clearTimeout(t);
  return r;
}

function selectTargetSites() {
  const rows = fs.readFileSync(CORPUS_2000, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.ok);
  const picked = new Map();
  const add = (r, tag) => {
    if (!r.etld || picked.has(r.etld)) return;
    picked.set(r.etld, { url: r.url, etld: r.etld, vertical: r.vertical, region: r.region, tag });
  };

  // 1. All sites with any real hijack signal (overlays, popups, redirects, WS, high-port, hijack scripts)
  for (const r of rows) {
    const hasSignal =
      (r.popups?.length || 0) > 0 ||
      (r.redirects?.length || 0) > 0 ||
      (r.webSockets?.length || 0) > 0 ||
      (r.overlays?.length || 0) > 0 ||
      (r.listeners?.length || 0) > 0 ||
      (r.suspiciousScripts || []).some((s) => s.hasHijackSig || (s.port > 0 && s.port !== 80 && s.port !== 443));
    if (hasSignal) add(r, 'hijack_signal');
  }
  // 2. ALL live CN vertical sites (movie/anime/novel/manga) for deep inner-page CN coverage!
  for (const r of rows) {
    if (r.region === 'cn') add(r, 'cn_vertical');
  }
  // 3. Add up to 120 clean global vertical sites (30 per vertical) for balanced hard-negative DOM & Net diversity
  const cleanCaps = { movie_tv: 35, anime: 30, manga: 30, novel: 30 };
  for (const r of rows) {
    if (picked.has(r.etld)) continue;
    const v = r.vertical || 'movie_tv';
    if ((cleanCaps[v] || 0) > 0) {
      cleanCaps[v]--;
      add(r, 'clean_vertical');
    }
  }
  return [...picked.values()].slice(0, 620);
}

async function main() {
  await fsp.mkdir(CLEAN_RAW_DIR, { recursive: true });
  const targets = selectTargetSites();
  console.log(`[v13-deep] Selected ${targets.length} high-value mobile vertical sites (hijack + all CN + clean controls)...`);

  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const domStream = fs.createWriteStream(OUT_DOM, { flags: 'w' });
  const netStream = fs.createWriteStream(OUT_NET, { flags: 'w' });

  const BATCH = 140;
  const CONC = 12;
  let done = 0, domPos = 0, domNeg = 0, netPos = 0, netNeg = 0;
  const t0 = Date.now();

  for (let b = 0; b < targets.length; b += BATCH) {
    const slice = targets.slice(b, b + BATCH);
    const browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--disable-popup-blocking', '--disable-gpu', '--disable-dev-shm-usage']
    });
    let cursor = 0;
    await Promise.all(
      Array.from({ length: CONC }, async () => {
        while (cursor < slice.length) {
          const i = cursor++;
          const site = slice[i];
          const uaName = UA_CYCLE[(b + i) % UA_CYCLE.length];
          const { domRows, netRows } = await crawlWithTimeout(browser, site, uaName, teacher, 28000);
          for (const d of domRows) {
            domStream.write(JSON.stringify(d) + '\n');
            if (d.label === 1) domPos++; else domNeg++;
          }
          for (const n of netRows) {
            netStream.write(JSON.stringify(n) + '\n');
            if (n.label === 1) netPos++; else netNeg++;
          }
          done++;
          if (done % 50 === 0 || done === targets.length) {
            const m = ((Date.now() - t0) / 60000).toFixed(1);
            console.log(`  [v13-deep] ${done}/${targets.length} (${m}m) | DOM pos=${domPos} neg=${domNeg} | NET pos=${netPos} neg=${netNeg}`);
          }
        }
      })
    );
    await browser.close().catch(() => {});
  }

  await new Promise((r) => domStream.end(r));
  await new Promise((r) => netStream.end(r));
  console.log(`\n[v13-deep] DONE! DOM(pos=${domPos}, neg=${domNeg}) -> ${OUT_DOM} | NET(pos=${netPos}, neg=${netNeg}) -> ${OUT_NET}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
