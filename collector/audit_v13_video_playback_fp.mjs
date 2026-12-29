#!/usr/bin/env node
/**
 * Live Video Playback False-Positive Stress Audit for v13 (`molly-net-v1` + `molly-dom-v1` + `molly_ai_l4_dom.js`):
 *   - Drills into real playback pages across ~120 CN & Global movie/TV/anime websites
 *   - Audits EVERY real video-critical 3P network request (WITHOUT blocking, so the full player chain loads!):
 *       1) Video streams & playlists by URL ext (`.m3u8`, `.mpd`, `.ts`, `.m4s`, `.mp4`, `.flv`, `.webm`, `.key`, `.vtt`)
 *       2) Extensionless video streams detected by real HTTP response `Content-Type`
 *          (`mpegurl`, `video/*`, `dash+xml`, `mp2t`, `f4m`)!
 *       3) Video player iframes (`sub_frame` inside player container / `allowfullscreen` / `jx.` / `player` / `embed`)
 *       4) Video player JS libraries (`hls.js`, `artplayer`, `dplayer`, `video.js`, `jwplayer`, `plyr`, `xgplayer`, `ckplayer`, `clappr`, `shaka`, `dash`)
 *   - Audits DOM (`molly-dom-v1` via live `molly_ai_l4_dom.js` logic) on every playback page:
 *       1) Does ANY `<video>` or player `<iframe>` or player wrapper get hidden at Safe / Balanced / Aggressive?
 *       2) Does ANY episode/source selector button (`第1集`, `上一集`, `线路1`) get hidden?
 *
 * Output: data/audit/v13_video_playback_fp_audit.json
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { MollyDomModel, MollyNetModel } from '../packages/core/dist/index.js';
import { TeacherRuleEngine, extractHost, getEtld1, isThirdPartyRequest } from './rule_matcher.mjs';

process.on('uncaughtException', (err) => {
  if (err && /socket|closed|Target closed|Session closed|ECONNRESET/i.test(String(err.message))) return;
});
process.on('unhandledRejection', () => {});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const RULES_DIR = path.join(ROOT, 'data/rules');
const OUT_PATH = path.join(AUDIT_DIR, 'v13_video_playback_fp_audit.json');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const UA_MOBILE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36';

const VIDEO_EXT_RE = /\.(?:m3u8|mpd|ts|m4s|mp4|flv|webm|mkv|key|vtt)(?:\?|$)/i;
const VIDEO_CT_RE = /(mpegurl|video\/|dash\+xml|mp2t|vnd\.apple\.mpegurl|f4m)/i;
const PLAYER_LIB_RE = /(hls(?:\.min)?\.js|artplayer|dplayer|video(?:\.min)?\.js|jwplayer|plyr|xgplayer|ckplayer|clappr|shaka-player|dash\.all|flv(?:\.min)?\.js|mui-player|nplayer|aliplayer|tcplayer|bitmovin)/i;
const AD_HOST_RE = /(doubleclick|googlesyndication|googleadservices|googletagmanager|google-analytics|adnxs|taboola|outbrain|criteo|popads|acscdn|pemsrv|pubadx|adsco\.re|82gd88v|qiq15od|aizhantj|cnzz|hm\.baidu|51\.la|clarity\.ms)/i;

const PRIORITY_VIDEO_SITES = [
  'https://dm84.top/',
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
  'https://ddmf.net/',
  'https://www.aeete.com/',
  'https://www.4kvm.cc/',
  'https://www.hhkan2.com/',
  'https://www.sotvla.cc/',
  'https://www.lsjys11.com/',
  'https://gy4k.top/',
  'https://www.77dpw.vip/',
  'https://www.dbku.tv/',
  'https://www.yingxivod.com/',
  'https://www.appmovie.art/'
];

function buildSitePool(limit = 120) {
  const seen = new Set();
  const pool = [];
  const add = (u, region = 'cn') => {
    const h = extractHost(u);
    const e = getEtld1(h);
    if (!e || seen.has(e)) return;
    seen.add(e);
    pool.push({ url: u, etld: e, region });
  };
  for (const u of PRIORITY_VIDEO_SITES) add(u, 'cn');
  const msPath = path.join(__dirname, 'movie_sites.json');
  if (fs.existsSync(msPath)) {
    const ms = JSON.parse(fs.readFileSync(msPath, 'utf8'));
    for (const s of ms.sites || []) add(s.url, s.region === 'cn_movie' ? 'cn' : 'global');
  }
  const s2000Path = path.join(AUDIT_DIR, 'mobile_vertical_2000_seeds.json');
  if (fs.existsSync(s2000Path)) {
    const s2 = JSON.parse(fs.readFileSync(s2000Path, 'utf8'));
    // Prefer CN movie/anime first, then Global movie/anime!
    for (const s of (s2.sites || []).filter((x) => x.region === 'cn' && (x.vertical === 'movie_tv' || x.vertical === 'anime'))) {
      add(s.url, 'cn');
    }
    for (const s of (s2.sites || []).filter((x) => x.region === 'global' && (x.vertical === 'movie_tv' || x.vertical === 'anime'))) {
      if (pool.length >= limit) break;
      add(s.url, 'global');
    }
  }
  return pool.slice(0, limit);
}

function pickPlayAndDetailLinks(pageEtld) {
  const MULTI = new Set(['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw']);
  const getEtld = (h) => {
    if (!h) return '';
    const p = h.toLowerCase().split('.');
    if (p.length <= 2) return h.toLowerCase();
    const l2 = p.slice(-2).join('.');
    if (MULTI.has(l2) && p.length >= 3) return p.slice(-3).join('.');
    return l2;
  };
  const BAD = /(login|register|signup|search|javascript:|mailto:|#|logout|privacy|terms|dmca|about|contact|download|app)/i;
  const PLAY_RE = /(\/p\/|vodplay|\/play\/|\/play-|\/watch\/|\/video\/|-\d+-\d+\.html|\/ep\/|episode|\/bofang)/i;
  const DETAIL_RE = /(\/v\/|voddetail|\/detail\/|\/show\/|\/movie\/|\/anime\/|\/drama\/|\/tv\/|\/film\/|\/vod\/|\/bangumi\/)/i;
  const EP_TXT = /^(第?\d{1,3}[集话期]?|EP\s?\d+|HD|BD|正片|立即播放|播放|第1集|全集|\d{1,3})$/i;

  let bestPlay = null, bestDetail = null;
  const anchors = Array.from(document.querySelectorAll('a[href]'));
  for (let i = 0; i < Math.min(anchors.length, 450); i++) {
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
    if (PLAY_RE.test(u.pathname + u.search) || EP_TXT.test(txt)) {
      const sc = (PLAY_RE.test(u.pathname) ? 10 : 0) + (EP_TXT.test(txt) ? 6 : 0) + (vis ? 3 : 0);
      if (!bestPlay || sc > bestPlay.sc) bestPlay = { href: u.href, sc };
    }
    if (DETAIL_RE.test(u.pathname) || (a.querySelector('img') && /\d{2,}/.test(u.pathname))) {
      const sc = (DETAIL_RE.test(u.pathname) ? 8 : 0) + (a.querySelector('img') ? 4 : 0) + (vis ? 2 : 0);
      if (!bestDetail || sc > bestDetail.sc) bestDetail = { href: u.href, sc };
    }
  }
  return { playHref: bestPlay?.href || null, detailHref: bestDetail?.href || null };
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

/**
 * Inspects actual video player elements & episode controls on the playback page,
 * then checks if live `molly_ai_l4_dom.js` hid any of them (or any ancestor of them!).
 */
