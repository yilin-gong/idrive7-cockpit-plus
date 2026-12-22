#!/usr/bin/env node
/**
 * Applies deterministic FullView (1632x720) & Cockpit+ ecosystem patches to pinned
 * upstream open-source trees (`robertnisipeanu/idrive-apps`)
 * during cloud CI/Release builds so the repository stays compact (<100 files) while
 * compiling authentic GPL-3.0 / MPL-2.0 native MGU binaries.
 *
 * Usage:
 *   node native/fullview-patch.js --idrive-apps <dir>
 */
'use strict';

const fs = require('fs');
const path = require('path');

const UPSTREAM_PINS = {
  idriveAppsRepo: 'robertnisipeanu/idrive-apps',
  idriveAppsCommit: 'a687d9c1f899ae68a9314d0d9ffc4329df939525',
  clusterRenderVersion: '2.9.12',
  wazeOnClusterVersion: '2.9.9',
  robertnWazeAppVersion: '0.8.0'
};

function replaceExactOrThrow(text, target, replacement, label) {
  if (text.indexOf(target) === -1) {
    throw new Error('fullview-patch: expected snippet not found in ' + label);
  }
  return text.split(target).join(replacement);
}

function setIniLine(text, key, newValue) {
  const re = new RegExp('^(' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=).*$', 'm');
  if (!re.test(text)) {
    throw new Error('fullview-patch: INI key not found: ' + key);
  }
  return text.replace(re, '$1 ' + newValue);
}

function patchMapGeometry(crDir) {
  const hPath = path.join(crDir, 'kit', 'map_geometry.h');
  const cppPath = path.join(crDir, 'kit', 'map_geometry.cpp');

  let hText = fs.readFileSync(hPath, 'utf8');
  if (hText.indexOf('kMaxMapTexWidth') === -1) {
    hText = replaceExactOrThrow(
      hText,
      'constexpr uint32_t kMapAreaHeight = 480;',
      'constexpr uint32_t kMapAreaHeight = 480;\nconstexpr uint32_t kMaxMapTexWidth = 1632;\nconstexpr uint32_t kMaxMapTexHeight = 720;',
      'kit/map_geometry.h'
    );
    fs.writeFileSync(hPath, hText, 'utf8');
  }

  let cppText = fs.readFileSync(cppPath, 'utf8');
  if (cppText.indexOf('kMaxMapTexWidth') === -1) {
    cppText = replaceExactOrThrow(
      cppText,
      'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";',
      'if (tex_w > kMaxMapTexWidth || tex_h > kMaxMapTexHeight)\n        return "texture larger than 1632x720";',
      'kit/map_geometry.cpp'
    );
    fs.writeFileSync(cppPath, cppText, 'utf8');
  }
}

