const $ = (id) => document.getElementById(id);
const DEFAULTS = { fps: 20, maxWidth: 640, maxSeconds: 30, hoverButton: true };

chrome.storage.local.get(DEFAULTS).then((settings) => {
  for (const key in DEFAULTS) {
    const input = $(key);
    const isCheck = input.type === 'checkbox';
    if (isCheck) input.checked = settings[key];
    else input.value = settings[key];
    input.addEventListener('change', () => {
      chrome.storage.local.set({ [key]: isCheck ? input.checked : Number(input.value) });
    });
  }
});

async function scanTab(tabId) {
  const target = { tabId, allFrames: true };
  const scan = () =>
    chrome.scripting.executeScript({ target, func: () => globalThis.__gifDownloader?.scan() });
  let results = await scan();
  if (!results.some((r) => r.result)) {
    await chrome.scripting.executeScript({ target, files: ['sniff.js', 'gif-encoder.js', 'content.js'] });
    results = await scan();
  }
  return results.flatMap((r) => (r.result || []).map((item) => ({ ...item, frameId: r.frameId })));
}

function thumbnail(item) {
  const isFile = item.video && !item.thumb.startsWith('data:');
  const el = document.createElement(isFile ? 'video' : 'img');
  el.className = 'thumb';
  if (isFile) Object.assign(el, { muted: true, loop: true, autoplay: true });
  else el.alt = '';
  if (item.thumb) el.src = item.thumb;
  return el;
}

function row(tabId, item) {
  const box = document.createElement('div');
  box.className = 'item';
  const text = document.createElement('div');
  const kind = document.createElement('div');
  kind.className = 'kind';
  kind.textContent = !item.video ? '動圖' : item.likely ? '影片型動圖' : '影片';
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = [
    item.width && `${item.width}×${item.height}`,
    item.duration && `${item.duration.toFixed(1)} 秒`,
  ].filter(Boolean).join('，');
  text.append(kind, meta);
  const button = document.createElement('button');
  button.textContent = '下載';
  const run = async () => {
    button.disabled = true;
    button.textContent = '處理中…';
    meta.classList.remove('bad');
    const res = await chrome.tabs
      .sendMessage(tabId, { type: 'list-download', index: item.index }, { frameId: item.frameId })
      .catch(() => ({ ok: false, error: '頁面已變更，請重新開啟' }));
    button.disabled = false;
    button.textContent = res?.ok ? '已下載' : '重試';
    if (!res?.ok) {
      meta.textContent = res?.error || '下載失敗';
      meta.classList.add('bad');
    }
  };
  button.addEventListener('click', run);
  box.append(thumbnail(item), text, button);
  return { box, run };
}

(async () => {
  // ?tab= 僅供在一般分頁中開啟此頁時指定目標
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  const tabId = forced || (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  let items;
  try {
    items = await scanTab(tabId);
  } catch {
    $('title').textContent = '無法讀取這個頁面';
    $('empty').textContent = 'Chrome 不允許擴充在這類頁面上執行，例如設定頁和線上應用程式商店。';
    $('empty').hidden = false;
    return;
  }
  items.sort((a, b) => b.likely - a.likely);
  const likely = items.filter((i) => i.likely).length;
  $('title').textContent = likely ? `找到 ${likely} 張動圖` : '沒有找到動圖';
  if (!items.length) {
    $('empty').textContent = '如果動圖還沒載入，先捲動到它的位置，再重新開啟這個視窗。';
    $('empty').hidden = false;
    return;
  }
  // 讓有防盜連的網站也能顯示縮圖
  for (const pageUrl of new Set(items.map((i) => i.pageUrl))) {
    const urls = items.filter((i) => i.pageUrl === pageUrl).map((i) => i.thumb);
    await chrome.runtime.sendMessage({ type: 'referer', urls, pageUrl }).catch(() => {});
  }
  const rows = items.map((item) => ({ item, ...row(tabId, item) }));
  $('list').append(...rows.map((r) => r.box));
  if (likely > 1) {
    $('all').hidden = false;
    $('all').addEventListener('click', async () => {
      $('all').disabled = true;
      for (const r of rows) if (r.item.likely) await r.run();
      $('all').disabled = false;
    });
  }
})();
