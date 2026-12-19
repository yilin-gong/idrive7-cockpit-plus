'use strict';
/**
 * image_decode.js - Pure-JS JPEG & PNG cover-art decoder and anti-aliased square thumbnailer
 * for Node 8.16.2 (zero native dependencies; uses vendored Apache-2.0 jpeg_decoder.js + builtin zlib).
 *
 * Strict ES2017: no optional chaining, no ??.
 */

const zlib = require('zlib');
let JpegMod = null;
try { JpegMod = require('./jpeg_decoder'); } catch (e) { JpegMod = null; }

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 1600;

function isJpeg(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8);
}

function isPng(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47);
}

/**
 * Inspect JPEG SOF or PNG IHDR dimensions without decoding pixel data.
 */
function imageSize(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    if (isPng(buf)) {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        return (w > 0 && h > 0) ? { w, h, kind: 'png' } : null;
    }
    if (isJpeg(buf)) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xFF) { i++; continue; }
            const marker = buf[i + 1];
            if (marker === 0xFF) { i++; continue; }
            if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                const h = buf.readUInt16BE(i + 5);
                const w = buf.readUInt16BE(i + 7);
                return (w > 0 && h > 0) ? { w, h, kind: 'jpeg' } : null;
            }
            if (marker === 0xDA || len < 2) return null;
            i += 2 + len;
        }
    }
    return null;
}

function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

function decodePng8(buf) {
    if (!isPng(buf)) return null;
    let w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
    let palette = null;
    const idat = [];
    let off = 8;
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const dataStart = off + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'IHDR' && len >= 13) {
            w = buf.readUInt32BE(dataStart);
            h = buf.readUInt32BE(dataStart + 4);
            depth = buf[dataStart + 8];
            colorType = buf[dataStart + 9];
            interlace = buf[dataStart + 12];
        } else if (type === 'PLTE') {
            palette = buf.slice(dataStart, dataEnd);
        } else if (type === 'IDAT') {
            idat.push(buf.slice(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        off = dataEnd + 4;
    }
    if (!w || !h || w > MAX_SIDE || h > MAX_SIDE || depth !== 8 || interlace !== 0 || !idat.length) return null;
    const ch = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : (colorType === 0 || colorType === 3 ? 1 : 0)));
    if (!ch || (colorType === 3 && !palette)) return null;

    let raw;
    try { raw = zlib.inflateSync(Buffer.concat(idat)); } catch (e) { return null; }
    const rowBytes = w * ch;
    if (raw.length < h * (1 + rowBytes)) return null;

    const recon = Buffer.allocUnsafe(h * rowBytes);
    for (let y = 0; y < h; y++) {
        const fType = raw[y * (1 + rowBytes)];
        const srcOff = y * (1 + rowBytes) + 1;
        const dstOff = y * rowBytes;
        const prevOff = (y - 1) * rowBytes;
        for (let i = 0; i < rowBytes; i++) {
            const x = raw[srcOff + i];
            const a = i >= ch ? recon[dstOff + i - ch] : 0;
            const b = y > 0 ? recon[prevOff + i] : 0;
            const c = (y > 0 && i >= ch) ? recon[prevOff + i - ch] : 0;
            let val = x;
            if (fType === 1) val = (x + a) & 0xFF;
            else if (fType === 2) val = (x + b) & 0xFF;
            else if (fType === 3) val = (x + ((a + b) >> 1)) & 0xFF;
            else if (fType === 4) val = (x + paeth(a, b, c)) & 0xFF;
            recon[dstOff + i] = val;
        }
    }

    if (colorType === 6) return { w, h, rgba: recon };
    const out = Buffer.allocUnsafe(w * h * 4);
    const nPx = w * h;
    if (colorType === 2) {
        for (let p = 0; p < nPx; p++) {
            out[p * 4] = recon[p * 3];
            out[p * 4 + 1] = recon[p * 3 + 1];
            out[p * 4 + 2] = recon[p * 3 + 2];
            out[p * 4 + 3] = 255;
        }
    } else if (colorType === 0) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = 255;
        }
    } else if (colorType === 4) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p * 2];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = recon[p * 2 + 1];
        }
    } else if (colorType === 3) {
        for (let p = 0; p < nPx; p++) {
            const idx = recon[p] * 3;
            out[p * 4] = palette[idx] || 0;
            out[p * 4 + 1] = palette[idx + 1] || 0;
            out[p * 4 + 2] = palette[idx + 2] || 0;
            out[p * 4 + 3] = 255;
        }
    }
    return { w, h, rgba: out };
}

