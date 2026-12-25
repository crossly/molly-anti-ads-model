const hostEl = document.getElementById('host')!;
const domCountEl = document.getElementById('domCount')!;
const netCountEl = document.getElementById('netCount')!;
const toggleBtn = document.getElementById('toggleSite') as HTMLButtonElement;
const restoreBtn = document.getElementById('restoreBtn') as HTMLButtonElement;
const rescanBtn = document.getElementById('rescanBtn') as HTMLButtonElement;
const toastEl = document.getElementById('toast')!;
const modeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-mode]'));

let currentTabId = -1;
let currentHost = '';

function showToast(msg: string) {
  toastEl.textContent = msg;
  setTimeout(() => { if (toastEl.textContent === msg) toastEl.textContent = ''; }, 2400);
}

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) return;
  currentTabId = tab.id;
  try {
    currentHost = new URL(tab.url).hostname.toLowerCase();
  } catch {
    currentHost = '';
  }
  hostEl.textContent = currentHost || '非网页标签';

  const st = await chrome.storage.local.get(['mode', 'whitelist']);
  const mode = st.mode || 'safe';
  const wl: string[] = Array.isArray(st.whitelist) ? st.whitelist : [];
  const paused = wl.includes(currentHost);

  toggleBtn.textContent = paused ? '本页已暂停' : '本页已开启';
  toggleBtn.classList.toggle('active', !paused);
  for (const b of modeBtns) b.classList.toggle('active', b.dataset.mode === mode);

  chrome.tabs.sendMessage(currentTabId, { type: 'GET_PAGE_STATUS' }, (res) => {
    if (!chrome.runtime.lastError && res) {
      domCountEl.textContent = String(res.hiddenCount || 0);
    }
  });
  chrome.runtime.sendMessage({ type: 'GET_BG_SUMMARY', tabId: currentTabId }, (res) => {
    if (!chrome.runtime.lastError && res) {
      netCountEl.textContent = String(res.netHits || 0);
    }
  });
}

toggleBtn.addEventListener('click', async () => {
  if (!currentHost) return;
  const st = await chrome.storage.local.get(['whitelist']);
  const wl = new Set<string>(Array.isArray(st.whitelist) ? st.whitelist : []);
  if (wl.has(currentHost)) {
    wl.delete(currentHost);
    showToast('已恢复本页 AI 防护');
  } else {
    wl.add(currentHost);
    showToast('已暂停本页 AI 防护并恢复元素');
  }
  await chrome.storage.local.set({ whitelist: Array.from(wl) });
  chrome.tabs.sendMessage(currentTabId, { type: 'RESCAN' }, () => refresh());
});

for (const btn of modeBtns) {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode || 'safe';
    await chrome.storage.local.set({ mode });
    showToast(`已切换至「${btn.textContent}」模式`);
    chrome.tabs.sendMessage(currentTabId, { type: 'RESCAN' }, () => refresh());
  });
}

restoreBtn.addEventListener('click', () => {
  chrome.tabs.sendMessage(currentTabId, { type: 'RESTORE_ALL' }, (res) => {
    showToast(`已恢复 ${res?.restored ?? 0} 个已隐藏元素`);
    refresh();
  });
});

rescanBtn.addEventListener('click', () => {
  chrome.tabs.sendMessage(currentTabId, { type: 'RESCAN' }, () => {
    showToast('已完成重新扫描');
    refresh();
  });
});

refresh();
