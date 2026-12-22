'use strict';
/**
 * dropout_report.js - "Music dropouts" in Cockpit+: one file that says what happened when CarPlay's music cut out.
 *
 *   - The driver presses "Music just cut out": the time and the app's state then are kept (events), Cockpit+'s
 *     report and log are put in OUT_DIR, and Maps on cluster's logs service (waze-on-cluster-logs, its socket) is
 *     asked to save. Its archive holds the last hour of per-second samples (kept in RAM only), CarPlay's audio lines,
 *     the Wi-Fi lines and, from our patch of collect-logs.sh, everything in OUT_DIR.
 *   - The same service serves the saved archives to a phone on the car's Wi-Fi; its address is shown as a QR code.
 *   - LinkWatch notes, by itself, each time almost nothing came from the phone for a moment while music played.
 *   - The CarPlay map size on the cluster ('detail' or 'large', the size 0.9.22 used) is switched through
 *     waze-on-cluster's patchd; it applies at the next head-unit start and never restarts CarPlay.
 *
 * Nothing here opens a network port or sends anything: the phone fetches the file from the car.
 *
 * Strict Node 8.16.2 (ES2017), no dependencies.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const EventEmitter = require('events');
const qr = require('./kit/qr');

const LOGS_SOCK = process.env.COCKPIT_LOGS_SOCK || '/dev/shm/waze-on-cluster/logs.sock';
const PATCH_SOCK = process.env.COCKPIT_PATCH_SOCK || '/dev/shm/waze-on-cluster/patch.sock';
// the uid in the name: after a reinstall another user's folder may still be there, which we could not write to
const OUT_DIR = process.env.COCKPIT_REPORT_DIR || '/dev/shm/cockpit-plus-' + (process.getuid ? process.getuid() : 0);
const NET_DEV = process.env.COCKPIT_NET_DEV || '/proc/net/dev';

const EVENTS_MAX = 60;
const LOG_TAIL = 256 * 1024;
const LINE_MAX = 256 * 1024;       // patchd's status is a few KB
const RETRY_MS = 3000;
const SAVE_GAP_MS = 11000;         // the logs service ignores a save within 10 s of the one before
const SAVE_WAIT_MS = 150000;       // it gives up on a save after 120 s
const SAVE_ACK_MS = 4000;          // it answers a save it takes at once ("saving"); without that, ask again
const NO_SERVICE_MS = 60000;       // a save waits this long for the service, then is given up
const SAVE_TRIES = 3;              // a press: the service may ignore a save, or go away in the middle of one
const HIDE_MS = 800;               // the HMI hides one page before it shows the next: keep the connections meanwhile
const SIZE_WAIT_MS = 120000;       // patchd plans the patch again (some seconds), at most this long

function monoNow() {
    const t = process.hrtime();
    return t[0] * 1e3 + t[1] / 1e6;
}

/**
 * Newline-delimited JSON over a unix socket, reconnecting while open. Emits 'up', 'down', 'msg', and 'absent' when
 * the first of a row of connects failed (nobody there, as opposed to a service that is only starting).
 */
class JsonSocket extends EventEmitter {
    constructor(file, retryMs) {
        super();
        this.file = file;
        this.retryMs = retryMs || RETRY_MS;
        this.sock = null;
        this.up = false;
        this.absent = false;
        this.wanted = false;
        this.timer = null;
    }
    open() {
        if (this.wanted) return;
        this.wanted = true;
        this.absent = false;
        this._connect();
    }
    close() {
        this.wanted = false;
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        const s = this.sock;
        this.sock = null;
        if (s) s.destroy();
        if (this.up) { this.up = false; this.emit('down'); }
    }
    send(obj) {
        if (!this.up || !this.sock) return false;
        try { this.sock.write(JSON.stringify(obj) + '\n'); return true; } catch (e) { return false; }
    }
    _connect() {
        this.timer = null;
        if (!this.wanted || this.sock) return;
        const s = net.connect(this.file);
        this.sock = s;
        let buf = '';
        s.setEncoding('utf8');
        s.on('connect', () => { if (this.sock === s) { this.up = true; this.absent = false; this.emit('up'); } });
        s.on('data', (d) => {
            if (this.sock !== s) return;
            buf += d;
            const lines = buf.split('\n');
            buf = lines.pop();
            if (buf.length > LINE_MAX) { s.destroy(); return; }
            lines.forEach((l) => {
                let m = null;
                try { m = JSON.parse(l); } catch (e) { /* not a message */ }
                if (m && typeof m === 'object') this.emit('msg', m);
            });
        });
        s.on('error', () => { /* 'close' follows */ });
        s.on('close', () => {
            if (this.sock !== s) return;
            this.sock = null;
            if (this.up) { this.up = false; this.emit('down'); } else if (!this.absent) { this.absent = true; this.emit('absent'); }
            if (this.wanted && !this.timer) {
                this.timer = setTimeout(() => this._connect(), this.retryMs);
                if (typeof this.timer.unref === 'function') this.timer.unref();
            }
        });
    }
}

