'use strict';
// Local display translation only. Never use this on signal names, IDs or stored settings.
const fs = require('fs');
const path = require('path');
const defaultLocale = require('./locale.json');
let dict = defaultLocale.strings || {};
const defaultLanguage = defaultLocale.language || 'en';
let systemLanguage = null;
let language = defaultLanguage;
let localizedValues = new Set(Object.values(dict));
const cache = new Map();
function getLanguage() { return language; }
function getSystemLanguage() { return systemLanguage; }

// CommonTypes.Language names the HMI uses (HMIContext.currentDisplayLanguage). Only the Chinese ones have a
// catalog; every other HMI language shows English.
const HMI_ZH = {
    CHINESISCH_SIMPLE: 'zh-CN', KANTONESISCH_SIMPLE: 'zh-CN',
    CHINESISCH_TRADITIONELL: 'zh-TW', KANTONESISCH_TRADITIONELL: 'zh-TW',
};
const HMI_OTHER = ['ARABISCH', 'DAENISCH', 'DEUTSCH', 'ENGLISCH__UK', 'ENGLISCH__US', 'FINNISCH', 'FLAEMISCH', 'FRANZOESISCH',
    'FRANZOESISCH__CA', 'GRIECHISCH', 'HEBRAEISCH_IVRIT', 'INDONESISCH', 'ITALIENISCH', 'JAPANISCH', 'KOREANISCH', 'NIEDERLAENDISCH',
    'NORWEGISCH', 'POLNISCH', 'PORTUGIESISCH', 'PORTUGIESISCH__BR', 'RUMAENISCH', 'RUSSISCH', 'SCHWEDISCH', 'SLOWAKISCH',
    'SLOWENISCH', 'SPANISCH', 'SPANISCH__US', 'THAI', 'TSCHECHISCH', 'TUERKISCH', 'UKRAINISCH', 'UNGARISCH', 'VIETNAMESISCH'];
const EN_WORDS = /english|englisch|german|deutsch|french|franzoesisch|francais|spanish|spanisch|espanol|italian|italienisch|italiano|japanese|japanisch|korean|koreanisch|russian|russisch|dutch|niederlaendisch|flaemisch|polish|polnisch|portuguese|portugiesisch|swedish|schwedisch|norwegian|norwegisch|danish|daenisch|finnish|finnisch|czech|tschechisch|greek|griechisch|hungarian|ungarisch|romanian|rumaenisch|slovak|slowakisch|slovenian|slowenisch|ukrainian|ukrainisch|vietnamese|vietnamesisch|indonesian|indonesisch|hebrew|hebraeisch|turkish|tuerkisch|arabic|arabisch|thai/;
// number -> CommonTypes.Language name, for a binding that hands enums over as wire numbers (setLanguageEnum)
let languageEnum = null;

/**
 * raw -> { lang: 'zh-CN' | 'zh-TW' | 'en' | null, kind }. kind: 'enum' (a CommonTypes.Language name),
 * 'enum-number' (a number resolved through the enum table), 'code' (locale code or SDK text-file name such as
 * zh_CN, zh_Hans_CN, zh_yue_Hant_CN), 'word', 'unmapped' or 'empty'. Bare 'yue' (Cantonese) is taken as zh-TW,
 * the KANTONESISCH_* enum names follow their script (SIMPLE -> zh-CN).
 */
function classifyLanguage(raw, enumTable) {
    const table = enumTable === undefined ? languageEnum : enumTable;
    if (raw === undefined || raw === null) return { lang: null, kind: 'empty' };
    if (typeof raw === 'object') {
        const inner = raw.currentDisplayLanguage !== undefined ? raw.currentDisplayLanguage
            : (raw.language !== undefined ? raw.language : (raw.code !== undefined ? raw.code
                : (raw.locale !== undefined ? raw.locale : (raw.name !== undefined ? raw.name : raw.value))));
        return inner !== undefined && inner !== raw ? classifyLanguage(inner, table) : { lang: null, kind: 'unmapped' };
    }
    if (typeof raw === 'number' || (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw))) {
        const n = Number(raw);
        const name = table && Object.prototype.hasOwnProperty.call(table, n) ? table[n] : null;
        if (!name) return { lang: null, kind: 'unmapped' };
        return { lang: classifyLanguage(name, null).lang, kind: 'enum-number', name: name };
    }
    const s = String(raw).trim();
    if (!s || /^auto$/i.test(s) || /^c(\.|$)/i.test(s) || /^posix$/i.test(s)) return { lang: null, kind: 'empty' };
    const up = s.toUpperCase();
    if (HMI_ZH[up]) return { lang: HMI_ZH[up], kind: 'enum' };
    if (HMI_OTHER.indexOf(up) >= 0 || /^ENGLISCH_+(UK|US)$/.test(up)) return { lang: 'en', kind: 'enum' };
    const low = s.toLowerCase().replace(/[.@].*$/, '').replace(/-/g, '_');
    if (/^(zh|zho|chi|yue)(_|$)|^ch[st]$/.test(low)) {
        if (/(^|_)(tw|hk|mo|hant)(_|$)|^cht$/.test(low) || low === 'yue') return { lang: 'zh-TW', kind: 'code' };
        return { lang: 'zh-CN', kind: 'code' };
    }
    if (/chinese|chinesisch|kantonesisch|cantonese|mandarin/.test(low)) {
        return { lang: /tradition/.test(low) ? 'zh-TW' : 'zh-CN', kind: 'word' };
    }
    if (/^[a-z]{2,3}(_[a-z0-9]{2,4})*$/.test(low)) return { lang: 'en', kind: 'code' };
    if (EN_WORDS.test(low)) return { lang: 'en', kind: 'word' };
    return { lang: null, kind: 'unmapped' };
}

