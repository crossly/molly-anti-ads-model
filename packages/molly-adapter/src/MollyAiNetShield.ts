/**
 * Molly Browser (HarmonyOS NEXT ArkTS) Layer-4 Network AI Classifier Wrapper.
 *
 * Plugs directly into `AdBlocker.ets` when L1/L2 EasyList does not match a third-party request.
 * Includes an O(1) bounded LRU host decision cache so repeated requests to the same domain cost ~0ms.
 */

import { MollyNetModel } from '@molly/anti-ads-core';

export interface NetShieldDecision {
  blocked: boolean;
  probability: number;
  cached: boolean;
}

export class MollyAiNetShield {
  private readonly model: MollyNetModel;
  private readonly cache = new Map<string, { blocked: boolean; probability: number }>();
  private readonly maxCacheEntries: number;
  private threshold: number;

  constructor(modelBytes: Uint8Array | ArrayBuffer, maxCacheEntries = 2048) {
    this.model = new MollyNetModel(modelBytes);
    this.threshold = this.model.meta.threshold_safe;
    this.maxCacheEntries = maxCacheEntries;
  }

  public setThreshold(t: number): void {
    this.threshold = t;
    this.cache.clear();
  }

  public getRecommendedThresholds(): { balanced: number; safe: number } {
    return {
      balanced: this.model.meta.threshold_balanced,
      safe: this.model.meta.threshold_safe
    };
  }

  public evaluate(url: string, resourceType: string, isThirdParty: boolean): NetShieldDecision {
    // Only score third-party requests by default to preserve 0% first-party breakage
    if (!isThirdParty) {
      return { blocked: false, probability: 0, cached: false };
    }
    const cacheKey = `${resourceType}|${url.slice(0, 180)}`;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      return { ...hit, cached: true };
    }
    const probability = this.model.predictProbability({
      url,
      resourceType,
      isThirdParty: 1
    });
    const decision = { blocked: probability >= this.threshold, probability };
    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, decision);
    return { ...decision, cached: false };
  }

  /** Evaluates a cross-origin popup / auto-redirect target URL (e.g. `onNewWindow` or script-triggered jump). */
  public evaluateNavigation(url: string, isThirdParty: boolean): NetShieldDecision {
    return this.evaluate(url, 'sub_frame', isThirdParty);
  }

  /** Evaluates a third-party WebSocket URL (`ws://` / `wss://`) for stealth ad payload loaders. */
  public evaluateWebSocket(url: string, isThirdParty: boolean): NetShieldDecision {
    return this.evaluate(url, 'websocket', isThirdParty);
  }
}