function decodeJpeg(buf, scale) {
    if (!JpegMod || !isJpeg(buf)) return null;
    try {
        const fn = JpegMod.decode || JpegMod;
        const out = fn(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, scale: scale || 1 });
        if (!out || !out.width || !out.height || !out.data) return null;
        const rgba = Buffer.isBuffer(out.data)
            ? out.data
            : Buffer.from(out.data.buffer || out.data, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) return null;
        return { w: out.width, h: out.height, rgba, frameW: out.srcWidth || 0, frameH: out.srcHeight || 0 };
    } catch (e) {
        return null;
    }
}

/**
 * Largest JPEG IDCT scale (4, 2) whose output still has at least minSide pixels on the short side; 1/4 only with
 * 1.5x to spare, because the reduced IDCT is not an exact area average and a near-1:1 resample of it loses detail
 * (a 733 px cover at 1/4 gives 184 px: 37.6 dB against an exact-area thumbnail, 48.0 dB at 1/2).
 * 1/8 (DC only) is not used: 1600 px -> 200 px leaves too little margin for an exact-area 176 px thumbnail.
 */
function jpegScaleFor(w, h, minSide) {
    if (!(minSide > 0)) return 1;
    const s = Math.min(w, h);
    if (Math.floor(s / 4) >= Math.ceil(minSide * 1.5)) return 4;
    if (Math.floor(s / 2) >= minSide) return 2;
    return 1;
}

/** opts.minSide: a JPEG may come back downscaled (1/2, 1/4, 1/8) as long as its short side stays >= minSide. */
function decodeImage(buf, opts) {
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_BYTES) return null;
    const dim = imageSize(buf);
    if (!dim || dim.w > MAX_SIDE || dim.h > MAX_SIDE) return null;
    if (dim.kind === 'png') return decodePng8(buf);
    const minSide = opts && opts.minSide;
    const scale = jpegScaleFor(dim.w, dim.h, minSide);
    let img = decodeJpeg(buf, scale);
    if (img && scale > 1) {
        // the frame size comes from the decoder: imageSize() can read a stray SOF inside a malformed block
        if (!scaledFrameOk(img.w, img.h, img.frameW, img.frameH, scale, minSide)) return decodeJpeg(buf, 1);
        img.scaled = scale; img.srcW = img.frameW; img.srcH = img.frameH;
    }
    return img;
}

/** A scaled decode is used only if its size matches the decoded frame and still covers the thumbnail. */
function scaledFrameOk(w, h, frameW, frameH, scale, minSide) {
    return frameW > 0 && frameH > 0 && w === Math.ceil(frameW / scale) && h === Math.ceil(frameH / scale) &&
        Math.min(w, h) >= (minSide || 0);
}

/**
 * Center-crop to square and box-average downsample to side x side RGBA,
 * while computing a saturated accent RGB color for the right-wing ambient glow.
 */
function shrinkSquare(rgba, sw, sh, side) {
    const s = Math.min(sw, sh);
    const ox = (sw - s) >> 1;
    const oy = (sh - s) >> 1;
    const k = s / side;
    const d = Buffer.allocUnsafe(side * side * 4);
    let sumR = 0, sumG = 0, sumB = 0, sumW = 0;

    for (let y = 0; y < side; y++) {
        const y0 = Math.floor(y * k);
        const y1 = Math.max(y0 + 1, Math.min(s, Math.floor((y + 1) * k)));
        for (let x = 0; x < side; x++) {
            const x0 = Math.floor(x * k);
            const x1 = Math.max(x0 + 1, Math.min(s, Math.floor((x + 1) * k)));
            let r = 0, g = 0, b = 0, c = 0;
            for (let yy = y0; yy < y1; yy++) {
                let off = ((oy + yy) * sw + ox + x0) * 4;
                for (let xx = x0; xx < x1; xx++, off += 4) {
                    r += rgba[off];
                    g += rgba[off + 1];
                    b += rgba[off + 2];
                    c++;
                }
            }
            const o = (y * side + x) * 4;
            const pr = c ? Math.round(r / c) : 0;
            const pg = c ? Math.round(g / c) : 0;
            const pb = c ? Math.round(b / c) : 0;
            d[o] = pr; d[o + 1] = pg; d[o + 2] = pb; d[o + 3] = 255;

            const mx = Math.max(pr, pg, pb), mn = Math.min(pr, pg, pb);
            const wt = 0.25 + (mx - mn) / 255;
            sumR += pr * wt; sumG += pg * wt; sumB += pb * wt; sumW += wt;
        }
    }

    let ar = sumW > 0 ? Math.round(sumR / sumW) : 56;
    let ag = sumW > 0 ? Math.round(sumG / sumW) : 165;
    let ab = sumW > 0 ? Math.round(sumB / sumW) : 245;
    // Ensure glow has pleasant visibility even for dark covers
    const lum = Math.max(ar, ag, ab);
    if (lum < 75) {
        const boost = 75 / Math.max(12, lum);
        ar = Math.min(255, Math.round(ar * boost + 18));
        ag = Math.min(255, Math.round(ag * boost + 28));
        ab = Math.min(255, Math.round(ab * boost + 42));
    }
    return { w: side, h: side, d, accent: [ar, ag, ab] };
}

