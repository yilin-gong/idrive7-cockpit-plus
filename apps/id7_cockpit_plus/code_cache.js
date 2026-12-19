'use strict';
/**
 * code_cache.js - V8 code cache for the app's own modules (Node 8: vm.Script cachedData / produceCachedData).
 *
 * Node 8 compiles every module through vm.runInThisContext(wrapper, { filename }). For files of this app that
 * call is replaced by a vm.Script built with the cachedData saved on an earlier start, so V8 skips parsing and
 * compiling the module's top level (about two thirds of require() time on Node 8). The cache file name carries a
 * hash of the module source and the Node version, so a new app version or Node build never reads a stale entry;
 * V8 itself rejects data from another V8 version or flag set (cachedDataRejected), and then the module simply
 * compiles as before. Newer Node versions compile modules another way: there this is a no-op.
 *
 * Strict Node 8.16.2 (ES2017).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const stats = { hits: 0, rejected: 0, produced: 0, errors: 0, dir: '' };
let installed = false;

function defaultDir(appDir) {
    // same rule as kit/mgu.js DATA_DIR: <app root>/data when present, else the working directory
    const appRoot = path.resolve(appDir, '..', '..');
    const dataDir = fs.existsSync(path.join(appRoot, 'data')) ? path.join(appRoot, 'data') : process.cwd();
    return path.join(dataDir, 'v8cache');
}

function install(appDir, dir) {
    if (installed) return stats;
    installed = true;
    const root = path.resolve(appDir) + path.sep;
    const cacheDir = dir || process.env.COCKPIT_CODE_CACHE_DIR || defaultDir(appDir);
    stats.dir = cacheDir;
    let dirReady = false;
    const ensureDir = () => {
        if (!dirReady) { try { if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir); dirReady = true; } catch (e) { stats.errors++; } }
        return dirReady;
    };
    const used = Object.create(null);
    // entries of earlier app versions: drop them once start-up is long over
    const sweep = setTimeout(() => {
        fs.readdir(cacheDir, (err, names) => {
            if (err) return;
            // only stale versions of modules this run loaded: a module that is required later (lazily) keeps its entry
            const keysByMod = Object.create(null);
            Object.keys(used).forEach((u) => { const m = /^(.*)\.([0-9a-f]{16})\.v8c$/.exec(u); if (m) (keysByMod[m[1]] = keysByMod[m[1]] || []).push(m[2]); });
            names.forEach((n) => {
                // a write cut short by a power-off leaves its temp file behind
                if (/\.v8c\.\d+\.tmp$/.test(n) && n.indexOf('.' + process.pid + '.tmp') < 0) { fs.unlink(path.join(cacheDir, n), () => {}); return; }
                const m = /^(.*)\.([0-9a-f]{16})\.v8c$/.exec(n);
                if (m && !used[n] && keysByMod[m[1]] && keysByMod[m[1]].indexOf(m[2]) < 0) fs.unlink(path.join(cacheDir, n), () => {});
            });
        });
    }, 60000);
    if (sweep && typeof sweep.unref === 'function') sweep.unref();
    const orig = vm.runInThisContext;
    vm.runInThisContext = function (code, options) {
        const filename = options && typeof options === 'object' ? options.filename : null;
        if (typeof code !== 'string' || typeof filename !== 'string' || filename.indexOf(root) !== 0 || !/\.js$/.test(filename)) {
            return orig.apply(this, arguments);
        }
        let file = null;
        let cached;
        try {
            const key = crypto.createHash('sha1').update(process.version).update('\0').update(code).digest('hex').slice(0, 16);
            file = path.join(cacheDir, path.basename(filename) + '.' + key + '.v8c');
            used[path.basename(file)] = true;
            cached = fs.readFileSync(file);
        } catch (e) { cached = undefined; }
        let script;
        try {
            script = new vm.Script(code, {
                filename, lineOffset: options.lineOffset || 0, displayErrors: options.displayErrors !== false,
                cachedData: cached, produceCachedData: !cached,
            });
        } catch (e) {
            if (cached) return orig.apply(this, arguments); // never let a cache problem stop a module from loading
            throw e;
        }
        if (cached) {
            if (script.cachedDataRejected) {
                stats.rejected++;
                fs.unlink(file, () => {});
            } else {
                stats.hits++;
            }
        } else if (file && script.cachedDataProduced && script.cachedData) {
            stats.produced++;
            // off the start-up path: written in the background, used from the next start on
            const tmp = file + '.' + process.pid + '.tmp';
            if (ensureDir()) fs.writeFile(tmp, script.cachedData, (err) => {
                if (err) { stats.errors++; return; }
                fs.rename(tmp, file, () => {});
            });
        }
        return script.runInThisContext({ displayErrors: options.displayErrors !== false });
    };
    return stats;
}

module.exports = { install, stats };