const MASK_VIDEO_SHADERS_CPP = [
  'const char *const kMaskAtlasFragmentShader = R"(#version 100',
  'precision highp float;',
  'uniform sampler2D u_image;',
  'uniform vec2 u_size;',
  'uniform float u_opacity;',
  'uniform vec4 u_mask;',
  'uniform vec2 u_mask_sz;',
  'varying vec2 v_uv;',
  'float smin_m(float a, float b, float k) {',
  '    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);',
  '    return mix(b, a, h) - k * h * (1.0 - h);',
  '}',
  'void main() {',
  '    vec2 l = v_uv * u_size;',
  '    float th = u_size.y * 1.5;',
  '    vec2 c = clamp(vec2(l.x * 0.5 + 0.25, l.y * 0.5), vec2(0.5), u_size * 0.5 - 0.5);',
  '    float y = texture2D(u_image, vec2(v_uv.x, clamp(l.y, 0.5, u_size.y - 0.5) / th)).r;',
  '    float u = texture2D(u_image, vec2(c.x / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    float v = texture2D(u_image, vec2((u_size.x * 0.5 + c.x) / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    vec3 rgb = vec3(y + 1.402 * v, y - 0.344136 * u - 0.714136 * v, y + 1.772 * u);',
  '    float ma = 1.0;',
  '    if (u_mask.x > 0.5) {',
  '        float wx = u_mask.z + v_uv.x * u_mask_sz.x;',
  '        float wy = u_mask.w + v_uv.y * u_mask_sz.y;',
  '        float ax = abs(wx - 960.0);',
  '        float fPx = clamp(u_mask.y > 1.0 ? u_mask.y : 52.0, 28.0, 160.0);',
  '        if (u_mask.x < 1.5) {',
  '            if (ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {',
  '                ma = 1.0;',
  '            } else {',
  '                float halfW;',
  '                float invSec;',
  '                if (wy <= 360.0) {',
  '                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);',
  '                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));',
  '                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);',
  '                } else {',
  '                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);',
  '                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));',
  '                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);',
  '                }',
  '                float sdSide = (ax - halfW) * invSec;',
  '                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);',
  '                float topY = 86.0 + 26.0 * tTop * tTop;',
  '                float sdTop = topY - wy;',
  '                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);',
  '                float botY = 606.0 - 8.0 * tBot * tBot;',
  '                float sdBot = wy - botY;',
  '                float luma = dot(rgb, vec3(0.299, 0.587, 0.114));',
  '                float dayBoost = smoothstep(0.60, 0.90, luma);',
  '                float fSide = fPx * (1.0 + 0.35 * dayBoost);',
  '                float fTop = clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);',
  '                float fBot = clamp(fPx * 0.85, 28.0, 64.0);',
  '                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);',
  '                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);',
  '                ma = 1.0 - smoothstep(-1.0, 0.0, nd);',
  '                ma = ma * (1.0 - 0.35 * dayBoost * (1.0 - ma));',
  '            }',
  '        } else {',
  '            float dy = (wy - 360.0) / 248.0;',
  '            float sdTop = 112.0 - wy;',
  '            float sdBot = wy - 608.0;',
  '            float fC = clamp(fPx * 0.85, 24.0, 88.0);',
  '            float aDy = sqrt(dy * dy + 0.025);',
  '            float halfW = 560.0 - 220.0 * aDy;',
  '            float dHalf = (-220.0 * (dy / aDy)) / 248.0;',
  '            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);',
  '            float sd = -smin_m(-sdSide, -sdTop, 30.0);',
  '            sd = -smin_m(-sd, -sdBot, 30.0);',
  '            ma = 1.0 - smoothstep(-fC, 0.0, sd);',
  '        }',
  '        if (ma <= 0.002) discard;',
  '    }',
  '    gl_FragColor = vec4(clamp(rgb, 0.0, 1.0), u_opacity * ma);',
  '})";',
  '',
  'const char *const kMaskBlockFragmentShader = R"(#version 100',
  'precision highp float;',
  'uniform sampler2D u_image;',
  'uniform vec2 u_size;',
  'uniform float u_opacity;',
  'uniform vec4 u_mask;',
  'uniform vec2 u_mask_sz;',
  'varying vec2 v_uv;',
  'float byte_of(float s) { return floor(s * 255.0 + 0.5); }',
  'float smin_m(float a, float b, float k) {',
  '    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);',
  '    return mix(b, a, h) - k * h * (1.0 - h);',
  '}',
  'vec3 rgb565(float lo, float hi) {',
  '    float v = hi * 256.0 + lo;',
  '    float r = floor(v / 2048.0);',
  '    float g = floor(mod(v, 2048.0) / 32.0);',
  '    float b = mod(v, 32.0);',
  '    return vec3(r / 31.0, g / 63.0, b / 31.0);',
  '}',
  'void main() {',
  '    vec2 p = clamp(floor(v_uv * u_size), vec2(0.0), u_size - 1.0);',
  '    vec2 blk = floor(p / 4.0);',
  '    vec2 q = p - blk * 4.0;',
  '    vec2 tex = vec2(u_size.x * 0.5, u_size.y * 0.25);',
  '    vec4 e = texture2D(u_image, vec2(blk.x * 2.0 + 0.5, blk.y + 0.5) / tex);',
  '    vec4 s = texture2D(u_image, vec2(blk.x * 2.0 + 1.5, blk.y + 0.5) / tex);',
  '    vec3 c0 = rgb565(byte_of(e.r), byte_of(e.g));',
  '    vec3 c1 = rgb565(byte_of(e.b), byte_of(e.a));',
  '    float row = byte_of(q.y < 1.0 ? s.r : q.y < 2.0 ? s.g : q.y < 3.0 ? s.b : s.a);',
  '    float div = q.x < 1.0 ? 1.0 : q.x < 2.0 ? 4.0 : q.x < 3.0 ? 16.0 : 64.0;',
  '    float sel = mod(floor(row / div), 4.0);',
  '    vec3 c = sel < 0.5 ? c0 : sel < 1.5 ? c1 : sel < 2.5 ? (2.0 * c0 + c1) / 3.0 : (c0 + 2.0 * c1) / 3.0;',
  '    float ma = 1.0;',
  '    if (u_mask.x > 0.5) {',
  '        float wx = u_mask.z + v_uv.x * u_mask_sz.x;',
  '        float wy = u_mask.w + v_uv.y * u_mask_sz.y;',
  '        float ax = abs(wx - 960.0);',
  '        float fPx = clamp(u_mask.y > 1.0 ? u_mask.y : 52.0, 28.0, 160.0);',
  '        if (u_mask.x < 1.5) {',
  '            if (ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {',
  '                ma = 1.0;',
  '            } else {',
  '                float halfW;',
  '                float invSec;',
  '                if (wy <= 360.0) {',
  '                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);',
  '                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));',
  '                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);',
  '                } else {',
  '                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);',
  '                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));',
  '                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);',
  '                }',
  '                float sdSide = (ax - halfW) * invSec;',
  '                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);',
  '                float topY = 86.0 + 26.0 * tTop * tTop;',
  '                float sdTop = topY - wy;',
  '                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);',
  '                float botY = 606.0 - 8.0 * tBot * tBot;',
  '                float sdBot = wy - botY;',
  '                float luma = dot(c, vec3(0.299, 0.587, 0.114));',
  '                float dayBoost = smoothstep(0.60, 0.90, luma);',
  '                float fSide = fPx * (1.0 + 0.35 * dayBoost);',
  '                float fTop = clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);',
  '                float fBot = clamp(fPx * 0.85, 28.0, 64.0);',
  '                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);',
  '                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);',
  '                ma = 1.0 - smoothstep(-1.0, 0.0, nd);',
  '                ma = ma * (1.0 - 0.35 * dayBoost * (1.0 - ma));',
  '            }',
  '        } else {',
  '            float dy = (wy - 360.0) / 248.0;',
  '            float sdTop = 112.0 - wy;',
  '            float sdBot = wy - 608.0;',
  '            float fC = clamp(fPx * 0.85, 24.0, 88.0);',
  '            float aDy = sqrt(dy * dy + 0.025);',
  '            float halfW = 560.0 - 220.0 * aDy;',
  '            float dHalf = (-220.0 * (dy / aDy)) / 248.0;',
  '            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);',
  '            float sd = -smin_m(-sdSide, -sdTop, 30.0);',
  '            sd = -smin_m(-sd, -sdBot, 30.0);',
  '            ma = 1.0 - smoothstep(-fC, 0.0, sd);',
  '        }',
  '        if (ma <= 0.002) discard;',
  '    }',
  '    gl_FragColor = vec4(c, u_opacity * ma);',
  '})";',
  ''
].join('\n');