function checkDomVideoProtectionInPage() {
  const isHiddenByMolly = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute('data-molly-ai-hidden') === '1') {
        return {
          hidden: true,
          hiddenTag: cur.tagName.toLowerCase(),
          hiddenId: (cur.id || '').slice(0, 50),
          hiddenCls: (typeof cur.className === 'string' ? cur.className : '').slice(0, 80)
        };
      }
      cur = cur.parentElement;
    }
    return { hidden: false };
  };

  const playersFound = [];
  const hiddenPlayers = [];

  // 1. Check <video> elements
  for (const v of Array.from(document.querySelectorAll('video'))) {
    const r = v.getBoundingClientRect();
    if (r.width < 120 && r.height < 80) continue;
    const st = isHiddenByMolly(v);
    const info = { kind: 'video_tag', src: (v.currentSrc || v.src || '').slice(0, 120), w: Math.round(r.width), h: Math.round(r.height), ...st };
    playersFound.push(info);
    if (st.hidden) hiddenPlayers.push(info);
  }

  // 2. Check player <iframe> elements (large iframes >= 200x120 with allowfullscreen or player-like src/parent)
  for (const fr of Array.from(document.querySelectorAll('iframe'))) {
    const src = (fr.getAttribute('src') || fr.getAttribute('data-src') || '').trim();
    const allow = (fr.getAttribute('allow') || '').toLowerCase();
    const hasFs = fr.hasAttribute('allowfullscreen') || fr.hasAttribute('webkitallowfullscreen') || allow.includes('fullscreen');
    const r = fr.getBoundingClientRect();
    const parentCls = ((fr.parentElement?.id || '') + ' ' + (typeof fr.parentElement?.className === 'string' ? fr.parentElement.className : '')).toLowerCase();
    const looksPlayer = hasFs || /(play|video|vod|jx|embed|stream|dplayer|artplayer|macplayer|p_box)/i.test(src + ' ' + parentCls + ' ' + (fr.id || '') + ' ' + (fr.className || ''));
    const looksAd = /(doubleclick|googlesyndication|googleads|adnxs|taboola|outbrain|banner|sponsor|popads)/i.test(src);
    if (!looksPlayer || looksAd) continue;
    const st = isHiddenByMolly(fr);
    if (!st.hidden && (r.width < 180 || r.height < 100)) continue;
    const info = { kind: 'player_iframe', src: src.slice(0, 160), hasFs, w: Math.round(r.width), h: Math.round(r.height), ...st };
    playersFound.push(info);
    if (st.hidden) hiddenPlayers.push(info);
  }

  // 3. Check episode buttons (`第1集`, `上一集`, `下一集`, `线路1`)
  let episodeBtnsChecked = 0;
  const hiddenEpisodeBtns = [];
  for (const a of Array.from(document.querySelectorAll('a[href], li'))) {
    const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!/^(第?\d{1,3}[集话期]|上一集|下一集|线路\d+|EP\s?\d+)$/i.test(txt)) continue;
    episodeBtnsChecked++;
    const st = isHiddenByMolly(a);
    if (st.hidden && hiddenEpisodeBtns.length < 5) {
      hiddenEpisodeBtns.push({ txt, tag: a.tagName.toLowerCase(), ...st });
    }
    if (episodeBtnsChecked >= 30) break;
  }

  return {
    playersFound,
    hiddenPlayers,
    episodeBtnsChecked,
    hiddenEpisodeBtns,
    totalAiHiddenOnPage: window.__mollyAiShield ? window.__mollyAiShield.getStats().hiddenCount : 0
  };
}

