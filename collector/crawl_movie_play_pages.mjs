#!/usr/bin/env node
/**
 * Deep video-play / episode-detail page crawler for our 100 live movie/TV streaming sites.
 * Navigates from each site homepage into a real internal movie/episode watch page (where
 * streaming sites inject their heaviest player-top/bottom GIF banners, floating couplets,
 * sticky download bars, and overlay popups!) across Desktop + Mobile viewports.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const RULES_DIR = path.join(DATA_DIR, 'rules');
const OUT_DIR = path.join(DATA_DIR, 'movie_raw');
const SITES_PATH = path.join(__dirname, 'movie_sites.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 8);

const VIEWPORTS = [
  {
    name: 'desktop',
    width: 1440,
    height: 900,
    isMobile: false,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
  },
  {
    name: 'mobile',
    width: 390,
    height: 844,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; HarmonyOS; MollyBrowser) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36'
  }
];

function findInnerPlayLink(pageEtld) {
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    return p.length <= 2 ? h.toLowerCase() : p.slice(-2).join('.');
  };
  const PLAY_HINT = /(voddetail|vodplay|play|watch|movie|video|film|tv|series|drama|anime|episode|detail|show|\/v\/|\/d\/|\/p\/)/i;
  const BAD_HINT = /(login|register|signup|about|privacy|terms|contact|dmca|search|tag|category|javascript:|#)/i;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  const scored = [];
  for (const a of anchors) {
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD_HINT.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http')) continue;
    if (getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/' || u.pathname.length < 4) continue;
    let score = 0;
    if (PLAY_HINT.test(u.pathname)) score += 3;
    if (a.querySelector('img')) score += 2;
    if (/\d{2,}/.test(u.pathname)) score += 2;
    if (score >= 3) scored.push({ href: u.href, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.length > 0 ? scored[0].href : '';
}

function streamingDomExtractor({ domainSelectors, globalSelectors, blockedUrls, pageHost, viewportName }) {
  const titleLower = (document.title || '').toLowerCase();
  if (
    titleLower.includes('just a moment') ||
    titleLower.includes('attention required') ||
    document.querySelector('#cf-challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')
  ) {
    return { skippedChallenge: true, records: [] };
  }

  const blockedUrlSet = new Set(blockedUrls);
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;

  const getEtld = (h) => {
    if (!h) return '';
    const parts = h.toLowerCase().split('.');
    if (parts.length <= 2) return h.toLowerCase();
    const l2 = parts.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'].includes(l2) && parts.length >= 3) {
      return parts.slice(-3).join('.');
    }
    return l2;
  };
  const pageEtld = getEtld(pageHost);
  const safeHost = (raw) => { try { return new URL(raw, location.href).hostname.toLowerCase(); } catch { return ''; } };
  const safeHref = (raw) => { try { return new URL(raw, location.href).href; } catch { return ''; } };

  const posMap = new Map();
  const markPos = (el, source, matchedByRule) => {
    if (!el || !(el instanceof Element)) return;
    const tag = el.tagName.toLowerCase();
    if (['html', 'body', 'head', 'script', 'style', 'link', 'meta', 'noscript', 'video'].includes(tag)) return;
    if (el.querySelector('video, main, nav, header, footer')) return;
    const prev = posMap.get(el);
    if (!prev) posMap.set(el, { source, matchedByRule });
    else if (matchedByRule && !prev.matchedByRule) prev.matchedByRule = true;
  };

  const applySelectors = (sels, source, maxHits) => {
    let hits = 0;
    for (let i = 0; i < sels.length && hits < maxHits; i++) {
      try {
        const found = document.querySelectorAll(sels[i]);
        for (let j = 0; j < found.length && j < 20; j++) {
          markPos(found[j], source, true);
          hits++;
        }
      } catch {}
    }
  };
  applySelectors(domainSelectors, 'cosmetic_domain', 80);
  applySelectors(globalSelectors, 'cosmetic_global', 80);

  const mediaNodes = document.querySelectorAll('iframe[src], img[src], a[href], ins');
  for (let i = 0; i < mediaNodes.length; i++) {
    const el = mediaNodes[i];
    const tag = el.tagName.toLowerCase();
    if (tag === 'ins' && (el.className || '').toString().toLowerCase().includes('adsbygoogle')) {
      markPos(el, 'disclosure_slot', true);
      continue;
    }
    const rawUrl = tag === 'a' ? el.getAttribute('href') : el.getAttribute('src');
    if (!rawUrl || rawUrl.startsWith('javascript:') || rawUrl.startsWith('#') || rawUrl.startsWith('data:')) continue;
    const abs = safeHref(rawUrl);
    if (blockedUrlSet.has(abs)) {
      let target = el;
      const r0 = el.getBoundingClientRect();
      let p = el.parentElement;
      for (let step = 0; step < 2 && p && p !== document.body; step++) {
        const pr = p.getBoundingClientRect();
        if (
          pr.width > 0 && pr.height > 0 &&
          pr.width <= vw * 0.96 && pr.height <= vh * 0.85 &&
          pr.width * pr.height <= Math.max(r0.width * r0.height * 2.5, 420 * 320) &&
          p.querySelectorAll('article, main, nav, video').length === 0
        ) {
          target = p;
          p = p.parentElement;
        } else break;
      }
      markPos(target, 'network_backed_dom', true);
    }
  }

  const BADGE_RE = /^(广告|推广|赞助|商业推广|品牌广告|跳过广告|ad|ads|sponsored|advertisement|promoted)$/i;
  const smallEls = document.querySelectorAll('span, div, a, em, i, small, label, p');
  let badgeHits = 0;
  for (let i = 0; i < smallEls.length && badgeHits < 30; i++) {
    const el = smallEls[i];
    if (el.children.length > 1) continue;
    const txt = (el.textContent || '').trim();
    if (!txt || txt.length > 16 || !BADGE_RE.test(txt)) continue;
    const br = el.getBoundingClientRect();
    if (br.width <= 0 || br.height <= 0 || br.width > 120 || br.height > 40) continue;
    let cur = el.parentElement;
    for (let d = 0; d < 4 && cur && cur !== document.body; d++) {
      const cr = cur.getBoundingClientRect();
      if (
        cr.width >= 100 && cr.height >= 40 &&
        cr.width <= vw * 0.98 && cr.height <= vh * 0.75 &&
        cur.querySelectorAll('main, nav, header, footer, video').length === 0 &&
        cur.querySelector('a[href], img, iframe') !== null
      ) {
        markPos(cur, 'disclosure_badge', false);
        badgeHits++;
        break;
      }
      cur = cur.parentElement;
    }
  }

  const SAFE_SOCIAL_HOSTS = new Set([
    'github.com', 'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'youtube.com',
    't.me', 'telegram.me', 'discord.gg', 'discord.com', 'reddit.com', 'imdb.com',
    'themoviedb.org', 'douban.com', 'weibo.com', 'bilibili.com', 'apple.com', 'google.com'
  ]);

  const extAnchors = document.querySelectorAll('a[href]');
  let streamBannerHits = 0;
  for (let i = 0; i < extAnchors.length && streamBannerHits < 45; i++) {
    const a = extAnchors[i];
    if (a.closest('nav, header, footer')) continue;
    const href = a.getAttribute('href') || '';
    if (!href.startsWith('http')) continue;
    const h = safeHost(href);
    const etld = getEtld(h);
    if (!etld || etld === pageEtld || SAFE_SOCIAL_HOSTS.has(etld)) continue;
    const img = a.querySelector('img');
    if (!img) continue;
    const r = a.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const bw = Math.max(r.width, ir.width);
    const bh = Math.max(r.height, ir.height);
    if (bw < 80 || bh < 32) continue;
    const src = (img.getAttribute('src') || img.getAttribute('data-src') || '').toLowerCase();
    const isGif = src.includes('.gif');
    const ratio = bw / Math.max(bh, 1);
    const isWideBanner = ratio >= 3.0 && bw >= 240 && bh <= 220;
    const isCouplet = ratio <= 0.48 && bh >= 200 && bw <= 220;
    const st = window.getComputedStyle(a);
    const pst = a.parentElement ? window.getComputedStyle(a.parentElement) : null;
    const isFloating =
      st.position === 'fixed' || st.position === 'sticky' ||
      (pst && (pst.position === 'fixed' || pst.position === 'sticky'));
    if (isGif || isWideBanner || isCouplet || isFloating) {
      let target = a;
      if (a.parentElement && a.parentElement !== document.body && a.parentElement.childElementCount <= 3) {
        const pr = a.parentElement.getBoundingClientRect();
        if (pr.width <= vw * 0.99 && pr.height <= Math.max(bh * 1.5, 260) && !a.parentElement.querySelector('nav, main, video')) {
          target = a.parentElement;
        }
      }
      if (!posMap.has(target)) {
        markPos(target, isFloating ? 'zero_rule_stream_float' : 'zero_rule_stream_banner', false);
        streamBannerHits++;
      }
    }
  }

  const fixedCandidates = document.querySelectorAll('div, aside, section');
  let floatHits = 0;
  for (let i = 0; i < fixedCandidates.length && floatHits < 25; i++) {
    const el = fixedCandidates[i];
    if (posMap.has(el) || el.closest('nav, header, footer')) continue;
    const st = window.getComputedStyle(el);
    if (st.position !== 'fixed' && st.position !== 'sticky') continue;
    const z = parseInt(st.zIndex || '0', 10) || 0;
    if (z < 50) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 40 || (r.width > vw * 0.99 && r.height > vh * 0.92)) continue;
    if (el.querySelector('video, nav, form')) continue;
    let hasExtAdTarget = false;
    for (const fr of el.querySelectorAll('iframe[src]')) {
      const fh = getEtld(safeHost(fr.getAttribute('src') || ''));
      if (fh && fh !== pageEtld && !SAFE_SOCIAL_HOSTS.has(fh)) { hasExtAdTarget = true; break; }
    }
    if (!hasExtAdTarget) {
      for (const l of el.querySelectorAll('a[href]')) {
        const lh = getEtld(safeHost(l.getAttribute('href') || ''));
        if (lh && lh !== pageEtld && !SAFE_SOCIAL_HOSTS.has(lh)) { hasExtAdTarget = true; break; }
      }
    }
    if (hasExtAdTarget && el.querySelector('img, iframe') !== null) {
      markPos(el, 'zero_rule_stream_overlay', false);
      floatHits++;
    }
  }

  const isVisibleBox = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 28 || r.height < 20) return null;
    if (r.width > vw * 1.05 && r.height > vh * 1.2) return null;
    return { rect: r, style };
  };

  const posElements = new Set(posMap.keys());
  const hasPosOverlap = (el) => {
    let cur = el;
    while (cur && cur !== document.body) {
      if (posElements.has(cur)) return true;
      cur = cur.parentElement;
    }
    for (const p of posElements) if (el.contains(p)) return true;
    return false;
  };

  const extractObservation = (el, label, labelSource, matchedByRule, isProtectedMedia) => {
    const box = isVisibleBox(el);
    if (!box) return null;
    const { rect, style } = box;
    const tag = el.tagName.toLowerCase();
    let depth = 0, p = el.parentElement;
    while (p && depth < 32) { depth++; p = p.parentElement; }
    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const links = el.querySelectorAll('a[href]');
    const imgs = el.querySelectorAll('img');
    const iframes = el.querySelectorAll('iframe');
    const videos = el.querySelectorAll('video, canvas');

    let crossOriginLinks = 0, hasTargetBlank = 0, hasRelSponsored = 0, hasRelNofollow = 0;
    const linkTokens = [];
    if (tag === 'a' && el.getAttribute('href')) {
      const h = safeHost(el.getAttribute('href'));
      if (h && getEtld(h) !== pageEtld) crossOriginLinks++;
      if ((el.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('sponsored')) hasRelSponsored = 1;
      if (rel.includes('nofollow')) hasRelNofollow = 1;
      linkTokens.push(safeHref(el.getAttribute('href')).slice(0, 120));
    }
    for (let i = 0; i < Math.min(links.length, 25); i++) {
      const a = links[i];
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
    }

    let imgArea = 0;
    const imgTokens = [];
    for (let i = 0; i < Math.min(imgs.length, 12); i++) {
      const im = imgs[i];
      const ir = im.getBoundingClientRect();
      imgArea += Math.max(0, ir.width * ir.height);
      const src = im.getAttribute('src') || im.getAttribute('data-src') || '';
      if (imgTokens.length < 4 && src && !src.startsWith('data:')) imgTokens.push(safeHref(src).slice(0, 120));
      const alt = (im.getAttribute('alt') || '').trim();
      if (alt && imgTokens.length < 6) imgTokens.push(`alt:${alt.slice(0, 40)}`);
    }
    if (tag === 'img') {
      imgArea = Math.max(imgArea, rect.width * rect.height);
      const src = el.getAttribute('src') || '';
      if (src && !src.startsWith('data:')) imgTokens.push(safeHref(src).slice(0, 120));
    }

    let crossOriginIframe = 0;
    if (tag === 'iframe') {
      const h = safeHost(el.getAttribute('src') || '');
      if (h && getEtld(h) !== pageEtld) crossOriginIframe = 1;
      if (el.getAttribute('src')) linkTokens.push(safeHref(el.getAttribute('src')).slice(0, 120));
    }
    for (let i = 0; i < Math.min(iframes.length, 5); i++) {
      const fr = iframes[i];
      const h = safeHost(fr.getAttribute('src') || '');
      if (h && getEtld(h) !== pageEtld) crossOriginIframe = 1;
      if (linkTokens.length < 6 && fr.getAttribute('src')) linkTokens.push(safeHref(fr.getAttribute('src')).slice(0, 120));
    }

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
    let siblingCount = 0, siblingDissimilarity = 0;
    const myClasses = new Set((typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean));
    if (parent && parent.children.length > 1) {
      siblingCount = parent.children.length - 1;
      let diffSum = 0, compared = 0;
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

    const attrNames = [];
    let hasDataAdAttr = 0;
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      const an = a.name.toLowerCase();
      if (an.startsWith('data-') || an === 'aria-label' || an === 'role' || an === 'name') {
        attrNames.push(an === 'aria-label' || an === 'role' ? `${an}:${a.value.slice(0, 40)}` : an);
      }
      if (/^data-(ad|google|slot|sponsor|promo|banner|dfp|gpt|bid|native|campaign)/i.test(an)) hasDataAdAttr = 1;
    }

    const zRaw = parseInt(style.zIndex || '0', 10);
    return {
      label, labelSource,
      matchedByRule: matchedByRule ? 1 : 0,
      isProtectedMedia: isProtectedMedia ? 1 : 0,
      viewport: viewportName,
      vw, vh, tag,
      id: (el.id || '').slice(0, 80),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
      attrs: attrNames.slice(0, 16).join(' '),
      links: linkTokens.join(' '),
      imgs: imgTokens.join(' '),
      text: rawText.slice(0, 260),
      x: Math.round(rect.left), y: Math.round(rect.top),
      w: Math.round(rect.width), h: Math.round(rect.height),
      position: style.position || 'static',
      zIndex: Number.isFinite(zRaw) ? zRaw : 0,
      opacity: parseFloat(style.opacity || '1') || 1,
      hasShadowOrBorder:
        (style.boxShadow && style.boxShadow !== 'none') ||
        (parseFloat(style.borderTopWidth || '0') > 0 && style.borderTopStyle !== 'none') ? 1 : 0,
      depth, childCount: el.childElementCount, textLen: rawText.length,
      linkCount: links.length + (tag === 'a' ? 1 : 0),
      crossOriginLinks,
      imgCount: imgs.length + (tag === 'img' ? 1 : 0),
      imgAreaRatio: rect.width * rect.height > 0 ? Math.min(2, imgArea / (rect.width * rect.height)) : 0,
      iframeCount: iframes.length + (tag === 'iframe' ? 1 : 0),
      crossOriginIframe,
      hasTargetBlank, hasRelSponsored, hasRelNofollow, hasCloseButtonLike,
      siblingCount, siblingDissimilarity: Number(siblingDissimilarity.toFixed(4)),
      hasDataAdAttr,
      hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0
    };
  };

  const records = [];
  for (const [el, meta] of posMap.entries()) {
    if (records.length >= 60) break;
    const obs = extractObservation(el, 1, meta.source, meta.matchedByRule, false);
    if (obs) records.push(obs);
  }

  // Protected video player & episode list items (MUST NOT be hidden!)
  const seenNeg = new Set();
  const protectedMedia = Array.from(document.querySelectorAll('video, [class*="player"], [id*="player"], [class*="episode"], li a[href*="play"], div[class*="vod"], div[class*="movie"]'));
  let mediaNeg = 0;
  for (let i = 0; i < protectedMedia.length && mediaNeg < 25; i++) {
    const el = protectedMedia[i];
    if (seenNeg.has(el) || hasPosOverlap(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 40 || (r.width > vw * 0.99 && r.height > vh * 1.1)) continue;
    const obs = extractObservation(el, 0, 'movie_player_or_poster_neg', false, true);
    if (obs) { records.push(obs); seenNeg.add(el); mediaNeg++; }
  }

  const negCandidates = Array.from(document.querySelectorAll('nav, header, footer, form, article, section, li, div[class]'));
  const stride = Math.max(1, Math.floor(negCandidates.length / 100));
  let negCount = 0;
  for (let i = 0; i < negCandidates.length && negCount < 35; i += stride) {
    const el = negCandidates[i];
    if (seenNeg.has(el) || hasPosOverlap(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 32 || r.height < 22 || (r.width > vw * 0.99 && r.height > vh * 1.1)) continue;
    const obs = extractObservation(el, 0, 'clean_play_dom', false, false);
    if (obs) { records.push(obs); seenNeg.add(el); negCount++; }
  }
  return { skippedChallenge: false, records };
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const siteData = JSON.parse(await fs.readFile(SITES_PATH, 'utf8'));
  const sites = siteData.sites;

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio']
  });

  const netOut = await fs.open(path.join(OUT_DIR, 'movie_play_net.jsonl'), 'w');
  const domOut = await fs.open(path.join(OUT_DIR, 'movie_play_dom.jsonl'), 'w');

  let cursor = 0, done = 0, playPagesFound = 0;
  let totalNet = 0, posNet = 0, totalDom = 0, posDom = 0, rulePos = 0, zeroRulePos = 0, mediaNeg = 0;

  async function worker() {
    while (cursor < sites.length) {
      const site = sites[cursor++];
      // Alternate desktop/mobile per site so play pages cover both viewports in ~90s total!
      const vp = VIEWPORTS[cursor % 2];
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.isMobile,
        hasTouch: Boolean(vp.hasTouch),
        userAgent: vp.userAgent,
        ignoreHTTPSErrors: true
      });
      const page = await context.newPage();

      const netRecords = [];
      const blockedUrls = [];
      const seenUrls = new Set();
      let currentTargetUrl = site.url;

      page.on('request', (req) => {
        const reqUrl = req.url();
        if (!reqUrl.startsWith('http://') && !reqUrl.startsWith('https://')) return;
        if (seenUrls.has(reqUrl)) return;
        seenUrls.add(reqUrl);
        const m = teacher.matchNetwork(reqUrl, currentTargetUrl);
        if (m.blocked) blockedUrls.push(reqUrl);
        netRecords.push({
          url: reqUrl.slice(0, 512),
          pageUrl: currentTargetUrl,
          pageHost: extractHost(currentTargetUrl),
          pageEtld1: getEtld1(extractHost(currentTargetUrl)),
          reqHost: extractHost(reqUrl),
          reqEtld1: getEtld1(extractHost(reqUrl)),
          resourceType: req.resourceType(),
          isThirdParty: isThirdPartyRequest(reqUrl, currentTargetUrl) ? 1 : 0,
          label: m.blocked ? 1 : 0,
          matchedByRule: m.blocked ? 1 : 0,
          labelSource: m.blocked ? m.reason.slice(0, 64) : 'clean_net',
          viewport: vp.name,
          category: site.region + '_play'
        });
      });

      let domRecords = [];
      try {
        await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 12000 });
        await page.waitForTimeout(1000);
        const homeHost = extractHost(page.url() || site.url);
        const playUrl = await page.evaluate(findInnerPlayLink, getEtld1(homeHost));
        if (playUrl) {
          currentTargetUrl = playUrl;
          await page.goto(playUrl, { waitUntil: 'domcontentloaded', timeout: 14000 });
          await page.waitForTimeout(2300);
          await page.evaluate(() => window.scrollBy(0, 600)).catch(() => {});
          await page.waitForTimeout(800);
          const playHost = extractHost(page.url() || playUrl);
          const { domainSelectors, globalSelectors } = teacher.getCosmeticSelectorsForHost(playHost);
          const res = await page.evaluate(streamingDomExtractor, {
            domainSelectors, globalSelectors, blockedUrls, pageHost: playHost, viewportName: vp.name
          });
          if (!res.skippedChallenge) {
            playPagesFound++;
            const pageEtld1 = getEtld1(playHost);
            domRecords = res.records.map((r) => ({ ...r, pageUrl: playUrl, pageHost: playHost, pageEtld1, category: site.region + '_play' }));
          }
        }
      } catch {} finally {
        await context.close().catch(() => {});
      }

      if (netRecords.length) {
        let buf = '';
        for (const r of netRecords) { buf += JSON.stringify(r) + '\n'; totalNet++; if (r.label === 1) posNet++; }
        await netOut.write(buf);
      }
      if (domRecords.length) {
        let buf = '';
        for (const r of domRecords) {
          buf += JSON.stringify(r) + '\n';
          totalDom++;
          if (r.label === 1) { posDom++; if (r.matchedByRule) rulePos++; else zeroRulePos++; }
          else if (r.isProtectedMedia) mediaNeg++;
        }
        await domOut.write(buf);
      }
      done++;
      if (done % 20 === 0 || done === sites.length) {
        console.log(`[movie-play] ${done}/${sites.length} (play_ok=${playPagesFound}) | net=${totalNet} (pos=${posNet}) | dom=${totalDom} (pos=${posDom}: rule=${rulePos}, zero_rule=${zeroRulePos}, media_neg=${mediaNeg})`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  await netOut.close();
  await domOut.close();
  await browser.close();
  console.log(`[movie-play] DONE: play_ok=${playPagesFound}/${sites.length} | net=${totalNet} (pos=${posNet}) | dom=${totalDom} (pos=${posDom}: rule=${rulePos}, zero_rule=${zeroRulePos}, media_neg=${mediaNeg})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
