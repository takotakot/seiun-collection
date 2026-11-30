import { createRequire } from 'module';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, statSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { validateRarityConfig, parseNamesText, REPO_ROOT } from './import-gen4.5-names.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORK_DIR = join(REPO_ROOT, 'temp');

const require = createRequire(new URL('../../web/package.json', import.meta.url));
const sharp = require('sharp');

const CROP_X = 161;
const CROP_W = 254;
const CROP_H = 350;
const OUT_W = 160;
const OUT_H = 220;

const RARITY_GROUPS = [
  { kind: 'normal', from: 0, to: 46, refIndex: 4, bgFile: 'amulet_bg_n.webp', cardFile: 'card_n.webp' },
  { kind: 'rare', from: 47, to: 92, refIndex: 47, bgFile: 'amulet_bg_r.webp', cardFile: 'card_r.webp' },
  { kind: 'super_rare', from: 93, to: 139, refIndex: 100, bgFile: 'amulet_bg_sr.webp', cardFile: 'card_sr.webp' },
  { kind: 'ultra_rare', from: 140, to: 155, refIndex: 140, bgFile: 'amulet_bg_ur.webp', cardFile: 'card_ur.webp' },
  { kind: 'ghost', from: 156, to: 162, refIndex: 156, bgFile: null, cardFile: 'card_ghost.webp' }
];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function listPngFiles(dirPath) {
  return readdirSync(dirPath)
    .filter(f => /\.png$/i.test(f) && statSync(join(dirPath, f)).isFile())
    .sort();
}

function findBoxTop(buf, width) {
  let bestY = -1;
  let bestDrop = 0;
  const rowLum = new Float64Array(420);
  for (let y = 345; y <= 415; y++) {
    let s = 0;
    let c = 0;
    for (let x = 140; x <= 435; x += 5) {
      const p = (y * width + x) * 4;
      s += (buf[p] + buf[p + 1] + buf[p + 2]) / 3;
      c++;
    }
    rowLum[y] = s / c;
  }
  for (let y = 350; y <= 410; y++) {
    const drop = rowLum[y - 3] - rowLum[y + 3];
    if (drop > bestDrop) {
      bestDrop = drop;
      bestY = y;
    }
  }
  return bestY;
}

function refineDyAgainstRef(refBuf, imgBuf, width, height) {
  let bestDy = 0;
  let bestScore = Infinity;
  for (let dy = -6; dy <= 6; dy++) {
    let sum = 0;
    let cnt = 0;
    for (let y = 70; y < 310; y += 2) {
      const sy = y + dy;
      if (sy < 0 || sy >= height) continue;
      for (let x = 25; x < 95; x += 2) {
        const i1 = (y * width + x) * 4;
        const i2 = (sy * width + x) * 4;
        sum +=
          Math.abs(refBuf[i1] - imgBuf[i2]) +
          Math.abs(refBuf[i1 + 1] - imgBuf[i2 + 1]) +
          Math.abs(refBuf[i1 + 2] - imgBuf[i2 + 2]);
        cnt++;
      }
    }
    const score = cnt > 0 ? sum / (cnt * 3) : Infinity;
    if (score < bestScore) {
      bestScore = score;
      bestDy = dy;
    }
  }
  return { dy: bestDy, score: bestScore };
}

function checkNormalVsPlusIcon(normBuf, plusBuf, normBoxTop, plusBoxTop, width, height) {
  const baseDy = plusBoxTop - normBoxTop;
  let bestMean = Infinity;
  for (let dy = baseDy - 1; dy <= baseDy + 1; dy++) {
    let sum = 0;
    let cnt = 0;
    for (let y = 65; y < 335; y += 3) {
      const sy = y + dy;
      if (sy < 0 || sy >= height) continue;
      for (let x = 175; x < 400; x += 3) {
        const i1 = (y * width + x) * 4;
        const i2 = (sy * width + x) * 4;
        sum +=
          Math.abs(normBuf[i1] - plusBuf[i2]) +
          Math.abs(normBuf[i1 + 1] - plusBuf[i2 + 1]) +
          Math.abs(normBuf[i1 + 2] - plusBuf[i2 + 2]);
        cnt++;
      }
    }
    const mean = cnt > 0 ? sum / (cnt * 3) : Infinity;
    if (mean < bestMean) bestMean = mean;
  }
  return bestMean;
}

function extractCropRgba(srcBuf, srcW, left, top, w, h) {
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcStart = ((top + y) * srcW + left) * 4;
    srcBuf.copy(out, y * w * 4, srcStart, srcStart + w * 4);
  }
  return out;
}

function computeModeBackground(cropBuffers) {
  const n = cropBuffers.length;
  const totalPixels = CROP_W * CROP_H;
  const modeRgb = new Uint8Array(totalPixels * 3);
  const supportCount = new Uint16Array(totalPixels);

  const rs = new Uint8Array(n);
  const gs = new Uint8Array(n);
  const bs = new Uint8Array(n);

  for (let p = 0; p < totalPixels; p++) {
    const p4 = p * 4;
    const buckets = new Map();
    let bestKey = 0;
    let bestBucketCnt = 0;

    for (let k = 0; k < n; k++) {
      const buf = cropBuffers[k];
      const r = buf[p4];
      const g = buf[p4 + 1];
      const b = buf[p4 + 2];
      rs[k] = r;
      gs[k] = g;
      bs[k] = b;
      const key = ((r >> 1) << 14) | ((g >> 1) << 7) | (b >> 1);
      const cnt = (buckets.get(key) || 0) + 1;
      buckets.set(key, cnt);
      if (cnt > bestBucketCnt) {
        bestBucketCnt = cnt;
        bestKey = key;
      }
    }

    // Representative from top bucket
    let candR = 0;
    let candG = 0;
    let candB = 0;
    let candCnt = 0;
    for (let k = 0; k < n; k++) {
      const key = ((rs[k] >> 1) << 14) | ((gs[k] >> 1) << 7) | (bs[k] >> 1);
      if (key === bestKey) {
        candR += rs[k];
        candG += gs[k];
        candB += bs[k];
        candCnt++;
      }
    }
    const repR = Math.round(candR / candCnt);
    const repG = Math.round(candG / candCnt);
    const repB = Math.round(candB / candCnt);

    // Refine with all samples within +-2 per channel
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sup = 0;
    for (let k = 0; k < n; k++) {
      if (
        Math.abs(rs[k] - repR) <= 2 &&
        Math.abs(gs[k] - repG) <= 2 &&
        Math.abs(bs[k] - repB) <= 2
      ) {
        sumR += rs[k];
        sumG += gs[k];
        sumB += bs[k];
        sup++;
      }
    }

    const p3 = p * 3;
    modeRgb[p3] = Math.round(sumR / sup);
    modeRgb[p3 + 1] = Math.round(sumG / sup);
    modeRgb[p3 + 2] = Math.round(sumB / sup);
    supportCount[p] = sup;
  }

  return { modeRgb, supportCount };
}

