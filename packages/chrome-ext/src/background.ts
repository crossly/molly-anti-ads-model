import { MollyNetModel } from '@molly/anti-ads-core';

const MAX_DYNAMIC_RULES = 250;
const DYNAMIC_RULE_ID_BASE = 10000;

let netModel: MollyNetModel | null = null;
const hostScoreCache = new Map<string, number>();
const promotedHosts = new Set<string>();
const tabDomCounts = new Map<number, number>();
const tabNetHits = new Map<number, number>();

async function ensureNetModel(): Promise<MollyNetModel> {
  if (netModel) return netModel;
  const url = chrome.runtime.getURL('models/molly-net-v1.mollybin');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch net model: ${res.status}`);
  netModel = new MollyNetModel(await res.arrayBuffer());
  return netModel;
}

function getEtld1(host: string): string {
  const parts = host.toLowerCase().split('.');
  if (parts.length <= 2) return host.toLowerCase();
  const l2 = parts.slice(-2).join('.');
  if (['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'].includes(l2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return l2;
}

async function promoteHostToDnr(host: string): Promise<void> {
  if (promotedHosts.has(host) || promotedHosts.size >= MAX_DYNAMIC_RULES) return;
  promotedHosts.add(host);
  const ruleId = DYNAMIC_RULE_ID_BASE + promotedHosts.size;
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK },
          condition: {
            urlFilter: `||${host}^`,
            domainType: chrome.declarativeNetRequest.DomainType.THIRD_PARTY
          }
        }
      ]
    });
  } catch (err) {
    console.warn('[MollyAI-Net] DNR update failed:', err);
  }
}

function updateBadge(tabId: number): void {
  if (tabId < 0) return;
  const total = (tabDomCounts.get(tabId) || 0) + (tabNetHits.get(tabId) || 0);
  chrome.action.setBadgeText({ tabId, text: total > 0 ? String(total) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#0f766e' }).catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0 || !details.initiator) return;
    if (details.type === 'main_frame') {
      tabDomCounts.set(details.tabId, 0);
      tabNetHits.set(details.tabId, 0);
      updateBadge(details.tabId);
      return;
    }

    let reqHost = '';
    let initHost = '';
    try {
      reqHost = new URL(details.url).hostname.toLowerCase();
      initHost = new URL(details.initiator).hostname.toLowerCase();
    } catch {
      return;
    }
    const isThirdParty = getEtld1(reqHost) !== getEtld1(initHost);
    if (!isThirdParty) return;

    ensureNetModel()
      .then((model) => {
        const prob = model.predictProbability({
          url: details.url,
          resourceType: details.type,
          isThirdParty: 1
        });
        const prev = hostScoreCache.get(reqHost) || 0;
        if (prob > prev) hostScoreCache.set(reqHost, prob);
        if (prob >= model.meta.threshold_safe) {
          tabNetHits.set(details.tabId, (tabNetHits.get(details.tabId) || 0) + 1);
          updateBadge(details.tabId);
          // Promote high-confidence AI-discovered 3P ad host into native MV3 DNR rule
          if (prob >= Math.max(0.92, model.meta.threshold_safe)) {
            promoteHostToDnr(reqHost);
          }
        }
      })
      .catch(() => {});
  },
  { urls: ['http://*/*', 'https://*/*'] }
);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'DOM_STATS' && sender.tab?.id !== undefined) {
    tabDomCounts.set(sender.tab.id, Number(msg.hiddenCount || 0));
    updateBadge(sender.tab.id);
    return false;
  }
  if (msg?.type === 'GET_BG_SUMMARY') {
    const tabId = Number(msg.tabId ?? -1);
    sendResponse({
      netHits: tabNetHits.get(tabId) || 0,
      promotedHostsCount: promotedHosts.size,
      promotedHosts: Array.from(promotedHosts).slice(-12)
    });
    return true;
  }
  if (msg?.type === 'CLEAR_DYNAMIC_RULES') {
    chrome.declarativeNetRequest.getDynamicRules().then(async (rules) => {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: rules.map((r) => r.id)
      });
      promotedHosts.clear();
      hostScoreCache.clear();
      sendResponse({ cleared: rules.length });
    });
    return true;
  }
  return false;
});
