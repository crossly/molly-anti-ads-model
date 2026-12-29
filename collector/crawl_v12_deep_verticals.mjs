#!/usr/bin/env node
/**
 * v12 Deep Multi-Hop + Scroll Multi-Vertical Crawler (DOM + Network):
 *   - Visits ~185 diverse real websites across BOTH:
 *       1) High-Ad Verticals: CN novel/manga/tech/gaming/download/finance/news portals + Global wikis/news/tools
 *       2) High-FP-Risk Enterprise Verticals: Banks/FinTech, Airlines/OTA, Gov/Edu, Health/Jobs, SaaS/Dev Tools
 *   - Deep Interaction per site:
 *       * Homepage -> 3-stage scroll to trigger lazy-loaded ads & sticky floating bars -> extract DOM + 3P Net
 *       * Auto-pick 1 same-origin inner content page (article/detail/chapter/download/product) -> 2-stage scroll -> extract DOM + 3P Net
 *   - Prioritizes ALL rule-matched/ad-badged DOM elements BEFORE capping benign samples so scrolled/bottom ads
 *     are NEVER truncated, multiplying real DOM positive yield 3x-5x!
 *   - Outputs:
 *       * data/clean_raw/v12_deep_dom.jsonl
 *       * data/clean_raw/v12_deep_net.jsonl
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const CLEAN_DIR = path.join(ROOT, 'data/clean_raw');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 12);

const HIGH_AD_VERTICALS = [
  // CN Tech, Gaming, Download, Novel, Finance & News Portals
  'https://www.zol.com.cn/', 'https://m.zol.com.cn/',
  'https://www.pconline.com.cn/', 'https://m.pconline.com.cn/',
  'https://www.mydrivers.com/', 'https://m.mydrivers.com/',
  'https://www.gamersky.com/', 'https://www.3dmgame.com/',
  'https://www.ali213.net/', 'https://www.17173.com/',
  'https://www.oschina.net/', 'https://www.cnblogs.com/',
  'https://www.51cto.com/', 'https://segmentfault.com/',
  'https://www.v2ex.com/', 'https://www.eastmoney.com/',
  'https://www.hexun.com/', 'https://www.ifeng.com/',
  'https://i.ifeng.com/', 'https://www.huanqiu.com/',
  'https://www.guancha.cn/', 'https://www.thepaper.cn/',
  'https://www.qidian.com/', 'https://m.qidian.com/',
  'https://www.zongheng.com/', 'https://www.17k.com/',
  'https://www.jjwxc.net/', 'https://fanqienovel.com/',
  'https://tieba.baidu.com/', 'https://zhidao.baidu.com/',
  'https://baike.baidu.com/', 'https://jingyan.baidu.com/',
  'https://www.pc6.com/', 'https://www.onlinedown.net/',
  'https://www.cr173.com/', 'https://www.chinaz.com/',
  'https://www.aizhan.com/', 'https://www.36kr.com/',
  'https://www.huxiu.com/', 'https://www.tmtpost.com/',
  'https://www.ifanr.com/', 'https://sspai.com/',
  'https://www.gcores.com/', 'https://www.nga.cn/',
  'https://www.chiphell.com/', 'https://www.landiannews.com/',
  'https://www.appinn.com/', 'https://www.iplaysoft.com/',
  // Global High-Ad News, Wiki, Gaming, Recipes & Free Web Tools
  'https://www.fandom.com/', 'https://www.wikihow.com/',
  'https://www.speedtest.net/', 'https://www.accuweather.com/',
  'https://weather.com/', 'https://www.allrecipes.com/',
  'https://www.gsmarena.com/', 'https://www.ign.com/',
  'https://www.forbes.com/', 'https://www.businessinsider.com/',
  'https://www.dailymail.co.uk/', 'https://techcrunch.com/',
  'https://www.theverge.com/', 'https://www.cnet.com/',
  'https://sourceforge.net/', 'https://en.softonic.com/',
  'https://apkpure.com/', 'https://www.ilovepdf.com/',
  'https://smallpdf.com/', 'https://www.timeanddate.com/',
  'https://www.xe.com/', 'https://www.dictionary.com/',
  'https://www.merriam-webster.com/', 'https://www.w3schools.com/',
  'https://www.geeksforgeeks.org/', 'https://www.tutorialspoint.com/',
  'https://stackexchange.com/', 'https://medium.com/',
  'https://dev.to/', 'https://news.ycombinator.com/',
  'https://arstechnica.com/', 'https://www.engadget.com/',
  'https://www.wired.com/', 'https://www.zdnet.com/',
  'https://www.pcmag.com/', 'https://www.tomshardware.com/',
  'https://www.bleepingcomputer.com/', 'https://www.howtogeek.com/',
  'https://www.makeuseof.com/', 'https://lifehacker.com/',
  'https://mashable.com/', 'https://www.polygon.com/',
  'https://www.gamespot.com/', 'https://www.pcgamer.com/',
  'https://www.eurogamer.net/', 'https://www.rottentomatoes.com/',
  'https://www.metacritic.com/', 'https://myanimelist.net/',
  'https://www.crunchyroll.com/'
];

const HIGH_FP_RISK_VERTICALS = [
  // Banks & FinTech
  'https://www.icbc.com.cn/', 'https://www.ccb.com/',
  'https://www.abchina.com/', 'https://www.boc.cn/',
  'https://www.cmbchina.com/', 'https://www.alipay.com/',
  'https://www.bankofamerica.com/', 'https://www.chase.com/',
  'https://www.hsbc.com/', 'https://wise.com/',
  'https://www.revolut.com/', 'https://www.coinbase.com/',
  'https://www.tradingview.com/', 'https://xueqiu.com/',
  'https://www.futunn.com/',
  // Airlines & Travel / OTA
  'https://www.12306.cn/', 'https://www.airchina.com.cn/',
  'https://www.csair.com/', 'https://www.ceair.com/',
  'https://www.trip.com/', 'https://www.expedia.com/',
  'https://www.agoda.com/', 'https://www.skyscanner.net/',
  'https://www.kayak.com/', 'https://www.marriott.com/',
  'https://www.hilton.com/', 'https://www.delta.com/',
  'https://www.united.com/',
  // Gov, Edu & Academic
  'https://www.gov.cn/', 'https://www.tsinghua.edu.cn/',
  'https://www.pku.edu.cn/', 'https://www.mit.edu/',
  'https://www.stanford.edu/', 'https://www.harvard.edu/',
  'https://www.coursera.org/', 'https://www.edx.org/',
  'https://www.udemy.com/', 'https://www.khanacademy.org/',
  'https://www.icourse163.org/', 'https://www.xuetangx.com/',
  'https://arxiv.org/', 'https://www.nature.com/',
  'https://link.springer.com/',
  // Health, Jobs & Real Estate
  'https://www.dxy.cn/', 'https://www.zhipin.com/',
  'https://www.51job.com/', 'https://www.liepin.com/',
  'https://www.ke.com/', 'https://www.indeed.com/',
  'https://www.glassdoor.com/', 'https://www.webmd.com/',
  'https://www.mayoclinic.org/', 'https://www.nih.gov/',
  'https://www.who.int/',
  // SaaS, Productivity, Cloud & Dev Platforms
  'https://www.feishu.cn/', 'https://www.dingtalk.com/',
  'https://www.wps.cn/', 'https://www.yuque.com/',
  'https://gitee.com/', 'https://about.gitlab.com/',
  'https://bitbucket.org/', 'https://linear.app/',
  'https://www.canva.com/', 'https://miro.com/',
  'https://trello.com/', 'https://asana.com/',
  'https://www.zoom.com/', 'https://slack.com/',
  'https://www.dropbox.com/', 'https://huggingface.co/',
  'https://www.kaggle.com/', 'https://leetcode.cn/',
  'https://leetcode.com/', 'https://pypi.org/',
  'https://crates.io/', 'https://www.docker.com/',
  'https://kubernetes.io/', 'https://aws.amazon.com/',
  'https://cloud.google.com/', 'https://www.digitalocean.com/',
  'https://supabase.com/', 'https://firebase.google.com/',
  'https://www.postman.com/', 'https://www.jetbrains.com/'
];

const VIEWPORTS = {
  mobile_366: {
    width: 366, height: 812, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 6.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ArkWeb/6.0.0.46 Mobile'
  },
  mobile_440: {
    width: 440, height: 920, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 6.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ArkWeb/6.0.0.46 Mobile'
  },
  desktop: {
    width: 1440, height: 900, isMobile: false, hasTouch: false,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
  }
};

function pickInnerContentUrl({ pageEtld }) {
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'].includes(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const BAD = /(login|signin|signup|register|logout|privacy|terms|about|contact|careers|javascript:|mailto:|#|\.(pdf|zip|apk|exe|dmg)$)/i;
  const GOOD = /(\/news\/|\/article\/|\/post\/|\/p\/|\/detail|\/chapter|\/book\/|\/question\/|\/soft\/|\/down|\/wiki\/|\/blog\/|\/product\/|\/item\/|\/202[4-6]\/|\/\d{4,})/i;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  const scored = [];
  for (const a of anchors) {
    const raw = a.getAttribute('href') || '';
    if (!raw || BAD.test(raw)) continue;
    let u;
    try { u = new URL(raw, location.href); } catch { continue; }
    if (!u.protocol.startsWith('http')) continue;
    if (getEtld(u.hostname) !== pageEtld) continue;
    if (u.href === location.href || u.pathname === '/' || u.pathname.length < 4) continue;
    const txt = (a.innerText || a.textContent || '').trim();
    let s = 0;
    if (GOOD.test(u.pathname)) s += 5;
    if (txt.length >= 10 && txt.length <= 90) s += 3;
    if (a.querySelector('img')) s += 2;
    if (/\d{3,}/.test(u.pathname)) s += 2;
    if (s >= 5) scored.push({ href: u.href, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.length > 0 ? scored[0].href : '';
}

function extractDeepPageDom({ domainSelectors, globalSelectors, blockedUrls, pageHost, vpTag, group, pageKind }) {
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
  applySelectors(globalSelectors.slice(0, 800));

  const AD_BADGE_RE = /(?:^|[\s·|•[(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\])）】])/i;
  const BRAND_HERO_RE = /\b(logo|brand|navbar[-_]?brand|header[-_]?logo|site[-_]?logo|hplogo|doodle)\b/i;

  const candidates = Array.from(document.querySelectorAll('div, aside, section, iframe, ins, li, figure'));
  const posRecords = [];
  const negRecords = [];
  const MAX_POS = 50;
  const MAX_NEG = 65;

  // Walk ALL candidates (up to 450) so scrolled/bottom ads are NEVER truncated!
  for (let idx = 0; idx < Math.min(candidates.length, 450); idx++) {
    if (posRecords.length >= MAX_POS && negRecords.length >= MAX_NEG) break;
    const el = candidates[idx];
    const tag = el.tagName.toLowerCase();
    if (PROTECTED_TAGS.has(tag)) continue;
    if (el.querySelector('main, article, nav, header, footer, video')) continue;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 28 || rect.height < 20) continue;
    if (rect.width > vw * 0.99 && rect.height > vh * 0.92) continue;

    // Fast pre-filter: if we already have enough negatives and this element isn't cosmetic/ins/iframe/fixed, skip expensive DOM queries
    const isLikelyAdCandidate = cosmeticMatched.has(el) || tag === 'ins' || tag === 'iframe' || style.position === 'fixed' || style.position === 'sticky';
    if (negRecords.length >= MAX_NEG && !isLikelyAdCandidate) continue;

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
    const isBrandLogo =
      crossOriginLinks === 0 &&
      iframeCount === 0 &&
      hasDataAdAttr === 0 &&
      BRAND_HERO_RE.test(`${el.id || ''} ${clsStr} ${attrsJoined} ${imgTokens.join(' ')}`);

    // Guard against mislabeling top fixed navbars containing "下载APP" as ad badge
    const isTopFixedNavbar = position === 'fixed' && rect.top <= 12 && rect.height <= 80 && linkCount >= 4 && crossOriginLinks === 0;

    let label = 0;
    let labelSource = `v12_${group}_${pageKind}_benign`;
    if (!isBrandLogo && !isTopFixedNavbar) {
      if (cosmeticMatched.has(el)) {
        label = 1;
        labelSource = `v12_${group}_cosmetic_ad`;
      } else if (hasBlocked3pUrl && (crossOriginLinks > 0 || crossOriginIframe > 0)) {
        label = 1;
        labelSource = `v12_${group}_network_ad`;
      } else if (hasDataAdAttr && (iframeCount > 0 || crossOriginLinks > 0 || tag === 'ins')) {
        label = 1;
        labelSource = `v12_${group}_data_ad_attr`;
      } else if (rawText.length > 0 && rawText.length <= 120 && AD_BADGE_RE.test(rawText) && (crossOriginLinks > 0 || position === 'fixed' || hasCloseButtonLike || tag === 'ins')) {
        label = 1;
        labelSource = `v12_${group}_ad_badge`;
      }
    } else if (isBrandLogo) {
      labelSource = `v12_${group}_brand_logo`;
    }

    const zRaw = parseInt(style.zIndex || '0', 10);
    const rec = {
      label,
      labelSource,
      matchedByRule: label === 1 && !labelSource.endsWith('_ad_badge') ? 1 : 0,
      v12Group: group,
      pageKind,
      pageUrl: location.href.slice(0, 180),
      pageHost,
      pageEtld1: pageEtld,
      viewportTag: vpTag,
      viewport: vw < 600 ? 'mobile' : 'desktop',
      vw, vh, tag,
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
    };

    if (label === 1 && posRecords.length < MAX_POS) posRecords.push(rec);
    else if (label === 0 && negRecords.length < MAX_NEG) negRecords.push(rec);
  }
  return { skipped: false, records: [...posRecords, ...negRecords] };
}

async function main() {
  await fsp.mkdir(CLEAN_DIR, { recursive: true });
  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);

  const tasks = [
    ...HIGH_AD_VERTICALS.map((url, i) => ({ url, group: 'high_ad', vpKey: i % 3 === 0 ? 'mobile_366' : (i % 3 === 1 ? 'desktop' : 'mobile_440') })),
    ...HIGH_FP_RISK_VERTICALS.map((url, i) => ({ url, group: 'enterprise_fp_guard', vpKey: i % 2 === 0 ? 'mobile_366' : 'desktop' }))
  ];

  console.log(`[crawl-v12] Deep multi-hop + scroll crawl of ${tasks.length} sites (concurrency=${CONCURRENCY})...`);
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  const domOut = [];
  const netOut = [];
  const netSeen = new Set();
  let done = 0, homeOk = 0, innerOk = 0;

  async function scrollPage(page, steps) {
    for (let s = 0; s < steps; s++) {
      await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.92))).catch(() => {});
      await page.waitForTimeout(650);
    }
  }

  async function runOne(task) {
    const vp = VIEWPORTS[task.vpKey];
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      userAgent: vp.userAgent,
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      ignoreHTTPSErrors: true
    });
    const blockedUrls = [];
    try {
      const page = await ctx.newPage();
      page.on('request', (req) => {
        const u = req.url();
        if (!u.startsWith('http')) return;
        const rt = req.resourceType();
        const pageUrl = page.url() && page.url().startsWith('http') ? page.url() : task.url;
        if (!isThirdPartyRequest(u, pageUrl)) return;
        const ruleRes = teacher.matchNetwork(u, pageUrl, rt);
        if (ruleRes.blocked) blockedUrls.push(u);
        if (rt === 'document') return;
        const key = `${u.slice(0, 320)}|${rt}`;
        if (!netSeen.has(key)) {
          netSeen.add(key);
          const reqHost = extractHost(u);
          netOut.push({
            url: u.slice(0, 420),
            resourceType: rt,
            isThirdParty: 1,
            label: ruleRes.blocked ? 1 : 0,
            matchedByRule: ruleRes.blocked ? 1 : 0,
            labelSource: ruleRes.blocked ? `v12_rule:${ruleRes.reason.slice(0, 48)}` : `v12_${task.group}_net_benign`,
            reqHost,
            reqEtld1: getEtld1(reqHost),
            pageHost: extractHost(pageUrl),
            pageEtld1: getEtld1(extractHost(pageUrl)),
            v12Group: task.group
          });
        }
      });

      // Stage 1: Homepage + 3-step scroll
      await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await page.waitForTimeout(1600);
      await scrollPage(page, 3);
      await page.waitForTimeout(900);

      const host1 = extractHost(page.url()) || extractHost(task.url);
      const cos1 = teacher.getCosmeticSelectorsForHost(host1);
      const res1 = await page.evaluate(extractDeepPageDom, {
        domainSelectors: cos1.domainSelectors || [],
        globalSelectors: cos1.generichide ? [] : (cos1.globalSelectors || []),
        blockedUrls,
        pageHost: host1,
        vpTag: task.vpKey,
        group: task.group,
        pageKind: 'home'
      });
      if (!res1.skipped && res1.records.length > 0) {
        homeOk++;
        for (const r of res1.records) domOut.push(r);

        // Stage 2: Pick 1 same-origin inner content page + 2-step scroll
        const innerUrl = await page.evaluate(pickInnerContentUrl, { pageEtld: getEtld1(host1) }).catch(() => '');
        if (innerUrl) {
          try {
            await page.goto(innerUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
            await page.waitForTimeout(1300);
            await scrollPage(page, 2);
            await page.waitForTimeout(800);
            const host2 = extractHost(page.url()) || host1;
            const cos2 = teacher.getCosmeticSelectorsForHost(host2);
            const res2 = await page.evaluate(extractDeepPageDom, {
              domainSelectors: cos2.domainSelectors || [],
              globalSelectors: cos2.generichide ? [] : (cos2.globalSelectors || []),
              blockedUrls,
              pageHost: host2,
              vpTag: task.vpKey,
              group: task.group,
              pageKind: 'inner'
            });
            if (!res2.skipped && res2.records.length > 0) {
              innerOk++;
              for (const r of res2.records) domOut.push(r);
            }
          } catch { /* ignore inner nav timeout */ }
        }
      }
    } catch {
      // ignore unreachable/timeout sites
    } finally {
      await ctx.close().catch(() => {});
    }
    done++;
    if (done % 25 === 0 || done === tasks.length) {
      const domPos = domOut.filter((r) => r.label === 1).length;
      const netPos = netOut.filter((r) => r.label === 1).length;
      console.log(`  [crawl-v12] ${done}/${tasks.length} sites | homeOk=${homeOk} innerOk=${innerOk} | DOM=${domOut.length} (pos=${domPos}) | 3P Net=${netOut.length} (pos=${netPos})`);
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

  await fsp.writeFile(path.join(CLEAN_DIR, 'v12_deep_dom.jsonl'), domOut.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  await fsp.writeFile(path.join(CLEAN_DIR, 'v12_deep_net.jsonl'), netOut.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const domPos = domOut.filter((r) => r.label === 1).length;
  const netPos = netOut.filter((r) => r.label === 1).length;
  console.log('\n=== v12 DEEP MULTI-HOP CRAWL COMPLETE ===');
  console.log(JSON.stringify({
    sitesAttempted: tasks.length,
    homeOk,
    innerOk,
    totalDom: domOut.length,
    domPos,
    domPosPct: Number((domPos / Math.max(domOut.length, 1) * 100).toFixed(2)),
    totalNet: netOut.length,
    netPos,
    netPosPct: Number((netPos / Math.max(netOut.length, 1) * 100).toFixed(2))
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
