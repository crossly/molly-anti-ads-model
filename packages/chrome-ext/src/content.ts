import { MollyDomModel, MollyDomScanner, ShieldMode } from '@molly/anti-ads-core';

interface SiteState {
  enabled: boolean;
  mode: ShieldMode;
  whitelist: string[];
}

const DEFAULT_STATE: SiteState = {
  enabled: true,
  mode: 'safe',
  whitelist: []
};

let scanner: MollyDomScanner | null = null;
let cachedModel: MollyDomModel | null = null;
let lastStats = { hiddenCount: 0, scannedCount: 0, lastPassMs: 0 };

async function loadModel(): Promise<MollyDomModel> {
  if (cachedModel) return cachedModel;
  const url = chrome.runtime.getURL('models/molly-dom-v1.mollybin');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch DOM model: ${res.status}`);
  const buf = await res.arrayBuffer();
  cachedModel = new MollyDomModel(buf);
  return cachedModel;
}

async function getState(): Promise<SiteState> {
  const data = await chrome.storage.local.get(['enabled', 'mode', 'whitelist']);
  return {
    enabled: data.enabled !== false,
    mode: (data.mode as ShieldMode) || DEFAULT_STATE.mode,
    whitelist: Array.isArray(data.whitelist) ? data.whitelist : []
  };
}

async function syncShield(): Promise<void> {
  const state = await getState();
  const host = location.hostname.toLowerCase();
  const isWhitelisted = state.whitelist.includes(host);

  if (!state.enabled || isWhitelisted) {
    if (scanner) {
      scanner.stop();
      scanner.restoreAll();
      scanner = null;
    }
    return;
  }

  const model = await loadModel();
  if (scanner) {
    scanner.stop();
    scanner.restoreAll();
  }
  scanner = new MollyDomScanner(model, {
    mode: state.mode,
    onBlock: (entry) => {
      chrome.runtime.sendMessage({
        type: 'DOM_AD_HIDDEN',
        host,
        probability: Number(entry.probability.toFixed(4)),
        suggestedSelector: entry.suggestedSelector
      }).catch(() => {});
    },
    onStats: (st) => {
      lastStats = st;
      chrome.runtime.sendMessage({ type: 'DOM_STATS', host, ...st }).catch(() => {});
    }
  });
  scanner.start();
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'GET_PAGE_STATUS') {
    sendResponse({
      host: location.hostname.toLowerCase(),
      hiddenCount: scanner ? scanner.getHiddenEntries().length : 0,
      ...lastStats,
      entries: scanner
        ? scanner.getHiddenEntries().slice(0, 10).map((e) => ({
            uid: e.uid,
            probability: Number(e.probability.toFixed(3)),
            previewText: e.previewText,
            suggestedSelector: e.suggestedSelector
          }))
        : []
    });
    return true;
  }
  if (msg?.type === 'RESTORE_ALL') {
    const restored = scanner ? scanner.restoreAll() : 0;
    sendResponse({ restored });
    return true;
  }
  if (msg?.type === 'RESCAN') {
    syncShield().then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  return false;
});

syncShield().catch((err) => console.warn('[MollyAI] init error:', err));
