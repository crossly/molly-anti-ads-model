#!/usr/bin/env node
/**
 * Fetches fresh EasyList, EasyPrivacy, EasyList China, AdGuard, and uBlock filter lists
 * plus Molly Browser's built-in rules to serve as the weak-supervision teacher corpus.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULES_DIR = path.resolve(__dirname, '../data/rules');
// Optional path to a custom built-in rule list (e.g. Molly Browser's adblock_rules.txt)
const MOLLY_BUILTIN = process.env.MOLLY_BUILTIN_RULES || '';

const LISTS = [
  {
    name: 'easylist',
    urls: [
      'https://easylist.to/easylist/easylist.txt',
      'https://cdn.jsdelivr.net/gh/easylist/easylist@master/easylist/easylist_adservers.txt'
    ]
  },
  {
    name: 'easyprivacy',
    urls: [
      'https://easylist.to/easylist/easyprivacy.txt',
      'https://cdn.jsdelivr.net/gh/easylist/easylist@master/easyprivacy/easyprivacy_trackingservers.txt'
    ]
  },
  {
    name: 'easylistchina',
    urls: [
      'https://easylist-downloads.adblockplus.org/easylistchina.txt',
      'https://cdn.jsdelivr.net/gh/easylist/easylistchina@master/easylistchina.txt'
    ]
  },
  {
    name: 'adguard_base',
    urls: [
      'https://filters.adtidy.org/extension/ublock/filters/2.txt'
    ]
  },
  {
    name: 'adguard_chinese',
    urls: [
      'https://filters.adtidy.org/extension/ublock/filters/224.txt'
    ]
  },
  {
    name: 'adguard_mobile',
    urls: [
      'https://filters.adtidy.org/extension/ublock/filters/11.txt'
    ]
  },
  {
    name: 'ublock_filters',
    urls: [
      'https://ublockorigin.github.io/uAssets/filters/filters.txt',
      'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt'
    ]
  },
  {
    name: 'ublock_privacy',
    urls: [
      'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
      'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/privacy.txt'
    ]
  },
  {
    name: 'adguard_tracking',
    urls: [
      'https://filters.adtidy.org/extension/ublock/filters/3.txt'
    ]
  },
  {
    name: 'adguard_mobile_annoyances',
    urls: [
      'https://filters.adtidy.org/extension/ublock/filters/20.txt'
    ]
  },
  {
    name: 'hagezi_light_abp',
    urls: [
      'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/light.txt'
    ]
  },
  {
    name: 'peter_lowe',
    urls: [
      'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=1&mimetype=plaintext'
    ]
  }
];

async function fetchWithFallback(name, urls) {
  for (const url of urls) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'MollyAntiAdsCollector/1.0' }
      });
      clearTimeout(timer);
      if (!res.ok) {
        console.warn(`[rules] ${name} HTTP ${res.status} from ${url}`);
        continue;
      }
      const text = await res.text();
      if (text.length < 500) continue;
      const outPath = path.join(RULES_DIR, `${name}.txt`);
      await fs.writeFile(outPath, text, 'utf8');
      const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith('!') && !l.startsWith('[')).length;
      console.log(`[rules] OK ${name}: ${lines} rules (${(text.length / 1024).toFixed(1)} KB)`);
      return { name, ok: true, lines, bytes: text.length };
    } catch (err) {
      console.warn(`[rules] ${name} failed from ${url}: ${err.message}`);
    }
  }
  return { name, ok: false, lines: 0, bytes: 0 };
}

async function main() {
  await fs.mkdir(RULES_DIR, { recursive: true });
  const results = await Promise.all(LISTS.map((l) => fetchWithFallback(l.name, l.urls)));

  if (MOLLY_BUILTIN) {
    try {
      const mollyText = await fs.readFile(MOLLY_BUILTIN, 'utf8');
      await fs.writeFile(path.join(RULES_DIR, 'molly_builtin.txt'), mollyText, 'utf8');
      const lines = mollyText.split(/\r?\n/).filter((l) => l && !l.startsWith('!') && !l.startsWith('[')).length;
      console.log(`[rules] OK molly_builtin: ${lines} rules`);
      results.push({ name: 'molly_builtin', ok: true, lines, bytes: mollyText.length });
    } catch (err) {
      console.warn(`[rules] Could not copy MOLLY_BUILTIN_RULES (${MOLLY_BUILTIN}): ${err.message}`);
    }
  }

  const totalRules = results.reduce((s, r) => s + r.lines, 0);
  const okCount = results.filter((r) => r.ok).length;
  console.log(`[rules] Finished: ${okCount}/${results.length} lists fetched, ${totalRules} total rule lines.`);
  await fs.writeFile(path.join(RULES_DIR, 'manifest.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
