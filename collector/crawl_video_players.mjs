#!/usr/bin/env node
/**
 * Deep 2-hop Video Playback Page Survey & Collector (Mobile + Desktop):
 *   1. Visits ~45 diverse anime / movie / TV / video streaming sites (dm84.top + movie_sites.json + mainstream video sites).
 *   2. Follows up to 2 hops (homepage -> detail page -> actual video play page) so the real video player loads!
 *   3. Audits how each site embeds its video player (cross-origin iframe, same-origin iframe, native <video>, wrapper divs, episode lists).
 *   4. Extracts rich DOM features (including fullscreen/media iframe signals) and saves:
 *        - data/clean_raw/video_players_dom.jsonl  (video players + wrapper divs + episode lists as label=0, real page ads as label=1)
 *        - data/clean_raw/video_players_net.jsonl  (player iframes/JS/streams as label=0, ad/tracker reqs as label=1)
 *        - data/clean_raw/video_player_survey.json (human-readable anatomy summary of similar video sites)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const RULES_DIR = path.join(DATA_DIR, 'rules');
const OUT_DIR = path.join(DATA_DIR, 'clean_raw');
const MOVIE_SITES_PATH = path.join(__dirname, 'movie_sites.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 6);

const EXTRA_VIDEO_SITES = [
  'https://dm84.top/',
  'https://www.dm84.net/',
  'https://www.agedm.org/',
  'https://www.yhdmz.org/',
  'https://www.girigirilove.com/',
  'https://www.mandao.tv/',
  'https://m.bilibili.com/',
  'https://www.acfun.cn/',
  'https://www.dailymotion.com/',
  'https://vimeo.com/watch',
  'https://www.ted.com/talks',
  'https://www.iq.com/',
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
  'https://zhuiju.me/'
];

const VIEWPORTS = [
  {
    name: 'mobile',
    width: 390,
    height: 844,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  },
  {
    name: 'desktop',
    width: 1440,
    height: 900,
    isMobile: false,
    hasTouch: false,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
  }
];

function pickNextHopLink({ pageEtld, stage }) {
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    return p.length <= 2 ? h.toLowerCase() : p.slice(-2).join('.');
  };
  const PLAY_STRONG = /(\/p\/|vodplay|\/play\/|\/play-|\/watch\/|\/video\/|\/bangumi\/play|\/talks\/|\/v\/BV|-\d+-\d+\.html|episode)/i;
  const DETAIL_HINT = /(\/v\/|voddetail|\/detail\/|\/show\/|\/movie\/|\/anime\/|\/drama\/|\/tv\/|\/film\/|\/ac\d+|\/video\/)/i;
  const BAD_HINT = /(login|register|signup|about|privacy|terms|contact|dmca|search|tag|category|download|app|apk|javascript:|#|mailto:)/i;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  const scored = [];
  for (const a of anchors) {
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD_HINT.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http')) continue;
    if (getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/' || u.pathname.length < 3) continue;
    let score = 0;
    const text = (a.innerText || a.textContent || '').trim();
    if (PLAY_STRONG.test(u.pathname + u.search)) score += stage === 'play' ? 10 : 5;
    if (DETAIL_HINT.test(u.pathname)) score += stage === 'detail' ? 5 : 2;
    if (stage === 'play' && /^(第?\d+集?|EP\s?\d+|HD|BD|正片|播放|立即播放|\d{1,4})$/i.test(text)) score += 8;
    if (a.querySelector('img')) score += stage === 'detail' ? 3 : 0;
    if (/\d{2,}/.test(u.pathname)) score += 2;
    if (score >= 4) scored.push({ href: u.href, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.length > 0 ? scored[0].href : '';
}

function extractPlaybackPageDom({ domainSelectors, globalSelectors, blockedUrls, pageHost, viewportName }) {
  const titleLower = (document.title || '').toLowerCase();
  if (
    titleLower.includes('just a moment') ||
    titleLower.includes('attention required') ||
    document.querySelector('#cf-challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')
  ) {
    return { skipped: true, survey: null, records: [] };
  }

  const blockedUrlSet = new Set(blockedUrls);
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'].includes(l2) && p.length >= 3) {
      return p.slice(-3).join('.');
    }
    return l2;
  };
  const pageEtld = getEtld(pageHost);
  const safeHost = (raw) => { try { return new URL(raw, location.href).hostname.toLowerCase(); } catch { return ''; } };
  const safeHref = (raw) => { try { return new URL(raw, location.href).href; } catch { return ''; } };

  const KNOWN_AD_IFRAME_RE = /(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adnxs\.com|criteo\.|taboola\.com|outbrain\.com|pos\.baidu\.com|cpro\.|eclick\.|alimama\.|tanx\.|popads\.|exoclick\.|juicyads\.|mgid\.com|revcontent\.|\/adserver|\/ads\/|\/pagead\/|ad_slot|adunit)/i;
  const PLAYER_HINT_RE = /(player|\/play\b|\/embed\b|\/jx\b|[./]jx\.|dplayer|artplayer|jwplayer|videojs|m3u8|youtube\.com|youtu\.be|bilibili\.com|vimeo\.com|dailymotion\.com|iqiyi\.com|youku\.com|v\.qq\.com|mgtv\.com|acfun\.cn)/i;
  const AD_BADGE_RE = /(?:^|[\s·|•[(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\])）】])/i;

  const isVideoPlayerIframe = (fr) => {
    const src = (fr.getAttribute('src') || fr.getAttribute('data-src') || '').trim();
    if (src && KNOWN_AD_IFRAME_RE.test(src)) return false;
    if (src && blockedUrlSet.has(safeHref(src))) return false;
    const r = fr.getBoundingClientRect();
    if (r.width < 200 || r.height < 115) return false;
    const allow = (fr.getAttribute('allow') || '').toLowerCase();
    const hasFs =
      fr.hasAttribute('allowfullscreen') ||
      fr.hasAttribute('webkitallowfullscreen') ||
      fr.hasAttribute('mozallowfullscreen') ||
      /\b(fullscreen|encrypted-media|picture-in-picture)\b/.test(allow);
    if (hasFs) return true;
    const idCls = `${fr.id || ''} ${typeof fr.className === 'string' ? fr.className : ''} ${fr.parentElement?.id || ''} ${typeof fr.parentElement?.className === 'string' ? fr.parentElement.className : ''}`;
    if (PLAYER_HINT_RE.test(src) || /(player|playbox|p_box|video[-_]?box|vod[-_]?play|macplayer)/i.test(idCls)) return true;
    const aspect = r.width / Math.max(r.height, 1);
    const cs = getComputedStyle(fr);
    if (cs.position !== 'fixed' && r.width >= Math.min(vw * 0.72, 320) && r.height >= 150 && aspect >= 1.25 && aspect <= 2.35) {
      return true;
    }
    return false;
  };

  // 1. Survey all video players on page
  const playerIframes = Array.from(document.querySelectorAll('iframe')).filter(isVideoPlayerIframe);
  const nativeVideos = Array.from(document.querySelectorAll('video')).filter(v => {
    const r = v.getBoundingClientRect();
    return r.width >= 180 && r.height >= 100;
  });

  const survey = {
    url: location.href,
    host: pageHost,
    viewport: viewportName,
    nativeVideoCount: nativeVideos.length,
    playerIframes: playerIframes.map(fr => {
      const r = fr.getBoundingClientRect();
      const p = fr.parentElement;
      const src = fr.getAttribute('src') || '';
      const h = safeHost(src);
      return {
        srcHost: h,
        crossOrigin: Boolean(h && getEtld(h) !== pageEtld),
        allowFullscreen: fr.hasAttribute('allowfullscreen') || fr.hasAttribute('webkitallowfullscreen') || /\bfullscreen\b/i.test(fr.getAttribute('allow') || ''),
        allow: (fr.getAttribute('allow') || '').slice(0, 80),
        w: Math.round(r.width),
        h: Math.round(r.height),
        aspect: Number((r.width / Math.max(r.height, 1)).toFixed(2)),
        parentTag: p ? p.tagName.toLowerCase() : '',
        parentClass: p && typeof p.className === 'string' ? p.className.slice(0, 60) : ''
      };
    })
  };

  // Protected set: player iframes + their 1-2 ancestor wrapper divs + native video wrappers
  const playerElements = new Set();
  for (const fr of playerIframes) {
    playerElements.add(fr);
    if (fr.parentElement && !['BODY', 'HTML', 'MAIN'].includes(fr.parentElement.tagName)) {
      playerElements.add(fr.parentElement);
      const gp = fr.parentElement.parentElement;
      if (gp && !['BODY', 'HTML', 'MAIN'].includes(gp.tagName)) {
        const gpr = gp.getBoundingClientRect();
        if (gpr.height <= vh * 0.85) playerElements.add(gp);
      }
    }
  }
  for (const v of nativeVideos) {
    if (v.parentElement && !['BODY', 'HTML', 'MAIN'].includes(v.parentElement.tagName)) {
      playerElements.add(v.parentElement);
    }
  }

  // 2. Collect real ads (positive samples)
  const posMap = new Map();
  const markPos = (el, source) => {
    if (!el || !(el instanceof Element)) return;
    const tag = el.tagName.toLowerCase();
    if (['html', 'body', 'head', 'script', 'style', 'link', 'meta', 'noscript', 'video'].includes(tag)) return;
    if (playerElements.has(el)) return;
    if (el.querySelector('video, main, nav, header, footer')) return;
    for (const p of playerElements) {
      if (el.contains(p)) return;
    }
    if (!posMap.has(el)) posMap.set(el, source);
  };

  for (const sel of [...domainSelectors.slice(0, 120), ...globalSelectors.slice(0, 200)]) {
    try {
      const found = document.querySelectorAll(sel);
      for (let i = 0; i < Math.min(found.length, 10); i++) markPos(found[i], 'cosmetic_rule');
    } catch {}
  }

  for (const el of document.querySelectorAll('iframe, img, a[href]')) {
    const rawUrl = el.getAttribute('src') || el.getAttribute('href') || '';
    const full = safeHref(rawUrl);
    if (full && blockedUrlSet.has(full)) {
      let target = el;
      if (el.tagName !== 'IFRAME' && el.parentElement && !['BODY', 'MAIN', 'HTML'].includes(el.parentElement.tagName)) {
        const pr = el.parentElement.getBoundingClientRect();
        if (pr.width <= vw * 0.98 && pr.height <= vh * 0.75) target = el.parentElement;
      }
      markPos(target, 'network_backed_dom');
    }
  }

  for (const el of document.querySelectorAll('div, aside, section, ins, a')) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width < 30 || r.height < 20 || r.height > vh * 0.85) continue;
    const txt = (el.innerText || '').trim();
    if ((cs.position === 'fixed' || cs.position === 'sticky') && r.height <= vh * 0.35 && AD_BADGE_RE.test(txt) && txt.length <= 120) {
      markPos(el, 'floating_ad_badge');
    }
  }

  // Helper to extract full feature dict (with new v6 iframe & list signals!)
  const extractRec = (el, label, labelSource) => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 28 || rect.height < 20) return null;
    if (rect.width > vw * 0.99 && rect.height > vh * 0.92) return null;

    const tag = el.tagName.toLowerCase();
    let depth = 0;
    let p = el.parentElement;
    while (p && depth < 32) { depth++; p = p.parentElement; }

    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const links = el.querySelectorAll('a[href]');
    const imgs = el.querySelectorAll('img');
    const iframes = el.querySelectorAll('iframe');
    const videos = el.querySelectorAll('video, canvas');

    let crossOriginLinks = 0, hasTargetBlank = 0, hasRelSponsored = 0, hasRelNofollow = 0;
    const linkTokens = [];
    if (tag === 'a' && el.getAttribute('href')) {
      const href = el.getAttribute('href');
      const h = safeHost(href);
      if (h && getEtld(h) !== pageEtld) crossOriginLinks++;
      if ((el.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('sponsored')) hasRelSponsored = 1;
      if (rel.includes('nofollow')) hasRelNofollow = 1;
      linkTokens.push(safeHref(href).slice(0, 120));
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

    // Rich iframe inspection (for BOTH self=iframe and wrapper divs containing iframe!)
    let crossOriginIframe = 0;
    let hasFullscreenIframe = 0;
    let iframeAllowMedia = 0;
    let iframeMaxW = 0;
    let iframeMaxH = 0;
    const extraIframeAttrs = [];

    const inspectIframe = (fr) => {
      const src = fr.getAttribute('src') || fr.getAttribute('data-src') || '';
      const h = safeHost(src);
      if (h && getEtld(h) !== pageEtld) crossOriginIframe = 1;
      if (linkTokens.length < 6 && src) linkTokens.push(safeHref(src).slice(0, 120));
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
        extraIframeAttrs.push('allow:' + allow.slice(0, 40));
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

    const attrNames = [...extraIframeAttrs];
    let hasDataAdAttr = 0;
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      const an = a.name.toLowerCase();
      if (an.startsWith('data-') || an === 'aria-label' || an === 'role' || an === 'name' || an === 'allowfullscreen' || an === 'allow') {
        attrNames.push(an === 'aria-label' || an === 'role' || an === 'allow' ? `${an}:${a.value.slice(0, 40)}` : an);
      }
      if (/^data-(ad|google|slot|sponsor|promo|banner|dfp|gpt|bid|native|campaign)/i.test(an)) {
        hasDataAdAttr = 1;
      }
    }

    const zRaw = parseInt(style.zIndex || '0', 10);
    return {
      siteDomain: pageEtld,
      pageUrl: location.href.slice(0, 200),
      viewport: viewportName,
      vw,
      vh,
      tag,
      id: (el.id || '').slice(0, 80),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
      attrs: attrNames.slice(0, 18).join(' '),
      links: linkTokens.join(' '),
      imgs: imgTokens.join(' '),
      text: rawText.slice(0, 260),
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      position: style.position || 'static',
      zIndex: Number.isFinite(zRaw) ? zRaw : 0,
      opacity: parseFloat(style.opacity || '1') || 1,
      hasShadowOrBorder:
        (style.boxShadow && style.boxShadow !== 'none') ||
        (parseFloat(style.borderTopWidth || '0') > 0 && style.borderTopStyle !== 'none') ? 1 : 0,
      depth,
      childCount: el.childElementCount,
      textLen: rawText.length,
      linkCount: links.length + (tag === 'a' ? 1 : 0),
      crossOriginLinks,
      imgCount: imgs.length + (tag === 'img' ? 1 : 0),
      imgAreaRatio: rect.width * rect.height > 0 ? Math.min(2, imgArea / (rect.width * rect.height)) : 0,
      iframeCount: iframes.length + (tag === 'iframe' ? 1 : 0),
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
      hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0,
      label,
      labelSource
    };
  };

  const records = [];
  const emitted = new Set();

  // Emit all player iframes + wrappers as high-value label=0 negatives!
  for (const el of playerElements) {
    const rec = extractRec(el, 0, el.tagName === 'IFRAME' ? 'video_player_iframe' : 'video_player_wrapper');
    if (rec) { records.push(rec); emitted.add(el); }
  }

  // Emit all detected real ads as label=1 positives!
  for (const [el, src] of posMap.entries()) {
    if (emitted.has(el)) continue;
    const rec = extractRec(el, 1, src);
    if (rec) { records.push(rec); emitted.add(el); }
  }

  // Emit up to 24 clean episode/list <li> buttons & 20 clean content blocks as label=0 negatives
  const allLis = Array.from(document.querySelectorAll('li')).filter(el => !posMap.has(el) && !emitted.has(el));
  let liAdded = 0;
  for (let i = 0; i < allLis.length && liAdded < 24; i += Math.max(1, Math.floor(allLis.length / 24))) {
    const el = allLis[i];
    if (AD_BADGE_RE.test(el.innerText || '')) continue;
    const rec = extractRec(el, 0, 'video_page_li');
    if (rec) { records.push(rec); emitted.add(el); liAdded++; }
  }

  const cleanBlocks = Array.from(document.querySelectorAll('div, section, article, figure')).filter(
    el => !posMap.has(el) && !emitted.has(el) && !Array.from(posMap.keys()).some(p => el.contains(p))
  );
  let blkAdded = 0;
  for (let i = 0; i < cleanBlocks.length && blkAdded < 18; i += Math.max(1, Math.floor(cleanBlocks.length / 18))) {
    const el = cleanBlocks[i];
    const rec = extractRec(el, 0, 'video_page_clean');
    if (rec) { records.push(rec); emitted.add(el); blkAdded++; }
  }

  return { skipped: false, survey, records };
}

async function main() {
  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  let sites = [...EXTRA_VIDEO_SITES];
  try {
    const ms = JSON.parse(await fs.readFile(MOVIE_SITES_PATH, 'utf8'));
    const seen = new Set(sites.map(u => getEtld1(extractHost(u))));
    for (const s of ms.sites || []) {
      const etld = getEtld1(extractHost(s.url));
      if (!seen.has(etld) && sites.length < 48) {
        seen.add(etld);
        sites.push(s.url);
      }
    }
  } catch {}

  console.log(`[video-survey] Crawling ${sites.length} video/anime/movie sites (2 hops deep, mobile+desktop)...`);
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  const allDom = [];
  const allNet = [];
  const surveys = [];
  let done = 0;

  async function crawlSite(homeUrl) {
    const etld = getEtld1(extractHost(homeUrl));
    const ctx = await browser.newContext({
      viewport: { width: VIEWPORTS[0].width, height: VIEWPORTS[0].height },
      userAgent: VIEWPORTS[0].userAgent,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true
    });
    try {
      const page = await ctx.newPage();
      await page.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 16000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const realEtld = getEtld1(extractHost(page.url())) || etld;

      // Hop 1 -> detail or play page
      let targetUrl = page.url();
      const hop1 = await page.evaluate(pickNextHopLink, { pageEtld: realEtld, stage: 'detail' }).catch(() => '');
      if (hop1) {
        await page.goto(hop1, { waitUntil: 'domcontentloaded', timeout: 16000 }).catch(() => {});
        await page.waitForTimeout(1500);
        targetUrl = page.url();
        // Hop 2 -> actual episode play page
        const hop2 = await page.evaluate(pickNextHopLink, { pageEtld: realEtld, stage: 'play' }).catch(() => '');
        if (hop2 && hop2 !== targetUrl) {
          targetUrl = hop2;
        }
      }
      await ctx.close();

      // Now visit targetUrl cleanly on BOTH mobile and desktop viewports and collect DOM + Net!
      for (const vp of VIEWPORTS) {
        const vctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          userAgent: vp.userAgent,
          isMobile: vp.isMobile,
          hasTouch: vp.hasTouch,
          ignoreHTTPSErrors: true
        });
        try {
          const vpage = await vctx.newPage();
          const reqs = [];
          const blockedUrls = [];
          vpage.on('request', (req) => {
            const url = req.url();
            if (!url.startsWith('http')) return;
            const rt = req.resourceType();
            const is3p = isThirdPartyRequest(url, targetUrl) ? 1 : 0;
            const res = teacher.matchNetwork(url, targetUrl, rt);
            const isMediaUrl = /\.(m3u8|ts|m4s|mp4|mpd|webm|flv|mp3|aac)(\?|$)/i.test(url);
            const label = (!isMediaUrl && res.blocked) ? 1 : 0;
            if (label === 1) blockedUrls.push(url);
            reqs.push({
              siteDomain: realEtld,
              pageUrl: targetUrl.slice(0, 200),
              url: url.slice(0, 400),
              resourceType: isMediaUrl ? 'media' : rt,
              isThirdParty: is3p,
              label,
              labelSource: label === 1 ? 'rule_network_clean' : 'video_page_benign'
            });
          });
          await vpage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 18000 }).catch(() => {});
          await vpage.waitForTimeout(2800);

          const pageHost = extractHost(vpage.url()) || extractHost(targetUrl);
          const { domainSelectors, globalSelectors } = teacher.getCosmeticSelectorsForHost(pageHost);
          const extracted = await vpage.evaluate(extractPlaybackPageDom, {
            domainSelectors,
            globalSelectors,
            blockedUrls,
            pageHost,
            viewportName: vp.name
          }).catch(() => ({ skipped: true, survey: null, records: [] }));

          if (!extracted.skipped) {
            if (extracted.survey) surveys.push(extracted.survey);
            for (const r of extracted.records) allDom.push(r);
            // Deduplicate & keep up to 40 net requests per page
            const seenU = new Set();
            for (const n of reqs) {
              if (seenU.has(n.url)) continue;
              seenU.add(n.url);
              allNet.push(n);
              if (seenU.size >= 40) break;
            }
          }
        } finally {
          await vctx.close();
        }
      }
    } catch {
      await ctx.close().catch(() => {});
    }
    done++;
    if (done % 6 === 0 || done === sites.length) {
      const playersFound = surveys.reduce((s, x) => s + x.playerIframes.length + x.nativeVideoCount, 0);
      console.log(`[video-survey] ${done}/${sites.length} sites | dom=${allDom.length} net=${allNet.length} playersFound=${playersFound}`);
    }
  }

  let cursor = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < sites.length) {
      const idx = cursor++;
      await crawlSite(sites[idx]);
    }
  });
  await Promise.all(workers);
  await browser.close();

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(
    path.join(OUT_DIR, 'video_players_dom.jsonl'),
    allDom.map(r => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(OUT_DIR, 'video_players_net.jsonl'),
    allNet.map(r => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(OUT_DIR, 'video_player_survey.json'),
    JSON.stringify(surveys, null, 2),
    'utf8'
  );

  // Print concise anatomy summary!
  const withIframePlayer = surveys.filter(s => s.playerIframes.length > 0);
  const withNativeVideo = surveys.filter(s => s.nativeVideoCount > 0);
  const crossOriginIframes = surveys.flatMap(s => s.playerIframes).filter(f => f.crossOrigin);
  const fsIframes = surveys.flatMap(s => s.playerIframes).filter(f => f.allowFullscreen);
  const domBySrc = {};
  for (const r of allDom) domBySrc[r.labelSource] = (domBySrc[r.labelSource] || 0) + 1;
  console.log('\n=== VIDEO STREAMING SITE ANATOMY SURVEY ===');
  console.log(`Pages surveyed: ${surveys.length} | With iframe player: ${withIframePlayer.length} | With native <video>: ${withNativeVideo.length}`);
  console.log(`Total player iframes: ${surveys.flatMap(s => s.playerIframes).length} | Cross-origin: ${crossOriginIframes.length} | Has allowfullscreen: ${fsIframes.length}`);
  console.log('DOM sample breakdown:', domBySrc);
  for (const s of withIframePlayer.slice(0, 15)) {
    const f = s.playerIframes[0];
    console.log(`  [${s.viewport}] ${s.host} -> iframe host=${f.srcHost} 3p=${f.crossOrigin} fs=${f.allowFullscreen} ${f.w}x${f.h} (ar=${f.aspect}) parent=<${f.parentTag}.${f.parentClass}>`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