function patchHostVideoMask(crDir) {
  // Keep kit/yuv_atlas.cpp and kit/block_pack.cpp 100% untouched so upstream TraceGpu
  // golden shader/call hashes match byte-for-byte; lazily compile dedicated mask shaders
  // only when a host requests mask_mode > 0 (matching Compositor::edge_effects()).

  // 1. src/video_layer.h: mask_mode & mask_feather + dedicated mask shaders + set_mask()
  const vlHPath = path.join(crDir, 'src', 'video_layer.h');
  let vlH = fs.readFileSync(vlHPath, 'utf8');
  if (vlH.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlH = replaceExactOrThrow(
      vlH,
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
        '    bool on() const { return top || bottom; }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0, mask_mode = 0, mask_feather = 52;',
        '    bool on() const { return top || bottom; }',
        '    bool has_mask() const { return mask_mode > 0; }',
        '    bool any() const { return on() || has_mask(); }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur &&',
        '               mask_mode == o.mask_mode && mask_feather == o.mask_feather;',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      'src/video_layer.h VideoEdge'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);',
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);\nextern const char *const kMaskAtlasFragmentShader;\nextern const char *const kMaskBlockFragmentShader;',
      'src/video_layer.h mask shader decls'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas = 0, int mask_block = 0);',
      'src/video_layer.h set_edge decl'
    );
    vlH = replaceExactOrThrow(
      vlH,
      '    void make_edge_quads();\n    void drop_edge_quads();',
      '    void make_edge_quads();\n    void drop_edge_quads();\n    int mask_fx_[2] = {0, 0};\n    bool masked_quads_ = false;\n    void set_mask();',
      'src/video_layer.h set_mask'
    );
    fs.writeFileSync(vlHPath, vlH, 'utf8');
  }

  // 2. src/video_layer.cpp: define mask shaders, swap quads lazily on mask_mode > 0, skip occlude() when masked
  const vlCppPath = path.join(crDir, 'src', 'video_layer.cpp');
  let vlCpp = fs.readFileSync(vlCppPath, 'utf8');
  if (vlCpp.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      MASK_VIDEO_SHADERS_CPP + '\nVideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      'src/video_layer.cpp mask shaders'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned && !edge_.has_mask())',
      'src/video_layer.cpp occlude'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      [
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
        '}'
      ].join('\n'),
      [
        'bool VideoLayer::make_atlas_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[0] && (!p_.pan_blocks || mask_fx_[1]);',
        '    atlas_quad_ = g->quad(masked ? mask_fx_[0] : atlas_effect_, r);',
        '    bool ok = atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
        '              g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '        ok = g->uniform(atlas_quad_, "u_mask", mask, 4) && g->uniform(atlas_quad_, "u_mask_sz", mask_sz, 2);',
        '    }',
        '    masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'bool VideoLayer::make_block_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[1] && (p_.always_packed || mask_fx_[0]);',
        '    block_quad_ = g->quad(masked ? mask_fx_[1] : block_effect_, r);',
        '    bool ok = block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
        '              (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
        '              g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '        ok = g->uniform(block_quad_, "u_mask", mask, 4) && g->uniform(block_quad_, "u_mask_sz", mask_sz, 2);',
        '    }',
        '    if (p_.always_packed)',
        '        masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'void VideoLayer::set_mask()',
        '{',
        '    if (!g_ || (!atlas_quad_ && !block_quad_) || !masked_quads_)',
        '        return;',
        '    const Rect r = drawn_params().rect;',
        '    const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '    const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '    if (atlas_quad_) {',
        '        g_->uniform(atlas_quad_, "u_mask", mask, 4);',
        '        g_->uniform(atlas_quad_, "u_mask_sz", mask_sz, 2);',
        '    }',
        '    if (block_quad_) {',
        '        g_->uniform(block_quad_, "u_mask", mask, 4);',
        '        g_->uniform(block_quad_, "u_mask_sz", mask_sz, 2);',
        '    }',
        '}',
        '',
        'void VideoLayer::drop_quads()',
        '{',
        '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
        '    if (block_quad_) g_->drop_quad(block_quad_);',
        '    drop_edge_quads();',
        '}',
        '',
        'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas, int mask_block)',
        '{',
        '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])) &&',
        '        (!e.has_mask() || (mask_atlas == mask_fx_[0] && mask_block == mask_fx_[1])))',
        '        return false;',
        '    edge_ = e;',
        '    edge_fx_[0] = atlas_effect;',
        '    edge_fx_[1] = block_effect;',
        '    mask_fx_[0] = mask_atlas;',
        '    mask_fx_[1] = mask_block;',
        '    if (g_) {',
        '        const bool want_mask = edge_.has_mask() && (p_.always_packed ? (mask_fx_[1] != 0) : (mask_fx_[0] != 0 && (!p_.pan_blocks || mask_fx_[1] != 0)));',
        '        if (want_mask != masked_quads_ && (atlas_quad_ || block_quad_)) {',
        '            if (atlas_quad_) {',
        '                g_->drop_quad(atlas_quad_);',
        '                atlas_quad_ = 0;',
        '            }',
        '            if (block_quad_) {',
        '                g_->drop_quad(block_quad_);',
        '                block_quad_ = 0;',
        '            }',
        '            if (!p_.always_packed && atlas_buf_)',
        '                make_atlas_quads(g_);',
        '            if ((p_.always_packed || p_.pan_blocks) && block_buf_[0]) {',
        '                make_block_quads(g_);',
        '                if (block_quad_ && block_bank_)',
        '                    bank_quads(block_buf_[block_bank_]);',
        '            }',
        '            show_quads(blocks_shown_);',
        '            set_opacity();',
        '        } else if (masked_quads_) {',
        '            set_mask();',
        '        }',
        '        drop_edge_quads();',
        '        make_edge_quads();',
        '    }',
        '    return true;',
        '}'
      ].join('\n'),
      'src/video_layer.cpp quads/set_edge'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    blocks_shown_ = parked_ = false;',
      '    blocks_shown_ = parked_ = masked_quads_ = false;',
      'src/video_layer.cpp detach'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_opacity();',
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_mask();\n    set_opacity();',
      'src/video_layer.cpp place'
    );
    fs.writeFileSync(vlCppPath, vlCpp, 'utf8');
  }

  // 3. src/compositor.h: lazy mask_fx_[2] & mask_effects() declaration
  const compHPath = path.join(crDir, 'src', 'compositor.h');
  let compH = fs.readFileSync(compHPath, 'utf8');
  if (compH.indexOf('mask_effects()') === -1) {
    compH = replaceExactOrThrow(
      compH,
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();',
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();\n    int mask_fx_[2] = {0, 0};\n    bool mask_tried_ = false;\n    bool mask_effects();',
      'src/compositor.h mask_effects'
    );
    fs.writeFileSync(compHPath, compH, 'utf8');
  }

  // 4. src/compositor.cpp: lazy mask_effects() compile/drop & propagate mask_mode/mask_feather
  const compPath = path.join(crDir, 'src', 'compositor.cpp');
  let comp = fs.readFileSync(compPath, 'utf8');
  if (comp.indexOf('Compositor::mask_effects()') === -1) {
    comp = replaceExactOrThrow(
      comp,
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);\n    for (int fx : mask_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      'src/compositor.cpp dtor'
    );
    comp = replaceExactOrThrow(
      comp,
      '    return edge_fx_[0] != 0;\n}',
      [
        '    return edge_fx_[0] != 0;',
        '}',
        '',
        'bool Compositor::mask_effects()',
        '{',
        '    if (!mask_tried_) {',
        '        mask_tried_ = true;',
        '        std::string why;',
        '        if (!(mask_fx_[0] = gpu_->effect(kQuadVertexShader, kMaskAtlasFragmentShader, &why)))',
        '            log_warn("compositor: no mask for hosts: %s", why.c_str());',
        '        else if (!(mask_fx_[1] = gpu_->effect(kQuadVertexShader, kMaskBlockFragmentShader, &why)))',
        '            log_warn("compositor: no mask for hosts\' packed videos: %s", why.c_str());',
        '    }',
        '    return mask_fx_[0] != 0 && mask_fx_[1] != 0;',
        '}'
      ].join('\n'),
      'src/compositor.cpp mask_effects'
    );
    comp = replaceExactOrThrow(
      comp,
      [
        '                if (ed.on() && !edge_effects())',
        '                    ed = VideoEdge();',
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {'
      ].join('\n'),
      [
        '                if (ed.on() && !edge_effects())',
        '                    ed.top = ed.bottom = ed.fade = ed.dim = ed.blur = 0;',
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                /* The mask shaders read direct blocks only: no mask over an indexed (dictionary) map. */',
        '                if (ed.has_mask() && (video->dictionary() || !mask_effects()))',
        '                    ed.mask_mode = 0;',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1], mask_fx_[0], mask_fx_[1])) {'
      ].join('\n'),
      'src/compositor.cpp arrange'
    );
    comp = replaceExactOrThrow(
      comp,
      'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
      'if (!h.shown || !h.edge.any() || x0 < h.rect.x',
      'src/compositor.cpp scene host'
    );
    comp = replaceExactOrThrow(
      comp,
      'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();',
      'return lh && lh->host.edge.any() ? clamped(lh->host.edge) : VideoEdge();',
      'src/compositor.cpp layer host'
    );
    fs.writeFileSync(compPath, comp, 'utf8');
  }

  // 5. src/server.cpp: advertise host_mask=1 & parse mask_mode / mask_feather in op_host()
  const srvPath = path.join(crDir, 'src', 'server.cpp');
  let srv = fs.readFileSync(srvPath, 'utf8');
  if (srv.indexOf('"host_mask"') === -1) {
    srv = replaceExactOrThrow(
      srv,
      '{"host_edge", "1"},',
      '{"host_edge", "1"},\n                                 {"host_mask", "1"},',
      'src/server.cpp hello'
    );
    srv = replaceExactOrThrow(
      srv,
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
        '    double ev[5] = {0, 0, 0, 0, 0};',
        '    for (size_t i = 0; i < 5; i++)'
      ].join('\n'),
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur", "mask_mode", "mask_feather"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32, 3, 160};',
        '    double ev[7] = {0, 0, 0, 0, 0, 0, 52};',
        '    for (size_t i = 0; i < 7; i++)'
      ].join('\n'),
      'src/server.cpp edge_keys'
    );
    srv = replaceExactOrThrow(
      srv,
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];',
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];\n    h.edge.mask_mode = (uint32_t)ev[5];\n    h.edge.mask_feather = (uint32_t)ev[6];',
      'src/server.cpp host edge assign'
    );
    fs.writeFileSync(srvPath, srv, 'utf8');
  }
}