function fitAffine1D(xs, ys) {
  const n = xs.length;
  if (n < 10) return { a: 1, b: 0 };
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
  }
  if (sxx < 1e-6) return { a: 1, b: my - mx };
  const a = clamp(sxy / sxx, 0.5, 1.5);
  const b = my - a * mx;
  return { a, b };
}

async function fitAndCalibrateBgRef(bgPath, modeRgb, supportCount, minHighSupport, refCropY) {
  const highPts = [];
  for (let y = 0; y < CROP_H; y += 2) {
    for (let x = 0; x < CROP_W; x += 2) {
      const p = y * CROP_W + x;
      if (supportCount[p] >= minHighSupport) {
        const p3 = p * 3;
        highPts.push([x, y, modeRgb[p3], modeRgb[p3 + 1], modeRgb[p3 + 2]]);
      }
    }
  }

  let best = { scale: 1.62, ox: -44, oy: 6, err: Infinity, rw: 0, rh: 0 };

  // Coarse search
  for (let scale = 1.56; scale <= 1.7201; scale += 0.01) {
    const rw = Math.round(405 * scale);
    const rh = Math.round(585 * scale);
    const rbuf = await sharp(bgPath).resize(rw, rh, { kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer();
    const baseOx = Math.round((575 - rw) / 2);
    for (let oy = -10; oy <= 24; oy += 2) {
      for (let ox = baseOx - 10; ox <= baseOx + 10; ox += 2) {
        let sum = 0;
        let cnt = 0;
        for (let i = 0; i < highPts.length; i += 3) {
          const [x, y, r0, g0, b0] = highPts[i];
          const rx = CROP_X + x - ox;
          const ry = refCropY + y - oy;
          if (rx < 0 || rx >= rw || ry < 0 || ry >= rh) continue;
          const bi = (ry * rw + rx) * 4;
          sum += Math.abs(r0 - rbuf[bi]) + Math.abs(g0 - rbuf[bi + 1]) + Math.abs(b0 - rbuf[bi + 2]);
          cnt++;
        }
        const err = cnt > 0 ? sum / (cnt * 3) : Infinity;
        if (err < best.err) {
          best = { scale, ox, oy, err, rw, rh };
        }
      }
    }
  }

  // Fine search
  const coarse = { ...best };
  for (let scale = coarse.scale - 0.01; scale <= coarse.scale + 0.0101; scale += 0.002) {
    const rw = Math.round(405 * scale);
    const rh = Math.round(585 * scale);
    const rbuf = await sharp(bgPath).resize(rw, rh, { kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer();
    for (let oy = coarse.oy - 2; oy <= coarse.oy + 2; oy += 1) {
      for (let ox = coarse.ox - 2; ox <= coarse.ox + 2; ox += 1) {
        let sum = 0;
        let cnt = 0;
        for (let i = 0; i < highPts.length; i++) {
          const [x, y, r0, g0, b0] = highPts[i];
          const rx = CROP_X + x - ox;
          const ry = refCropY + y - oy;
          if (rx < 0 || rx >= rw || ry < 0 || ry >= rh) continue;
          const bi = (ry * rw + rx) * 4;
          sum += Math.abs(r0 - rbuf[bi]) + Math.abs(g0 - rbuf[bi + 1]) + Math.abs(b0 - rbuf[bi + 2]);
          cnt++;
        }
        const err = cnt > 0 ? sum / (cnt * 3) : Infinity;
        if (err < best.err) {
          best = { scale, ox, oy, err, rw, rh };
        }
      }
    }
  }

  const bestRbuf = await sharp(bgPath)
    .resize(best.rw, best.rh, { kernel: 'lanczos3' })
    .ensureAlpha()
    .raw()
    .toBuffer();

  // Extract aligned 254x350 patch
  const refPatch = new Uint8Array(CROP_W * CROP_H * 3);
  for (let y = 0; y < CROP_H; y++) {
    for (let x = 0; x < CROP_W; x++) {
      const rx = clamp(CROP_X + x - best.ox, 0, best.rw - 1);
      const ry = clamp(refCropY + y - best.oy, 0, best.rh - 1);
      const bi = (ry * best.rw + rx) * 4;
      const o = (y * CROP_W + x) * 3;
      refPatch[o] = bestRbuf[bi];
      refPatch[o + 1] = bestRbuf[bi + 1];
      refPatch[o + 2] = bestRbuf[bi + 2];
    }
  }

  // OLS affine calibration per channel
  const rxArr = [];
  const gxArr = [];
  const bxArr = [];
  const ryArr = [];
  const gyArr = [];
  const byArr = [];
  for (const [x, y, r0, g0, b0] of highPts) {
    const o = (y * CROP_W + x) * 3;
    rxArr.push(refPatch[o]);
    gxArr.push(refPatch[o + 1]);
    bxArr.push(refPatch[o + 2]);
    ryArr.push(r0);
    gyArr.push(g0);
    byArr.push(b0);
  }
  const fitR = fitAffine1D(rxArr, ryArr);
  const fitG = fitAffine1D(gxArr, gyArr);
  const fitB = fitAffine1D(bxArr, byArr);

  const calPatch = new Uint8Array(CROP_W * CROP_H * 3);
  for (let p = 0; p < CROP_W * CROP_H; p++) {
    const o = p * 3;
    calPatch[o] = Math.round(clamp(fitR.a * refPatch[o] + fitR.b, 0, 255));
    calPatch[o + 1] = Math.round(clamp(fitG.a * refPatch[o + 1] + fitG.b, 0, 255));
    calPatch[o + 2] = Math.round(clamp(fitB.a * refPatch[o + 2] + fitB.b, 0, 255));
  }

  let calSum = 0;
  for (const [x, y, r0, g0, b0] of highPts) {
    const o = (y * CROP_W + x) * 3;
    calSum += Math.abs(r0 - calPatch[o]) + Math.abs(g0 - calPatch[o + 1]) + Math.abs(b0 - calPatch[o + 2]);
  }
  const calMae = highPts.length > 0 ? calSum / (highPts.length * 3) : 0;

  return { calPatch, fit: best, calMae };
}

async function fitGhostBgRef(normalFit, normalRefCropY, ghostRefCropY, modeRgb, supportCount) {
  const normalBgPath = join(REPO_ROOT, 'web/public/images/cards/amulet_bg_n.webp');
  const rbuf = await sharp(normalBgPath)
    .resize(normalFit.rw, normalFit.rh, { kernel: 'lanczos3' })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const pts = [];
  for (let y = 0; y < CROP_H; y++) {
    for (let x = 0; x < CROP_W; x++) {
      const p = y * CROP_W + x;
      if (supportCount[p] >= 3) {
        const p3 = p * 3;
        pts.push([x, y, modeRgb[p3], modeRgb[p3 + 1], modeRgb[p3 + 2]]);
      }
    }
  }

  const baseOy = normalFit.oy + (ghostRefCropY - normalRefCropY);
  let best = { ox: normalFit.ox, oy: baseOy, err: Infinity, fitR: null, fitG: null, fitB: null };

  for (let oy = baseOy - 6; oy <= baseOy + 6; oy += 1) {
    for (let ox = normalFit.ox - 2; ox <= normalFit.ox + 2; ox += 1) {
      const ys = [];
      const rT = [];
      const gT = [];
      const bT = [];
      for (let i = 0; i < pts.length; i += 2) {
        const [x, y, r0, g0, b0] = pts[i];
        const rx = clamp(CROP_X + x - ox, 0, normalFit.rw - 1);
        const ry = clamp(ghostRefCropY + y - oy, 0, normalFit.rh - 1);
        const bi = (ry * normalFit.rw + rx) * 4;
        const lum = 0.299 * rbuf[bi] + 0.587 * rbuf[bi + 1] + 0.114 * rbuf[bi + 2];
        ys.push(lum);
        rT.push(r0);
        gT.push(g0);
        bT.push(b0);
      }
      const fitR = fitAffine1D(ys, rT);
      const fitG = fitAffine1D(ys, gT);
      const fitB = fitAffine1D(ys, bT);
      let errSum = 0;
      for (let i = 0; i < ys.length; i++) {
        errSum +=
          Math.abs(rT[i] - clamp(fitR.a * ys[i] + fitR.b, 0, 255)) +
          Math.abs(gT[i] - clamp(fitG.a * ys[i] + fitG.b, 0, 255)) +
          Math.abs(bT[i] - clamp(fitB.a * ys[i] + fitB.b, 0, 255));
      }
      const err = errSum / (ys.length * 3);
      if (err < best.err) {
        best = { ox, oy, err, fitR, fitG, fitB };
      }
    }
  }

  const calPatch = new Uint8Array(CROP_W * CROP_H * 3);
  for (let y = 0; y < CROP_H; y++) {
    for (let x = 0; x < CROP_W; x++) {
      const rx = clamp(CROP_X + x - best.ox, 0, normalFit.rw - 1);
      const ry = clamp(ghostRefCropY + y - best.oy, 0, normalFit.rh - 1);
      const bi = (ry * normalFit.rw + rx) * 4;
      const lum = 0.299 * rbuf[bi] + 0.587 * rbuf[bi + 1] + 0.114 * rbuf[bi + 2];
      const o = (y * CROP_W + x) * 3;
      calPatch[o] = Math.round(clamp(best.fitR.a * lum + best.fitR.b, 0, 255));
      calPatch[o + 1] = Math.round(clamp(best.fitG.a * lum + best.fitG.b, 0, 255));
      calPatch[o + 2] = Math.round(clamp(best.fitB.a * lum + best.fitB.b, 0, 255));
    }
  }

  return { calPatch, fit: best, calMae: best.err };
}

function unifyBackground(modeRgb, supportCount, calPatch, nImages) {
  const totalPixels = CROP_W * CROP_H;
  const bgRgb = new Uint8Array(totalPixels * 3);
  const isModeSource = new Uint8Array(totalPixels);
  const minSupport = nImages >= 16 ? 3 : 2;
  const strongSupport = Math.max(5, Math.floor(nImages * 0.3));

  let modePixels = 0;
  for (let p = 0; p < totalPixels; p++) {
    const o = p * 3;
    const sup = supportCount[p];
    const maxDiff = Math.max(
      Math.abs(modeRgb[o] - calPatch[o]),
      Math.abs(modeRgb[o + 1] - calPatch[o + 1]),
      Math.abs(modeRgb[o + 2] - calPatch[o + 2])
    );
    if (sup >= minSupport && (maxDiff <= 18 || sup >= strongSupport)) {
      bgRgb[o] = modeRgb[o];
      bgRgb[o + 1] = modeRgb[o + 1];
      bgRgb[o + 2] = modeRgb[o + 2];
      isModeSource[p] = 1;
      modePixels++;
    } else {
      bgRgb[o] = calPatch[o];
      bgRgb[o + 1] = calPatch[o + 1];
      bgRgb[o + 2] = calPatch[o + 2];
    }
  }

  return { bgRgb, isModeSource, modePct: (100 * modePixels) / totalPixels };
}

function extractForegroundRgba(imgBuf, bgRgb, isModeSource, kind) {
  const totalPixels = CROP_W * CROP_H;
  const dist = new Float32Array(totalPixels);

  for (let p = 0; p < totalPixels; p++) {
    const p4 = p * 4;
    const p3 = p * 3;
    const dr = imgBuf[p4] - bgRgb[p3];
    const dg = imgBuf[p4 + 1] - bgRgb[p3 + 1];
    const db = imgBuf[p4 + 2] - bgRgb[p3 + 2];
    dist[p] = Math.hypot(dr, dg, db);
  }

  const bgMask = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let qHead = 0;
  let qTail = 0;

  function trySeedBg(p) {
    if (bgMask[p]) return;
    const thresh = isModeSource[p] ? 10.0 : 15.5;
    if (dist[p] <= thresh) {
      bgMask[p] = 1;
      queue[qTail++] = p;
    }
  }

  // 4-border BFS flood-fill
  for (let x = 0; x < CROP_W; x++) {
    trySeedBg(x);
    trySeedBg((CROP_H - 1) * CROP_W + x);
  }
  for (let y = 0; y < CROP_H; y++) {
    trySeedBg(y * CROP_W);
    trySeedBg(y * CROP_W + (CROP_W - 1));
  }

  while (qHead < qTail) {
    const p = queue[qHead++];
    const x = p % CROP_W;
    const y = (p - x) / CROP_W;
    if (x > 0) trySeedBg(p - 1);
    if (x + 1 < CROP_W) trySeedBg(p + 1);
    if (y > 0) trySeedBg(p - CROP_W);
    if (y + 1 < CROP_H) trySeedBg(p + CROP_W);
  }

  // Conservative interior hole recovery
  const visitedHole = new Uint8Array(totalPixels);
  const comp = new Int32Array(totalPixels);
  for (let p0 = 0; p0 < totalPixels; p0++) {
    if (bgMask[p0] || visitedHole[p0]) continue;
    const t0 = isModeSource[p0] ? 5.5 : 9.0;
    if (dist[p0] > t0) continue;

    let cLen = 0;
    let cHead = 0;
    visitedHole[p0] = 1;
    comp[cLen++] = p0;
    let sumDist = 0;
    let modeCnt = 0;

    while (cHead < cLen) {
      const p = comp[cHead++];
      sumDist += dist[p];
      if (isModeSource[p]) modeCnt++;
      const x = p % CROP_W;
      const y = (p - x) / CROP_W;
      const neighbors = [];
      if (x > 0) neighbors.push(p - 1);
      if (x + 1 < CROP_W) neighbors.push(p + 1);
      if (y > 0) neighbors.push(p - CROP_W);
      if (y + 1 < CROP_H) neighbors.push(p + CROP_W);
      for (const np of neighbors) {
        if (!bgMask[np] && !visitedHole[np] && dist[np] <= (isModeSource[np] ? 5.5 : 9.0)) {
          visitedHole[np] = 1;
          comp[cLen++] = np;
        }
      }
    }

    const modeFrac = modeCnt / cLen;
    const meanDist = sumDist / cLen;
    if (cLen >= 30 && meanDist <= (modeFrac > 0.5 ? 3.5 : 6.5)) {
      for (let i = 0; i < cLen; i++) {
        bgMask[comp[i]] = 1;
      }
    }
  }

  // Distance to background (up to 8px) via BFS from bgMask === 1
  const distToBg = new Uint8Array(totalPixels);
  distToBg.fill(255);
  qHead = 0;
  qTail = 0;
  for (let p = 0; p < totalPixels; p++) {
    if (bgMask[p]) {
      distToBg[p] = 0;
      queue[qTail++] = p;
    }
  }
  while (qHead < qTail) {
    const p = queue[qHead++];
    const d = distToBg[p];
    if (d >= 8) continue;
    const x = p % CROP_W;
    const y = (p - x) / CROP_W;
    if (x > 0 && distToBg[p - 1] > d + 1) {
      distToBg[p - 1] = d + 1;
      queue[qTail++] = p - 1;
    }
    if (x + 1 < CROP_W && distToBg[p + 1] > d + 1) {
      distToBg[p + 1] = d + 1;
      queue[qTail++] = p + 1;
    }
    if (y > 0 && distToBg[p - CROP_W] > d + 1) {
      distToBg[p - CROP_W] = d + 1;
      queue[qTail++] = p - CROP_W;
    }
    if (y + 1 < CROP_H && distToBg[p + CROP_W] > d + 1) {
      distToBg[p + CROP_W] = d + 1;
      queue[qTail++] = p + CROP_W;
    }
  }

  const definitelyFg = new Uint8Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    if (bgMask[p] === 0 && (distToBg[p] >= 5 || (distToBg[p] >= 3 && dist[p] >= 32))) {
      definitelyFg[p] = 1;
    }
  }

  const out = Buffer.alloc(totalPixels * 4);
  const fShadow = kind === 'ghost' ? [40, 40, 40] : [60, 42, 30];

  for (let p = 0; p < totalPixels; p++) {
    const p4 = p * 4;
    const p3 = p * 3;
    if (bgMask[p]) {
      out[p4] = 0;
      out[p4 + 1] = 0;
      out[p4 + 2] = 0;
      out[p4 + 3] = 0;
      continue;
    }
    if (definitelyFg[p]) {
      out[p4] = imgBuf[p4];
      out[p4 + 1] = imgBuf[p4 + 1];
      out[p4 + 2] = imgBuf[p4 + 2];
      out[p4 + 3] = 255;
      continue;
    }

    // Unknown band: solve alpha & foreground color using known B
    const x = p % CROP_W;
    const y = (p - x) / CROP_W;
    const ir = imgBuf[p4];
    const ig = imgBuf[p4 + 1];
    const ib = imgBuf[p4 + 2];
    const br = bgRgb[p3];
    const bg = bgRgb[p3 + 1];
    const bb = bgRgb[p3 + 2];
    const dr = ir - br;
    const dg = ig - bg;
    const db = ib - bb;

    // Collect nearby definitelyFg candidates (radius 6, fallback 12)
    let bestFgR = ir;
    let bestFgG = ig;
    let bestFgB = ib;
    let bestAlpha = 1;
    let bestRes = Infinity;

    for (const rad of [6, 12]) {
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(CROP_W - 1, x + rad);
      const y0 = Math.max(0, y - rad);
      const y1 = Math.min(CROP_H - 1, y + rad);
      const step = rad === 6 ? 1 : 2;
      let found = false;

      for (let ny = y0; ny <= y1; ny += step) {
        for (let nx = x0; nx <= x1; nx += step) {
          const np = ny * CROP_W + nx;
          if (!definitelyFg[np]) continue;
          found = true;
          const np4 = np * 4;
          const fr = imgBuf[np4];
          const fg = imgBuf[np4 + 1];
          const fb = imgBuf[np4 + 2];
          const ur = fr - br;
          const ug = fg - bg;
          const ub = fb - bb;
          const uu = ur * ur + ug * ug + ub * ub;
          if (uu < 1e-4) continue;
          const a = clamp((dr * ur + dg * ug + db * ub) / uu, 0, 1);
          const er = dr - a * ur;
          const eg = dg - a * ug;
          const eb = db - a * ub;
          // Small spatial tie-breaker
          const spatial = ((nx - x) * (nx - x) + (ny - y) * (ny - y)) * 0.05;
          const res = Math.hypot(er, eg, eb) + spatial;
          if (res < bestRes) {
            bestRes = res;
            bestAlpha = a;
            bestFgR = fr;
            bestFgG = fg;
            bestFgB = fb;
          }
        }
      }
      if (found) break;
    }

    // Check drop-shadow hypothesis
    const lumI = 0.299 * ir + 0.587 * ig + 0.114 * ib;
    const lumB = 0.299 * br + 0.587 * bg + 0.114 * bb;
    let useShadow = false;
    let shadowAlpha = 0;

    if (lumI < lumB - 2 && distToBg[p] <= 7) {
      const sr = fShadow[0] - br;
      const sg = fShadow[1] - bg;
      const sb = fShadow[2] - bb;
      const ss = sr * sr + sg * sg + sb * sb;
      if (ss > 1e-4) {
        shadowAlpha = clamp((dr * sr + dg * sg + db * sb) / ss, 0, 0.85);
        const resShadow = Math.hypot(dr - shadowAlpha * sr, dg - shadowAlpha * sg, db - shadowAlpha * sb);
        if (resShadow + 2.0 < bestRes && shadowAlpha < 0.72) {
          useShadow = true;
        }
      }
    }

    let finalR;
    let finalG;
    let finalB;
    let finalA;

    if (useShadow) {
      finalR = fShadow[0];
      finalG = fShadow[1];
      finalB = fShadow[2];
      finalA = shadowAlpha;
    } else if (bestRes === Infinity) {
      finalR = ir;
      finalG = ig;
      finalB = ib;
      finalA = dist[p] > 10 ? 1 : 0;
    } else {
      finalA = bestAlpha;
      const denom = Math.max(finalA, 0.05);
      const unmixR = clamp((ir - (1 - finalA) * br) / denom, 0, 255);
      const unmixG = clamp((ig - (1 - finalA) * bg) / denom, 0, 255);
      const unmixB = clamp((ib - (1 - finalA) * bb) / denom, 0, 255);
      if (finalA >= 0.45) {
        finalR = unmixR;
        finalG = unmixG;
        finalB = unmixB;
      } else {
        const t = finalA / 0.45;
        finalR = bestFgR + (unmixR - bestFgR) * t;
        finalG = bestFgG + (unmixG - bestFgG) * t;
        finalB = bestFgB + (unmixB - bestFgB) * t;
      }
    }

    if (finalA < 0.03) {
      out[p4] = 0;
      out[p4 + 1] = 0;
      out[p4 + 2] = 0;
      out[p4 + 3] = 0;
    } else {
      out[p4] = Math.round(clamp(finalR, 0, 255));
      out[p4 + 1] = Math.round(clamp(finalG, 0, 255));
      out[p4 + 2] = Math.round(clamp(finalB, 0, 255));
      out[p4 + 3] = Math.round(clamp(finalA * 255, 0, 255));
    }
  }

  // Despeckle isolated tiny components (< 12 pixels) or low-contrast background residuals
  const visited = new Uint8Array(totalPixels);
  const fgComp = new Int32Array(totalPixels);
  for (let p0 = 0; p0 < totalPixels; p0++) {
    if (visited[p0] || out[p0 * 4 + 3] === 0) continue;
    let cLen = 0;
    let cHead = 0;
    let maxDistInComp = 0;
    visited[p0] = 1;
    fgComp[cLen++] = p0;
    while (cHead < cLen) {
      const p = fgComp[cHead++];
      if (dist[p] > maxDistInComp) maxDistInComp = dist[p];
      const x = p % CROP_W;
      const y = (p - x) / CROP_W;
      if (x > 0 && !visited[p - 1] && out[(p - 1) * 4 + 3] > 0) {
        visited[p - 1] = 1;
        fgComp[cLen++] = p - 1;
      }
      if (x + 1 < CROP_W && !visited[p + 1] && out[(p + 1) * 4 + 3] > 0) {
        visited[p + 1] = 1;
        fgComp[cLen++] = p + 1;
      }
      if (y > 0 && !visited[p - CROP_W] && out[(p - CROP_W) * 4 + 3] > 0) {
        visited[p - CROP_W] = 1;
        fgComp[cLen++] = p - CROP_W;
      }
      if (y + 1 < CROP_H && !visited[p + CROP_W] && out[(p + CROP_W) * 4 + 3] > 0) {
        visited[p + CROP_W] = 1;
        fgComp[cLen++] = p + CROP_W;
      }
    }
    if (cLen < 12 || (cLen < 800 && maxDistInComp < 26)) {
      for (let i = 0; i < cLen; i++) {
        const p4 = fgComp[i] * 4;
        out[p4] = 0;
        out[p4 + 1] = 0;
        out[p4 + 2] = 0;
        out[p4 + 3] = 0;
      }
    }
  }

  return out;
}

function compareAssets(extBuf, refBuf) {
  let inter = 0;
  let union = 0;
  let rgbSum = 0;
  let rgbCnt = 0;
  const total = OUT_W * OUT_H;

  for (let p = 0; p < total; p++) {
    const p4 = p * 4;
    const a1 = extBuf[p4 + 3];
    const a2 = refBuf[p4 + 3];
    const b1 = a1 >= 128;
    const b2 = a2 >= 128;
    if (b1 && b2) inter++;
    if (b1 || b2) union++;
    if (a1 >= 200 && a2 >= 200) {
      rgbSum +=
        Math.abs(extBuf[p4] - refBuf[p4]) +
        Math.abs(extBuf[p4 + 1] - refBuf[p4 + 1]) +
        Math.abs(extBuf[p4 + 2] - refBuf[p4 + 2]);
      rgbCnt++;
    }
  }

  const alphaIoU = union > 0 ? inter / union : 0;
  const rgbMae = rgbCnt > 0 ? rgbSum / (rgbCnt * 3) : 255;
  return { alphaIoU, rgbMae };
}

function generatePhase1Html(records) {
  const sections = RARITY_GROUPS.map(g => {
    const cards = records
      .filter(r => r.amulet_kind === g.kind)
      .map(
        r => `
        <div class="card">
          <img src="extracted_phase1/${escapeHtml(r.fileName)}" alt="${escapeHtml(r.baseName)}" loading="lazy" />
          <div class="meta">
            <div class="title">#${String(r.order).padStart(3, '0')} ${escapeHtml(r.baseName)}</div>
            <div class="sub">${escapeHtml(r.normalFile)} (y=${r.cropY})</div>
          </div>
        </div>`
      )
      .join('');
    return `<section><h2>${escapeHtml(g.kind)} (${records.filter(r => r.amulet_kind === g.kind).length}件)</h2><div class="grid">${cards}</div></section>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<title>Phase 1 Preview (案B 160x220)</title>
<style>
  body { font-family: system-ui, sans-serif; background: #1e1e24; color: #f1f1f4; margin: 24px; }
  h1 { margin-bottom: 8px; }
  h2 { margin-top: 28px; border-bottom: 1px solid #444; padding-bottom: 6px; text-transform: uppercase; font-size: 16px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; }
  .card { background: #2b2b34; border-radius: 8px; padding: 8px; text-align: center; }
  .card img { width: 120px; height: 165px; object-fit: contain; border-radius: 4px; background: #111; }
  .title { font-weight: 700; font-size: 13px; margin-top: 6px; }
  .sub { font-size: 11px; color: #aaa; margin-top: 2px; }
</style>
</head>
<body>
<h1>Gen 4.5 Phase 1 (案B: 254x350 → 160x220 WebP) 全${records.length}件</h1>
${sections}
</body>
</html>`;
}

function generatePhase2Html(records) {
  const cardBgMap = Object.fromEntries(RARITY_GROUPS.map(g => [g.kind, g.cardFile]));
  const rows = records
    .map(r => {
      const cardBg = cardBgMap[r.amulet_kind];
      const matchCell = r.matchedExisting
        ? `<div class="cell-wrap">
             <div class="checker"><img src="../${escapeHtml(r.matchedExisting.relPath)}" alt="existing" loading="lazy" /></div>
             <div class="metric">${escapeHtml(r.matchedExisting.file)}<br/>IoU ${(r.matchedExisting.alphaIoU * 100).toFixed(1)}% / MAE ${r.matchedExisting.rgbMae.toFixed(1)}</div>
           </div>`
        : '<span class="none">なし（新規）</span>';

      return `<tr>
        <td class="col-info">
          <div class="ord">#${String(r.order).padStart(3, '0')}</div>
          <div class="name">${escapeHtml(r.baseName)}</div>
          <span class="badge ${escapeHtml(r.amulet_kind)}">${escapeHtml(r.amulet_kind)}</span>
          <div class="file">${escapeHtml(r.normalFile)}</div>
        </td>
        <td><img class="thumb" src="extracted_phase1/${escapeHtml(r.fileName)}" loading="lazy" /></td>
        <td><div class="checker"><img class="thumb" src="extracted_phase2/${escapeHtml(r.fileName)}" loading="lazy" /></div></td>
        <td><div class="card-comp" style="background-image:url('../web/public/images/cards/${escapeHtml(cardBg)}')"><img class="thumb" src="extracted_phase2/${escapeHtml(r.fileName)}" loading="lazy" /></div></td>
        <td>${matchCell}</td>
      </tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<title>Phase 2 Preview &amp; Comparison (160x220 透過WebP)</title>
<style>
  body { font-family: system-ui, sans-serif; background: #191a20; color: #f2f2f6; margin: 20px; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th, td { border: 1px solid #353744; padding: 8px; text-align: center; vertical-align: middle; }
  th { background: #262833; position: sticky; top: 0; z-index: 5; }
  .col-info { text-align: left; width: 220px; }
  .ord { font-family: monospace; color: #9ecbff; font-weight: 700; }
  .name { font-size: 14px; font-weight: 700; margin: 2px 0 4px; }
  .file { font-size: 11px; color: #999; margin-top: 4px; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 6px; border-radius: 4px; font-weight: 700; }
  .normal { background: #4a6f3a; }
  .rare { background: #3b6f8c; }
  .super_rare { background: #a86c25; }
  .ultra_rare { background: #7553a8; }
  .ghost { background: #66655f; }
  .thumb, .checker img { width: 96px; height: 132px; object-fit: contain; display: block; margin: 0 auto; }
  .checker { display: inline-block; padding: 4px; border-radius: 6px; background-image: linear-gradient(45deg, #ccc 25%, transparent 25%), linear-gradient(-45deg, #ccc 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #ccc 75%), linear-gradient(-45deg, transparent 75%, #ccc 75%); background-size: 16px 16px; background-position: 0 0, 0 8px, 8px -8px, -8px 0; background-color: #fff; }
  .card-comp { display: inline-block; padding: 4px; border-radius: 8px; background-size: cover; background-position: center; }
  .metric { font-size: 11px; color: #b8e994; margin-top: 4px; }
  .none { color: #777; font-size: 12px; }
</style>
</head>
<body>
<h1>Gen 4.5 Phase 2 抽出結果・既存素材比較一覧 (全${records.length}件)</h1>
<table>
  <thead>
    <tr>
      <th>情報</th>
      <th>Phase 1 (背景あり)</th>
      <th>Phase 2 (透過・市松)</th>
      <th>Phase 2 (カード背景合成)</th>
      <th>既存手抽出素材 (比較)</th>
    </tr>
  </thead>
  <tbody>
    ${rows}
  </tbody>
</table>
</body>
</html>`;
}

async function main() {
  console.log('=== 第4.5世代 お守り画像抽出 (Phase 1 案B + Phase 2 透過) ===');

  const config = JSON.parse(readFileSync(join(REPO_ROOT, 'admin-tools/gen4.5-rarity-config.json'), 'utf8'));
  const validated = validateRarityConfig(config);
  const rawText = readFileSync(join(REPO_ROOT, 'import_4.5/テキスト.txt'), 'utf8');
  const nameEntries = parseNamesText(rawText, validated);
  const oddEntries = nameEntries.filter(e => !e.is_upgraded);

  const normDir = join(REPO_ROOT, 'import_4.5/通常');
  const plusDir = join(REPO_ROOT, 'import_4.5/強化');
  const normFiles = listPngFiles(normDir);
  const plusFiles = listPngFiles(plusDir);

  if (normFiles.length !== 163 || plusFiles.length !== 163) {
    throw new Error(`PNG ファイル数が 163 ではありません: 通常=${normFiles.length}, 強化=${plusFiles.length}`);
  }

  // 1. Align all 163 通常 PNGs and verify 通常 vs 強化 icon identity
  console.log('[1/5] 全 163 枚の縦位置合わせと 通常/強化 アイコン同一性を検証中...');
  const normBoxTops = new Int32Array(163);
  const normBufs = new Array(163);
  let pairOkCount = 0;
  let maxPairMeanDiff = 0;
  let maxPairLabel = '';

  for (let i = 0; i < 163; i++) {
    const nb = await sharp(join(normDir, normFiles[i])).ensureAlpha().raw().toBuffer();
    const pb = await sharp(join(plusDir, plusFiles[i])).ensureAlpha().raw().toBuffer();
    const nt = findBoxTop(nb, 575);
    const pt = findBoxTop(pb, 575);
    normBoxTops[i] = nt;
    normBufs[i] = nb;

    const pairMean = checkNormalVsPlusIcon(nb, pb, nt, pt, 575, 946);
    if (pairMean <= 2.0) pairOkCount++;
    if (pairMean > maxPairMeanDiff) {
      maxPairMeanDiff = pairMean;
      maxPairLabel = `#${oddEntries[i].order} ${normFiles[i]}/${plusFiles[i]}`;
    }
  }
  console.log(
    `通常/強化アイコン同一性チェック: mean<=2.0 が ${pairOkCount}/163 件, 最大平均差分=${maxPairMeanDiff.toFixed(3)} (${maxPairLabel})`
  );

  const cropY = new Int32Array(163);
  const refCropYByKind = {};
  for (const g of RARITY_GROUPS) {
    const refBuf = normBufs[g.refIndex];
    const refBoxTop = normBoxTops[g.refIndex];
    const refCropY = refBoxTop - 363;
    refCropYByKind[g.kind] = refCropY;

    for (let i = g.from; i <= g.to; i++) {
      const { dy } = refineDyAgainstRef(refBuf, normBufs[i], 575, 946);
      const cy = refCropY + dy;
      if (cy < 0 || cy + CROP_H > 946) {
        throw new Error(`cropY が範囲外です: idx=${i} (${normFiles[i]}), cropY=${cy}`);
      }
      cropY[i] = cy;
    }
  }

  // 2. Phase 1 (Plan B: 254x350 -> 160x220 WebP) + store 254x350 crops for Phase 2
  console.log('[2/5] Phase 1 (案B: 254x350 -> 160x220 WebP) 出力中...');
  mkdirSync(WORK_DIR, { recursive: true });
  const phase1Dir = join(WORK_DIR, 'extracted_phase1');
  const phase2Dir = join(WORK_DIR, 'extracted_phase2');
  mkdirSync(phase1Dir, { recursive: true });
  mkdirSync(phase2Dir, { recursive: true });

  const cropBuffers = new Array(163);
  const records = [];

  for (let i = 0; i < 163; i++) {
    const entry = oddEntries[i];
    const fileName = `amulet_4.5_${String(entry.order).padStart(3, '0')}.webp`;
    const cropRgba = extractCropRgba(normBufs[i], 575, CROP_X, cropY[i], CROP_W, CROP_H);
    cropBuffers[i] = cropRgba;

    await sharp(cropRgba, { raw: { width: CROP_W, height: CROP_H, channels: 4 } })
      .resize(OUT_W, OUT_H, { kernel: 'lanczos3' })
      .webp({ quality: 90, effort: 5 })
      .toFile(join(phase1Dir, fileName));

    records.push({
      pairIndex: i,
      order: entry.order,
      id: entry.id,
      itemId: entry.itemId,
      amulet_kind: entry.amulet_kind,
      baseName: entry.base_name,
      normalFile: normFiles[i],
      plusFile: plusFiles[i],
      cropY: cropY[i],
      fileName,
      matchedExisting: null
    });
    // Free original 575x946 buffer
    normBufs[i] = null;
  }

  writeFileSync(join(WORK_DIR, 'preview_phase1.html'), generatePhase1Html(records), 'utf8');
  console.log(`Phase 1 完了: ${records.length} 件出力 -> temp/extracted_phase1/, temp/preview_phase1.html`);

  // 3. Phase 2: Reconstruct per-rarity clean backgrounds
  console.log('[3/5] Phase 2: レア度別クリーン背景を再構築中...');
  const bgDataByKind = {};
  let normalFitInfo = null;

  for (const g of RARITY_GROUPS) {
    const groupCrops = cropBuffers.slice(g.from, g.to + 1);
    const nImgs = groupCrops.length;
    const { modeRgb, supportCount } = computeModeBackground(groupCrops);

    let refResult;
    if (g.bgFile) {
      const bgPath = join(REPO_ROOT, 'web/public/images/cards', g.bgFile);
      const minHigh = Math.max(5, Math.floor(nImgs * 0.25));
      refResult = await fitAndCalibrateBgRef(bgPath, modeRgb, supportCount, minHigh, refCropYByKind[g.kind]);
      if (g.kind === 'normal') {
        normalFitInfo = refResult.fit;
      }
    } else {
      refResult = await fitGhostBgRef(
        normalFitInfo,
        refCropYByKind.normal,
        refCropYByKind.ghost,
        modeRgb,
        supportCount
      );
    }

    const unified = unifyBackground(modeRgb, supportCount, refResult.calPatch, nImgs);
    bgDataByKind[g.kind] = unified;

    await sharp(Buffer.from(unified.bgRgb), { raw: { width: CROP_W, height: CROP_H, channels: 3 } })
      .png()
      .toFile(join(WORK_DIR, `reconstructed_bg_${g.kind}.png`));

    console.log(
      `  [${g.kind.padEnd(10)}] N=${nImgs}, mode使用率=${unified.modePct.toFixed(1)}%, 参照背景補正MAE=${refResult.calMae.toFixed(2)}`
    );
  }

  // 4. Phase 2: Extract foreground & write 160x220 transparent WebPs
  console.log('[4/5] Phase 2: 前景抽出 & エッジ/影アルファ推定を実行中...');
  const phase2Buffers = new Array(163);
  for (let i = 0; i < 163; i++) {
    const rec = records[i];
    const bgData = bgDataByKind[rec.amulet_kind];
    const fgRgba = extractForegroundRgba(cropBuffers[i], bgData.bgRgb, bgData.isModeSource, rec.amulet_kind);
    const resizedBuf = await sharp(fgRgba, { raw: { width: CROP_W, height: CROP_H, channels: 4 } })
      .resize(OUT_W, OUT_H, { kernel: 'lanczos3' })
      .ensureAlpha()
      .raw()
      .toBuffer();

    phase2Buffers[i] = resizedBuf;
    await sharp(resizedBuf, { raw: { width: OUT_W, height: OUT_H, channels: 4 } })
      .webp({ quality: 92, alphaQuality: 100, effort: 5 })
      .toFile(join(phase2Dir, rec.fileName));
  }
  console.log('Phase 2 出力完了: 163 件 -> temp/extracted_phase2/');

  // 5. Existing hand-extracted asset comparison (READ-ONLY)
  console.log('[5/5] 既存手抽出素材 (refs/images/fu_*.png, ghosts/ghost_*.webp) と比較中...');
  const refsDir = join(REPO_ROOT, 'refs/images');
  const fuAssets = [];
  for (const f of readdirSync(refsDir).filter(x => /^fu_.*\.png$/i.test(x)).sort()) {
    const full = join(refsDir, f);
    const meta = await sharp(full).metadata();
    if (meta.width === OUT_W && meta.height === OUT_H) {
      const buf = await sharp(full).ensureAlpha().raw().toBuffer();
      fuAssets.push({ file: f, relPath: `refs/images/${f}`, buf });
    }
  }

  const ghostsDir = join(REPO_ROOT, 'web/public/images/ghosts');
  const ghostAssets = [];
  for (const f of readdirSync(ghostsDir).filter(x => /^ghost_.*\.webp$/i.test(x)).sort()) {
    const full = join(ghostsDir, f);
    const buf = await sharp(full)
      .resize(OUT_W, OUT_H, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .ensureAlpha()
      .raw()
      .toBuffer();
    ghostAssets.push({ file: f, relPath: `web/public/images/ghosts/${f}`, buf });
  }

  let matchedCount = 0;
  let iouSum = 0;
  let maeSum = 0;
  let fu0002Stats = null;
  let fu0018Stats = null;

  for (let i = 0; i < 163; i++) {
    const rec = records[i];
    const extBuf = phase2Buffers[i];
    let best = null;

    if (rec.amulet_kind === 'ghost') {
      for (const ga of ghostAssets) {
        const stats = compareAssets(extBuf, ga.buf);
        if (stats.rgbMae <= 25 && (!best || stats.rgbMae < best.rgbMae)) {
          best = { ...ga, ...stats };
        }
      }
    } else {
      for (const fa of fuAssets) {
        const stats = compareAssets(extBuf, fa.buf);
        if (fa.file === 'fu_0002.png' && rec.normalFile === 'IMG_7278.PNG') {
          fu0002Stats = { order: rec.order, baseName: rec.baseName, ...stats };
        }
        if (fa.file === 'fu_0018.png' && rec.normalFile === 'IMG_7289.PNG') {
          fu0018Stats = { order: rec.order, baseName: rec.baseName, ...stats };
        }
        if (stats.alphaIoU >= 0.7 && stats.rgbMae <= 22) {
          if (!best || stats.alphaIoU > best.alphaIoU) {
            best = { ...fa, ...stats };
          }
        }
      }
    }

    if (best) {
      rec.matchedExisting = {
        file: best.file,
        relPath: best.relPath,
        alphaIoU: +best.alphaIoU.toFixed(4),
        rgbMae: +best.rgbMae.toFixed(2)
      };
      matchedCount++;
      iouSum += best.alphaIoU;
      maeSum += best.rgbMae;
    }
  }

  const report = {
    totalItems: 163,
    pairIconIdentityCount: pairOkCount,
    maxPairMeanDiff: +maxPairMeanDiff.toFixed(3),
    matchedExistingCount: matchedCount,
    avgAlphaIoU: matchedCount > 0 ? +(iouSum / matchedCount).toFixed(4) : 0,
    avgRgbMae: matchedCount > 0 ? +(maeSum / matchedCount).toFixed(2) : 0,
    benchmarks: {
      fu_0002: fu0002Stats
        ? { ...fu0002Stats, alphaIoU: +fu0002Stats.alphaIoU.toFixed(4), rgbMae: +fu0002Stats.rgbMae.toFixed(2) }
        : null,
      fu_0018: fu0018Stats
        ? { ...fu0018Stats, alphaIoU: +fu0018Stats.alphaIoU.toFixed(4), rgbMae: +fu0018Stats.rgbMae.toFixed(2) }
        : null
    },
    items: records
  };

  writeFileSync(join(WORK_DIR, 'extraction_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(join(WORK_DIR, 'preview_phase2.html'), generatePhase2Html(records), 'utf8');

  console.log('\n=== 定量評価・既存素材比較サマリー ===');
  console.log(`一致した既存素材数: ${matchedCount} / 163 件`);
  if (matchedCount > 0) {
    console.log(`一致資産平均 Alpha IoU: ${(report.avgAlphaIoU * 100).toFixed(2)}%, 平均 RGB MAE: ${report.avgRgbMae}`);
  }
  if (report.benchmarks.fu_0002) {
    console.log(
      `fu_0002.png (#${report.benchmarks.fu_0002.order} ${report.benchmarks.fu_0002.baseName}): Alpha IoU=${(report.benchmarks.fu_0002.alphaIoU * 100).toFixed(2)}%, RGB MAE=${report.benchmarks.fu_0002.rgbMae}`
    );
  }
  if (report.benchmarks.fu_0018) {
    console.log(
      `fu_0018.png (#${report.benchmarks.fu_0018.order} ${report.benchmarks.fu_0018.baseName}): Alpha IoU=${(report.benchmarks.fu_0018.alphaIoU * 100).toFixed(2)}%, RGB MAE=${report.benchmarks.fu_0018.rgbMae}`
    );
  }
  console.log('レポート & プレビュー: temp/extraction_report.json, temp/preview_phase2.html');
  console.log('=== 処理完了 ===');
}

main().catch(err => {
  console.error('エラー:', err);
  process.exit(1);
});
