(() => {
  if (globalThis.__gifDownloader) return;

  const settings = { fps: 20, maxWidth: 640, maxSeconds: 30, hoverButton: true };
  chrome.storage.local.get(settings).then((s) => Object.assign(settings, s));
  chrome.storage.onChanged.addListener((changes) => {
    for (const key in changes) if (key in settings) settings[key] = changes[key].newValue;
    if (!settings.hoverButton) hideButton();
  });

  const isHttp = (url) => /^https?:/i.test(url || '');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- 找出頁面上的動圖 ----------

  const shadowOf = (el) => {
    try {
      return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      return el.shadowRoot;
    }
  };

  function urlOf(el) {
    if (el instanceof HTMLVideoElement) {
      return el.currentSrc || el.src || el.querySelector('source')?.src || '';
    }
    return el.currentSrc || el.src || '';
  }

  const looksGif = (url) => /\.gif(?=$|[?#&/])|[?&](format|fm|ext)=gif\b/i.test(url);

  const sniffCache = new Map();
  function isAnimated(url) {
    if (!url) return Promise.resolve(false);
    if (!sniffCache.has(url)) {
      if (sniffCache.size > 2000) sniffCache.clear();
      sniffCache.set(url, checkAnimated(url));
    }
    return sniffCache.get(url);
  }

  async function checkAnimated(url) {
    if (/^(blob|data):/i.test(url)) {
      try {
        return sniffMedia(new Uint8Array(await (await fetch(url)).arrayBuffer())).animated;
      } catch {
        return false;
      }
    }
    if (!isHttp(url)) return false;
    const { pathname, search } = new URL(url);
    if (/\.(jpe?g|svg)$/i.test(pathname) && !/format=/i.test(search)) return false;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'sniff', url, pageUrl: location.href });
      return res?.ok ? res.animated : looksGif(url);
    } catch {
      return looksGif(url);
    }
  }

  // Facebook 等網站的 GIF 其實是無聲、短、會循環的影片
  function isGifLikeVideo(v) {
    if (v.loop || /\bGIF\b/i.test(v.getAttribute('aria-label') || '')) return true;
    return v.duration > 0 && v.duration <= 15;
  }

  function mediaAt(x, y) {
    const found = new Set();
    const roots = [document];
    let top = null;
    for (let i = 0; i < roots.length && i < 20; i++) {
      for (const el of roots[i].elementsFromPoint(x, y)) {
        if (el === ui.host) continue;
        top ??= el;
        if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement) found.add(el);
        const inner = shadowOf(el);
        if (inner && !roots.includes(inner)) roots.push(inner);
      }
    }
    // 影片常被透明控制層蓋住或設成不接收滑鼠事件，改用位置比對
    for (const root of roots) {
      for (const v of root.querySelectorAll('video')) {
        const r = v.getBoundingClientRect();
        if (x < r.left || x > r.right || y < r.top || y > r.bottom || found.has(v)) continue;
        let node = top;
        for (let depth = 0; node && depth < 10; depth++) {
          if (node.contains(v)) {
            const box = node.getBoundingClientRect();
            if (box.width * box.height <= r.width * r.height * 1.8) found.add(v);
            break;
          }
          node = node.parentElement || node.getRootNode().host;
        }
      }
    }
    return [...found];
  }

  // ---------- 下載流程 ----------

  // Giphy 對瀏覽器提供 WebP/MP4，但同一路徑也有原始 GIF，優先使用
  function candidateUrls(url) {
    const u = new URL(url);
    if (/(^|\.)giphy\.com$/.test(u.hostname) && /\.(webp|mp4)$/i.test(u.pathname)) {
      const gif = new URL(u);
      gif.pathname = u.pathname.replace(/\.(webp|mp4)$/i, '.gif');
      return [gif.href, url];
    }
    return [url];
  }

  function fileNameFor(url) {
    let name = '';
    if (isHttp(url)) {
      try {
        name = decodeURIComponent(new URL(url).pathname.split('/').pop());
      } catch {}
      name = name.replace(/\.[a-z0-9]{2,5}$/i, '');
    }
    name = name.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60);
    if (name.length < 4) {
      const site = location.hostname.replace(/^www\./, '').replace(/[^\w-]+/g, '_') || 'gif';
      const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
      name = `${site}_${name ? name + '_' : ''}${stamp.toISOString().slice(0, 19).replace(/\D/g, '')}`;
    }
    return name + '.gif';
  }

  async function runJob({ urls, bytes, filename, startTime }, progress) {
    const ready = await chrome.runtime.sendMessage({ type: 'prepare', urls, pageUrl: location.href });
    if (!ready?.ok) throw new Error(ready?.error || '無法啟動轉檔程式');
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'gif-job' });
      port.onDisconnect.addListener(() => reject(new Error('轉檔中斷，請再試一次')));
      port.onMessage.addListener((msg) => {
        if (msg.type === 'progress') return progress(msg.text);
        if (msg.type === 'done') resolve(msg);
        else reject(new Error(msg.text));
        port.disconnect();
      });
      if (bytes) {
        const step = 3 << 20;
        for (let i = 0; i < bytes.length; i += step) {
          port.postMessage({ type: 'chunk', data: toBase64(bytes.subarray(i, i + step)) });
        }
      }
      const { fps, maxWidth, maxSeconds } = settings;
      port.postMessage({ type: 'run', urls, filename, options: { fps, maxWidth, maxSeconds, startTime } });
    });
  }

  function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  async function readInPage(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  const active = new Set();
  async function download(el, url = urlOf(el)) {
    const key = el || url;
    if (active.has(key)) return { ok: false, error: '這張動圖正在處理中' };
    active.add(key);
    const toast = createToast();
    try {
      const { size } = await process(el, url, toast.update);
      toast.done(`已下載 GIF（${formatSize(size)}）`);
      return { ok: true, size };
    } catch (e) {
      const text = chrome.runtime?.id ? e?.message || String(e) : '擴充已更新，請重新整理頁面';
      toast.fail(text);
      return { ok: false, error: text };
    } finally {
      active.delete(key);
    }
  }

  async function process(el, url, progress) {
    const video = el instanceof HTMLVideoElement ? el : null;
    const filename = fileNameFor(url);
    const startTime = video?.currentTime || 0;
    progress('準備中…');

    let error;
    if (isHttp(url)) {
      try {
        return await runJob({ urls: candidateUrls(url), filename, startTime }, progress);
      } catch (e) {
        error = e;
      }
    }
    // blob:/data: 只有頁面內讀得到；一般網址失敗時也改從頁面內再試一次
    if (url && !(video && isHttp(url))) {
      let bytes;
      try {
        bytes = await readInPage(url);
      } catch (e) {
        error ??= e;
      }
      if (bytes) {
        try {
          return await runJob({ bytes, filename, startTime }, progress);
        } catch (e) {
          error = e;
        }
      }
    }
    if (!video) throw error || new Error('找不到圖片網址');

    // 串流影片（Facebook 常見）沒有檔案可抓，直接擷取播放中的畫面
    let bytes;
    try {
      bytes = await captureVideo(video, progress);
    } catch (e) {
      throw e.name === 'SecurityError' ? error || new Error('網站不允許讀取這個影片') : e;
    }
    return runJob({ bytes, filename }, progress);
  }

  async function captureVideo(video, progress) {
    if (!video.videoWidth) throw new Error('影片尚未載入，請先播放再下載');
    const { fps, maxWidth, maxSeconds } = settings;
    const before = { time: video.currentTime, paused: video.paused, muted: video.muted };
    const finite = Number.isFinite(video.duration);
    const whole = finite && video.duration <= maxSeconds;
    const length = whole ? video.duration : maxSeconds;
    const scale = maxWidth && video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    const encoder = new GifEncoder(w, h);

    if (!before.muted) video.muted = true;
    let handle, timer, onEnded;
    try {
      if (whole && video.currentTime > 0) {
        const seeked = new Promise((r) => video.addEventListener('seeked', r, { once: true }));
        video.currentTime = 0;
        await Promise.race([seeked, sleep(3000)]);
      }
      return await new Promise((resolve, reject) => {
        let base = null, last = 0, next = 0, idle = 0;
        const finish = (end) => {
          if (encoder.frames < 1) return reject(new Error('擷取不到畫面，請先播放影片再試'));
          resolve(encoder.finish(end));
        };
        onEnded = () => finish(finite && base !== null ? Math.min(length, video.duration - base) : last + 1 / fps);
        const onFrame = (_, { mediaTime }) => {
          idle = 0;
          base ??= mediaTime;
          const t = mediaTime - base;
          if (t < last - 0.05) return onEnded(); // 已循環回開頭
          if (t >= length) return finish(length);
          last = Math.max(last, t);
          try {
            if (t >= next - 0.004) {
              ctx.drawImage(video, 0, 0, w, h);
              encoder.addFrame(ctx.getImageData(0, 0, w, h).data, t);
              next = (Math.floor(t * fps + 0.1) + 1) / fps;
              progress(`擷取畫面 ${Math.min(99, Math.round((t / length) * 100))}%`);
            }
          } catch (e) {
            return reject(e);
          }
          handle = video.requestVideoFrameCallback(onFrame);
        };
        handle = video.requestVideoFrameCallback(onFrame);
        video.addEventListener('ended', onEnded);
        timer = setInterval(() => {
          if (document.hidden) return progress('請回到這個分頁以繼續擷取');
          if (video.paused && !video.ended) video.play().catch(() => {});
          idle += 500;
          if (idle >= 6000) finish(last + 1 / fps);
        }, 500);
        video.play().catch(() => {});
      });
    } finally {
      clearInterval(timer);
      if (handle) video.cancelVideoFrameCallback(handle);
      if (onEnded) video.removeEventListener('ended', onEnded);
      if (before.muted !== video.muted) video.muted = before.muted;
      if (before.paused) {
        video.pause();
        video.currentTime = before.time;
      } else if (video.paused) {
        video.play().catch(() => {});
      }
    }
  }

  const formatSize = (n) => (n >= 1e6 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  // ---------- 頁面上的按鈕與進度 ----------

  const ui = {};
  function ensureUi() {
    if (!ui.host) {
      ui.host = document.createElement('div');
      ui.host.style.cssText =
        'all:initial;position:fixed;inset:0;width:auto;height:auto;margin:0;padding:0;border:0;background:none;overflow:visible;pointer-events:none;z-index:2147483647';
      ui.host.popover = 'manual'; // 放進最上層，避免被網站的對話框蓋住
      const root = ui.host.attachShadow({ mode: 'closed' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(`
        button, .toast { font: 600 13px/1.3 system-ui, "Microsoft JhengHei UI", sans-serif; color: #fff; background: #14532d; border: 1px solid rgb(255 255 255 / .35); box-shadow: 0 2px 8px rgb(0 0 0 / .35); }
        button { position: fixed; display: none; align-items: center; gap: 5px; padding: 6px 10px; border-radius: 6px; cursor: pointer; pointer-events: auto; }
        button:hover { background: #15803d; }
        svg { width: 13px; height: 13px; }
        .toasts { position: fixed; right: 16px; bottom: 16px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .toast { padding: 9px 13px; border-radius: 6px; max-width: 300px; background: #1c1f1d; font-variant-numeric: tabular-nums; }
        .toast.done { background: #15803d; }
        .toast.fail { background: #b91c1c; }
      `);
      root.adoptedStyleSheets = [sheet];
      ui.button = document.createElement('button');
      ui.button.type = 'button';
      ui.button.title = '下載成 GIF';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M8 1v9M4 6.5 8 10.5l4-4M2 14.5h12');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '2');
      svg.append(path);
      ui.button.append(svg, 'GIF');
      ui.toasts = document.createElement('div');
      ui.toasts.className = 'toasts';
      ui.toasts.setAttribute('role', 'status');
      root.append(ui.button, ui.toasts);
    }
    if (!ui.host.isConnected) document.documentElement.append(ui.host);
  }

  function raiseUi() {
    ensureUi();
    try {
      if (ui.host.matches(':popover-open')) ui.host.hidePopover();
      ui.host.showPopover();
    } catch {}
  }

  function createToast() {
    raiseUi();
    const box = document.createElement('div');
    box.className = 'toast';
    ui.toasts.append(box);
    const end = (cls, ms) => (text) => {
      box.classList.add(cls);
      box.textContent = text;
      setTimeout(() => box.remove(), ms);
    };
    return { update: (text) => { box.textContent = text; }, done: end('done', 4000), fail: end('fail', 7000) };
  }

  let hovered = null;
  let hideTimer = 0;
  function hideButton() {
    hovered = null;
    clearTimeout(hideTimer);
    hideTimer = 0;
    if (ui.button) ui.button.style.display = 'none';
  }

  function showButton(el) {
    clearTimeout(hideTimer);
    hideTimer = 0;
    if (hovered === el) return;
    const r = el.getBoundingClientRect();
    raiseUi();
    hovered = el;
    ui.button.style.display = 'flex';
    ui.button.style.left = `${Math.max(4, Math.min(r.left + 8, innerWidth - 70))}px`;
    ui.button.style.top = `${Math.max(4, Math.min(r.top + 8, innerHeight - 36))}px`;
  }

  let hoverToken = 0;
  async function onHover(x, y) {
    const token = ++hoverToken;
    let match = null;
    for (const el of mediaAt(x, y)) {
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 60) continue;
      const ok = el instanceof HTMLVideoElement ? isGifLikeVideo(el) : await isAnimated(urlOf(el));
      if (token !== hoverToken) return;
      if (ok) { match = el; break; }
    }
    if (match) showButton(match);
    else if (hovered && !hideTimer) hideTimer = setTimeout(hideButton, 250);
  }

  let moveTimer = 0;
  let point = null;
  addEventListener('pointermove', (e) => {
    if (!settings.hoverButton) return;
    if (ui.host && e.target === ui.host) {
      hoverToken++;
      clearTimeout(hideTimer);
      hideTimer = 0;
      return;
    }
    point = [e.clientX, e.clientY];
    moveTimer ||= setTimeout(() => {
      moveTimer = 0;
      onHover(...point);
    }, 120);
  }, { capture: true, passive: true });
  addEventListener('scroll', hideButton, { capture: true, passive: true });
  document.addEventListener('pointerleave', hideButton);

  // 在 window 最早階段攔下按鈕事件，網站才不會誤以為點了貼文或關閉對話框
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    addEventListener(type, (e) => {
      if (!ui.host || e.target !== ui.host) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      if (type === 'click' && e.isTrusted && hovered) {
        const el = hovered;
        hideButton();
        download(el);
      }
    }, true);
  }

  // ---------- 右鍵選單 ----------

  let contextPoint = null;
  addEventListener('contextmenu', (e) => { contextPoint = [e.clientX, e.clientY]; }, true);

  async function contextDownload({ srcUrl, linkUrl }) {
    const items = contextPoint ? mediaAt(...contextPoint) : [];
    for (const el of items) {
      if (el instanceof HTMLVideoElement || (await isAnimated(urlOf(el)))) return download(el);
    }
    if (linkUrl && looksGif(linkUrl)) return download(null, linkUrl);
    if (srcUrl) return download(items.find((el) => urlOf(el) === srcUrl) || null, srcUrl);
    if (items.length) return download(items[0]);
    createToast().fail('這個位置找不到動圖');
  }

  // ---------- 給彈出視窗使用 ----------

  let listed = [];
  async function scan() {
    const images = new Map();
    const videos = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el === ui.host) continue;
        if (el instanceof HTMLImageElement) {
          const r = el.getBoundingClientRect();
          const url = urlOf(el);
          if (url && Math.max(r.width, el.naturalWidth) >= 40 && !images.has(url)) images.set(url, el);
        } else if (el instanceof HTMLVideoElement) {
          if (el.videoWidth || urlOf(el)) videos.push(el);
        } else if (el instanceof HTMLElement) {
          const bg = getComputedStyle(el).backgroundImage;
          if (bg.includes('url(')) {
            const url = /url\("(.+?)"\)/.exec(bg)?.[1];
            if (url && looksGif(url) && !images.has(url)) images.set(url, null);
          }
        }
        const inner = shadowOf(el);
        if (inner) walk(inner);
      }
    };
    walk(document);

    const entries = [...images];
    const keep = new Array(entries.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (cursor < entries.length) {
        const i = cursor++;
        keep[i] = await isAnimated(entries[i][0]);
      }
    }));

    listed = [
      ...videos.map((el) => ({ el, url: urlOf(el), likely: isGifLikeVideo(el) })),
      ...entries.filter((_, i) => keep[i]).map(([url, el]) => ({ el, url, likely: true })),
    ];
    return listed.map(({ el, url, likely }, index) => {
      const video = el instanceof HTMLVideoElement;
      return {
        index,
        pageUrl: location.href,
        likely,
        video,
        thumb: isHttp(url) ? url : snapshot(el),
        width: (video ? el.videoWidth : el?.naturalWidth) || 0,
        height: (video ? el.videoHeight : el?.naturalHeight) || 0,
        duration: video && Number.isFinite(el.duration) ? el.duration : 0,
      };
    });
  }

  function snapshot(el) {
    try {
      const w = el.videoWidth || el.naturalWidth, h = el.videoHeight || el.naturalHeight;
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = Math.max(1, Math.round((160 * h) / w));
      canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch {
      return '';
    }
  }

  chrome.runtime.onMessage.addListener((msg, _, reply) => {
    if (msg.type === 'context-download') {
      contextDownload(msg);
    } else if (msg.type === 'list-download') {
      const item = listed[msg.index];
      if (!item) return reply({ ok: false, error: '清單已過期，請重新開啟' });
      // 圖片可能已換成別張，所以用掃描當下的網址
      download(item.el, item.el instanceof HTMLVideoElement ? urlOf(item.el) : item.url).then(reply);
      return true;
    }
  });

  globalThis.__gifDownloader = { scan };
})();
