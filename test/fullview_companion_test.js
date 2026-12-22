#!/usr/bin/env node
/**
 * Unit & integration tests for cockpit-fullview companion tool,
 * Schema 2 catalog.json output, and dual-package MGU Store tarballs.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const {
  PROFILE_NAME,
  buildCockpitProfileText,
  activate,
  deactivate
} = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_fullview.js'));
const { readTarEntries, verifyToolPackage, loadExtraCatalogEntries } = require(path.join(ROOT, 'release', 'build_catalog.js'));
const { patchIdriveApps } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
const { EventEmitter } = require('events');

const SAMPLE_ID7_CONF = [
  '# FullView ID7 profile',
  'fullview_mode = panel-safe',
  'panel_pos = 144,0',
  'shape_bottom = 408x168',
  'shape_top = 374x354',
  '',
  '[waze-on-cluster]',
  'speed_pod = 1',
  'guidance_pod = 1',
  'trip_pod = 1',
  'alert = 1',
  'units = km/h',
  ''
].join('\n');

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-fv-test-'));
}

function testBuildCockpitProfileDisablesPodsOnly() {
  const out = buildCockpitProfileText(SAMPLE_ID7_CONF);
  assert.ok(out.includes('fullview_mode = panel-safe'), 'preserves fullview_mode');
  assert.ok(out.includes('shape_top = 374x354'), 'preserves KOMBI4 top contour mask');
  assert.ok(out.includes('shape_bottom = 408x168'), 'preserves KOMBI4 bottom contour mask');
  assert.ok(out.includes('alert = 1'), 'preserves overspeed red halo alert');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(out), 'sets speed_pod = 0');
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(out), 'sets guidance_pod = 0');
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(out), 'sets trip_pod = 0');
}

function testActivateAndDeactivateWithExistingLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(path.join(wocDir, 'vehicles'), { recursive: true });
  fs.writeFileSync(path.join(wocDir, 'vehicles', 'ID7.conf'), SAMPLE_ID7_CONF, 'utf8');
  const origLocal = '# User custom settings\nunits = km/h\nhud_width_pct = 85\n';
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), origLocal, 'utf8');

  const actRes = activate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes(PROFILE_NAME));

  const generatedProfile = fs.readFileSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`), 'utf8');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(generatedProfile));

  const updatedLocal = fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8');
  assert.ok(updatedLocal.includes('units = km/h'), 'preserves existing local.conf settings');
  assert.ok(updatedLocal.includes('hud_width_pct = 85'), 'preserves hud setting');
  assert.ok(/^\s*fullview_profile\s*=\s*ID7-cockpit\s*$/m.test(updatedLocal));
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(updatedLocal));
  const featuresOut = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featuresOut), 'must enable hosted_vpp_scale in features.conf');
  assert.ok(/^\s*always_packed\s*=\s*1\s*$/m.test(featuresOut), 'must enable always_packed in features.conf');

  // Idempotent second activate must not overwrite .cockpit-bak backup
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), updatedLocal + '\nspeed_pod = 0\n', 'utf8');
  activate({ wocDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak'), 'utf8'), origLocal);

  const deactRes = deactivate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8'), origLocal);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`)), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'cockpit-fullview.state.json')), false);

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.length >= 2 && calls.every((c) => c === 'systemctl try-restart waze-on-cluster.service'));

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testRepairAndRestoreStaleClusterRenderLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const crDir = path.join(tmp, 'cluster-render');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(wocDir, { recursive: true }); // open-source woc: no vehicles/ID7.conf
  fs.mkdirSync(crDir, { recursive: true });
  const staleCr = 'panel_scene_id = 0x010004f0\npanel_fallback_scene_id = 0x01000400\n';
  fs.writeFileSync(path.join(crDir, 'cluster-render.local.conf'), staleCr, 'utf8');

  const actRes = activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes('repaired stale cluster-render.local.conf'), 'must report stale cluster-render repair');
  const repaired = fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_scene_id\s*=\s*0x010004f8\s*$/m.test(repaired), 'must repair panel_scene_id to 0x010004f8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(repaired), 'must configure panel_yield_slots = 0x202 for steering-wheel Phone/Media list');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(repaired), 'must configure hud_yield_slots = 0x321,0x322 for HUD calls/lists');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(repaired), 'must configure panel_linger_ms = 300 for fast call yield');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);
  const featOpen = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featOpen) && /^\s*always_packed\s*=\s*1\s*$/m.test(featOpen), 'open-source woc without vehicles/ID7.conf must still get features.conf acceleration');

  // Idempotent second run must not clobber backup
  activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);

  const deactRes = deactivate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8'), staleCr);
  assert.strictEqual(fs.existsSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');

  // Fresh cluster-render dir without pre-existing cluster-render.local.conf: creates it and removes it cleanly on deactivate
  const crFreshDir = path.join(tmp, 'cluster-render-fresh');
  fs.mkdirSync(crFreshDir, { recursive: true });
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  const freshConf = fs.readFileSync(path.join(crFreshDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(freshConf), 'fresh crDir must get panel_yield_slots = 0x202');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(freshConf), 'fresh crDir must get hud_yield_slots = 0x321,0x322');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(freshConf), 'fresh crDir must get panel_linger_ms = 300');
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog }); // idempotent second call
  deactivate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.existsSync(path.join(crFreshDir, 'cluster-render.local.conf')), false, 'deactivate must remove newly generated cluster-render.local.conf');

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.includes('systemctl try-restart cluster-render.service'), 'must try-restart cluster-render.service');
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testActivateNoOpWhenWazeAbsent() {
  const tmp = mkTempDir();
  const missingWoc = path.join(tmp, 'does-not-exist');
  const missingCr = path.join(tmp, 'cr-absent');
  const res = activate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(res.status.includes('skipped'));
  assert.strictEqual(fs.existsSync(missingWoc), false);
  const deact = deactivate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(deact.status.includes('nothing to restore'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testAppRequiresAndSchema2Catalog() {
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'app.json'), 'utf8'));
  assert.strictEqual(appJson.requires['cluster-render'], '2.9.12');
  assert.strictEqual(appJson.requires['waze-on-cluster'], '2.9.9');
  assert.strictEqual(appJson.requires['cockpit-fullview'], '1.1.0');

  const dryRes = childProcess.execFileSync(
    process.execPath,
    [path.join(ROOT, 'release', 'build_catalog.js'), '--repo', 'Hyperionism/idrive7-cockpit-plus', '--dry-run'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.ok(dryRes.includes('Schema 2 catalog.json'));

  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'catalog.json'), 'utf8'));
  assert.strictEqual(catalog.schema, 2);
  assert.ok(Array.isArray(catalog.components), 'Schema 2 catalog components must be an array');
  assert.strictEqual(catalog.components.length, 2);

  const toolEntry = catalog.components.find((c) => c.id === 'cockpit-fullview');
  const appEntry = catalog.components.find((c) => c.id === 'id7_cockpit_plus');
  assert.ok(toolEntry && toolEntry.kind === 'tool' && toolEntry.artifact && toolEntry.artifact.sha256);
  assert.ok(appEntry && appEntry.kind === 'app' && appEntry.artifact && appEntry.artifact.sha256);
  assert.ok(toolEntry.texts && toolEntry.texts['zh-CN'] && toolEntry.texts['zh-CN'].title, 'tool catalog entry must include zh-CN texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-CN'] && appEntry.texts['zh-CN'].title, 'app catalog entry must include zh-CN texts');
  assert.ok(toolEntry.texts && toolEntry.texts['zh-TW'] && toolEntry.texts['zh-TW'].title, 'tool catalog entry must include zh-TW texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-TW'] && appEntry.texts['zh-TW'].title, 'app catalog entry must include zh-TW texts');
  assert.strictEqual(appEntry.requires['cockpit-fullview'], toolEntry.version);

  const toolTgz = path.join(ROOT, 'dist', toolEntry.artifact.name);
  const verifiedTool = verifyToolPackage(toolTgz);
  assert.strictEqual(verifiedTool.id, 'cockpit-fullview');
  const entries = readTarEntries(toolTgz);
  assert.ok(entries.has('component.json'));
  assert.ok(entries.has('files/cockpit_fullview.js'));

  const mguStoreMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'mgu-store.json'), 'utf8'));
  assert.ok(mguStoreMeta.apps && mguStoreMeta.apps.id7_cockpit_plus);
}

function testFullviewUpstreamPatcherAndExtraCatalog() {
  const tmp = mkTempDir();
  const idriveRoot = path.join(tmp, 'idrive-apps');
  const crDir = path.join(idriveRoot, 'native', 'cluster-render');
  const wocDir = path.join(idriveRoot, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(idriveRoot, 'apps', 'robertn_waze_cluster');
  fs.mkdirSync(path.join(crDir, 'kit'), { recursive: true });
  fs.mkdirSync(path.join(crDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'patch'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'package'), { recursive: true });

  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'constexpr uint32_t kMapAreaWidth = 1088;\nconstexpr uint32_t kMapAreaHeight = 480;\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";\n', 'utf8');
  const origAtlas = 'const char *const kAtlasFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";\n';
  const origBlock = 'const char *const kBlockFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";\n';
  fs.writeFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), origAtlas, 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), origBlock, 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.h'), [
    'struct VideoEdge {',
    '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
    '    bool on() const { return top || bottom; }',
    '    bool operator==(const VideoEdge &o) const',
    '    {',
    '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
    '    }',
    '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
    '};',
    'extern const char *const kEdgeAtlasFragmentShader;',
    'std::string edge_block_shader(bool indexed);',
    'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
    '    void make_edge_quads();',
    '    void drop_edge_quads();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.cpp'), [
    'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
    'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
    'bool VideoLayer::make_atlas_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    atlas_quad_ = g->quad(atlas_effect_, drawn_params().rect);',
    '    return atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
    '           g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
    '}',
    '',
    'bool VideoLayer::make_block_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    block_quad_ = g->quad(block_effect_, drawn_params().rect);',
    '    return block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
    '           (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
    '           g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
    '}',
    '',
    'void VideoLayer::drop_quads()',
    '{',
    '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
    '    if (block_quad_) g_->drop_quad(block_quad_);',
    '    drop_edge_quads();',
    '}',
    '',
    'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect)',
    '{',
    '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])))',
    '        return false;',
    '    edge_ = e;',
    '    edge_fx_[0] = atlas_effect;',
    '    edge_fx_[1] = block_effect;',
    '    if (g_) {',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    return true;',
    '}',
    '    blocks_shown_ = parked_ = false;',
    '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    set_opacity();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.h'), [
    '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */',
    '    bool edge_tried_ = false;',
    '    bool edge_effects();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.cpp'), [
    '    for (int fx : edge_fx_)',
    '        if (fx) gpu_->drop_effect(fx);',
    '    return edge_fx_[0] != 0;',
    '}',
    '                if (ed.on() && !edge_effects())',
    '                    ed = VideoEdge();',
    '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
    '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {',
    'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
    'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'server.cpp'), [
    '{"host_edge", "1"},',
    '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
    '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
    '    double ev[5] = {0, 0, 0, 0, 0};',
    '    for (size_t i = 0; i < 5; i++)',
    '    h.edge.dim = (uint32_t)ev[3];',
    '    h.edge.blur = (uint32_t)ev[4];'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'component.json'), JSON.stringify({ id: 'cluster-render', kind: 'tool', version: '0.8.13' }), 'utf8');
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'tex_size = 1088x480\nhosted_vpp_scale = 0\nalways_packed = 0\nidle_ms = 60000\nstall_ms = 6000\n', 'utf8');
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'patchd.js'),
    "function planArgs(panel, mode) {\n    var args = ['--panel', panel];\n    return args;\n}\nvar keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;\n" + [
      "var AA_CARD_FILE = path.join(STATE_DIR, 'aa-card');",
      'function status() {',
      '        msg.own_settings = ownSettings();',
      '        ensureViewFiles();',
      '}',
      'function handle(msg, sock) {',
      "    if (msg.cmd === 'apply' || msg.cmd === 'revert') {",
      '        var panel = msg.panel;',
      '    }',
      '}',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.mkdirSync(path.join(wocDir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(wocDir, 'tools', 'collect-logs.sh'), '#!/bin/sh\ncopy "$ROOT/var/opt/waze-on-cluster/boot-recovery.json" boot-recovery.json\n', 'utf8');
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'carplay_patch.js'),
    [
      'var RES_DEFAULT = { w: 1088, h: 480, mmw: 138, mmh: 61 };',
      'function resState(buf, r) {',
      '    var g = readRes(buf, r);',
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      '    return ours;',
      '}',
      'function resFor(panel, res, safe, mapAlone) {',
      '    var w = 1632, h = 720, d = { safew: 100, safeh: 100, safex: 0, safey: 0 };',
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      '    return g;',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.h'),
    'class MapFeed {\n    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */\n};\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.cpp'),
    [
      'namespace {',
      'const char *const kNotTaken = "the cluster renderer does not take it";',
      '',
      '}  // namespace',
      '    } else if (cfg_.target == "hud" && cfg_.scale_down) {',
      '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
      '        shape_.black = cfg_.hud_black_background;',
      '    }',
      'void MapFeed::poll(int64_t now_ms) {',
      '    send_pending(now_ms);',
      '    if (connected_ && !client_.connected()) {',
      '    }',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(wocDir, 'component.json'), JSON.stringify({ id: 'waze-on-cluster', kind: 'tool', version: '0.14.15', requires: { 'cluster-render': '0.5.3' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'release.json'), JSON.stringify({ requires: { 'waze-on-cluster': '0.14.2' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'package', 'package.json'), JSON.stringify({ name: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'mgu-app.json'), JSON.stringify({ id: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(
    path.join(wocAppDir, 'src', 'waze_cluster_control.js'),
    "const SIZE = '1088x480';\nconst SAFE = '504x368+286+72';\nfunction _outdated(ps) { return !!((ps.mode && ps.mode !== 'avb') || (ps.panel && ps.panel !== 'high') || (ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'); }\n",
    'utf8'
  );

  const res = patchIdriveApps(idriveRoot);
  assert.strictEqual(res.clusterRenderVersion, '2.9.12');
  assert.strictEqual(res.wazeOnClusterVersion, '2.9.9');
  assert.strictEqual(res.robertnWazeAppVersion, '0.8.0');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), 'utf8'), origAtlas, 'kit/yuv_atlas.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), 'utf8'), origBlock, 'kit/block_pack.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('kMaskAtlasFragmentShader'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('masked_quads_'));
  const vlCppOut = fs.readFileSync(path.join(crDir, 'src', 'video_layer.cpp'), 'utf8');
  assert.ok(vlCppOut.includes('if (ma <= 0.002) discard;'));
  assert.ok(vlCppOut.includes('ax < 620.0 - fPx * 1.4') && vlCppOut.includes('-42.11') && vlCppOut.includes('topY = 86.0 + 26.0 * tTop * tTop') && vlCppOut.includes('botY = 606.0 - 8.0 * tBot * tBot') && vlCppOut.includes('dayBoost') && vlCppOut.includes('fSide') && vlCppOut.includes('fTop') && vlCppOut.includes('fBot'));
  assert.ok(vlCppOut.includes('halfW = 560.0 - 220.0 * aDy') && vlCppOut.includes('sqrt(dy * dy + 0.025)') && !vlCppOut.includes('leftX = 612.0') && vlCppOut.includes('112.0 - wy') && vlCppOut.includes('wy - 608.0'));
  assert.ok(vlCppOut.includes('VideoLayer::set_mask()'));
  assert.ok(vlCppOut.includes('(!atlas_quad_ && !block_quad_)'));
  assert.ok(vlCppOut.includes('(atlas_quad_ || block_quad_)'));
  assert.ok(vlCppOut.includes('if (p_.always_packed)\n        masked_quads_ = ok && masked;'));
  assert.ok(vlCppOut.includes('p_.always_packed ? (mask_fx_[1] != 0)'));
  assert.ok(vlCppOut.includes('bank_quads(block_buf_[block_bank_]);'), 'a rebuilt packed quad returns to its bank through bank_quads');
  assert.strictEqual(vlCppOut.split('(!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1))').length - 1, 1, 'masked block quads keep the indexed flag');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('std::string edge_block_shader(bool indexed);\nextern const char *const kMaskAtlasFragmentShader;'));
  const mfOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.cpp'), 'utf8');
  assert.ok(mfOut.includes('COCKPIT_NATIVE_MAP_ZOOM') && mfOut.includes('read_cockpit_native_zoom_pct()') && mfOut.includes('remake_layer()'));
  const mfhOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.h'), 'utf8');
  assert.ok(mfhOut.includes('native_zoom_pct_') && mfhOut.includes('last_zoom_check_ms_'));
  const cpOut = fs.readFileSync(path.join(wocDir, 'patch', 'carplay_patch.js'), 'utf8');
  assert.ok(cpOut.includes('COCKPIT_PROPORTIONAL_MM') && cpOut.includes('w === 1632 && h === 720') && cpOut.includes('207') && cpOut.includes('92'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('Compositor::mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('h.edge.any()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('ed.has_mask() && (video->dictionary() || !mask_effects())'), 'no mask over an indexed map');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('int edge_fx_[3] = {};'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8').includes('"host_mask"'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(crDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'package', 'package.json'), 'utf8')).version, '0.8.0');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'mgu-app.json'), 'utf8')).version, '0.8.0');
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("ps.res !== '1632x720'"));
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("ps.safe !== '560x500+536+110'"));
  const patchdOut = fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8');
  assert.ok(patchdOut.includes("560x500+536+110"));
  assert.ok(patchdOut.includes("'840x570+396+40'") && patchdOut.includes("'690x490+380+110'") && patchdOut.includes("'504x368+286+72'") && patchdOut.includes("'8x368+534+72'") && patchdOut.includes("'12x552+801+108'"));
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'utf8').includes('kMaxMapTexWidth = 1632'));
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'utf8').includes('tex_h > kMaxMapTexHeight'));
  assert.ok(/^\s*tex_size\s*=\s*1632x720\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*idle_ms\s*=\s*600000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*stall_ms\s*=\s*60000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*always_packed\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitFullviewResArgs'));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitMigrateKeepArgs'));

  // The driver's CarPlay map size: patchd takes and reports it, never restarting carplay for it; resFor reads it
  assert.ok(patchdOut.includes("msg.cmd === 'cockpit-map-size'") && patchdOut.includes('msg.cockpit_map_size = cockpitMapSize();'));
  assert.ok(patchdOut.includes("inmem.makePlan('carplay', crec.args || []") && patchdOut.includes("activate(CP, 'apply', true, cb);"), 'planned again without a carplay restart');
  assert.ok(patchdOut.includes("inmem.update('carplay', { proven: true, trial: false })"), 'a proven patch stays proven');
  assert.ok(patchdOut.indexOf("msg.cmd === 'cockpit-map-size'") < patchdOut.indexOf("msg.cmd === 'apply'"));
  const sizeDir = path.join(tmp, 'woc-state');
  fs.mkdirSync(sizeDir, { recursive: true });
  const sizeEnv = { WOC_STATE_DIR: sizeDir };
  const resFor = new Function('fs', 'path', 'process', cpOut + '\nreturn resFor;')(fs, path, { env: sizeEnv });
  const mm = () => { const g = resFor('high', '1632x720'); return g.mmw + 'x' + g.mmh; };
  assert.strictEqual(mm(), '207x92', 'no choice saved: more map');
  fs.writeFileSync(path.join(sizeDir, 'cockpit-map-size'), 'large\n');
  assert.strictEqual(mm(), '138x61', 'larger map: the size 0.9.22 advertised');
  sizeEnv.COCKPIT_MAP_SIZE = 'detail';
  assert.strictEqual(mm(), '207x92', 'the size patchd is changing to wins over the saved one');
  delete sizeEnv.COCKPIT_MAP_SIZE;
  fs.writeFileSync(path.join(sizeDir, 'cockpit-map-size'), 'nonsense');
  assert.strictEqual(mm(), '207x92');
  const collect = fs.readFileSync(path.join(wocDir, 'tools', 'collect-logs.sh'), 'utf8');
  assert.ok(collect.includes('/dev/shm/cockpit-plus-*') && collect.includes('copy "$d/$f" "cockpit-$f"') && collect.includes('boot-recovery.json" boot-recovery.json'));

  // Verify loadExtraCatalogEntries merges upstream-built tool & app artifacts cleanly
  const upDir = path.join(tmp, 'upstream-out');
  const distTmp = path.join(tmp, 'dist-out');
  fs.mkdirSync(upDir, { recursive: true });
  fs.mkdirSync(distTmp, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'cluster-render@2.9.0.tgz'), 'cr-tgz');
  fs.writeFileSync(path.join(upDir, 'extra.json'), JSON.stringify({
    components: [{
      id: 'cluster-render',
      kind: 'tool',
      title: 'Cluster renderer',
      description: 'FullView renderer',
      version: '2.9.0',
      artifact: { name: 'cluster-render@2.9.0.tgz' },
      mguHmi: ['ID7']
    }]
  }));
  const merged = loadExtraCatalogEntries([path.join(upDir, 'extra.json')], 'https://github.com/Hyperionism/idrive7-cockpit-plus/releases/download/v0.9.6', distTmp);
  assert.strictEqual(merged.entries.length, 1);
  assert.strictEqual(merged.entries[0].artifact.url, 'https://github.com/Hyperionism/idrive7-cockpit-plus/releases/download/v0.9.6/cluster-render@2.9.0.tgz');
  assert.strictEqual(fs.existsSync(path.join(distTmp, 'cluster-render@2.9.0.tgz')), true);

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testOverlayRendererFullviewMapHost() {
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  assert.ok(fs.existsSync(path.join(builtJsDir, 'overlay_renderer.js')), 'run build.py --stub-sdk before fullview_companion_test.js');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits, decodeCarUnits } = require(path.join(builtJsDir, 'units.js'));

  const calls = { hosts: [], unhosts: [], effects: [], sets: [], uniforms: [] };
  class StubCR extends EventEmitter {
    constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.renderState = true; }
    connect() { this.emit('ready'); }
    close() {}
    image() { return this._next++; }
    effect(opts) { const ref = this._next++; calls.effects.push(Object.assign({ ref }, opts)); return ref; }
    pixels() { return true; }
    set(ref, opts) { calls.sets.push({ ref, opts }); }
    uniform(ref, name, values) { calls.uniforms.push({ ref, name, values }); }
    host(into, opts) { calls.hosts.push({ into, opts }); }
    unhost(target) { calls.unhosts.push(target); }
  }

  const r = new OverlayRenderer({ ClusterRender: StubCR, allowPanel: true });
  r.connect();
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  const model = { units, profile, telemetry: { speedKmh: 62, gear: 3 }, efficiency: {} };

  // 1a. Cold-boot guard: before hosting state reports 'live', auto redrawn speed stays hidden so OEM speed is not covered
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 960);
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'cold-boot guard must suppress auto speed before map hosting is live');

  // 1b. Once hosting reports live, default fullview_dials sends cropped 1632x540 (y=76..616) mask_mode: 1 and auto-enables speed overlay
  r.cr.emit('hosting', 'map', { state: 'live' });
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 1000);
  assert.ok(calls.hosts.length >= 1);
  const lastHost = calls.hosts[calls.hosts.length - 1];
  assert.strictEqual(lastHost.into, 'panel');
  assert.deepStrictEqual(lastHost.opts, {
    target: 'map', x: 144, y: 76, w: 1632, h: 540, src_x: 0, src_y: 50, src_w: 1088, src_h: 360, shown: 1, mask_mode: 1, mask_feather: 52
  });
  assert.strictEqual(calls.effects.length, 0, 'video-shader cutout must NOT create any separate effect layer');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true, 'speed overlay auto-enables in calibrated fullview_dials mode once map is live');

  // 2. Legacy fullview normalizes to fullview_dials (mask_mode: 1) and adjusts tight/wide feathering
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview', mapBezelFeather: 'tight' }, 1040);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 36);
  assert.strictEqual(r.lastSummary.hostModeActive, 'fullview_dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true);

  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'wide' }, 1080);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 84);

  // 2b. Custom feather width ('custom' + mapBezelFeatherCustomPx = 44 -> sends mask_feather: 44)
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 44 }, 1090);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 44);

  // 3. Center Small Map ('center_panel' / legacy 'center') unhosts map to native 0x100 (authentic OEM trapezoid cutout)
  // while keeping panel 0x203 active (outer vitals + self-drawn BC right_widget) and NOT auto-enabling redrawn speed!
  const unhostsBeforeCenter = calls.unhosts.length;
  r.render(model, { enabled: true, mapHostMode: 'center_panel', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 72 }, 1100);
  assert.strictEqual(r.lastSummary.isCenterPanelMode, true);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.ok(calls.unhosts.length > unhostsBeforeCenter && calls.unhosts[calls.unhosts.length - 1] === 'map', 'center_panel must unhost map to native 0x100');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'Center Small Map must use native OEM speed by default (auto)');
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off', 'center_panel keeps Cockpit+ BC right_widget active');

  // 3b. Engine-off in center_panel stays cleanly in native 0x100 + 0x203 right_widget (zero shader standby jump)
  const parkedCenterModel = { units, profile, telemetry: { speedKmh: 0, rpm: 0, stage: null, navRouteActive: true }, efficiency: {} };
  r.render(parkedCenterModel, { enabled: true, mapHostMode: 'center_panel' }, 1130);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false);
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off');

  // 3c. Pure Stock Mode ('native' / legacy 'off') releases panel 0x203 and unhosts to 0x100 in BOTH driving & engine-off
  // so BMW KOMBI4 restores genuine stock 0x100 map + 0x200 right BC card!
  for (const mTest of [model, parkedCenterModel]) {
    r.render(mTest, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'native', clusterSpeedOverlay: 'on' }, 1160);
    assert.strictEqual(r.lastSummary.isPureNativeMode, true);
    assert.strictEqual(r.lastSummary.nativePanelReleased, true);
    assert.strictEqual(r.lastSummary.panelAllowed, false);
    assert.strictEqual(r.lastSummary.hostModeActive, 'native');
    assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
    assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
    assert.strictEqual(r.lastSummary.showClusterSpeed, false);
    assert.ok(calls.unhosts.includes('map'), 'Pure Stock Mode must unhost back to 0x100');
    for (const lname of ['corner_left', 'corner_right', 'below_speed', 'right_widget', 'speed']) {
      if (r.layers[lname]) assert.strictEqual(r.layers[lname].visible, false, `${lname} must be hidden in Pure Stock Mode`);
    }
  }

  // 4. Disabled unhost check
  r.render(model, { enabled: false, clusterSlotMode: 'panel_only', mapHostMode: 'native' }, 1200);
  assert.ok(calls.unhosts.length >= 1 && calls.unhosts.every((t) => t === 'map'), 'unhost must follow real ClusterRender.unhost(target) 1-arg signature');
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(calls.effects.length, 0);

  // 4. Metric unit inference when car reports Celsius temperature without explicit distance enum
  const partialMetric = decodeCarUnits({ unitOfMeasurementTemperature: 1 });
  assert.strictEqual(partialMetric.tempUnit, 'C');
  assert.strictEqual(partialMetric.distUnit, 'km', 'Celsius-only car signal must infer km distance unit');
  assert.strictEqual(partialMetric.speedUnit, 'kmh', 'Celsius-only car signal must infer km/h speed unit');
  const resolvedPartial = resolveUnits({ unitSystem: 'auto' }, partialMetric);
  assert.strictEqual(resolvedPartial.speedUnit, 'kmh');
  assert.strictEqual(resolvedPartial.distUnit, 'km');
  r.close();
}

