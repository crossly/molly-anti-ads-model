#!/usr/bin/env node
/**
 * Second-wave deep inner-page crawler (Desktop + Mobile) targeting ad-rich article/detail/tool pages
 * across Chinese & English sites to boost real rendered DOM ad diversity (feed cards, sticky bars,
 * download prompts, sidebars, obfuscated wrappers, and hard negative article/nav/modal elements).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const RULES_DIR = path.join(DATA_DIR, 'rules');
const OUT_DIR = path.join(DATA_DIR, 'raw');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 8);

const DEEP_URLS = [
  // Chinese ad-heavy inner/content pages (tech, tutorials, gaming, news, utilities, forums)
  { url: 'https://www.runoob.com/python3/python3-tutorial.html', category: 'cn_dev' },
  { url: 'https://www.runoob.com/js/js-tutorial.html', category: 'cn_dev' },
  { url: 'https://www.jb51.net/article/250000.htm', category: 'cn_dev' },
  { url: 'https://www.jb51.net/softs/', category: 'cn_download' },
  { url: 'https://www.3dmgame.com/news/', category: 'cn_game' },
  { url: 'https://www.gamersky.com/news/', category: 'cn_game' },
  { url: 'https://www.ali213.net/', category: 'cn_game' },
  { url: 'https://www.ithome.com/blog/', category: 'cn_tech' },
  { url: 'https://www.mydrivers.com/newlist.html', category: 'cn_tech' },
  { url: 'https://www.zol.com.cn/news/', category: 'cn_tech' },
  { url: 'https://www.pconline.com.cn/news/', category: 'cn_tech' },
  { url: 'https://www.chinaz.com/news/', category: 'cn_tech' },
  { url: 'https://www.cr173.com/', category: 'cn_download' },
  { url: 'https://www.pc6.com/', category: 'cn_download' },
  { url: 'https://www.onlinedown.net/', category: 'cn_download' },
  { url: 'https://www.downza.cn/', category: 'cn_download' },
  { url: 'https://www.xue51.com/', category: 'cn_download' },
  { url: 'https://www.weather.com.cn/weather/101010100.shtml', category: 'cn_utility' },
  { url: 'https://www.ip138.com/', category: 'cn_utility' },
  { url: 'https://tool.chinaz.com/', category: 'cn_utility' },
  { url: 'https://www.bejson.com/', category: 'cn_utility' },
  { url: 'https://www.json.cn/', category: 'cn_utility' },
  { url: 'https://www.meishichina.com/', category: 'cn_lifestyle' },
  { url: 'https://www.xiachufang.com/', category: 'cn_lifestyle' },
  { url: 'https://www.pchome.net/', category: 'cn_tech' },
  { url: 'https://www.yesky.com/', category: 'cn_tech' },
  { url: 'https://www.it168.com/', category: 'cn_tech' },
  { url: 'https://www.cnmo.com/', category: 'cn_tech' },
  { url: 'https://www.qudong.com/', category: 'cn_tech' },
  { url: 'https://www.kuaikeji.com/', category: 'cn_tech' },
  // English ad-heavy inner/article/tool pages
  { url: 'https://www.w3schools.com/html/default.asp', category: 'en_dev_ads' },
  { url: 'https://www.w3schools.com/css/default.asp', category: 'en_dev_ads' },
  { url: 'https://www.w3schools.com/python/default.asp', category: 'en_dev_ads' },
  { url: 'https://www.geeksforgeeks.org/python-programming-language-tutorial/', category: 'en_dev_ads' },
  { url: 'https://www.geeksforgeeks.org/data-structures/', category: 'en_dev_ads' },
  { url: 'https://www.tutorialspoint.com/python/index.htm', category: 'en_dev_ads' },
  { url: 'https://www.programiz.com/python-programming', category: 'en_dev_ads' },
  { url: 'https://www.javatpoint.com/java-tutorial', category: 'en_dev_ads' },
  { url: 'https://www.dictionary.com/browse/network', category: 'en_ref_ads' },
  { url: 'https://www.merriam-webster.com/dictionary/privacy', category: 'en_ref_ads' },
  { url: 'https://www.britannica.com/technology/Internet', category: 'en_ref_ads' },
  { url: 'https://www.wikihow.com/Improve-Your-Focus', category: 'en_ref_ads' },
  { url: 'https://www.gsmarena.com/news.php3', category: 'en_tech_ads' },
  { url: 'https://www.tomshardware.com/news', category: 'en_tech_ads' },
  { url: 'https://www.howtogeek.com/category/linux/', category: 'en_tech_ads' },
  { url: 'https://www.makeuseof.com/category/technology-explained/', category: 'en_tech_ads' },
  { url: 'https://www.androidpolice.com/', category: 'en_tech_ads' },
  { url: 'https://www.xda-developers.com/', category: 'en_tech_ads' },
  { url: 'https://www.pocket-lint.com/', category: 'en_tech_ads' },
  { url: 'https://www.tomsguide.com/', category: 'en_tech_ads' },
  { url: 'https://www.techradar.com/', category: 'en_tech_ads' },
  { url: 'https://www.lifewire.com/', category: 'en_tech_ads' },
  { url: 'https://www.bleepingcomputer.com/', category: 'en_tech_ads' },
  { url: 'https://www.ghacks.net/', category: 'en_tech_ads' },
  { url: 'https://www.neowin.net/', category: 'en_tech_ads' },
  { url: 'https://www.windowscentral.com/', category: 'en_tech_ads' },
  { url: 'https://www.macworld.com/', category: 'en_tech_ads' },
  { url: 'https://www.91mobiles.com/', category: 'en_tech_ads' },
  { url: 'https://www.timeanddate.com/worldclock/', category: 'en_utility_ads' },
  { url: 'https://www.unitconverters.net/', category: 'en_utility_ads' },
  { url: 'https://www.calculator.net/', category: 'en_utility_ads' },
  { url: 'https://www.xe.com/currencyconverter/', category: 'en_finance_ads' },
  { url: 'https://www.marketwatch.com/', category: 'en_finance_ads' },
  { url: 'https://www.cnbc.com/world/', category: 'en_finance_ads' },
  { url: 'https://www.reuters.com/world/', category: 'en_news' },
  { url: 'https://www.apnews.com/', category: 'en_news_ads' },
  { url: 'https://www.usatoday.com/', category: 'en_news_ads' },
  { url: 'https://www.dailymail.co.uk/home/index.html', category: 'en_news_ads' },
  { url: 'https://www.independent.co.uk/', category: 'en_news_ads' },
  { url: 'https://www.metro.co.uk/', category: 'en_news_ads' },
  { url: 'https://www.express.co.uk/', category: 'en_news_ads' },
  { url: 'https://www.mirror.co.uk/', category: 'en_news_ads' },
  { url: 'https://www.polygon.com/', category: 'en_game_ads' },
  { url: 'https://www.eurogamer.net/', category: 'en_game_ads' },
  { url: 'https://www.kotaku.com/', category: 'en_game_ads' },
  { url: 'https://www.rockpapershotgun.com/', category: 'en_game_ads' },
  { url: 'https://www.dualshockers.com/', category: 'en_game_ads' },
  { url: 'https://www.cbr.com/', category: 'en_media_ads' },
  { url: 'https://screenrant.com/', category: 'en_media_ads' },
  { url: 'https://collider.com/', category: 'en_media_ads' },
  // More clean negative reference sites (for crisp zero-FP calibration)
  { url: 'https://docs.python.org/3/tutorial/index.html', category: 'clean_docs' },
  { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide', category: 'clean_docs' },
  { url: 'https://vuejs.org/guide/introduction.html', category: 'clean_docs' },
  { url: 'https://nextjs.org/docs', category: 'clean_docs' },
  { url: 'https://tailwindcss.com/docs/installation', category: 'clean_docs' },
  { url: 'https://pytorch.org/docs/stable/index.html', category: 'clean_docs' },
  { url: 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD', category: 'clean_ref' },
  { url: 'https://en.wikipedia.org/wiki/Ad_blocking', category: 'clean_ref' },
  { url: 'https://www.kernel.org/', category: 'clean_dev' },
  { url: 'https://lwn.net/', category: 'clean_dev' }
];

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

// Reuse the exact DOM extraction logic by importing crawl_sites helper or inline identical extractor
import { createRequire } from 'node:module';

function domExtractor({ domainSelectors, globalSelectors, blockedUrls, pageHost, viewportName }) {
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
  const safeHost = (raw) => {
    try { return new URL(raw, location.href).hostname.toLowerCase(); } catch { return ''; }
  };
  const safeHref = (raw) => {
    try { return new URL(raw, location.href).href; } catch { return ''; }
  };

  const posMap = new Map();
  const markPos = (el, source, rule) => {
    if (!el || !(el instanceof Element)) return;
    const tag = el.tagName.toLowerCase();
    if (['html', 'body', 'head', 'script', 'style', 'link', 'meta', 'noscript'].includes(tag)) return;
    if (!posMap.has(el)) posMap.set(el, { source, rule });
  };

  const applySelectors = (sels, source, maxHits) => {
    let hits = 0;
    for (let i = 0; i < sels.length; i++) {
      if (hits >= maxHits) break;
      try {
        const found = document.querySelectorAll(sels[i]);
        for (let j = 0; j < found.length && j < 20; j++) {
          markPos(found[j], source, sels[i].slice(0, 80));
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
      markPos(el, 'disclosure_slot', 'ins.adsbygoogle');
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
          p.querySelectorAll('article, main, nav').length === 0
        ) {
          target = p;
          p = p.parentElement;
        } else break;
      }
      markPos(target, 'network_backed_dom', abs.slice(0, 80));
    }
  }

  const BADGE_RE = /^(广告|推广|赞助|商业推广|品牌广告|精选推荐|ad|ads|sponsored|advertisement|promoted)$/i;
  const allSmall = document.querySelectorAll('span, div, a, em, i, small, label, p');
  let badgeHits = 0;
  for (let i = 0; i < allSmall.length && badgeHits < 30; i++) {
    const el = allSmall[i];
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
        cur.querySelectorAll('main, nav, header, footer').length === 0 &&
        cur.querySelector('a[href], img, iframe') !== null
      ) {
        markPos(cur, 'disclosure_badge', txt);
        badgeHits++;
        break;
      }
      cur = cur.parentElement;
    }
  }

  const isVisibleBox = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 18) return null;
    if (r.width > vw * 1.1 && r.height > vh * 1.5) return null;
    return { rect: r, style };
  };

  const posElements = new Set(posMap.keys());
  const hasPosAncestorOrDescendant = (el) => {
    let cur = el;
    while (cur && cur !== document.body) {
      if (posElements.has(cur)) return true;
      cur = cur.parentElement;
    }
    for (const p of posElements) {
      if (el.contains(p)) return true;
    }
    return false;
  };

  const extractObservation = (el, label, labelSource) => {
    const box = isVisibleBox(el);
    if (!box) return null;
    const { rect, style } = box;
    const tag = el.tagName.toLowerCase();
    let depth = 0, p = el.parentElement;
    while (p && depth < 32) { depth++; p = p.parentElement; }
    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const text = rawText.slice(0, 260);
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
    for (let i = 0; i < Math.min(links.length, 30); i++) {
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
    for (let i = 0; i < Math.min(imgs.length, 15); i++) {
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
    for (let i = 0; i < Math.min(iframes.length, 6); i++) {
      const fr = iframes[i];
      const h = safeHost(fr.getAttribute('src') || '');
      if (h && getEtld(h) !== pageEtld) crossOriginIframe = 1;
      if (linkTokens.length < 6 && fr.getAttribute('src')) linkTokens.push(safeHref(fr.getAttribute('src')).slice(0, 120));
    }

    let hasCloseButtonLike = 0;
    const btns = el.querySelectorAll('button, a, span, div, i');
    for (let i = 0; i < Math.min(btns.length, 25); i++) {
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
      for (let i = 0; i < Math.min(parent.children.length, 16); i++) {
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
      label,
      labelSource,
      viewport: viewportName,
      vw, vh, tag,
      id: (el.id || '').slice(0, 80),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
      attrs: attrNames.slice(0, 16).join(' '),
      links: linkTokens.join(' '),
      imgs: imgTokens.join(' '),
      text,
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
      hasTargetBlank,
      hasRelSponsored,
      hasRelNofollow,
      hasCloseButtonLike,
      siblingCount,
      siblingDissimilarity: Number(siblingDissimilarity.toFixed(4)),
      hasDataAdAttr,
      hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0
    };
  };

  const records = [];
  for (const [el, meta] of posMap.entries()) {
    if (records.length >= 60) break;
    const obs = extractObservation(el, 1, meta.source);
    if (obs) records.push(obs);
  }
  const negCandidates = Array.from(
    document.querySelectorAll('article, main > div, main > section, nav, header, footer, form, aside, section, li, figure, div[class]')
  );
  const stride = Math.max(1, Math.floor(negCandidates.length / 150));
  let negCount = 0;
  for (let i = 0; i < negCandidates.length && negCount < 55; i += stride) {
    const el = negCandidates[i];
    if (hasPosAncestorOrDescendant(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 32 || r.height < 22) continue;
    if (r.width > vw * 0.99 && r.height > vh * 1.2) continue;
    const obs = extractObservation(el, 0, 'clean_dom');
    if (obs) { records.push(obs); negCount++; }
  }
  return records;
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const jobs = [];
  for (const site of DEEP_URLS) {
    for (const vp of VIEWPORTS) jobs.push({ site, vp });
  }

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio']
  });

  const netOut = await fs.open(path.join(OUT_DIR, 'net_inner.jsonl'), 'w');
  const domOut = await fs.open(path.join(OUT_DIR, 'dom_inner.jsonl'), 'w');

  let cursor = 0, done = 0, okPages = 0, totalNet = 0, posNet = 0, totalDom = 0, posDom = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const { site, vp } = jobs[cursor++];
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

      page.on('request', (req) => {
        const reqUrl = req.url();
        if (!reqUrl.startsWith('http://') && !reqUrl.startsWith('https://')) return;
        if (seenUrls.has(reqUrl)) return;
        seenUrls.add(reqUrl);
        const m = teacher.matchNetwork(reqUrl, site.url);
        if (m.blocked) blockedUrls.push(reqUrl);
        netRecords.push({
          url: reqUrl.slice(0, 512),
          pageUrl: site.url,
          pageHost: extractHost(site.url),
          pageEtld1: getEtld1(extractHost(site.url)),
          reqHost: extractHost(reqUrl),
          reqEtld1: getEtld1(extractHost(reqUrl)),
          resourceType: req.resourceType(),
          isThirdParty: isThirdPartyRequest(reqUrl, site.url) ? 1 : 0,
          label: m.blocked ? 1 : 0,
          labelSource: m.blocked ? m.reason.slice(0, 64) : 'clean_net',
          viewport: vp.name,
          category: site.category
        });
      });

      let domRecords = [];
      try {
        await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 16000 });
        await page.waitForTimeout(2400);
        await page.evaluate(() => window.scrollBy(0, Math.min(900, document.body.scrollHeight * 0.4))).catch(() => {});
        await page.waitForTimeout(1000);
        const pageHost = extractHost(page.url() || site.url);
        const { domainSelectors, globalSelectors } = teacher.getCosmeticSelectorsForHost(pageHost);
        const extracted = await page.evaluate(domExtractor, {
          domainSelectors, globalSelectors, blockedUrls, pageHost, viewportName: vp.name
        });
        const pageEtld1 = getEtld1(pageHost);
        domRecords = extracted.map((r) => ({ ...r, pageUrl: site.url, pageHost, pageEtld1, category: site.category }));
        okPages++;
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
        for (const r of domRecords) { buf += JSON.stringify(r) + '\n'; totalDom++; if (r.label === 1) posDom++; }
        await domOut.write(buf);
      }
      done++;
      if (done % 15 === 0 || done === jobs.length) {
        console.log(`[crawl-inner] ${done}/${jobs.length} (ok=${okPages}) | net=${totalNet} (pos=${posNet}) | dom=${totalDom} (pos=${posDom})`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  await netOut.close();
  await domOut.close();
  await browser.close();
  console.log(`[crawl-inner] DONE: ok=${okPages}/${jobs.length} | net=${totalNet} (pos=${posNet}) | dom=${totalDom} (pos=${posDom})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
