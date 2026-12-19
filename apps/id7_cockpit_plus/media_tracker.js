'use strict';
/**
 * media_tracker.js - Live head-unit media metadata, playback position, full-color album art
 * (`HmiMediaState` + `MediaPlayer`), and left-stalk BC button page cycling (`KombiIF` + `Light`).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no native image codecs.
 */

const fs = require('fs');
const { decodeCoverThumb, decodeCoverThumbAsync, MAX_BYTES } = require('./image_decode');
const { foldAscii } = require('./hud_nav_renderer');

const COVER_SIDE = 176;
const META_KEYS = { 3: 'TITLE', 5: 'ARTIST', 7: 'ALBUM', 9: 'ALBUM_ARTIST', 16: 'COVER_FILE', 17: 'COVER_FILE', 18: 'COVER_ART', 32: 'PERFORMER', 40: 'EPISODE', 47: 'SERIES' };
const ITEM_TYPES = { 0: 'UNDEFINED', 1: 'ARTIST', 2: 'ALBUM', 3: 'TITLE', ARTIST: 'ARTIST', ALBUM: 'ALBUM', TITLE: 'TITLE', TRACK: 'TITLE', SONG: 'TITLE', UNDEFINED: 'UNDEFINED' };
const PAGES = ['media', 'trip', 'tpms', 'off'];
const BOLD_OPTS = { font: 'bold' };

function isObj(v) { return Boolean(v && typeof v === 'object' && !Array.isArray(v)); }

function normId(v) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return String(v);
    if (typeof v === 'object') {
        if (typeof v.value === 'number' || typeof v.value === 'string') return String(v.value);
        if (v.high !== undefined || v.low !== undefined) return String(v.high || 0) + ':' + String(v.low || 0);
        try { return JSON.stringify(v); } catch (e) { return ''; }
    }
    return String(v);
}

function sourceLabelForInstance(inst) {
    const s = String(inst || '');
    if (/carplay/i.test(s)) return 'CarPlay';
    if (/androidauto|android|aap|projected/i.test(s)) return 'Android Auto';
    if (/bt|bluetooth|a2dp/i.test(s)) return 'Bluetooth';
    if (/usb|ipod|mtp/i.test(s)) return 'USB';
    if (/music|internal|hdd/i.test(s)) return 'Music';
    if (/online/i.test(s)) return 'Online';
    return 'Media';
}

function discoverMediaPlayerInstances(signalsApi) {
    const list = [];
    if (signalsApi && typeof signalsApi.loadConfig === 'function') {
        try {
            const cfg = signalsApi.loadConfig('de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer');
            const ins = cfg && cfg.instances;
            let raw = [];
            if (Array.isArray(ins)) {
                raw = ins.map((x) => (x && typeof x === 'object' ? (x.name || x.instance || x.id) : x));
            } else if (ins && typeof ins === 'object') {
                raw = Object.keys(ins);
            } else if (typeof ins === 'string' && ins !== '*') {
                raw = [ins];
            }
            for (let i = 0; i < raw.length; i++) {
                const name = typeof raw[i] === 'string' || typeof raw[i] === 'number' ? String(raw[i]).trim() : '';
                if (!name || name === '*') continue;
                if (/overlay|chime|speech|tts|nav/i.test(name)) continue;
                if (list.indexOf(name) < 0) list.push(name);
            }
        } catch (e) { /* fallback below */ }
    }
    if (!list.length) return ['CarPlayMedia'];
    const rank = (x) => {
        if (/carplay/i.test(x)) return 0;
        if (/bt|bluetooth|a2dp/i.test(x)) return 1;
        if (/usb|ipod|mtp/i.test(x)) return 2;
        if (/androidauto|android|aap|projected/i.test(x)) return 3;
        if (/music|internal|hdd/i.test(x)) return 4;
        return 5;
    };
    list.sort((a, b) => rank(a) - rank(b));
    return list.slice(0, 10);
}

function fnv1aHex(buf) {
    if (!buf || !buf.length) return 'empty';
    let h = 2166136261;
    for (let i = 0; i < buf.length; i++) {
        h ^= buf[i];
        h = Math.imul(h, 16777619) >>> 0;
    }
    return 'b:' + buf.length + ':' + h.toString(16);
}

function hasImageMagic(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
    if (buf[0] === 0xff && buf[1] === 0xd8) return true;
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    return false;
}

function isRenderableMediaCp(cp) {
    if (cp >= 0x20 && cp <= 0x7e) return true;
    if (cp === 0x00b0 || cp === 0x00b7 || cp === 0x2014 || cp === 0x2022 || cp === 0x2026) return true;
    if (cp >= 0x3000 && cp <= 0x30ff) return true; // CJK symbols, Hiragana, Katakana
    if (cp >= 0x31f0 && cp <= 0x31ff) return true; // Katakana phonetic extensions
    if (cp >= 0x3400 && cp <= 0x4dbf) return true; // CJK Extension A
    if (cp >= 0x4e00 && cp <= 0x9fff) return true; // CJK Unified Ideographs
    if (cp >= 0xf900 && cp <= 0xfaff) return true; // CJK Compatibility Ideographs
    if (cp >= 0xff00 && cp <= 0xffef) return true; // Halfwidth/Fullwidth forms
    if (cp >= 0xac00 && cp <= 0xd7af) return true; // Hangul syllables
    return false;
}

function isCjkBreakCp(cp) {
    return (cp >= 0x2e80 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0xac00 && cp <= 0xd7af);
}

function cleanMediaText(raw, maxLen) {
    if (typeof raw !== 'string') return '';
    const rawTrim = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rawTrim) return '';
    // Map common punctuation & Latin diacritics while keeping CJK / Japanese / Korean intact
    let mapped = rawTrim
        .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
        .replace(/[\u201C\u201D\u201E]/g, '"')
        .replace(/[\u2012\u2013\u2014\u2212]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[\u00A0\u3000]/g, ' ')
        .replace(/\u00DF/g, 'ss')
        .replace(/\u00C6/g, 'AE')
        .replace(/\u00E6/g, 'ae')
        .replace(/\u00D8/g, 'O')
        .replace(/\u00F8/g, 'o')
        .replace(/\u0141/g, 'L')
        .replace(/\u0142/g, 'l')
        .replace(/\uFF08/g, '(')
        .replace(/\uFF09/g, ')')
        .replace(/\uFF01/g, '!')
        .replace(/\uFF1F/g, '?')
        .replace(/\uFF1A/g, ':')
        .replace(/\uFF5E/g, '~');
    if (typeof mapped.normalize === 'function') {
        // Strip Latin combining diacritics (U+0300..U+036F) then re-compose NFC so Japanese
        // dakuten/handakuten (e.g. 'で', 'が', 'ぱ') and Korean Hangul stay intact!
        mapped = mapped.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
    }
    let kept = '';
    for (const ch of mapped) {
        const cp = ch.codePointAt(0);
        if (isRenderableMediaCp(cp)) {
            kept += ch;
        } else if (cp > 0x7e && cp < 0x0250) {
            // Remaining Latin-extended glyph: run through ASCII folder if transliterable
            const asc = foldAscii(ch);
            if (asc) kept += asc;
        }
    }
    kept = kept.replace(/\s+/g, ' ').trim();
    if (!kept) return rawTrim.length > 0 ? '[Track]' : '';
    const lim = maxLen || 160;
    return kept.length > lim ? (kept.slice(0, lim - 3).trim() + '...') : kept;
}

/** Which delivery path a cover came from: CarPlay/AA MediaPlayer metadata, the HMI cover file, or HMI bytes. */
function coverChannel(hintKey) {
    const k = String(hintKey || '');
    if (k.indexOf('mp:') === 0) return 'mp';
    if (k.indexOf('file:') === 0) return 'file';
    return 'hmi';
}

function extractMetaValue(v, depth) {
    if (typeof v === 'string') return v.replace(/\0/g, '').trim();
    if (!isObj(v) || depth > 3) return '';
    // raw bytes (an inline cover) hold no text: Object.keys() would list every byte index (350k for a 350 KB JPEG)
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return '';
    if (typeof v.stringValue === 'string') return v.stringValue.replace(/\0/g, '').trim();
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
        const s = extractMetaValue(v[keys[i]], depth + 1);
        if (s) return s;
    }
    return '';
}

function isNoSourcePlaceholder(s) {
    if (!s || typeof s !== 'string') return false;
    return /^(no active entertainment source|no entertainment source|no media( playing| source)?|no device connected|no source|entertainment|无启动的娱乐源|无可用娱乐源|未连接设备|未播放媒体|無啟動的娛樂源|無可用娛樂源)$/i.test(s.trim());
}