async function auditOneVideoSite(browser, site, netModel, domB64, l4DomScript, teacher) {
  const siteUrl = site.url;
  const siteEtld = site.etld;
  const nSafe = netModel.meta.threshold_safe;
  const nBal = netModel.meta.threshold_balanced;

  const rec = {
    siteUrl,
    etld: siteEtld,
    region: site.region,
    ok: false,
    reachedPlayPage: false,
    playUrl: '',
    videoNetAssets: [], // all 3P video streams, playlists, player iframes, player JS libs
    domAudit: { safe: null, balanced: null, aggressive: null }
  };

  const seenUrl = new Set();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: UA_MOBILE,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true
  });

  try {
    await ctx.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'platform', { get: () => 'Linux armv8l', configurable: true });
        Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
      } catch {}
    });

    const page = await ctx.newPage();

    const recordAsset = (url, rt, category, contentType = '') => {
      if (!url || !url.startsWith('http') || seenUrl.has(url + '|' + rt)) return;
      if (AD_HOST_RE.test(url)) return;
      if (!isThirdPartyRequest(url, page.url() || siteUrl)) return;
      seenUrl.add(url + '|' + rt);
      const p = netModel.predictProbability({ url, resourceType: rt, isThirdParty: 1 });
      const ruleBlocked = teacher.matchNetwork(url, page.url() || siteUrl, rt).blocked;
      rec.videoNetAssets.push({
        category,
        rt,
        url: url.slice(0, 220),
        host: extractHost(url),
        etld: getEtld1(extractHost(url)),
        contentType: contentType.slice(0, 60),
        v13Prob: Number(p.toFixed(4)),
        blockedSafe: p >= nSafe,
        blockedBal: p >= nBal,
        ruleBlocked
      });
    };

    // Inspect EVERY request & response (including extensionless video/* and mpegurl!)
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('http')) return;
      const rt = req.resourceType();
      if (rt === 'media') {
        recordAsset(u, rt, 'media_rt');
      } else if (VIDEO_EXT_RE.test(u)) {
        const ext = (u.match(VIDEO_EXT_RE)?.[0] || '').replace(/\?$/, '').toLowerCase();
        recordAsset(u, rt, ext === '.m3u8' || ext === '.mpd' ? 'hls_dash_playlist' : ext === '.key' || ext === '.vtt' ? 'stream_key_or_sub' : 'video_segment_or_file');
      } else if (rt === 'script' && PLAYER_LIB_RE.test(u)) {
        recordAsset(u, rt, 'player_js_lib');
      }
    });

    page.on('response', (res) => {
      const u = res.url();
      if (!u.startsWith('http')) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!ct) return;
      const rt = res.request().resourceType();
      if (VIDEO_CT_RE.test(ct)) {
        const cat = ct.includes('mpegurl') || ct.includes('dash')
          ? (VIDEO_EXT_RE.test(u) ? 'hls_dash_playlist' : 'extensionless_playlist_ct')
          : (VIDEO_EXT_RE.test(u) ? 'video_segment_or_file' : 'extensionless_video_ct');
        recordAsset(u, rt, cat, ct);
      }
    });

    // Hop 1: Home
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await page.waitForTimeout(1600);
    await page.evaluate(dismissNotice).catch(() => {});
    rec.ok = true;

    const l1 = await page.evaluate(pickPlayAndDetailLinks, siteEtld).catch(() => ({}));
    let playUrl = l1.playHref;
    if (!playUrl && l1.detailHref) {
      await page.goto(l1.detailHref, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await page.evaluate(dismissNotice).catch(() => {});
      const l2 = await page.evaluate(pickPlayAndDetailLinks, siteEtld).catch(() => ({}));
      playUrl = l2.playHref || (page.url() !== siteUrl ? page.url() : null);
    }

    if (playUrl && getEtld1(extractHost(playUrl)) === siteEtld) {
      if (page.url() !== playUrl) {
        await page.goto(playUrl, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
      }
      await page.waitForTimeout(3800); // Give player iframe + hls.js time to fetch manifest & segments!
      await page.evaluate(dismissNotice).catch(() => {});

      // Tap player center once to trigger click-to-play HLS loading if lazy!
      const playerCenter = await page.evaluate(() => {
        const el = document.querySelector('iframe[allowfullscreen], .MacPlayer, #playleft, .player, .p_box, video');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 100 && r.top >= 0 && r.top < 700) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        return null;
      }).catch(() => null);
      if (playerCenter) {
        await page.touchscreen.tap(playerCenter.x, playerCenter.y).catch(() => {});
        await page.waitForTimeout(2200);
      }

      if (getEtld1(extractHost(page.url())) === siteEtld) {
        rec.reachedPlayPage = true;
        rec.playUrl = page.url().slice(0, 180);

        // Record actual player iframe URLs from DOM as 'player_iframe' Net assets
        const ifrSrcs = await page.evaluate(() => {
          const out = [];
          for (const fr of Array.from(document.querySelectorAll('iframe'))) {
            const src = (fr.getAttribute('src') || '').trim();
            const r = fr.getBoundingClientRect();
            const allow = (fr.getAttribute('allow') || '').toLowerCase();
            const hasFs = fr.hasAttribute('allowfullscreen') || allow.includes('fullscreen');
            if (src.startsWith('http') && r.width >= 200 && r.height >= 120 && (hasFs || /play|jx|embed|vod|video|stream/i.test(src))) {
              out.push(src);
            }
          }
          return out;
        }).catch(() => []);
        for (const s of ifrSrcs) recordAsset(s, 'sub_frame', 'player_iframe');

        // Also check inner player iframes for <video> tags!
        // Now inject LIVE `molly_ai_l4_dom.js` and test Safe -> Balanced -> Aggressive!
        await page.addScriptTag({ content: l4DomScript }).catch(() => {});
        for (const domMode of ['safe', 'balanced', 'aggressive']) {
          await page.evaluate(({ b64, m }) => {
            if (window.__mollyAiShield) window.__mollyAiShield.initFromBase64(b64, m);
          }, { b64: domB64, m: domMode }).catch(() => {});
          await page.waitForTimeout(350);
          rec.domAudit[domMode] = await page.evaluate(checkDomVideoProtectionInPage).catch(() => null);
        }
      }
    }
  } catch (e) {
    rec.err = String(e.message || e).slice(0, 80);
  } finally {
    await ctx.close().catch(() => {});
  }
  return rec;
}

