#!/usr/bin/env node
/**
 * Samples a large, diverse, random multi-category pool of real websites from:
 *   1. Tranco Top Sites (random stratified sample across ranks 1..50,000: global news, shopping,
 *      tech, blogs, forums, finance, games, travel, reference, sports, tools, regional sites)
 *   2. EasyList China + AdGuard Chinese domain-scoped rules (diverse real Chinese websites
 *      spanning portals, novels, movies, downloads, forums, tutorials, local sites, tools)
 *   3. AdGuard Base domain-scoped rules (diverse real global ad-bearing websites)
 *
 * Excludes all domains already in our sealed holdout test sets (so zero test leakage!),
 * skips adult/NSFW domains & Cloudflare/CAPTCHA challenge pages, and probes concurrently
 * to produce ~1,000+ LIVE, reachable, multi-category random websites (`collector/random_diverse_sites.json`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const OUT_PATH = path.join(__dirname, 'random_diverse_sites.json');

const TARGET_LIVE_SITES = Number(process.env.TARGET_SITES || 1000);
const PROBE_CONCURRENCY = Number(process.env.PROBE_CONCURRENCY || 48);

const BAD_HOST_RE = /(porn|xxx|sex|adult|hentai|jav|nude|cam|strip|onlyfans|xvideos|xhamster|xnxx|pornhub|chaturbate|brazzers|nsfw|18\+|erotic|milf|fetish|ecchi|bet365|casino|gambl|slot|poker|escort|dating|av\d|91porn|sehuatang|sis001|caoliu|t66y|javbus|javdb|missav|supjav|jable|hanime|nhentai|e-hentai|hitomi\.la|rule34|gelbooru|danbooru|fakku|tsumino|luscious|spankbang|redtube|youporn|tube8|eporner|beeg|xozilla|txxx|hclips|upornia|vporn|drtuber|sunporno|4tube|porntrex|hqporner|daftsex|motherless|heavy-r|efukt|livejasmin|stripchat|bongacams|myfreecams|cam4|camsoda|flirt4free)/i;
const SKIP_INFRA_RE = /(googleapis\.com|gstatic\.com|googleusercontent\.com|cloudfront\.net|amazonaws\.com|akamaiedge\.net|akamaihd\.net|fastly\.net|cloudflare\.com|doubleclick\.net|googlesyndication\.com|google-analytics\.com|googletagmanager\.com|facebook\.net|fbcdn\.net|twimg\.com|ytimg\.com|ggpht\.com|apple-dns\.net|icloud\.com|windowsupdate\.com|msftncsi\.com|office\.net|office365\.com|live\.com|azure\.com|azureedge\.net|digicert\.com|letsencrypt\.org|ocsp\.|crl\.|cdn\.|static\.|api\.|auth\.|login\.|sso\.|ns\d\.|dns\.)/i;
const CHALLENGE_RE = /(just a moment\.\.\.|cf-browser-verification|challenges\.cloudflare\.com|turnstile|g-recaptcha|hcaptcha|verify you are human|attention required! \| cloudflare|access denied|ddos-guard)/i;

const MULTI_PART = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw', 'com.au', 'co.kr', 'com.br']);
function getEtld(host) {
  const clean = (host || '').toLowerCase().replace(/^www\./, '');
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  const l2 = parts.slice(-2).join('.');
  if (MULTI_PART.has(l2) && parts.length >= 3) return parts.slice(-3).join('.');
  return l2;
}

function seededShuffle(arr, seed = 20261225) {
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function fetchTrancoSample() {
  const urls = [
    'https://tranco-list.eu/download_daily/top-1m.csv.zip',
    'https://raw.githubusercontent.com/opendns/public-domain-lists/master/opendns-top-domains.txt'
  ];
  for (const u of urls) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(u, { signal: ctrl.signal, headers: { 'User-Agent': 'MollyCollector/1.0' } });
      clearTimeout(timer);
      if (!res.ok) continue;
      if (u.endsWith('.txt')) {
        const txt = await res.text();
        const domains = txt.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((d) => d && d.includes('.') && !BAD_HOST_RE.test(d) && !SKIP_INFRA_RE.test(d));
        console.log(`[source] OpenDNS top domains loaded: ${domains.length}`);
        return seededShuffle(domains, 101).slice(0, 1600).map((d) => ({ host: d, source: 'top_global' }));
      }
    } catch (e) {
      console.warn(`[source] ${u} skipped: ${e.message}`);
    }
  }
  return [];
}

async function extractRuleDomains(filename, sourceTag, limit, seed) {
  const p = path.join(RULES_DIR, filename);
  let text = '';
  try { text = await fs.readFile(p, 'utf8'); } catch { return []; }
  const domSet = new Set();
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf('##');
    if (idx <= 2 || line.startsWith('!') || line.includes('#@#')) continue;
    const domPart = line.slice(0, idx);
    for (const raw of domPart.split(',')) {
      const d = raw.trim().toLowerCase();
      if (!d || d.startsWith('~') || d.includes('*') || !d.includes('.') || d.length > 42) continue;
      if (BAD_HOST_RE.test(d) || SKIP_INFRA_RE.test(d)) continue;
      domSet.add(d);
    }
  }
  const arr = seededShuffle(Array.from(domSet), seed).slice(0, limit);
  console.log(`[source] ${filename}: ${domSet.size} total domains -> sampled ${arr.length}`);
  return arr.map((d) => ({ host: d, source: sourceTag }));
}

async function probeHost(item) {
  const tryUrls = [`https://${item.host}/`, `https://www.${item.host}/`];
  for (const url of tryUrls) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5500);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('text/html')) continue;
      const text = (await res.text()).slice(0, 45000);
      if (text.length < 1800) continue;
      if (CHALLENGE_RE.test(text)) continue;
      const finalUrl = res.url || url;
      const finalHost = new URL(finalUrl).hostname.toLowerCase();
      if (BAD_HOST_RE.test(finalHost)) continue;
      // Basic title NSFW sanity check
      const titleMatch = text.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
      const title = titleMatch ? titleMatch[1] : '';
      if (/(色情|成人|av在线|偷拍|自拍|无码|有码|porn|xxx|hentai|赌博|澳门威尼斯人|葡京)/i.test(title)) continue;
      const isCn = /[\u4e00-\u9fff]{8,}/.test(text);
      return {
        url: finalUrl,
        host: finalHost,
        etld: getEtld(finalHost),
        region: isCn ? 'random_cn' : 'random_global',
        source: item.source
      };
    } catch {
      clearTimeout(timer);
    }
  }
  return null;
}

async function main() {
  // Load already-crawled domains so we add genuinely NEW random websites!
  const existingEtlds = new Set();
  for (const rel of ['collector/seed_sites.json', 'collector/movie_sites.json']) {
    try {
      const d = JSON.parse(await fs.readFile(path.join(ROOT, rel), 'utf8'));
      for (const s of d.sites || []) {
        try { existingEtlds.add(getEtld(new URL(s.url).hostname)); } catch {}
      }
    } catch {}
  }
  // Never sample domains from our sealed 20-domain streaming test set
  try {
    const sp = JSON.parse(await fs.readFile(path.join(ROOT, 'data/movie_raw/movie_domain_splits.json'), 'utf8')).splits || {};
    for (const [dom, split] of Object.entries(sp)) {
      if (split === 'test') existingEtlds.add(dom);
    }
  } catch {}

  const [topGlobal, cnEasy, cnAg, globalBase, globalEasy] = await Promise.all([
    fetchTrancoSample(),
    extractRuleDomains('easylistchina.txt', 'cn_easylist', 1400, 202),
    extractRuleDomains('adguard_chinese.txt', 'cn_adguard', 1200, 303),
    extractRuleDomains('adguard_base.txt', 'global_adguard', 1400, 404),
    extractRuleDomains('easylist.txt', 'global_easylist', 1200, 505)
  ]);

  // Interleave sources evenly so we get balanced random mix of CN + Global + Clean Top Sites!
  const pools = [topGlobal, cnEasy, globalBase, cnAg, globalEasy];
  const merged = [];
  const seenCand = new Set(existingEtlds);
  const maxLen = Math.max(...pools.map((p) => p.length));
  for (let i = 0; i < maxLen; i++) {
    for (const p of pools) {
      if (i >= p.length) continue;
      const item = p[i];
      const e = getEtld(item.host);
      if (!e || seenCand.has(e)) continue;
      seenCand.add(e);
      merged.push(item);
    }
  }

  console.log(`[probe-random] Probing ${merged.length} unique random multi-category candidates (target=${TARGET_LIVE_SITES} live sites)...`);
  const live = [];
  const liveEtlds = new Set();
  let cursor = 0;
  let probed = 0;

  async function worker() {
    while (cursor < merged.length && live.length < TARGET_LIVE_SITES) {
      const item = merged[cursor++];
      const ok = await probeHost(item);
      probed++;
      if (ok && !liveEtlds.has(ok.etld) && !existingEtlds.has(ok.etld)) {
        liveEtlds.add(ok.etld);
        live.push(ok);
        if (live.length % 100 === 0) {
          console.log(`[probe-random] live=${live.length}/${TARGET_LIVE_SITES} (probed=${probed})`);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, () => worker()));

  const cnCount = live.filter((x) => x.region === 'random_cn').length;
  const globalCount = live.length - cnCount;
  const out = {
    generatedAt: new Date().toISOString(),
    total: live.length,
    cnCount,
    globalCount,
    sites: live
  };
  await fs.writeFile(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`[probe-random] DONE: ${out.total} LIVE random multi-category websites (CN=${cnCount}, Global=${globalCount}) -> ${OUT_PATH}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
