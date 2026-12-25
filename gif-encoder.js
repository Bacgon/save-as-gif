// 串流式 GIF89a 編碼器：逐格加入 RGBA 畫面，只寫入有變化的區域。
// 同時供 content script 與 offscreen 文件使用。
(() => {
  if (globalThis.GifEncoder) return;

  const TRANSPARENT = 255; // 調色盤最後一格固定留給透明
  const MAX_COLORS = 255;

  // 8x8 Bayer 矩陣，轉成約 -6 ~ +6 的偏移量。固定圖樣不會造成畫面閃爍。
  const BAYER = (() => {
    let m = [[0]];
    while (m.length < 8) {
      const n = m.length;
      const next = Array.from({ length: n * 2 }, () => new Array(n * 2));
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const v = m[y][x] * 4;
          next[y][x] = v;
          next[y][x + n] = v + 2;
          next[y + n][x] = v + 3;
          next[y + n][x + n] = v + 1;
        }
      }
      m = next;
    }
    return Float32Array.from(m.flat(), (v) => ((v + 0.5) / 64 - 0.5) * 12);
  })();

  class ByteBuffer {
    constructor() {
      this.data = new Uint8Array(1 << 16);
      this.length = 0;
    }
    reserve(n) {
      if (this.length + n <= this.data.length) return;
      const bigger = new Uint8Array(Math.max(this.data.length * 2, this.length + n));
      bigger.set(this.data.subarray(0, this.length));
      this.data = bigger;
    }
    byte(v) {
      this.reserve(1);
      this.data[this.length++] = v;
    }
    word(v) {
      this.byte(v & 255);
      this.byte((v >> 8) & 255);
    }
    bytes(arr) {
      this.reserve(arr.length);
      this.data.set(arr, this.length);
      this.length += arr.length;
    }
    text(s) {
      for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i));
    }
  }

  const HASH_SIZE = 1 << 14;
  const hashKeys = new Int32Array(HASH_SIZE);
  const hashVals = new Uint16Array(HASH_SIZE);

  function writeLzw(out, pixels) {
    const minSize = 8;
    const clear = 1 << minSize;
    const eoi = clear + 1;
    let next = eoi + 1;
    let size = minSize + 1;
    let acc = 0;
    let bits = 0;
    const block = new Uint8Array(255);
    let blockLen = 0;

    const flushBlock = () => {
      if (!blockLen) return;
      out.byte(blockLen);
      out.bytes(block.subarray(0, blockLen));
      blockLen = 0;
    };
    const emit = (code) => {
      acc |= code << bits;
      bits += size;
      while (bits >= 8) {
        block[blockLen++] = acc & 255;
        if (blockLen === 255) flushBlock();
        acc >>>= 8;
        bits -= 8;
      }
    };

    out.byte(minSize);
    hashKeys.fill(0);
    emit(clear);
    let cur = pixels[0];
    for (let i = 1; i < pixels.length; i++) {
      const k = pixels[i];
      const key = ((cur << 8) | k) + 1; // +1 讓 0 代表空格
      let h = Math.imul(key, 0x9e3779b1) >>> 18;
      while (hashKeys[h] !== 0 && hashKeys[h] !== key) h = (h + 1) & (HASH_SIZE - 1);
      if (hashKeys[h] === key) {
        cur = hashVals[h];
        continue;
      }
      emit(cur);
      if (next === 4096) {
        emit(clear);
        hashKeys.fill(0);
        next = eoi + 1;
        size = minSize + 1;
      } else {
        if (next >= 1 << size) size++;
        hashKeys[h] = key;
        hashVals[h] = next++;
      }
      cur = k;
    }
    emit(cur);
    emit(eoi);
    if (bits > 0) block[blockLen++] = acc & 255;
    flushBlock();
    out.byte(0);
  }

  // 以變異數切割法從 RGB565 直方圖產生調色盤
  function quantize(hist, bins) {
    const { n, r, g, b } = hist;
    const makeBox = (list) => {
      let w = 0, sr = 0, sg = 0, sb = 0, rr = 0, gg = 0, bb = 0;
      for (const k of list) {
        const c = n[k];
        const x = r[k] / c, y = g[k] / c, z = b[k] / c;
        w += c;
        sr += r[k]; sg += g[k]; sb += b[k];
        rr += c * x * x; gg += c * y * y; bb += c * z * z;
      }
      const vr = rr - (sr * sr) / w, vg = gg - (sg * sg) / w, vb = bb - (sb * sb) / w;
      const max = Math.max(vr, vg, vb);
      return {
        list,
        mean: [sr / w, sg / w, sb / w],
        axis: max === vg ? 1 : max === vr ? 0 : 2,
        error: list.length > 1 ? vr + vg + vb : 0,
      };
    };
    const boxes = [makeBox(bins)];
    const channels = [r, g, b];
    while (boxes.length < MAX_COLORS) {
      let worst = -1, err = 1e-3;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].error > err) { err = boxes[i].error; worst = i; }
      }
      if (worst < 0) break;
      const box = boxes[worst];
      const ch = channels[box.axis];
      const cut = box.mean[box.axis];
      const lo = [], hi = [];
      for (const k of box.list) (ch[k] / n[k] <= cut ? lo : hi).push(k);
      if (!lo.length || !hi.length) { box.error = 0; continue; }
      boxes[worst] = makeBox(lo);
      boxes.push(makeBox(hi));
    }
    return boxes.map((x) => x.mean.map(Math.round));
  }

  class GifEncoder {
    // alpha：來源含透明像素時為 true，每格完整重畫並於顯示後清除
    constructor(width, height, { alpha = false, tolerance = 4 } = {}) {
      this.width = width;
      this.height = height;
      this.alpha = alpha;
      this.tolerance = tolerance;
      this.frames = 0;
      this.last = null; // 每個像素上次寫入時的來源顏色
      this.delayAt = -1;
      this.startCs = 0;
      this.hist = {
        n: new Uint32Array(65536),
        r: new Float64Array(65536),
        g: new Float64Array(65536),
        b: new Float64Array(65536),
      };
      this.lut = new Int16Array(65536);

      const out = (this.out = new ByteBuffer());
      out.text('GIF89a');
      out.word(width);
      out.word(height);
      out.bytes([0x70, 0, 0]);
      out.bytes([0x21, 0xff, 11]);
      out.text('NETSCAPE2.0');
      out.bytes([3, 1, 0, 0, 0]); // 無限循環
    }

    // timeSec：此格開始顯示的時間，需遞增
    addFrame(rgba, timeSec) {
      const cs = Math.round(timeSec * 100);
      // 多數瀏覽器會把小於 2/100 秒的格改成 0.1 秒，所以直接略過
      if (this.frames && cs - this.startCs < 2) return;

      const { width, height, alpha } = this;
      const total = width * height;
      const src = new Uint32Array(rgba.buffer, rgba.byteOffset, total);
      let x0 = width, y0 = height, x1 = -1, y1 = -1;
      const paint = new Uint8Array(total);

      if (alpha) {
        x0 = 0; y0 = 0; x1 = width - 1; y1 = height - 1;
        for (let i = 0; i < total; i++) paint[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;
        if (this.last) {
          let same = true;
          for (let i = 0; i < total; i++) {
            if (this.last[i] !== src[i]) { same = false; break; }
          }
          if (same) return;
        }
        this.last = src.slice();
      } else {
        const first = !this.last;
        if (first) this.last = new Uint32Array(total);
        const last = new Uint8Array(this.last.buffer);
        const tol = this.tolerance;
        for (let y = 0, i = 0; y < height; y++) {
          for (let x = 0; x < width; x++, i++) {
            if (!first) {
              if (src[i] === this.last[i]) continue;
              const p = i * 4;
              const dr = rgba[p] - last[p], dg = rgba[p + 1] - last[p + 1], db = rgba[p + 2] - last[p + 2];
              if (dr <= tol && dr >= -tol && dg <= tol && dg >= -tol && db <= tol && db >= -tol) continue;
            }
            paint[i] = 1;
            this.last[i] = src[i];
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
        if (x1 < 0) return; // 畫面沒變，讓前一格顯示更久
      }

      this._closeDelay(cs);
      this.startCs = cs;
      this.frames++;

      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      const { palette, pixels } = this._index(rgba, src, paint, x0, y0, w, h);
      const out = this.out;
      const disposal = alpha ? 2 : 1;
      out.bytes([0x21, 0xf9, 4, (disposal << 2) | 1]);
      this.delayAt = out.length;
      out.bytes([10, 0, TRANSPARENT, 0]);
      out.byte(0x2c);
      out.word(x0);
      out.word(y0);
      out.word(w);
      out.word(h);
      out.byte(0x87); // 256 色區域調色盤
      out.bytes(palette);
      writeLzw(out, pixels);
    }

    finish(endSec) {
      this._closeDelay(Math.max(Math.round(endSec * 100), this.startCs + 2));
      this.out.byte(0x3b);
      return this.out.data.slice(0, this.out.length);
    }

    _closeDelay(cs) {
      if (this.delayAt < 0) return;
      const d = Math.min(65535, cs - this.startCs);
      this.out.data[this.delayAt] = d & 255;
      this.out.data[this.delayAt + 1] = d >> 8;
    }

    _index(rgba, src, paint, x0, y0, w, h) {
      const palette = new Uint8Array(768);
      const pixels = new Uint8Array(w * h).fill(TRANSPARENT);
      const W = this.width;

      // 顏色夠少就保留原色，不做減色
      const exact = new Map();
      scan: for (let y = 0; y < h; y++) {
        for (let x = 0, i = (y + y0) * W + x0; x < w; x++, i++) {
          if (!paint[i]) continue;
          const c = src[i] & 0xffffff;
          let idx = exact.get(c);
          if (idx === undefined) {
            idx = exact.size;
            if (idx === MAX_COLORS) { exact.clear(); break scan; }
            exact.set(c, idx);
            palette[idx * 3] = c & 255;
            palette[idx * 3 + 1] = (c >> 8) & 255;
            palette[idx * 3 + 2] = c >> 16;
          }
          pixels[y * w + x] = idx;
        }
      }
      if (exact.size) return { palette, pixels };
      pixels.fill(TRANSPARENT);
      palette.fill(0);

      const { n, r, g, b } = this.hist;
      n.fill(0); r.fill(0); g.fill(0); b.fill(0);
      const bins = [];
      for (let y = 0; y < h; y++) {
        for (let x = 0, i = (y + y0) * W + x0; x < w; x++, i++) {
          if (!paint[i]) continue;
          const p = i * 4;
          const R = rgba[p], G = rgba[p + 1], B = rgba[p + 2];
          const k = ((R >> 3) << 11) | ((G >> 2) << 5) | (B >> 3);
          if (n[k]++ === 0) bins.push(k);
          r[k] += R; g[k] += G; b[k] += B;
        }
      }
      if (!bins.length) return { palette, pixels }; // 整格透明

      const colors = quantize(this.hist, bins);
      colors.forEach((c, i) => palette.set(c, i * 3));
      const lut = this.lut.fill(-1);
      const count = colors.length;
      for (let y = 0; y < h; y++) {
        const row = ((y + y0) & 7) * 8;
        for (let x = 0, i = (y + y0) * W + x0; x < w; x++, i++) {
          if (!paint[i]) continue;
          const p = i * 4;
          const d = BAYER[row + ((x + x0) & 7)];
          let R = rgba[p] + d, G = rgba[p + 1] + d, B = rgba[p + 2] + d;
          R = R < 0 ? 0 : R > 255 ? 255 : R | 0;
          G = G < 0 ? 0 : G > 255 ? 255 : G | 0;
          B = B < 0 ? 0 : B > 255 ? 255 : B | 0;
          const k = ((R >> 3) << 11) | ((G >> 2) << 5) | (B >> 3);
          let idx = lut[k];
          if (idx < 0) {
            const cr = (R & 0xf8) | 4, cg = (G & 0xfc) | 2, cb = (B & 0xf8) | 4;
            let best = Infinity;
            for (let c = 0; c < count; c++) {
              const q = c * 3;
              const dr = palette[q] - cr, dg = palette[q + 1] - cg, db = palette[q + 2] - cb;
              const dist = 3 * dr * dr + 6 * dg * dg + db * db;
              if (dist < best) { best = dist; idx = c; }
            }
            lut[k] = idx;
          }
          pixels[y * w + x] = idx;
        }
      }
      return { palette, pixels };
    }
  }

  globalThis.GifEncoder = GifEncoder;
})();