function parseMediaPlayerMetadata(meta) {
    const list = Array.isArray(meta) ? meta : (isObj(meta) && Array.isArray(meta.metadata) ? meta.metadata : null);
    if (list) {
        const map = {};
        let coverFile = '';
        let coverBytes = null;
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!isObj(e) || e.key === undefined) continue;
            let k = e.key;
            if (isObj(k)) k = k.name !== undefined ? k.name : k.value;
            k = typeof k === 'number' ? META_KEYS[k] : String(k).toUpperCase();
            if (k && /COVER|ARTWORK|THUMB|IMAGE/i.test(k)) {
                const rawBytes = toBytesBuffer(e.value) ||
                    (isObj(e.value) ? toBytesBuffer(e.value.byteBufferValue || e.value.binaryValue || e.value.bytes || e.value.data) : null);
                if (rawBytes && hasImageMagic(rawBytes) && !coverBytes) coverBytes = rawBytes;
                const valStr = extractMetaValue(e.value, 0);
                if (valStr && !coverFile) coverFile = valStr.replace(/\0/g, '').trim();
                continue;
            }
            const val = extractMetaValue(e.value, 0);
            if (k && val && !map[k]) map[k] = val;
        }
        const title = cleanMediaText(map.TITLE || map.EPISODE || '', 160);
        const artist = cleanMediaText(map.ARTIST || map.SERIES || map.ALBUM_ARTIST || map.PERFORMER || '', 80);
        const album = cleanMediaText(map.ALBUM || '', 80);
        if (!title && !artist) return null;
        if (!artist && isNoSourcePlaceholder(title)) return null;
        return { title: title || artist, artist: title ? artist : album, album, coverFile, coverBytes, explicitTitle: Boolean(title) };
    }
    if (!isObj(meta)) return null;
    const t = cleanMediaText(meta.title || meta.track || meta.episode || '', 160);
    const a = cleanMediaText(meta.artist || meta.series || meta.performer || '', 80);
    if (!t && !a) return null;
    if (!a && isNoSourcePlaceholder(t)) return null;
    return { title: t || a, artist: t ? a : '', album: cleanMediaText(meta.album || '', 80), coverFile: '', coverBytes: null, explicitTitle: Boolean(t) };
}

function parseHmiPlayerMetadata(v) {
    if (!isObj(v)) return null;
    const rawLine = (s) => (typeof s === 'string' ? s.replace(/[\0\r]+/g, '').trim() : '');
    const l1 = rawLine(v.firstLineText);
    const l2 = rawLine(v.secondLineText);
    const l3Raw = typeof v.threeRowText === 'string' ? v.threeRowText.replace(/\0/g, '').trim() : '';
    const t1 = ITEM_TYPES[v.firstLineType] || '';
    const t2 = ITEM_TYPES[v.secondLineType] || '';
    const uiType = v.uiType;
    const isThreeRow = uiType === 2 || uiType === 'THREE_ROWS_TEXT' || l3Raw.length > 0;
    const trackId = typeof v.trackId === 'number' && isFinite(v.trackId) ? v.trackId : null;
    const l3Parts = l3Raw ? l3Raw.split(/\n+/).map((s) => s.trim()).filter(Boolean) : [];
    const shape = (t1 || String(v.firstLineType !== undefined ? v.firstLineType : '?')) + '/' +
        (t2 || String(v.secondLineType !== undefined ? v.secondLineType : '?')) +
        (l3Raw ? ('/3R(' + l3Parts.length + ')') : '');

    if ((!l1 || isNoSourcePlaceholder(l1)) && (!l2 || isNoSourcePlaceholder(l2)) && (!l3Parts.length || l3Parts.every(isNoSourcePlaceholder))) {
        return { empty: true, trackId, shape };
    }

    // Extract any unique line inside threeRowText (Podcast sends Show/Date in l1/l2 + Episode in l3;
    // Android Auto / BT often sends Title/Artist in l1/l2 + Album in l3).
    const l3Unique = [];
    for (let i = 0; i < l3Parts.length; i++) {
        const s = l3Parts[i];
        if (s !== l1 && s !== l2 && l3Unique.indexOf(s) < 0) l3Unique.push(s);
    }

    const l1l2AreMetaOnly = (t1 === 'ARTIST' && t2 === 'ALBUM') ||
        (t1 === 'ALBUM' && t2 === 'ARTIST') ||
        (t1 === 'ARTIST' && !l2) ||
        (t1 === 'ALBUM' && !l2);

    let rawTitle = '';
    let explicitTitle = false;
    if (t1 === 'TITLE' && l1) {
        rawTitle = l1;
        explicitTitle = true;
    } else if (t2 === 'TITLE' && l2) {
        rawTitle = l2;
        explicitTitle = true;
    } else if (l1l2AreMetaOnly && l3Unique.length > 0) {
        rawTitle = l3Unique[0];
        explicitTitle = true;
    } else if (l1 && t1 !== 'ARTIST' && t1 !== 'ALBUM') {
        rawTitle = l1;
        explicitTitle = Boolean(l3Unique.length > 0);
    } else if (l3Unique.length > 0) {
        rawTitle = l3Unique[0];
        explicitTitle = true;
    } else if (isThreeRow && l3Parts.length > 0) {
        rawTitle = l3Parts[l3Parts.length - 1];
        explicitTitle = Boolean(rawTitle);
    } else {
        rawTitle = l1 || l2 || '';
        explicitTitle = false;
    }

    // Choose artist / show name (never concatenate album/date onto artist like "Artist - Album")
    let rawArtist = '';
    if (t1 === 'ARTIST' && l1 && l1 !== rawTitle) rawArtist = l1;
    else if (t2 === 'ARTIST' && l2 && l2 !== rawTitle) rawArtist = l2;
    else if (l1 && l1 !== rawTitle && t1 !== 'ALBUM') rawArtist = l1;
    else if (l2 && l2 !== rawTitle && t2 !== 'ALBUM') rawArtist = l2;
    else if (l1 && l1 !== rawTitle) rawArtist = l1;
    else if (l2 && l2 !== rawTitle) rawArtist = l2;

    let rawAlbum = (t1 === 'ALBUM' && l1) ? l1 : ((t2 === 'ALBUM' && l2) ? l2 : '');
    if (!rawAlbum && l3Unique.length > 0) {
        for (let i = 0; i < l3Unique.length; i++) {
            const cand = l3Unique[i];
            if (cand && cand !== rawTitle && cand !== rawArtist && !isNoSourcePlaceholder(cand)) {
                rawAlbum = cand;
                break;
            }
        }
    }
    const title = cleanMediaText(rawTitle, 160);
    const artist = cleanMediaText(rawArtist, 80);
    const album = cleanMediaText(rawAlbum, 80);

    if (!title && !artist) return { empty: true, trackId, shape };
    return {
        empty: false,
        title: title || artist,
        artist: title ? artist : album,
        album,
        explicitTitle,
        firstType: t1,
        secondType: t2,
        trackId,
        shape,
    };
}

/**
 * Resize long titles (Latin & CJK) down across `sizes` until `minSize`; if still wider than `maxW`,
 * split cleanly between words (Latin) or characters (CJK) and paginate across segments over time.
 */
function paginateTitle(cv, title, maxW, sizes, minSize, elapsedMs) {
    const szList = Array.isArray(sizes) && sizes.length ? sizes : [30, 27, 24, 22];
    const minSz = minSize || szList[szList.length - 1] || 22;
    const clean = cleanMediaText(String(title || ''), 220);
    if (!clean) return { text: '', size: szList[0], page: 0, pages: 1 };

    for (let i = 0; i < szList.length; i++) {
        const sz = szList[i];
        if (cv.textWidth(clean, sz, BOLD_OPTS) <= maxW) {
            return { text: clean, size: sz, page: 0, pages: 1 };
        }
    }

    // Tokenize into words (Latin runs) & single characters (CJK) so CJK wraps without inserting extra spaces
    const tokens = [];
    let curWord = '';
    let pendingSpace = false;
    for (const ch of clean) {
        if (/\s/.test(ch)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            if (tokens.length > 0) pendingSpace = true;
            continue;
        }
        const cp = ch.codePointAt(0);
        if (isCjkBreakCp(cp)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            tokens.push({ str: ch, spaceBefore: pendingSpace });
            pendingSpace = false;
        } else {
            curWord += ch;
        }
    }
    if (curWord) tokens.push({ str: curWord, spaceBefore: pendingSpace });

    const segs = [];
    const contW = cv.textWidth('..', minSz, BOLD_OPTS);
    let idx = 0;

    while (idx < tokens.length && segs.length < 6) {
        const firstTok = tokens[idx++];
        let line = firstTok.str;
        if (cv.textWidth(line, minSz, BOLD_OPTS) > maxW - contW && line.length > 3) {
            // Very long single non-CJK token without spaces: slice cleanly to fit
            let part = line;
            while (part.length > 3 && cv.textWidth(part + '..', minSz, BOLD_OPTS) > maxW) {
                part = part.slice(0, -1);
            }
            const rest = line.slice(part.length);
            if (rest) tokens.splice(idx, 0, { str: rest, spaceBefore: false });
            segs.push({ text: part, truncated: idx < tokens.length });
            continue;
        }
        while (idx < tokens.length) {
            const nxt = tokens[idx];
            const cand = line + (nxt.spaceBefore ? ' ' : '') + nxt.str;
            const isFinal = (idx === tokens.length - 1);
            const limitW = isFinal ? maxW : (maxW - contW);
            if (cv.textWidth(cand, minSz, BOLD_OPTS) <= limitW) {
                line = cand;
                idx++;
            } else {
                break;
            }
        }
        segs.push({ text: line, truncated: idx < tokens.length });
    }

    if (segs.length <= 1) {
        return { text: (segs[0] && segs[0].text) || clean, size: minSz, page: 0, pages: 1 };
    }

    const formatted = [];
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        formatted.push(s.truncated ? (s.text + (i === segs.length - 1 && segs.length === 6 ? '...' : '..')) : s.text);
    }

    const FIRST_HOLD_MS = 3500;
    const NEXT_HOLD_MS = 2800;
    const totalCycle = FIRST_HOLD_MS + (formatted.length - 1) * NEXT_HOLD_MS;
    const tIn = Math.max(0, typeof elapsedMs === 'number' && isFinite(elapsedMs) ? elapsedMs : 0) % totalCycle;
    const page = tIn < FIRST_HOLD_MS ? 0 : (1 + Math.floor((tIn - FIRST_HOLD_MS) / NEXT_HOLD_MS));
    const safePage = Math.max(0, Math.min(formatted.length - 1, page));
    return { text: formatted[safePage], size: minSz, page: safePage, pages: formatted.length };
}

