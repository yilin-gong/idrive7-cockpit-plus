'use strict';
// Which language the head unit shows, as far as the app can tell at start (kit/runtime/mgu.js runInner).
// Node 8 / ES2017: no optional chaining, no ??.
const { normalizeLanguage } = require('./i18n');

// Startup language probes, each tagged with where it came from. marker: the app's own bundle string
// SID_APP_LANG_DETECT, i.e. the text file the HMI loaded for this app (kit/tools/build.py).
function languageProbes(app, rhmi, screensIn) {
    const probes = [];
    const add = (src, fn, marker) => {
        try {
            const v = fn();
            if (v !== undefined && v !== null && v !== '') probes.push({ src, raw: v, marker: Boolean(marker) });
        } catch (e) { /* probe not offered by this SDK */ }
    };
    if (rhmi) {
        let bundle = null;
        try { if (typeof rhmi.getStringBundle === 'function') bundle = rhmi.getStringBundle(); } catch (e) {}
        if (bundle) {
            add('bundle.getString(SID_APP_LANG_DETECT)', () => (typeof bundle.getString === 'function' ? bundle.getString('SID_APP_LANG_DETECT') : undefined), true);
            add('bundle.strings.SID_APP_LANG_DETECT', () => bundle.strings && bundle.strings.SID_APP_LANG_DETECT, true);
            add('bundle.getLanguage()', () => (typeof bundle.getLanguage === 'function' ? bundle.getLanguage() : undefined));
            add('bundle.language', () => bundle.language);
            add('bundle.currentLanguage', () => bundle.currentLanguage);
        }
        const screens = screensIn || [];
        for (let i = 0; i < screens.length; i++) {
            let sb = null;
            try {
                const c = typeof rhmi.getByName === 'function' ? rhmi.getByName(screens[i].name + '_TITLE') : null;
                sb = c && typeof c.getStringBundle === 'function' ? c.getStringBundle() : null;
            } catch (e) { sb = null; }
            if (!sb) continue;
            const tag = screens[i].name + '_TITLE';
            add(tag + '.getString(SID_APP_LANG_DETECT)', () => (typeof sb.getString === 'function' ? sb.getString('SID_APP_LANG_DETECT') : undefined), true);
            add(tag + '.strings.SID_APP_LANG_DETECT', () => sb.strings && sb.strings.SID_APP_LANG_DETECT, true);
            add(tag + '.getLanguage()', () => (typeof sb.getLanguage === 'function' ? sb.getLanguage() : undefined));
            add(tag + '.language', () => sb.language);
            add(tag + '.currentLanguage', () => sb.currentLanguage);
            break;
        }
        add('rhmi.getLanguage()', () => (typeof rhmi.getLanguage === 'function' ? rhmi.getLanguage() : undefined));
        add('rhmi.language', () => rhmi.language);
        add('rhmi.currentLanguage', () => rhmi.currentLanguage);
    }
    if (app) {
        add('app.getLanguage()', () => (typeof app.getLanguage === 'function' ? app.getLanguage() : undefined));
        add('app.getSystemLanguage()', () => (typeof app.getSystemLanguage === 'function' ? app.getSystemLanguage() : undefined));
        add('app.language', () => app.language);
        add('app.currentLanguage', () => app.currentLanguage);
        add('app.hmiLanguage', () => app.hmiLanguage);
        if (app.config) {
            add('app.config.language', () => app.config.language);
            add('app.config.hmiLanguage', () => app.config.hmiLanguage);
        }
    }
    add('env.HMI_LANGUAGE', () => process.env.HMI_LANGUAGE);
    add('env.BMW_LANGUAGE', () => process.env.BMW_LANGUAGE);
    add('env.LC_ALL', () => process.env.LC_ALL);
    add('env.LANG', () => process.env.LANG);
    return probes;
}

/**
 * The head unit's language at start: { lang, source, marker, probes }. A Chinese answer from an SDK/HMI probe wins
 * (no build default is Chinese: the default bundle and the SDK fields say en); then the bundle marker; then a
 * Chinese process environment; then any other English answer, which is weak (marker false). The environment
 * (LANG, LC_ALL, HMI_LANGUAGE, BMW_LANGUAGE) never outranks the text file the HMI loaded, and LANG / LC_ALL
 * count only when they say Chinese.
 */
function detectSystemLanguageInfo(app, rhmi, screens) {
    const probes = languageProbes(app, rhmi, screens).map((p) => Object.assign(p, { lang: normalizeLanguage(p.raw) }));
    const isEnv = (p) => p.src.indexOf('env.') === 0;
    const isLocaleEnv = (p) => p.src === 'env.LC_ALL' || p.src === 'env.LANG';
    const isZh = (p) => p.lang === 'zh-CN' || p.lang === 'zh-TW';
    const pick = (fn) => { for (let i = 0; i < probes.length; i++) if (fn(probes[i])) return probes[i]; return null; };
    const zh = pick((p) => isZh(p) && !isEnv(p));
    const marker = pick((p) => p.marker && p.lang);
    const zhEnv = pick((p) => isZh(p) && isEnv(p));
    const en = pick((p) => p.lang === 'en' && !isLocaleEnv(p));
    const hit = zh || marker || zhEnv || en;
    return { lang: hit ? hit.lang : null, source: hit ? hit.src : 'none', raw: hit ? hit.raw : undefined, marker: Boolean(hit && hit.marker), probes };
}

module.exports = { languageProbes, detectSystemLanguageInfo };