async function auditWithTimeout(browser, site, netModel, domB64, l4DomScript, teacher, timeoutMs = 30000) {
  let t;
  const tp = new Promise((res) => {
    t = setTimeout(() => res({ siteUrl: site.url, etld: site.etld, region: site.region, ok: false, reachedPlayPage: false, err: 'timeout', videoNetAssets: [], domAudit: {} }), timeoutMs);
  });
  const r = await Promise.race([auditOneVideoSite(browser, site, netModel, domB64, l4DomScript, teacher), tp]);
  clearTimeout(t);
  return r;
}

async function main() {
  await fsp.mkdir(AUDIT_DIR, { recursive: true });
  const limitIdx = process.argv.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(process.argv[limitIdx + 1]) : 120;

  const sites = buildSitePool(limit);
  console.log(`[video-fp] Auditing ${sites.length} real movie/TV/anime playback pages (Net + live DOM Safe/Bal/Agg, concurrency=10)...`);

  const teacher = await TeacherRuleEngine.loadFromDir(RULES_DIR);
  const netBytes = fs.readFileSync(path.join(ROOT, 'packages/molly-adapter/dist/rawfile/molly-net-v1.mollybin'));
  const domBytes = fs.readFileSync(path.join(ROOT, 'packages/molly-adapter/dist/rawfile/molly-dom-v1.mollybin'));
  const l4DomScript = fs.readFileSync(path.join(ROOT, 'packages/molly-adapter/dist/rawfile/molly_ai_l4_dom.js'), 'utf8');
  const netModel = new MollyNetModel(netBytes);
  const domB64 = domBytes.toString('base64');

  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--disable-popup-blocking', '--disable-gpu', '--autoplay-policy=no-user-gesture-required']
  });

  const results = [];
  let cursor = 0, done = 0;
  const t0 = Date.now();

  await Promise.all(
    Array.from({ length: 10 }, async () => {
      while (cursor < sites.length) {
        const s = sites[cursor++];
        const r = await auditWithTimeout(browser, s, netModel, domB64, l4DomScript, teacher, 30000);
        results.push(r);
        done++;
        if (done % 20 === 0 || done === sites.length) {
          const playOk = results.filter((x) => x.reachedPlayPage).length;
          const assets = results.reduce((a, x) => a + (x.videoNetAssets?.length || 0), 0);
          const safeNetFP = results.reduce((a, x) => a + (x.videoNetAssets || []).filter((v) => v.blockedSafe).length, 0);
          const safeDomFP = results.filter((x) => (x.domAudit?.safe?.hiddenPlayers?.length || 0) > 0).length;
          console.log(`  [video-fp] ${done}/${sites.length} (${((Date.now() - t0) / 1000).toFixed(0)}s) | playPages=${playOk} | videoNetAssets=${assets} (safeFP=${safeNetFP}) | domHiddenPlayerSites(safe)=${safeDomFP}`);
        }
      }
    })
  );

  await browser.close().catch(() => {});

  // Aggregate comprehensive FP summary
  const allAssets = [];
  for (const r of results) {
    for (const a of r.videoNetAssets || []) allAssets.push({ site: r.etld, playUrl: r.playUrl, ...a });
  }
  const byCategory = {};
  for (const a of allAssets) {
    if (!byCategory[a.category]) byCategory[a.category] = { total: 0, blockedSafe: 0, blockedBal: 0, ruleBlocked: 0 };
    byCategory[a.category].total++;
    if (a.blockedSafe) byCategory[a.category].blockedSafe++;
    if (a.blockedBal) byCategory[a.category].blockedBal++;
    if (a.ruleBlocked) byCategory[a.category].ruleBlocked++;
  }

  const domSummary = {};
  for (const m of ['safe', 'balanced', 'aggressive']) {
    let sitesWithPlayers = 0, totalPlayers = 0, hiddenPlayers = 0, hiddenPlayerSites = 0, epChecked = 0, hiddenEp = 0;
    const fpList = [];
    for (const r of results) {
      const da = r.domAudit?.[m];
      if (!da) continue;
      if ((da.playersFound?.length || 0) > 0) {
        sitesWithPlayers++;
        totalPlayers += da.playersFound.length;
        if ((da.hiddenPlayers?.length || 0) > 0) {
          hiddenPlayerSites++;
          hiddenPlayers += da.hiddenPlayers.length;
          fpList.push({ site: r.etld, playUrl: r.playUrl, hiddenPlayers: da.hiddenPlayers });
        }
      }
      epChecked += da.episodeBtnsChecked || 0;
      hiddenEp += da.hiddenEpisodeBtns?.length || 0;
    }
    domSummary[m] = { sitesWithPlayers, totalPlayers, hiddenPlayers, hiddenPlayerSites, epChecked, hiddenEp, fpCases: fpList };
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    thresholds: { netSafe: netModel.meta.threshold_safe, netBal: netModel.meta.threshold_balanced },
    sitesAttempted: sites.length,
    sitesOk: results.filter((r) => r.ok).length,
    playPagesReached: results.filter((r) => r.reachedPlayPage).length,
    totalVideoNetAssets: allAssets.length,
    netByCategory: byCategory,
    netSafeFPs: allAssets.filter((a) => a.blockedSafe),
    netBalFPs: allAssets.filter((a) => a.blockedBal && !a.blockedSafe),
    domSummary
  };

  await fsp.writeFile(OUT_PATH, JSON.stringify({ summary, results }, null, 2), 'utf8');
  console.log('\n=== v13 VIDEO PLAYBACK FP AUDIT SUMMARY ===');
  console.log(JSON.stringify({
    sitesAttempted: summary.sitesAttempted,
    sitesOk: summary.sitesOk,
    playPagesReached: summary.playPagesReached,
    totalVideoNetAssets: summary.totalVideoNetAssets,
    netByCategory: summary.netByCategory,
    netSafeFPCount: summary.netSafeFPs.length,
    netBalOnlyFPCount: summary.netBalFPs.length,
    domSummary: Object.fromEntries(Object.entries(domSummary).map(([k, v]) => [k, { ...v, fpCases: v.fpCases.length }]))
  }, null, 2));

  if (summary.netSafeFPs.length > 0) {
    console.log('\n--- NET SAFE FPs (MUST INSPECT!) ---');
    for (const x of summary.netSafeFPs) console.log(`  p=${x.v13Prob} [${x.category}/${x.rt}] on ${x.site} | ct=${x.contentType} | ${x.url}`);
  }
  if (summary.netBalFPs.length > 0) {
    console.log('\n--- NET BALANCED-ONLY FPs ---');
    for (const x of summary.netBalFPs.slice(0, 20)) console.log(`  p=${x.v13Prob} [${x.category}/${x.rt}] on ${x.site} | ct=${x.contentType} | ${x.url}`);
  }
  for (const m of ['safe', 'balanced', 'aggressive']) {
    if (domSummary[m].fpCases.length > 0) {
      console.log(`\n--- DOM HIDDEN VIDEO PLAYERS (${m.toUpperCase()}) ---`);
      for (const c of domSummary[m].fpCases) console.log(`  [${c.site}] ${JSON.stringify(c.hiddenPlayers)}`);
    }
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