/** Bytes received on the wireless-CarPlay (p2p-*) interfaces together, from /proc/net/dev's text; null without one. */
function p2pRxBytes(text) {
    let sum = null;
    String(text || '').split('\n').forEach((line) => {
        const m = /^\s*(p2p-[^:]*):\s*(\d+)/.exec(line);
        if (m) sum = (sum || 0) + Number(m[2]);
    });
    return sum;
}

/**
 * Watches what comes from the phone, twice a second: music needs some 16-32 KB/s, so almost nothing for a moment
 * while music plays means its sound did not arrive. An outage looks like this; a link that is only too full does not.
 *
 * play: 'yes' (CarPlay's player says it plays), 'maybe' (only the HMI's media display, whose progress runs),
 * 'stopped' (that progress stands still: a pause, or the outage itself), 'no' (paused, another source, no music).
 */
class LinkWatch {
    constructor() { this.last = null; this.avg = 0; this.quiet = null; }
    /** Returns an event { type: 'silence', at, sec, before[, unsure] } when a quiet stretch has just ended, else null. */
    sample(rx, play, nowMs, monoMsNow) {
        const prev = this.last;
        this.last = { rx, mono: monoMsNow };
        if (rx === null || !prev || prev.rx === null) { this.quiet = null; if (rx === null) this.avg = 0; return null; }
        const dt = monoMsNow - prev.mono;
        if (dt < 250) { this.last = prev; return null; }
        // a new session's counters, or a gap in our own sampling: start again
        if (rx < prev.rx || dt > 4000) { this.quiet = null; this.avg = 0; return null; }
        const rate = (rx - prev.rx) * 1000 / dt;
        const low = rate < 2000;
        if (this.quiet) {
            if (play === 'no') { this.quiet = null; return null; }     // paused: that is why it was quiet
            if (play !== 'yes') this.quiet.unsure = true;
            if (low) { this.quiet.ms += dt; return null; }
            const q = this.quiet;
            this.quiet = null;
            this.avg = rate;
            const ms = q.ms + dt;                                      // it also took part of the samples at both ends
            // over 30 s: the phone went away, not a dropout
            if (ms < 1400 || ms > 30000) return null;
            const ev = { type: 'silence', at: q.at, sec: Math.round(ms / 100) / 10, before: q.before };
            if (q.unsure) ev.unsure = true;
            return ev;
        }
        if (low && (play === 'yes' || play === 'maybe') && this.avg >= 8000) {
            this.quiet = { at: nowMs - dt, ms: dt, before: Math.round(this.avg), unsure: play !== 'yes' };
            return null;
        }
        this.avg = this.avg ? this.avg + (rate - this.avg) * 0.1 : rate;
        return null;
    }
}

function readTail(file, max) {
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const st = fs.fstatSync(fd);
        const n = Math.min(st.size, max);
        const b = Buffer.alloc(n);
        fs.readSync(fd, b, 0, n, st.size - n);
        // a log cut short by a hard restart can hold NULs, and the logs service drops a file with one
        const s = b.toString('utf8').replace(/\0+/g, '<NUL>');
        return n < st.size ? s.slice(s.indexOf('\n') + 1) : s;
    } catch (e) {
        return null;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
    }
}