function patchCarplayPhysicalSize(wocDir) {
  const cpPath = path.join(wocDir, 'patch', 'carplay_patch.js');
  if (!fs.existsSync(cpPath)) return;
  let cp = fs.readFileSync(cpPath, 'utf8');
  if (cp.indexOf('COCKPIT_PROPORTIONAL_MM') === -1) {
    cp = replaceExactOrThrow(
      cp,
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      [
        '    /* COCKPIT_PROPORTIONAL_MM: keep ~200 PPI at 1632x720 (207x92mm) so iOS stays on @2x instead of @3x,',
        '     * unless the driver chose the larger map (cockpitMapSize: 138x61mm, what Cockpit+ 0.9.22 advertised) */',
        "    var detail = w === 1632 && h === 720 && cockpitMapSize() === 'detail';",
        '    var mmw = detail ? 207 : RES_DEFAULT.mmw;',
        '    var mmh = detail ? 92 : RES_DEFAULT.mmh;',
        '    var g = { w: w, h: h, mmw: mmw, mmh: mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };'
      ].join('\n'),
      'patch/carplay_patch.js resFor'
    );
    cp = replaceExactOrThrow(
      cp,
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      [
        '    var ours = (g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh) ||',
        '        (g.w === 1632 && g.h === 720 && g.mmw === 207 && g.mmh === 92);'
      ].join('\n'),
      'patch/carplay_patch.js resState'
    );
    cp = replaceExactOrThrow(
      cp,
      'function resFor(panel, res, safe, mapAlone) {',
      [
        '/* COCKPIT_MAP_SIZE: the physical size the 1632x720 cluster display is advertised with, as patchd saved the',
        " * driver's choice: 'detail' (207x92mm, the default) or 'large' (138x61mm). While patchd changes it, the size",
        ' * asked for comes in the environment: the choice is saved once its plan is made. */',
        'function cockpitMapSize() {',
        '    var want = process.env.COCKPIT_MAP_SIZE;',
        "    if (want === 'large' || want === 'detail') return want;",
        '    try {',
        "        var f = path.join(process.env.WOC_STATE_DIR || '/var/opt/waze-on-cluster', 'cockpit-map-size');",
        "        return fs.readFileSync(f, 'utf8').trim() === 'large' ? 'large' : 'detail';",
        "    } catch (e) { return 'detail'; }",
        '}',
        'function resFor(panel, res, safe, mapAlone) {'
      ].join('\n'),
      'patch/carplay_patch.js map size'
    );
    fs.writeFileSync(cpPath, cp, 'utf8');
  }
}