/** Accent colour from a finished side x side RGBA thumbnail (same weighting as shrinkSquare). */
function thumbAccent(d, side) {
    let sumR = 0, sumG = 0, sumB = 0, sumW = 0;
    for (let o = 0; o < side * side * 4; o += 4) {
        const pr = d[o], pg = d[o + 1], pb = d[o + 2];
        const mx = Math.max(pr, pg, pb), mn = Math.min(pr, pg, pb);
        const wt = 0.25 + (mx - mn) / 255;
        sumR += pr * wt; sumG += pg * wt; sumB += pb * wt; sumW += wt;
    }
    let ar = sumW > 0 ? Math.round(sumR / sumW) : 56;
    let ag = sumW > 0 ? Math.round(sumG / sumW) : 165;
    let ab = sumW > 0 ? Math.round(sumB / sumW) : 245;
    const lum = Math.max(ar, ag, ab);
    if (lum < 75) {
        const boost = 75 / Math.max(12, lum);
        ar = Math.min(255, Math.round(ar * boost + 18));
        ag = Math.min(255, Math.round(ag * boost + 28));
        ab = Math.min(255, Math.round(ab * boost + 42));
    }
    return [ar, ag, ab];
}

/** Per-output [first, last, firstWeight, lastWeight] of an exact-area box [start + i*k, start + (i+1)*k) over n samples. */
function areaTaps(n, side, start, k) {
    const t = new Float64Array(side * 4);
    for (let i = 0; i < side; i++) {
        const a = start + i * k, b = start + (i + 1) * k;
        const i0 = Math.max(0, Math.floor(a)), i1 = Math.min(n - 1, Math.ceil(b) - 1);
        t[i * 4] = i0; t[i * 4 + 1] = i1;
        t[i * 4 + 2] = Math.min(b, i0 + 1) - a;
        t[i * 4 + 3] = i1 > i0 ? b - i1 : 0;
    }
    return t;
}

/**
 * Center-crop to square and exact-area box downsample (fractional edge weights): used for IDCT-scaled JPEGs,
 * whose source is only 1.1x - 2.3x the thumbnail, where shrinkSquare's whole-pixel boxes would misplace edges.
 */