/** A clock time in the car's time zone when it is known (offsetMin), else the process's; the date too if not nowMs's. */
function hms(ms, offsetMin, nowMs) {
    const known = typeof offsetMin === 'number' && isFinite(offsetMin);
    const p = (n) => (n < 10 ? '0' : '') + n;
    const parts = (t) => {
        const d = new Date(known ? t + offsetMin * 60000 : t);
        return known ? { day: p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()), time: p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) }
            : { day: p(d.getMonth() + 1) + '-' + p(d.getDate()), time: p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) };
    };
    const x = parts(ms);
    return (typeof nowMs === 'number' && parts(nowMs).day !== x.day ? x.day + ' ' : '') + x.time;
}

/**
 * options: dataDir, logFile, log, version, state() -> what the app knows now (plain JSON), settings() -> its settings,
 * and for tests logsSock, patchSock, outDir, netDev, retryMs, saveGapMs, saveWaitMs, saveAckMs, noServiceMs,
 * hideMs, now(), mono().
 * Waits are measured on the monotonic clock: the head unit's clock steps at start-up.
 * Emits 'change' when something the pages show changed.
 */
class DropoutReport extends EventEmitter {
    constructor(options) {
        super();
        const o = options || {};
        this.o = o;
        this.log = o.log || { info() {}, warn() {} };
        this.outDir = o.outDir || OUT_DIR;
        this.eventsFile = path.join(o.dataDir || '.', 'dropout-events.json');
        this.now = o.now || Date.now;
        this.mono = o.mono || monoNow;
        this.events = this._load();
        this.watch = new LinkWatch();
        this.watchedMs = 0;                // how long the phone link was watched in this run
        this.lastSample = null;
        this.logsState = null;             // the logs service's last state
        this.patch = null;                 // patchd's last status
        this.sizeWant = null;              // { to, at }: a size asked for, patchd's answer still to come
        this.sizeError = null;
        this.pages = 0;                    // pages of ours on screen (the sockets stay open meanwhile)
        this.hideTimer = null;
        this.savePending = false;          // asked for, not sent yet
        this.pendingAt = 0;
        this.saveSent = null;              // when the save under way was sent
        this.saveSeen = false;             // the service said it is at it
        this.tries = 0;
        this.saveError = null;             // how the last press ended, when not well (kept: the service forgets it)
        this.filesOk = true;               // our own files were written for the last save
        this.lastSend = -Infinity;
        this.timer = null;
        this.logs = new JsonSocket(o.logsSock || LOGS_SOCK, o.retryMs);
        this.patchd = new JsonSocket(o.patchSock || PATCH_SOCK, o.retryMs);
        this.logs.on('msg', (m) => { if (m.ev === 'state') this._logs(m); });
        this.logs.on('down', () => {
            this.logsState = null;
            if (this.saveSent !== null) {                    // it went away in the middle of our save
                this.lastSend = -Infinity;                   // a new one knows of no save before
                this._again();
            }
            this.emit('change');
        });
        this.logs.on('absent', () => this.emit('change'));
        this.patchd.on('msg', (m) => this._patchd(m));
        this.patchd.on('down', () => { this.patch = null; this.sizeWant = null; this.emit('change'); });
        this.patchd.on('absent', () => this.emit('change'));
    }

    /* ---- what happened ---- */
    _load() {
        try {
            const j = JSON.parse(fs.readFileSync(this.eventsFile, 'utf8'));
            return Array.isArray(j) ? j.filter((e) => e && typeof e.at === 'number' && typeof e.type === 'string').slice(-EVENTS_MAX) : [];
        } catch (e) {
            return [];
        }
    }
    _add(ev) {
        this.events.push(ev);
        // the driver's marks stay longest: the oldest silence goes first
        while (this.events.length > EVENTS_MAX) this.events.splice(Math.max(0, this.events.findIndex((e) => e.type === 'silence')), 1);
        try {
            fs.writeFileSync(this.eventsFile + '.tmp', JSON.stringify(this.events));
            fs.renameSync(this.eventsFile + '.tmp', this.eventsFile);
        } catch (e) { this.log.warn('dropouts: not kept: ' + (e.code || e.message)); }
        this.emit('change');
    }
    /** One look at the phone link (twice a second, while CarPlay runs over Wi-Fi); play as in LinkWatch. */
    sampleLink(play) {
        let text = null;
        try { text = fs.readFileSync(this.o.netDev || NET_DEV, 'utf8'); } catch (e) { return null; }
        const mono = this.mono();
        if (this.lastSample !== null && mono - this.lastSample < 4000) this.watchedMs += mono - this.lastSample;
        this.lastSample = mono;
        const ev = this.watch.sample(p2pRxBytes(text), play, this.now(), mono);
        if (ev) {
            this.log.warn('dropouts: almost nothing from the phone for ' + ev.sec + ' s while music played, from ' + new Date(ev.at).toISOString() +
                ' (' + Math.round(ev.before / 1024) + ' KB/s before)' + (ev.unsure ? ', or a pause' : ''));
            this._add(ev);
        }
        return ev;
    }
    /** "Music just cut out": kept with the app's state, then everything is saved into one archive. */
    mark() {
        const at = this.now();
        this.log.warn('dropouts: MARK music cut out just before ' + new Date(at).toISOString());
        this._add({ type: 'mark', at, state: this._state() });
        this.save();
    }
    _state() {
        try { return this.o.state ? this.o.state() : {}; } catch (e) { return { error: String(e.message || e) }; }
    }