/**
 * Smooth back-and-forth horizontal marquee for long titles and lyrics:
 * fits cleanly inside `maxW` across `sizes` if possible; otherwise slides smoothly
 * from start -> end -> start with ease-in-out pauses at both ends.
 */
const MARQUEE_EARLY_PASSES = 2;
const MARQUEE_IDLE_MS = 20000;

/** The longest start of text that fits maxW at size with '...' after it. */
function ellipsizeToWidth(cv, text, maxW, size) {
    const chars = Array.from(text);
    const dots = '...';
    let lo = 0, hi = chars.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cv.textWidth(chars.slice(0, mid).join('').replace(/\s+$/, '') + dots, size, BOLD_OPTS) <= maxW) lo = mid;
        else hi = mid - 1;
    }
    const out = chars.slice(0, lo).join('').replace(/\s+$/, '') + dots;
    return { text: out, textW: cv.textWidth(out, size, BOLD_OPTS) };
}

/**
 * opts.noScroll: never scroll; a title too wide at minSize ends in '...' (used for lyric lines, which change every
 * few seconds: scrolling them kept a 15 Hz repaint and upload going for the whole song next to CarPlay's audio).
 */
function computeTitleMarquee(cv, title, maxW, sizes, minSize, elapsedMs, opts) {
    const szList = Array.isArray(sizes) && sizes.length ? sizes : [38, 35, 32];
    const minSz = minSize || szList[szList.length - 1] || 32;
    const clean = cleanMediaText(String(title || ''), 220);
    if (!clean) return { text: '', size: szList[0], scrolling: false, offsetPx: 0, overflow: 0, textW: 0 };

    for (let i = 0; i < szList.length; i++) {
        const sz = szList[i];
        const w = cv.textWidth(clean, sz, BOLD_OPTS);
        if (w <= maxW) {
            return { text: clean, size: sz, scrolling: false, offsetPx: 0, overflow: 0, textW: w };
        }
    }

    const textW = cv.textWidth(clean, minSz, BOLD_OPTS);
    const overflow = Math.max(0, Math.ceil(textW - maxW));
    if (overflow <= 2) {
        return { text: clean, size: minSz, scrolling: false, offsetPx: 0, overflow: 0, textW };
    }
    if (opts && opts.noScroll) {
        const el = ellipsizeToWidth(cv, clean, maxW, minSz);
        return { text: el.text, size: minSz, scrolling: false, offsetPx: 0, overflow: 0, textW: el.textW, ellipsized: true };
    }

    const START_HOLD_MS = 750;
    const END_HOLD_MS = 950;
    const fwdMs = Math.max(900, Math.round((overflow / 75) * 1000));
    const backMs = Math.max(700, Math.round((overflow / 95) * 1000));
    const totalCycle = START_HOLD_MS + fwdMs + END_HOLD_MS + backMs;
    const elapsed = Math.max(0, typeof elapsedMs === 'number' && isFinite(elapsedMs) ? elapsedMs : 0);
    // Scroll MARQUEE_EARLY_PASSES times after the title (or lyric line) changes, then once every
    // MARQUEE_IDLE_MS: a ~15 Hz repaint for a whole track cost ~1 MB/s of the cluster upload budget
    // and steady CPU next to CarPlay. While idle the title rests at its start and nothing repaints.
    let tIn;
    if (elapsed < MARQUEE_EARLY_PASSES * totalCycle) {
        tIn = elapsed % totalCycle;
    } else {
        const tLate = (elapsed - MARQUEE_EARLY_PASSES * totalCycle) % (MARQUEE_IDLE_MS + totalCycle);
        if (tLate < MARQUEE_IDLE_MS) {
            return { text: clean, size: minSz, scrolling: false, offsetPx: 0, overflow, textW, resting: true };
        }
        tIn = tLate - MARQUEE_IDLE_MS;
    }

    let rawOff = 0;
    if (tIn < START_HOLD_MS) {
        rawOff = 0;
    } else if (tIn < START_HOLD_MS + fwdMs) {
        const p = (tIn - START_HOLD_MS) / fwdMs;
        rawOff = overflow * (0.5 - 0.5 * Math.cos(Math.PI * p));
    } else if (tIn < START_HOLD_MS + fwdMs + END_HOLD_MS) {
        rawOff = overflow;
    } else {
        const p = (tIn - START_HOLD_MS - fwdMs - END_HOLD_MS) / backMs;
        rawOff = overflow * (0.5 + 0.5 * Math.cos(Math.PI * p));
    }
    const offsetPx = Math.max(0, Math.min(overflow, Math.round(rawOff)));
    return { text: clean, size: minSz, scrolling: true, offsetPx, overflow, textW };
}

function parseTimeStruct(v) {
    if (!isObj(v)) return null;
    if (v.hasProgress === false) return null;
    const e = Number(v.elapsed);
    const t = Number(v.total);
    if (!isFinite(e) || !isFinite(t) || !(t > 0) || e < 0) return null;
    if (t >= 0xFFFFFFF0 || e >= 0xFFFFFFF0) return null;
    const scale = (t > 21600 || e > 21600) ? 1000 : 1;
    const totalSec = t / scale;
    const elapsedSec = e / scale;
    if (totalSec <= 0 || totalSec > 6 * 3600 || elapsedSec > totalSec + 2) return null;
    return {
        elapsedSec: Math.min(totalSec, Math.max(0, elapsedSec)),
        totalSec,
    };
}

function toBytesBuffer(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw)) return raw;
    if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (typeof ArrayBuffer !== 'undefined') {
        if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        if (raw instanceof ArrayBuffer) return Buffer.from(raw);
    }
    if (Array.isArray(raw) && raw.length > 0) return Buffer.from(raw);
    if (typeof raw === 'string' && raw.length > 64) {
        const s = raw.trim();
        if (/^(?:\/9j\/|iVBOR)/.test(s)) {
            try { return Buffer.from(s, 'base64'); } catch (e) { return null; }
        }
        return null;
    }
    if (isObj(raw)) {
        if (raw.type === 'Buffer' && Array.isArray(raw.data) && raw.data.length > 0) return Buffer.from(raw.data);
        const nested = raw.data || raw.bytes || raw.byteBufferValue || raw.binaryValue;
        if (nested && nested !== raw) return toBytesBuffer(nested);
    }
    return null;
}

let cachedDemoCover = null;
function getDemoCover() {
    if (cachedDemoCover) return cachedDemoCover;
    const n = COVER_SIDE;
    const d = Buffer.allocUnsafe(n * n * 4);
    for (let y = 0; y < n; y++) {
        const fy = y / (n - 1);
        for (let x = 0; x < n; x++) {
            const fx = x / (n - 1);
            const dx = fx - 0.5, dy = fy - 0.44;
            const dist = Math.sqrt(dx * dx + dy * dy);
            let r = Math.round(18 + 42 * (1 - fy) + 60 * fx);
            let g = Math.round(52 + 115 * (1 - dist * 1.4));
            let b = Math.round(118 + 125 * (1 - fy * 0.6));
            if (dist < 0.23) {
                r = 235; g = 188; b = 96;
            } else if (fy > 0.68 && ((y % 5) === 0)) {
                r = Math.round(r * 0.55); g = Math.round(g * 0.7); b = Math.min(255, Math.round(b * 1.15));
            }
            const o = (y * n + x) * 4;
            d[o] = Math.max(0, Math.min(255, r));
            d[o + 1] = Math.max(0, Math.min(255, g));
            d[o + 2] = Math.max(0, Math.min(255, b));
            d[o + 3] = 255;
        }
    }
    cachedDemoCover = { w: n, h: n, d, accent: [56, 178, 246], id: 'demo' };
    return cachedDemoCover;
}

class MediaTracker {
    constructor(opts) {
        const o = opts || {};
        this.hmiMeta = null;
        this._hmiMetaAt = 0;
        this.hmiMainThird = '';
        this.hmiMain = null;
        this._hmiMainAt = 0;
        this.mpMeta = null;
        this.mpPlaying = false;
        this.mpUpdatedAt = 0;
        this._mpInstances = Object.create(null);
        this._mpSubs = [];
        this._activeMpInst = '';
        this.time = null; // { elapsedSec, totalSec, atMs }
        this.playing = false;
        this.source = '';
        this.trackKey = '';
        this.trackSinceMs = 0;
        this.titleKey = '';
        this.titleSinceMs = 0;
        this._lastHmiProg = null;
        this._hmiProgAdvAt = 0;
        this._hmiProgAdvCount = 0;
        this._mpTimeAdvCount = 0;
        this._hmiProgStallSince = 0;
        this.cover = null; // { w, h, d, accent, id }
        this.coverRev = 0;
        this.coverCache = []; // [{ key, cover }] (keyed strictly by image byte FNV-1a hash!)
        this._coverUpdatedAt = 0;
        this._coverClearAt = 0;
        this._coverPending = true;
        this._lastTrackChangeAt = 0;
        this._lastEmptyCoverAt = 0;
        this._hmiEmptySince = 0;
        this._hmiEmptyTimer = null;
        this._everActive = false;
        this._chunkState = null; // { id, totalSize, buf, written }
        this._decodeTimer = null;
        this._coverRefetchTimer = null;
        this._coverRefetchTimer2 = null;
        this._coverRefetchTimer3 = null;
        this._coverFileRetryTimer = null;
        this._hmiEmptyRefetchTimer = null;
        this._decodeSeq = 0;
        this._decodeJob = null;
        this._decodeKey = '';
        this._decodeSrc = '';
        this._coverFileSeq = 0;
        this._hmiSub = null;
        this._mpSub = null;

        // Right-wing BC page cycling state (checkbox-driven; isolated per-channel stalk tracking)
        this.bcStep = 0;
        this.pageIndex = 0;
        this.bcClicks = 0;
        this.lastBcAt = 0;
        this.lastBcSource = '';
        this.onBcClick = typeof o.onBcClick === 'function' ? o.onBcClick : null;
        this.onMediaChange = typeof o.onMediaChange === 'function' ? o.onMediaChange : null;
        this._kombiSelBase = null;
        this._kombiBcBase = null;
        this._kombiBcSeen = false;
        this._stalkRest = null;
        this._stalkChannels = Object.create(null);
        this._lastTurnSignalAt = 0;
        this.rawStalk = null;
        this.rawKombiSel = null;

        this._subs = [];
        this._stopped = false;
    }