function shrinkSquareArea(rgba, sw, sh, side, scale, srcW, srcH) {
    // the crop is placed in source pixels (as shrinkSquare does) and mapped onto the scaled grid, whose last
    // column/row may stand for fewer than scale source pixels when the size is not a multiple of scale
    const sc = scale > 0 ? scale : 1;
    const W = srcW > 0 ? srcW : sw * sc, H = srcH > 0 ? srcH : sh * sc;
    const ss = Math.min(W, H);
    const k = ss / sc / side;
    const tx = areaTaps(sw, side, ((W - ss) >> 1) / sc, k);
    const ty = areaTaps(sh, side, ((H - ss) >> 1) / sc, k);
    const y0 = ty[0], y1 = ty[(side - 1) * 4 + 1];
    const rows = y1 - y0 + 1;
    const mid = new Float32Array(rows * side * 3);
    for (let y = 0; y < rows; y++) {
        const rowOff = (y0 + y) * sw * 4;
        for (let x = 0; x < side; x++) {
            const i0 = tx[x * 4], i1 = tx[x * 4 + 1], w0 = tx[x * 4 + 2], w1 = tx[x * 4 + 3];
            let o = rowOff + i0 * 4;
            let r = rgba[o] * w0, g = rgba[o + 1] * w0, b = rgba[o + 2] * w0;
            for (let i = i0 + 1; i < i1; i++) { o += 4; r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; }
            if (i1 > i0) { o = rowOff + i1 * 4; r += rgba[o] * w1; g += rgba[o + 1] * w1; b += rgba[o + 2] * w1; }
            const m = (y * side + x) * 3;
            mid[m] = r; mid[m + 1] = g; mid[m + 2] = b;
        }
    }
    const d = Buffer.allocUnsafe(side * side * 4);
    const inv = 1 / (k * k);
    for (let y = 0; y < side; y++) {
        const i0 = ty[y * 4] - y0, i1 = ty[y * 4 + 1] - y0, w0 = ty[y * 4 + 2], w1 = ty[y * 4 + 3];
        for (let x = 0; x < side; x++) {
            let m = (i0 * side + x) * 3;
            let r = mid[m] * w0, g = mid[m + 1] * w0, b = mid[m + 2] * w0;
            for (let i = i0 + 1; i < i1; i++) { m += side * 3; r += mid[m]; g += mid[m + 1]; b += mid[m + 2]; }
            if (i1 > i0) { m = (i1 * side + x) * 3; r += mid[m] * w1; g += mid[m + 1] * w1; b += mid[m + 2] * w1; }
            const o = (y * side + x) * 4;
            d[o] = Math.min(255, Math.round(r * inv)); d[o + 1] = Math.min(255, Math.round(g * inv)); d[o + 2] = Math.min(255, Math.round(b * inv)); d[o + 3] = 255;
        }
    }
    return { w: side, h: side, d, accent: thumbAccent(d, side) };
}

function decodeCoverThumb(buf, side) {
    const target = side || 176;
    try {
        const img = decodeImage(buf, { minSide: target });
        if (!img) return null;
        return img.scaled ? shrinkSquareArea(img.rgba, img.w, img.h, target, img.scaled, img.srcW, img.srcH) : shrinkSquare(img.rgba, img.w, img.h, target);
    } catch (e) {
        return null;   // a cover that cannot be read shows no art; it must never take the app down
    }
}

/**
 * decodeCoverThumb in event-loop slices: a JPEG is decoded by jpeg_decoder's sliced job, budgetMs of work per
 * setImmediate turn, so a big cover never blocks the loop for the whole decode. cb(thumb | null) runs once,
 * unless cancel() was called first. PNG (small in practice) and anything the job API cannot take decode in one turn.
 */
function decodeCoverThumbAsync(buf, side, cb, opts) {
    const target = side || 176;
    const budgetMs = (opts && opts.budgetMs > 0) ? opts.budgetMs : 8;
    let cancelled = false;
    let timer = null;
    const handle = { cancel() { cancelled = true; if (timer) { clearImmediate(timer); timer = null; } } };
    const finish = (thumb) => { if (!cancelled) cb(thumb); };
    const dim = (Buffer.isBuffer(buf) && buf.length >= 16 && buf.length <= MAX_BYTES) ? imageSize(buf) : null;
    const createJob = JpegMod && JpegMod.createJob;
    if (!dim || dim.w > MAX_SIDE || dim.h > MAX_SIDE || dim.kind !== 'jpeg' || typeof createJob !== 'function') {
        timer = setImmediate(() => { timer = null; if (!cancelled) finish(decodeCoverThumb(buf, target)); });
        return handle;
    }
    const scale = jpegScaleFor(dim.w, dim.h, target);
    let job;
    try {
        job = createJob(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, scale });
    } catch (e) {
        timer = setImmediate(() => { timer = null; finish(null); });
        return handle;
    }
    const run = () => {
        timer = null;
        if (cancelled) return;
        if (!job.step(budgetMs)) { timer = setImmediate(run); return; }
        const out = job.image;
        if (job.error || !out || !out.width || !out.height || !out.data) { finish(null); return; }
        const rgba = Buffer.from(out.data.buffer, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) { finish(null); return; }
        if (scale > 1 && !scaledFrameOk(out.width, out.height, out.srcWidth, out.srcHeight, scale, target)) {
            // header and frame disagree (malformed file): the one-turn path decodes it at full size
            timer = setImmediate(() => { timer = null; if (!cancelled) finish(decodeCoverThumb(buf, target)); });
            return;
        }
        // shrink in a turn of its own
        timer = setImmediate(() => {
            timer = null;
            if (cancelled) return;
            let thumb;
            try {
                thumb = scale > 1 ? shrinkSquareArea(rgba, out.width, out.height, target, scale, out.srcWidth, out.srcHeight) : shrinkSquare(rgba, out.width, out.height, target);
            } catch (e) {
                finish(null);
                return;
            }
            prebuildBackdrop(thumb);
        });
    };
    // the renderer's next paint of this cover would build its backdrop in one go: build it here in slices
    const prebuildBackdrop = (thumb) => {
        const h = backdropHint;
        if (!h || Date.now() - h.at > 15 * 60 * 1000) { finish(thumb); return; }
        let bj;
        try { bj = buildStockBackdropJob(thumb, h.cw, h.ch, h.opts); } catch (e) { finish(thumb); return; }
        const stepBd = () => {
            timer = null;
            if (cancelled) return;
            let done = true;
            try { done = bj.step(budgetMs); } catch (e) { done = true; }   // the renderer builds it itself then
            if (!done) { timer = setImmediate(stepBd); return; }
            finish(thumb);
        };
        timer = setImmediate(stepBd);
    };
    timer = setImmediate(run);
    return handle;
}

