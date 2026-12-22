'use strict';
/**
 * main.js - Cluster+ entry point for BMW iDrive 7 (MGU OAP).
 *
 * Uses BMW's native full-screen-width RHMI list (`LT_State_Wide`):
 *   - MAIN: native switches, dropdowns, live status summary, and a button to open Diagnostics.
 *   - DIAG: native full-width Live Telemetry & Diagnostics view to inspect live sensors & UDS reads.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

// First: later requires (kit, renderer, signals) then load from the V8 code cache (see code_cache.js)
try { require('./code_cache').install(__dirname); } catch (e) { /* modules compile as usual */ }
// Our one canvas screen is a still picture: without this the kit would also connect to mgu-render's GPU path and
// send it something twice a second for as long as Cockpit+ runs.
process.env.MGU_RENDERER = 'software';
const path = require('path');
const mgu = require('./kit/mgu');
const fontsMod = require('./kit/fonts');
const { t: tr, getLanguage, setLanguage, getLanguageInfo } = require('./kit/i18n');
const { installStockBmwFonts, getFontStatus } = require('./bmw_font');
const { SignalHub } = require('./signals');
const { EfficiencyTracker } = require('./efficiency');
const { VehicleProfile } = require('./vehicle_profile');
const { OverlayRenderer } = require('./overlay_renderer');
const { lowerOwnPriority, readCarplayWifi, formatWifiBand, formatWifiLine } = require('./carplay_link');
const { DropoutReport, drawQrPage, hms, filesText, silencesText, sizeText, sizeNote, PAGE_W, PAGE_H } = require('./dropout_report');
const { Canvas } = require('./kit/canvas');
const { formatTemp, formatSpeed } = require('./units');

function asciiOnly(str) {
    const out = tr(String(str == null ? '' : str));
    if (getLanguage() === 'en') {
        return out.replace(/\u00B0/g, ' ').replace(/[^\x20-\x7e]/g, '');
    }
    return out.replace(/[\x00-\x1f\x7f]/g, '');
}

function fmtTempAscii(tempC, units) {
    return asciiOnly(formatTemp(tempC, units).text);
}

function buildPreviewTpms(liveTpms, overrideCorner, overrideVal) {
    const base = {
        FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
        RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
    };
    const src = liveTpms && typeof liveTpms === 'object' ? liveTpms : {};
    ['FL', 'FR', 'RL', 'RR'].forEach((k) => {
        if (src[k] && typeof src[k].pressureBar === 'number') {
            base[k] = Object.assign({}, base[k], src[k]);
        }
    });
    if (overrideCorner && base[overrideCorner]) {
        base[overrideCorner] = Object.assign({}, base[overrideCorner], overrideVal);
    }
    return base;
}

function buildPreviewAlertByKey(key, units, seq, liveTpms) {
    const isBar = units && units.pressUnit === 'bar';
    const isF = units && units.tempUnit === 'F';
    if (key === 'tpms_low') {
        return {
            id: 'tpms', severity: 'amber', corner: 'FL', seq,
            label: isBar ? 'FL 1.9b' : 'FL 28psi',
            hudText: 'Tire Pressure Low',
            title: 'TIRE PRESSURE LOW',
            heroVal: isBar ? '1.9 bar' : '28 psi',
            detail: isBar ? 'Front Left: 1.9 bar (Target 2.4 bar)' : 'Front Left: 28 psi (Target 35 psi)',
            advice: 'Inflate tire when safe',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.93, targetBar: 2.41 }),
            desc: 'TPMS Low Pressure (Amber)',
        };
    }
    if (key === 'tpms_crit') {
        return {
            id: 'tpms', severity: 'red', corner: 'FL', seq,
            label: isBar ? 'FL 1.4b' : 'FL 21psi',
            hudText: 'Tire Pressure Critical',
            title: 'TIRE FLAT - CRITICAL',
            heroVal: isBar ? '1.4 bar' : '21 psi',
            detail: isBar ? 'Front Left: 1.4 bar (Target 2.4 bar)' : 'Front Left: 21 psi (Target 35 psi)',
            advice: 'Stop safely & inspect tire',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.44, targetBar: 2.41 }),
            desc: 'TPMS Critical Flat (Red)',
        };
    }
    if (key === 'tpms_hot') {
        return {
            id: 'tpms_temp', severity: 'amber', corner: 'FR', seq,
            label: isF ? 'FR 187\u00B0F' : 'FR 86\u00B0C',
            hudText: 'Tire Temp High',
            title: 'TIRE TEMP HIGH',
            heroVal: isF ? '187\u00B0F' : '86\u00B0C',
            detail: isF ? 'Front Right: 187\u00B0F (Limit 185\u00B0F)' : 'Front Right: 86\u00B0C (Limit 85\u00B0C)',
            advice: 'Reduce speed & let tire cool',
            previewTpms: buildPreviewTpms(liveTpms, 'FR', { tempC: 86 }),
            desc: 'TPMS Hot Tire (Amber)',
        };
    }
    if (key === 'gbx_warn') {
        return {
            id: 'gbox', severity: 'amber', seq,
            label: isF ? 'GBX 226\u00B0F' : 'GBX 108\u00B0C',
            hudText: 'Gearbox Hot',
            title: 'GEARBOX OIL HOT',
            heroVal: isF ? '226\u00B0F' : '108\u00B0C',
            detail: isF ? 'Transmission oil > 221\u00B0F' : 'Transmission oil > 105\u00B0C',
            advice: 'Reduce load & allow cooling',
            desc: 'Gearbox Hot (Amber)',
        };
    }
    if (key === 'gbx_crit') {
        return {
            id: 'gbox', severity: 'red', seq,
            label: isF ? 'GBX 244\u00B0F' : 'GBX 118\u00B0C',
            hudText: 'Gearbox Critical',
            title: 'GEARBOX TEMP CRITICAL',
            heroVal: isF ? '244\u00B0F' : '118\u00B0C',
            detail: isF ? 'Transmission oil > 239\u00B0F' : 'Transmission oil > 115\u00B0C',
            advice: 'Pull over safely & cool down',
            desc: 'Gearbox Critical (Red)',
        };
    }
    if (key === 'soc12') {
        return {
            id: 'soc12', severity: 'amber', seq,
            label: '12V 52%',
            hudText: '12V Battery Low',
            title: '12V BATTERY LOW',
            heroVal: '52%',
            detail: '12V Aux State of Charge < 55%',
            advice: 'Drive or charge to replenish 12V',
            desc: '12V Battery Low % (Amber)',
        };
    }
    if (key === 'v12') {
        return {
            id: 'v12', severity: 'red', seq,
            label: '12V 11.5V',
            hudText: '12V Battery Critical',
            title: '12V VOLTAGE CRITICAL',
            heroVal: '11.5 V',
            detail: '12V Aux Voltage < 11.7 V',
            advice: 'Check charging system / battery',
            desc: '12V Battery Critical V (Red)',
        };
    }
    return null;
}

// Monotonic milliseconds: wall-clock steps (GPS / network time at boot) must not stretch or end a window.
function monoMs() {
    const t = process.hrtime();
    return t[0] * 1e3 + t[1] / 1e6;
}

/**
 * Event-loop lag, CPU and the bytes the renderer hands to cluster-render, over 10 s windows (Node 8: hrtime +
 * cpuUsage, no perf_hooks). Shown on the DIAG page; a stall of 500 ms or more is logged (at most once a
 * minute) with its time, so it can be lined up with a CarPlay audio dropout. A window holds ~100 samples, so
 * it reports p90 and the maximum (a p99 of 100 samples is just the maximum again).
 */