    _notifyMediaChange(reason) {
        if (typeof this.onMediaChange === 'function') {
            try { this.onMediaChange(reason || 'meta'); } catch (e) { /* ignore listener errors */ }
        }
    }

    /** The cached cover for key, moved to the front (most recently shown); null if not cached. */
    _cacheGet(key) {
        for (let i = 0; i < this.coverCache.length; i++) {
            if (this.coverCache[i].key === key) {
                const e = this.coverCache[i];
                if (i > 0) {
                    this.coverCache.splice(i, 1);
                    this.coverCache.unshift(e);
                    this._trimBackdrops(e.cover);
                }
                return e.cover;
            }
        }
        return null;
    }

    _cachePut(key, cover) {
        this.coverCache.unshift({ key, cover });
        if (this.coverCache.length > 8) this.coverCache.length = 8;
        this._trimBackdrops(this.cover);
    }

    _trimBackdrops(keep) {
        // the 1.1 MB wing backdrop built for a cover stays only with the two most recently shown covers (176 px thumbs stay)
        for (let i = 2; i < this.coverCache.length; i++) {
            const c = this.coverCache[i].cover;
            if (c && c._backdrop && c !== this.cover && c !== keep) {
                c._backdrop = null;
                c._backdropKey = '';
            }
        }
    }

    _cancelCoverTimers() {
        if (this._coverRefetchTimer) {
            clearTimeout(this._coverRefetchTimer);
            this._coverRefetchTimer = null;
        }
        if (this._coverRefetchTimer2) {
            clearTimeout(this._coverRefetchTimer2);
            this._coverRefetchTimer2 = null;
        }
        if (this._coverRefetchTimer3) {
            clearTimeout(this._coverRefetchTimer3);
            this._coverRefetchTimer3 = null;
        }
        if (this._coverFileRetryTimer) {
            clearTimeout(this._coverFileRetryTimer);
            this._coverFileRetryTimer = null;
        }
        if (this._hmiEmptyRefetchTimer) {
            clearTimeout(this._hmiEmptyRefetchTimer);
            this._hmiEmptyRefetchTimer = null;
        }
    }

    _getMpSlot(instName) {
        const inst = instName || 'CarPlayMedia';
        let slot = this._mpInstances[inst];
        if (!slot) {
            slot = {
                inst,
                source: sourceLabelForInstance(inst),
                meta: null,
                metaAt: 0,
                time: null,
                timeAt: 0,
                playing: null,
                stateAt: 0,
                updatedAt: 0,
            };
            this._mpInstances[inst] = slot;
        }
        return slot;
    }

    _pickActiveMp() {
        const keys = Object.keys(this._mpInstances);
        let best = null;
        for (let i = 0; i < keys.length; i++) {
            const e = this._mpInstances[keys[i]];
            if (!e) continue;
            if (!e.meta && !e.time && e.playing === null) continue;
            if (e.playing !== true && e.meta && /^(Android Auto|Apple CarPlay)$/i.test(e.meta.title) && !e.meta.artist) continue;
            if (!best) {
                best = e;
                continue;
            }
            const ePlay = e.playing === true ? 1 : 0;
            const bPlay = best.playing === true ? 1 : 0;
            if (ePlay !== bPlay) {
                if (ePlay > bPlay) best = e;
                continue;
            }
            const eHasMeta = e.meta && e.meta.title ? 1 : 0;
            const bHasMeta = best.meta && best.meta.title ? 1 : 0;
            if (eHasMeta !== bHasMeta && !(ePlay && e.time && !best.time)) {
                if (eHasMeta > bHasMeta) best = e;
                continue;
            }
            if (e.updatedAt !== best.updatedAt) {
                if (e.updatedAt > best.updatedAt) best = e;
                continue;
            }
            if (e.inst === 'CarPlayMedia' && best.inst !== 'CarPlayMedia') best = e;
        }
        return best;
    }

    _markTrackChanged() {
        const wallNow = Date.now();
        const coverJustArrived = Boolean(
            this.cover &&
            this._coverUpdatedAt > 0 &&
            (wallNow - this._coverUpdatedAt) <= 1200 &&
            this._coverUpdatedAt >= this._lastTrackChangeAt
        );
        this._lastTrackChangeAt = wallNow;
        this._coverPending = !coverJustArrived;
        if (this._coverPending && this.cover && this._lastEmptyCoverAt > 0 &&
            (wallNow - this._lastEmptyCoverAt) <= 1500 &&
            this._coverUpdatedAt < this._lastEmptyCoverAt && !this._coverClearAt) {
            this._coverClearAt = wallNow + 5000;
        }
    }

    _applyCoverBytes(_hintKey, buf, syncDecode) {
        if (!buf || buf.length < 16 || buf.length > MAX_BYTES || !hasImageMagic(buf)) return false;
        // Key by FNV-1a byte hash + length so Int64 coverArtId objects or reused IDs NEVER collide!
        const key = fnv1aHex(buf);
        this._coverClearAt = 0;
        this._coverPending = false;
        this._cancelCoverTimers();
        this._coverUpdatedAt = Date.now();
        const src = coverChannel(_hintKey);
        const cached = this._cacheGet(key);
        if (cached) {
            // the same source moved on to a cover we already have: its decode still queued or running for the
            // previous delivery must not replace it. A pending decode from the other source is left to finish.
            if (this._decodeSrc === src && (this._decodeTimer || this._decodeJob)) {
                this._decodeSeq++;
                this._decodeKey = '';
                if (this._decodeTimer) {
                    clearTimeout(this._decodeTimer);
                    this._decodeTimer = null;
                }
                if (this._decodeJob) {
                    this._decodeJob.cancel();
                    this._decodeJob = null;
                }
            }
            const changed = this.cover !== cached;
            this.cover = cached;
            if (changed) {
                this.coverRev++;
                this._notifyMediaChange('cover');
            }
            return true;
        }
        // the same bytes again while their decode is still queued or running (poll, repeated notification): keep it
        if (!syncDecode && key === this._decodeKey && (this._decodeTimer || this._decodeJob)) return true;
        const seq = ++this._decodeSeq;
        this._decodeKey = syncDecode ? '' : key;
        this._decodeSrc = src;
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        if (this._decodeJob) {
            this._decodeJob.cancel();
            this._decodeJob = null;
        }
        const applyThumb = (thumb) => {
            if (this._stopped || seq !== this._decodeSeq) return false;
            if (!thumb) return false;
            thumb.id = key;
            this._cachePut(key, thumb);
            this.cover = thumb;
            this.coverRev++;
            this._coverClearAt = 0;
            this._coverPending = false;
            this._coverUpdatedAt = Date.now();
            this._notifyMediaChange('cover');
            return true;
        };
        if (syncDecode) {
            if (this._stopped) return false;
            return applyThumb(decodeCoverThumb(buf, COVER_SIDE));
        }
        // 60 ms debounce (chunk bursts, repeated notifications), then decode in event-loop slices
        const runDecode = () => {
            this._decodeTimer = null;
            if (this._stopped || seq !== this._decodeSeq) return;
            this._decodeJob = decodeCoverThumbAsync(buf, COVER_SIDE, (thumb) => {
                this._decodeJob = null;
                this._decodeKey = '';
                applyThumb(thumb);
            });
        };
        this._decodeTimer = setTimeout(runDecode, 60);
        if (this._decodeTimer && typeof this._decodeTimer.unref === 'function') this._decodeTimer.unref();
        return true;
    }

    _scheduleCoverRefetch() {
        if (this._stopped) return;
        if (this._coverRefetchTimer) {
            clearTimeout(this._coverRefetchTimer);
            this._coverRefetchTimer = null;
        }
        if (this._coverRefetchTimer2) {
            clearTimeout(this._coverRefetchTimer2);
            this._coverRefetchTimer2 = null;
        }
        if (this._coverRefetchTimer3) {
            clearTimeout(this._coverRefetchTimer3);
            this._coverRefetchTimer3 = null;
        }
        const changedAt = Date.now();
        this._coverRefetchTimer = setTimeout(() => {
            this._coverRefetchTimer = null;
            if (this._stopped) return;
            if ((this._coverPending || !this.cover) && (!this.cover || this._coverUpdatedAt < changedAt)) {
                this._queryCoverArtNow();
            }
        }, 450);
        if (this._coverRefetchTimer && typeof this._coverRefetchTimer.unref === 'function') {
            this._coverRefetchTimer.unref();
        }
        // Second stage for slower Bluetooth AVRCP BIP / USB / Android Auto album-art transfers
        this._coverRefetchTimer2 = setTimeout(() => {
            this._coverRefetchTimer2 = null;
            if (this._stopped) return;
            if ((this._coverPending || !this.cover) && (!this.cover || this._coverUpdatedAt < changedAt)) {
                this._queryCoverArtNow();
            }
        }, 1800);
        if (this._coverRefetchTimer2 && typeof this._coverRefetchTimer2.unref === 'function') {
            this._coverRefetchTimer2.unref();
        }
        // Third stage for slow Bluetooth AVRCP BIP / Android Auto cover deliveries (2-3s)
        this._coverRefetchTimer3 = setTimeout(() => {
            this._coverRefetchTimer3 = null;
            if (this._stopped) return;
            if ((this._coverPending || !this.cover) && (!this.cover || this._coverUpdatedAt < changedAt)) {
                this._queryCoverArtNow();
            }
        }, 3200);
        if (this._coverRefetchTimer3 && typeof this._coverRefetchTimer3.unref === 'function') {
            this._coverRefetchTimer3.unref();
        }
    }