    /* ---- the files for the archive ---- */
    reportText() {
        const st = this._state();
        const out = ['Cockpit+ ' + (this.o.version || '?') + ' music dropout report', 'written: ' + new Date(this.now()).toISOString() + ' (UTC)',
            'uptime: ' + Math.round(require('os').uptime()) + ' s, app: ' + Math.round(process.uptime()) + ' s, rss: ' +
            Math.round(process.memoryUsage().rss / 1048576) + ' MB', ''];
        out.push('events (UTC, oldest first): mark = the driver heard a dropout; silence = almost nothing from the phone while music played (unsure: or a pause)');
        if (!this.events.length) out.push('  (none)');
        this.events.forEach((e) => {
            out.push('  ' + new Date(e.at).toISOString() + ' ' + e.type + (e.type === 'silence' ? ' ' + e.sec + ' s, ' + e.before + ' B/s before' + (e.unsure ? ', unsure' : '') : '') +
                (e.state ? ' ' + JSON.stringify(e.state) : ''));
        });
        out.push('', 'phone link watched: ' + Math.round(this.watchedMs / 1000) + ' s in this run');
        out.push('', 'now: ' + JSON.stringify(st), '', 'patchd: ' + JSON.stringify(this.patch), '');
        return out.join('\n');
    }
    writeFiles() {
        const dir = this.outDir;
        try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') { this.log.warn('dropouts: ' + dir + ': ' + e.code); return false; } }
        // the logs service runs as another user: readable by all, whatever our umask
        try { fs.chmodSync(dir, 0o755); } catch (e) { /* not ours: the files below say */ }
        const put = (name, text) => {
            if (text === null || text === undefined) return;
            const f = path.join(dir, name);
            fs.writeFileSync(f + '.tmp', text);
            fs.chmodSync(f + '.tmp', 0o644);
            fs.renameSync(f + '.tmp', f);
        };
        try {
            put('report.txt', this.reportText());
            put('events.json', JSON.stringify(this.events));
            put('settings.json', JSON.stringify(this.o.settings ? this.o.settings() : {}, null, 1));
            if (this.o.logFile) {
                put('app.log', readTail(this.o.logFile, LOG_TAIL));
                put('app.log.1', readTail(this.o.logFile + '.1', LOG_TAIL));
            }
            return true;
        } catch (e) {
            this.log.warn('dropouts: files not written: ' + (e.code || e.message));
            return false;
        }
    }