function createPerfMonitor(log, bytesFn) {
    const INTERVAL_MS = 100;
    const WINDOW_MS = 10000;
    const stats = { lagP90: 0, lagMax: 0, cpuPct: 0, sentKBs: 0, worstLag: 0, worstAtMono: 0, windows: 0 };
    let last = process.hrtime();
    let lags = [];
    let windowStart = monoMs();
    let cpuLast = process.cpuUsage();
    let wallLast = process.hrtime();
    let bytesLast = bytesFn();
    let lastWarnAt = -Infinity;
    const timer = setInterval(() => {
        const d = process.hrtime(last);
        last = process.hrtime();
        lags.push(Math.max(0, d[0] * 1e3 + d[1] / 1e6 - INTERVAL_MS));
        const now = monoMs();
        if (now - windowStart < WINDOW_MS) return;
        const sorted = lags.slice().sort((a, b) => a - b);
        stats.lagMax = sorted.length ? sorted[sorted.length - 1] : 0;
        stats.lagP90 = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.9)] : 0;
        const cpu = process.cpuUsage(cpuLast);
        cpuLast = process.cpuUsage();
        const wd = process.hrtime(wallLast);
        wallLast = process.hrtime();
        const wallUs = wd[0] * 1e6 + wd[1] / 1e3;
        stats.cpuPct = wallUs > 0 ? ((cpu.user + cpu.system) / wallUs) * 100 : 0;
        const bytes = bytesFn();
        stats.sentKBs = wallUs > 0 ? ((bytes - bytesLast) / 1024) / (wallUs / 1e6) : 0;
        bytesLast = bytes;
        if (stats.lagMax > stats.worstLag) {
            stats.worstLag = stats.lagMax;
            stats.worstAtMono = now;
        }
        stats.windows++;
        if (stats.lagMax >= 500 && now - lastWarnAt >= 60000) {
            lastWarnAt = now;
            log.warn('event loop stalled ' + Math.round(stats.lagMax) + ' ms (p90 ' + Math.round(stats.lagP90) + ' ms, cpu ' +
                stats.cpuPct.toFixed(0) + '%, sent ' + stats.sentKBs.toFixed(0) + ' KB/s) at ' + new Date().toISOString());
        }
        lags = [];
        windowStart = now;
    }, INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return { stats, stop() { clearInterval(timer); } };
}

function formatPerfLine(stats) {
    if (!stats || !stats.windows) return 'Load: measuring...';
    const ago = stats.worstAtMono ? Math.round((monoMs() - stats.worstAtMono) / 60000) : 0;
    return 'Loop lag p90 ' + Math.round(stats.lagP90) + ' ms, max ' + Math.round(stats.lagMax) + ' ms (worst ' +
        Math.round(stats.worstLag) + ' ms, ' + ago + ' min ago) | CPU ' + stats.cpuPct.toFixed(0) + '% | Sent ' +
        stats.sentKBs.toFixed(0) + ' KB/s';
}

// The DIAG temperature tags: unchanged in English, the cluster's short Chinese words otherwise.
function tempLabel(en, key) {
    return getLanguage() === 'en' ? en : tr(key);
}

function formatLanguageLine(info, pref) {
    const li = info || {};
    let raw = li.raw;
    if (raw !== undefined && raw !== null && typeof raw === 'object') {
        try { raw = JSON.stringify(raw); } catch (e) { raw = String(raw); }
    }
    let hmi = li.hmiRaw;
    if (hmi !== undefined && hmi !== null && typeof hmi === 'object') {
        try { hmi = JSON.stringify(hmi); } catch (e) { hmi = String(hmi); }
    }
    return 'App ' + (li.ui || '?') + ' (pref ' + (pref || 'auto') + ') | HMI ' + (li.system || 'unknown') + (li.weak ? ' (weak)' : '') +
        ' via ' + (li.source || 'none') +
        (raw !== undefined ? ' raw=' + String(raw).slice(0, 40) + ' (' + li.rawType + (li.kind ? ', ' + li.kind : '') + ')' : '') +
        ' | HMIContext=' + (hmi !== undefined ? String(hmi).slice(0, 40) + ' (' + li.hmiRawType + ', ' + li.hmiKind + ')' : 'none yet');
}

