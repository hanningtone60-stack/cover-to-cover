/* Cover to Cover — Offline Bitmap OCR Engine (Zero CDN) */
(function (global) {
  'use strict';

  const TW = 12, TH = 16;
  const CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:-/()';
  const FONTS = ['28px Arial, sans-serif', '28px Georgia, serif', '28px Consolas, monospace'];
  let templates = null;

  function resampleGrid(inkAt, x0, y0, x1, y1) {
    const bw = Math.max(1, x1 - x0 + 1);
    const bh = Math.max(1, y1 - y0 + 1);
    const grid = new Float32Array(TW * TH);
    let inkSum = 0;
    for (let ty = 0; ty < TH; ty++) {
      const sy0 = y0 + (ty * bh) / TH;
      const sy1 = y0 + ((ty + 1) * bh) / TH;
      const iy0 = Math.max(y0, Math.floor(sy0));
      const iy1 = Math.min(y1, Math.max(iy0, Math.ceil(sy1) - 1));
      for (let tx = 0; tx < TW; tx++) {
        const sx0 = x0 + (tx * bw) / TW;
        const sx1 = x0 + ((tx + 1) * bw) / TW;
        const ix0 = Math.max(x0, Math.floor(sx0));
        const ix1 = Math.min(x1, Math.max(ix0, Math.ceil(sx1) - 1));
        let sum = 0, cnt = 0;
        for (let y = iy0; y <= iy1; y++) {
          for (let x = ix0; x <= ix1; x++) {
            sum += inkAt(x, y);
            cnt++;
          }
        }
        const v = cnt ? sum / cnt : 0;
        grid[ty * TW + tx] = v;
        inkSum += v;
      }
    }
    return { grid, aspect: bw / bh, inkRatio: inkSum / (TW * TH) };
  }

  function buildTemplates() {
    if (templates) return templates;
    const cv = document.createElement('canvas');
    cv.width = 48; cv.height = 48;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    templates = [];
    for (const font of FONTS) {
      ctx.font = font;
      ctx.textBaseline = 'top';
      for (let i = 0; i < CHARS.length; i++) {
        const ch = CHARS[i];
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, 48, 48);
        ctx.fillStyle = '#000';
        ctx.fillText(ch, 8, 8);
        const d = ctx.getImageData(0, 0, 48, 48).data;
        let x0 = 48, y0 = 48, x1 = -1, y1 = -1;
        for (let y = 0; y < 48; y++) {
          for (let x = 0; x < 48; x++) {
            if (d[(y * 48 + x) * 4] < 160) {
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
        }
        if (x1 < x0 || y1 < y0) continue;
        const res = resampleGrid((x, y) => (255 - d[(y * 48 + x) * 4]) / 255, x0, y0, x1, y1);
        templates.push({ ch, ...res });
      }
    }
    cv.width = 0; cv.height = 0;
    return templates;
  }

  function otsuThreshold(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, varMax = 0, thresh = 140;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > varMax) { varMax = v; thresh = t; }
    }
    return thresh;
  }

  function matchGlyph(sample) {
    const bank = buildTemplates();
    let bestCh = '', bestScore = Infinity;
    for (let i = 0; i < bank.length; i++) {
      const t = bank[i];
      if (Math.abs(t.aspect - sample.aspect) > 0.55 && !(sample.aspect < 0.35 && t.aspect < 0.45)) continue;
      let err = 0;
      const g1 = sample.grid, g2 = t.grid;
      for (let k = 0; k < g1.length; k++) {
        const diff = g1[k] - g2[k];
        err += diff * diff;
      }
      if (err < bestScore) {
        bestScore = err;
        bestCh = t.ch;
      }
    }
    if (!bestCh) {
      for (let i = 0; i < bank.length; i++) {
        const t = bank[i];
        let err = 0;
        const g1 = sample.grid, g2 = t.grid;
        for (let k = 0; k < g1.length; k++) {
          const diff = g1[k] - g2[k];
          err += diff * diff;
        }
        if (err < bestScore) { bestScore = err; bestCh = t.ch; }
      }
    }
    return bestCh;
  }

  function ocrCanvas(canvas) {
    const W = canvas.width, H = canvas.height;
    if (!W || !H) return { text: '', words: [] };
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, W, H).data;
    const total = W * H;
    const lum = new Uint8Array(total);
    const hist = new Uint32Array(256);
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const y = (77 * img[p] + 150 * img[p + 1] + 29 * img[p + 2]) >> 8;
      lum[i] = y;
      hist[y]++;
    }
    const thresh = otsuThreshold(hist, total);
    let borderSum = 0, borderCnt = 0;
    for (let x = 0; x < W; x += 4) { borderSum += lum[x] + lum[(H - 1) * W + x]; borderCnt += 2; }
    const darkBg = (borderSum / Math.max(1, borderCnt)) < thresh;

    const ink = new Uint8Array(total);
    let inkTotal = 0;
    for (let i = 0; i < total; i++) {
      const isInk = darkBg ? (lum[i] > thresh) : (lum[i] < thresh);
      if (isInk) { ink[i] = 1; inkTotal++; }
    }
    if (inkTotal < 20 || inkTotal > total * 0.65) return { text: '', words: [] };

    // 1. Horizontal projection -> text lines
    const rawLines = [];
    let inLine = false, ly0 = 0;
    for (let y = 0; y < H; y++) {
      let rowSum = 0;
      const base = y * W;
      for (let x = 0; x < W; x++) rowSum += ink[base + x];
      if (rowSum >= 2 && !inLine) { inLine = true; ly0 = y; }
      else if (rowSum < 2 && inLine) { inLine = false; rawLines.push([ly0, y - 1]); }
    }
    if (inLine) rawLines.push([ly0, H - 1]);

    // Merge tiny vertical gaps (dots over i/j)
    const lines = [];
    for (const ln of rawLines) {
      const prev = lines[lines.length - 1];
      if (prev && (ln[0] - prev[1]) <= 4 && (prev[1] - prev[0] <= 6 || ln[1] - ln[0] <= 6)) {
        prev[1] = ln[1];
      } else {
        lines.push([ln[0], ln[1]]);
      }
    }

    const inkAt = (x, y) => ink[y * W + x];
    const words = [];
    const lineTexts = [];

    for (const [y0, y1] of lines) {
      const lineH = y1 - y0 + 1;
      if (lineH < 5 || lineH > H * 0.25) continue;
      const colSum = new Uint16Array(W);
      for (let y = y0; y <= y1; y++) {
        const base = y * W;
        for (let x = 0; x < W; x++) colSum[x] += ink[base + x];
      }
      const rawSegs = [];
      let inSeg = false, sx0 = 0;
      for (let x = 0; x < W; x++) {
        if (colSum[x] > 0 && !inSeg) { inSeg = true; sx0 = x; }
        else if (colSum[x] === 0 && inSeg) { inSeg = false; rawSegs.push([sx0, x - 1]); }
      }
      if (inSeg) rawSegs.push([sx0, W - 1]);

      // Split wide merged glyphs at deep interior valleys
      const segs = [];
      for (const [a, b] of rawSegs) {
        const sw = b - a + 1;
        if (sw > lineH * 1.35) {
          let start = a;
          for (let x = a + Math.floor(lineH * 0.35); x < b - Math.floor(lineH * 0.35); x++) {
            if (colSum[x] <= 1 && x - start >= Math.max(3, Math.floor(lineH * 0.28))) {
              segs.push([start, x - 1]);
              start = x + 1;
            }
          }
          segs.push([start, b]);
        } else {
          segs.push([a, b]);
        }
      }

      const spaceThresh = Math.max(3, lineH * 0.26);
      let curWord = '', wx0 = 0, wy0 = H, wx1 = 0, wy1 = 0, prevX1 = -1;
      const lineWords = [];
      const flushWord = () => {
        if (!curWord) return;
        curWord = curWord.replace(/([a-z])I/g, '$1l');
        lineWords.push(curWord);
        words.push({
          word: curWord,
          nx: wx0 / W,
          ny: wy0 / H,
          nw: Math.max(1, wx1 - wx0 + 1) / W,
          nh: Math.max(1, wy1 - wy0 + 1) / H
        });
        curWord = ''; wx0 = 0; wy0 = H; wx1 = 0; wy1 = 0;
      };

      for (const [x0, x1] of segs) {
        if (prevX1 >= 0 && (x0 - prevX1) > spaceThresh) flushWord();
        prevX1 = x1;
        // Tight vertical crop
        let gy0 = y1 + 1, gy1 = -1;
        for (let y = y0; y <= y1; y++) {
          const base = y * W;
          for (let x = x0; x <= x1; x++) {
            if (ink[base + x]) { if (y < gy0) gy0 = y; if (y > gy1) gy1 = y; break; }
          }
        }
        if (gy1 < gy0) continue;
        const gw = x1 - x0 + 1, gh = gy1 - gy0 + 1;
        if (gw < 2 && gh < 3) continue;
        const sample = resampleGrid(inkAt, x0, gy0, x1, gy1);
        const ch = matchGlyph(sample);
        if (ch) {
          if (!curWord) wx0 = x0;
          wx1 = x1;
          if (gy0 < wy0) wy0 = gy0;
          if (gy1 > wy1) wy1 = gy1;
          curWord += ch;
        }
      }
      flushWord();
      if (lineWords.length) lineTexts.push(lineWords.join(' '));
    }
    return { text: lineTexts.join('\n'), words };
  }

  global.CtcOfflineOcr = { ocrCanvas };
})(window);