function normalizeLanguage(raw) {
    return classifyLanguage(raw).lang;
}

/** A CommonTypes.Language number -> name table found in any JSON (an interface config): an array of names, an
 *  array of { name|literal, value|id } or a { NAME: number } map that contains CHINESISCH_SIMPLE. null if none. */
function findLanguageEnum(json) {
    let found = null;
    const visit = (node, depth) => {
        if (found || !node || typeof node !== 'object' || depth > 12) return;
        if (Array.isArray(node)) {
            if (node.indexOf('CHINESISCH_SIMPLE') >= 0 && node.every((x) => typeof x === 'string')) {
                found = {};
                node.forEach((name, i) => { found[i] = name; });
                return;
            }
            const objs = node.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
            const hit = objs.find((x) => x.name === 'CHINESISCH_SIMPLE' || x.literal === 'CHINESISCH_SIMPLE');
            if (hit && objs.every((x) => typeof (x.value !== undefined ? x.value : x.id) === 'number')) {
                found = {};
                objs.forEach((x) => { found[x.value !== undefined ? x.value : x.id] = x.name || x.literal; });
                return;
            }
            node.forEach((x) => visit(x, depth + 1));
            return;
        }
        if (typeof node.CHINESISCH_SIMPLE === 'number') {
            found = {};
            Object.keys(node).forEach((k) => { if (typeof node[k] === 'number') found[node[k]] = k; });
            return;
        }
        Object.keys(node).forEach((k) => visit(node[k], depth + 1));
    };
    visit(json, 0);
    return found;
}

function setLanguageEnum(table) { languageEnum = table && typeof table === 'object' ? table : null; }
function getLanguageEnum() { return languageEnum; }

// What the app knows about the head unit's language, for the diagnostics page.
const languageInfo = { source: '', raw: undefined, rawType: '', kind: '', at: 0, hmiRaw: undefined, hmiRawType: '', hmiKind: '', weak: false };
function noteLanguageSource(source, raw, kind) {
    languageInfo.source = String(source || '');
    languageInfo.raw = raw;
    languageInfo.rawType = raw === null ? 'null' : typeof raw;
    languageInfo.kind = kind || '';
    languageInfo.at = Date.now();
}
/** The last HMIContext.currentDisplayLanguage value, mapped or not (an UNMAPPED one is what DIAG must show). */
function noteHmiLanguage(raw, kind) {
    languageInfo.hmiRaw = raw;
    languageInfo.hmiRawType = raw === null ? 'null' : typeof raw;
    languageInfo.hmiKind = kind || '';
}
/** true while the system language rests only on a weak English guess (an SDK default field, no bundle marker). */
function setSystemLanguageWeak(weak) { languageInfo.weak = Boolean(weak); }
function isSystemLanguageWeak() { return languageInfo.weak; }
function getLanguageInfo() {
    return Object.assign({ ui: language, system: systemLanguage }, languageInfo);
}

