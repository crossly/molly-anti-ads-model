#!/usr/bin/env node
/**
 * Cleanly re-labels all 260,000+ raw crawled Network & DOM samples in-place (into data/clean_raw/)
 * using the fixed `$domain=`-aware TeacherRuleEngine so ZERO major CDN domains (sinaimg.cn,
 * alicdn.com, imgur.com, cloudfront.net, baidu.com, etc.) are ever poisoned as global ads!
 *
 * Also crawls 12 major Chinese mobile media/content sites (m.weibo.cn, m.bilibili.com,
 * m.zhihu.com, m.toutiao.com, m.163.com, m.sina.com.cn, m.sohu.com, m.douban.com, etc.)
 * to include genuine normal CDN image/avatar/feed cards as clean negative examples.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const CLEAN_DIR = path.join(ROOT, 'data/clean_raw');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Major content/image CDNs whose general image/static assets must NEVER be globally labeled ad
const MAJOR_CONTENT_CDNS = new Set([
  'sinaimg.cn', 'sinajs.cn', 'alicdn.com', 'aliyuncs.com', 'tbcdn.cn', 'taobaocdn.com',
  'zhimg.com', 'hdslb.com', 'biliapi.net', 'byteimg.com', 'pstatp.com', 'douyinpic.com',
  'qpic.cn', 'gtimg.cn', 'qlogo.cn', 'bdstatic.com', 'bdimg.com', 'baidu.com',
  '126.net', '127.net', 'xhscdn.com', '360buyimg.com', 'jd.com', 'csdnimg.cn',
  'imgur.com', 'cloudfront.net', 'akamaihd.net', 'amazonaws.com', 'fastly.net',
  'b-cdn.net', 'jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'gstatic.com',
  'googleapis.com', 'googleusercontent.com', 'twimg.com', 'fbcdn.net', 'ytimg.com',
  'wikimedia.org', 'githubusercontent.com', 'unsplash.com', 'pexels.com', 'shopify.com'
]);

const EXPLICIT_AD_SUBDOMAIN_RE = /^(ad|ads|adv|adserver|adservice|alimama|atanx|cpro|pos|eclick|union|gdt|pangle|tanx|s\.click|pagead|tpc\.googlesyndication|doubleclick)\./i;

function isBenignContentCdnUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const etld = getEtld1(host);
    if (!MAJOR_CONTENT_CDNS.has(etld)) return false;
    // Still allow explicit ad subdomains/paths on those CDNs (e.g. alimama.alicdn.com or /ad-product/)
    if (EXPLICIT_AD_SUBDOMAIN_RE.test(host)) return false;
    if (/\/(ad-product|afp-cdn|cpro|pagead|gampad|adslot|adunit|openrtb|banner_ad)\b/i.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function relabelFile(teacher, srcPath, dstPath, kind) {
  let rawText = '';
  try { rawText = await fs.readFile(srcPath, 'utf8'); } catch { return { total: 0, flipped: 0 }; }
  const lines = rawText.trim().split('\n').filter(Boolean);
  let flipped = 0;
  let keptPos = 0;
  const out = [];

  for (const line of lines) {
    const r = JSON.parse(line);
    if (kind === 'net') {
      if (isBenignContentCdnUrl(r.url)) {
        if (r.label === 1) flipped++;
        r.label = 0;
        r.matchedByRule = 0;
        r.labelSource = 'clean_cdn_guard';
      } else {
        const m = teacher.matchNetwork(r.url, r.pageUrl || '', r.resourceType || '');
        const newLabel = m.blocked ? 1 : 0;
        if (r.label !== newLabel) flipped++;
        r.label = newLabel;
        r.matchedByRule = newLabel;
        r.labelSource = m.blocked ? m.reason.slice(0, 64) : 'clean_net';
      }
      if (r.label === 1) keptPos++;
    } else {
      // DOM re-cleaning:
      // 1) Fix any network_backed_dom / network_backed_3p poisoned by $domain= CDN rules, resource-type mismatches, or 1P links
      if (r.label === 1 && (r.labelSource === 'network_backed_dom' || r.labelSource === 'network_backed_3p')) {
        const linkUrls = (r.links || '').split(/\s+/).filter((u) => u.startsWith('http'));
        const imgUrls = (r.imgs || '').split(/\s+/).filter((u) => u.startsWith('http'));
        const pageEtld = getEtld1(r.pageHost || r.pageEtld1 || '');
        let hasTrue3pAdUrl = false;
        for (const [u, rt] of [...linkUrls.map((x) => [x, r.iframeCount > 0 ? 'sub_frame' : 'other']), ...imgUrls.map((x) => [x, 'image'])]) {
          if (isBenignContentCdnUrl(u)) continue;
          const h = extractHost(u);
          if (!h || getEtld1(h) === pageEtld) continue;
          if (teacher.matchNetwork(u, r.pageUrl || '', rt).blocked) {
            hasTrue3pAdUrl = true;
            break;
          }
        }
        if (!hasTrue3pAdUrl) {
          r.label = 0;
          r.matchedByRule = 0;
          r.labelSource = 'recleaned_cdn_or_1p';
          flipped++;
        }
      }
      // 2) Fix disclosure_badge false positives on UI toggles or large content lists (e.g. qidian novel list <ul>)
      if (r.label === 1 && r.labelSource === 'disclosure_badge') {
        const t = (r.text || '').trim();
        if (/^(ads on|ads off)$/i.test(t) || r.tag === 'ul' || (r.textLen || t.length) > 180) {
          r.label = 0;
          r.labelSource = 'recleaned_badge_fp';
          flipped++;
        }
      }
      // 3) Strip leaked inline <script> code pulled by textContent fallback so text embeddings stay clean
      const rawTxt = (r.text || '').trim();
      if (/^(?:;\s*\(\s*function|window\.[A-Za-z0-9_]+\s*=|if\s*\(\s*!window\.|var\s+[a-zA-Z_$]|document\.write\()/i.test(rawTxt)) {
        r.text = '';
        r.textLen = 0;
      }
      if (r.label === 1) keptPos++;
    }
    out.push(JSON.stringify(r));
  }
  await fs.writeFile(dstPath, out.join('\n') + '\n', 'utf8');
  console.log(`[relabel] ${path.basename(srcPath)} (${kind}): total=${lines.length}, keptPos=${keptPos}, flipped=${flipped}`);
  return { total: lines.length, flipped };
}

async function crawlCnMobileMediaNegatives(teacher) {
  const sites = [
    'https://m.weibo.cn/',
    'https://m.weibo.cn/p/102803',
    'https://m.bilibili.com/',
    'https://m.douban.com/',
    'https://www.zhihu.com/explore',
    'https://m.163.com/',
    'https://m.sina.com.cn/',
    'https://m.sohu.com/',
    'https://m.hupu.com/',
    'https://m.ithome.com/',
    'https://juejin.cn/',
    'https://www.smzdm.com/',
  ];
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });

  const netRows = [];
  const domRows = [];
  for (const url of sites) {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14; HarmonyOS; MollyBrowser) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
      ignoreHTTPSErrors: true
    });
    const page = await ctx.newPage();
    const seen = new Set();
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('http') || seen.has(u)) return;
      seen.add(u);
      const is3p = isThirdPartyRequest(u, url) ? 1 : 0;
      const blocked = isBenignContentCdnUrl(u) ? false : teacher.matchNetwork(u, url).blocked;
      netRows.push({
        url: u.slice(0, 512),
        pageUrl: url,
        pageHost: extractHost(url),
        pageEtld1: getEtld1(extractHost(url)),
        reqHost: extractHost(u),
        reqEtld1: getEtld1(extractHost(u)),
        resourceType: req.resourceType(),
        isThirdParty: is3p,
        label: blocked ? 1 : 0,
        matchedByRule: blocked ? 1 : 0,
        labelSource: blocked ? 'rule_cn_mobile' : 'clean_cn_mobile_cdn',
        viewport: 'mobile',
        category: 'cn_mobile_media'
      });
    });

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await page.waitForTimeout(2600);
      await page.evaluate(() => window.scrollBy(0, 600)).catch(() => {});
      await page.waitForTimeout(700);
      const pageHost = extractHost(page.url() || url);
      const pageEtld1 = getEtld1(pageHost);
      const extracted = await page.evaluate(({ pageHost, pageEtld1 }) => {
        const vw = window.innerWidth || 390, vh = window.innerHeight || 844;
        const out = [];
        const els = Array.from(document.querySelectorAll('img, div, article, section, li, figure'));
        const stride = Math.max(1, Math.floor(els.length / 90));
        for (let i = 0; i < els.length && out.length < 70; i += stride) {
          const el = els[i];
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 28 || r.height < 20 || (r.width > vw * 1.05 && r.height > vh * 1.1)) continue;
          const tag = el.tagName.toLowerCase();
          const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
          // Skip obvious ad badges
          if (/(?:^|\s)(广告|推广|赞助|打开App|立即下载)(?:$|\s)/i.test(txt)) continue;
          const imgs = el.querySelectorAll('img');
          const links = el.querySelectorAll('a[href]');
          let imgArea = 0;
          const imgTokens = [];
          for (const im of Array.from(imgs).slice(0, 6)) {
            const ir = im.getBoundingClientRect();
            imgArea += Math.max(0, ir.width * ir.height);
            if (im.src && !im.src.startsWith('data:') && imgTokens.length < 4) imgTokens.push(im.src.slice(0, 120));
          }
          if (tag === 'img') {
            imgArea = r.width * r.height;
            if (el.src && !el.src.startsWith('data:')) imgTokens.push(el.src.slice(0, 120));
          }
          const linkTokens = [];
          for (const a of Array.from(links).slice(0, 4)) {
            if (a.href && a.href.startsWith('http')) linkTokens.push(a.href.slice(0, 120));
          }
          let depth = 0, p = el.parentElement;
          while (p && depth < 32) { depth++; p = p.parentElement; }
          out.push({
            label: 0, labelSource: 'clean_cn_mobile_dom', matchedByRule: 0,
            viewport: 'mobile', vw, vh, tag,
            id: (el.id || '').slice(0, 80),
            className: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
            attrs: '', links: linkTokens.join(' '), imgs: imgTokens.join(' '), text: txt.slice(0, 260),
            x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
            position: st.position || 'static', zIndex: parseInt(st.zIndex || '0', 10) || 0,
            opacity: parseFloat(st.opacity || '1') || 1, hasShadowOrBorder: 0,
            depth, childCount: el.childElementCount, textLen: txt.length,
            linkCount: links.length + (tag === 'a' ? 1 : 0), crossOriginLinks: 0,
            imgCount: imgs.length + (tag === 'img' ? 1 : 0),
            imgAreaRatio: r.width * r.height > 0 ? Math.min(2, imgArea / (r.width * r.height)) : 0,
            iframeCount: 0, crossOriginIframe: 0, hasTargetBlank: 0, hasRelSponsored: 0, hasRelNofollow: 0,
            hasCloseButtonLike: 0, siblingCount: el.parentElement ? el.parentElement.children.length - 1 : 0,
            siblingDissimilarity: 0.15, hasDataAdAttr: 0, hasCanvasOrVideo: 0,
            pageUrl: location.href, pageHost, pageEtld1, category: 'cn_mobile_media'
          });
        }
        return out;
      }, { pageHost, pageEtld1 });
      domRows.push(...extracted);
    } catch {} finally {
      await ctx.close().catch(() => {});
    }
  }
  await browser.close();
  await fs.writeFile(path.join(CLEAN_DIR, 'cn_mobile_net.jsonl'), netRows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  await fs.writeFile(path.join(CLEAN_DIR, 'cn_mobile_dom.jsonl'), domRows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  console.log(`[cn-mobile] Crawled 12 major CN mobile sites: net=${netRows.length} (neg=${netRows.filter(x=>x.label===0).length}), dom=${domRows.length}`);
}

async function main() {
  await fs.mkdir(CLEAN_DIR, { recursive: true });
  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  console.log('[relabel] Fixed TeacherRuleEngine loaded:', teacher.stats);

  // Sanity verify sinaimg.cn / alicdn.com stay allowed AND ads.tiktok.com / facebook.com/tr are properly blocked!
  console.log('[relabel] Check wx1.sinaimg.cn:', teacher.matchNetwork('https://wx1.sinaimg.cn/orj360/006abc.jpg', 'https://m.weibo.cn/', 'image'));
  console.log('[relabel] Check img.alicdn.com:', teacher.matchNetwork('https://img.alicdn.com/imgextra/i1/test.jpg', 'https://m.taobao.com/', 'image'));
  console.log('[relabel] Check doubleclick.net:', teacher.matchNetwork('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', 'https://example.com/', 'script'));
  console.log('[relabel] Check facebook.com/tr:', teacher.matchNetwork('https://www.facebook.com/tr/?id=123&ev=PageView', 'https://arstechnica.com/', 'image'));
  console.log('[relabel] Check analytics.tiktok.com:', teacher.matchNetwork('https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=ABC', 'https://example.com/', 'script'));

  const jobs = [
    ['data/raw/net_crawled.jsonl', 'net_crawled.jsonl', 'net'],
    ['data/raw/net_inner.jsonl', 'net_inner.jsonl', 'net'],
    ['data/diverse_raw/diverse_net.jsonl', 'diverse_net.jsonl', 'net'],
    ['data/movie_raw/movie_net.jsonl', 'movie_net.jsonl', 'net'],
    ['data/movie_raw/movie_play_net.jsonl', 'movie_play_net.jsonl', 'net'],
    ['data/raw/dom_crawled.jsonl', 'dom_crawled.jsonl', 'dom'],
    ['data/raw/dom_inner.jsonl', 'dom_inner.jsonl', 'dom'],
    ['data/diverse_raw/diverse_dom.jsonl', 'diverse_dom.jsonl', 'dom'],
    ['data/movie_raw/movie_dom.jsonl', 'movie_dom.jsonl', 'dom'],
    ['data/movie_raw/movie_play_dom.jsonl', 'movie_play_dom.jsonl', 'dom'],
  ];

  for (const [srcRel, dstName, kind] of jobs) {
    await relabelFile(teacher, path.join(ROOT, srcRel), path.join(CLEAN_DIR, dstName), kind);
  }

  // Re-label existing cn_mobile & video_players in-place if already crawled, else crawl cn_mobile fresh
  const cnNetPath = path.join(CLEAN_DIR, 'cn_mobile_net.jsonl');
  const cnDomPath = path.join(CLEAN_DIR, 'cn_mobile_dom.jsonl');
  let hasCnMobile = false;
  try { await fs.access(cnNetPath); await fs.access(cnDomPath); hasCnMobile = true; } catch {}
  if (hasCnMobile && !process.env.RECRAWL_CN_MOBILE) {
    await relabelFile(teacher, cnNetPath, cnNetPath, 'net');
    await relabelFile(teacher, cnDomPath, cnDomPath, 'dom');
  } else {
    await crawlCnMobileMediaNegatives(teacher);
  }
  const vpNetPath = path.join(CLEAN_DIR, 'video_players_net.jsonl');
  try { await fs.access(vpNetPath); await relabelFile(teacher, vpNetPath, vpNetPath, 'net'); } catch {}
}

main().catch((e) => { console.error(e); process.exit(1); });
