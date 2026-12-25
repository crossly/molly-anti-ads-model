#!/usr/bin/env node
/**
 * Probes candidate online movie / TV drama / anime streaming sites with a fast HTTP GET
 * and selects 100 live, reachable, distinct-domain sites (balanced Chinese + Global/English).
 * Automatically skips dead hosts, parked domains, and Cloudflare/CAPTCHA challenge pages.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAND_PATH = path.resolve(__dirname, '../data/candidate_movie_sites.json');
const OUT_PATH = path.join(__dirname, 'movie_sites.json');

const EXTRA_SEEDS = [
  { url: 'https://www.olevod.com/', host: 'www.olevod.com', etld: 'olevod.com', source: 'cn_seed' },
  { url: 'https://www.iyf.tv/', host: 'www.iyf.tv', etld: 'iyf.tv', source: 'cn_seed' },
  { url: 'https://gimytv.me/', host: 'gimytv.me', etld: 'gimytv.me', source: 'cn_seed' },
  { url: 'https://www.mvffm.net/', host: 'www.mvffm.net', etld: 'mvffm.net', source: 'cn_seed' },
  { url: 'https://www.dbkk.cc/', host: 'www.dbkk.cc', etld: 'dbkk.cc', source: 'cn_seed' },
  { url: 'https://cupfox.app/', host: 'cupfox.app', etld: 'cupfox.app', source: 'cn_seed' },
  { url: 'https://momovod.app/', host: 'momovod.app', etld: 'momovod.app', source: 'cn_seed' },
  { url: 'https://www.1905.com/', host: 'www.1905.com', etld: '1905.com', source: 'cn_seed' },
  { url: 'https://www.iq.com/', host: 'www.iq.com', etld: 'iq.com', source: 'cn_seed' },
  { url: 'https://wetv.vip/', host: 'wetv.vip', etld: 'wetv.vip', source: 'cn_seed' },
  { url: 'https://www.dailymotion.com/', host: 'www.dailymotion.com', etld: 'dailymotion.com', source: 'en_seed' },
  { url: 'https://tubitv.com/', host: 'tubitv.com', etld: 'tubitv.com', source: 'en_seed' },
  { url: 'https://pluto.tv/', host: 'pluto.tv', etld: 'pluto.tv', source: 'en_seed' },
  { url: 'https://www.viki.com/', host: 'www.viki.com', etld: 'viki.com', source: 'en_seed' },
  { url: 'https://watch.plex.tv/', host: 'watch.plex.tv', etld: 'plex.tv', source: 'en_seed' },
];

const CHALLENGE_RE = /(just a moment\.\.\.|cf-browser-verification|challenges\.cloudflare\.com|turnstile|g-recaptcha|hcaptcha|verify you are human|attention required! \| cloudflare)/i;
const BAD_HOST_RE = /(porn|xxx|sex|adult|hentai|jav|nude|cam|strip|onlyfans|xvideos|xhamster|xnxx|pornhub|chaturbate|brazzers|nsfw|18\+|erotic|milf|fetish|ecchi)/i;

async function probe(item) {
  if (BAD_HOST_RE.test(item.url) || BAD_HOST_RE.test(item.host)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(item.url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html')) return null;
    const text = (await res.text()).slice(0, 60000);
    if (text.length < 1800) return null;
    if (CHALLENGE_RE.test(text)) return null;
    const finalUrl = res.url || item.url;
    const finalHost = new URL(finalUrl).hostname.toLowerCase();
    if (BAD_HOST_RE.test(finalHost)) return null;
    const isCn = /[\u4e00-\u9fff]{6,}/.test(text);
    return {
      url: finalUrl,
      host: finalHost,
      etld: item.etld,
      region: isCn ? 'cn_movie' : 'en_movie',
      source: item.source
    };
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function main() {
  const raw = JSON.parse(await fs.readFile(CAND_PATH, 'utf8'));
  const cnFirst = [
    ...EXTRA_SEEDS,
    ...raw.filter((x) => x.source === 'laoma528' || x.source === 'yingshidaohang'),
    ...raw.filter((x) => x.source === 'fmhy').slice(0, 260)
  ];

  // Deduplicate by etld
  const seen = new Set();
  const queue = [];
  for (const item of cnFirst) {
    if (!seen.has(item.etld)) {
      seen.add(item.etld);
      queue.push(item);
    }
  }

  console.log(`[probe] Probing ${queue.length} candidate movie/TV streaming domains...`);
  const liveCn = [];
  const liveEn = [];
  const finalEtlds = new Set();
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length && (liveCn.length + liveEn.length) < 120) {
      const item = queue[cursor++];
      const ok = await probe(item);
      if (!ok) continue;
      if (finalEtlds.has(ok.etld)) continue;
      finalEtlds.add(ok.etld);
      if (ok.region === 'cn_movie') liveCn.push(ok);
      else liveEn.push(ok);
    }
  }

  await Promise.all(Array.from({ length: 24 }, () => worker()));

  // Pick up to 100 balanced (preferring all live CN streaming sites + EN streaming sites to hit 100)
  const selected = [...liveCn.slice(0, 55), ...liveEn.slice(0, Math.max(0, 100 - Math.min(liveCn.length, 55)))];
  if (selected.length < 100) {
    for (const x of [...liveCn.slice(55), ...liveEn]) {
      if (selected.length >= 100) break;
      if (!selected.includes(x)) selected.push(x);
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    total: selected.length,
    cnCount: selected.filter((s) => s.region === 'cn_movie').length,
    enCount: selected.filter((s) => s.region === 'en_movie').length,
    sites: selected
  };
  await fs.writeFile(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`[probe] Selected ${out.total} LIVE streaming sites (CN=${out.cnCount}, EN=${out.enCount}) -> ${OUT_PATH}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