function createBackgroundRuntime(bg) {
    const { settings, log, dataDir } = bg;
    setLanguage(settings.get('uiLanguage') || 'auto');
    installStockBmwFonts(fontsMod, { cacheDir: dataDir, log });

    // Migrate legacy v0.6/v0.7.0 rightWidgetMode dropdown into widgetMedia + widgetTrip checkboxes once
    if (settings.values && settings.values.rightWidgetMode !== undefined) {
        const leg = settings.values.rightWidgetMode;
        delete settings.values.rightWidgetMode;
        if (leg === 'media') {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', false);
        } else if (leg === 'trip') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', true);
        } else if (leg === 'off') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', false);
        } else {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', true);
        }
    }

    const hub = new SignalHub(bg);
    const effTracker = new EfficiencyTracker();
    const profileEval = new VehicleProfile();
    const renderer = new OverlayRenderer({ log, dataDir });
    let prevEnabled = settings.get('enabled') !== false;

    const state = {
        hub,
        effTracker,
        profileEval,
        renderer,
        diagVisible: false,
        alertPreviewKey: null,
        alertPreviewSeq: 0,
        alertPreviewUntilMs: 0,
        onUiTick: null,
        setAlertPreview(key, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!key) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
                return false;
            }
            state.alertPreviewKey = key;
            state.alertPreviewSeq = (state.alertPreviewSeq + 1) % 1000000;
            state.alertPreviewUntilMs = now + 30000;
            return true;
        },
        computeModel(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const telemetry = hub.snapshot(now);
            const units = hub.resolvedUnits();
            const profile = profileEval.evaluate(telemetry, settings.values, units, now);
            const efficiency = effTracker.update({
                speedKmh: telemetry.speedKmh,
                rpm: telemetry.rpm,
                engineOn: profile.engineOn,
                hvKw: telemetry.hvKw,
                dmeFuelLh: telemetry.dmeFuelLh,
                injVolumeRaw: telemetry.injVolumeRaw,
                bcFuelLPer100km: telemetry.bcFuelLPer100km,
            }, now);
            let previewAlert = null;
            let alertPreviewRemSec = 0;
            if (state.alertPreviewKey && state.alertPreviewUntilMs > now) {
                previewAlert = buildPreviewAlertByKey(state.alertPreviewKey, units, state.alertPreviewSeq, telemetry.tpms);
                alertPreviewRemSec = Math.ceil((state.alertPreviewUntilMs - now) / 1000);
            } else if (state.alertPreviewUntilMs > 0) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
            }
            return { telemetry, units, profile, efficiency, previewAlert, alertPreviewRemSec };
        },
        tick(nowMs, forceUi) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const model = state.computeModel(now);
            renderer.render(model, settings.values, now);
            const animating = Boolean(model.telemetry && model.telemetry.hudNav && model.telemetry.hudNav.laneAnimating);
            syncLaneAnimTimer(animating);
            syncMediaMarqueeTimer(Boolean(renderer.mediaMarqueeActive));
            if (typeof state.onUiTick === 'function') {
                state.onUiTick(model, now, Boolean(forceUi));
            }
            return model;
        },
        cleanup() {
            clearInterval(timer);
            if (wifiTimer) clearInterval(wifiTimer);
            if (linkTimer) clearInterval(linkTimer);
            if (state.report) state.report.stop();
            if (speedFastTimer) {
                clearTimeout(speedFastTimer);
                speedFastTimer = null;
            }
            if (mediaFastTimer) {
                clearTimeout(mediaFastTimer);
                mediaFastTimer = null;
            }
            syncLaneAnimTimer(false);
            syncMediaMarqueeTimer(false);
            if (state.perf) state.perf.stop();
            hub.stop();
            renderer.close();
        },
    };

    let laneAnimTimer = null;
    function syncLaneAnimTimer(active) {
        if (active && !laneAnimTimer) {
            laneAnimTimer = setInterval(() => {
                try {
                    const now = Date.now();
                    const hn = hub.snapshot(now).hudNav;
                    if (hn && hn.laneAnimating && typeof renderer.renderLaneFast === 'function' && settings.get('enabled') !== false) {
                        renderer.renderLaneFast(hn, settings.values);
                    } else {
                        state.tick(now, false);   // last frame (and the timer's stop) through the full tick
                    }
                } catch (e) { log.warn('anim tick: ' + (e.message || e)); }
            }, 50);
            if (laneAnimTimer && typeof laneAnimTimer.unref === 'function') laneAnimTimer.unref();
        } else if (!active && laneAnimTimer) {
            clearInterval(laneAnimTimer);
            laneAnimTimer = null;
        }
    }

    let mediaMarqueeTimer = null;
    function syncMediaMarqueeTimer(active) {
        if (active && !mediaMarqueeTimer) {
            mediaMarqueeTimer = setInterval(() => {
                try { flushMediaFast(); } catch (e) { log.warn('marquee tick: ' + (e.message || e)); }
            }, 66);
            if (mediaMarqueeTimer && typeof mediaMarqueeTimer.unref === 'function') mediaMarqueeTimer.unref();
        } else if (!active && mediaMarqueeTimer) {
            clearInterval(mediaMarqueeTimer);
            mediaMarqueeTimer = null;
        }
    }

    let lastSpeedFastAt = 0;
    let speedFastTimer = null;
    let pendingSpeedKmh = null;
    const flushSpeedFast = () => {
        speedFastTimer = null;
        if (pendingSpeedKmh === null) return;
        const spd = pendingSpeedKmh;
        pendingSpeedKmh = null;
        lastSpeedFastAt = Date.now();
        try {
            if (settings.get('enabled') !== false && typeof renderer.renderSpeedFast === 'function') {
                renderer.renderSpeedFast(spd, hub.resolvedUnits(), settings.values, lastSpeedFastAt);
            }
        } catch (e) { log.warn('speed fast: ' + (e.message || e)); }
    };
    hub.onSpeedChange = (val, nowMs) => {
        pendingSpeedKmh = val;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const elapsed = now - lastSpeedFastAt;
        if (elapsed >= 33 && !speedFastTimer) {
            flushSpeedFast();
        } else if (!speedFastTimer) {
            speedFastTimer = setTimeout(flushSpeedFast, Math.max(5, 33 - elapsed));
            if (speedFastTimer && typeof speedFastTimer.unref === 'function') speedFastTimer.unref();
        }
    };

    let mediaFastTimer = null;
    const flushMediaFast = () => {
        mediaFastTimer = null;
        const now = Date.now();
        try {
            if (settings.get('enabled') === false) return;
            if (hub.mediaTracker && typeof renderer.renderMediaFast === 'function') {
                const snap = hub.mediaTracker.snapshot(now, hub.isDemoActive());
                const handled = renderer.renderMediaFast(snap, settings.values, now);
                syncMediaMarqueeTimer(Boolean(renderer.mediaMarqueeActive));
                if (!handled && renderer._lastMediaCtx && renderer._lastMediaCtx.panelAllowed &&
                    renderer._lastMediaCtx.page === 'media') {
                    return;
                }
            }
        } catch (e) { log.warn('media fast: ' + (e.message || e)); }
    };

    // From here on the runtime owns timers, SOME/IP watches and a socket: if building it fails, tear that down
    // so a retry (start() after a failed background()) does not leave a second renderer and hub running.
    let timer = null;
    let wifiTimer = null;
    let linkTimer = null;
    const lastMedia = () => (hub.mediaTracker && !hub.isDemoActive() ? hub.mediaTracker.snapshot(Date.now(), false) : null);
    try {
        hub.onCallStateChange = () => {
            try { state.tick(Date.now(), false); } catch (e) { log.warn('call tick: ' + (e.message || e)); }
        };
        hub.start();
        if (hub.mediaTracker) {
            hub.mediaTracker.onBcClick = () => {
                try { state.tick(Date.now(), false); } catch (e) { log.warn('bc tick: ' + (e.message || e)); }
            };
            hub.mediaTracker.onMediaChange = () => {
                if (!mediaFastTimer) {
                    mediaFastTimer = setTimeout(flushMediaFast, 25);
                    if (mediaFastTimer && typeof mediaFastTimer.unref === 'function') mediaFastTimer.unref();
                }
            };
        }
        renderer.onHostStateChange = () => {
            try { state.tick(Date.now(), false); } catch (e) { log.warn('host tick: ' + (e.message || e)); }
        };
        renderer.connect();
        hub.syncDemand(settings.values, { diagVisible: false });

        settings.onChange(() => {
            setLanguage(settings.get('uiLanguage') || 'auto');
            hub.syncDemand(settings.values, { diagVisible: state.diagVisible });
            const nowEnabled = settings.get('enabled') !== false;
            if (!prevEnabled && nowEnabled) {
                if (hub.mediaTracker && typeof hub.mediaTracker.refresh === 'function') {
                    hub.mediaTracker.refresh();
                }
                hub.pollNow().then(() => state.tick(Date.now(), true)).catch(() => {});
            }
            prevEnabled = nowEnabled;
            state.tick(Date.now(), true);
        });
        if (bg && typeof bg.onSystemLanguageChange === 'function') {
            bg.onSystemLanguageChange(() => {
                if ((settings.get('uiLanguage') || 'auto') === 'auto') {
                    setLanguage('auto');
                    state.tick(Date.now(), true);
                }
            });
        }

        timer = setInterval(() => {
            try { state.tick(Date.now(), false); } catch (e) { log.warn('tick: ' + (e.message || e)); }
        }, 250);
        // No synchronous first render here: it blocked start-up (and MainApp's ACTIVE report) for a whole
        // frame before cluster-render had even answered. The first frame goes on 'ready'; the 250 ms
        // interval covers a missing or slow cluster-render.
        renderer.onReady = () => state.tick(Date.now(), false);
        state.perf = createPerfMonitor(log, () => renderer.bytesSent);

        const onHeadUnit = Boolean(bg.signals && typeof bg.signals.hasNative === 'function' && bg.signals.hasNative());
        if (onHeadUnit) lowerOwnPriority(log);
        // the CarPlay Wi-Fi band for DIAG, and a log line whenever it changes (to set against audio gaps)
        const pollWifi = () => {
            const w = readCarplayWifi();
            const key = w ? (w.carplay ? (w.band || '?') + '@' + (w.freq || '') : 'none') : 'n/a';
            if (key !== state.wifiKey) {
                if (state.wifiKey !== undefined || (w && w.carplay)) log.info(formatWifiLine(w) + (w && w.iface ? ' [' + w.iface + ']' : ''));
                state.wifiKey = key;
            }
            state.wifi = w;
        };
        pollWifi();
        wifiTimer = setInterval(pollWifi, 15000);
        if (wifiTimer && typeof wifiTimer.unref === 'function') wifiTimer.unref();

        // music dropouts: the driver's marks, quiet moments on the phone link, and the file for a phone
        state.report = new DropoutReport({
            dataDir, log, logFile: dataDir ? path.join(dataDir, ((bg.spec && bg.spec.id) || 'id7_cockpit_plus') + '.log') : null,
            version: (bg.spec && bg.spec.version) || '?',
            settings: () => settings.values,
            state: () => {
                const sum = renderer.lastSummary || {}, m = lastMedia(), pf = (state.perf && state.perf.stats) || {};
                // no title, artist or place: the file is handed on
                return {
                    media: m ? { source: m.source, playing: m.playing, elapsedSec: m.elapsedSec, totalSec: m.totalSec, lyric: Boolean(m.lyric) } : null,
                    wifi: state.wifi || null, speedKmh: hub.live && typeof hub.live.speedKmh === 'number' ? Math.round(hub.live.speedKmh) : null,
                    page: sum.rightWidgetPage, map: sum.hostModeActive, hosting: sum.hostingState, woc: sum.wazeStatus ? sum.wazeStatus.state : null,
                    ready: Boolean(renderer.ready), marquee: Boolean(renderer.mediaMarqueeActive),
                    cpuPct: Math.round(pf.cpuPct || 0), lagMax: Math.round(pf.lagMax || 0), worstLag: Math.round(pf.worstLag || 0), sentKBs: Math.round(pf.sentKBs || 0),
                };
            },
        });
        // whether CarPlay's music plays, as LinkWatch wants it: on some units only the HMI's media display tells
        const carplayMusic = () => {
            const m = lastMedia();
            if (!m || !m.active) return 'no';
            if (m.source === 'CarPlay') return m.playing ? 'yes' : 'no';
            return m.source === 'HMI' ? (m.playing ? 'maybe' : 'stopped') : 'no';
        };
        linkTimer = setInterval(() => {
            // without the media signals (Cockpit+ off, or its media and trip pages) nothing can be told
            if (!state.wifi || !state.wifi.carplay || !hub.activeWatchers().media) return;
            try { state.report.sampleLink(carplayMusic()); } catch (e) { log.warn('link: ' + (e.message || e)); }
        }, 500);
        if (linkTimer && typeof linkTimer.unref === 'function') linkTimer.unref();

    } catch (e) {
        if (timer) clearInterval(timer);
        if (wifiTimer) clearInterval(wifiTimer);
        if (linkTimer) clearInterval(linkTimer);
        try { if (state.report) state.report.stop(); } catch (e2) { /* ignore */ }
        try { if (state.perf) state.perf.stop(); } catch (e2) { /* ignore */ }
        try { hub.stop(); } catch (e2) { /* ignore */ }
        try { renderer.close(); } catch (e2) { /* ignore */ }
        throw e;
    }

    return state;
}

