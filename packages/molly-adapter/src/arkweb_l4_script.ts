/**
 * Molly Browser (HarmonyOS NEXT ArkWeb) Layer-4 AI DOM Shield Injection Script.
 *
 * Bridges directly into Molly Browser's existing `__mollyAdBlockBridge.report(json)` channel
 * defined in `entry/src/main/ets/engine/AdBlockRuleEngine.ets` & `AdBlocker.ets`.
 *
 * Usage from ArkTS:
 *   1. Bundle `dist/molly_ai_l4_dom.js` + `molly-dom-v1.mollybin` into `entry/src/main/resources/rawfile/`.
 *   2. Inject the script and call `window.__mollyAiShield.initFromBase64(modelBase64, 'safe')` on page load.
 *   3. Listen for `{ type: 'aiHit', host, uid, probability, suggestedSelector }` on `__mollyAdBlockBridge`.
 *   4. Call `window.__mollyAiShield.restoreAll()` when the user taps "撤销 AI 隐藏" in Molly's menu.
 */

import { MollyDomModel, MollyDomScanner, ShieldMode } from '@molly/anti-ads-core';

declare global {
  interface Window {
    __mollyAdBlockBridge?: { report: (payloadJson: string) => void };
    __mollyAiShield?: {
      initFromBase64: (base64Model: string, mode?: ShieldMode) => boolean;
      initFromBytes: (bytes: Uint8Array, mode?: ShieldMode) => boolean;
      setMode: (mode: ShieldMode) => void;
      restoreElement: (uid: string) => boolean;
      restoreAll: () => number;
      getStats: () => { hiddenCount: number; mode: ShieldMode };
      stop: () => void;
    };
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let model: MollyDomModel | null = null;
let scanner: MollyDomScanner | null = null;
let currentMode: ShieldMode = 'safe';

function reportBridge(payload: Record<string, unknown>): void {
  try {
    window.__mollyAdBlockBridge?.report(JSON.stringify(payload));
  } catch {
    // ignore bridge errors when running standalone
  }
}

function startWithModel(m: MollyDomModel, mode: ShieldMode): boolean {
  model = m;
  currentMode = mode;
  if (scanner) {
    scanner.stop();
    scanner.restoreAll();
  }
  const host = (location.hostname || '').toLowerCase();
  scanner = new MollyDomScanner(m, {
    mode,
    onBlock: (entry) => {
      reportBridge({
        type: 'aiHit',
        host,
        uid: entry.uid,
        probability: Number(entry.probability.toFixed(4)),
        suggestedSelector: entry.suggestedSelector,
        previewText: entry.previewText
      });
    },
    onStats: (st) => {
      reportBridge({ type: 'aiStats', host, ...st });
    }
  });
  scanner.start();
  return true;
}

window.__mollyAiShield = {
  initFromBase64(base64Model: string, mode: ShieldMode = 'safe'): boolean {
    const m = model ?? new MollyDomModel(base64ToBytes(base64Model));
    return startWithModel(m, mode);
  },
  initFromBytes(bytes: Uint8Array, mode: ShieldMode = 'safe'): boolean {
    const m = model ?? new MollyDomModel(bytes);
    return startWithModel(m, mode);
  },
  setMode(mode: ShieldMode): void {
    if (!model) return;
    startWithModel(model, mode);
  },
  restoreElement(uid: string): boolean {
    return scanner ? scanner.restoreElement(uid) : false;
  },
  restoreAll(): number {
    return scanner ? scanner.restoreAll() : 0;
  },
  getStats(): { hiddenCount: number; mode: ShieldMode } {
    return {
      hiddenCount: scanner ? scanner.getHiddenEntries().length : 0,
      mode: currentMode
    };
  },
  stop(): void {
    if (scanner) {
      scanner.stop();
      scanner = null;
    }
  }
};