function smoothstep(e0, e1, x) {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
}

function pwl(pts, x) {
    if (x <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (x >= last[0]) return last[1];
    for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (x <= b[0]) return a[1] + (b[1] - a[1]) * ((x - a[0]) / (b[0] - a[0]));
    }
    return last[1];
}

// Homography-calibrated 1920x720 G30 right-wing gauge face (112-intersection calibration grid):
const WING_TOP_Y = [
    [1246, 92], [1295, 95], [1345, 98], [1395, 103], [1445, 108],
];
const WING_HANDLE_BOTTOM_Y = [
    [1246, 92], [1249, 100], [1256, 107], [1304, 111], [1364, 116], [1384, 122],
];
const WING_OUTER_X = [
    [108, 1445], [115, 1495], [124, 1535], [136, 1568], [150, 1595],
    [172, 1626], [198, 1658], [226, 1688], [255, 1716], [285, 1741],
    [315, 1760], [348, 1770], [364, 1768], [395, 1754], [425, 1739],
    [455, 1722], [485, 1704], [515, 1684], [545, 1662], [568, 1641],
    [583, 1622], [593, 1602], [599, 1576],
];
const WING_INNER_X = [
    [122, 1384], [130, 1396], [142, 1404], [170, 1419], [205, 1440],
    [245, 1468], [285, 1497], [320, 1520], [342, 1530], [358, 1533],
    [375, 1528], [400, 1516], [435, 1501], [480, 1482], [525, 1462],
    [565, 1444], [599, 1429],
];
const WING_BOTTOM_Y = 599;
const DEFAULT_WING_GEOM = {
    top: WING_TOP_Y,
    handleBottom: WING_HANDLE_BOTTOM_Y,
    outer: WING_OUTER_X,
    inner: WING_INNER_X,
    bottomY: WING_BOTTOM_Y,
};

function buildWingMaskMeta(g) {
    let minTopY = g.outer[0][0];
    for (let i = 0; i < g.top.length; i++) {
        if (g.top[i][1] < minTopY) minTopY = g.top[i][1];
    }
    const hb = g.handleBottom;
    const hx0 = hb[0][0];
    const hxE = hb[hb.length - 1][0];
    const hyE = hb[hb.length - 1][1];
    let hyMax = hyE;
    for (let i = 0; i < hb.length; i++) {
        if (hb[i][1] > hyMax) hyMax = hb[i][1];
    }
    const iy0 = g.inner[0][0];
    const ix0 = g.inner[0][1];
    return {
        minY: minTopY,
        botY: g.bottomY,
        topEndX: g.top[g.top.length - 1][0],
        topEndY: g.top[g.top.length - 1][1],
        outerTopY: g.outer[0][0],
        outerTopX: g.outer[0][1],
        hx0: hx0,
        hxE: hxE,
        hyE: hyE,
        hyMax: hyMax,
        iy0: iy0,
        ix0: ix0,
        seamX: Math.max(hxE, ix0),
    };
}