// The driver's CarPlay map size, switched from Cockpit+ through patchd's socket: the patch is planned again without
// restarting carplay, so it applies at the next head-unit start and never cuts the music. Not through inmemApply,
// which takes a working patch down when a plan cannot be made and puts a proven one back on trial (one carplay
// crash would then turn it off): the edits are the same here, only the advertised millimetres differ.
function patchMapSizeCommand(wocDir) {
  const p = path.join(wocDir, 'patch', 'patchd.js');
  let s = fs.readFileSync(p, 'utf8');
  if (s.indexOf('COCKPIT_MAP_SIZE') !== -1) return;
  s = replaceExactOrThrow(
    s,
    "var AA_CARD_FILE = path.join(STATE_DIR, 'aa-card');",
    [
      "var AA_CARD_FILE = path.join(STATE_DIR, 'aa-card');",
      '/* COCKPIT_MAP_SIZE: read by carplay_patch.js when it plans */',
      "var COCKPIT_SIZE_FILE = path.join(STATE_DIR, 'cockpit-map-size');",
      '/* What the plan in use advertises; the saved choice only without such a plan. */',
      'function cockpitMapSize() {',
      "    var r = inmem.current('carplay'), m = r && /^1632x720\\/(\\d+)x/.exec((r.writes && r.writes.res) || '');",
      "    return (m ? m[1] === '138' : (readText(COCKPIT_SIZE_FILE) || '').trim() === 'large') ? 'large' : 'detail';",
      '}'
    ].join('\n'),
    'patch/patchd.js map size file'
  );
  s = replaceExactOrThrow(
    s,
    '        msg.own_settings = ownSettings();\n        ensureViewFiles();',
    [
      '        msg.own_settings = ownSettings();',
      '        msg.cockpit_map_size = cockpitMapSize();',
      "        msg.cockpit_map_planned = !!inmem.current('carplay');",
      '        ensureViewFiles();'
    ].join('\n'),
    'patch/patchd.js map size status'
  );
  s = replaceExactOrThrow(
    s,
    "    if (msg.cmd === 'apply' || msg.cmd === 'revert') {\n        var panel = msg.panel;",
    [
      "    if (msg.cmd === 'cockpit-map-size') {",
      "        if (msg.value !== 'detail' && msg.value !== 'large') { refuse('value must be detail or large'); return; }",
      '        if (msg.value === cockpitMapSize()) { status(); return; }',
      "        var crec = inmem.current('carplay');",
      '        /* no plan in use: the choice waits for the next one */',
      '        if (!crec) {',
      "            try { saveFile(COCKPIT_SIZE_FILE, msg.value + '\\n'); } catch (e) { refuse('saving the choice failed: ' + e.message); return; }",
      '            invalidateStatusCache(CP);',
      '            status();',
      '            return;',
      '        }',
      "        operate('carplay', 'applying', function (cb) {",
      "            process.env.COCKPIT_MAP_SIZE = msg.value;   /* for the plan's child, started at once */",
      "            /* A plan that cannot be made leaves the one in use, its record and this start's arm as they are. */",
      "            inmem.makePlan('carplay', crec.args || [], 60000, function (e, rec) {",
      "                if (e) { cb(new Error('the map size could not be planned (' + (e.message + '').split('\\n')[0].slice(0, 80) + ')')); return; }",
      '                /* The same edits at the same sites: as proven as before. */',
      '                try {',
      "                    if (crec.proven === true && crec.trial !== true && rec.coding === crec.coding) inmem.update('carplay', { proven: true, trial: false });",
      "                } catch (e2) { log('carplay: map size: ' + e2.message); }",
      "                try { saveFile(COCKPIT_SIZE_FILE, msg.value + '\\n'); } catch (e3) { cb(new Error('saving the choice failed: ' + e3.message)); return; }",
      "                log('carplay: cluster map size ' + msg.value + ' planned');",
      '                armNow(CP, true, function (r) {',
      "                    if (r.action !== 'armed' || r.armFailed) { cb(new Error('boot recovery did not arm it (' + (r.armFailed || r.action) + ')')); return; }",
      "                    activate(CP, 'apply', true, cb);",
      '                });',
      '            });',
      '            delete process.env.COCKPIT_MAP_SIZE;',
      '        });',
      '        return;',
      '    }',
      "    if (msg.cmd === 'apply' || msg.cmd === 'revert') {",
      '        var panel = msg.panel;'
    ].join('\n'),
    'patch/patchd.js map size command'
  );
  fs.writeFileSync(p, s, 'utf8');
}