// One runtime per process: a failed background() must not leave a second renderer and SignalHub
// running beside the first when start() builds its own.
let sharedRuntime = null;
function getRuntime(ctx) {
    if (!sharedRuntime) {
        const rt = createBackgroundRuntime(ctx);
        const cleanup = rt.cleanup;
        rt.cleanup = function () {
            if (sharedRuntime === rt) sharedRuntime = null;
            return cleanup.apply(rt, arguments);
        };
        sharedRuntime = rt;
    }
    return sharedRuntime;
}

mgu.run({
    async background(bg) {
        return getRuntime(bg);
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const runtime = ctx.background || getRuntime(ctx);
        const { hub, renderer, computeModel, tick } = runtime;

        let mainVisible = true;
        let clusterVisible = false;
        let alertsVisible = false;
        let layoutPosVisible = false;
        let diagVisible = false;
        let lastProbeActive = false;
        let lastMainUpdate = 0;
        let lastDiagUpdate = 0;
        let lastChargingActive = null;
        const lastRowCache = Object.create(null);

        let lastAppliedLangPref = null;
        const syncUiLanguage = (force) => {
            const pref = settings.get('uiLanguage') || 'auto';
            if (!force && pref === lastAppliedLangPref) return;
            lastAppliedLangPref = pref;
            Object.keys(lastRowCache).forEach((k) => { delete lastRowCache[k]; });
            if (ui && typeof ui.applyLanguage === 'function') {
                ui.applyLanguage(pref).catch(() => {});
            } else {
                setLanguage(pref);
            }
            try { ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now')); } catch (e) { /* ignore */ }
            if (!lastProbeActive) {
                try { ui.text('BTN_PROBE_BRAKE', tr('Record 30s Brake & HUD Nav Probe')); } catch (e) { /* ignore */ }
            }
        };
        syncUiLanguage(true);
        settings.onChange((key) => {
            if (key === 'uiLanguage') {
                syncUiLanguage(true);
                tick(Date.now(), true);
            }
        });
        if (typeof ctx.onSystemLanguageChange === 'function') {
            ctx.onSystemLanguageChange(() => {
                if ((settings.get('uiLanguage') || 'auto') === 'auto') {
                    syncUiLanguage(true);
                    tick(Date.now(), true);
                }
            });
        }

        function setTwoRow(name, row1, row2) {
            const r1 = asciiOnly(row1);
            const r2 = asciiOnly(row2);
            const key = r1 + '\n' + r2;
            if (lastRowCache[name] === key) return;
            lastRowCache[name] = key;
            ui.cells(name, 0, { Text1stRow: r1, Text2ndRow: r2 });
        }

        function syncChargingWidgetCheckbox(model, force) {
            const active = Boolean(model && model.telemetry && model.telemetry.charging && model.telemetry.charging.active);
            if (!force && lastChargingActive === active) return;
            lastChargingActive = active;
            ui.enabled('WIDGET_CHARGING', false);
            ui.checked('WIDGET_CHARGING', active);
        }

        const POS_TARGETS = {
            turn_card:      { label: 'Top-center iOS turn card', xKey: 'turnCardNudgeX',      yKey: 'turnCardNudgeY',     minX: -520, maxX: 520, minY: -18,  maxY: 500 },
            turn_card_text: { label: 'Turn card text offset',    xKey: 'turnCardTextOffsetX', yKey: 'turnCardNudgeY',     minX: -80,  maxX: 80,  minY: -18,  maxY: 500 },
            eta_pill:       { label: 'Bottom ETA capsule',       xKey: 'etaPillNudgeX',       yKey: 'etaPillNudgeY',      minX: -520, maxX: 520, minY: -560, maxY: 60  },
            speed_overlay:  { label: 'Digital speed overlay',    xKey: 'speedOverlayNudgeX',  yKey: 'speedOverlayNudgeY', minX: -300, maxX: 960, minY: -300, maxY: 220 },
            gear_d:         { label: 'Gear display',             xKey: 'gearNudgeX',          yKey: 'gearNudgeY',         minX: -300, maxX: 960, minY: -360, maxY: 220 },
            cluster_all:    { label: 'Cluster outer readouts',   xKey: 'clusterNudgeX',       yKey: 'clusterNudgeY',      minX: -12,  maxX: 12,  minY: -12,  maxY: 12  },
            hud_all:        { label: 'HUD telemetry & nav',      xKey: 'hudNudgeX',           yKey: 'hudNudgeY',          minX: -40,  maxX: 40,  minY: -40,  maxY: 40  },
        };

        function currentPosTarget() {
            const k = String(settings.get('posTarget') || 'turn_card');
            return POS_TARGETS[k] || POS_TARGETS.turn_card;
        }

        function currentPosStep() {
            const n = Number(settings.get('posStep'));
            return (n === 2 || n === 10 || n === 30) ? n : 10;
        }

        function syncLayoutPosStatus() {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            const vx = Math.round(Number(settings.get(cfg.xKey)) || 0);
            const vy = Math.round(Number(settings.get(cfg.yKey)) || 0);
            const fmtSigned = (n) => (n > 0 ? ('+' + n) : String(n));
            setTwoRow(
                'POS_STATUS',
                tr(cfg.label) + '  |  X ' + fmtSigned(vx) + ' px, Y ' + fmtSigned(vy) + ' px',
                tr('Step') + ': ' + step + ' px  |  X [' + cfg.minX + '..+' + cfg.maxX + '], Y [' + cfg.minY + '..+' + cfg.maxY + ']'
            );
        }

        function nudgeSelectedPos(dx, dy) {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            if (dx) {
                const curX = Math.round(Number(settings.get(cfg.xKey)) || 0);
                const nextX = Math.max(cfg.minX, Math.min(cfg.maxX, curX + dx * step));
                settings.set(cfg.xKey, nextX);
            }
            if (dy) {
                const curY = Math.round(Number(settings.get(cfg.yKey)) || 0);
                const nextY = Math.max(cfg.minY, Math.min(cfg.maxY, curY + dy * step));
                settings.set(cfg.yKey, nextY);
            }
            syncLayoutPosStatus();
        }

        function syncAlertPreviewStatus(model) {
            const pa = model && model.previewAlert;
            const rem = model && model.alertPreviewRemSec ? model.alertPreviewRemSec : 0;
            const dismissed = Boolean(renderer.lastSummary && renderer.lastSummary.alertDismissed);
            if (pa && rem > 0) {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr(dismissed ? 'Dismissed via BC: ' : 'Showing: ') + tr(pa.hudText || pa.label) + ' (' + rem + 's)',
                    tr(pa.desc || 'Preview active') + (dismissed ? (' - ' + tr('Tap any alert to re-trigger')) : (' - ' + tr('Press BC to dismiss')))
                );
            } else {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr('No Alert Preview Active'),
                    tr('Tap any alert below to auto-switch Right Widget & HUD for 30s')
                );
            }
        }

        function updateMainSummary(model) {
            const t = model.telemetry;
            const units = model.units;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const enabled = settings.get('enabled') !== false;

            if (renderer.slotStatus && (renderer.slotStatus.conflictSlot || renderer.slotStatus.conflictScene)) {
                const isScene = Boolean(renderer.slotStatus.conflictScene && !renderer.slotStatus.conflictSlot);
                setTwoRow(
                    'STATUS_SUMMARY',
                    isScene
                        ? (tr('Action Needed: Stale cluster-render.local.conf') + ' (' + renderer.slotStatus.sceneId + ')')
                        : (tr('Action Needed: Revert cluster-render.local.conf') + ' (' + renderer.slotStatus.panelSlot + ')'),
                    isScene
                        ? tr('panel_scene_id 0x010004f0 conflicts with map; reinstall cockpit-fullview or set 0x010004f8')
                        : tr('Slot 0x202 hides Power Gauge; reinstall cockpit-fullview to restore 0x203')
                );
                return;
            }

            const clusterNote = (sum.showMapOverlay || sum.nativePanelReleased) ? ('  |  ' + tr('Map 0x100 (BC OK)'))
                : (sum.isCharging ? ('  |  ' + tr('Charging (auto)'))
                    : (sum.hudYieldedToNav ? ('  |  ' + tr('HUD yielded') + ' (' + (sum.hudYieldReason || 'mini-map') + ')')
                        : (sum.wocHudOverlay ? ('  |  ' + tr('HUD over Waze'))
                            : (sum.showOwnHudNav ? ('  |  ' + tr('HUD + Nav')) : ''))));
            const verPrefix = (ctx.spec && ctx.spec.version) ? ('v' + ctx.spec.version + '  |  ') : '';
            const stateTag = verPrefix + (!enabled ? tr('Metrics Paused')
                : (renderer.ready ? tr('Metrics Active') : tr('Waiting for cluster-render')) +
                  '  |  ' + (t.demo ? tr('Demo') : tr('Live')) + ' ' + tr(model.profile.mode.toUpperCase().replace('_', ' ')) +
                  clusterNote);

            const socPart = (typeof t.soc === 'number' && isFinite(t.soc)) ? (tr('SOC') + ' ' + Math.round(t.soc) + '%')
                : (tr('OIL') + ' ' + fmtTempAscii(t.oilTempC, units));
            const gearPart = sum.isCharging ? (tr('Stage') + ' P') : (sum.inNormalD ? (tr('Gear') + ' D' + Math.round(t.gear)) : (tr('Stage') + ' ' + (t.stage || '--')));
            const detailLine = hero.value + ' ' + hero.unit +
                '  |  ' + asciiOnly(sum.subText || '--') +
                '  |  ' + socPart +
                '  |  ' + gearPart;

            setTwoRow('STATUS_SUMMARY', stateTag, detailLine);

            const targetNames = { both: tr('Cluster + HUD'), cluster: tr('Cluster only'), hud: tr('HUD only') };
            const genLine = (enabled ? tr('Enabled') : tr('Paused')) + '  |  ' +
                (targetNames[settings.get('displayTarget') || 'both'] || tr('Cluster + HUD')) +
                '  |  ' + tr('Units') + ': ' + units.system.toUpperCase();
            setTwoRow('TAB_GENERAL', tr('General'), genLine);

            const rwParts = [];
            if (settings.get('widgetMedia') !== false) rwParts.push(tr('Media'));
            if (settings.get('widgetTrip') !== false) rwParts.push(tr('Trip'));
            if (settings.get('widgetTpms') !== false) rwParts.push(tr('Tires'));
            if (sum.isCharging) rwParts.push(tr('Charging'));
            const clusExtras = [];
            if (settings.get('clusterTurnCard') !== false) clusExtras.push(tr('Turn'));
            if (settings.get('clusterEtaPill') !== false) clusExtras.push('ETA');
            if (sum.showClusterSpeed) clusExtras.push(tr('Spd'));
            if (settings.get('cabinTempDisplay') !== false) clusExtras.push(tr('Cabin'));
            if (settings.get('hvSocGauge') !== false && (model.profile.vehicleType === 'phev' || model.profile.vehicleType === 'bev')) clusExtras.push('HV%');
            const mapModeVal = String(settings.get('mapHostMode') || 'fullview_dials');
            const mapModeLbl = mapModeVal === 'center_panel' ? tr('Center Map')
                : (mapModeVal === 'native' ? tr('Native Map') : tr('FullView'));
            const clusLine = mapModeLbl +
                '  |  ' + tr('Widgets') + ': ' + (rwParts.length ? rwParts.join('+') : tr('Off')) +
                (clusExtras.length ? ('  |  +' + clusExtras.join('/')) : '') +
                '  |  ' + tr('Gear') + ': ' + tr(settings.display('gearDisplay'));
            setTwoRow('TAB_CLUSTER', tr('Cluster'), clusLine);

            const hudLine = tr('Nav') + ': ' + tr(settings.display('hudNavMode')) +
                '  |  ' + tr('Headway') + ': ' + tr(settings.display('hudHeadway')) +
                '  |  ' + tr(settings.display('hudLine1')) +
                '/' + tr(settings.display('hudLine2')) +
                '/' + tr(settings.display('hudLine3'));
            setTwoRow('TAB_HUD', tr('HUD'), hudLine);
        }

        function updateDiagRows(model) {
            const t = model.telemetry;
            const units = model.units;
            const profile = model.profile;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const spd = formatSpeed(t.speedKmh, units);
            const diagStats = (hub.uds && hub.uds.stats) || {};

            const connState = renderer.ready ? tr('Connected') : (renderer.connected ? tr('Handshake') : tr('Disconnected'));
            const clusterModeNote = renderer.slotStatus.conflictSlot
                ? (renderer.slotStatus.panelSlot + ' (BLOCKS POWER GAUGE - revert local.conf!)')
                : (renderer.slotStatus.conflictScene
                    ? (renderer.slotStatus.sceneId + ' (CONFLICTS WITH MAP - set 0x010004f8!)')
                    : (sum.nativePanelReleased ? 'native 0x100 (0x203 off -> stock BC 0x200)'
                        : (sum.showMapOverlay ? 'map 0x100 (BC widget OK)'
                            : (sum.panelAllowed ? ('panel ' + renderer.slotStatus.panelSlot + ' [RW:' + (sum.rightWidgetPage || 'off') + ']') : 'cluster idle'))));
            const hudNote = sum.hudYieldedToNav ? ('HUD yielded (' + (sum.hudYieldReason || 'nav') + ')')
                : (sum.wocHudOverlay ? 'HUD 3-line over Waze'
                    : (sum.showOwnHudNav ? ('HUD ' + (sum.showHudRoad ? 'RoadBanner+Nav' : 'FullNav')) : (sum.showHud ? 'HUD 3-line' : 'HUD off')));
            const fSt = getFontStatus();
            const fontTag = fSt.source === 'bmw_stock_ttf'
                ? 'BMW TTF'
                : (fSt.source === 'bundled_vector_sans'
                    ? 'Vector Sans'
                    : ('Ubuntu' + (fSt.error ? ' (' + fSt.error + ')' : '')));
            const refusedNote = renderer.refused.length ? (' | Refused: ' + renderer.refused[renderer.refused.length - 1]) : '';
            const hostStateWord = sum.hostingState === 'live' ? 'active' : sum.hostingState;
            const hostTag = !sum.crHostLayers
                ? 'host=no-host-layers'
                : (hostStateWord
                    ? ('host=' + hostStateWord + (sum.hostingReason ? '(' + sum.hostingReason + ')' : ''))
                    : ('host=' + (sum.hostModeActive || 'native')));
            const maskTag = (sum.crHostLayers && sum.bezelMaskMode && sum.bezelMaskMode !== 'off')
                ? (' mask=' + sum.bezelMaskMode + (sum.crHostMask ? '(shader)' : '(hm=0)'))
                : '';
            const wocTag = sum.wazeStatus
                ? ('woc=' + (sum.wazeStatus.state || '?') + '@' + (sum.wazeStatus.target || '?') + (sum.wazeStatus.error ? '(' + sum.wazeStatus.error + ')' : ''))
                : 'woc=absent';
            setTwoRow(
                'DIAG_SYSTEM',
                formatLanguageLine(getLanguageInfo(), settings.get('uiLanguage')),
                formatPerfLine(runtime.perf && runtime.perf.stats) + ' | ' + formatWifiLine(runtime.wifi)
            );
            setTwoRow(
                'DIAG_RENDER',
                'Cluster & HUD Renderer (' + connState + ' - Font: ' + fontTag + ')',
                clusterModeNote + ' | ' + hostTag + (sum.mapHostedInto ? '->' + sum.mapHostedInto : '') + maskTag + ' | ' + wocTag + ' | ' + hudNote + ' | Layers: ' + renderer.layerCount() + '/64 (' +
                    (renderer.pixelBytesTotal() / 1048576).toFixed(2) + ' MiB)' + refusedNote
            );

            const hn = t.hudNav || {};
            const navModeLabel = settings.get('hudNavMode') || 'own_nav_minimap';
            const cockpitNavNote = (sum.standbyRescue ? ' | Standby:On' : '') +
                (sum.showClusterTurnCard ? ' | Card:On' : '') +
                (sum.showClusterEtaPill ? ' | ETA:On' : '') +
                (typeof sum.turnDistMeters === 'number' ? (' | Turn:' + sum.turnDistMeters + 'm') : '') +
                (hn.show && hn.show.src ? (' | Src:' + hn.show.src) : '') +
                (hn.routeActive ? (' | ev=' + (hn.lastEventCount || 0) + '/' + (hn.lastEventRaw || 0) + (hn.lastEventKinds && hn.lastEventKinds.length ? '(' + hn.lastEventKinds.join(',') + ')' : '')) : '');
            const navDetail = (hn.summary || 'No active route') +
                cockpitNavNote +
                (hn.hudSlots ? (' | DCSM: ' + hn.hudSlots) : '') +
                ' | Mode: ' + navModeLabel;
            setTwoRow(
                'DIAG_NAV',
                'HUD Navigation & Mini-Map Detector',
                navDetail
            );

            const lv = t.leadVehicle || {};
            const hwSetting = settings.get('hudHeadway') || 'full';
            let lvDetail;
            if (hwSetting === 'off' && !hub.activeWatchers().gapAhead) {
                lvDetail = 'Disabled in HUD settings (GapVehicleAhead unsubscribed)';
            } else if (lv.active && typeof lv.gapM === 'number') {
                const distTxt = units.distUnit === 'mi'
                    ? (Math.round(lv.gapM * 3.28084) + ' ft')
                    : (lv.gapM.toFixed(1) + ' m');
                const hwTxt = typeof lv.headwaySec === 'number' ? (lv.headwaySec.toFixed(2) + 's') : 'low-spd';
                const relTxt = typeof lv.relSpeedKmh === 'number'
                    ? ((lv.relSpeedKmh >= 0 ? '+' : '') + (units.speedUnit === 'mph' ? (lv.relSpeedKmh * 0.621371).toFixed(1) + ' mph' : lv.relSpeedKmh.toFixed(1) + ' km/h'))
                    : '--';
                lvDetail = 'Headway: ' + hwTxt + ' | Dist: ' + distTxt + ' | Rel: ' + relTxt +
                    (lv.rawGapX !== null && lv.rawGapX !== undefined ? (' | gapX=' + lv.rawGapX) : '');
            } else {
                lvDetail = 'No lead vehicle (st=' + (lv.status || 'idle') +
                    (lv.rawGap8 !== null && lv.rawGap8 !== undefined ? ', g8=' + lv.rawGap8 : '') + ')';
            }
            setTwoRow(
                'DIAG_HEADWAY',
                'HUD Lead-Car Headway (' + (lv.active ? 'TRACKING' : 'Clear') + ' - mode: ' + hwSetting + ')',
                lvDetail
            );

            const md = t.media || {};
            const rwPage = sum.rightWidgetPage || 'off';
            const mdTrack = md.active
                ? (md.title + (md.artist ? (' - ' + md.artist) : '') + (md.cover ? ' [Art OK]' : ' [No Art]'))
                : 'No active media';
            const bcInfo = 'Page: ' + rwPage.toUpperCase() + ' (BC clicks: ' + (md.bcClicks || 0) +
                (md.lastBcSource ? ' via ' + md.lastBcSource : '') +
                ', meta=' + (md.rawShape || '--') +
                ', stalk=' + (md.rawStalk !== null && md.rawStalk !== undefined ? md.rawStalk : '--') +
                ', sel=' + (md.rawKombiSel || '--') + ')';
            setTwoRow(
                'DIAG_MEDIA',
                'Right Widget (' + bcInfo + ')',
                mdTrack
            );

            const chg = t.charging || {};
            const chgKw = (typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw)) ? (chg.chargeKw.toFixed(1) + ' kW') : '-- kW';
            const chgAmps = chg.maxAmps ? (' (' + Math.round(chg.maxAmps) + 'A)') : '';
            const chgRem = chg.remainText ? (' (' + chg.remainText + ' ' + tr('remaining') + ')') : '';
            const chgHvV = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? (' | Pack: ' + Math.round(t.hvVolts) + 'V') : '';
            const tzOff = typeof t.localClockOffsetMin === 'number'
                ? (' | TZ: UTC' + (t.localClockOffsetMin >= 0 ? '+' : '') + (t.localClockOffsetMin / 60).toFixed(t.localClockOffsetMin % 60 === 0 ? 0 : 1) +
                    (t.carClockSource ? ' (' + t.carClockSource + ')' : ''))
                : '';
            const chgDetail = chg.active
                ? ('Finish: ' + (chg.finishTimeText || '--:--') + chgRem + chgHvV + ' | ' + chgKw + chgAmps + tzOff)
                : ('Plug: ' + (chg.plugConnected ? 'Connected (' + (chg.source || 'idle') + ')' : 'Unplugged') + tzOff);
            setTwoRow(
                'DIAG_CHARGING',
                'Plug-In Charging (' + (chg.active ? 'ACTIVE - ' + (chg.source || 'charging') : 'Inactive') + ')',
                chgDetail
            );

            const dsc = t.dscBrake || {};
            const fmtBar = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(1) + 'b' : '--');
            const dscTitle = 'Brake ECU (DSC 0x29' + (dsc.sgbd ? ' SGBD ' + dsc.sgbd : '') + (dsc.did ? ' DID 0x' + dsc.did : '') + ')';
            const pedPart = (typeof dsc.wegIstMm === 'number')
                ? (' | Pedal: ' + dsc.wegIstMm.toFixed(1) + '/' + (typeof dsc.wegLeerMm === 'number' ? dsc.wegLeerMm.toFixed(1) : '--') + 'mm')
                : '';
            const regPart = (typeof dsc.regenIstNm === 'number')
                ? (' | Regen: ' + dsc.regenIstNm + 'Nm')
                : '';
            const dscLine = t.demo
                ? 'Demo mode (connect to car for live DSC 0x29 hydraulic pressure & 30s probe)'
                : ('Caliper: ' + fmtBar(dsc.caliperBar) + ' | K1/K2: ' + fmtBar(dsc.k1Bar) + '/' + fmtBar(dsc.k2Bar) +
                    ' | VA/HA: ' + fmtBar(dsc.ch4Bar) + '/' + fmtBar(dsc.ch8Bar) + pedPart + regPart +
                    (dsc.nrc ? (' | NRC ' + dsc.nrc) : ''));
            setTwoRow('DIAG_BRAKE_ECU', dscTitle, dscLine);

            if (t.probeRemainingSec > 0) {
                ui.text('BTN_PROBE_BRAKE', 'Recording Probe (' + t.probeRemainingSec + 's)...');
            } else if (lastProbeActive) {
                lastProbeActive = false;
                ui.text('BTN_PROBE_BRAKE', 'Saved ' + asciiOnly(t.probeSavedPath || '/tmp/cluster-metrics-probe.log'));
            }

            const tripDiag = (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm))
                ? (' | Trip: ' + (units.distUnit === 'mi' ? (t.tripDistKm * 0.621371).toFixed(1) + ' mi' : t.tripDistKm.toFixed(1) + ' km') +
                    (typeof t.rawWayPassed === 'number' ? ' (raw=' + t.rawWayPassed + ')' : ''))
                : '';
            setTwoRow(
                'DIAG_POWERTRAIN',
                'Powertrain (' + profile.vehicleType.toUpperCase() + (t.demo ? ' DEMO' : ' LIVE') + ' - ' + profile.mode.toUpperCase() + ')',
                'Efficiency: ' + hero.value + ' ' + hero.unit + ' | Secondary: ' + (sum.subText || '--') +
                    ' | Speed: ' + spd.value + ' ' + spd.unit + ' @ ' + Math.round(t.rpm || 0) + ' rpm' + tripDiag
            );

            const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? (t.soc.toFixed(1) + '%') : '--';
            const kwStr = (typeof t.hvKw === 'number' && isFinite(t.hvKw))
                ? (t.hvKw < -0.05 ? ('+' + Math.abs(t.hvKw).toFixed(1) + ' kW CHG') : (Math.abs(t.hvKw).toFixed(1) + ' kW'))
                : '--';
            const erangeStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (units.distUnit === 'mi' ? Math.round(t.erangeKm * 0.621371) + ' mi' : Math.round(t.erangeKm) + ' km')
                : '--';
            const hybExtra = (t.opModeHybrid !== null && t.opModeHybrid !== undefined ? ' | Op:' + t.opModeHybrid : '') +
                (t.iceStartReason && t.iceStartReason !== 'NONE' ? ' | ICE:' + t.iceStartReason : '');
            setTwoRow(
                'DIAG_BATTERY',
                'HV Battery (Charge / Power / Temp)',
                'SoC: ' + socStr + ' | Power: ' + kwStr + ' | Temp: ' + fmtTempAscii(t.battTempC, units) + ' | EV Range: ' + erangeStr + hybExtra
            );

            const hvacTag = t.cabinHvacMode === 'cooling' ? ' [AC]'
                : (t.cabinHvacMode === 'heating' ? ' [HEAT]'
                    : (t.cabinHvacMode === 'fan' ? ' [FAN]'
                        : (t.cabinHvacMode === 'off' ? ' [OFF]' : '')));
            const rawCabinTag = typeof t.rawCabinTemp === 'number' ? (' (raw=' + t.rawCabinTemp + ')') : '';
            setTwoRow(
                'DIAG_TEMPS',
                'Engine, Gearbox & Cabin Temperatures',
                tempLabel('Oil', 'OIL') + ': ' + fmtTempAscii(t.oilTempC, units) +
                    ' | ' + tempLabel('Cool', 'CL') + ': ' + fmtTempAscii(t.coolantTempC, units) +
                    ' | ' + tempLabel('GBX', 'GBX') + ': ' + fmtTempAscii(t.gearboxOilC, units) +
                    ' | ' + tempLabel('Cabin', 'CABIN') + ': ' + fmtTempAscii(t.cabinTempC, units) + rawCabinTag + hvacTag +
                    ' | ' + tempLabel('IAT', 'IAT') + ': ' + fmtTempAscii(t.iatC, units)
            );

            const gearDesc = sum.inNormalD
                ? ('D' + Math.round(t.gear) + ' (white digit shown next to D)')
                : ((t.stage || '--') + ' / prog=' + (t.program || 'D') + ' / gear=' + (t.gear !== null ? t.gear : '--') + ' (hidden)');
            const swTag = t.driverBraking === true ? 'ON' : (t.driverBraking === false ? 'OFF' : '--');
            const barTag = (typeof t.brakeBar === 'number' && isFinite(t.brakeBar)) ? (t.brakeBar.toFixed(1) + ' bar, ') : '';
            const brakeDesc = sum.brakeMode === 'off'
                ? 'Off'
                : (sum.isParked ? 'Hidden in Park'
                    : (sum.brakeHold ? ('Pedal hold 1/20 (' + barTag + 'sw=' + swTag + ')')
                        : (t.frictionG > 0.02
                            ? (barTag + t.frictionG.toFixed(2) + 'g (' + sum.brakeLit + '/20, sw=' + swTag + ')' + (t.absActive ? ' ABS' : ''))
                            : (sum.iceChargeActive
                                ? ('ICE Chg +' + sum.iceChargeKw.toFixed(1) + ' kW (' + sum.iceChargeLit + '/20)')
                                : ('0.00g idle (' + barTag + 'sw=' + swTag + ')')))));
            setTwoRow(
                'DIAG_CHASSIS',
                'Gearbox & Friction Brake',
                'Gear: ' + gearDesc + ' | Brake: ' + brakeDesc
            );

            const v12Parts = [];
            if (typeof t.v12 === 'number' && isFinite(t.v12)) v12Parts.push(t.v12.toFixed(2) + 'V');
            if (typeof t.soc12 === 'number' && isFinite(t.soc12)) v12Parts.push(Math.round(t.soc12) + '%');
            const v12Str = v12Parts.length ? v12Parts.join(' ') : '--';
            const alertStr = profile.alert ? profile.alert.label : 'Nominal';
            const srcTag = t.ipcActive ? 'IPC+UDS' : ((hub.uds && hub.uds.smeSilentSince) ? 'UDS(auto-wake)' : 'UDS');
            setTwoRow(
                'DIAG_UDS',
                'Read-Only UDS & Aux Telemetry (Units: ' + units.system.toUpperCase() + ')',
                srcTag + ' sent=' + (diagStats.sent || 0) + ' ok=' + (diagStats.replies || 0) +
                    ' miss=' + (diagStats.missed || 0) + ' blk=' + (diagStats.blocked || 0) +
                    ' | 12V: ' + v12Str + ' | Alerts: ' + alertStr
            );
        }

        runtime.onUiTick = (model, now, forceUi) => {
            const sum = renderer.lastSummary || {};
            const heroStr = sum.hero ? (sum.hero.value + ' ' + sum.hero.unit) : '--';
            if (process.env.COCKPIT_PLUS_BENCH === '1' || process.env.CLUSTER_METRICS_BENCH === '1') {
                const statusLine = (settings.get('enabled') === false ? 'OFF' : model.profile.mode.toUpperCase()) +
                    '  |  ' + heroStr +
                    '  |  ' + (renderer.canUsePanel() ? 'Cluster+HUD' : 'HUD only');
                try { ui.text('STATUS', asciiOnly(statusLine)); } catch (e) { /* optional bench hook */ }
            }

            syncChargingWidgetCheckbox(model, clusterVisible || forceUi);
            if (alertsVisible || forceUi) syncAlertPreviewStatus(model);
            if (layoutPosVisible || forceUi) syncLayoutPosStatus();

            if ((mainVisible || forceUi) && (forceUi || now - lastMainUpdate >= 1000)) {
                lastMainUpdate = now;
                try { updateMainSummary(model); } catch (e) { log.warn('main summary: ' + (e.message || e)); }
            }
            if ((diagVisible || forceUi) && (forceUi || now - lastDiagUpdate >= 240)) {
                lastDiagUpdate = now;
                try { updateDiagRows(model); } catch (e) { log.warn('diag update: ' + (e.message || e)); }
            }
        };

        ui.onClick('TAB_GENERAL', () => {
            ui.open('GENERAL');
        });

        ui.onClick('BTN_UNITS_MENU', () => {
            ui.open('UNITS');
        });

        ui.onClick('BTN_ALERTS_MENU', () => {
            alertsVisible = true;
            syncAlertPreviewStatus(computeModel(Date.now()));
            ui.open('ALERTS');
        });

        const alertButtons = [
            ['ALERT_TPMS_LOW', 'tpms_low'],
            ['ALERT_TPMS_CRIT', 'tpms_crit'],
            ['ALERT_TPMS_HOT', 'tpms_hot'],
            ['ALERT_GBX_WARN', 'gbx_warn'],
            ['ALERT_GBX_CRIT', 'gbx_crit'],
            ['ALERT_12V_SOC', 'soc12'],
            ['ALERT_12V_VOLT', 'v12'],
            ['ALERT_CLEAR', null],
        ];
        alertButtons.forEach((pair) => {
            ui.onClick(pair[0], () => {
                runtime.setAlertPreview(pair[1], Date.now());
                tick(Date.now(), true);
            });
        });

        ui.onClick('TAB_CLUSTER', () => {
            clusterVisible = true;
            syncChargingWidgetCheckbox(computeModel(Date.now()), true);
            ui.open('CLUSTER');
        });

        ui.onClick('BTN_COCKPIT_NAV', () => {
            ui.open('COCKPIT_NAV');
        });

        function openLayoutPos(targetKey) {
            if (targetKey && POS_TARGETS[targetKey] && settings.get('posTarget') !== targetKey) {
                settings.set('posTarget', targetKey);
            }
            layoutPosVisible = true;
            syncLayoutPosStatus();
            ui.open('LAYOUT_POS');
        }

        ui.onClick('BTN_LAYOUT_POS', () => {
            openLayoutPos(null);
        });

        ui.onClick('BTN_NAV_TO_POS', () => {
            openLayoutPos(null);
        });

        ui.onClick('BTN_HUD_TO_POS', () => {
            openLayoutPos('hud_all');
        });

        ui.onClick('BTN_POS_LEFT', () => { nudgeSelectedPos(-1, 0); });
        ui.onClick('BTN_POS_RIGHT', () => { nudgeSelectedPos(1, 0); });
        ui.onClick('BTN_POS_UP', () => { nudgeSelectedPos(0, -1); });
        ui.onClick('BTN_POS_DOWN', () => { nudgeSelectedPos(0, 1); });
        ui.onClick('BTN_POS_RESET_ONE', () => {
            const cfg = currentPosTarget();
            settings.set(cfg.xKey, 0);
            settings.set(cfg.yKey, 0);
            syncLayoutPosStatus();
        });
        ui.onClick('BTN_POS_RESET_ALL', () => {
            Object.keys(POS_TARGETS).forEach((k) => {
                settings.set(POS_TARGETS[k].xKey, 0);
                settings.set(POS_TARGETS[k].yKey, 0);
            });
            syncLayoutPosStatus();
        });

        ui.onClick('TAB_HUD', () => {
            ui.open('HUD');
        });

        ui.onClick('WIDGET_CHARGING', () => {
            // Auto-managed read-only status indicator: cannot be turned off while charging or enabled when not charging
            ui.enabled('WIDGET_CHARGING', false);
            ui.checked('WIDGET_CHARGING', Boolean(lastChargingActive));
        });

        ui.onClick('BTN_DIAG', () => {
            diagVisible = true;
            runtime.diagVisible = true;
            hub.syncDemand(settings.values, { diagVisible: true });
            tick(Date.now(), true);
            ui.open('DIAG');
        });

        ui.onClick('BTN_READ_NOW', () => {
            ui.text('BTN_READ_NOW', tr('Reading UDS...'));
            hub.pollNow().then(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
                tick(Date.now(), true);
            }).catch(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
            });
        });

        ui.onClick('BTN_PROBE_BRAKE', () => {
            lastProbeActive = true;
            ui.text('BTN_PROBE_BRAKE', tr('Recording Probe (30s)...'));
            hub.startProbe(30000).then(() => {
                tick(Date.now(), true);
            }).catch(() => {});
        });

        const report = runtime.report;
        let reportVisible = false, qrVisible = false, qrKey = '', qrTimer = null;
        const reportOffsetMin = () => (hub.live && typeof hub.live.carClockOffsetMin === 'number' ? hub.live.carClockOffsetMin : null);
        function syncReport() {
            if (!reportVisible && !qrVisible) return;
            const v = report.view(), nowMs = Date.now(), offsetMin = reportOffsetMin();
            const clock = (ms) => hms(ms, offsetMin, nowMs);
            if (reportVisible) {
                setTwoRow('REPORT_STATUS', tr('Saved files') + ': ' + (v.service ? v.count : '--'), filesText(v, tr).text);
                setTwoRow('REPORT_EVENTS', tr('Marked dropouts') + ': ' + (v.marks.length ? v.marks.length + '  (' + clock(v.marks[v.marks.length - 1]) + ')' : tr('none')),
                    tr('Phone link silent') + ': ' + (v.silences.length > 1 ? v.silences.length + '  ' : '') + silencesText(v, 1, clock, tr));
                setTwoRow('REPORT_SIZE', tr('CarPlay map size') + ': ' + sizeText(v, tr), sizeNote(v, tr));
            }
            if (qrVisible && !qrTimer) qrTimer = setTimeout(showQrPage, 100);     // changes that come together: one picture
        }
        function showQrPage() {
            qrTimer = null;
            if (!qrVisible) return;
            const v = report.view(), nowMs = Date.now(), w = runtime.wifi;
            const info = { version: ctx.spec && ctx.spec.version, wifi: formatWifiBand(w), wifiBand: w && w.carplay ? w.band : null, offsetMin: reportOffsetMin() };
            const key = JSON.stringify([v, info, new Date(nowMs).toDateString(), getLanguage()]);
            if (key === qrKey) return;
            qrKey = key;
            info.nowMs = nowMs;
            const failed = (e) => log.warn('qr page: ' + ((e && e.message) || e));
            try { Promise.resolve(ui.image('REPORT_QR_GFX', drawQrPage(new Canvas(PAGE_W, PAGE_H), v, info, tr))).catch(failed); } catch (e) { failed(e); }
        }
        report.on('change', () => { try { syncReport(); } catch (e) { log.warn('report page: ' + (e.message || e)); } });
        ui.onClick('BTN_REPORT', () => ui.open('REPORT'));
        ui.onClick('BTN_REPORT_MARK', () => report.mark());
        ui.onClick('BTN_REPORT_QR', () => ui.open('REPORT_QR'));
        ui.onClick('REPORT_STATUS', () => ui.open('REPORT_QR'));
        ui.onClick('REPORT_EVENTS', () => ui.open('REPORT_QR'));
        ui.onClick('REPORT_SIZE', () => { report.toggleMapSize(); syncReport(); });

        ui.onVisible((name, shown) => {
            if (name === 'REPORT' || name === 'REPORT_QR') {
                if (name === 'REPORT') reportVisible = shown; else { qrVisible = shown; qrKey = ''; }
                report.page(shown);
                syncReport();
                return;
            }
            if (name === 'MAIN') {
                mainVisible = shown;
                if (shown) tick(Date.now(), true);
            } else if (name === 'CLUSTER') {
                clusterVisible = shown;
                if (shown) {
                    syncChargingWidgetCheckbox(computeModel(Date.now()), true);
                }
            } else if (name === 'ALERTS') {
                alertsVisible = shown;
                if (shown) syncAlertPreviewStatus(computeModel(Date.now()));
            } else if (name === 'LAYOUT_POS') {
                layoutPosVisible = shown;
                if (shown) syncLayoutPosStatus();
            } else if (name === 'DIAG') {
                diagVisible = shown;
                runtime.diagVisible = shown;
                hub.syncDemand(settings.values, { diagVisible: shown });
                if (shown) tick(Date.now(), true);
            }
        });

        tick(Date.now(), true);

        ctx.stop = runtime.cleanup;
        return runtime.cleanup;
    },
});