function evalWingTopY(g, m, wx) {
    if (wx <= m.topEndX) return pwl(g.top, wx);
    if (m.outerTopX > m.topEndX && wx < m.outerTopX) {
        return m.topEndY + (m.outerTopY - m.topEndY) * ((wx - m.topEndX) / (m.outerTopX - m.topEndX));
    }
    return m.outerTopY;
}

function evalWingLeftMask(g, m, wx, wy, innerX) {
    // Fast path for pixels well inside the main wing body (right of pan-handle seam)
    if (wx > m.seamX + 2.0) {
        if (wy < m.iy0) return 1.0;
        return smoothstep(innerX - 1.5, innerX + 2.0, wx);
    }
    // Pan-handle underside + left tip region
    let handleVal = 0;
    if (wx >= m.hx0 - 1.5 && wy <= Math.max(m.hyMax, m.iy0) + 2.5) {
        const tipAa = smoothstep(m.hx0 - 1.5, m.hx0 + 2.0, wx);
        let hBotY;
        if (wx <= m.hxE) {
            hBotY = pwl(g.handleBottom, wx);
        } else if (m.ix0 > m.hxE) {
            hBotY = m.hyE + (m.iy0 - m.hyE) * ((wx - m.hxE) / (m.ix0 - m.hxE));
        } else {
            hBotY = m.hyE;
        }
        handleVal = tipAa * smoothstep(hBotY + 1.5, hBotY - 2.0, wy);
    }
    const t = smoothstep(m.seamX - 1.5, m.seamX + 2.0, wx);
    if (wy < m.iy0) {
        return (1 - t) * handleVal + t;
    }
    const wingLeftVal = smoothstep(innerX - 1.5, innerX + 2.0, wx);
    return Math.max((1 - t) * handleVal, wingLeftVal);
}

/**
 * Full-wing gauge-edge translucent album-art backdrop matching BMW's stock Media widget:
 *   - 1-pass smoothed zoomed artwork extends cleanly to the top, outer-right & bottom gauge edges
 *     at uniform opacity (zero darkened border or outer circular falloff).
 *   - Crisp 3px AA cut along the inner boomerang seam and pointed top-left eyebrow tip.
 *   - Compact local dark shadow only directly behind foreground cover & text for crisp readability.
 */
// Last geometry the renderer built a backdrop for: decodeCoverThumbAsync pre-builds the next cover's backdrop
// with it, in slices, so the render after a track change finds it cached instead of building it in one go.
let backdropHint = null; // { cw, ch, opts, at }

function buildStockBackdrop(cover, cw, ch, opts) {
    if (!cover || !cover.d || !cover.w || !cover.h) return null;
    backdropHint = { cw, ch, opts: Object.assign({}, opts || {}), at: Date.now() };
    const st = backdropSetup(cover, cw, ch, opts);
    if (st.done) return st.done;
    backdropFillRows(st, 0, ch);
    cover._backdrop = st.out;
    cover._backdropKey = st.cacheKey;
    return st.out;
}

/** Sliced buildStockBackdrop for a cover: job.step(budgetMs) returns true once cover._backdrop is set. */
function buildStockBackdropJob(cover, cw, ch, opts) {
    const job = { done: false };
    let st = null;
    let y = 0;
    job.step = (budgetMs) => {
        if (job.done) return true;
        const t0 = Date.now();
        if (!st) {
            st = (cover && cover.d && cover.w && cover.h) ? backdropSetup(cover, cw, ch, opts) : { done: true };
            if (st.done) { job.done = true; return true; }
        }
        while (y < st.ch) {
            const y1 = Math.min(st.ch, y + 24);
            backdropFillRows(st, y, y1);
            y = y1;
            if (y < st.ch && Date.now() - t0 >= budgetMs) return false;
        }
        cover._backdrop = st.out;
        cover._backdropKey = st.cacheKey;
        job.done = true;
        return true;
    };
    return job;
}

