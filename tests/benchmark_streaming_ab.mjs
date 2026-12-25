#!/usr/bin/env node
/**
 * Quantitative Head-to-Head A/B Benchmark on Pure Unseen Online Movie / TV Streaming Websites:
 *   Compares:
 *     1. Traditional Filter Rules ONLY (341,037 EasyList + EasyPrivacy + EasyList China + AdGuard + uBlock rules)
 *     2. Molly AI Alone (Zero Rules!)
 *     3. Hybrid: Rules + Molly AI L4 (Safe Mode & Balanced Mode)
 *
 * Metrics reported on strictly UNSEEN streaming holdout domains (split by SHA-256 of eTLD+1):
 *   - Overall Ad Recall / Precision / F1 / FPR / ROC-AUC
 *   - Zero-Rule Ad Recovery Rate (% of streaming ads MISSED by EasyList that Molly AI catches!)
 *   - Ad Screen Area Reclaimed (% of ad pixel area removed vs Rules-Only!)
 *   - Movie Poster Preservation Rate (% of real movie/TV poster cards safely preserved!)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MollyDomModel, MollyNetModel } from '../packages/core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function domainBucket(domain) {
  const h = crypto.createHash('sha256').update(domain || 'unknown').digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

function assignSplit(domain) {
  const b = domainBucket(domain);
  if (b < 0.70) return 'train';
  if (b < 0.80) return 'val';
  return 'test'; // 20% strictly unseen streaming domains!
}

function computeRocAuc(yTrue, yProb) {
  const idx = yProb.map((p, i) => [p, yTrue[i]]).sort((a, b) => b[0] - a[0]);
  const nPos = yTrue.filter((y) => y === 1).length;
  const nNeg = yTrue.length - nPos;
  if (nPos === 0 || nNeg === 0) return 0.5;
  let tp = 0, fp = 0, prevTpr = 0, prevFpr = 0, auc = 0;
  for (const [, y] of idx) {
    if (y === 1) tp++;
    else fp++;
    const tpr = tp / nPos;
    const fpr = fp / nNeg;
    auc += (fpr - prevFpr) * (tpr + prevTpr) * 0.5;
    prevTpr = tpr;
    prevFpr = fpr;
  }
  return auc;
}

function evalPredictions(rows, preds) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  let totalZeroRuleAds = 0, caughtZeroRuleAds = 0;
  let totalPosters = 0, keptPosters = 0;
  let totalAdPixels = 0, removedAdPixels = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const pred = preds[i] ? 1 : 0;
    const y = r.label ? 1 : 0;
    const area = Math.max(0, (r.w || 0) * (r.h || 0));

    if (y === 1) {
      totalAdPixels += area;
      if (pred === 1) { tp++; removedAdPixels += area; }
      else fn++;
      if (!r.matchedByRule) {
        totalZeroRuleAds++;
        if (pred === 1) caughtZeroRuleAds++;
      }
    } else {
      if (pred === 1) fp++;
      else tn++;
      if (r.isProtectedMedia) {
        totalPosters++;
        if (pred === 0) keptPosters++;
      }
    }
  }

  const precision = tp / Math.max(tp + fp, 1);
  const recall = tp / Math.max(tp + fn, 1);
  const f1 = (2 * precision * recall) / Math.max(precision + recall, 1e-9);
  const fpr = fp / Math.max(fp + tn, 1);
  return {
    tp, fp, tn, fn,
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    fpr: Number(fpr.toFixed(4)),
    zeroRuleAdsTotal: totalZeroRuleAds,
    zeroRuleAdsCaught: caughtZeroRuleAds,
    zeroRuleRecoveryRate: totalZeroRuleAds > 0 ? Number((caughtZeroRuleAds / totalZeroRuleAds).toFixed(4)) : 0,
    adAreaReclaimedRate: totalAdPixels > 0 ? Number((removedAdPixels / totalAdPixels).toFixed(4)) : 0,
    moviePostersTotal: totalPosters,
    moviePostersPreservedRate: totalPosters > 0 ? Number((keptPosters / totalPosters).toFixed(4)) : 1
  };
}

function main() {
  const tag = process.argv[2] || 'current';
  const domModelPath = process.argv[3] || path.join(ROOT, 'models/molly-dom-v1.mollybin');
  const netModelPath = process.argv[4] || path.join(ROOT, 'models/molly-net-v1.mollybin');
  const outJson = process.argv[5] || path.join(ROOT, `models/streaming_ab_${tag}.json`);

  const domModel = new MollyDomModel(fs.readFileSync(domModelPath));
  const netModel = new MollyNetModel(fs.readFileSync(netModelPath));

  const splitFile = path.join(ROOT, 'data/movie_raw/movie_domain_splits.json');
  const splitMap = fs.existsSync(splitFile) ? JSON.parse(fs.readFileSync(splitFile, 'utf8')).splits || {} : {};
  const getSplit = (d) => splitMap[d] || assignSplit(d);

  const loadJsonl = (rel) => {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  const allDom = [...loadJsonl('data/movie_raw/movie_dom.jsonl'), ...loadJsonl('data/movie_raw/movie_play_dom.jsonl')];
  const testDom = allDom.filter((r) => getSplit(r.pageEtld1 || r.pageHost) === 'test');
  const unseenDomains = Array.from(new Set(testDom.map((r) => r.pageEtld1 || r.pageHost)));

  const t0 = performance.now();
  const domProbs = testDom.map((r) => domModel.predictProbability(r));
  const avgDomMs = (performance.now() - t0) / Math.max(testDom.length, 1);

  const thrSafe = domModel.meta.threshold_safe;
  const thrBal = domModel.meta.threshold_balanced;

  const rulesOnlyPreds = testDom.map((r) => Boolean(r.matchedByRule));
  const aiSafePreds = domProbs.map((p) => p >= thrSafe);
  const aiBalPreds = domProbs.map((p) => p >= thrBal);
  const hybridSafePreds = testDom.map((r, i) => Boolean(r.matchedByRule) || domProbs[i] >= thrSafe);
  const hybridBalPreds = testDom.map((r, i) => Boolean(r.matchedByRule) || domProbs[i] >= thrBal);

  // Network holdout benchmark on unseen streaming request domains
  const allNet = [...loadJsonl('data/movie_raw/movie_net.jsonl'), ...loadJsonl('data/movie_raw/movie_play_net.jsonl')];

  const seenNetKey = new Set();
  const testNet = [];
  for (const r of allNet) {
    if (getSplit(r.reqEtld1 || r.reqHost) !== 'test') continue;
    const k = `${r.url}|${r.resourceType}|${r.isThirdParty}`;
    if (seenNetKey.has(k)) continue;
    seenNetKey.add(k);
    testNet.push(r);
  }
  const tNet0 = performance.now();
  const netProbs = testNet.map((r) => netModel.predictProbability(r));
  const avgNetMs = (performance.now() - tNet0) / Math.max(testNet.length, 1);
  const netRocAuc = computeRocAuc(testNet.map((r) => r.label), netProbs);

  const report = {
    tag,
    evaluatedAt: new Date().toISOString(),
    unseenStreamingDomainsCount: unseenDomains.length,
    unseenStreamingDomainsSample: unseenDomains.slice(0, 15),
    dom: {
      totalSamples: testDom.length,
      totalAds: testDom.filter((r) => r.label === 1).length,
      ruleMatchedAds: testDom.filter((r) => r.label === 1 && r.matchedByRule === 1).length,
      zeroRuleMissedAds: testDom.filter((r) => r.label === 1 && !r.matchedByRule).length,
      rocAuc: Number(computeRocAuc(testDom.map((r) => r.label), domProbs).toFixed(4)),
      avgLatencyMs: Number(avgDomMs.toFixed(4)),
      thresholds: { safe: thrSafe, balanced: thrBal },
      rules_only_341k: evalPredictions(testDom, rulesOnlyPreds),
      ai_only_safe: evalPredictions(testDom, aiSafePreds),
      ai_only_balanced: evalPredictions(testDom, aiBalPreds),
      hybrid_rules_plus_ai_safe: evalPredictions(testDom, hybridSafePreds),
      hybrid_rules_plus_ai_balanced: evalPredictions(testDom, hybridBalPreds)
    },
    net: {
      totalUnseenRequests: testNet.length,
      totalAdRequests: testNet.filter((r) => r.label === 1).length,
      rocAuc: Number(netRocAuc.toFixed(4)),
      avgLatencyMs: Number(avgNetMs.toFixed(4)),
      at_balanced: evalPredictions(testNet, netProbs.map((p) => p >= netModel.meta.threshold_balanced)),
      at_safe: evalPredictions(testNet, netProbs.map((p) => p >= netModel.meta.threshold_safe))
    }
  };

  fs.writeFileSync(outJson, JSON.stringify(report, null, 2));
  console.log(`\n=== STREAMING A/B BENCHMARK [${tag}] (${unseenDomains.length} unseen movie/TV domains) ===`);
  console.log(`DOM Total Ads: ${report.dom.totalAds} (Rule-caught: ${report.dom.ruleMatchedAds}, Zero-Rule Missed by EasyList: ${report.dom.zeroRuleMissedAds}) | AI ROC-AUC=${report.dom.rocAuc}`);
  console.log(`  1. EasyList/AdGuard Rules ONLY (341k) : Recall=${(report.dom.rules_only_341k.recall*100).toFixed(1)}% | Zero-Rule Recovery=0.0% | Ad Area Removed=${(report.dom.rules_only_341k.adAreaReclaimedRate*100).toFixed(1)}%`);
  console.log(`  2. Molly AI ONLY (Safe, Zero Rules)   : Recall=${(report.dom.ai_only_safe.recall*100).toFixed(1)}% | Prec=${(report.dom.ai_only_safe.precision*100).toFixed(1)}% | Zero-Rule Recovery=${(report.dom.ai_only_safe.zeroRuleRecoveryRate*100).toFixed(1)}% | Posters Preserved=${(report.dom.ai_only_safe.moviePostersPreservedRate*100).toFixed(1)}%`);
  console.log(`  3. Hybrid Rules + Molly AI (Safe)     : Recall=${(report.dom.hybrid_rules_plus_ai_safe.recall*100).toFixed(1)}% | Prec=${(report.dom.hybrid_rules_plus_ai_safe.precision*100).toFixed(1)}% | Zero-Rule Recovery=${(report.dom.hybrid_rules_plus_ai_safe.zeroRuleRecoveryRate*100).toFixed(1)}% | Ad Area Removed=${(report.dom.hybrid_rules_plus_ai_safe.adAreaReclaimedRate*100).toFixed(1)}% | Posters Preserved=${(report.dom.hybrid_rules_plus_ai_safe.moviePostersPreservedRate*100).toFixed(1)}%`);
  console.log(`  4. Hybrid Rules + Molly AI (Balanced) : Recall=${(report.dom.hybrid_rules_plus_ai_balanced.recall*100).toFixed(1)}% | Prec=${(report.dom.hybrid_rules_plus_ai_balanced.precision*100).toFixed(1)}% | Zero-Rule Recovery=${(report.dom.hybrid_rules_plus_ai_balanced.zeroRuleRecoveryRate*100).toFixed(1)}% | Ad Area Removed=${(report.dom.hybrid_rules_plus_ai_balanced.adAreaReclaimedRate*100).toFixed(1)}% | Posters Preserved=${(report.dom.hybrid_rules_plus_ai_balanced.moviePostersPreservedRate*100).toFixed(1)}%`);
  console.log(`NET Unseen Streaming Domains (${report.net.totalUnseenRequests} reqs): ROC-AUC=${report.net.rocAuc} | avg=${report.net.avgLatencyMs}ms`);
}

main();
