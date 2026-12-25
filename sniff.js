// 依檔案內容（不是副檔名）判斷格式。background 與 offscreen 共用。
// 回傳 gif / webp / png / avif / still / html / video?，animated 表示是否為動圖
globalThis.sniffMedia = (bytes) => {
  const ascii = (at, len) => String.fromCharCode(...bytes.subarray(at, at + len));
  if (ascii(0, 4) === 'GIF8') return { type: 'gif', animated: true };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    return { type: 'webp', animated: ascii(12, 4) === 'VP8X' && (bytes[20] & 2) !== 0 };
  }
  if (bytes[0] === 0x89 && ascii(1, 3) === 'PNG') {
    let at = 8;
    while (at + 8 <= bytes.length) {
      const chunk = ascii(at + 4, 4);
      if (chunk === 'acTL') return { type: 'png', animated: true };
      if (chunk === 'IDAT') break;
      at += 12 + (((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0);
    }
    return { type: 'png', animated: false };
  }
  if (ascii(4, 4) === 'ftyp') {
    const brands = ascii(8, Math.min(56, Math.max(0, ((bytes[2] << 8) | bytes[3]) - 8)));
    if (brands.includes('avis')) return { type: 'avif', animated: true };
    if (brands.includes('avif')) return { type: 'avif', animated: false };
    return { type: 'video', animated: true };
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf) return { type: 'video', animated: true };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { type: 'still', animated: false };
  if (/^\s*<(!doctype|html|\?xml|svg)/i.test(ascii(0, 64))) return { type: 'html', animated: false };
  return { type: 'unknown', animated: false };
};