function backdropSetup(cover, cw, ch, opts) {
    if (!cover || !cover.d || !cover.w || !cover.h) return null;
    const g = DEFAULT_WING_GEOM;
    const o = opts || {};
    const ox = typeof o.ox === 'number' ? o.ox : 1244;
    const oy = typeof o.oy === 'number' ? o.oy : 88;
    const vx = typeof o.vx === 'number' ? o.vx : 220; // foreground cover & text local center (world 1464)
    const vy = typeof o.vy === 'number' ? o.vy : 252; // foreground local vertical center
    const peakArtAlpha = (typeof o.peakAlpha === 'number' && isFinite(o.peakAlpha))
        ? Math.max(10, Math.min(255, Math.round(o.peakAlpha)))
        : 98;
    const noVignette = Boolean(o.noVignette);
    const cacheKey = [cw, ch, ox, oy, vx, vy, peakArtAlpha, noVignette ? 1 : 0].join(':');
    if (cover._backdrop && cover._backdropKey === cacheKey) return { done: cover._backdrop };

    const s = cover.w;
    const sh = cover.h;
    const srcRgba = cover.d;
    const blurred = Buffer.allocUnsafe(s * sh * 3);

    // 1-pass 3x3 smoothing keeps bold shapes & colors recognizable like BMW's stock wing backdrop
    // (same sums as before, without the two small arrays per pixel)
    for (let y = 0; y < sh; y++) {
        const r0 = (y > 0 ? y - 1 : 0) * s;
        const r1 = y * s;
        const r2 = (y + 1 < sh ? y + 1 : sh - 1) * s;
        for (let x = 0; x < s; x++) {
            const xm = x > 0 ? x - 1 : 0;
            const xp = x + 1 < s ? x + 1 : s - 1;
            const a0 = (r0 + xm) * 4, a1 = (r0 + x) * 4, a2 = (r0 + xp) * 4;
            const b0 = (r1 + xm) * 4, b1 = (r1 + x) * 4, b2 = (r1 + xp) * 4;
            const c0 = (r2 + xm) * 4, c1 = (r2 + x) * 4, c2 = (r2 + xp) * 4;
            const dstOff = (r1 + x) * 3;
            blurred[dstOff] = Math.round((srcRgba[a0] + srcRgba[a1] + srcRgba[a2] + srcRgba[b0] + srcRgba[b1] + srcRgba[b2] + srcRgba[c0] + srcRgba[c1] + srcRgba[c2]) / 9);
            blurred[dstOff + 1] = Math.round((srcRgba[a0 + 1] + srcRgba[a1 + 1] + srcRgba[a2 + 1] + srcRgba[b0 + 1] + srcRgba[b1 + 1] + srcRgba[b2 + 1] + srcRgba[c0 + 1] + srcRgba[c1 + 1] + srcRgba[c2 + 1]) / 9);
            blurred[dstOff + 2] = Math.round((srcRgba[a0 + 2] + srcRgba[a1 + 2] + srcRgba[a2 + 2] + srcRgba[b0 + 2] + srcRgba[b1 + 2] + srcRgba[b2 + 2] + srcRgba[c0 + 2] + srcRgba[c1 + 2] + srcRgba[c2 + 2]) / 9);
        }
    }

    const out = Buffer.alloc(cw * ch * 4);
    // Span zoomed artwork generously over the whole Power % gauge face centered at world (1552, 344)
    const artW = 524;
    const artH = 524;
    const artX0World = 1552 - Math.round(artW / 2);
    const artY0World = 344 - Math.round(artH / 2);
    const srcSpanX = (s - 1) / artW;
    const srcSpanY = (sh - 1) / artH;
    const rxVig = 124;
    const ryVig = 148;
    const m = buildWingMaskMeta(g);

    // Column-only terms, computed once per column instead of once per pixel (identical values)
    const colTopY = new Float64Array(cw);
    const colIx0 = new Int32Array(cw);
    const colIx1 = new Int32Array(cw);
    const colFx = new Float64Array(cw);
    for (let x = 0; x < cw; x++) {
        const wx = ox + x;
        colTopY[x] = evalWingTopY(g, m, wx);
        const sx = Math.max(0, Math.min(s - 1, (wx - artX0World) * srcSpanX));
        const ix0 = Math.floor(sx);
        colIx0[x] = ix0;
        colIx1[x] = Math.min(s - 1, ix0 + 1);
        colFx[x] = sx - ix0;
    }

    return { g, ox, oy, vx, vy, peakArtAlpha, noVignette, s, sh, blurred, out, artY0World, srcSpanY, rxVig, ryVig, m, colTopY, colIx0, colIx1, colFx, cw, ch, cacheKey };
}