    _queryCoverArtNow() {
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            px.getValue('coverArt', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiCoverArt(v, false, true);
            }).catch(() => {});
        }
    }

    refresh() {
        if (this._stopped) return;
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            px.getValue('playerMetadata', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiMetadata(v, Date.now());
            }).catch(() => {});
            px.getValue('mainMenuMetadata', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiMainMenuMetadata(v);
            }).catch(() => {});
            px.getValue('coverArt', 2500).then((v) => {
                if (!this._stopped && v) this.feedHmiCoverArt(v, false, true);
            }).catch(() => {});
        }
        const mpList = this._mpSubs.length
            ? this._mpSubs
            : (this._mpSub ? [{ inst: 'CarPlayMedia', sub: this._mpSub }] : []);
        for (let i = 0; i < mpList.length; i++) {
            const entry = mpList[i];
            const mpx = entry && entry.sub && entry.sub.proxy;
            if (!mpx || typeof mpx.getValue !== 'function') continue;
            const inst = entry.inst;
            mpx.getValue('currentItemMetadata', 2500).then((v) => {
                if (!this._stopped && v) this.feedMediaPlayerMetadata(v, Date.now(), inst);
            }).catch(() => {});
            mpx.getValue('currentItemTime', 2500).then((v) => {
                if (!this._stopped && v) this.feedMediaPlayerTime(v, Date.now(), inst);
            }).catch(() => {});
            mpx.getValue('playerState', 2500).then((v) => {
                if (!this._stopped && v !== undefined && v !== null) this.feedMediaPlayerState(v, Date.now(), inst);
            }).catch(() => {});
        }
    }

    _loadCoverFile(rawPath, allowRetry) {
        const filePath = typeof rawPath === 'string' ? rawPath.replace(/^file:\/\/(?:localhost)?/i, '').trim() : '';
        if (!filePath || filePath.length > 360 || filePath.indexOf('..') >= 0) return;
        const fseq = ++this._coverFileSeq;
        if (this._coverFileRetryTimer) {
            clearTimeout(this._coverFileRetryTimer);
            this._coverFileRetryTimer = null;
        }
        const onFail = () => {
            if (!allowRetry || this._stopped || fseq !== this._coverFileSeq) return;
            this._scheduleCoverRefetch();
            this._coverFileRetryTimer = setTimeout(() => {
                this._coverFileRetryTimer = null;
                if (!this._stopped && fseq === this._coverFileSeq) {
                    this._loadCoverFile(filePath, false);
                }
            }, 700);
            if (this._coverFileRetryTimer && typeof this._coverFileRetryTimer.unref === 'function') {
                this._coverFileRetryTimer.unref();
            }
        };
        const tryReadPath = (candidate, canDecodeFallback) => {
            fs.stat(candidate, (err, st) => {
                if (err || !st || !st.isFile() || st.size <= 0 || st.size > MAX_BYTES || fseq !== this._coverFileSeq || this._stopped) {
                    if (canDecodeFallback && candidate.indexOf('%') >= 0) {
                        let decoded = '';
                        try { decoded = decodeURIComponent(candidate); } catch (e) { decoded = ''; }
                        if (decoded && decoded !== candidate && decoded.indexOf('..') < 0) {
                            tryReadPath(decoded, false);
                            return;
                        }
                    }
                    onFail();
                    return;
                }
                fs.readFile(candidate, (err2, buf) => {
                    if (err2 || !buf || fseq !== this._coverFileSeq || this._stopped) {
                        onFail();
                        return;
                    }
                    const ok = this._applyCoverBytes('file:' + candidate, buf, true);
                    if (!ok) onFail();
                });
            });
        };
        tryReadPath(filePath, true);
    }

    _clearDisconnectedMedia(now) {
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        const emptySince = this._hmiEmptySince || now;
        const keys = Object.keys(this._mpInstances);
        let anyActiveMp = false;
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot) continue;
            if (slot.playing === true || (slot.meta && slot.metaAt > emptySince)) {
                anyActiveMp = true;
            }
        }
        this.hmiMeta = null;
        this._hmiEmptySince = 0;
        if (anyActiveMp) return;

        this.hmiMain = null;
        this.hmiMainThird = '';
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot) continue;
            if (slot.playing !== true) {
                slot.meta = null;
                slot.time = null;
            }
        }
        this.mpMeta = null;
        this.mpPlaying = false;
        this._activeMpInst = '';
        this.time = null;
        this._lastHmiProg = null;
        this._hmiProgAdvCount = 0;
        this._mpTimeAdvCount = 0;
        this._hmiProgStallSince = 0;
        this.playing = false;
        this._coverClearAt = 0;
        this._cancelCoverTimers();
        if (this.cover) {
            this.cover = null;
            this._coverUpdatedAt = 0;
            this.coverRev++;
        }
        this._notifyMediaChange('disconnect');
    }

    feedHmiMainMenuMetadata(v) {
        if (!isObj(v)) return;
        const l1 = typeof v.firstLineText === 'string' ? v.firstLineText.replace(/\0/g, '').trim() : '';
        const l2 = typeof v.secondLineText === 'string' ? v.secondLineText.replace(/\0/g, '').trim() : '';
        const l3 = typeof v.thirdLineText === 'string' ? v.thirdLineText.replace(/\0/g, '').trim() : '';
        const prevThird = this.hmiMainThird;
        const prevMainSig = this.hmiMain ? (this.hmiMain.l1 + '|' + this.hmiMain.l2 + '|' + this.hmiMain.l3) : '';
        this.hmiMain = (l1 || l2 || l3) ? {
            l1: cleanMediaText(l1, 160),
            l2: cleanMediaText(l2, 80),
            l3: cleanMediaText(l3, 160),
        } : null;
        if (this.hmiMain) this._everActive = true;
        if (l3 && l3 !== l1 && l3 !== l2) {
            this.hmiMainThird = cleanMediaText(l3, 160);
        } else if (!l3) {
            this.hmiMainThird = '';
        }
        const nextMainSig = this.hmiMain ? (this.hmiMain.l1 + '|' + this.hmiMain.l2 + '|' + this.hmiMain.l3) : '';
        if (this.hmiMainThird !== prevThird || nextMainSig !== prevMainSig) {
            this._hmiMainAt = Date.now();
            this._notifyMediaChange('hmi_main');
        }
    }

    feedHmiMetadata(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseHmiPlayerMetadata(v);
        if (!parsed) return;
        if (parsed.empty) {
            if (!this._hmiEmptySince) this._hmiEmptySince = now;
            if (now - this._hmiEmptySince >= 5000) {
                this._clearDisconnectedMedia(now);
            } else if (!this._hmiEmptyTimer && !this._stopped) {
                this._hmiEmptyTimer = setTimeout(() => {
                    this._hmiEmptyTimer = null;
                    if (!this._stopped && this._hmiEmptySince && (Date.now() - this._hmiEmptySince >= 5000)) {
                        this._clearDisconnectedMedia(Date.now());
                    }
                }, 5100);
                if (this._hmiEmptyTimer && typeof this._hmiEmptyTimer.unref === 'function') {
                    this._hmiEmptyTimer.unref();
                }
            }
            return;
        }
        this._hmiEmptySince = 0;
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        this._everActive = true;
        const prevMeta = this.hmiMeta;
        const prevKey = prevMeta ? (prevMeta.title + '|' + prevMeta.artist) : '';
        const prevArtist = prevMeta ? (prevMeta.artist || '') : '';
        const prevAlbum = prevMeta ? (prevMeta.album || '') : '';
        const prevTrackId = prevMeta ? prevMeta.trackId : null;
        const nextKey = parsed.title + '|' + parsed.artist;
        this.hmiMeta = parsed;
        this._hmiMetaAt = now;
        if (!this.source) this.source = 'HMI';
        // Drop stale non-playing MediaPlayer metadata when user switched HMI to a different source/show
        if (this.mpMeta && !this.mpPlaying &&
            this.mpMeta.artist !== parsed.title && this.mpMeta.artist !== parsed.artist &&
            this.mpMeta.title !== parsed.title) {
            this.mpMeta = null;
        }
        const trackIdChanged = parsed.trackId !== null && prevTrackId !== null && parsed.trackId !== prevTrackId;
        const albumChanged = Boolean(prevAlbum && parsed.album && parsed.album !== prevAlbum);
        const isLyricOnlyUpdate = !trackIdChanged && !albumChanged && Boolean(prevArtist && parsed.artist === prevArtist);
        if (!prevKey || (prevKey !== nextKey && !isLyricOnlyUpdate)) {
            if (prevKey) this.time = null;
            this._lastHmiProg = null;
            this._hmiProgAdvCount = 0;
            this._hmiProgStallSince = 0;
            this.trackSinceMs = now;
            this._markTrackChanged();
            this._scheduleCoverRefetch();
        } else if (!this.trackSinceMs) {
            this.trackSinceMs = now;
        }
        if (prevKey !== nextKey) {
            this._notifyMediaChange('hmi_meta');
        }
    }

    feedHmiProgress(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) {
            if (isObj(v) && v.hasProgress === false) {
                this.time = null;
                this._lastHmiProg = null;
                this._hmiProgAdvCount = 0;
                this._hmiProgStallSince = 0;
            }
            return;
        }
        const prev = this._lastHmiProg;
        if (prev) {
            const dtMs = now - prev.atMs;
            const dElap = t.elapsedSec - prev.elapsedSec;
            const durationChanged = Math.abs(t.totalSec - prev.totalSec) > 1.5;
            const trackRestarted = prev.elapsedSec > 8 && t.elapsedSec < 4;
            if (durationChanged || trackRestarted) {
                this._hmiProgAdvCount = 0;
                this._hmiProgStallSince = 0;
                this._markTrackChanged();
                this._scheduleCoverRefetch();
            }
            if ((dElap > 0.15 && dtMs >= 0 && dtMs < 15000) || (durationChanged && t.elapsedSec > 0)) {
                this._hmiProgAdvAt = now;
                this._hmiProgAdvCount++;
                this._hmiProgStallSince = 0;
                if (!this.playing) {
                    this.playing = true;
                    this._notifyMediaChange('hmi_play');
                }
            } else if (Math.abs(dElap) <= 0.15 && !durationChanged) {
                if (!this._hmiProgStallSince) this._hmiProgStallSince = prev.atMs;
                const activeMpStall = this._pickActiveMp();
                const mpStalePlay = Boolean(activeMpStall && activeMpStall.stateAt < this._hmiProgStallSince && (now - this._hmiProgStallSince >= 3000));
                if (this.playing && ((!this.mpPlaying && (now - this._hmiProgStallSince >= 2500)) || mpStalePlay)) {
                    this.playing = false;
                    this._notifyMediaChange('hmi_pause');
                }
            } else if (dElap < -0.5) {
                // Track restarted or seeked backward
                this._hmiProgStallSince = 0;
            }
        }
        this._lastHmiProg = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        const activeMp = this._pickActiveMp();
        const mpHasFreshTime = Boolean(activeMp && activeMp.playing === true && activeMp.time && (now - activeMp.timeAt) < 2500);
        if (!mpHasFreshTime) {
            this.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        }
    }

    feedHmiCoverArt(v, syncDecode, fromPoll) {
        if (!isObj(v)) return false;
        if (v.sink === 1 || v.sink === 2 || v.sink === 'FOND_LEFT' || v.sink === 'FOND_RIGHT') return false;
        const chunk = toBytesBuffer(v.coverArt || v.data || v.image || v.bytes || v.imageData || v.binaryData || v.picture);
        const uriStr = (typeof v.filePath === 'string' && v.filePath.trim()) ||
            (typeof v.coverArtUri === 'string' && v.coverArtUri.trim()) ||
            (typeof v.uri === 'string' && v.uri.trim()) ||
            (typeof v.path === 'string' && v.path.trim()) ||
            (typeof v.coverPath === 'string' && v.coverPath.trim()) ||
            (typeof v.artworkUri === 'string' && v.artworkUri.trim()) ||
            (typeof v.imageUri === 'string' && v.imageUri.trim()) || '';
        if ((!chunk || chunk.length === 0) && uriStr && /^(?:file:\/\/(?:localhost)?)?\//i.test(uriStr)) {
            this._loadCoverFile(uriStr, true);
            return true;
        }
        const cidRaw = normId(v.coverArtId);
        const trkRaw = normId(v.trackId);
        const cid = (cidRaw ? cidRaw : 'noid') + ':' + trkRaw;
        const rawTotal = typeof v.totalSize === 'number' && isFinite(v.totalSize) ? v.totalSize : -1;
        const totalSize = rawTotal > 0 ? rawTotal : (chunk && chunk.length > 0 ? chunk.length : 0);
        const offset = typeof v.offset === 'number' && isFinite(v.offset) && v.offset >= 0 ? v.offset : 0;

        if (!chunk || chunk.length === 0 || totalSize <= 0) {
            if (fromPoll) return false;
            if (totalSize === 0) {
                this._chunkState = null;
                const wallNow = Date.now();
                this._lastEmptyCoverAt = wallNow;
                if (this._coverPending || !this.cover) {
                    if (!this._coverClearAt) {
                        this._coverClearAt = wallNow + 5000;
                    }
                    if (this.hmiMeta && !this._stopped && !this._hmiEmptyRefetchTimer) {
                        this._hmiEmptyRefetchTimer = setTimeout(() => {
                            this._hmiEmptyRefetchTimer = null;
                            if (!this._stopped && this.hmiMeta && this._coverPending) {
                                this._queryCoverArtNow();
                            }
                        }, 1500);
                        if (this._hmiEmptyRefetchTimer && typeof this._hmiEmptyRefetchTimer.unref === 'function') {
                            this._hmiEmptyRefetchTimer.unref();
                        }
                    }
                }
            }
            return false;
        }
        this._coverClearAt = 0;
        if (this._hmiEmptyRefetchTimer) {
            clearTimeout(this._hmiEmptyRefetchTimer);
            this._hmiEmptyRefetchTimer = null;
        }
        if (totalSize > MAX_BYTES) return false;

        if (offset === 0 && chunk.length >= totalSize) {
            this._chunkState = null;
            const full = chunk.length === totalSize ? chunk : chunk.slice(0, totalSize);
            return this._applyCoverBytes(cid, full, Boolean(syncDecode));
        }

        // Multi-chunk CoverArt reassembly: require chunk 0 to start, reject orphaned/gapped trailing chunks
        if (offset === 0) {
            this._chunkState = {
                id: cid,
                totalSize,
                buf: Buffer.alloc(totalSize),
                written: 0,
            };
        } else if (!this._chunkState || this._chunkState.id !== cid || this._chunkState.totalSize !== totalSize || offset > this._chunkState.written) {
            return false;
        }
        const st = this._chunkState;
        const copyLen = Math.max(0, Math.min(chunk.length, st.totalSize - offset));
        if (copyLen > 0) {
            chunk.copy(st.buf, offset, 0, copyLen);
            st.written = Math.max(st.written, offset + copyLen);
        }
        if (st.written >= st.totalSize) {
            const doneBuf = st.buf;
            this._chunkState = null;
            return this._applyCoverBytes(cid, doneBuf, Boolean(syncDecode));
        }
        return false;
    }

    feedMediaPlayerState(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        let raw = isObj(v)
            ? (v.playerState !== undefined ? v.playerState
                : (v.playState !== undefined ? v.playState
                    : (v.state !== undefined ? v.state
                        : (v.name !== undefined ? v.name : v.value))))
            : v;
        if (isObj(raw)) raw = raw.name !== undefined ? raw.name : raw.value;
        let playing = null;
        let explicitStop = false;
        if (typeof raw === 'number') {
            if (raw === 1) playing = true;
            else if (raw === 0 || raw === 2 || raw === 3 || raw === 4) {
                playing = false;
                if (raw === 0 || raw === 3 || raw === 4) explicitStop = true;
            }
        } else if (typeof raw === 'string') {
            if (/(^|_)PLAY(ING)?$/i.test(raw)) playing = true;
            else if (/PAUSE|STOP|IDLE|NONE|NOT_PLAY|INACTIVE/i.test(raw)) {
                playing = false;
                if (/STOP|IDLE|NONE|INACTIVE/i.test(raw)) explicitStop = true;
            }
        }
        if (playing === null) return;

        const slot = this._getMpSlot(instName);
        slot.playing = playing;
        slot.stateAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);
        if (explicitStop && !this.hmiMeta) {
            slot.meta = null;
            slot.time = null;
        }

        const activeMp = this._pickActiveMp();
        this.mpPlaying = Boolean(activeMp && activeMp.playing === true);

        if (playing === true) {
            this._activeMpInst = slot.inst;
            this.source = slot.source;
            this._hmiProgStallSince = 0;
            if (slot.meta) {
                this.mpMeta = slot.meta;
                this.mpUpdatedAt = slot.metaAt || now;
            }
            if (slot.time) {
                this.time = slot.time;
            }
            if (!this.playing) {
                this.playing = true;
                this._notifyMediaChange('mp_play');
            }
            return;
        }

        // Another MediaPlayer instance (e.g. BT or USB) is actively playing -> ignore this idle instance's PAUSE
        if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) {
            return;
        }

        const h = this.hmiMeta;
        const m = slot.meta;
        const owns = slot.inst === this._activeMpInst || !h || Boolean(m && (
            m.title === h.title || m.artist === h.artist || m.artist === h.title || m.album === h.artist
        )) || (slot.timeAt > 0 && now - slot.timeAt < 10000);
        if (!owns || (this._hmiProgAdvAt && (now - this._hmiProgAdvAt < 3500) && !m && slot.inst !== this._activeMpInst)) {
            return;
        }
        if (this.playing) {
            if (this.time) {
                const prog = this._computeProgress(now, true);
                if (prog) this.time = { elapsedSec: prog.elapsedSec, totalSec: prog.totalSec, atMs: now };
            }
            this.playing = false;
            this._notifyMediaChange('mp_pause');
        }
    }

    feedMediaPlayerMetadata(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseMediaPlayerMetadata(v);
        const slot = this._getMpSlot(instName);
        if (!parsed) {
            slot.meta = null;
            slot.time = null;
            if (slot.inst === this._activeMpInst) {
                const nextActive = this._pickActiveMp();
                this.mpMeta = nextActive ? nextActive.meta : null;
                if (!nextActive && !this.hmiMeta) {
                    this._activeMpInst = '';
                    this.time = null;
                    this.playing = false;
                    if (this.cover) {
                        this.cover = null;
                        this._coverUpdatedAt = 0;
                        this.coverRev++;
                    }
                    this._notifyMediaChange('disconnect');
                }
            }
            return;
        }
        if (slot.playing !== true && /^(Android Auto|Apple CarPlay)$/i.test(parsed.title) && !parsed.artist) {
            return;
        }

        const prev = slot.meta;
        const prevTrack = prev ? (prev.title + '|' + prev.artist) : '';
        const prevArtist = prev ? (prev.artist || '') : '';
        const prevAlbum = prev ? (prev.album || '') : '';
        const nextTrack = parsed.title + '|' + parsed.artist;
        const artistChanged = Boolean(prev && prevArtist && parsed.artist && prevArtist !== parsed.artist);
        const albumChanged = Boolean(prev && prevAlbum && parsed.album && prevAlbum !== parsed.album);
        const coverFileChanged = Boolean(parsed.coverFile && (!prev || parsed.coverFile !== prev.coverFile));
        const trackChanged = Boolean(!prev || artistChanged || albumChanged || coverFileChanged || (prevTrack !== nextTrack && !prevArtist));
        const isLyricOnlyUpdate = Boolean(prev && !artistChanged && !albumChanged && !coverFileChanged && prevArtist && parsed.artist === prevArtist && prev.title !== parsed.title);

        slot.meta = parsed;
        slot.metaAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);

        const activeMp = this._pickActiveMp();
        if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) {
            return;
        }

        this._activeMpInst = slot.inst;
        this.mpMeta = parsed;
        this.mpUpdatedAt = now;
        this._everActive = true;
        this.source = slot.source;

        if (trackChanged && !isLyricOnlyUpdate) {
            if (prev && (!slot.timeAt || now - slot.timeAt > 1500)) {
                this.time = null;
            }
            this._hmiProgAdvCount = 0;
            this.trackSinceMs = now;
            this._markTrackChanged();
        } else if (!this.trackSinceMs) {
            this.trackSinceMs = now;
        }
        if (parsed.coverBytes && hasImageMagic(parsed.coverBytes)) {
            this._applyCoverBytes('mp:' + slot.inst, parsed.coverBytes, false);
        } else if (parsed.coverFile && (coverFileChanged || !this.cover || this._coverPending)) {
            this._loadCoverFile(parsed.coverFile, true);
        } else if (trackChanged && !isLyricOnlyUpdate) {
            this._scheduleCoverRefetch();
        }
        if (prevTrack !== nextTrack || !prev) {
            this._notifyMediaChange('mp_meta');
        }
    }

    feedMediaPlayerTime(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) return;
        const slot = this._getMpSlot(instName);
        const prevTime = slot.time;
        const durationChanged = Boolean(prevTime && Math.abs(t.totalSec - prevTime.totalSec) > 1.5);
        const trackRestarted = Boolean(prevTime && prevTime.elapsedSec > 8 && t.elapsedSec < 4);
        slot.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        slot.timeAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);

        const activeMp = this._pickActiveMp();
        if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) {
            return;
        }
        this.time = slot.time;
        if (!this._activeMpInst) this._activeMpInst = slot.inst;
        if (prevTime && (t.elapsedSec - prevTime.elapsedSec) > 0.15 && (now - prevTime.atMs) < 15000) {
            this._mpTimeAdvCount++;
            if (slot.playing !== false && !this.playing) {
                this.playing = true;
                this._notifyMediaChange('mp_play');
            }
        } else if (prevTime && Math.abs(t.elapsedSec - prevTime.elapsedSec) <= 0.15 && !durationChanged && (now - prevTime.atMs) >= 2500 && slot.playing !== true && this.playing) {
            this.playing = false;
            this._notifyMediaChange('mp_pause');
        }
        if (durationChanged || trackRestarted) {
            this._markTrackChanged();
            if (slot.meta && slot.meta.coverFile) {
                this._loadCoverFile(slot.meta.coverFile, true);
            } else {
                this._scheduleCoverRefetch();
            }
        }
    }

    triggerBcClick(reason, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const src = reason || 'bc';
        const minGapMs = (this.lastBcSource && this.lastBcSource !== src) ? 650 : 160;
        if (this.lastBcAt > 0 && now - this.lastBcAt < minGapMs) return false;
        this.lastBcAt = now;
        this.bcClicks++;
        this.bcStep++;
        this.lastBcSource = src;
        this.pageIndex = (this.pageIndex + 1) % PAGES.length;
        if (typeof this.onBcClick === 'function') {
            try { this.onBcClick(this.bcStep, src); } catch (e) { /* ignore listener errors */ }
        }
        return true;
    }

    feedKombiSelection(v, nowMs) {
        if (!isObj(v)) return false;
        const c1 = typeof v.statusActivationInstrumentPackContent === 'number' && v.statusActivationInstrumentPackContent < 65535
            ? v.statusActivationInstrumentPackContent : null;
        const c2 = typeof v.statusActivationInstrumentPackBC === 'number' && v.statusActivationInstrumentPackBC < 2147483647
            ? v.statusActivationInstrumentPackBC : null;
        if (c1 === null && c2 === null) return false;
        this.rawKombiSel = String(c1) + ':' + String(c2);
        // Track statusActivationInstrumentPackBC (c2) exclusively whenever available:
        // statusActivationInstrumentPackContent (c1) changes automatically while driving
        // (drive mode banners, ACC, nav popups, Check Control) without pressing the BC button!
        if (c2 !== null) {
            this._kombiBcSeen = true;
            if (this._kombiBcBase === null) {
                this._kombiBcBase = c2;
                return false;
            }
            if (c2 !== this._kombiBcBase) {
                this._kombiBcBase = c2;
                return this.triggerBcClick('kombi_sel', nowMs);
            }
            return false;
        }
        if (this._kombiBcSeen) return false;
        const sig = String(c1);
        if (this._kombiSelBase === null) {
            this._kombiSelBase = sig;
            return false;
        }
        if (sig !== this._kombiSelBase) {
            this._kombiSelBase = sig;
            return this.triggerBcClick('kombi_sel', nowMs);
        }
        return false;
    }

    feedTurnSignal(v, nowMs) {
        if (!isObj(v)) return;
        this._lastTurnSignalAt = typeof nowMs === 'number' ? nowMs : Date.now();
    }

    feedStalk(v, nowMs, channel) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const raw = isObj(v) ? v.operationColumnStalks : v;
        if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw >= 255) return false;
        this.rawStalk = raw;
        const chKey = channel || 'default';
        // Real BMW iDrive 7 (KOMBI4) hardware-verified bitmask on de.bmw.body.Light.IndicatorSteeringColumn:
        //   0x01 (1) = turn left, 0x02 (2) = turn right, 0x04 (4) = high-beam flash (Lichthupe),
        //   0x08 (8) = steady high beam, 0x40 (64) = BC button!
        const bcPressed = (raw & 0x40) !== 0;
        let st = this._stalkChannels[chKey];
        if (!st) {
            st = { bcDown: bcPressed, downAt: bcPressed ? now : 0 };
            this._stalkChannels[chKey] = st;
            this._stalkRest = raw;
            return false;
        }
        // Ignore if HBA button is actively pressed on the same event object
        if (isObj(v)) {
            const hba = String(v.statusPushButtonMainBeamAssistant || '').toUpperCase();
            if (hba && /GEDRUECKT|PRESSED|ACTIVE|ON/.test(hba) && !/KEINE|NOT|INACTIVE|OFF/.test(hba)) {
                st.bcDown = false;
                return false;
            }
        }
        if (bcPressed) {
            if (!st.bcDown) {
                st.bcDown = true;
                st.downAt = now;
            }
            return false;
        }
        // BC bit (0x40) released: short tap (<= 1200ms) counts as BC click; long press (> 1200ms trip reset) ignored
        if (st.bcDown) {
            const heldMs = now - st.downAt;
            st.bcDown = false;
            if (heldMs >= 0 && heldMs <= 1200) {
                return this.triggerBcClick('stalk_' + chKey, now);
            }
        }
        return false;
    }

    _computeProgress(nowMs, effectivePlaying) {
        if (!this.time || !(this.time.totalSec > 0)) return null;
        const isPlay = effectivePlaying !== undefined ? Boolean(effectivePlaying) : this.playing;
        const addSec = isPlay ? Math.max(0, (nowMs - this.time.atMs) / 1000) : 0;
        const elapsedSec = Math.min(this.time.totalSec, Math.max(0, this.time.elapsedSec + addSec));
        const totalSec = this.time.totalSec;
        return {
            elapsedSec,
            totalSec,
            remainSec: Math.max(0, totalSec - elapsedSec),
            frac: totalSec > 0 ? Math.min(1, Math.max(0, elapsedSec / totalSec)) : 0,
        };
    }

    demoSnapshot(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const totalSec = 208;
        const elapsedSec = ((now / 1000) % totalSec);
        return {
            active: true,
            everActive: true,
            playing: true,
            source: 'CarPlay',
            title: 'Midnight City',
            artist: 'M83',
            album: "Hurry Up, We're Dreaming",
            elapsedSec,
            totalSec,
            remainSec: totalSec - elapsedSec,
            frac: elapsedSec / totalSec,
            cover: getDemoCover(),
            coverRev: 1,
            trackSinceMs: 0,
            titleSinceMs: 0,
            rawShape: 'DEMO',
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    snapshot(nowMs, isDemo) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (isDemo) return this.demoSnapshot(now);
        if (this._hmiEmptySince && now - this._hmiEmptySince >= 5000) {
            this._clearDisconnectedMedia(now);
        }
        if (this._coverClearAt && now >= this._coverClearAt) {
            this._coverClearAt = 0;
            this.cover = null;
            this.coverRev++;
            this._coverUpdatedAt = 0;
        }

        let title = '';
        let artist = '';
        const h = this.hmiMeta;
        const activeMp = this._pickActiveMp();
        const m = activeMp ? activeMp.meta : this.mpMeta;
        const mAt = activeMp ? (activeMp.metaAt || 0) : (this.mpUpdatedAt || 0);
        const mPlaying = Boolean(activeMp && activeMp.playing === true);
        const hAt = this._hmiMetaAt || 0;
        const mpMatchesHmi = Boolean(h && m && m.explicitTitle && (
            m.title === h.title || m.artist === h.title || m.artist === h.artist || m.album === h.artist ||
            mPlaying
        ));
        const mpFresherThanHmi = Boolean(m && m.title && (
            !h ||
            (mPlaying && (!h.explicitTitle || mAt >= hAt)) ||
            (mAt > hAt && (mpMatchesHmi || !h.explicitTitle))
        ));

        if (mpFresherThanHmi) {
            title = m.title;
            artist = m.artist || (h ? (h.artist || (!h.explicitTitle ? h.title : '')) : '') || m.album || '';
        } else if (h && h.explicitTitle) {
            title = h.title;
            artist = h.artist || (mpMatchesHmi ? m.artist : '');
        } else if (m && m.title && (!h || mpMatchesHmi)) {
            title = m.title;
            artist = m.artist || (h ? h.title : '') || '';
        } else if (h && this.hmiMainThird && h.firstType === 'ARTIST') {
            title = this.hmiMainThird;
            artist = h.title || h.artist || '';
        } else if (h) {
            title = h.title;
            artist = h.artist || '';
        } else if (m) {
            title = m.title;
            artist = m.artist || m.album || '';
        } else if (this.hmiMain && (this.hmiMain.l1 || this.hmiMain.l3)) {
            title = this.hmiMain.l3 || this.hmiMain.l1;
            artist = this.hmiMain.l3 ? (this.hmiMain.l1 || this.hmiMain.l2 || '') : (this.hmiMain.l2 || '');
        }

        const trackIdent = (h && h.trackId !== null && h.trackId !== undefined)
            ? ('ID:' + h.trackId)
            : (artist ? ('A:' + artist) : ('T:' + title));
        if (title && trackIdent !== this.trackKey) {
            if (this.trackKey || !this.trackSinceMs) {
                this.trackSinceMs = now;
            }
            this.trackKey = trackIdent;
            this._lyricTitleChanges = 0;
        } else if (!title) {
            this.trackKey = '';
            this._lyricTitleChanges = 0;
        }

        if (title && title !== this.titleKey) {
            // the title changing within one song (same track id or artist) is a lyric line (car lyrics in the
            // title field); from the second such change on, the song's titles are fitted, not scrolled
            if (this.titleKey && trackIdent === this._titleTrackKey) this._lyricTitleChanges = (this._lyricTitleChanges || 0) + 1;
            this.titleKey = title;
            this._titleTrackKey = trackIdent;
            this.titleSinceMs = now;
        } else if (!title) {
            this.titleKey = '';
            this._titleTrackKey = '';
            this.titleSinceMs = 0;
        }

        const active = Boolean(title);
        const explicitMpPaused = Boolean(
            activeMp &&
            activeMp.playing === false &&
            activeMp.inst === this._activeMpInst &&
            !(this._hmiProgAdvAt > activeMp.stateAt + 300)
        );
        const hmiSilentPause = Boolean(
            this.playing &&
            !mPlaying &&
            this.time &&
            (now - this.time.atMs) >= 3500
        );
        const effectivePlaying = this.playing && !explicitMpPaused && !hmiSilentPause;
        const prog = active ? this._computeProgress(now, effectivePlaying) : null;

        let rawAlbum = '';
        if (mpFresherThanHmi) {
            rawAlbum = (m && m.album) || (mpMatchesHmi && h ? h.album : '') || '';
        } else if (h) {
            rawAlbum = h.album || (mpMatchesHmi && m ? m.album : '') || '';
        } else if (m) {
            rawAlbum = m.album || '';
        }
        const album = (rawAlbum && rawAlbum !== title && rawAlbum !== artist) ? rawAlbum : '';

        return {
            active,
            everActive: Boolean(this._everActive || active),
            playing: effectivePlaying,
            source: activeMp ? activeMp.source : (this.source || (m ? 'CarPlay' : '')),
            title,
            artist,
            album,
            elapsedSec: prog ? prog.elapsedSec : null,
            totalSec: prog ? prog.totalSec : null,
            remainSec: prog ? prog.remainSec : null,
            frac: prog ? prog.frac : null,
            cover: active ? this.cover : null,
            coverRev: this.coverRev,
            trackSinceMs: this.trackSinceMs || now,
            titleSinceMs: this.titleSinceMs || this.trackSinceMs || now,
            lyric: (this._lyricTitleChanges || 0) >= 2,
            rawShape: h ? h.shape : (m ? (activeMp ? activeMp.source : 'CarPlayMeta') : '--'),
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    start(ctx, log, opts) {
        this._stopped = false;
        const o = opts || {};
        if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;

        const addSub = (p, onReady) => {
            if (p && typeof p.then === 'function') {
                p.then((r) => {
                    if (!r) return;
                    if (this._stopped) {
                        try { if (r.shutdown) r.shutdown(); } catch (e) { /* ignore */ }
                        return;
                    }
                    this._subs.push(r);
                    if (onReady) onReady(r);
                }).catch(() => {});
            } else if (p) {
                this._subs.push(p);
                if (onReady) onReady(p);
            }
        };

        try {
            addSub(ctx.signals.watch(
                'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState',
                'HMI_CID',
                {
                    playerMetadata: (v) => this.feedHmiMetadata(v, Date.now()),
                    mainMenuMetadata: (v) => this.feedHmiMainMenuMetadata(v),
                    trackProgress: (v) => this.feedHmiProgress(v, Date.now()),
                    coverArt: (v) => this.feedHmiCoverArt(v, false),
                },
                log
            ), (r) => { this._hmiSub = r; });
        } catch (e) { /* optional */ }

        const mpInsts = discoverMediaPlayerInstances(ctx.signals);
        for (let i = 0; i < mpInsts.length; i++) {
            const inst = mpInsts[i];
            try {
                addSub(ctx.signals.watch(
                    'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
                    inst,
                    {
                        currentItemMetadata: (v) => this.feedMediaPlayerMetadata(v, Date.now(), inst),
                        currentItemTime: (v) => this.feedMediaPlayerTime(v, Date.now(), inst),
                        playerState: (v) => this.feedMediaPlayerState(v, Date.now(), inst),
                    },
                    log
                ), (r) => {
                    this._mpSubs.push({ inst, sub: r });
                    if (inst === 'CarPlayMedia' || !this._mpSub) this._mpSub = r;
                });
            } catch (e) { /* optional */ }
        }

        if (!o.skipStalk) {
            try {
                addSub(ctx.signals.watch(
                    'de.bmw.body.Light',
                    '1',
                    {
                        StatusFunctionsIndicators: (v) => this.feedTurnSignal(v, Date.now()),
                        IndicatorSteeringColumn: (v) => this.feedStalk(v, Date.now(), 'isc'),
                        IndicatorSteeringColumnComplete: (v) => this.feedStalk(v, Date.now(), 'isc_complete'),
                    },
                    log
                ));
            } catch (e) { /* optional */ }
        }
    }

    stop() {
        this._stopped = true;
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        if (this._decodeJob) {
            this._decodeJob.cancel();
            this._decodeJob = null;
        }
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        this._cancelCoverTimers();
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
        this._mpSubs = [];
        this._hmiSub = null;
        this._mpSub = null;
    }
}

function resolveRightWidgetPage(settingsObj, media, isCharging, bcBase) {
    const s = settingsObj || {};
    if (!isCharging && s.rightWidgetMode && s.widgetMedia === undefined && s.widgetTrip === undefined && s.widgetTpms === undefined) {
        const legacyMode = s.rightWidgetMode;
        if (legacyMode === 'off') return 'off';
        if (legacyMode === 'media') return 'media';
        if (legacyMode === 'trip') return 'trip';
        if (legacyMode === 'tpms') return 'tpms';
    }
    const allowMedia = s.widgetMedia !== false;
    const allowTrip = s.widgetTrip !== false;
    const allowTpms = Boolean(s.widgetTpms);
    const enabled = [];
    if (isCharging) enabled.push('charging');
    if (allowMedia) enabled.push('media');
    if (allowTrip) enabled.push('trip');
    if (allowTpms) enabled.push('tpms');
    if (!enabled.length) return 'off';

    const activeEnabled = (!isCharging && allowMedia && !(media && (media.active || media.everActive)) && enabled.length > 1)
        ? enabled.filter((p) => p !== 'media')
        : enabled;
    const cycle = activeEnabled.concat(['off']);
    const stepRaw = (media && typeof media.bcStep === 'number') ? media.bcStep
        : (media && typeof media.bcClicks === 'number' ? media.bcClicks
            : (media && media.page ? Math.max(0, PAGES.indexOf(media.page)) : 0));
    const base = (typeof bcBase === 'number' && isFinite(bcBase)) ? bcBase : 0;
    const relStep = stepRaw - base;
    const idx = ((relStep % cycle.length) + cycle.length) % cycle.length;
    return cycle[idx];
}

module.exports = {
    COVER_SIDE,
    PAGES,
    MediaTracker,
    parseHmiPlayerMetadata,
    parseMediaPlayerMetadata,
    parseTimeStruct,
    paginateTitle,
    computeTitleMarquee,
    resolveRightWidgetPage,
    cleanMediaText,
    fnv1aHex,
    normId,
    getDemoCover,
    discoverMediaPlayerInstances,
    sourceLabelForInstance,
};