    /* ---- the logs service ---- */
    save() {
        this.savePending = true;
        this.pendingAt = this.mono();
        this.tries = 0;
        this.saveError = null;
        this.logs.open();
        this._pump();
        this.emit('change');
    }
    /** The save under way was not taken, or was lost with the service: ask again, a few times a press. */
    _again() {
        this.saveSent = null;
        if (++this.tries >= SAVE_TRIES) this._failed('failed');
        else {
            this.savePending = true;
            this.pendingAt = this.mono();
        }
        this._pump();
    }
    _failed(why) {
        this.savePending = false;
        this.saveSent = null;
        this.saveError = why;
        this.log.warn('dropouts: not saved: ' + why + ' (the event is kept)');
        this.emit('change');
    }
    _pump() {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        const o = this.o, now = this.mono(), st = this.logsState;
        if (this.saveSent !== null) {
            const age = now - this.saveSent;
            if (!this.saveSeen && age > (o.saveAckMs || SAVE_ACK_MS)) {          // not taken (another save moments before)
                this._again();
                return;
            }
            if (age > (o.saveWaitMs || SAVE_WAIT_MS)) this._failed('failed');         // never finished
        }
        const gapOver = now - this.lastSend >= (o.saveGapMs || SAVE_GAP_MS);
        if (this.savePending && st && !st.saving && this.saveSent === null && gapOver) {
            this.filesOk = this.writeFiles();
            if (this.logs.send({ cmd: 'save' })) {
                this.savePending = false;
                this.saveSent = now;
                this.saveSeen = false;
                this.lastSend = now;
                this.emit('change');
            }
        } else if (this.savePending && !st && now - this.pendingAt > (o.noServiceMs || NO_SERVICE_MS)) {
            this._failed('no-service');
        }
        if (this.savePending || this.saveSent !== null) {
            this.timer = setTimeout(() => this._pump(), 1000);
            if (typeof this.timer.unref === 'function') this.timer.unref();
        } else if (!this.pages && !this.hideTimer) this.logs.close();
    }
    _logs(m) {
        this.logsState = m;
        if (this.saveSent !== null) {
            if (m.saving) this.saveSeen = true;
            else if (this.saveSeen) {
                if (m.error) this._failed(String(m.error));
                else if (!m.saved) { this._again(); return; }
                else { this.saveSent = null; this.log.info('dropouts: saved ' + m.saved); }
            }
        }
        this._pump();
        this.emit('change');
    }

    /* ---- the CarPlay map size ---- */
    _patchd(m) {
        const w = this.sizeWant;
        if (m.ev === 'refused' && m.cmd === 'cockpit-map-size') { this._sizeDone(m.reason || 'refused'); return; }
        if (m.ev !== 'status') return;
        this.patch = m;
        if (w && !m.busy && m.cockpit_map_size === w.to) this._sizeDone(null);
        else if (w && !m.busy && m.state === 'error') this._sizeDone(m.reason || 'error');
        else this.emit('change');
    }
    _sizeDone(error) {
        this.sizeWant = null;
        this.sizeError = error === null ? null : String(error);
        if (error !== null) this.log.warn('dropouts: map size not changed: ' + error);
        this.emit('change');
    }
    /** 'detail' | 'large', or null while patchd is not there or is one without the choice. */
    mapSize() {
        const v = this.patch && this.patch.cockpit_map_size;
        return v === 'detail' || v === 'large' ? v : null;
    }
    mapSizeBusy() {
        return !!(this.patch && this.patch.busy) || (this.sizeWant !== null && this.mono() - this.sizeWant.at < SIZE_WAIT_MS);
    }
    toggleMapSize() {
        const v = this.mapSize();
        if (!v || this.mapSizeBusy()) return false;
        this.sizeError = null;
        const to = v === 'detail' ? 'large' : 'detail';
        this.log.info('dropouts: CarPlay map size ' + v + ' -> ' + to);
        if (!this.patchd.send({ cmd: 'cockpit-map-size', value: to })) return false;
        this.sizeWant = { to, at: this.mono() };
        this.emit('change');
        return true;
    }