// Maps on cluster's Save logs also takes what Cockpit+ leaves in /dev/shm/cockpit-plus-<uid>, so one file holds both.
// Any app can make such a folder, and a reinstalled Cockpit+ may have another uid: the newest one, not a link, and
// only the files we know, none of them large.
function patchCollectLogs(wocDir) {
  const p = path.join(wocDir, 'tools', 'collect-logs.sh');
  let s = fs.readFileSync(p, 'utf8');
  if (s.indexOf('COCKPIT_LOGS') !== -1) return;
  s = replaceExactOrThrow(
    s,
    'copy "$ROOT/var/opt/waze-on-cluster/boot-recovery.json" boot-recovery.json\n',
    [
      "# COCKPIT_LOGS: Cockpit+'s report, log and settings (written by the app just before it asks for a save)",
      'd=$(ls -dt "$ROOT"/dev/shm/cockpit-plus-* 2>/dev/null | head -n 1)',
      'if [ -n "$d" ] && [ -d "$d" ] && [ ! -L "$d" ]; then',
      '    for f in report.txt events.json settings.json app.log app.log.1; do',
      '        if [ -f "$d/$f" ] && [ ! -L "$d/$f" ] && [ "$(wc -c < "$d/$f")" -le 1048576 ]; then copy "$d/$f" "cockpit-$f"; fi',
      '    done',
      'fi',
      'copy "$ROOT/var/opt/waze-on-cluster/cockpit-map-size" cockpit-map-size.txt',
      'copy "$ROOT/var/opt/waze-on-cluster/boot-recovery.json" boot-recovery.json',
      ''
    ].join('\n'),
    'tools/collect-logs.sh'
  );
  fs.writeFileSync(p, s, 'utf8');
}

