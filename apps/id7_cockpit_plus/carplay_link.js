'use strict';
/**
 * carplay_link.js - what Cockpit+ does for wireless CarPlay's audio: yield CPU to it, and show and log the
 * Wi-Fi band it runs on (CarPlay's audio and the cluster map's video from the phone share that link).
 *
 * Strict Node 8.16.2 (ES2017).
 */
const fs = require('fs');

/**
 * CarPlay's audio threads run at nice 0 like everything else on the head unit. Our overlay is the one process
 * that can wait: nice +5 lets the audio side win when the CPU is short. Node 8 has no os.setPriority, so this
 * asks renice; where it is missing or refused nothing changes. Head unit only.
 */
function lowerOwnPriority(log, spawnFn) {
    const spawn = spawnFn || require('child_process').spawn;
    try {
        const child = spawn('renice', ['-n', '5', '-p', String(process.pid)], { stdio: 'ignore' });
        child.on('error', (e) => log.info('priority: renice unavailable (' + (e.code || e.message) + ')'));
        child.on('exit', (code) => log.info(code === 0 ? 'priority: nice +5 (CarPlay audio first)' : 'priority: renice exit ' + code));
        if (typeof child.unref === 'function') child.unref();
        return child;
    } catch (e) {
        log.info('priority: renice failed (' + (e.message || e) + ')');
        return null;
    }
}

// The Wi-Fi band wireless CarPlay runs on, as waze-on-cluster's patchd measures it (it is not there without it).
const WIFI_BAND_FILE = process.env.COCKPIT_WIFI_BAND_FILE || '/dev/shm/waze-on-cluster/wifi-band.json';
function readCarplayWifi(file) {
    try {
        const j = JSON.parse(fs.readFileSync(file || WIFI_BAND_FILE, 'utf8'));
        if (!j || typeof j !== 'object') return null;
        return { band: j.band === '5' || j.band === '2.4' ? j.band : null, freq: typeof j.freq === 'number' ? j.freq : null,
            iface: j.iface || null, carplay: Boolean(j.carplay) };
    } catch (e) {
        return null;
    }
}

/** The band alone, without words to translate. */
function formatWifiBand(w) {
    return w && w.carplay && w.band ? 'CarPlay Wi-Fi ' + (w.band === '5' ? '5 GHz' : '2.4 GHz') + (w.freq ? ' (' + w.freq + ' MHz)' : '') : 'CarPlay Wi-Fi --';
}

function formatWifiLine(w) {
    if (!w) return 'CarPlay Wi-Fi: n/a';
    if (!w.carplay) return 'CarPlay Wi-Fi: no session';
    if (!w.band) return 'CarPlay Wi-Fi: band unknown';
    return formatWifiBand(w) + (w.band === '2.4' ? ' - audio may cut out: turn the iPhone Wi-Fi off and on' : '');
}

module.exports = { lowerOwnPriority, readCarplayWifi, formatWifiBand, formatWifiLine, WIFI_BAND_FILE };