    /* ---- pages ---- */
    /** A page of ours came on screen (true) or left it (false). */
    page(on) {
        this.pages = Math.max(0, this.pages + (on ? 1 : -1));
        if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
        if (this.pages) { this.logs.open(); this.patchd.open(); } else this._hideLater();
    }
    _hideLater() {
        this.hideTimer = setTimeout(() => {
            this.hideTimer = null;
            if (this.sizeWant !== null && this.mapSizeBusy()) { this._hideLater(); return; }      // hear how it ends
            this.patchd.close();
            if (!this.savePending && this.saveSent === null) this.logs.close();
        }, this.o.hideMs || HIDE_MS);
        if (typeof this.hideTimer.unref === 'function') this.hideTimer.unref();
    }
    stop() {
        [this.timer, this.hideTimer].forEach((t) => { if (t) clearTimeout(t); });
        this.timer = this.hideTimer = null;
        this.savePending = false;
        this.saveSent = null;
        this.logs.close();
        this.patchd.close();
    }
    /** What the pages show. */
    view() {
        const st = this.logsState, pt = this.patch;
        const saving = this.savePending || this.saveSent !== null || !!(st && st.saving);
        const list = st && Array.isArray(st.archives) ? st.archives : [];
        return {
            service: !!st, connecting: !st && this.logs.wanted && !this.logs.absent,
            saving, error: saving ? null : this.saveError || (st && st.error) || null, filesOk: this.filesOk,
            url: (st && typeof st.url === 'string' && st.url) || null, count: list.length, newest: list[0] || null,
            marks: this.events.filter((e) => e.type === 'mark').map((e) => e.at),
            silences: this.events.filter((e) => e.type === 'silence').map((e) => ({ at: e.at, sec: e.sec, unsure: !!e.unsure })),
            watchedMin: this.watchedMs ? Math.max(1, Math.round(this.watchedMs / 60000)) : 0,
            size: this.mapSize(), sizeBusy: this.mapSizeBusy(), sizeError: !!this.sizeError,
            sizeConnecting: !pt && this.patchd.wanted && !this.patchd.absent,
            sizePlanned: !!(pt && pt.cockpit_map_planned), sizePending: !!(pt && pt.cockpit_map_planned && pt.pending),
        };
    }
}

/* ---------------- texts the menu page and the QR page share ---------------- */
function saveErrorText(code, tr) {
    const known = { 'no-space': tr('not enough free space on the head unit'), 'too-large': tr('the file would be too large'),
        failed: tr('the logs service could not finish it'), 'no-service': tr('the logs service did not answer') };
    return tr('Not saved') + ': ' + (known[code] || code);
}
function serviceText(view, tr) {
    return view.connecting ? tr('Connecting...') : tr('Logs service not reachable: is Maps on cluster installed?');
}
/** The state of the saved files in one line; { text, kind: 'busy' | 'bad' | 'good' }. */
function filesText(view, tr) {
    if (view.saving) return { text: tr('Saving, about a minute...'), kind: 'busy' };
    if (view.error) return { text: saveErrorText(view.error, tr), kind: 'bad' };
    if (!view.service) return { text: serviceText(view, tr), kind: view.connecting ? 'busy' : 'bad' };
    if (!view.newest) return { text: tr('No file saved yet: press "Music just cut out" first'), kind: 'busy' };
    const name = view.newest.name + ' (' + Math.max(1, Math.round(view.newest.size / 1024)) + ' KB)';
    return view.filesOk ? { text: tr('Newest file') + ': ' + name, kind: 'good' } : { text: tr('Saved without the Cockpit+ report') + ': ' + name, kind: 'busy' };
}
/** The last silences; without any, how long the link was watched ('--': not at all, so nothing is known). */
function silencesText(view, count, clock, tr) {
    if (view.silences.length) return view.silences.slice(-count).map((e) => clock(e.at) + ' (' + e.sec + ' s' + (e.unsure ? '?' : '') + ')').join('  ');
    return view.watchedMin ? tr('none in {n} min').replace('{n}', view.watchedMin) : '--';
}
function sizeText(view, tr) {
    return view.size ? tr(view.size === 'large' ? 'larger, as 0.9.22' : 'more map') : '--';
}
function sizeNote(view, tr) {
    if (view.sizeBusy) return tr('Changing...');
    if (view.sizeError) return tr('Not changed: try again in a minute');
    if (view.sizeConnecting) return tr('Connecting...');
    if (!view.size) return tr('Needs Maps on cluster tool 2.9.9 or newer');
    if (!view.sizePlanned) return tr('The CarPlay patch is off in Maps on cluster');
    return view.sizePending ? tr('Restart the head unit to apply it') : tr('Press to switch; applies after a head unit restart');
}

/* ---------------- the QR page ---------------- */
const PAGE_W = 1600, PAGE_H = 520;