function setSystemLanguage(raw) {
    const norm = normalizeLanguage(raw);
    systemLanguage = norm;
    return systemLanguage;
}
// Plural forms live in the locale catalogs: "fault|faults<TAB>ошибка|ошибки|ошибок".
// The key is the English text for 1 and for many, exactly as English shows it (both the same
// when English does not change, e.g. "items|items"). Without a row the English form is returned
// and the drawn line goes through t() as before, so catalogs without plural rows (zh-CN) render unchanged.
// The rule picks the form index; Node 8 on the car has no Intl.PluralRules.
const PLURAL_RULES = {
    en: (n) => (n === 1 ? 0 : 1),
    ru: (n) => { // one | few | many
        const mod100 = Math.abs(n) % 100, mod10 = mod100 % 10;
        if (mod100 >= 11 && mod100 <= 14) return 2;
        if (mod10 === 1) return 0;
        return mod10 >= 2 && mod10 <= 4 ? 1 : 2;
    },
    'zh-CN': () => 0,
    'zh-TW': () => 0,
};
function plural(n, one, other, lang) {
    const key = one + '|' + other, lng = lang || language;
    const translated = lng !== 'en' && Object.prototype.hasOwnProperty.call(dict, key) && (!lang || lang === language);
    if (!translated) return n === 1 ? one : other;
    const forms = dict[key].split('|'), rule = PLURAL_RULES[lng] || PLURAL_RULES.en;
    return forms[Math.min(rule(n), forms.length - 1)];
}
let folded = Object.create(null);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let phrases = [];
let pattern = /(?!)/;
function rebuildLookup(nextLang, nextDict) {
    language = nextLang || 'en';
    dict = nextDict || {};
    localizedValues = new Set(Object.values(dict));
    folded = Object.create(null);
    Object.keys(dict).forEach((key) => { folded[key.toLowerCase()] = dict[key]; });
    phrases = Object.keys(dict).filter((s) => s.length >= 4 && s.indexOf('|') < 0).sort((a, b) => b.length - a.length);
    pattern = phrases.length
        ? new RegExp('(^|[^A-Za-z0-9_./])(' + phrases.map(escape).join('|') + ')(?=$|[^A-Za-z0-9_./])', 'gi')
        : /(?!)/;
    cache.clear();
}
rebuildLookup(defaultLanguage, defaultLocale.strings || {});

function setLanguage(lang) {
    const target = (!lang || lang === 'auto') ? (systemLanguage || defaultLanguage) : String(lang);
    if (target === 'en') {
        rebuildLookup('en', {});
        return 'en';
    }
    if (target === defaultLanguage && defaultLocale.strings) {
        rebuildLookup(defaultLanguage, defaultLocale.strings);
        return defaultLanguage;
    }
    try {
        const locPath = path.join(__dirname, 'locales', target + '.json');
        if (fs.existsSync(locPath)) {
            const parsed = JSON.parse(fs.readFileSync(locPath, 'utf8'));
            rebuildLookup(target, parsed || {});
            return target;
        }
    } catch (e) { /* keep active locale on read failure */ }
    if (target !== language) {
        rebuildLookup(defaultLanguage, defaultLocale.strings || {});
    }
    return language;
}

function t(value) {
    const s = String(value == null ? '' : value);
    if (language === 'en') return s;
    if (!/[A-Za-z]/.test(s)) return s; // numeric telemetry / already translated labels: hot path
    if (s.trim() === 'rpm') return s; // preserve the physical unit; uppercase RPM headings may translate
    if (cache.has(s)) return cache.get(s);
    const key = s.trim();
    if (localizedValues.has(key)) return s;
    let out;
    if (Object.prototype.hasOwnProperty.call(dict, key)) {
        out = s.slice(0, s.indexOf(key)) + dict[key] + s.slice(s.indexOf(key) + key.length);
    } else if (Object.prototype.hasOwnProperty.call(folded, key.toLowerCase())) {
        out = s.slice(0, s.indexOf(key)) + folded[key.toLowerCase()] + s.slice(s.indexOf(key) + key.length);
    } else {
        // Short words need context: "min 70" is a minimum, "12 min" is minutes.
        out = (language === 'zh-CN' || language === 'zh-TW') ? s.replace(/\bmin(?=\s+-?\d)/g, '最小').replace(/\bmax(?=\s+-?\d)/g, '最大')
            .replace(/\bAVG(?=\s+[+-]?\d)/g, '平均').replace(/\bACC\b/g, '加速') :
            language === 'ru' ? s.replace(/\bmin(?=\s+-?\d)/g, 'мин.').replace(/\bmax(?=\s+-?\d)/g, 'макс.')
                .replace(/\bAVG(?=\s+[+-]?\d)/g, 'СРЕД.').replace(/\bACC\b/g, 'РАЗГОН') : s;
        out = out.replace(pattern, (_, before, word) => before + (dict[word] || folded[word.toLowerCase()]));
    }
    if (cache.size >= 2048) cache.clear();
    cache.set(s, out);
    return out;
}
module.exports = { t, plural, PLURAL_RULES, dict, getLanguage, setLanguage, normalizeLanguage, classifyLanguage, findLanguageEnum,
    setLanguageEnum, getLanguageEnum, noteLanguageSource, noteHmiLanguage, setSystemLanguageWeak, isSystemLanguageWeak,
    getLanguageInfo, setSystemLanguage, getSystemLanguage };
