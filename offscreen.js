// 在擴充自己的頁面中抓檔、轉檔，不受網站 CSP 與跨網域限制。
const MAX_BYTES = 200 * 1024 * 1024;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'gif-job') return;
  const chunks = [];
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  const send = (msg) => { if (alive) port.postMessage(msg); };

  port.onMessage.addListener(async (msg) => {
    if (msg.type === 'chunk') {
      chunks.push(Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0)));
      return;
    }
    if (msg.type !== 'run') return;
    try {
      const progress = (text) => send({ type: 'progress', text });
      const bytes = msg.urls
        ? await fetchFirst(msg.urls, progress)
        : new Uint8Array(await new Blob(chunks).arrayBuffer());
      const gif = await toGif(bytes, msg.options, progress);
      progress('儲存中…');
      await save(gif, msg.filename);
      send({ type: 'done', size: gif.length });
    } catch (e) {
      send({ type: 'error', text: e?.message || String(e) });
    }
  });
});

async function fetchFirst(urls, progress) {
  let error;
  for (const url of urls) {
    try {
      const bytes = await fetchBytes(url, progress);
      const { type } = sniffMedia(bytes);
      if (type === 'html' || type === 'unknown') throw new Error('網站回傳的不是圖片或影片');
      return bytes;
    } catch (e) {
      error = e;
    }
  }
  throw error;
}

async function fetchBytes(url, progress) {
  let res;
  try {
    res = await fetch(url, { credentials: 'include' });
  } catch {
    throw new Error('無法連線到檔案來源');
  }
  if (!res.ok) throw new Error(`檔案來源拒絕下載（HTTP ${res.status}）`);
  const total = Number(res.headers.get('content-length')) || 0;
  const parts = [];
  let got = 0;
  for (const reader = res.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (got > MAX_BYTES) {
      reader.cancel();
      throw new Error('檔案超過 200 MB');
    }
    progress(total > got ? `下載中 ${Math.round((got / total) * 100)}%` : '下載中…');
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

async function toGif(bytes, options, progress) {
  const { type, animated } = sniffMedia(bytes);
  if (type === 'gif') return bytes; // 原始 GIF 原封不動存下
  if (type === 'video') return videoToGif(bytes, options, progress);
  if (animated) return imageToGif(bytes, type, options, progress);
  throw new Error('這是靜態圖片，不是動圖');
}

function fitSize(w, h, maxWidth) {
  const scale = maxWidth && w > maxWidth ? maxWidth / w : 1;
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

function makeCanvas(w, h) {
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

const tick = () => new Promise((r) => setTimeout(r));

async function imageToGif(bytes, type, options, progress) {
  const decoder = new ImageDecoder({ data: bytes, type: `image/${type}` });
  await decoder.tracks.ready;
  await decoder.completed;
  const tracks = Array.from(decoder.tracks);
  const moving = tracks.find((t) => t.animated);
  if (moving && !moving.selected) {
    moving.selected = true;
    await decoder.completed;
  }
  const count = decoder.tracks.selectedTrack.frameCount;
  if (count < 2) throw new Error('這是靜態圖片，不是動圖');

  let ctx, w, h;
  const draw = async (i) => {
    const { image } = await decoder.decode({ frameIndex: i });
    if (!ctx) {
      [w, h] = fitSize(image.displayWidth, image.displayHeight, options.maxWidth);
      ctx = makeCanvas(w, h);
    }
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(image, 0, 0, w, h);
    const duration = (image.duration || 100000) / 1e6;
    image.close();
    return { rgba: ctx.getImageData(0, 0, w, h).data, duration };
  };

  // 先確認有沒有透明像素，才能決定編碼方式
  let alpha = false;
  for (let i = 0; i < count && !alpha; i++) {
    const { rgba } = await draw(i);
    for (let p = 3; p < rgba.length; p += 4) {
      if (rgba[p] < 128) { alpha = true; break; }
    }
  }

  const encoder = new GifEncoder(w, h, { alpha, tolerance: 0 });
  let time = 0;
  for (let i = 0; i < count; i++) {
    const { rgba, duration } = await draw(i);
    encoder.addFrame(rgba, time);
    time += duration;
    progress(`轉成 GIF ${Math.round(((i + 1) / count) * 100)}%`);
    await tick();
  }
  decoder.close();
  return encoder.finish(time);
}

function once(target, event, ms, message) {
  return new Promise((resolve, reject) => {
    const finish = (fn, arg) => {
      clearTimeout(timer);
      target.removeEventListener(event, ok);
      target.removeEventListener('error', bad);
      fn(arg);
    };
    const ok = () => finish(resolve);
    const bad = () => finish(reject, new Error('瀏覽器無法解碼這個影片'));
    const timer = setTimeout(() => finish(reject, new Error(message)), ms);
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });
}

async function videoToGif(bytes, options, progress) {
  const url = URL.createObjectURL(new Blob([bytes]));
  const video = document.createElement('video');
  try {
    video.muted = true;
    video.preload = 'auto';
    const loaded = once(video, 'loadeddata', 20000, '影片讀取逾時');
    video.src = url;
    await loaded;
    if (!video.videoWidth) throw new Error('這個檔案沒有畫面');

    const seek = async (t) => {
      const done = once(video, 'seeked', 15000, '影片解碼逾時');
      video.currentTime = t;
      await done;
    };
    if (!Number.isFinite(video.duration)) await seek(1e7); // 部分 WebM 沒有寫入長度
    const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;

    // 太長的影片從使用者目前看到的位置開始擷取
    const long = duration > options.maxSeconds;
    const start = long ? Math.min(options.startTime || 0, duration - options.maxSeconds) : 0;
    const length = long ? options.maxSeconds : duration;
    const [w, h] = fitSize(video.videoWidth, video.videoHeight, options.maxWidth);
    const ctx = makeCanvas(w, h);
    const encoder = new GifEncoder(w, h);
    const total = Math.max(1, Math.round(length * options.fps));
    for (let i = 0; i < total; i++) {
      const t = i / options.fps;
      await seek(Math.min(start + t + 0.001, duration));
      ctx.drawImage(video, 0, 0, w, h);
      encoder.addFrame(ctx.getImageData(0, 0, w, h).data, t);
      progress(`轉成 GIF ${Math.round(((i + 1) / total) * 100)}%`);
    }
    return encoder.finish(length);
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function save(gif, filename) {
  const url = URL.createObjectURL(new Blob([gif], { type: 'image/gif' }));
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
  const res = await chrome.runtime.sendMessage({ type: 'save', url, filename });
  if (!res?.ok) throw new Error(res?.error || '無法儲存檔案');
}