/** text's QR code, black on white with its quiet zone, in the box of side px at x, y: whole pixels a module. */
function drawQr(cv, text, x, y, side) {
    const q = qr.encode(Buffer.from(text, 'utf8'), { ecl: 'M' });
    const n = q.size + 8, px = Math.floor(side / n);
    cv.fillRect(x, y, side, side, '#ffffff');
    const ox = x + Math.floor((side - q.size * px) / 2), oy = y + Math.floor((side - q.size * px) / 2);
    for (let j = 0; j < q.size; j++) {
        for (let i = 0; i < q.size; i++) if (q.get(i, j)) cv.fillRect(ox + i * px, oy + j * px, px, px, '#000000');
    }
    return px;
}

function wrap(cv, text, size, maxW, opts) {
    // break at spaces, and between CJK characters
    const parts = String(text).match(/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]|[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+|\s+/g) || [];
    const out = [];
    let line = '';
    parts.forEach((p) => {
        if (line && cv.textWidth((line + p).trim(), size, opts) > maxW) { out.push(line.trim()); line = p.trim() ? p : ''; } else line += p;
    });
    if (line.trim()) out.push(line.trim());
    return out;
}

/**
 * The page into a kit Canvas of PAGE_W x PAGE_H: the code, what to do, and the main facts as text, so that even a
 * photo of the screen is a report. info: { version, wifi (the band as text), wifiBand, offsetMin, nowMs }; tr translates.
 */
function drawQrPage(cv, view, info, tr) {
    const lit = { literal: true }, bold = { literal: true, font: 'bold' };
    cv.clear('#0b0f16');
    const side = 440, x0 = 40, y0 = 40;
    if (view.url) drawQr(cv, view.url, x0, y0, side);
    else {
        cv.fillRect(x0, y0, side, side, '#1c2430');
        const msg = view.service ? tr('Turn on the car\'s Wi-Fi hotspot; the code then shows here') : serviceText(view, tr);
        wrap(cv, msg, 30, side - 60, lit).forEach((l, i) => cv.text(l, x0 + side / 2, y0 + 190 + i * 44, 30, '#e6edf5', { literal: true, align: 'center' }));
    }
    const tx = x0 + side + 50, tw = PAGE_W - 30 - tx;
    let y = 80;
    // one line is made smaller until it fits whole (the car's own fonts are wider or narrower than ours)
    const put = (text, size, col, step, maxLines, opts) => {
        const f = opts || lit;
        let px = size;
        while (maxLines === 1 && px > 14 && cv.textWidth(text, px, f) > tw) px--;
        wrap(cv, text, px, tw, f).slice(0, maxLines).forEach((l) => {
            if (y < PAGE_H - 6) cv.text(l, tx, y, px, col, f);
            y += step;
        });
    };
    put(tr('Music dropout file'), 42, '#ffffff', 56, 1, bold);
    [tr('1. Park, then connect the phone to the car\'s Wi-Fi hotspot'), tr('2. Scan the code and download the newest file'), tr('3. Send that file for analysis')]
        .forEach((l) => put(l, 31, '#e6edf5', 42, 2));
    y += 8;
    const files = filesText(view, tr);
    put(files.text, 28, files.kind === 'busy' ? '#ffd166' : files.kind === 'bad' ? '#ff7b72' : '#7ee787', 38, 1);
    if (view.url) put(view.url, 24, '#9fb3c8', 38, 1);
    const clock = (ms) => hms(ms, info.offsetMin, info.nowMs);
    [
        'Cockpit+ ' + (info.version || '?') + '  |  ' + (info.wifi || ''),
        tr('Marked dropouts') + ': ' + (view.marks.slice(-4).map(clock).join('  ') || tr('none')),
        tr('Phone link silent') + ': ' + silencesText(view, 3, clock, tr),
        tr('CarPlay map size') + ': ' + sizeText(view, tr) + (view.sizePending ? ' (' + tr('after restart') + ')' : ''),
    ].forEach((l) => put(l, 26, '#c3d0e0', 37, 1));
    if (info.wifiBand === '2.4') put(tr('2.4 GHz: the sound may cut out. Turn the iPhone\'s Wi-Fi off and on again'), 26, '#ffd166', 37, 1);
    return cv;
}

module.exports = { DropoutReport, LinkWatch, p2pRxBytes, drawQrPage, hms, filesText, silencesText, sizeText, sizeNote, PAGE_W, PAGE_H };