function patchNativeMapZoom(wocDir) {
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
        [
          '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
          '    /* COCKPIT_NATIVE_MAP_ZOOM */',
          '    uint32_t native_zoom_pct_ = 140;',
          '    int64_t last_zoom_check_ms_ = 0;'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }
  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (!fs.existsSync(mfPath)) return;
  let mf = fs.readFileSync(mfPath, 'utf8');
  if (mf.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
    mf = replaceExactOrThrow(
      mf,
      'const char *const kNotTaken = "the cluster renderer does not take it";\n\n}  // namespace',
      [
        'const char *const kNotTaken = "the cluster renderer does not take it";',
        '',
        'uint32_t read_cockpit_native_zoom_pct()',
        '{',
        '    static const char *const kPaths[] = {"/dev/shm/cockpit-native-zoom", "/tmp/cockpit-native-zoom"};',
        '    for (size_t i = 0; i < 2; i++) {',
        '        FILE *fp = std::fopen(kPaths[i], "r");',
        '        if (!fp)',
        '            continue;',
        '        unsigned val = 0;',
        '        const int ok = std::fscanf(fp, "%u", &val);',
        '        std::fclose(fp);',
        '        if (ok == 1 && val >= 100 && val <= 150)',
        '            return (uint32_t)val;',
        '    }',
        '    return 140;',
        '}',
        '',
        '}  // namespace'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp helper'
    );
    mf = replaceExactOrThrow(
      mf,
      [
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    }'
      ].join('\n'),
      [
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    /* COCKPIT_NATIVE_MAP_ZOOM */',
        '    } else if (cfg_.target == "map" && !cfg_.rect.set() && cfg_.video.w > sw && cfg_.video.h > sh && sw >= 64 && sh >= 32) {',
        '        native_zoom_pct_ = read_cockpit_native_zoom_pct();',
        '        const uint32_t raw_cw = (uint32_t)(((uint64_t)cfg_.video.w * 100u + native_zoom_pct_ / 2u) / native_zoom_pct_);',
        '        const uint32_t cw = std::min(cfg_.video.w, std::max(sw, raw_cw & ~3u));',
        '        const uint32_t ch = std::min(cfg_.video.h, std::max(sh, (uint32_t)(((uint64_t)cw * sh + sw / 2u) / sw) & ~1u));',
        '        const uint32_t cx = ((cfg_.video.w - cw) / 2u) & ~1u;',
        '        const uint32_t cy = ((cfg_.video.h - ch) / 2u) & ~1u;',
        '        q.x += (q.w - sw) / 2;',
        '        q.y += (q.h - sh) / 2;',
        '        q.w = sw;',
        '        q.h = sh;',
        '        vo.w = sw;',
        '        vo.h = sh;',
        '        scaling_ = true;',
        '        shape_ = ScaleShape();',
        '        shape_.w = cfg_.video.w;',
        '        shape_.h = cfg_.video.h;',
        '        shape_.dw = sw;',
        '        shape_.dh = sh;',
        '        shape_.crop_x = cx;',
        '        shape_.crop_y = cy;',
        '        shape_.crop_w = cw;',
        '        shape_.crop_h = ch;',
        '        shape_.level_bits = cfg_.video.level_bits;',
        '        if (cfg_.vpp_scale)',
        '            part_ = OutputPart{cx, cy, cw, ch, sw, sh};',
        '    }'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp'
    );
    mf = replaceExactOrThrow(
      mf,
      '    send_pending(now_ms);\n    if (connected_ && !client_.connected()) {',
      [
        '    if (cfg_.target == "map" && !hosted() && layer_ && client_.connected() && now_ms - last_zoom_check_ms_ >= 500) {',
        '        last_zoom_check_ms_ = now_ms;',
        '        const uint32_t zpct = read_cockpit_native_zoom_pct();',
        '        if (zpct != native_zoom_pct_) {',
        '            log_info("render: native map zoom %u%% -> %u%%", native_zoom_pct_, zpct);',
        '            remake_layer();',
        '        }',
        '    }',
        '    send_pending(now_ms);',
        '    if (connected_ && !client_.connected()) {'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp poll'
    );
    fs.writeFileSync(mfPath, mf, 'utf8');
  }
}

function patchIdriveApps(rootDir) {
  const crDir = path.join(rootDir, 'native', 'cluster-render');
  const wocDir = path.join(rootDir, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(rootDir, 'apps', 'robertn_waze_cluster');

  // 1. Unlock native 1632x720 map texture ceiling while keeping 1088x480 map_quad default
  patchMapGeometry(crDir);
  // 1b. Embed alpha-cutout dial/bezel mask + discard directly in video shaders so KOMBI4 dials stay 100% intact
  patchHostVideoMask(crDir);

  // 2. Bump cluster-render SemVer cleanly (> 2.0.29 forks) & ensure uninstallable in MGU Store
  const crCompPath = path.join(crDir, 'component.json');
  const crComp = JSON.parse(fs.readFileSync(crCompPath, 'utf8'));
  crComp.version = UPSTREAM_PINS.clusterRenderVersion;
  crComp.uninstallable = true;
  fs.writeFileSync(crCompPath, JSON.stringify(crComp, null, 2) + '\n', 'utf8');

  // 3. Configure waze-on-cluster defaults for crisp 1632x720 hosted FullView & engine-off standby keep-alive (keep opt-in keys = 0 for opt_in_test)
  const wocConfPath = path.join(wocDir, 'waze-on-cluster.conf');
  let wocConf = fs.readFileSync(wocConfPath, 'utf8');
  wocConf = setIniLine(wocConf, 'tex_size', '1632x720');
  wocConf = setIniLine(wocConf, 'idle_ms', '600000');
  wocConf = setIniLine(wocConf, 'stall_ms', '60000');
  fs.writeFileSync(wocConfPath, wocConf, 'utf8');

  // 3b. Scale/crop unhosted 1632x720 frame with live 1.0x..1.5x centered zoom in native 1088x480 mode
  patchNativeMapZoom(wocDir);
  // 3c. Scale CarPlay physical mm proportionally with --res so 1632x720 stays at ~200 PPI (@2x, never @3x)
  patchCarplayPhysicalSize(wocDir);

  // 4. Patch patchd.js so --panel high defaults to 1632x720 when waze-on-cluster.conf sets tex_size = 1632x720
  // (Leaving mock unit tests without that conf expecting 1088x480 passing 100%)
  const patchdPath = path.join(wocDir, 'patch', 'patchd.js');
  let patchd = fs.readFileSync(patchdPath, 'utf8');
  if (patchd.indexOf('COCKPIT_FULLVIEW_RES') === -1) {
    patchd = replaceExactOrThrow(
      patchd,
      'function planArgs(panel, mode) {',
      [
        'function cockpitFullviewResArgs() {',
        '    try {',
        "        var cf = fs.existsSync('/var/opt/waze-on-cluster/current/waze-on-cluster.conf')",
        "            ? '/var/opt/waze-on-cluster/current/waze-on-cluster.conf'",
        "            : '/var/opt/waze-on-cluster/waze-on-cluster.conf';",
        "        if (fs.existsSync(cf) && /^\\s*tex_size\\s*=\\s*1632x720\\b/m.test(fs.readFileSync(cf, 'utf8'))) {",
        "            return ['--res', '1632x720', '--safe', '560x500+536+110'];",
        '        }',
        '    } catch (e) {}',
        '    return [];',
        '}',
        'function cockpitMigrateKeepArgs(rawArgs) {',
        '    var out = rawArgs.slice();',
        '    var fv = cockpitFullviewResArgs();',
        '    if (!fv.length) return out;',
        '    var pi = out.indexOf(\'--panel\');',
        '    if (pi !== -1 && out[pi + 1] !== \'high\') return out;',
        '    var ri = out.indexOf(\'--res\');',
        '    if (ri === -1) { out.push(\'--res\', \'1632x720\'); }',
        '    else if (out[ri + 1] === \'1088x480\') { out[ri + 1] = \'1632x720\'; }',
        '    var si = out.indexOf(\'--safe\');',
        '    if (si === -1) {',
        '        out.push(\'--safe\', \'560x500+536+110\');',
        '    } else if (si + 1 < out.length && (',
        '        out[si + 1] === \'840x570+396+40\' ||',
        '        out[si + 1] === \'690x490+380+110\' ||',
        '        out[si + 1] === \'504x368+286+72\' ||',
        '        out[si + 1] === \'8x368+534+72\' ||',
        '        out[si + 1] === \'12x552+801+108\'',
        '    )) {',
        '        out[si + 1] = \'560x500+536+110\';',
        '    }',
        '    return out;',
        '}',
        '/* COCKPIT_FULLVIEW_RES */',
        'function planArgs(panel, mode) {'
      ].join('\n'),
      'patch/patchd.js'
    );
    patchd = replaceExactOrThrow(
      patchd,
      "    var args = ['--panel', panel];",
      "    var args = ['--panel', panel].concat(panel === 'high' ? cockpitFullviewResArgs() : []);",
      'patch/patchd.js args'
    );
    if (patchd.indexOf('var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;') !== -1) {
      patchd = replaceExactOrThrow(
        patchd,
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;',
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? cockpitMigrateKeepArgs(rec.args) : null;',
        'patch/patchd.js keep migration'
      );
    }
    fs.writeFileSync(patchdPath, patchd, 'utf8');
  }
  // 4b. The CarPlay map size choice, and Cockpit+'s files in the Save logs archive
  patchMapSizeCommand(wocDir);
  patchCollectLogs(wocDir);

  // 5. Bump waze-on-cluster SemVer (> 2.0.29 forks), ensure uninstallable & align app release/UI
  const wocCompPath = path.join(wocDir, 'component.json');
  const wocComp = JSON.parse(fs.readFileSync(wocCompPath, 'utf8'));
  wocComp.version = UPSTREAM_PINS.wazeOnClusterVersion;
  wocComp.uninstallable = true;
  wocComp.requires = Object.assign({}, wocComp.requires || {}, {
    'cluster-render': UPSTREAM_PINS.clusterRenderVersion
  });
  fs.writeFileSync(wocCompPath, JSON.stringify(wocComp, null, 2) + '\n', 'utf8');

  const wocRelPath = path.join(wocAppDir, 'release.json');
  if (fs.existsSync(wocRelPath)) {
    const wocRel = JSON.parse(fs.readFileSync(wocRelPath, 'utf8'));
    wocRel.requires = Object.assign({}, wocRel.requires || {}, {
      'waze-on-cluster': UPSTREAM_PINS.wazeOnClusterVersion
    });
    fs.writeFileSync(wocRelPath, JSON.stringify(wocRel, null, 2) + '\n', 'utf8');
  }

  // 6. Patch Maps on cluster UI (_outdated) so 1632x720 + 560x500+536+110 shows "Patched" instead of "Update needed"
  const wocCtrlPath = path.join(wocAppDir, 'src', 'waze_cluster_control.js');
  if (fs.existsSync(wocCtrlPath)) {
    let wocCtrl = fs.readFileSync(wocCtrlPath, 'utf8');
    if (wocCtrl.indexOf("'1632x720'") === -1) {
      wocCtrl = replaceExactOrThrow(
        wocCtrl,
        "(ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'",
        "(ps.res && ps.res !== SIZE && ps.res !== '1632x720') || (ps.safe && ps.safe !== '560x500+536+110') || ps.mapurl === 'outdated'",
        'apps/robertn_waze_cluster/src/waze_cluster_control.js'
      );
      fs.writeFileSync(wocCtrlPath, wocCtrl, 'utf8');
    }
  }
  const wocAppMetaPaths = [
    path.join(wocAppDir, 'package', 'package.json'),
    path.join(wocAppDir, 'mgu-app.json')
  ];
  for (const mp of wocAppMetaPaths) {
    if (fs.existsSync(mp)) {
      const mj = JSON.parse(fs.readFileSync(mp, 'utf8'));
      mj.version = UPSTREAM_PINS.robertnWazeAppVersion;
      fs.writeFileSync(mp, JSON.stringify(mj, null, 2) + '\n', 'utf8');
    }
  }

  return {
    clusterRenderVersion: crComp.version,
    wazeOnClusterVersion: wocComp.version,
    robertnWazeAppVersion: UPSTREAM_PINS.robertnWazeAppVersion
  };
}

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--idrive-apps' && argv[i + 1]) out.idriveApps = argv[++i];
  }
  return out;
}

if (require.main === module) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.idriveApps) {
    process.stderr.write('Usage: node native/fullview-patch.js --idrive-apps <dir>\n');
    process.exit(2);
  }
  const summary = {
    idriveApps: patchIdriveApps(path.resolve(opts.idriveApps))
  };
  console.log('[fullview-patch]', JSON.stringify(summary));
}

module.exports = {
  UPSTREAM_PINS,
  patchMapGeometry,
  patchHostVideoMask,
  patchNativeMapZoom,
  patchIdriveApps
};