function backdropFillRows(st, y0, y1) {
    const { g, ox, oy, vx, vy, peakArtAlpha, noVignette, s, sh, blurred, out, artY0World, srcSpanY, rxVig, ryVig, m, colTopY, colIx0, colIx1, colFx, cw, ch } = st;
    for (let y = y0; y < y1; y++) {
        const wy = oy + y;
        const rowOut = y * cw;
        const vdy = (y - vy) / ryVig;

        const inYBand = wy >= m.minY && wy <= m.botY;
        const vigRow = !noVignette && vdy * vdy < 1;
        if (!inYBand && !vigRow) continue;
        const botAa = inYBand ? smoothstep(m.botY, m.botY - 3, wy) : 0;
        const innerX = inYBand ? pwl(g.inner, wy) : 9999;
        const outerX = inYBand ? pwl(g.outer, wy) : -1;
        const sy = Math.max(0, Math.min(sh - 1, (wy - artY0World) * srcSpanY));
        const iy0 = Math.floor(sy);
        const iy1 = Math.min(sh - 1, iy0 + 1);
        const fy = sy - iy0;
        const rowA = iy0 * s;
        const rowB = iy1 * s;
        // nothing to draw right of the outer edge unless the vignette reaches there
        const xEnd = vigRow ? cw - 1 : Math.min(cw - 1, Math.floor(outerX - ox) + 1);

        for (let x = 0; x <= xEnd; x++) {
            const wx = ox + x;

            let artR = 0, artG = 0, artB = 0, artA = 0;
            if (inYBand && wx <= outerX) {
                const topY = colTopY[x];
                if (wy >= topY) {
                    const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
                    if (leftMask > 0.005) {
                        const topAa = smoothstep(topY, topY + 3, wy);
                        const rightAa = smoothstep(outerX, outerX - 3, wx);
                        const mask = topAa * botAa * rightAa * leftMask;
                        if (mask > 0.005) {
                            const ix0 = colIx0[x];
                            const ix1 = colIx1[x];
                            const fx = colFx[x];

                            const o00 = (rowA + ix0) * 3;
                            const o10 = (rowA + ix1) * 3;
                            const o01 = (rowB + ix0) * 3;
                            const o11 = (rowB + ix1) * 3;

                            const w00 = (1 - fx) * (1 - fy);
                            const w10 = fx * (1 - fy);
                            const w01 = (1 - fx) * fy;
                            const w11 = fx * fy;

                            artR = blurred[o00] * w00 + blurred[o10] * w10 + blurred[o01] * w01 + blurred[o11] * w11;
                            artG = blurred[o00 + 1] * w00 + blurred[o10 + 1] * w10 + blurred[o01 + 1] * w01 + blurred[o11 + 1] * w11;
                            artB = blurred[o00 + 2] * w00 + blurred[o10 + 2] * w10 + blurred[o01 + 2] * w01 + blurred[o11 + 2] * w11;
                            artA = peakArtAlpha * mask;
                        }
                    }
                }
            }

            // Compact local dark shadow behind foreground cover, title, artist, and bar ONLY (never darkens outer wing edges!)
            let vigFade = 0;
            if (vigRow && wx >= 1276) {
                const vdx = (x - vx) / rxVig;
                const vDist = Math.sqrt(vdx * vdx + vdy * vdy);
                if (vDist < 1) vigFade = smoothstep(1.0, 0.25, vDist);
            }

            if (artA <= 0.5 && vigFade <= 0.005) continue;

            const artDim = 1 - 0.72 * vigFade;
            const dArtA = (artA / 255) * artDim;
            const darkA = 0.46 * vigFade;
            const outA = darkA + dArtA * (1 - darkA);
            if (outA <= 0.002) continue;

            const sr = Math.round((4 * darkA + artR * dArtA * (1 - darkA)) / outA);
            const sg = Math.round((7 * darkA + artG * dArtA * (1 - darkA)) / outA);
            const sb = Math.round((12 * darkA + artB * dArtA * (1 - darkA)) / outA);

            const oo = (rowOut + x) * 4;
            out[oo] = sr;
            out[oo + 1] = sg;
            out[oo + 2] = sb;
            out[oo + 3] = Math.min(255, Math.round(outA * 255));
        }
    }

}

module.exports = {
    MAX_BYTES,
    MAX_SIDE,
    imageSize,
    jpegScaleFor,
    decodeImage,
    shrinkSquare,
    shrinkSquareArea,
    decodeCoverThumb,
    decodeCoverThumbAsync,
    buildStockBackdrop,
};