function testClusterWidgetPlateToggles() {
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));

  const r = new OverlayRenderer({ allowPanel: true });
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  // Use real NavTracker.snapshot() shape: `guide` is the provider string ('CAR_PLAY'), `show` is the maneuver object!
  const routeHudNav = {
    routeActive: true,
    turnDistMeters: 180,
    guide: 'CAR_PLAY',
    lanes: { lanes: [{ follow: 'RIGHT', others: [], hi: true, info: 'NONE' }], markers: ['DASHED', 'DASHED'], rec: 0 },
    eta: { text: '14:20', remainSec: 600, remainMeters: 5400 },
    show: { kind: 'turn', dir: 'RIGHT', dist: '180', unit: 'm', road: 'Test Road', src: 'events' }
  };
  const model = {
    units,
    profile,
    telemetry: { speedKmh: 62, gear: 3, stage: 'D', navRouteActive: true, hudNav: routeHudNav },
    efficiency: {}
  };

  function pxAt(cv, x, y) {
    const o = (y * cv.w + x) * 4;
    return [cv.d[o], cv.d[o + 1], cv.d[o + 2], cv.d[o + 3]];
  }
  function countNonZero(cv) {
    let n = 0;
    for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 40) n++;
    return n;
  }

  // 1. Default plate configuration: speed frameless, nav widgets light translucent glass ('glass_light', neutral RGB)
  r.render(model, { enabled: true, mapHostMode: 'fullview_dials', clusterSpeedOverlay: 'on' }, 2000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must read maneuver from hn.show when hn.guide is provider string');
  assert.strictEqual(r.layers.guidance_turn_card.rect.y, 18, 'turn card relocated into 5AU top-center pocket');
  assert.strictEqual(r.layers.lane_guidance, undefined, 'cluster lane_guidance layer must be removed (stock OEM cluster lanes used)');
  assert.strictEqual(pxAt(r.layers.speed.cv, 24, 10)[3], 0, 'speed default frameless body sample must be transparent');
  assert.strictEqual(pxAt(r.layers.guidance_turn_card.cv, 6, 10)[3], 0, 'auto_fit turn card outer left margin must stay transparent');
  for (const name of ['guidance_turn_card', 'eta_pill']) {
    const cv = r.layers[name].cv;
    const p = pxAt(cv, Math.round(cv.w / 2), 10);
    assert.ok(p[3] >= 80 && p[3] <= 130, `${name} glass_light plate must be lighter translucent (got alpha=${p[3]})`);
    assert.ok(Math.abs(p[2] - p[0]) <= 14, `${name} glass plate must be neutral charcoal without blue tint (rgb=${p.slice(0, 3).join(',')})`);
  }

  // 2. Test deep 'glass', frosted 'glass_frost', 'outline_only', and frameless 'none' plate styles
  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'glass',
    turnCardPlate: 'glass_frost',
    etaPillPlate: 'outline_only'
  }, 2100);
  const spGlass = pxAt(r.layers.speed.cv, 24, 10);
  assert.ok(spGlass[3] >= 160 && Math.abs(spGlass[2] - spGlass[0]) <= 14, 'speed glass plate must render cleanly with neutral deep fill');
  const tcFrost = pxAt(r.layers.guidance_turn_card.cv, Math.round(r.layers.guidance_turn_card.cv.w / 2), 10);
  assert.ok(tcFrost[3] >= 105 && tcFrost[3] <= 165 && tcFrost[0] >= 20, `turnCardPlate=glass_frost must render smoky lighter plate (got rgba=${tcFrost.join(',')})`);
  const epOutline = pxAt(r.layers.eta_pill.cv, 40, 10);
  assert.ok(epOutline[3] <= 28, `etaPillPlate=outline_only interior must stay nearly transparent (got alpha=${epOutline[3]})`);
  assert.ok(countNonZero(r.layers.eta_pill.cv) > 200, 'etaPillPlate=outline_only must still render outline/glyphs');

  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'none',
    turnCardPlate: 'none',
    etaPillPlate: 'none'
  }, 2200);
  for (const name of ['guidance_turn_card', 'eta_pill']) {
    const cv = r.layers[name].cv;
    assert.strictEqual(pxAt(cv, Math.round(cv.w / 2), 10)[3], 0, `${name} frameless background sample must be transparent`);
    assert.ok(countNonZero(cv) > 200, `${name} frameless mode must still render foreground glyphs`);
  }

  // 3. When hn.show is null (even though hn.guide === 'CAR_PLAY'), turn card MUST stay hidden instead of drawing placeholder '-- / Ahead'
  const noManeuverModel = Object.assign({}, model, {
    telemetry: Object.assign({}, model.telemetry, {
      hudNav: Object.assign({}, routeHudNav, { show: null })
    })
  });
  r.render(noManeuverModel, { enabled: true, clusterSlotMode: 'panel_only', turnCardTriggerM: 'always' }, 6000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, false, 'turn card must hide cleanly when hn.show is null');
  r.close();
}

