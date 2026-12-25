importScripts('sniff.js');

const MENU_ID = 'download-gif';

chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_ID, title: '下載成 GIF', contexts: ['all'] });
  });
  // 讓安裝前就開著的分頁也能直接使用
  for (const tab of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) {
    if (!tab.discarded) inject(tab.id).catch(() => {});
  }
});

const inject = (tabId) =>
  chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ['sniff.js', 'gif-encoder.js', 'content.js'],
  });

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab?.id) return;
  const message = { type: 'context-download', srcUrl: info.srcUrl, linkUrl: info.linkUrl };
  chrome.tabs.sendMessage(tab.id, message, { frameId: info.frameId ?? 0 }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const run = (promise) => {
    promise.then(reply, (e) => reply({ ok: false, error: e?.message || String(e) }));
    return true;
  };
  if (msg.type === 'prepare') return run(prepare(msg.urls || [], msg.pageUrl));
  if (msg.type === 'referer') return run(setReferer(msg.urls, msg.pageUrl).then(() => ({ ok: true })));
  if (msg.type === 'sniff') return run(setReferer([msg.url], msg.pageUrl).then(() => sniffUrl(msg.url)));
  if (msg.type === 'save') return run(save(msg));
});

async function prepare(urls, pageUrl) {
  await setReferer(urls, pageUrl);
  await ensureOffscreen();
  return { ok: true };
}

let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '將影片與動態圖片轉換成 GIF 檔案',
    })
    .finally(() => { creating = null; });
  await creating;
}

// 有些圖床會檢查 Referer。只替擴充自己發出的請求補上來源網頁，不影響一般瀏覽。
let ruleQueue = Promise.resolve();
const refererByHost = new Map();
function setReferer(urls, pageUrl) {
  ruleQueue = ruleQueue.catch(() => {}).then(async () => {
    if (!/^https?:/.test(pageUrl || '')) return;
    const referer = new URL(pageUrl).origin + '/';
    const hosts = [...new Set(urls.filter((u) => /^https?:/.test(u)).map((u) => new URL(u).hostname))]
      .filter((host) => refererByHost.get(host) !== referer);
    if (!hosts.length) return;
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const stale = rules.filter((r) => r.condition.requestDomains?.some((h) => hosts.includes(h)));
    const full = rules.length > 200;
    const old = full ? rules : stale;
    let id = Math.max(0, ...rules.map((r) => r.id));
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: old.map((r) => r.id),
      addRules: hosts.map((host) => ({
        id: ++id,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'referer', operation: 'set', value: referer }],
        },
        condition: {
          requestDomains: [host],
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ['xmlhttprequest', 'image', 'media'],
        },
      })),
    });
    if (full) refererByHost.clear();
    for (const host of hosts) refererByHost.set(host, referer);
  });
  return ruleQueue.catch(() => {});
}

// 只讀檔頭，判斷沒有 .gif 副檔名的圖片是不是動圖
async function sniffUrl(url) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache', signal: abort.signal });
    if (!res.ok) return { ok: false };
    const head = new Uint8Array(65536);
    let got = 0;
    for (const reader = res.body.getReader(); got < head.length;) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, head.length - got);
      head.set(part, got);
      got += part.length;
      if (got >= 64 && sniffMedia(head.subarray(0, got)).type !== 'png') break;
    }
    return { ok: true, ...sniffMedia(head.subarray(0, got)) };
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

async function save({ url, filename }) {
  try {
    await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
  } catch {
    await chrome.downloads.download({ url, filename: `gif-${Date.now()}.gif`, conflictAction: 'uniquify' });
  }
  return { ok: true };
}
