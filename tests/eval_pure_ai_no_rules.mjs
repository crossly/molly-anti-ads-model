#!/usr/bin/env node
/**
 * Pure-AI (ZERO EasyList / ZERO Rules) Ad-Blocking Evaluation across:
 *   1. Unseen General Web Domains (news, tech, blogs, forums, tools)
 *   2. 20 Unseen Online Movie / TV Streaming Domains (homepages + play pages)
 *
 * Evaluates:
 *   - Pure AI DOM only (`molly-dom-v1`)
 *   - Pure AI Combined DOM + Network-URL-Check (`molly-dom-v1` + `molly-net-v1` on element links/imgs/iframes, ZERO rules!)
 *   - Pure AI Network requests (`molly-net-v1`, ZERO rules!)
 *   - Across Safe / Balanced / Aggressive thresholds + breakdown by ad type (rule-covered vs zero-rule)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MollyDomModel, MollyNetModel } from '../packages/core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadJsonl(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function getEtld(host) {
  if (!host) return '';
  const parts = host.toLowerCase().split('.');
  if (parts.length <= 2) return host.toLowerCase();
  const l2 = parts.slice(-2).join('.');
  if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'].includes(l2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return l2;
}

function extractUrls(str) {
  if (!str) return [];
  return str.split(/\s+/).filter((s) => s.startsWith('http://') || s.startsWith('https://'));
}

function scoreDomWithNetBoost(domModel, netModel, r) {
  const pDom = domModel.predictProbability(r);
  const pageEtld = getEtld(r.pageHost || r.pageEtld1 || '');
  let maxNet = 0;
  const urls = [...extractUrls(r.links), ...extractUrls(r.imgs)];
  for (const u of urls) {
    let h = '';
    try { h = new URL(u).hostname.toLowerCase(); } catch { continue; }
    const is3p = getEtld(h) !== pageEtld ? 1 : 0;
    if (!is3p) continue;
    const rt = r.iframeCount > 0 ? 'sub_frame' : (r.imgs && r.imgs.includes(u) ? 'image' : 'xhr');
    const pn = netModel.predictProbability({ url: u, resourceType: rt, isThirdParty: 1 });
    if (pn > maxNet) maxNet = pn;
  }
  return { pDom, maxNet };
}

function metrics(rows, preds) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  let totalArea = 0, removedArea = 0;
  let ruleAds = 0, caughtRuleAds = 0;
  let zeroRuleAds = 0, caughtZeroRuleAds = 0;
  let posters = 0, keptPosters = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const pred = preds[i] ? 1 : 0;
    const y = r.label ? 1 : 0;
    const area = Math.max(0, (r.w || 0) * (r.h || 0));
    if (y === 1) {
      totalArea += area;
      if (pred) { tp++; removedArea += area; } else fn++;
      if (r.matchedByRule === 0) {
        zeroRuleAds++;
        if (pred) caughtZeroRuleAds++;
      } else {
        ruleAds++;
        if (pred) caughtRuleAds++;
      }
    } else {
      if (pred) fp++; else tn++;
      if (r.isProtectedMedia) {
        posters++;
        if (!pred) keptPosters++;
      }
    }
  }
  const precision = tp / Math.max(tp + fp, 1);
  const recall = tp / Math.max(tp + fn, 1);
  const f1 = (2 * precision * recall) / Math.max(precision + recall, 1e-9);
  const fpr = fp / Math.max(fp + tn, 1);
  return {
    tp, fp, tn, fn,
    recall: +(recall * 100).toFixed(1),
    precision: +(precision * 100).toFixed(1),
    f1: +(f1 * 100).toFixed(1),
    fpr: +(fpr * 100).toFixed(2),
    areaRemoved: totalArea > 0 ? +((removedArea / totalArea) * 100).toFixed(1) : 0,
    ruleAdsRecall: ruleAds > 0 ? +((caughtRuleAds / ruleAds) * 100).toFixed(1) : null,
    zeroRuleRecall: zeroRuleAds > 0 ? +((caughtZeroRuleAds / zeroRuleAds) * 100).toFixed(1) : null,
    postersKept: posters > 0 ? +((keptPosters / posters) * 100).toFixed(1) : null
  };
}

function evalDataset(name, domRows, netRows, domModel, netModel) {
  console.log(`\n==================== ${name} ====================`);
  const domScores = domRows.map((r) => scoreDomWithNetBoost(domModel, netModel, r));

  // Runtime pre-filter matches updated dom_scanner.ts (skips protected root tags and truly blank spacers only)
  const PROTECTED = new Set(['html', 'body', 'head', 'main', 'article', 'nav', 'header', 'footer', 'form', 'video']);
  const isCandidate = (r) => {
    if (PROTECTED.has((r.tag || '').toLowerCase())) return false;
    if (
      (r.linkCount || 0) === 0 &&
      (r.imgCount || 0) === 0 &&
      (r.iframeCount || 0) === 0 &&
      (r.textLen || 0) === 0 &&
      r.position !== 'fixed' &&
      r.position !== 'sticky' &&
      !r.hasDataAdAttr &&
      !r.id &&
      !(r.className && /ad|banner|sponsor|promo|slot|float|pop|tutu/i.test(r.className))
    ) return false;
    return true;
  };

  const modes = [
    { label: 'Pure AI DOM Only (Safe thr=0.65)        ', fn: (r, s) => isCandidate(r) && s.pDom >= 0.65 },
    { label: 'Pure AI DOM Only (Balanced thr=0.34)    ', fn: (r, s) => isCandidate(r) && s.pDom >= 0.34 },
    { label: 'Pure AI DOM Only (Aggressive thr=0.20)  ', fn: (r, s) => isCandidate(r) && s.pDom >= 0.20 },
    { label: 'Pure AI DOM+Net Combined (Safe)         ', fn: (r, s) => isCandidate(r) && (s.pDom >= 0.65 || s.maxNet >= 0.90) },
    { label: 'Pure AI DOM+Net Combined (Balanced)     ', fn: (r, s) => isCandidate(r) && (s.pDom >= 0.34 || s.maxNet >= 0.72) },
    { label: 'Pure AI DOM+Net Combined (Aggressive)   ', fn: (r, s) => isCandidate(r) && (s.pDom >= 0.20 || s.maxNet >= 0.55) },
  ];

  console.log(`DOM Test Samples: ${domRows.length} (Ads=${domRows.filter((r) => r.label === 1).length})`);
  for (const m of modes) {
    const res = metrics(domRows, domRows.map((r, i) => m.fn(r, domScores[i])));
    const extra = [
      res.areaRemoved ? `Area=${res.areaRemoved}%` : '',
      res.zeroRuleRecall !== null ? `ZeroRule=${res.zeroRuleRecall}%` : '',
      res.postersKept !== null ? `Posters=${res.postersKept}%` : ''
    ].filter(Boolean).join(' | ');
    console.log(`  ${m.label} -> Recall=${String(res.recall).padStart(5)}% | Prec=${String(res.precision).padStart(5)}% | F1=${String(res.f1).padStart(5)}% | FPR=${String(res.fpr).padStart(5)}% | ${extra}`);
  }

  // Breakdown of missed ads in Pure AI DOM+Net Balanced on this dataset
  const missed = domRows
    .map((r, i) => ({ r, s: domScores[i] }))
    .filter(({ r, s }) => r.label === 1 && !(isCandidate(r) && (s.pDom >= 0.34 || s.maxNet >= 0.72)));
  const bySource = {};
  for (const { r } of missed) bySource[r.labelSource] = (bySource[r.labelSource] || 0) + 1;
  console.log(`  [Missed Breakdown @ Balanced (${missed.length} missed)]:`, JSON.stringify(bySource));

  // Pure AI Network Requests (ZERO EasyList!)
  const netProbs = netRows.map((r) => netModel.predictProbability(r));
  console.log(`Network Test Requests: ${netRows.length} (Ad/Tracker Reqs=${netRows.filter((r) => r.label === 1).length})`);
  for (const [lbl, thr] of [
    ['Pure AI Net Only (Safe thr=0.94)        ', 0.94],
    ['Pure AI Net Only (High-Prec thr=0.80)   ', 0.80],
    ['Pure AI Net Only (Balanced thr=0.60)    ', 0.60],
    ['Pure AI Net Only (Aggressive thr=0.35)  ', 0.35],
  ]) {
    const res = metrics(netRows, netProbs.map((p) => p >= thr));
    console.log(`  ${lbl} -> Recall=${String(res.recall).padStart(5)}% | Prec=${String(res.precision).padStart(5)}% | F1=${String(res.f1).padStart(5)}% | FPR=${String(res.fpr).padStart(5)}% (TP=${res.tp}, FP=${res.fp})`);
  }
}

function main() {
  const domModel = new MollyDomModel(fs.readFileSync(path.join(ROOT, 'models/molly-dom-v1.mollybin')));
  const netModel = new MollyNetModel(fs.readFileSync(path.join(ROOT, 'models/molly-net-v1.mollybin')));

  // 1. General Web Unseen Holdout (exclude movie categories to separate cleanly)
  const allDomTest = loadJsonl('data/packed/dom_test.jsonl');
  const allNetTest = loadJsonl('data/packed/net_test.jsonl');
  const genDom = allDomTest.filter((r) => !(r.category || '').includes('movie'));
  const genNet = allNetTest.filter((r) => !(r.category || '').includes('movie'));

  // 2. Pure 20 Unseen Movie/TV Streaming Domains
  const sp = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/movie_raw/movie_domain_splits.json'), 'utf8')).splits;
  const movieDom = [
    ...loadJsonl('data/movie_raw/movie_dom.jsonl'),
    ...loadJsonl('data/movie_raw/movie_play_dom.jsonl')
  ].filter((r) => sp[r.pageEtld1 || r.pageHost] === 'test');

  const seenNet = new Set();
  const movieNet = [
    ...loadJsonl('data/movie_raw/movie_net.jsonl'),
    ...loadJsonl('data/movie_raw/movie_play_net.jsonl')
  ].filter((r) => {
    if (sp[r.reqEtld1 || r.reqHost] !== 'test') return false;
    const k = `${r.url}|${r.resourceType}|${r.isThirdParty}`;
    if (seenNet.has(k)) return false;
    seenNet.add(k);
    return true;
  });

  evalDataset('1. UNSEEN GENERAL WEB SITES (ZERO EasyList)', genDom, genNet, domModel, netModel);
  evalDataset('2. 20 UNSEEN MOVIE/TV STREAMING SITES (ZERO EasyList)', movieDom, movieNet, domModel, netModel);
}

main();