function testSimplifiedChineseLocaleAndPackage() {
  // After testAppRequiresAndSchema2Catalog ran build_catalog.js (default --language en with full multi-lang RHMI),
  // inspect the built package tarball & staged files for genuine en / zh-CN / zh-TW multi-language support.
  const appSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'app.json'), 'utf8'));
  const builtLocalePath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit', 'locale.json');
  assert.ok(fs.existsSync(builtLocalePath), 'release build must emit kit/locale.json');
  const builtLocale = JSON.parse(fs.readFileSync(builtLocalePath, 'utf8'));
  assert.strictEqual(builtLocale.language, 'en');

  const appTgz = path.join(ROOT, 'dist', `id7_cockpit_plus@${appSpec.version}.tgz`);
  const entries = readTarEntries(appTgz);
  const pkgJson = JSON.parse(entries.get('package/package.json').toString('utf8'));
  assert.strictEqual(pkgJson.version, appSpec.version, 'release package must preserve clean SemVer');
  assert.ok(entries.has('package/javascript/kit/locales/zh-CN.json'), 'package must bundle runtime zh-CN locale');
  assert.ok(entries.has('package/javascript/kit/locales/zh-TW.json'), 'package must bundle runtime zh-TW locale');
  assert.ok(entries.has('package/javascript/kit/rhmi-strings.json'), 'package must bundle rhmi-strings.json for submenu switching');

  const enBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/en_US.json');
  const deBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/de_DE.json');
  assert.ok(enBundleEntry && deBundleEntry, 'package must include en_US.json and de_DE.json');
  const enVals = Object.values(JSON.parse(enBundleEntry.toString('utf8')));
  const deVals = Object.values(JSON.parse(deBundleEntry.toString('utf8')));
  assert.ok(enVals.includes('General') && enVals.includes('Cluster Nav & Speed Layout'), 'en_US RHMI StringBundle must contain English titles');
  assert.ok(deVals.includes('General') && !deVals.includes('通用设置'), 'non-Chinese RHMI StringBundles must default to English, not Chinese');

  const zhBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_CN.json');
  assert.ok(zhBundleEntry, 'release package must include rhmiData/variantGroups/Common/texts/zh_CN.json');
  const bundleStrings = JSON.parse(zhBundleEntry.toString('utf8'));
  const vals = Object.values(bundleStrings);
  assert.ok(vals.includes('通用设置') && vals.includes('地图模式与导航卡片设置'), 'RHMI StringBundle must contain Simplified Chinese titles');
  assert.ok(Object.prototype.hasOwnProperty.call(bundleStrings, 'SID_CN_DYNAMIC_0000'), 'SID_CN_DYNAMIC pool must be pre-allocated');

  const twBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_TW.json');
  assert.ok(twBundleEntry, 'release package must also include rhmiData/variantGroups/Common/texts/zh_TW.json');
  const twBundleStrings = JSON.parse(twBundleEntry.toString('utf8'));
  const twVals = Object.values(twBundleStrings);
  assert.ok(twVals.includes('通用設定') && twVals.includes('地圖模式與導航卡片設定'), 'zh_TW RHMI StringBundle must contain Traditional Chinese titles');

  // Verify 100% of app.json UI strings have zh-CN AND zh-TW translations
  const zhDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-CN.json'), 'utf8'));
  const twDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-TW.json'), 'utf8'));
  const missingAppKeys = [];
  const checkKey = (s) => { if (s && /[A-Za-z]/.test(s) && (!zhDict[s] || !twDict[s])) missingAppKeys.push(s); };
  checkKey(appSpec.title);
  for (const sc of appSpec.screens || []) {
    checkKey(sc.title);
    for (const it of sc.items || []) if (it[2]) checkKey(it[2]);
    for (const it of sc.settings || []) if (Array.isArray(it) && it[2]) checkKey(it[2]);
  }
  for (const st of appSpec.settings || []) {
    checkKey(st.label);
    for (const opt of st.options || []) checkKey(opt[1]);
  }
  assert.strictEqual(missingAppKeys.length, 0, 'Missing zh-CN/zh-TW translations for app.json keys: ' + missingAppKeys.join(', '));

  // Verify every Chinese translation character in zh-CN.json and zh-TW.json is covered by baked cjk_gothic.pack
  const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
  const fontsMod = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'fonts'));
  const { installStockBmwFonts } = require(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'bmw_font'));
  installStockBmwFonts(fontsMod, { cacheDir: os.tmpdir(), fontDir: path.join(ROOT, 'apps', 'id7_cockpit_plus') });
  const cv = new Canvas(400, 100);
  const missing = [];
  for (const dictObj of [zhDict, twDict]) {
    for (const val of Object.values(dictObj)) {
      for (const ch of val) {
        if (ch.charCodeAt(0) > 0x7f && cv.textWidth(ch, 22, { font: 'bold' }) <= 0) {
          missing.push(ch);
        }
      }
    }
  }
  assert.strictEqual(missing.length, 0, 'Missing CJK glyphs in cjk_gothic.pack: ' + missing.join(','));

  // Verify runtime setLanguage('zh-TW') switches translated terms dynamically
  const builtI18nPath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit', 'i18n.js');
  delete require.cache[require.resolve(builtLocalePath)];
  delete require.cache[require.resolve(builtI18nPath)];
  const builtI18n = require(builtI18nPath);
  builtI18n.setLanguage('zh-TW');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-TW');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎壓與胎溫');
  assert.strictEqual(builtI18n.t('Cluster'), '儀表板');
  builtI18n.setLanguage('zh-CN');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎压与胎温');
  builtI18n.setSystemLanguage('zh_CN');
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  builtI18n.setSystemLanguage(null);
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'en');

  // Verify HUD road banner preserves Chinese road names instead of stripping via foldAscii
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  const { drawHudRoadBanner, cleanDisplayText, ROAD_W, ROAD_H } = require(path.join(builtJsDir, 'hud_nav_renderer.js'));
  assert.strictEqual(cleanDisplayText('进入 非机动车道'), '进入 非机动车道');
  const roadCv = new Canvas(ROAD_W, ROAD_H);
  assert.strictEqual(drawHudRoadBanner(roadCv, { road: '中环高架路' }), true, 'HUD road banner must render Chinese road names');
  let litPx = 0;
  for (let i = 3; i < roadCv.d.length; i += 4) if (roadCv.d[i] > 100) litPx++;
  assert.ok(litPx > 200, 'HUD Chinese road name must produce visible glyphs (got ' + litPx + ' px)');
}

function main() {
  const tests = [
    testBuildCockpitProfileDisablesPodsOnly,
    testActivateAndDeactivateWithExistingLocalConf,
    testRepairAndRestoreStaleClusterRenderLocalConf,
    testActivateNoOpWhenWazeAbsent,
    testOverlayRendererFullviewMapHost,
    testClusterWidgetPlateToggles,
    testAppRequiresAndSchema2Catalog,
    testFullviewUpstreamPatcherAndExtraCatalog,
    testSimplifiedChineseLocaleAndPackage
  ];
  for (const fn of tests) {
    fn();
    console.log(`PASS ${fn.name}`);
  }
  console.log(`All ${tests.length} fullview companion & Schema 2 catalog tests passed.`);
}

main();
