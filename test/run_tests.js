'use strict';
/**
 * test/run_tests.js - Automated verification suite for idrive7-cluster-plus (Cluster+).
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'id7_cockpit_plus');
const VENDOR = path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps');
const KIT_RT = path.join(VENDOR, 'kit', 'runtime');
const VENDOR_FILES = {
    './cluster_render_client': path.join(VENDOR, 'apps', 'redline', 'cluster_render_client.js'),
    './redline_hud_nav': path.join(VENDOR, 'apps', 'redline', 'hud-nav.js'),
    './redline_nav': path.join(VENDOR, 'apps', 'redline', 'nav.js'),
    './jpeg_decoder': path.join(APP_DIR, 'jpeg_decoder.js'),
};

// Map ./kit/* and build-time vendor/npm modules just as kit/tools/build.py packages them
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
    if (req.startsWith('./kit/')) {
        return origLoad.call(this, path.join(KIT_RT, req.slice(6)), parent, isMain);
    }
    if (Object.prototype.hasOwnProperty.call(VENDOR_FILES, req)) {
        return origLoad.call(this, VENDOR_FILES[req], parent, isMain);
    }
    return origLoad.call(this, req, parent, isMain);
};

const visible = require(path.join(ROOT, 'shared', 'visible'));
const unitsMod = require(path.join(APP_DIR, 'units'));
const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
const { VehicleProfile, coldRevCeilingRpm, detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
const {
    OverlayRenderer, inspectClusterSlotConfig, resolveCornerRightMode, formatLeadHeadwayParts, cabinHvacPalette, CLUSTER_LAYER_NAMES,
    RIGHT_WIDGET_BASE, SPEED_BASE, TURN_CARD_BASE, ETA_PILL_BASE,
} = require(path.join(APP_DIR, 'overlay_renderer'));
const { ClusterRender } = require(VENDOR_FILES['./cluster_render_client']);
const {
    LayoutStore, DEFAULT_LAYOUT, LOCKED_WIDGETS, mergeExternalLayout,
} = require(path.join(APP_DIR, 'layout_config'));
const {
    SignalHub, FastKw, LeadVehicleTracker, decodeStatusBattery2, decodeCabinTemp,
    createHvacState, feedHvacClimate2, feedHvacClimateMaster, resolveHvacMode,
    calcCarClockOffsetMin,
    computeFrictionBrake, computeChargingState, computeIceBatteryCharge, decodeIceStartReason,
    decodeDscPressure, decodeDscPedal, decodeDscRegen, flagActive,
} = require(path.join(APP_DIR, 'signals'));
const { NavTracker, parseHudStatusText, parseWazeHudShowing, decodeDestinationInfo } = require(path.join(APP_DIR, 'nav_tracker'));
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, hudNavKey, hudRoadKey,
} = require(path.join(APP_DIR, 'hud_nav_renderer'));
const { MediaTracker, parseHmiPlayerMetadata, paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
const { decodeCoverThumb, buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
const { Canvas } = require(path.join(KIT_RT, 'canvas'));
const { check: diagCheck } = require(path.join(KIT_RT, 'readonly-diag'));
const { headUnit } = require(path.join(VENDOR, 'kit', 'tools', 'hu-stub.js'));

let passed = 0;
// ONLY=<part of a name> runs just the tests whose name holds it
async function test(name, fn) {
    if (process.env.ONLY && name.indexOf(process.env.ONLY) < 0) return;
    await fn();
    passed++;
    console.log('PASS ' + name);
}

function stripCommentsAndStrings(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/'([^'\\]|\\.)*'/g, "''")
        .replace(/"([^"\\]|\\.)*"/g, '""');
}

function inBox(x, y, box) {
    return x >= box[0] && x < box[2] && y >= box[1] && y < box[3];
}

(async () => {
    /* 1. ES2017 / Node 8.16.2 Syntax & Font Charset Check */
    await test('Node 8.16.2 (ES2017) syntax & baked font ASCII+degree check', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        assert(files.length >= 6);
        assert(!files.includes('shoulder_graphs.js'), 'shoulder_graphs.js must be retired');
        for (let i = 0; i < files.length; i++) {
            const p = path.join(APP_DIR, files[i]);
            const code = fs.readFileSync(p, 'utf8');
            new vm.Script(code, { filename: files[i] });
            const stripped = stripCommentsAndStrings(code);
            assert(!/\?\./.test(stripped), files[i] + ': forbidden optional chaining ?.');
            assert(!/\?\?/.test(stripped), files[i] + ': forbidden nullish coalescing ??');
            assert(!/Object\.fromEntries/.test(stripped), files[i] + ': forbidden Object.fromEntries');
            assert(!/\.flat\s*\(/.test(stripped), files[i] + ': forbidden Array.prototype.flat');
            const reText = /\.text\([^;\n]+\)/g;
            let m;
            while ((m = reText.exec(code)) !== null) {
                for (let j = 0; j < m[0].length; j++) {
                    const cp = m[0].codePointAt(j);
                    assert(cp <= 0x7e || cp === 0x00b0, files[i] + ' unsupported glyph codepoint in: ' + m[0]);
                }
            }
        }
    });

    /* 2. ReadOnlyDiag Enforcement */
    await test('ReadOnlyDiag security audit (no raw diag import, write UDS blocked)', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        for (let i = 0; i < files.length; i++) {
            const code = fs.readFileSync(path.join(APP_DIR, files[i]), 'utf8');
            assert(!/require\(['"]\.\/kit\/diag['"]\)/.test(code), files[i] + ' must not require raw ./kit/diag');
        }
        diagCheck(0x12, 0x22, [0xF4, 0x0C], false);
        diagCheck(0x12, 0x01, [0x5E], false);
        diagCheck(0x12, 0x09, [0x02], false);
        diagCheck(0xDF, 0x22, [0xF1, 0x50], true);
        [0x10, 0x11, 0x14, 0x27, 0x28, 0x2C, 0x2E, 0x2F, 0x31, 0x34, 0x3E, 0x85].forEach((sid) => {
            assert.throws(() => diagCheck(0x12, sid, [0x01], false), /not allowed/);
        });
        assert.throws(() => diagCheck(0xDF, 0x22, [0x56, 0x56], true), /22 F1 50/);
    });

    /* 3. Units Decoding, Auto Sync & Overrides */
    await test('Units decode BMW signals + support Auto/US/Metric/UK overrides', () => {
        const metricDet = unitsMod.decodeCarUnits({
            unitOfMeasurementTemperature: 1,
            unitOfMeasurementAirPressure: 1,
            unitOfMeasurementDistance: 1,
            unitOfMeasurementConsumptionFuel: 1,
            unitOfMeasurementConsumptionElectric: 'KWH_100KM',
        });
        const autoMetric = unitsMod.resolveUnits({ unitSystem: 'auto' }, metricDet);
        assert.strictEqual(autoMetric.tempUnit, 'C');
        assert.strictEqual(autoMetric.pressUnit, 'bar');
        assert.strictEqual(autoMetric.fuelEffUnit, 'l_100km');
        assert.strictEqual(autoMetric.evEffUnit, 'kwh_100km');

        const usOverride = unitsMod.resolveUnits({ unitSystem: 'us' }, metricDet);
        assert.strictEqual(usOverride.tempUnit, 'F');
        assert.strictEqual(usOverride.fuelEffUnit, 'mpg_us');
        assert.strictEqual(usOverride.evEffUnit, 'mi_kwh');
        assert.strictEqual(usOverride.pressUnit, 'psi');

        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.US_PRESET).value, '3.8');
        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.METRIC_PRESET).value, '16.4');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, false, unitsMod.US_PRESET).value, '33.6');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.US_PRESET).value, '99+');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.METRIC_PRESET).value, '0.0');
        assert.strictEqual(unitsMod.formatTemp(23.5, unitsMod.US_PRESET).text, '74\u00B0F');
    });

    /* 4. Efficiency Raw Instantaneous (Shows '---' at 0 mph) & DFCO */
    await test('Efficiency reports raw instant mi/kWh when moving, returns null (---) at 0 mph & handles DFCO', () => {
        const eff = new EfficiencyTracker();
        let t = 100000;
        const cruising = eff.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, t + 1000);
        assert(Math.abs(cruising.evKmPerKwh - 6.0) < 0.05, 'expected 6.0 km/kWh, got ' + cruising.evKmPerKwh);

        const stopped = eff.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.6 }, t + 2000);
        assert.strictEqual(stopped.evKmPerKwh, null, 'stopped at 0 mph must return null so UI shows --- mi/kWh');

        const renderer = new OverlayRenderer({ allowPanel: true });
        const profile = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        renderer.render({
            telemetry: { speedKmh: 0, rpm: 0, hvKw: 1.6, soc: 68, battTempC: 23.5, stage: 'D', program: 'D', gear: 1 },
            units: unitsMod.US_PRESET,
            profile,
            efficiency: stopped,
        }, { enabled: true, gearDisplay: 'next_to_d' }, t + 2000);
        assert.strictEqual(renderer.lastSummary.hero.value, '---');
        assert.strictEqual(renderer.lastSummary.hero.unit, 'mi/kWh');
        assert.strictEqual(renderer.lastSummary.subText, '1.6 kW');
        assert.strictEqual(renderer.lastSummary.subBolt, false);

        const gasRes = eff.update({ speedKmh: 95, rpm: 1800, engineOn: true, dmeFuelLh: 0.0 }, t + 3000);
        assert.strictEqual(gasRes.isDfco, true);
    });

    /* 5. VehicleProfile Hysteresis, Cold Ceiling & Smart Alerts */
    await test('VehicleProfile auto PHEV/ICE detection, 1.5s hysteresis, cold ceiling & alerts', () => {
        const vp = new VehicleProfile();
        let t = 50000;
        let p = vp.evaluate({ speedKmh: 60, rpm: 0, hvKw: 14, soc: 70, oilTempC: 45 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t);
        assert.strictEqual(p.isEv, true);
        assert.strictEqual(p.mode, 'ev_drive');
        p = vp.evaluate({ speedKmh: 85, rpm: 2200, hvKw: 2, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 500);
        assert.strictEqual(p.engineOn, true);
        assert.strictEqual(p.mode, 'gas_cold');
        assert.strictEqual(coldRevCeilingRpm(48, 75), 3900);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 1000);
        assert.strictEqual(p.engineOn, true);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 2600);
        assert.strictEqual(p.engineOn, false);
        assert.strictEqual(p.mode, 'ev_drive');

        const ast = { _v12LowSince: 0, _soc12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: { FL: { pressureBar: 2.4, targetBar: 2.4 } }, gearboxOilC: 85, v12: 14.1, soc12: 84 }, unitsMod.US_PRESET, ast, 1000), null);
        const lowTire = detectAnomaly({ tpms: { FL: { pressureBar: 1.9, targetBar: 2.4 } } }, unitsMod.US_PRESET, ast, 2000);
        assert(lowTire && lowTire.id === 'tpms' && lowTire.label.indexOf('FL') === 0);
        const hotGbx = detectAnomaly({ gearboxOilC: 110 }, unitsMod.US_PRESET, ast, 3000);
        assert(hotGbx && hotGbx.id === 'gbox');
        assert.strictEqual(detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 3200), null);
        const lowSoc12 = detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 8500);
        assert(lowSoc12 && lowSoc12.id === 'soc12' && lowSoc12.severity === 'amber' && lowSoc12.label === '12V 48%');
        const critSoc12 = detectAnomaly({ soc12: 35 }, unitsMod.US_PRESET, ast, 9000);
        assert(critSoc12 && critSoc12.id === 'soc12' && critSoc12.severity === 'red');
        assert.strictEqual(detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 10000), null);
        const lowV12 = detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 16000);
        assert(lowV12 && lowV12.id === 'v12');
    });

    /* 6. Gear Digit Strictly Clear of KOMBI4 GEAR_WIN (1380..1460) & Baseline Aligned (664..698) */
    await test('Gear digit stays strictly clear of GEAR_WIN (x >= 1461), left of cabin_temp (1488..1539), and hides in S/M/P/R/N', () => {
        const r = new OverlayRenderer({ allowPanel: true });
        const modelBase = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 14.2, soc: 68, soc12: 86, cabinTempC: 22.0, battTempC: 23.5, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 2 },
        };

        [-12, 0, 12].forEach((nudgeX) => {
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', clusterNudgeX: nudgeX }, 1000);
            assert.strictEqual(r.layers.gear_d.visible, true);
            const gd = r.layers.gear_d;
            assert(gd.rect.x >= 1461 && gd.rect.x <= 1464, 'gear_d layer rect must stay strictly clear of GEAR_WIN (1461..1464), got x=' + gd.rect.x);
            assert(r.layers.cabin_temp.rect.x >= gd.rect.x + gd.rect.w - 3 && r.layers.cabin_temp.rect.x + r.layers.cabin_temp.rect.w <= 1540,
                'cabin_temp must sit cleanly between gear_d and AMBIENT_TEMP (1540), got ' + JSON.stringify(r.layers.cabin_temp.rect));
            const gdd = gd.cv.d;
            let maxR = 0, maxG = 0, maxB = 0, minWx = 9999, minWy = 999, maxWy = 0;
            for (let py = 0; py < gd.rect.h; py++) {
                for (let px = 0; px < gd.rect.w; px++) {
                    const off = (py * gd.rect.w + px) * 4;
                    const a = gdd[off + 3];
                    if (a === 0) continue;
                    const rr = gdd[off], gg = gdd[off + 1], bb = gdd[off + 2];
                    if (a >= 80) assert(bb - rr <= 30, 'gear_d must stay white in EV mode');
                    if (rr > maxR) maxR = rr;
                    if (gg > maxG) maxG = gg;
                    if (bb > maxB) maxB = bb;
                    const wx = gd.rect.x + px, wy = gd.rect.y + py;
                    assert(wx >= 1461 && wx < 1490, 'gear_d pixel must stay clear of GEAR_WIN (<=1460) at wx=' + wx);
                    if (wx < minWx) minWx = wx;
                    if (wy < minWy) minWy = wy;
                    if (wy > maxWy) maxWy = wy;
                }
            }
            assert(maxR > 200 && maxG > 200 && maxB > 200, 'gear_d expected bright white text pixels');
            if (nudgeX <= 0) assert.strictEqual(minWx, 1461, 'gear_d first ink pixel must sit flush at x=1461 (right outside GEAR_WIN)');
            assert(minWy >= 660 && minWy <= 674, 'gear_d top should align with BMW D (~666), got minWy=' + minWy);
            assert(maxWy >= 690 && maxWy <= 700, 'gear_d bottom should align with BMW D (~696), got maxWy=' + maxWy);
        });

        modelBase.telemetry.program = 'S';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1200);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'M';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1400);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'D';
        ['P', 'R', 'N'].forEach((st) => {
            modelBase.telemetry.stage = st;
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1600);
            assert.strictEqual(r.layers.gear_d.visible, false);
            assert.strictEqual(r.layers.brake_rail.visible, st !== 'P', 'brake_rail must hide in Park (P) and stay visible in ' + st);
        });

        // Stationary / charging state before EGS emits stage (stage=null, speed=0, gear=null) must also hide brake_rail
        modelBase.telemetry.stage = null;
        modelBase.telemetry.gear = null;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1800);
        assert.strictEqual(r.layers.brake_rail.visible, false, 'brake_rail must hide when parked/charging with stage=null');

        // Stopped at traffic light in D (stage='D', speed=0) must keep brake_rail visible
        modelBase.telemetry.stage = 'D';
        modelBase.telemetry.gear = 1;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1900);
        assert.strictEqual(r.layers.brake_rail.visible, true, 'brake_rail must remain visible when stopped in D');
    });

    /* 7. Pixel-Level Hardware Clearance Audit (5 Cluster Zones + 800x480 HUD) */
    await test('Pixel-level hardware clearance check against HOOD, GEAR_WIN, BLACK_BOX, telltales, sub-gauges & full album art', () => {
        const scenarios = [
            {
                name: 'EV drive D5 (idle dim brake rail + large OIL/CL + HV gauge SoC + 12V % + Cabin Temp)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 108, rpm: 0, hvKw: 14.2, soc: 72, soc12: 86, cabinTempC: 22.0, battTempC: 24, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 5, frictionG: 0, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV pure regen D4 (100% SoC width check + dim brake rail)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_regen', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 54, rpm: 0, hvKw: -26, soc: 100, soc12: 100, cabinTempC: 20.0, battTempC: 3, oilTempC: 46, coolantTempC: 70, stage: 'D', program: 'D', gear: 4, frictionG: 0, pureRegen: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV blended brake D3 + ABS (low SoC amber + active friction brake segments + g)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 36, rpm: 0, hvKw: -22, soc: 15, soc12: 49, cabinTempC: 24.5, battTempC: 42, oilTempC: 54, coolantTempC: 76, stage: 'D', program: 'D', gear: 3, frictionG: 0.42, pureRegen: false, absActive: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'Gas cold D6 + TPMS alert (triple-digit °F OIL/CL + 12V %)',
                profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: { id: 'tpms', severity: 'amber', label: 'FL 28psi' } },
                telemetry: { speedKmh: 98, rpm: 2400, soc: 8, soc12: 78, cabinTempC: -8.0, oilTempC: 98, coolantTempC: 96, battTempC: 25, boostBar: 0.4, stage: 'D', program: 'D', gear: 6, frictionG: 0.18, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.2, isDfco: false },
            },
        ];

        const keepoutBoxes = [
            ['LANE_CENTERING', visible.LANE_CENTERING],
            ['BRAKE_ABS_DSC', visible.BRAKE_ABS_DSC],
            ['AUTO_HOLD_PARK', visible.AUTO_HOLD_PARK],
            ['STEERING_FAULT', visible.STEERING_FAULT],
            ['MIDDLE_RIGHT_ICONS', visible.MIDDLE_RIGHT_ICONS],
            ['SPEED_NEEDLE_FAN', visible.SPEED_NEEDLE_FAN],
            ['MAIN_SPEED_DIGITS', visible.MAIN_SPEED_DIGITS],
            ['TRAFFIC_LIGHT_SIGN', visible.TRAFFIC_LIGHT_SIGN],
            ['CENTER_MAP', visible.CENTER_MAP],
            ['MEDIA_WIDGET', visible.MEDIA_WIDGET],
            ['BLACK_BOX', visible.BLACK_BOX],
            ['MASTER_WARN_TRIANGLE', visible.MASTER_WARN_TRIANGLE],
            ['POWER_PCT_LABEL', visible.POWER_PCT_LABEL],
            ['BOTTOM_BRACKET_LINE', visible.BOTTOM_BRACKET_LINE],
            ['FUEL_GAUGE_LOWER_LEFT', visible.FUEL_GAUGE_LOWER_LEFT],
            ['FUEL_RANGE_CLOCK', visible.FUEL_RANGE_CLOCK],
            ['BELT', visible.BELT],
            ['REAR_BELTS_AIRBAG', visible.REAR_BELTS_AIRBAG],
            ['DRIVE_MODE_STOCK_D', visible.DRIVE_MODE_STOCK_D],
            ['GEAR_WIN', visible.GEAR_WIN],
            ['AMBIENT_TEMP', visible.AMBIENT_TEMP],
            ['SOC_GAUGE_LOWER_RIGHT', visible.SOC_GAUGE_LOWER_RIGHT],
            ['EV_RANGE', visible.EV_RANGE],
        ];

        for (let si = 0; si < scenarios.length; si++) {
            const r = new OverlayRenderer({ allowPanel: true });
            r.render({
                units: unitsMod.US_PRESET,
                profile: scenarios[si].profile,
                telemetry: scenarios[si].telemetry,
                efficiency: scenarios[si].efficiency,
            }, {
                enabled: true, gearDisplay: 'next_to_d',
                belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
                hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake',
            }, 3000);

            assert.strictEqual(r.lastSummary.cornerRightMode, 'soc12', 'corner_right must auto-select 12V % now that PHEV HV SoC overlays the HV battery gauge');
            assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must display hv_soc_gauge over the bottom-right HV battery gauge');
            assert.strictEqual(r.layers.cabin_temp.visible, true, 'cabin_temp car-box badge must render left of ambient temp');
            // Verify cabin_temp clears every keepout box (GEAR_WIN, AMBIENT_TEMP, BOTTOM_BRACKET_LINE)
            const ctL = r.layers.cabin_temp;
            let ctPainted = 0;
            for (let py = 0; py < ctL.rect.h; py++) {
                const wy = ctL.rect.y + py;
                for (let px = 0; px < ctL.rect.w; px++) {
                    if (ctL.cv.d[(py * ctL.rect.w + px) * 4 + 3] === 0) continue;
                    ctPainted++;
                    const wx = ctL.rect.x + px;
                    for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                        assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                            scenarios[si].name + ' cabin_temp hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(ctPainted > 250, 'cabin_temp car-silhouette badge must paint frame + digits');
            assert.strictEqual(r.layers.below_speed.rect.x, 392, 'below_speed must sit shifted left at x=392 under main speed digits');
            assert.strictEqual(r.layers.below_speed.rect.y, 445, 'below_speed must sit shifted down at y=445 for balanced clearance under speed & above traffic light sign');
            assert.strictEqual(r.layers.corner_right.rect.y, 646, 'corner_right must sit shifted 3px down at y=646 away from battery icon');
            assert.strictEqual(CLUSTER_LAYER_NAMES.length, 5);
            CLUSTER_LAYER_NAMES.forEach((name) => {
                const l = r.layers[name];
                assert(l && l.visible, scenarios[si].name + ' missing ' + name);
                const { x: ox, y: oy, w, h } = l.rect;
                const d = l.cv.d;
                let paintedCount = 0;
                let topHalfPixels = 0;
                let bottomHalfPixels = 0;
                let maxTagBlueness = -1;
                for (let py = 0; py < h; py++) {
                    const wy = oy + py;
                    for (let px = 0; px < w; px++) {
                        const off = (py * w + px) * 4;
                        const a = d[off + 3];
                        if (a === 0) continue;
                        paintedCount++;
                        if (py < h / 2) topHalfPixels++; else bottomHalfPixels++;
                        if (name === 'corner_right' && py < 26 && a > 180) {
                            const blueness = d[off + 2] - d[off];
                            if (blueness > maxTagBlueness) maxTagBlueness = blueness;
                        }
                        const wx = ox + px;
                        assert(wy > visible.hoodY(wx) + 4, scenarios[si].name + ' ' + name + ' pixel under HOOD at (' + wx + ',' + wy + ')');
                        for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                            assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                                scenarios[si].name + ' ' + name + ' hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                        }
                    }
                }
                if (name === 'corner_right') {
                    assert(maxTagBlueness <= 22, 'corner_right SOC label must stay neutral gray matching battery icon (not blue), got B-R=' + maxTagBlueness);
                }
                assert(paintedCount > 30, scenarios[si].name + ' ' + name + ' expected painted pixels');
                if (name === 'corner_left' || name === 'corner_right') {
                    assert(topHalfPixels > 25 && bottomHalfPixels > 40,
                        scenarios[si].name + ' ' + name + ' must render large two-line readout');
                }
                if (name === 'brake_rail' && scenarios[si].telemetry.frictionG === 0) {
                    assert.strictEqual(topHalfPixels, 0, scenarios[si].name + ' idle brake_rail must omit text above segments');
                    assert(bottomHalfPixels >= 1000, scenarios[si].name + ' idle brake_rail must keep 20 dim segments visible');
                }
            });

            // Also verify right_widget stays inside KOMBI4's right-wing pocket, clear of HOOD, CENTER_MAP, telltales & gauges
            const rwL = r.layers.right_widget;
            assert(rwL && rwL.visible, scenarios[si].name + ' expected right_widget visible');
            const rwKeepouts = keepoutBoxes.filter((kb) => kb[0] !== 'MEDIA_WIDGET' && kb[0] !== 'BLACK_BOX');
            let rwPainted = 0;
            for (let py = 0; py < rwL.rect.h; py++) {
                const wy = rwL.rect.y + py;
                for (let px = 0; px < rwL.rect.w; px++) {
                    if (rwL.cv.d[(py * rwL.rect.w + px) * 4 + 3] === 0) continue;
                    rwPainted++;
                    const wx = rwL.rect.x + px;
                    assert(wy > visible.hoodY(wx) + 4, 'right_widget pixel under HOOD at (' + wx + ',' + wy + ')');
                    for (let ki = 0; ki < rwKeepouts.length; ki++) {
                        assert(!inBox(wx, wy, rwKeepouts[ki][1]),
                            'right_widget hits ' + rwKeepouts[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(rwPainted > 500, 'right_widget must paint rich content');

            const hudL = r.layers.hud_main;
            const win = visible.HUD_WINDOW;
            assert(hudL.rect.x >= win.x && hudL.rect.y >= win.y &&
                hudL.rect.x + hudL.rect.w <= win.x + win.w &&
                hudL.rect.y + hudL.rect.h <= win.y + win.h, 'hud_main outside HUD_WINDOW');
            assert(hudL.rect.x + hudL.rect.w <= visible.HUD_STOCK_NAV[0], 'hud_main hits HUD nav');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main hits Assisted Driving / ACC display (y>=202)');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_BMW[1], 'hud_main hits HUD_BMW speed/Sport rev band');
        }

        // Metric KOMBI4 cabin_temp non-overlapping placement check (+14.5°C spans 1495..1674 on real G20/G30 clusters)
        const rIce = new OverlayRenderer({ allowPanel: true });
        rIce.render({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            telemetry: { speedKmh: 60, rpm: 1800, oilTempC: 92, coolantTempC: 90, cabinTempC: 22.0, stage: 'D', program: 'D', gear: 4, frictionG: 0 },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.5, isDfco: false },
        }, { enabled: true, gearDisplay: 'next_to_d' }, 3500);
        assert.strictEqual(rIce.layers.cabin_temp.rect.x, 1712, 'Metric ICE cabin_temp must sit right of stock +14.5C at x=1712');
        assert(rIce.layers.cabin_temp.rect.x >= 1678 && rIce.layers.cabin_temp.rect.x + rIce.layers.cabin_temp.rect.w <= 1810,
            'Metric ICE cabin_temp must clear both stock +14.5C (<=1674) and corner_right (>=1816)');

        const rPhevMetric = new OverlayRenderer({ allowPanel: true });
        rPhevMetric.render({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            telemetry: { speedKmh: 60, rpm: 0, hvKw: 12, soc: 65, oilTempC: 50, coolantTempC: 72, cabinTempC: 22.0, stage: 'D', program: 'D', gear: 5, frictionG: 0 },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
        }, { enabled: true, gearDisplay: 'next_to_d' }, 3600);
        assert.strictEqual(rPhevMetric.layers.cabin_temp.rect.x, 1170, 'Metric PHEV cabin_temp must sit left of COMFORT at x=1170');
        assert(rPhevMetric.layers.cabin_temp.rect.x >= 1164 && rPhevMetric.layers.cabin_temp.rect.x + rPhevMetric.layers.cabin_temp.rect.w <= 1228,
            'Metric PHEV cabin_temp must clear ETA pill (<=1160) and DRIVE_MODE_STOCK_D (>=1230)');
    });

    /* 8. Friction Brake Physics, Lift-Throttle Regen Gate, Brake Hold & Corner-Right Mode */
    await test('Friction brake longitudinal force balance, lift-throttle regen gate, stationary hold & corner_right SoC %', () => {
        // BN2020 brake flag variants (German enum strings + resting numeric code)
        assert.strictEqual(flagActive('FAHRER_BREMST_NICHT'), false);
        assert.strictEqual(flagActive('FAHRER_BREMST'), true);
        assert.strictEqual(flagActive(1, 1), false, 'learned resting value 1 must map to false');
        assert.strictEqual(flagActive(2, 1), true, 'active value 2 must map to true');
        assert.strictEqual(flagActive(3, 1), null, '2-bit BN2020 invalid 3 must map to null');

        // Pure lift-off throttle regen (foot OFF brake pedal, even if UDS hvKw is temporarily null!) must NEVER light friction bar
        const liftOffNoUds = computeFrictionBrake({ speedKmh: 58, rpm: 0, gear: 5, hvKw: null, recupPct: 28, gLong: -0.14, pedalPct: 0, driverBraking: false, massKg: 2100 });
        assert.strictEqual(liftOffNoUds.frictionG, 0, 'lift-off throttle regen must never show friction brake');
        assert.strictEqual(liftOffNoUds.pureRegen, true);

        const pure = computeFrictionBrake({ speedKmh: 54, rpm: 0, gear: 4, hvKw: -26.0, gLong: -0.11, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(pure.frictionG, 0);
        assert.strictEqual(pure.pureRegen, true);

        const blend = computeFrictionBrake({ speedKmh: 36, rpm: 0, gear: 3, hvKw: -22.0, gLong: -0.34, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert(blend.frictionG > 0.14 && blend.frictionG < 0.28, 'expected ~0.20g friction, got ' + blend.frictionG);
        assert(blend.frictionKw > 30);

        // Stationary brake hold (stopped at 0 mph in D with foot on brake): brakeHold=true, frictionG=0
        const holdStop = computeFrictionBrake({ speedKmh: 0, rpm: 0, gear: 1, hvKw: 0.8, gLong: 0.0, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(holdStop.frictionG, 0);
        assert.strictEqual(holdStop.brakeHold, true);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: -20, soc: 65, battTempC: 24, oilTempC: 50, coolantTempC: 75, stage: 'D', program: 'D', gear: 4, frictionG: 0.22 },
        };
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4000);
        const br = r.layers.brake_rail;
        assert.strictEqual(br.visible, true);
        assert.strictEqual(br.rect.y + 21, 630, 'brake_rail segments must sit lowered at world y=630..637');
        assert(br.rect.x + 294 <= 1576, 'brake_rail right edge must clear CHARGE needle arc');
        const rightOff = (24 * br.rect.w + (br.rect.w - 8)) * 4;
        const leftOff = (24 * br.rect.w + 10) * 4;
        assert(br.cv.d[rightOff] > 200 && br.cv.d[rightOff + 3] === 255, 'rightmost segment must light up first');
        assert(br.cv.d[leftOff] < 80 && br.cv.d[leftOff + 3] === 125, 'leftmost unlit segment must stay dim visible');

        r.render(model, { enabled: true, brakeIndicator: 'bar_only' }, 4100);
        let topPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) topPx++;
            }
        }
        assert.strictEqual(topPx, 0, 'bar_only must omit numeric g text');

        // Stationary brakeHold renders 1 lit segment and zero fake g text even in bar_num mode
        model.telemetry.speedKmh = 0;
        model.telemetry.frictionG = 0;
        model.telemetry.brakeHold = true;
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4200);
        assert.strictEqual(r.lastSummary.brakeLit, 1);
        let holdTopPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) holdTopPx++;
            }
        }
        assert.strictEqual(holdTopPx, 0, 'stationary brakeHold must not show fake g text');

        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc12: 86, soc: 68 }, true), 'soc12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { v12: 14.1, soc: 68 }, true), 'v12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc: 68 }, false), 'soc');
        assert.strictEqual(resolveCornerRightMode('soc12', { vehicleType: 'ice' }, {}), 'soc12');
        assert.strictEqual(resolveCornerRightMode('soc', { vehicleType: 'phev' }, {}), 'soc');
        assert.strictEqual(resolveCornerRightMode('batt', { vehicleType: 'phev' }, {}), 'batt');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { iatC: 28 }), 'iat');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { soc12: 82, iatC: 28 }), 'soc12');
    });

    /* 9. Real DidReader + SignalHub UDS Byte-Frame + FastKw + Self-Healing SME Wake Test */
    await test('SignalHub + DidReader + FastKw decode UDS bytes, write eDrive wanted IPC & auto-recover from silent SME', async () => {
        // Verify FastKw RLS needle-to-kW interpolation bridges UDS gaps smoothly
        const fkw = new FastKw();
        fkw.needle(20, 0, 1000);
        fkw.reading(15.6, 1250);
        fkw.needle(0, 40, 1500);
        fkw.reading(-21.4, 1750);
        fkw.needle(10, 0, 2000);
        fkw.reading(8.1, 2250);
        fkw.needle(20, 0, 2600);
        const estKw = fkw.now(2700);
        assert(typeof estKw === 'number' && estKw > 12 && estKw < 19, 'FastKw expected ~15.6 kW, got ' + estKw);

        const tmpWanted = path.join(os.tmpdir(), 'edrive-wanted-' + process.pid + '.json');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let smeSilent = false;
        let wokeCount = 0;
        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: (ecu) => (ecu === 7 ? smeSilent : false),
            wake: (ecu) => { if (ecu === undefined || ecu === 7) { smeSilent = false; wokeCount++; } },
            cancel: () => {},
            async physical(ecu, sid, payload) {
                if (ecu === 7 && smeSilent) return null;
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid === 0x22) {
                    const did = ((payload[0] << 8) | payload[1]).toString(16).toUpperCase().padStart(4, '0');
                    // SME 0x07: DDBC = 73.5% (735 = 0x02DF), DDB4 = 355.00V (35500 = 0x8AAC), DD69 = -40.00A (-4000 = 0xFFFFF060) => +14.20 kW
                    if (ecu === 7 && did === 'DDBC') return [0x62, 0xDD, 0xBC, 0x02, 0xDF];
                    if (ecu === 7 && did === 'DDB4') return [0x62, 0xDD, 0xB4, 0x8A, 0xAC];
                    if (ecu === 7 && did === 'DD69') return [0x62, 0xDD, 0x69, 0xFF, 0xFF, 0xF0, 0x60];
                    if (ecu === 7 && did === 'DDC0') return [0x62, 0xDD, 0xC0, 0x09, 0x60, 0x09, 0xC4, 0x09, 0x92]; // avg = 24.50C
                    if (ecu === 18 && did === 'F442') return [0x62, 0xF4, 0x42, 0x37, 0x14]; // 14.100V
                    if (ecu === 24 && did === '6000') return [0x62, 0x60, 0x00, 122]; // 82C
                    if (ecu === 18 && did === 'F40F') return [0x62, 0xF4, 0x0F, 68]; // 28C
                }
                return null;
            },
        };

        const ctxStub = {
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'auto' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'auto')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-ipc-' + process.pid),
            edriveWantedPath: tmpWanted,
        });
        hub.start();
        await hub.pollNow();
        const snap = hub.snapshot(Date.now());

        // Simulate transient gateway contention muting SME, then verify pollNow() / wakeUds() un-silences SME
        smeSilent = true;
        await hub.pollNow();
        assert.strictEqual(smeSilent, false, 'pollNow/wakeUds must clear silent SME state');
        assert(wokeCount >= 2);
        const wantedJson = JSON.parse(fs.readFileSync(tmpWanted, 'utf8'));
        assert.strictEqual(wantedJson.power, true);
        assert.strictEqual(wantedJson.soc, true);

        hub.stop();
        try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }

        assert.strictEqual(snap.demo, false);
        assert.strictEqual(snap.smeAnswered, true);
        assert(Math.abs(snap.soc - 73.5) < 0.05, 'expected UDS SoC 73.5%, got ' + snap.soc);
        assert(Math.abs(snap.hvKw - 14.2) < 0.05, 'expected UDS HV power +14.2 kW, got ' + snap.hvKw);
        assert(Math.abs(snap.battTempC - 24.5) < 0.05, 'expected UDS cellT avg 24.5C, got ' + snap.battTempC);
        assert(Math.abs(snap.v12 - 14.1) < 0.05, 'expected UDS 12V 14.1V, got ' + snap.v12);
        assert.strictEqual(snap.gearboxOilC, 82);
        assert.strictEqual(snap.iatC, 28);
    });

    /* 10. Live Binary Socket Protocol: Default 0x203 Active + Legacy 0x202 Power-Gauge Conflict Guard */
    await test('Live cluster-render socket protocol: default 0x203 works out-of-the-box & legacy 0x202 is blocked', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-ov-test-'));
        const confDir = path.join(tmpDir, 'conf');
        fs.mkdirSync(confDir);
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        const sockPath = path.join(tmpDir, 'cr.sock');

        const recorded = { layers: [], frames: [], ops: [] };
        function attachServerWireHandler(sock) {
            let buf = Buffer.alloc(0);
            sock.on('data', (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 5) {
                    const len = buf.readUInt32LE(0);
                    if (buf.length < 4 + len) break;
                    const type = buf[4];
                    const body = buf.slice(5, 4 + len);
                    buf = buf.slice(4 + len);
                    if (type === 0x4a) {
                        const m = JSON.parse(body.toString('utf8'));
                        recorded.ops.push(m);
                        if (m.op === 'hello') {
                            const ev = Buffer.from(JSON.stringify({ ev: 'hello', backend: 'test', targets: 'hud panel map', proto: 1 }), 'utf8');
                            const msg = Buffer.alloc(5 + ev.length);
                            msg.writeUInt32LE(ev.length + 1, 0);
                            msg[4] = 0x4a;
                            ev.copy(msg, 5);
                            sock.write(msg);
                        } else if (m.op === 'layer') {
                            recorded.layers.push(m);
                        }
                    } else if (type === 0x46) {
                        recorded.frames.push({ ref: body.readUInt32LE(0), rects: body.readUInt16LE(12), bytes: body.length });
                    }
                }
            });
        }

        const server = net.createServer(attachServerWireHandler);
        const serverBound = await new Promise((resolve) => {
            server.once('error', () => resolve(false));
            server.listen(sockPath, () => resolve(true));
        });
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));

        const canConnectUnix = !serverBound ? false : await new Promise((resolve) => {
            const c = net.connect(sockPath, () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });

        let CustomCR = ClusterRender;
        if (!canConnectUnix) {
            CustomCR = class InMemoryClusterRender extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    const serverEnd = new EventEmitter();
                    clientEnd.write = (buf) => { setImmediate(() => serverEnd.emit('data', Buffer.from(buf))); return true; };
                    serverEnd.write = (buf) => { setImmediate(() => clientEnd.emit('data', Buffer.from(buf))); return true; };
                    clientEnd.destroy = () => {
                        setImmediate(() => {
                            clientEnd.emit('close');
                            serverEnd.emit('close');
                        });
                    };
                    serverEnd.destroy = clientEnd.destroy;
                    attachServerWireHandler(serverEnd);
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('connect', () => {
                        this.connected = true;
                        this._send({ op: 'hello', app: this.app, proto: 1 });
                    });
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    setImmediate(() => clientEnd.emit('connect'));
                }
            };
        }

        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        delete process.env.CLUSTER_METRICS_BENCH;

        const modelA = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 70, rpm: 0, hvKw: 14.2, soc: 68, battTempC: 23, stage: 'D', program: 'D', gear: 5, navRouteActive: false, navHasLanes: false },
        };

        // Phase A1: Default 'panel_only' activates all 5 outer zones + right_widget (6 panel layers) + 3-line HUD!
        assert.strictEqual(inspectClusterSlotConfig(confDir).safe, true);
        assert.strictEqual(inspectClusterSlotConfig(confDir).conflictSlot, false);
        const rDefault = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rDefault.connect();
        await wait(60);
        const fullCfg = {
            enabled: true, gearDisplay: 'next_to_d',
            belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
            hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake',
        };
        rDefault.render(modelA, fullCfg, 5000);
        await wait(60);

        assert.strictEqual(recorded.layers.filter((l) => l.target === 'panel' && (!l.kind || l.kind === 'image')).length, 7, 'when crHostMask is absent, fullview_dials falls back to native and activates 5 outer zones + hv_soc_gauge + right_widget (auto-hiding speed)');
        assert.strictEqual(recorded.layers.some((l) => l.target === 'panel' && l.kind === 'effect'), false, 'must never create blackening overlay effect layers');
        assert(rDefault.layerCount() <= 16);
        assert(rDefault.pixelBytesTotal() < 3.5 * 1024 * 1024);

        const firstFrames = recorded.frames.length;
        rDefault.render(modelA, fullCfg, 5250);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames, 'identical render must send zero frames');

        modelA.telemetry.gear = 6;
        rDefault.render(modelA, fullCfg, 5500);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames + 2);

        // Retired clusterSlotMode ('auto'/'map_only') always keeps full panel & right_widget enabled
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        rDefault.render(modelA, Object.assign({}, fullCfg, { clusterSlotMode: 'map_only' }), 5800);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.clusterSlotMode, 'panel_only');
        assert.strictEqual(rDefault.lastSummary.panelAllowed, true, 'retired clusterSlotMode must keep full panel 0x203 active');
        assert.strictEqual(rDefault.layers.below_speed.visible, true);
        assert.strictEqual(rDefault.layers.corner_left.visible, true);
        assert.strictEqual(rDefault.layers.corner_right.visible, true);
        assert.strictEqual(rDefault.layers.right_widget.visible, true);
        assert(!rDefault.layers.map_speed || !rDefault.layers.map_speed.visible);
        assert(!rDefault.layers.map_left || !rDefault.layers.map_left.visible);
        assert(!rDefault.layers.map_right || !rDefault.layers.map_right.visible);
        assert.strictEqual(rDefault.layers.corner_left.rect.x, 8, 'outer corner_left stays in original rim position');

        // Phase A3: HUD navigation auto-yield -> active route unmaps hud_main (0x323) so KOMBI4 restores BMW HUD directions (0x300)
        modelA.telemetry.navRouteActive = true;
        rDefault.render(modelA, Object.assign({}, fullCfg, { hudNavMode: 'yield_route' }), 6300);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(rDefault.layers.hud_main.visible, false, 'HUD must yield 0x323 during active navigation route');
        rDefault.render(modelA, { enabled: true, hudNavMode: 'keep', hudLine1: 'efficiency', hudLine2: 'soc', hudLine3: 'temps' }, 6400);
        await wait(30);
        assert.strictEqual(rDefault.layers.hud_main.visible, true, 'hudNavMode=keep must keep HUD visible');
        modelA.telemetry.navRouteActive = false;
        rDefault.close();

        // Phase B: Legacy local.conf with panel_slot = 0x202 -> blocked to protect BMW Power Gauge & Media!
        recorded.layers.length = 0;
        recorded.frames.length = 0;
        fs.writeFileSync(path.join(confDir, 'cluster-render.local.conf'), 'panel_slot = 0x202\n');
        const stConflict = inspectClusterSlotConfig(confDir);
        assert.strictEqual(stConflict.safe, false);
        assert.strictEqual(stConflict.conflictSlot, true);

        const rConflict = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rConflict.connect();
        await wait(60);
        rConflict.render(modelA, Object.assign({}, fullCfg, { clusterSlotMode: 'panel_only' }), 7000);
        await wait(60);
        assert.strictEqual(recorded.layers.some((l) => l.target === 'panel'), false, 'must NOT map panel onto slot 0x202');
        assert.strictEqual(recorded.layers.some((l) => l.target === 'hud'), true);
        const mapLayer = recorded.layers.find((l) => l.target === 'map');
        assert(mapLayer && mapLayer.contend === 0);
        rConflict.close();

        if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench;
        if (serverBound) await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 11. End-to-End Built App Runtime in hu-stub.js (3-Tab Native Settings + Widget Checkboxes + DIAG) */
    await test('End-to-end built app runtime in hu-stub.js (3-tab General/Cluster/HUD + DIAG screen)', async () => {
        const stageDir = path.join(ROOT, 'dist', 'id7_cockpit_plus');
        if (!fs.existsSync(path.join(stageDir, 'source', 'package.json'))) {
            if (process.env.CI || process.env.REQUIRE_DIST === '1') {
                throw new Error('Missing built bundle dist/id7_cockpit_plus (run build.py --stub-sdk id7_cockpit_plus first)');
            }
            console.log('  SKIP built RHMI/hu-stub runtime verification (dist/id7_cockpit_plus not built locally without Python 3)');
            return;
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plus-hu-'));
        const dataDir = path.join(tmpDir, 'data');
        // the built app installs its V8 code cache (Node 8): keep the cache files out of the working directory
        if (!process.env.COCKPIT_CODE_CACHE_DIR) process.env.COCKPIT_CODE_CACHE_DIR = path.join(tmpDir, 'v8cache');
        const ipcDir = path.join(tmpDir, 'ipc');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(ipcDir, { recursive: true });

        // Verify built uiDescription.json uses BMW's native full-width LT_State_Wide across all screens
        const uiXml = fs.readFileSync(path.join(stageDir, 'rhmiData', 'uiDescription', 'application.xml'), 'utf8');
        const wideMatches = uiXml.match(/widget="LT_State_Wide"/g) || [];
        assert(wideMatches.length >= 6, 'MAIN, GENERAL, CLUSTER, COCKPIT_NAV, HUD, and DIAG must all use native LT_State_Wide');
        assert(uiXml.indexOf('widget="LT_CheckBox_1Row"') >= 0, 'CLUSTER/GENERAL must include native BMW checkbox switches');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(stageDir, 'rhmiData', 'uiDescription', 'uiDescription.json'), 'utf8'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'GENERAL'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'CLUSTER'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'COCKPIT_NAV'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'HUD'));
        const clusterCont = Object.values(uiDesc.containers).find((c) => c.name === 'CLUSTER');
        const chgComp = Object.values(clusterCont.components).find((c) => c.name === 'WIDGET_CHARGING');
        assert(chgComp && chgComp.type === 'checkBox', 'CLUSTER must include WIDGET_CHARGING checkbox');

        const enStrings = fs.readFileSync(path.join(stageDir, 'rhmiData', 'strings', 'en_GB.json'), 'utf8');
        assert(enStrings.indexOf('github.com/') >= 0, 'Settings footer must link to GitHub repository');
        assert.strictEqual(enStrings.toLowerCase().indexOf('cauliflowermossgrape'), -1, 'No cauliflowermossgrape link in UI strings');

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.COCKPIT_PLUS_SOCKET;
        const prevBench = process.env.COCKPIT_PLUS_BENCH;
        process.env.CLUSTER_INFO_DIR = ipcDir;
        process.env.COCKPIT_PLUS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.COCKPIT_PLUS_BENCH = '1';

        const errors = [];
        const cellsUpdated = {};
        const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
        const pictures = [];
        const prevReport = [process.env.COCKPIT_LOGS_SOCK, process.env.COCKPIT_PATCH_SOCK, process.env.COCKPIT_REPORT_DIR];
        process.env.COCKPIT_LOGS_SOCK = path.join(tmpDir, 'no-logs.sock');
        process.env.COCKPIT_PATCH_SOCK = path.join(tmpDir, 'no-patch.sock');
        process.env.COCKPIT_REPORT_DIR = path.join(tmpDir, 'report');
        const hu = headUnit(stageDir, { live: true, dataDir, log, image: async (name, cv) => { pictures.push({ name, w: cv.w, h: cv.h }); } });
        const origCells = hu.ui.cells;
        hu.ui.cells = (name, row, obj) => {
            cellsUpdated[name] = obj;
            return origCells(name, row, obj);
        };

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
            hu.start();
            await wait(120);
            assert.strictEqual(errors.length, 0, 'startup must produce zero errors: ' + errors.join('; '));
            assert(cellsUpdated.STATUS_SUMMARY, 'STATUS_SUMMARY native row must populate on MAIN');
            assert(cellsUpdated.TAB_GENERAL && cellsUpdated.TAB_CLUSTER && cellsUpdated.TAB_HUD, 'MAIN 3 setting category tabs must populate');

            // Navigate across General, Cluster, and HUD screens and exercise switches/checkboxes/dropdowns
            hu.ui.comp('TAB_GENERAL').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('GENERAL'), 'TAB_GENERAL must open GENERAL page');
            hu.ui.comp('SET_ENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('enabled'), false);
            hu.ui.comp('SET_ENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('enabled'), true);

            hu.ui.comp('TAB_GENERAL').emit('action', {});
            await wait(15);
            hu.ui.comp('SET_UILANGUAGE').emit('action', { row: 2 }); // 'zh-TW'
            await wait(15);
            assert.strictEqual(hu.settings.get('uiLanguage'), 'zh-TW');
            hu.ui.comp('SET_UILANGUAGE').emit('action', { row: 0 }); // 'auto'
            await wait(15);
            assert.strictEqual(hu.settings.get('uiLanguage'), 'auto');
            hu.ui.comp('TAB_CLUSTER').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('CLUSTER'), 'TAB_CLUSTER must open CLUSTER page');
            assert(!Object.values(clusterCont.components).some((c) => c.name === 'SET_CLUSTERSLOTMODE'), 'clusterSlotMode must be removed from UI');
            assert(!Object.values(clusterCont.components).some((c) => c.name === 'SET_CLUSTERPROFILE'), 'clusterProfile must be removed from UI');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 2 }); // 'batt'
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'batt');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 0 }); // 'auto' -> soc
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'auto');
            hu.ui.comp('SET_WIDGETTRIP').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetTrip'), false);
            hu.ui.comp('SET_WIDGETTRIP').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetTrip'), true);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), false);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), true);

            // Interactive free-positioning studio (LAYOUT_POS) & zero duplicated setting keys across menus
            const seenMenuKeys = new Set();
            const rawAppSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
            (rawAppSpec.screens || []).forEach((sc) => {
                (sc.settings || []).forEach((ent) => {
                    if (typeof ent === 'string') {
                        assert(!seenMenuKeys.has(ent), 'Setting key duplicated across menus: ' + ent + ' (in ' + sc.name + ')');
                        seenMenuKeys.add(ent);
                    }
                });
            });
            hu.ui.comp('BTN_REPORT').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('REPORT'), 'BTN_REPORT must open the music dropout page');
            hu.ui.comp('BTN_REPORT_MARK').emit('action', {});
            await wait(20);
            assert(JSON.parse(fs.readFileSync(path.join(dataDir, 'dropout-events.json'), 'utf8'))[0].type === 'mark', 'the mark is kept in the app data');
            assert(cellsUpdated.REPORT_STATUS && cellsUpdated.REPORT_EVENTS && cellsUpdated.REPORT_SIZE);
            hu.ui.comp('BTN_REPORT_QR').emit('action', {});
            await wait(250);
            assert(hu.stack.includes('REPORT_QR'), 'BTN_REPORT_QR must open the QR page');
            assert(pictures.some((x) => x.name === 'REPORT_QR_GFX' && x.w === 1600 && x.h === 520), 'the QR page is drawn');
            const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
            assert(mainSrc.indexOf("process.env.MGU_RENDERER = 'software'") < mainSrc.indexOf("require('./kit/mgu')"), 'no GPU renderer connection for one still picture');

            hu.ui.comp('BTN_LAYOUT_POS').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('LAYOUT_POS'), 'BTN_LAYOUT_POS must open LAYOUT_POS studio');
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 0 }); // Fine 2 px
            await wait(15);
            hu.ui.comp('BTN_POS_RIGHT').emit('action', {});
            hu.ui.comp('BTN_POS_UP').emit('action', {});
            await wait(20);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 2);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), -2);
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 2 }); // Fast 30 px
            await wait(15);
            hu.ui.comp('BTN_POS_RIGHT').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 32);
            hu.ui.comp('BTN_POS_RESET_ONE').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 0);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), 0);
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 1 }); // Standard 10 px
            await wait(15);

            hu.ui.comp('TAB_HUD').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('HUD'), 'TAB_HUD must open HUD page');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 1 }); // 'own_nav_keep'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'own_nav_keep');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 2 }); // 'yield_lanes'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'yield_lanes');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 0 }); // 'own_nav_minimap'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'own_nav_minimap');
            hu.ui.comp('SET_HUDLINE3').emit('action', { row: 1 }); // 'soc'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudLine3'), 'soc');

            // Open native DIAG screen via BTN_DIAG and verify all diagnostic rows populate including DIAG_HEADWAY & DIAG_CHARGING
            hu.ui.comp('BTN_DIAG').emit('action', {});
            await wait(80);
            assert(hu.stack.includes('DIAG'), 'BTN_DIAG must open native DIAG screen');
            ['DIAG_RENDER', 'DIAG_NAV', 'DIAG_HEADWAY', 'DIAG_MEDIA', 'DIAG_CHARGING', 'DIAG_BRAKE_ECU', 'DIAG_POWERTRAIN', 'DIAG_BATTERY', 'DIAG_TEMPS', 'DIAG_CHASSIS', 'DIAG_UDS'].forEach((k) => {
                assert(cellsUpdated[k] && cellsUpdated[k].Text2ndRow, 'DIAG must populate ' + k);
            });

            // Trigger on-demand UDS read button & 30s brake+nav probe button
            const prevProbeLog = process.env.CLUSTER_METRICS_PROBE_LOG;
            process.env.CLUSTER_METRICS_PROBE_LOG = path.join(tmpDir, 'ui-probe.log');
            hu.ui.comp('BTN_READ_NOW').emit('action', {});
            await wait(60);
            hu.ui.comp('BTN_PROBE_BRAKE').emit('action', {});
            await wait(80);
            if (prevProbeLog !== undefined) process.env.CLUSTER_METRICS_PROBE_LOG = prevProbeLog;
            else delete process.env.CLUSTER_METRICS_PROBE_LOG;

            // Feed live SOME/IP + IPC data
            fs.writeFileSync(path.join(ipcDir, 'edrive.json'), JSON.stringify({
                t: Date.now(), app: 'edrive_test', power: { kw: 15.5, old: false }, values: { soc: { pct: 74 } },
            }));
            hu.feed('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round(72 / 0.015625) });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 0 });
            hu.feed('de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', { statusActualGearDrive: 'G5', statusActualStageDrive: 'D' });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature', { temperatureEngineDrive: 74 + 48, temperatureEngineOilDrive: 52 + 48 });
            await wait(620);
            assert(cellsUpdated.DIAG_BATTERY.Text2ndRow.indexOf('74.0%') >= 0, 'DIAG_BATTERY must show live 74.0% SoC');
            assert.strictEqual(errors.length, 0, 'runtime interactions must produce zero errors: ' + errors.join('; '));
        } finally {
            if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            if (prevIpc !== undefined) process.env.CLUSTER_INFO_DIR = prevIpc; else delete process.env.CLUSTER_INFO_DIR;
            ['COCKPIT_LOGS_SOCK', 'COCKPIT_PATCH_SOCK', 'COCKPIT_REPORT_DIR'].forEach((k, i) => { if (prevReport[i] !== undefined) process.env[k] = prevReport[i]; else delete process.env[k]; });
            if (prevSock !== undefined) process.env.COCKPIT_PLUS_SOCKET = prevSock; else delete process.env.COCKPIT_PLUS_SOCKET;
            if (prevBench !== undefined) process.env.COCKPIT_PLUS_BENCH = prevBench; else delete process.env.COCKPIT_PLUS_BENCH;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 12. SOME/IP Signal Flag Compatibility Audit */
    await test('SOME/IP signal flags match MGU /etc/oap/someip/someip-interfaces.json (no getter requested on event-only fields)', () => {
        const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const sigs = appJson.signals || {};
        const EVENT_ONLY = {
            'de.bmw.chassis.VehicleStabilizationManagement': ['StabilizationManagement'],
            'de.bmw.powertrain.AcceleratorPedal': ['AngleAcceleratorPedal'],
            'de.bmw.infotainment.vehicle.Vehicle2': ['highVoltageStorageInfoToExternal'],
            'de.bmw.infrastructure.VehicleInformation': ['statusGearboxDrive', 'DataPowerTrain2'],
            'de.bmw.infotainment.misc.MDrive': ['dataDisplayGearbox'],
            'de.bmw.infrastructure.analytics.BasicDataSet': ['basicDataSet'],
            'de.bmw.infrastructure.EnvironmentalInformation': ['ExteriorTemperature'],
            'de.bmw.infotainment.lsc.LSCDataSink': ['statusHighVoltageStorage'],
            'de.bmw.infrastructure.VehicleCondition': ['VehicleCondition'],
            'de.bmw.body.Light': ['IndicatorSteeringColumn', 'IndicatorSteeringColumnComplete', 'StatusFunctionsIndicators'],
            'de.bmw.dass.GapVehicleAhead': ['GapVehicleDrivingAhead', 'DataFrontVehicle', 'DataFrontVehicleExtended'],
        };
        Object.keys(EVENT_ONLY).forEach((iface) => {
            const group = sigs[iface] || {};
            EVENT_ONLY[iface].forEach((field) => {
                if (field in group) {
                    assert.strictEqual(group[field], 's', iface + '.' + field + ' has no getter on MGU and must be "s"');
                }
            });
        });

        // Verify ConsumptionHistory3 declares BMW's real field name "resetOption" and new v0.9.27 signal subscriptions match app.json
        const ch3Spec = sigs['de.bmw.infotainment.ConsumptionHistory3'] || {};
        assert.strictEqual(ch3Spec.resetOption, 'rs', 'ConsumptionHistory3 must declare resetOption (not preferredResetOption)');
        assert.strictEqual('preferredResetOption' in ch3Spec, false, 'ConsumptionHistory3 must not declare nonexistent preferredResetOption field');
        const EXPECTED_SUB_FIELDS = {
            'de.bmw.infrastructure.VehicleCondition': ['VehicleCondition', 'vehicleConditionNoCrc'],
            'de.bmw.infotainment.resetlogic.ResetLogic3': ['bcDataAll'],
            'de.bmw.infotainment.resetlogic.ResetLogic': ['bcDataAll', 'averageConsumption'],
            'de.bmw.infotainment.ConsumptionHistory3': ['resetOption'],
            'de.bmw.infotainment.KombiIF': ['statusConsumptionAverageElectricVehicle'],
            'de.bmw.infotainment.hmi.hmicontext.HMIContext': ['currentTimeZone', 'currentDisplayLanguage'],
        };
        const sigSrc = fs.readFileSync(path.join(APP_DIR, 'signals.js'), 'utf8');
        Object.keys(EXPECTED_SUB_FIELDS).forEach((iface) => {
            const spec = sigs[iface] || {};
            EXPECTED_SUB_FIELDS[iface].forEach((f) => {
                assert(f in spec, iface + '.' + f + ' must be declared in app.json.signals');
                assert(sigSrc.indexOf(f) >= 0, 'signals.js must reference subscribed field ' + iface + '.' + f);
            });
        });

        // When the local G30 master SOME/IP catalog dump is present (gitignored), audit every single
        // interface, instance, attribute (r/w/s), method, and broadcast in app.json against it!
        const g30CatPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatPath)) {
            const rawLines = fs.readFileSync(g30CatPath, 'utf8').split(/\r?\n/);
            const jsonLine = rawLines.find((l) => l.trim().indexOf('{') === 0);
            const cat = JSON.parse(jsonLine);
            const ifaces = cat.interfaces || {};
            const instMap = cat.instanceIDs || {};
            Object.keys(sigs).forEach((iname) => {
                const inf = ifaces[iname];
                assert(inf, 'G30 catalog missing interface ' + iname);
                const spec = sigs[iname];
                const wantInst = spec._instances || '1';
                const availInsts = instMap[iname] || {};
                if (wantInst !== '*') {
                    assert(wantInst in availInsts, iname + ' instance "' + wantInst + '" missing in G30 catalog: ' + JSON.stringify(availInsts));
                }
                const catFields = inf.fields || {};
                const catMethods = inf.methods || {};
                const catEvents = inf.events || {};
                Object.keys(spec).forEach((k) => {
                    if (k === '_optional' || k === '_instances') return;
                    if (k === '_methods') {
                        spec._methods.forEach((m) => {
                            const md = catMethods[m];
                            assert(md && (md.id || md.methodId), iname + ' missing or zero-ID method ' + m);
                        });
                        return;
                    }
                    if (k === '_broadcasts') {
                        spec._broadcasts.forEach((b) => {
                            const ev = catEvents[b];
                            assert(ev && (ev.id || ev.eventId), iname + ' missing or zero-ID broadcast ' + b);
                        });
                        return;
                    }
                    const cf = catFields[k];
                    assert(cf, iname + ' missing field ' + k);
                    const flags = String(spec[k]);
                    // CRITICAL: MainApp's generateSomeipInterfaces treats { id: 0 } as NO getter/notifier/setter!
                    if (flags.indexOf('r') >= 0) {
                        assert(cf.getter && cf.getter.id, iname + '.' + k + ' requested "r" but getter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('s') >= 0) {
                        assert(cf.notifier && cf.notifier.id, iname + '.' + k + ' requested "s" but notifier.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('w') >= 0) {
                        assert(cf.setter && cf.setter.id, iname + '.' + k + ' requested "w" but setter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                });
            });

            // Also audit the built source/manifest.json (with ${userId} -> 12252) exactly as MainApp's generateSomeipInterfaces does
            const builtManPath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'manifest.json');
            if (fs.existsSync(builtManPath)) {
                const rawMan = fs.readFileSync(builtManPath, 'utf8').split('${userId}').join('12252');
                const builtMan = JSON.parse(rawMan);
                ['proxies', 'services'].forEach((sec) => {
                    const map = builtMan[sec] || {};
                    Object.keys(map).forEach((iname) => {
                        const inf = ifaces[iname];
                        assert(inf, 'built manifest ' + sec + ' missing interface in G30 catalog: ' + iname);
                        const spec = map[iname];
                        if (spec === '*') return;
                        const insts = Array.isArray(spec.instances) ? spec.instances : (spec.instances ? [spec.instances] : []);
                        insts.forEach((inst) => {
                            if (inst === '*') return;
                            assert(instMap[iname] && (inst in instMap[iname]), 'built manifest bad instance ' + iname + '[' + inst + ']');
                        });
                        Object.keys(spec.attributes || {}).forEach((attr) => {
                            const f = inf.fields && inf.fields[attr];
                            assert(f, 'built manifest missing field ' + iname + '.' + attr);
                            const fl = String(spec.attributes[attr]);
                            if (fl.indexOf('r') >= 0) assert(f.getter && f.getter.id, 'built manifest zero/missing getter.id on ' + iname + '.' + attr);
                            if (fl.indexOf('s') >= 0) assert(f.notifier && f.notifier.id, 'built manifest zero/missing notifier.id on ' + iname + '.' + attr);
                            if (fl.indexOf('w') >= 0) assert(f.setter && f.setter.id, 'built manifest zero/missing setter.id on ' + iname + '.' + attr);
                        });
                    });
                });
            }
        }
    });

    /* 13. HUD Navigation Re-Renderer + Non-Distance Intersection Mini-Map Auto-Yield */
    await test('HUD navigation re-renderer draws maneuvers/lanes in HUD_WINDOW and yields ONLY on mini-map (never distance)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-nav-test-'));
        const crFile = path.join(tmpDir, 'status.txt');
        const wazeFile = path.join(tmpDir, 'waze.json');
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n'); // standard arrow scene, NOT mini-map
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));

        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 0 map 1\n').miniMapScene, false);
        // Critical real-car fix #1: cached unmapped `0x1000200 ... map 0` beside active arrow `0x1000210 ... map 1` must NEVER trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 1024 map 1, 0x1000200 class 1024 map 0\n').miniMapScene, false,
            'unmapped map 0 0x1000200 row alongside active arrow must NOT false-trigger dcsm_0x1000200');
        assert.strictEqual(parseHudStatusText('slot 0x300 status 0: 0x1000211 class 1024 map 0, 0x1000200 class 1024 map 0\n').miniMapScene, false);
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000200 class 0 map 1\n').miniMapScene, true);
        // While 0x323 is shown on KOMBI4, parked mini-map scene with `map 3` (parked/invisible) DOES trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 1: 0x01000200 class 0 map 3\nslot 0x323 status 2: 0x010004f9 class 1 map 1\n').miniMapScene, true,
            'parked map 3 mini-map scene behind 0x323 must yield immediately');
        assert.strictEqual(parseHudStatusText('slot 0x330 status 2: 0x01000201 class 0 map 3\n').miniMapScene, true);

        // Verify startup order where conclusiveDart arrives before guidingProvider settles into 'BMW' preserves dart (no "waiting for turn")
        // AND passiveManeuver/nextIntersection decode cleanly, plus 5s noTurnFallback triggers if a BMW route truly lacks maneuver data!
        const ntBmw = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntBmw.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntBmw.feedField('guidance', 'conclusiveDart', { maneuver: { intersection: { direction: 'SLIGHT_RIGHT', formattedDistance: { distance: '500', unit: 'FEET' } } } }, 1050);
        ntBmw.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1100);
        ntBmw.feedField('guidance', 'guidingProvider', 'NONE', 1150);
        const snapPreserved = ntBmw.snapshot(20000, 1200);
        assert(snapPreserved.show && snapPreserved.show.dir === 'SLIGHT_RIGHT', 'conclusiveDart must survive guidingProvider settling to BMW');

        const ntFallback = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntFallback.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntFallback.feedField('guidance', 'guidingProvider', 'NONE', 1050);
        ntFallback.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [{ passiveManeuver: { passiveManeuverType: 'JUNCTION', formattedDistance: { distance: '1.4', unit: 'MILE_US' }, description: { elements: [{ text: 'I-280 South' }] } } }] }],
        }, 1200, 1180);
        const snapPassive = ntFallback.snapshot(20000, 1250);
        assert(snapPassive.show && snapPassive.show.dir === 'STRAIGHT_ON' && snapPassive.show.road === 'South' &&
            Array.isArray(snapPassive.show.shields) && snapPassive.show.shields[0] &&
            snapPassive.show.shields[0].kind === 'interstate' && snapPassive.show.shields[0].num === '280',
            'passiveManeuver on highway must extract Interstate shield and draw straight guidance instead of waiting');

        // Empty route on BMW for >=5s triggers bmw_nav_fallback so stock HUD arrow takes over cleanly
        ntFallback.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 1500, 1480);
        assert.strictEqual(ntFallback.snapshot(25000, 7000).noTurnFallback, true, 'empty BMW turn list after 5s must trigger bmw_nav_fallback');
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'hud' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'idle', target: 'map', hud: 1, hud_state: 'idle' })), false);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map' })), false);
        assert.strictEqual(HUD_NAV_W, 264);
        assert.strictEqual(HUD_NAV_H, 232);
        assert.strictEqual(HUD_ROAD_W, 544);
        assert.strictEqual(HUD_ROAD_H, 38);

        // Verify 544x38 full-width top road banner + Highway Green [14B] exit square + 264x232 maneuver/lane card
        const roadCv = new Canvas(HUD_ROAD_W, HUD_ROAD_H);
        assert.strictEqual(drawHudRoadBanner(roadCv, { exitBadge: '14B', road: 'San Tomas Expressway Northbound toward US-101' }), true);
        let greenExitPixels = 0, rightHalfRoadPixels = 0;
        for (let py = 0; py < HUD_ROAD_H; py++) {
            for (let px = 0; px < HUD_ROAD_W; px++) {
                const o = (py * HUD_ROAD_W + px) * 4;
                if (roadCv.d[o + 3] === 0) continue;
                if (px < 80 && roadCv.d[o + 1] > 110 && roadCv.d[o + 1] > roadCv.d[o] + 50 && roadCv.d[o + 1] > roadCv.d[o + 2] + 35) {
                    greenExitPixels++;
                }
                if (px > 300) rightHalfRoadPixels++;
            }
        }
        assert(greenExitPixels > 250, 'highway exit badge must paint authentic green square (#15803d), got ' + greenExitPixels);
        assert(rightHalfRoadPixels > 200, 'long road name must span across full 544px top row');

        const navCv = new Canvas(HUD_NAV_W, HUD_NAV_H);
        const samples = [
            { kind: 'turn', dir: 'LEFT', dist: '350', unit: 'ft', road: 'El Camino Real', lanes: { lanes: [{ follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'NONE' }, { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] } },
            { kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', exitBadge: '14B', geom: 'EXIT_RIGHT_TWO_WAY_FORK_TAKE_RIGHT_LEFT', dist: '0.4', unit: 'mi', road: 'CA-85 North', then: { kind: 'turn', dir: 'RIGHT', gap: 90 } },
            { kind: 'roundabout', exit: 3, exitAngle: 270, side: 'right', dist: '120', unit: 'm', road: 'Civic Ring' },
            { kind: 'destination', dir: 'RIGHT', flag: true, dist: '50', unit: 'ft', road: 'Destination' },
        ];
        samples.forEach((m) => {
            assert.strictEqual(drawHudNav(navCv, m, { hideRoad: true }), true);
            assert(hudNavKey(m).length > 5 && hudRoadKey(m).length >= 3);
            let midBand = 0, botBand = 0;
            for (let py = 0; py < HUD_NAV_H; py++) {
                for (let px = 0; px < HUD_NAV_W; px++) {
                    if (navCv.d[(py * HUD_NAV_W + px) * 4 + 3] > 0) {
                        if (py < 145) midBand++;
                        else botBand++;
                    }
                }
            }
            assert(midBand > 400 && botBand > 200,
                'HUD nav card must paint hero glyph and bottom distance/lanes for ' + m.kind);
        });

        // Trace NavTracker lifecycle (including DescriptionIcon highway exit extraction):
        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        let mNow = 10000, wNow = 50000;
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', mNow);
        nt.feedField('guidance', 'guidingProvider', 'NONE', mNow);
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    branch: {
                        uid: '10',
                        distanceToDestination: 1200,
                        branchType: 'HIGHWAY_OUT_RIGHT',
                        formattedDistance: { distance: '40', unit: 'FEET' }, // Very close distance alone must NOT trigger hide!
                        description: { elements: [{ icon: { text: '14B', iconHandle: 1 } }, { text: 'De Anza Blvd / Sunnyvale Saratoga Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);

        const r = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: 10.2, soc: 70, stage: 'D', program: 'D', gear: 4, hudNav: nt.snapshot(wNow, mNow) },
        };
        assert.strictEqual(baseModel.telemetry.hudNav.show.exitBadge, '14B', 'DescriptionElement.icon.text must extract highway exit number 14B');
        const hudNavCfg = { enabled: true, hudNavMode: 'own_nav_minimap', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' };
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, '40 ft turn without mini-map must NOT hide HUD');
        assert.strictEqual(r.lastSummary.showHudRoad, true, 'active road + exitBadge must enable full-width top hud_road banner');
        assert.strictEqual(r.layers.hud_road.visible, true);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert.strictEqual(r.layers.hud_road.rect.w, 544);
        // Verify hud_main shifts compact metrics strictly into Row 2 (py >= 38) below hud_road AND strictly <= 202 ACC!
        let hudMainRow1Pixels = 0, hudMainRow2Pixels = 0;
        for (let py = 0; py < r.layers.hud_main.rect.h; py++) {
            for (let px = 0; px < r.layers.hud_main.rect.w; px++) {
                if (r.layers.hud_main.cv.d[(py * r.layers.hud_main.rect.w + px) * 4 + 3] > 0) {
                    if (py < 38) hudMainRow1Pixels++;
                    else hudMainRow2Pixels++;
                }
            }
        }
        assert.strictEqual(hudMainRow1Pixels, 0, 'hud_main top 38px must stay clear for full-width hud_road banner');
        assert(hudMainRow2Pixels > 250, 'hud_main Row 2 must render compact telemetry metrics');
        assert(r.layers.hud_main.rect.y + r.layers.hud_main.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main must stay above Assisted Driving / ACC');
        assert(r.layers.hud_nav.rect.y > r.layers.hud_road.rect.y + r.layers.hud_road.rect.h - 1, 'hud_nav sits cleanly below hud_road');
        assert(r.layers.hud_nav.rect.x >= visible.HUD_WINDOW.x &&
            r.layers.hud_nav.rect.y >= visible.HUD_WINDOW.y &&
            r.layers.hud_nav.rect.x + r.layers.hud_nav.rect.w <= visible.HUD_WINDOW.x + visible.HUD_WINDOW.w &&
            r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= visible.HUD_WINDOW.y + visible.HUD_WINDOW.h,
            'hud_nav inside HUD_WINDOW');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_ACC_ASSIST), false, 'hud_nav clear of left-side ACC');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_BMW), false, 'hud_nav clear of left-side HUD_BMW');
        assert(r.layers.hud_main.rect.x + r.layers.hud_main.rect.w < r.layers.hud_nav.rect.x, 'hud_main and hud_nav must not overlap');

        // Feed active BMW lane guidance for this intersection (dtd=1210 ~ 1200) -> still draws our HUD + 6-lane box!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', {
            rows: [{
                distanceToDestination: 1210,
                lanes: [
                    { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false },
                    { directionToFollow: 'RIGHT', directionsToFollow: ['RIGHT'], otherDirections: [], isHighlighted: true },
                ],
                laneMarkers: ['SOLID', 'DASHED', 'SOLID'],
                recommendedCarPositionLaneIndex: 1,
            }],
        }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.hasLanes, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false);
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Now BMW swaps lane guidance to empty while the exact same RIGHT turn is active -> mini-map detected!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [] }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'lanes_to_minimap');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(r.layers.hud_main.visible, false, 'HUD metrics must yield for intersection mini-map');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'HUD nav must yield for intersection mini-map');

        // Turn completes (next maneuver arrives) -> HUD metrics + own HUD nav immediately return!
        mNow += 500; wNow += 600;
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    intersection: {
                        uid: '11',
                        distanceToDestination: 400,
                        direction: 'LEFT',
                        formattedDistance: { distance: '0.8', unit: 'MILE_US' },
                        description: { elements: [{ text: 'Homestead Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'mini-map state must clear after turn completes');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Live DCSM2 HUD mini-map scene 0x1000200 in status.txt -> yields immediately even without prior lane guidance!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000200 class 0 map 1\n');
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'dcsm_0x1000200');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        // First-party BMW GuidanceRenderedContent (service 64284):
        //   - IC/Cluster mini-map (targetUI: 'IC' / 2) must NOT hide HUD!
        //   - HUD HIGH_GUIDING / JUNCTION_VIEW (targetUI: 'HUD' / 3) MUST yield HUD immediately!
        //   - HUD NONE (0) restores HUD immediately and suppresses false lane-drop triggers!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        nt.feedRenderedConfig('view_ic', { viewConfig: { targetUI: 'IC' } });
        nt.feedRenderedConfig('view_hud', { viewConfig: { targetUI: 3 } }); // 3 = HUD
        nt.feedRenderedContent('view_ic', { ramsesSceneId: 0x01000300, type: { contentType: 'HIGH_GUIDING' } });
        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000210, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'IC mini-map must not hide HUD when HUD contentType=NONE');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000200, type: { contentType: 1 } }); // 1 = HIGH_GUIDING
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_high_guiding');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false, 'GuidanceRenderedContent HIGH_GUIDING must yield HUD');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000201, type: { contentType: 'JUNCTION_VIEW' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_junction_view');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'contentType=NONE must immediately restore HUD');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);

        // Waze-on-Cluster HUD projection active -> overlays hud_main on top of Waze's 0x323 HUD map and hides only hud_nav!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' }));
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.wocHudShowing, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'Waze HUD shares 0x323 and must not trigger 0x300 mini-map yield');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false);
        assert.strictEqual(r.lastSummary.wocHudOverlay, true);
        assert.strictEqual(r.layers.hud_main.visible, true, 'hud_main must stay visible overlaid on Waze HUD projection');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'hud_nav must hide when Waze HUD map already shows turns');

        // Explicit yield_route mode still hides HUD metrics during Waze HUD if user asked to hide during route
        r.render(baseModel, Object.assign({}, hudNavCfg, { hudNavMode: 'yield_route' }), wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 14. DSC 0x29 Hydraulic Brake Pressure UDS (DBE5 / DB29 / DBF5 / DBF6), 0 mph Floor Pedal & 30s Probe Log */
    await test('DSC 0x29 hydraulic brake UDS separates pedal EV regen from caliper friction, fills 20/20 at 0 mph & writes probe log', async () => {
        // Unit-check SGBD DSC_G30N 0xDBE5 (6x s16 * 0.1 bar), 0xDBF5 (pedal mm), and 0xDBF6 (regen Nm)
        // K1 = 12.0 bar (120 = 0x0078), K2 = 11.8 bar (0x0076), VA(@4) = 0.0 bar (0xFFFF = -0.1 noise -> 0), HA(@8) = 0.0 bar
        const regenOnlyFrame = [0x62, 0xDB, 0xE5, 0x00, 0x78, 0x00, 0x76, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        const decRegen = decodeDscPressure(0xDBE5, regenOnlyFrame);
        assert.strictEqual(decRegen.k1, 12.0);
        assert.strictEqual(decRegen.wheelMax, 0, 'negative zero-offset noise 0xFFFF (-0.1 bar) must clamp to 0 bar');

        // Hard stop / floor pedal: K1 = 52.0 bar (520 = 0x0208), VA(@4) = 50.0 bar (500 = 0x01F4), HA(@8) = 38.0 bar (380 = 0x017C)
        const hardClampFrame = [0x62, 0xDB, 0xE5, 0x02, 0x08, 0x02, 0x08, 0x01, 0xF4, 0x00, 0x00, 0x01, 0x7C, 0x00, 0x00];
        const decClamp = decodeDscPressure(0xDBE5, hardClampFrame);
        assert.strictEqual(decClamp.wheelMax, 50.0);

        const pedDec = decodeDscPedal([0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x32, 0x03, 0xE8]); // 25.00mm, null=0.50mm, leer=10.00mm
        assert(Math.abs(pedDec.wegIstMm - 25.0) < 0.01 && Math.abs(pedDec.wegLeerMm - 10.0) < 0.01);
        const regDec = decodeDscRegen([0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A]); // -400 Nm, -390 Nm
        assert.strictEqual(regDec.regenSollNm, -400);
        assert.strictEqual(regDec.regenIstNm, -390);

        // Live SignalHub + OverlayRenderer test:
        //   Step 1: Stopped at 0 mph pressing brake to floor (50 bar) -> fills 20/20 segments and renders "50 bar"
        //   Step 2: Moving at 55 km/h pressing brake lightly in Eco Pro (K1=12 bar simulator, VA=0 bar, EV regen -18 kW) -> 0/20 segments!
        //   Step 3: Pressing deeper past regen limit (VA=18 bar) -> lights 8/20 segments + "18 bar"!
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-probe-test-'));
        const probeFile = path.join(tmpDir, 'probe.log');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let currentDbe5 = hardClampFrame;

        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: () => false,
            wake: () => {},
            cancel: () => {},
            async physical(ecu, sid, payload) {
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid !== 0x22) return null;
                const did = ((payload[0] << 8) | payload[1]);
                if (ecu === 0x29 && did === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x28, 0x50]; // DSC_G30N = 0F2850
                if (ecu === 0x29 && did === 0xDBE5) return currentDbe5;
                if (ecu === 0x29 && did === 0xDBF5) return [0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x00, 0x03, 0xE8];
                if (ecu === 0x29 && did === 0xDBF6) return [0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A];
                if (ecu === 0x07 && did === 0xDDBC) return [0x62, 0xDD, 0xBC, 0x02, 0xBC]; // 70.0%
                if (ecu === 0x07 && did === 0xDDB4) return [0x62, 0xDD, 0xB4, 0x8C, 0xA0]; // 360.0V
                if (ecu === 0x07 && did === 0xDD69) return [0x62, 0xDD, 0x69, 0x00, 0x00, 0x13, 0x88]; // +50.0A => -18.0 kW regen
                return null;
            },
        };

        const ctxStub = {
            dataDir: tmpDir,
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'phev' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'phev')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(tmpDir, 'no-ipc'),
            edriveWantedPath: path.join(tmpDir, 'wanted.json'),
            probeLogPath: probeFile,
        });
        hub.live.stage = 'D';
        hub.live.gear = 1;
        hub.live.speedKmh = 0;
        hub.live.driverBraking = true;
        hub.start();
        await hub.pollNow();

        const r = new OverlayRenderer({ allowPanel: true });
        const prof = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        const eff = { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false };

        // Step 1: 0 mph stopped in D, pedal to floor (50 bar) -> 20/20 segments lit!
        const snapFloor = hub.snapshot(Date.now());
        assert.strictEqual(snapFloor.dscBrake.sgbd, '0F2850');
        assert.strictEqual(snapFloor.brakeBar, 50.0);
        assert.strictEqual(snapFloor.brakeHold, false, '50 bar floor press must show full hydraulic bar, not 1-seg hold');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapFloor }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 20, 'depressing brake to floor at 0 mph (50 bar) must fill all 20/20 segments');

        // Step 2: Moving at 55 km/h, pure brake-pedal EV regen (K1=12 bar simulator, wheel VA=0 bar, -18 kW) -> 0/20 segments!
        hub.live.speedKmh = 55;
        hub.live.gear = 4;
        currentDbe5 = regenOnlyFrame;
        await hub.startProbe(180);
        await new Promise((res) => setTimeout(res, 220));
        const snapPurePedalRegen = hub.snapshot(Date.now());
        assert.strictEqual(snapPurePedalRegen.probeRemainingSec, 0, 'probe must be finished before Step 3');
        assert.strictEqual(snapPurePedalRegen.brakeBar, 0, 'decoupled wheel caliper 0 bar during pedal EV regen must report 0 bar');
        assert.strictEqual(snapPurePedalRegen.frictionG, 0, 'pure brake-pedal EV regen must keep frictionG = 0');
        assert.strictEqual(snapPurePedalRegen.pureRegen, true);
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapPurePedalRegen }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 0, 'pure brake-pedal EV regen must light 0 friction segments');

        // Step 3: Pressing deeper past regen limit at 55 km/h WITH driverBraking=false & NO probe running ->
        // dedicated 260ms dscTimer reads VA = 18.0 bar = 0x00B4 automatically and lights friction segments!
        hub.live.driverBraking = false;
        hub.live.pedalPct = 0;
        currentDbe5 = [0x62, 0xDB, 0xE5, 0x00, 0xDC, 0x00, 0xDC, 0x00, 0xB4, 0x00, 0x00, 0x00, 0x78, 0x00, 0x00];
        await new Promise((res) => setTimeout(res, 380));
        const snapBlend = hub.snapshot(Date.now());
        assert.strictEqual(snapBlend.brakeBar, 18.0, 'dedicated 260ms dscTimer must update brakeBar at 55 km/h even when driverBraking=false');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapBlend }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert(r.lastSummary.brakeLit >= 7 && r.lastSummary.brakeLit <= 9, '18 bar blended braking expected ~8/20 segments, got ' + r.lastSummary.brakeLit);

        // Step 4: Stepping back onto accelerator pedal (pedalPct = 12%) immediately clears caliperBar to 0!
        hub.live.pedalPct = 12;
        await new Promise((res) => setTimeout(res, 300));
        assert.strictEqual(hub.snapshot(Date.now()).brakeBar, 0, 'accelerating must zero caliperBar immediately');

        // Verify probe log file was written to both /tmp path and dataDir/brake-probe.log
        const logTxt = fs.readFileSync(probeFile, 'utf8');
        assert(logTxt.indexOf('0F2850') >= 0 && logTxt.indexOf('"regenIstNm":-390') >= 0, 'probe log must contain SGBD + DSC channels');
        assert(fs.existsSync(path.join(tmpDir, 'brake-probe.log')), 'probe log must also mirror to dataDir/brake-probe.log');

        hub.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 15. TPMS Display-Unit Scaling (No "FL 479psi"), Pure-JS PNG Cover Art, Right-Wing Media Widget & BC Stalk Cycling */
    await test('TPMS PSI raw 330/360 decodes to ~2.28/2.48 bar (never 479psi), PNG cover art decodes, and BC stalk cycles right_widget', async () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', unitSystem: 'us' }, get: (k) => (k === 'demo' ? 'off' : 'us') },
            signals: null,
        }, { diagLink: { available: false, stats: {} }, ipcDir: path.join(os.tmpdir(), 'no-ipc-' + process.pid) });

        // Simulate G30 US car reporting TPMS raw 330 (33.0 psi) & target 360 (36.0 psi)
        hub._updateTpms('pressure', {
            actualValuePressureTyreFLH: 330, actualValuePressureTyreFRH: 340,
            actualValuePressureTyreRLH: 350, actualValuePressureTyreRRH: 350,
        });
        hub._updateTpms('target', {
            targetPressureTyreFLH: 360, targetPressureTyreFRH: 360,
            targetPressureTyreRLH: 380, targetPressureTyreRRH: 380,
        });
        hub._updateTpms('temp', { actualValueTemperatureTyreFLH: 78 + 40 }); // 78F -> ~25.6C
        const fl = hub.live.tpms.FL;
        assert(fl.pressureBar > 2.20 && fl.pressureBar < 2.35, '330 raw in PSI mode must decode to ~2.28 bar, got ' + fl.pressureBar);
        assert(fl.targetBar > 2.42 && fl.targetBar < 2.55, '360 raw in PSI mode must decode to ~2.48 bar, got ' + fl.targetBar);
        assert(fl.tempC > 22 && fl.tempC < 29, '78F tire temp must convert to ~25.6C, got ' + fl.tempC);
        const ast = { _v12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: hub.live.tpms }, unitsMod.US_PRESET, ast, 1000), null,
            '33 psi vs 36 psi target (3 psi diff) must NEVER trigger false "FL 479psi" red alert');

        // Verify pure-JS PNG decoder + full-wing gauge-edge backdrop + multi-chunk HmiMediaState.coverArt + 3-row title + pagination
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        const thumb = decodeCoverThumb(iconPng, 144);
        assert(thumb && thumb.w === 144 && thumb.h === 144 && thumb.d.length === 144 * 144 * 4, 'PNG cover must decode to 144x144 RGBA');
        const bg = buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 });
        assert(bg && bg.length === 536 * 516 * 4, 'stock gauge-edge backdrop must render across 536x516 widget canvas');
        assert.strictEqual(buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 }), bg, 'backdrop must be cached per track');
        // Verify backdrop reaches right-wing outer bezel (world 1700, 355 -> local 448, 267) at uniform translucency without darkened border!
        const wingSampleOff = (267 * 536 + 448) * 4;
        assert(bg[wingSampleOff + 3] >= 65, 'right-wing cover backdrop must extend smoothly to outer gauge edge, got alpha=' + bg[wingSampleOff + 3]);

        // BMW 3-row podcast/song PlayerMetadata: firstLineType=ARTIST, secondLineType=ALBUM, threeRowText=Episode Title
        const parsedPodcast = parseHmiPlayerMetadata({
            firstLineText: 'Freakonomics Radio',
            firstLineType: 1, // ARTIST
            secondLineText: 'October 16',
            secondLineType: 2, // ALBUM
            threeRowText: 'Freakonomics Radio\nOctober 16\n691. Is This What a Healthy Economy Looks Like?',
            uiType: 2,
        });
        assert.strictEqual(parsedPodcast.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(parsedPodcast.artist, 'Freakonomics Radio');
        assert.strictEqual(parsedPodcast.explicitTitle, true);

        const mt = new MediaTracker();
        // When HmiMediaState omits threeRowText (ARTIST + ALBUM only) while CarPlayMedia has TITLE, snapshot must pick CarPlay TITLE!
        mt.feedMediaPlayerState('PLAYER_STATE_PLAY', 9900);
        mt.feedMediaPlayerMetadata([
            { key: 3, value: { stringValue: '691. Is This What a Healthy Economy Looks Like?' } },
            { key: 5, value: { stringValue: 'Freakonomics Radio' } },
        ], 9950);
        mt.feedHmiMetadata({ firstLineText: 'Freakonomics Radio', secondLineText: 'October 16', firstLineType: 1, secondLineType: 2 }, 10000);
        mt.feedHmiProgress({ elapsed: 84000, total: 230000, hasProgress: true }, 10000);
        // Split PNG into 2 chunks to exercise multi-chunk CoverArt reassembly
        const half = Math.floor(iconPng.length / 2);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: 0, coverArt: iconPng.slice(0, half) }, true), false);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: half, coverArt: iconPng.slice(half) }, true), true);

        let mSnap = mt.snapshot(12000, false);
        assert.strictEqual(mSnap.active, true);
        assert.strictEqual(mSnap.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(mSnap.artist, 'Freakonomics Radio');
        assert(mSnap.cover && mSnap.cover.w === 176);
        assert.strictEqual(mSnap.page, 'media');

        // Verify long title shrinks to 22px min and paginates smoothly over time (never truncating permanently)
        const testCv = new Canvas(456, 396);
        const pg0 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 500);
        const pg1 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 4200);
        assert.strictEqual(pg0.size, 22);
        assert(pg0.pages >= 2 && pg0.page === 0 && pg1.page === 1, 'long title must paginate cleanly across segments');
        assert(pg0.text !== pg1.text && pg1.text.indexOf('Looks') >= 0);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 60, rpm: 0, hvKw: 12.4, soc: 76, erangeKm: 28, frangeKm: 310, tripDistKm: 19.4, gearboxOilC: 84, battTempC: 25, v12: 14.1, stage: 'D', program: 'D', gear: 5, frictionG: 0.24, brakeBar: 20, media: mSnap },
        };
        r.render(model, { enabled: true, rightWidgetMode: 'cycle', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.layers.right_widget.visible, true);

        // Verify non-shifting HUD Line 1 Efficiency + Gear alignment (uniform Row-2 band y=38..62):
        //   - Changing efficiency value ("3.8" -> "12.0" -> "--") keeps Gear "D5" pixel slice (x=110..146) identical!
        //   - Changing Stage P (no gear) <-> D5 keeps Efficiency pixel slice (x=0..108) identical!
        const grabHudSlice = (cv, x0, x1) => {
            const chunks = [];
            for (let y = 38; y < 62; y++) chunks.push(Buffer.from(cv.d.slice((y * cv.w + x0) * 4, (y * cv.w + x1) * 4)));
            return Buffer.concat(chunks);
        };
        const gearSliceA = grabHudSlice(r.layers.hud_main.cv, 110, 146);
        const effSliceA = grabHudSlice(r.layers.hud_main.cv, 0, 108);

        model.efficiency.evKmPerKwh = 21.5; // "12.0 mi/kWh" (wider digits)
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12050);
        assert.strictEqual(Buffer.compare(gearSliceA, grabHudSlice(r.layers.hud_main.cv, 110, 146)), 0,
            'Gear D5 on HUD Row 1 must NOT shift when efficiency changes width');

        model.efficiency.evKmPerKwh = 6.1;
        model.telemetry.stage = 'P';
        model.telemetry.gear = null;
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12100);
        assert.strictEqual(Buffer.compare(effSliceA, grabHudSlice(r.layers.hud_main.cv, 0, 108)), 0,
            'Efficiency on HUD Row 1 must NOT shift when Gear disappears in Park');
        model.telemetry.stage = 'D';
        model.telemetry.gear = 5;

        // Cycle 1: KombiIF.statusKombiSelection change -> flips page 'media' -> 'trip'
        mt.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 10 }, 12000); // baseline
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 11 }, 12500), true);
        mSnap = mt.snapshot(12500, false);
        assert.strictEqual(mSnap.page, 'trip');
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 12500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');
        assert.strictEqual(r.layers.right_widget.visible, true);

        // Cycle 2: Left-stalk momentary BC button pulse (operationColumnStalks 0 -> 64 -> 0, bit 0x40) -> flips 'trip' -> 'off' (when widgetTpms not enabled)
        mt.feedStalk({ operationColumnStalks: 0 }, 13000); // baseline rest
        mt.feedStalk({ operationColumnStalks: 64 }, 13100); // press BC (0x40)
        assert.strictEqual(mt.feedStalk({ operationColumnStalks: 0 }, 13220), true); // release
        mSnap = mt.snapshot(13220, false);
        assert.strictEqual(mSnap.page, 'tpms');
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 13220);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.layers.right_widget.visible, false);

        // Cycle 3: Quick double-tap of left-stalk HBA button must NOT cycle right_widget; genuine BC click cycles back to 'media'
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14000);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14080);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14200);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14280);
        await new Promise((res) => setTimeout(res, 700));
        mSnap = mt.snapshot(15100, false);
        assert.strictEqual(mSnap.bcStep, 2, 'double-tap HBA button fallback must be removed');
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 12 }, 15150), true);
        mSnap = mt.snapshot(15150, false);
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 15150);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '3rd genuine BC click must cycle right_widget back to media');

        // Fallback rendering when audio source has no cover art or is inactive
        model.telemetry.media = { active: true, title: 'FM 88.5 KQED', artist: 'Live Radio', cover: null, playing: true, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15200);
        assert.strictEqual(r.layers.right_widget.visible, true, 'right_widget visible for no-cover active media');
        model.telemetry.media = { active: false, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15300);
        assert.strictEqual(r.layers.right_widget.visible, true, 'right_widget visible for inactive media standby');
        // Cycle 4: When media is paused/inactive (active: false), resolveRightWidgetPage must exclude 'media'
        // from the cycle (trip -> off -> trip) with ZERO duplicate consecutive pages!
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const idleSettings = { widgetMedia: true, widgetTrip: true, widgetTpms: false };
        const p0 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 0 }, false, 0);
        const p1 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 1 }, false, 0);
        const p2 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 2 }, false, 0);
        assert.deepStrictEqual([p0, p1, p2], ['trip', 'off', 'trip'], 'inactive media must cycle trip -> off -> trip without duplicate consecutive pages');

        // Cycle 5: Per-channel stalk isolation ('isc' vs 'isc_complete'), instant tap (heldMs >= 0),
        // cross-channel dedup (< 420ms), and immediate onBcClick listener!
        let bcCbCount = 0;
        const mtCh = new MediaTracker({ onBcClick: () => { bcCbCount++; } });
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 16 }, 1005, 'isc_complete'); // different baseline on complete channel!
        mtCh.feedStalk({ operationColumnStalks: 64 }, 1100, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1105, 'isc'); // 5ms quick tap must still trigger!
        assert.strictEqual(mtCh.bcClicks, 1, 'isolated stalk channel must trigger even on fast 5ms pulse');
        assert.strictEqual(bcCbCount, 1, 'onBcClick listener must fire immediately on BC click');
        // Matching kombi_sel arriving 120ms later (< 420ms cross-source dedup) must NOT double-skip!
        mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 1 }, 900);
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 2 }, 1220), false,
            'kombi_sel within 420ms of stalk_bc must dedup instead of double-cycling');
        // Genuine next press after 600ms advances cleanly:
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 3 }, 1820), true);
        assert.strictEqual(bcCbCount, 2);
        mtCh.stop();

        mt.stop();
    });

    /* 16. v0.7.1: Int64 CoverArt Update (Never Stuck), CJK Title/Artist Rendering, Widget Checkboxes & Charging Finish Time + Power Meter */
    await test('v0.7.1: Int64 coverArt updates across tracks, Chinese/Japanese titles render cleanly, and Charging locks finish-time + kW meter', () => {
        // A. Cover art must NEVER stick when BMW sends Int64 object coverArtId ({ high: 0, low: 1 }) or reuses IDs!
        const mt = new MediaTracker();
        const cvBlue = new Canvas(64, 64);
        cvBlue.clear('#1d4ed8');
        const pngBlue = cvBlue.png();
        const cvRed = new Canvas(64, 64);
        cvRed.clear('#dc2626');
        const pngRed = cvRed.png();

        mt.feedHmiMetadata({ firstLineText: 'Blue Track', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1 }, 1000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngBlue.length, offset: 0, coverArt: pngBlue }, true), true);
        let snap1 = mt.snapshot(1050, false);
        assert(snap1.cover && snap1.cover.d[2] > snap1.cover.d[0], 'first cover must be blue');

        mt.feedHmiMetadata({ firstLineText: 'Red Track', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1 }, 2000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, true), true);
        let snap2 = mt.snapshot(2050, false);
        assert(snap2.coverRev > snap1.coverRev && snap2.cover.id !== snap1.cover.id, 'second track cover must invalidate Int64 collision cache');
        assert(snap2.cover.d[0] > snap2.cover.d[2], 'second cover must update to red artwork');

        // B. Chinese & Japanese title/artist preservation (never "[Track]") + Canvas glyph rendering + CJK pagination
        const jpTitle = '\u591c\u306b\u99c6\u3051\u308b'; // "Yoru ni Kakeru"
        const cnTitle = '\u4e03\u91cc\u9999'; // "Qilixiang"
        const cnArtist = '\u5468\u6770\u502b'; // "Jay Chou" (TC)
        mt.feedHmiMetadata({ firstLineText: jpTitle, firstLineType: 3, secondLineText: 'YOASOBI', secondLineType: 1 }, 3000);
        const jpSnap = mt.snapshot(3050, false);
        assert.strictEqual(jpSnap.title, jpTitle, 'Japanese Hiragana/Kanji title must be preserved');
        assert.strictEqual(jpSnap.artist, 'YOASOBI');

        mt.feedHmiMetadata({ firstLineText: cnTitle + ' - ' + cnArtist, firstLineType: 3, secondLineText: cnArtist, secondLineType: 1 }, 4000);
        const cnSnap = mt.snapshot(4050, false);
        assert(cnSnap.title.indexOf(cnTitle) >= 0 && cnSnap.title.indexOf('[Track]') === -1, 'Chinese SC+TC title must never degrade to [Track]');
        assert.strictEqual(cnSnap.artist, cnArtist);

        const cjkTestCv = new Canvas(536, 516);
        const longJp = '\u3053\u308c\u306f\u3068\u3066\u3082\u9577\u3044\u65e5\u672c\u8a9e\u306e\u66f2\u540d\u30c6\u30b9\u30c8\u3067\u3059\u5168\u90e8\u8868\u793a\u3055\u308c\u307e\u3059';
        const cjkPg0 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 500);
        const cjkPg1 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 4200);
        assert(cjkPg0.pages >= 2 && cjkPg0.text !== cjkPg1.text, 'long CJK title must paginate cleanly across character boundaries');

        // Render Chinese/Japanese track onto right_widget and verify non-empty painted glyph pixels in title & artist rows!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: 0.4, soc: 68, erangeKm: 26, frangeKm: 390,
                stage: 'P', program: 'D', gear: 0, frictionG: 0, brakeBar: 0,
                media: Object.assign({}, snap2, { title: jpTitle + ' (' + cnTitle + ')', artist: cnArtist + ' / YOASOBI' }),
                charging: { active: false, plugConnected: false },
            },
        };
        r.render(model, { enabled: true, widgetMedia: true, widgetTrip: true }, 4100);
        assert.strictEqual(r.layers.right_widget.rect.x, 1244, 'right_widget shifted to x=1244 (cover top-left at world 1376,164)');
        let titleGlyphPixels = 0;
        let artistGlyphPixels = 0;
        const rwCv = r.layers.right_widget.cv;
        for (let y = 290; y <= 330; y++) {
            for (let x = 90; x <= 340; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 210 && rwCv.d[o + 1] > 210 && rwCv.d[o + 2] > 210 && rwCv.d[o + 3] > 200) titleGlyphPixels++;
            }
        }
        for (let y = 338; y <= 374; y++) {
            for (let x = 90; x <= 340; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 165 && rwCv.d[o + 1] > 170 && rwCv.d[o + 3] > 200) artistGlyphPixels++;
            }
        }
        assert(titleGlyphPixels > 120 && artistGlyphPixels > 80,
            'Chinese & Japanese glyphs must draw crisp bright pixels (title=' + titleGlyphPixels + ', artist=' + artistGlyphPixels + ')');

        // C. Checkbox cycling + Charge detection + Charging widget lock + Charging speed hero meter
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 4200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'both checkboxes unchecked -> right_widget off when not charging');
        assert.strictEqual(r.layers.right_widget.visible, false);

        const chgRaw = {
            wirePlugged: true, lscStatus: 'active',
            endHour: 23, endMin: 45, residualMin: 95, maxAmps: 16, targetSoc: 100, _shorePowerSince: 0,
        };
        const chgOn = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 68, stage: 'P' }, 5000);
        assert.strictEqual(chgOn.active, true);
        assert.strictEqual(chgOn.finishTimeText, '23:45');
        assert.strictEqual(chgOn.remainText, '1h 35m');
        assert.strictEqual(chgOn.chargeKw, 3.5);

        model.telemetry.hvKw = -3.5;
        model.telemetry.charging = chgOn;
        // Even with BOTH widgetMedia=false and widgetTrip=false, charging forces rightWidgetPage='charging'!
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 5100);
        assert.strictEqual(r.lastSummary.isCharging, true);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging widget must auto-activate and cannot be turned off while charging');
        assert.strictEqual(r.layers.right_widget.visible, true);
        assert.strictEqual(r.lastSummary.hero.value, '+3.5', 'below_speed must replace -- mi/kWh with charging speed +kW');
        assert.strictEqual(r.lastSummary.hero.bolt, true, 'charging speed hero must display lightning bolt');
        assert.strictEqual(r.lastSummary.hero.unit, 'kW');
        assert.strictEqual(r.lastSummary.subText, 'CHARGING 16A');

        // When car finishes/unplugs (not charging), charging widget automatically disables
        const chgOff = computeChargingState({ wirePlugged: false, lscStatus: 'done', _shorePowerSince: 0 }, { speedKmh: 0, rpm: 0, hvKw: 0.1, soc: 100, stage: 'P' }, 6000);
        assert.strictEqual(chgOff.active, false);
        model.telemetry.charging = chgOff;
        model.telemetry.hvKw = 0.2;
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 6100);
        assert.strictEqual(r.lastSummary.isCharging, false);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'charging widget must disable automatically when not charging');
        // Cycle 4: When media is paused/inactive (active: false), resolveRightWidgetPage must exclude 'media'
        // from the cycle (trip -> off -> trip) with ZERO duplicate consecutive pages!
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const idleSettings = { widgetMedia: true, widgetTrip: true, widgetTpms: false };
        const p0 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 0 }, false, 0);
        const p1 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 1 }, false, 0);
        const p2 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 2 }, false, 0);
        assert.deepStrictEqual([p0, p1, p2], ['trip', 'off', 'trip'], 'inactive media must cycle trip -> off -> trip without duplicate consecutive pages');

        // Cycle 5: Per-channel stalk isolation ('isc' vs 'isc_complete'), instant tap (heldMs >= 0),
        // cross-channel dedup (< 420ms), and immediate onBcClick listener!
        let bcCbCount = 0;
        const mtCh = new MediaTracker({ onBcClick: () => { bcCbCount++; } });
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 16 }, 1005, 'isc_complete'); // different baseline on complete channel!
        mtCh.feedStalk({ operationColumnStalks: 64 }, 1100, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1105, 'isc'); // 5ms quick tap must still trigger!
        assert.strictEqual(mtCh.bcClicks, 1, 'isolated stalk channel must trigger even on fast 5ms pulse');
        assert.strictEqual(bcCbCount, 1, 'onBcClick listener must fire immediately on BC click');
        // Matching kombi_sel arriving 120ms later (< 420ms cross-source dedup) must NOT double-skip!
        mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 1 }, 900);
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 2 }, 1220), false,
            'kombi_sel within 420ms of stalk_bc must dedup instead of double-cycling');
        // Genuine next press after 600ms advances cleanly:
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 3 }, 1820), true);
        assert.strictEqual(bcCbCount, 2);
        mtCh.stop();

        mt.stop();
    });

    /* 17. Lead-Car Headway HUD, 12V Battery SoC %, PHEV-Only HV Gauge SoC, Cabin Temp Car-Box & On-Demand Signal Gating */
    await test('Lead-car headway HUD, 12V SoC %, PHEV-only HV gauge SoC, cabin temp car-box, and dynamic on-demand signal teardown', async () => {
        // A. Pure signal decoders: 12V SoC %, Cabin Temp, and LeadVehicleTracker
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 86 }), 86);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 0 }), 0);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 255 }), null, '255 invalid must return null');

        assert.strictEqual(decodeCabinTemp({ temperatureInside: 160 }), 22.0); // 160 * 0.1 + 6.0 = 22.0C (72F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 146 }), 20.6); // Real G30 road-test raw=146 -> 20.6C (69F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 154 }), 21.4); // Real G30 road-test raw=154 -> 21.4C (71F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 0 }), 6.0);
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 255 }), null, '255 invalid must return null');

        const lt = new LeadVehicleTracker();
        assert.strictEqual(lt.snapshot(100, 1000).active, false);
        // Feed DataFrontVehicle: 576 * 0.0625 = 36.0m at 72 km/h (20 m/s) -> 1.80s headway
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 576, qualifierEventDataFunctionFrontVehicle: 0 }, 1000);
        let lSnap = lt.snapshot(72, 1050);
        assert.strictEqual(lSnap.active, true);
        assert(Math.abs(lSnap.gapM - 36.0) < 0.01);
        assert(Math.abs(lSnap.headwaySec - 1.8) < 0.02);

        // 500ms later, gap closes from 36.0m -> 31.0m (-5.0m in 0.5s = -10 m/s = -36 km/h closing)
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 496, qualifierEventDataFunctionFrontVehicle: 0 }, 1500);
        lSnap = lt.snapshot(72, 1520);
        assert(lSnap.relSpeedKmh < -20, 'closing gap must yield negative relSpeedKmh, got ' + lSnap.relSpeedKmh);
        const hwFmt = formatLeadHeadwayParts(lSnap, unitsMod.US_PRESET, 'full');
        assert.strictEqual(hwFmt.primaryStr, '1.6s');
        assert(hwFmt.secDistStr.indexOf('ft') > 0);
        assert(hwFmt.deltaStr.indexOf('-') === 0 && hwFmt.deltaStr.indexOf('mph') > 0, 'closing speed must format in mph');

        // Below 12 km/h creep: headwaySec is null so primary readout shows distance cleanly instead of 9.9s noise
        const creepSnap = lt.snapshot(5, 1600);
        assert.strictEqual(creepSnap.headwaySec, null);
        const creepFmt = formatLeadHeadwayParts(creepSnap, unitsMod.METRIC_PRESET, 'compact');
        assert.strictEqual(creepFmt.primaryStr, '31 m');
        assert.strictEqual(creepFmt.secDistStr, '');
        assert.strictEqual(creepFmt.deltaStr, '');

        // Staleness > 2.5s or explicit EVENT_DATA_NOT_AVAILABLE clears lead vehicle immediately
        assert.strictEqual(lt.snapshot(72, 4200).active, false, 'stale radar data >2.5s must auto-hide');
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 400, qualifierEventDataFunctionFrontVehicle: 0 }, 4500);
        assert.strictEqual(lt.snapshot(72, 4550).active, true);
        lt.feedDataFront({ frontVehicleObjectID: 255, frontVehicleGapX: 4095, qualifierEventDataFunctionFrontVehicle: 2 }, 4600);
        assert.strictEqual(lt.snapshot(72, 4620).active, false, 'EVENT_DATA_NOT_AVAILABLE must clear lead vehicle immediately');

        // B. OverlayRenderer: PHEV-only hv_soc_gauge, cabin_temp toggle, and hud_headway geometry across nudges
        const r = new OverlayRenderer({ allowPanel: true });
        const phevModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: 0, hvKw: 14.0, soc: 68, soc12: 86, v12: 14.0, cabinTempC: 22.0,
                stage: 'D', program: 'D', gear: 6,
                leadVehicle: { active: true, gapM: 32.0, headwaySec: 1.2, relSpeedKmh: -11.0, status: 'ok' },
            },
        };

        [-40, 0, 40].forEach((nudge) => {
            r.render(phevModel, { enabled: true, hudHeadway: 'full', hudNudgeX: nudge, hudNudgeY: nudge }, 5000);
            const hwL = r.layers.hud_headway;
            assert(hwL && hwL.visible, 'hud_headway must be visible when leadVehicle.active=true');
            const hudIssues = visible.check([{ id: 'hud_headway', x: hwL.rect.x, y: hwL.rect.y, w: hwL.rect.w, h: hwL.rect.h }], 'hud');
            assert.strictEqual(hudIssues.length, 0, 'hud_headway must pass visible.check at nudge=' + nudge + ': ' + hudIssues.join(', '));
            assert(hwL.rect.y + hwL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_headway must stay strictly above ACC y=202');
            assert(hwL.rect.x + hwL.rect.w < visible.HUD_STOCK_NAV[0], 'hud_headway must stay strictly left of HUD nav x=405');
        });

        // Turning off hudHeadway or having no lead car hides hud_headway
        r.render(phevModel, { enabled: true, hudHeadway: 'off' }, 5100);
        assert.strictEqual(r.layers.hud_headway.visible, false, 'hudHeadway=off must hide hud_headway');

        // PHEV vs ICE: hv_soc_gauge MUST be hidden on ICE cars even if soc were present!
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must show hv_soc_gauge');
        const iceModel = Object.assign({}, phevModel, {
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
        });
        r.render(iceModel, { enabled: true, hvSocGauge: true }, 5200);
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'ICE cars must NEVER render hv_soc_gauge over their oil-temp gauge');

        // Turning off cabinTempDisplay hides cabin_temp
        r.render(phevModel, { enabled: true, cabinTempDisplay: false, hvSocGauge: false }, 5300);
        assert.strictEqual(r.layers.cabin_temp.visible, false, 'cabinTempDisplay=false must hide cabin_temp');
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'hvSocGauge=false must hide hv_soc_gauge');

        // C. Strict On-Demand Subscription Gating (`SignalHub.syncDemand` tears down disabled SOME/IP watchers)
        const watched = {};
        const shutdownCounts = {};
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const fakeSignals = {
            watch(iface) {
                watched[iface] = (watched[iface] || 0) + 1;
                return Promise.resolve({
                    iface,
                    available: true,
                    shutdown() {
                        shutdownCounts[iface] = (shutdownCounts[iface] || 0) + 1;
                        return Promise.resolve();
                    },
                });
            },
        };
        const settingsValues = {
            enabled: true,
            demo: 'off',
            displayTarget: 'both',
            hudHeadway: 'full',
            cabinTempDisplay: true,
            widgetMedia: true,
            widgetTrip: true,
        };
        const demandHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: settingsValues, get: (k) => settingsValues[k] },
            signals: fakeSignals,
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'no-ipc-demand-' + process.pid) });

        demandHub.start();
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(demandHub.activeWatchers().media, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1);

        // Turn OFF hudHeadway, cabinTempDisplay, and right-wing widgets -> proxies MUST shut down!
        settingsValues.hudHeadway = 'off';
        settingsValues.cabinTempDisplay = false;
        settingsValues.widgetMedia = false;
        settingsValues.widgetTrip = false;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, false);
        assert.strictEqual(demandHub.activeWatchers().climate, false);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, false);
        assert.strictEqual(demandHub.activeWatchers().media, false);
        assert.strictEqual(shutdownCounts['de.bmw.dass.GapVehicleAhead'], 1, 'GapVehicleAhead proxy must be shut down when hudHeadway=off');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.Climate2'], 1, 'Climate2 proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1, 'ClimateMaster proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.hmi.hmimediastate.HmiMediaState'], 1, 'HmiMediaState proxy must be shut down when right widgets are off');

        // Re-enabling hudHeadway & cabinTempDisplay cleanly re-subscribes
        settingsValues.hudHeadway = 'compact';
        settingsValues.cabinTempDisplay = true;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 2);

        demandHub.stop();
    });

    /* 18. BMW MainApp & MGU Store OAP Package Manifest + JS Entry Validation */
    await test('OAP package manifest, RHMI XML/JSON parity, and JS entry validation (MainApp installer rules)', () => {
        const srcDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source');
        if (!fs.existsSync(srcDir)) {
            if (process.env.CI || process.env.REQUIRE_DIST === '1') {
                throw new Error('dist/id7_cockpit_plus/source must exist (run build.py --stub-sdk id7_cockpit_plus first)');
            }
            console.log('  SKIP built OAP package manifest validation (dist/id7_cockpit_plus not built locally without Python 3)');
            return;
        }

        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));

        // MainApp package.json manifest schema & JS entry point requirements
        assert.strictEqual(pkg.name, 'id7_cockpit_plus');
        assert.strictEqual(pkg.version, appSpec.version);
        assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json version must be strict x.y.z semver');
        assert.strictEqual(pkg.main, 'javascript/app.js', 'package.json MUST declare main: "javascript/app.js" for MainApp');
        assert(fs.statSync(path.join(srcDir, pkg.main)).isFile(), 'package.json main entry file must exist in package');
        assert.strictEqual(pkg.private, false, 'package.json must set private: false');
        assert(typeof pkg.author === 'string' && pkg.author.length > 0, 'package.json must carry string author');
        assert(typeof pkg.license === 'string' && pkg.license.length > 0, 'package.json must carry string license');
        assert(pkg.engines && typeof pkg.engines.node === 'string', 'package.json must carry engines.node');
        assert.strictEqual(pkg.mguAppStartType, 'autostart', 'id7_cockpit_plus must declare mguAppStartType: "autostart"');
        assert.deepStrictEqual(pkg.mguHmi, ['ID7']);

        const oap = pkg.oapAppSettings;
        assert(oap && typeof oap === 'object', 'oapAppSettings must be present');
        assert.strictEqual(oap.someipManifest, 'manifest.json');
        assert(/^[A-Z0-9]{4}$/.test(oap.loggingId), 'oapAppSettings.loggingId must be 4 uppercase chars');

        // permissions.json & npm-shrinkwrap.json
        const perms = JSON.parse(fs.readFileSync(path.join(srcDir, 'permissions.json'), 'utf8'));
        assert(Array.isArray(perms.masterAccessTable) && Array.isArray(perms.masterRegistrationTable),
            'permissions.json must define masterAccessTable and masterRegistrationTable');
        const shrink = JSON.parse(fs.readFileSync(path.join(srcDir, 'npm-shrinkwrap.json'), 'utf8'));
        assert.strictEqual(shrink.name, pkg.name);
        assert.strictEqual(shrink.version, pkg.version);

        // SOME/IP manifest.json (+ local G30 interface catalog check when available)
        const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
        assert(manifest.proxies && typeof manifest.proxies === 'object');
        assert(manifest.services && typeof manifest.services === 'object');

        const g30CatalogPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatalogPath)) {
            const rawCat = fs.readFileSync(g30CatalogPath, 'utf8');
            const db = JSON.parse(rawCat.slice(rawCat.indexOf('{')));
            const problems = [];
            const members = (ifData, key, depth) => {
                const base = ifData.extends && depth < 20 ? db.interfaces[ifData.extends] : null;
                return Object.assign({}, base ? members(base, key, depth + 1) : {}, ifData[key]);
            };
            Object.keys(manifest.proxies).forEach((id) => {
                const ifData = db.interfaces[id];
                if (!ifData) { problems.push(id + ': missing interface'); return; }
                const cfg = manifest.proxies[id];
                if (cfg === '*') return;
                const inst = cfg.instances;
                if (inst && inst !== '*') {
                    (Array.isArray(inst) ? inst : [inst]).forEach((n) => {
                        if (!/\$\{userId\}/.test(n) && !(db.instanceIDs[id] && db.instanceIDs[id][n])) {
                            problems.push(id + ': missing instance ' + n);
                        }
                    });
                }
                const fields = members(ifData, 'fields', 0);
                Object.keys(cfg.attributes || {}).forEach((fn) => {
                    const fd = fields[fn];
                    if (!fd) { problems.push(id + ': missing field ' + fn); return; }
                    const mode = String(cfg.attributes[fn]);
                    [['r', 'getter'], ['w', 'setter'], ['s', 'notifier']].forEach((pair) => {
                        if (mode.indexOf(pair[0]) >= 0 && !fd[pair[1]]) {
                            problems.push(id + '.' + fn + ': missing ' + pair[1]);
                        }
                    });
                });
                const methods = members(ifData, 'methods', 0);
                (cfg.methods || []).forEach((mn) => { if (!methods[mn]) problems.push(id + ': missing method ' + mn); });
                const events = members(ifData, 'events', 0);
                (cfg.broadcasts || []).forEach((bn) => { if (!events[bn]) problems.push(id + ': missing broadcast ' + bn); });
            });
            assert.deepStrictEqual(problems, [], 'SOME/IP manifest problems against G30 catalog: ' + problems.join('; '));
        }

        // RHMI application.xml <-> uiDescription.json parity
        const id7Dir = path.join(srcDir, 'rhmiData', 'uiDescriptions', 'ID7');
        const xml = fs.readFileSync(path.join(id7Dir, 'application.xml'), 'utf8');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(id7Dir, 'uiDescription.json'), 'utf8'));
        assert.strictEqual(uiDesc.schemaVersion, '1.3.0');
        assert(xml.indexOf('<property id="1"') < 0, 'application.xml should not emit custom property id="1" on stock widgets');

        // Compile-check every packaged .js file as a CommonJS module (as oap_link.nodeCheck does)
        const walkJs = (dir, acc) => {
            fs.readdirSync(dir).forEach((n) => {
                const p = path.join(dir, n);
                if (fs.statSync(p).isDirectory()) walkJs(p, acc);
                else if (n.endsWith('.js')) acc.push(p);
            });
            return acc;
        };
        const packagedJs = walkJs(srcDir, []);
        assert(packagedJs.length >= 20);
        packagedJs.forEach((f) => {
            const text = fs.readFileSync(f, 'utf8');
            new vm.Script(Module.wrap(text), { filename: f });
        });
    });

    /* 19. v0.8.2: Cabin Temp Option A + HVAC Mode Color Coding & Non-Redundant Charging Widget */
    await test('v0.8.2: Cabin Temp Option A + HVAC color coding (AC blue, Fan white, Heating orange) & de-duplicated Charging widget', () => {
        // A. HVAC thermal mode classifier (Climate2 + ClimateMaster)
        let hs = createHvacState();
        assert.strictEqual(resolveHvacMode(hs, 22.0), null, 'empty HVAC state must return null (white fallback)');

        // Summer AC cooling: ClimateMaster ON + AC ON + target 20C while cabin is 25C
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: true }]);
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: true }]);
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 20.0 }]);
        assert.strictEqual(resolveHvacMode(hs, 25.0), 'cooling');

        // Winter AUTO cabin warming: AC dehumidifier button stays ON, but cabin is 15.5C and target is 21.5C -> MUST be 'heating' (orange)!
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 21.5 }]);
        assert.strictEqual(resolveHvacMode(hs, 15.5), 'heating', 'winter AUTO heating with AC dehumidifier on must classify as heating');

        // Fan-only ventilation: AC button OFF, target near cabin temp -> 'fan' (white)
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: false }]);
        feedHvacClimate2(hs, 'statusAirConditionDRStatus', { statusBlowerSettingDR: 4, statusAirInjectionManifoldProgramDR: 'VENT' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'fan');

        // Front Defrost / HI override -> 'heating'; MAX AC override -> 'cooling'; System OFF -> 'off'
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_EIN' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'heating');
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_AUS' });
        feedHvacClimateMaster(hs, 'statusAirCondMaxAC', [{ operationZone: 'DRIVER', maxAirConditioning: true }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'cooling');
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: false }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'off');

        // B. Cabin Temp Option A pixel colors (Blue for cooling, White for fan/unknown, Orange for heating)
        assert.strictEqual(cabinHvacPalette('cooling').val, '#5bc8ff');
        assert.strictEqual(cabinHvacPalette('heating').val, '#ff9f43');
        assert.strictEqual(cabinHvacPalette('fan').val, '#f2f5fa');
        assert.strictEqual(cabinHvacPalette(null).val, '#f2f5fa');

        const r = new OverlayRenderer({ allowPanel: true });
        const countValuePixels = (cv) => {
            let blue = 0, orange = 0, white = 0;
            for (let y = 24; y <= 45; y++) {
                for (let x = 4; x < cv.w - 2; x++) {
                    const o = (y * cv.w + x) * 4;
                    const pr = cv.d[o], pg = cv.d[o + 1], pb = cv.d[o + 2], pa = cv.d[o + 3];
                    if (pa < 200) continue;
                    if (pb > pr + 60 && pg > 140) blue++;
                    else if (pr > pb + 90 && pg > 110) orange++;
                    else if (pr > 220 && pg > 220 && pb > 220) white++;
                }
            }
            return { blue, orange, white };
        };

        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, hvVolts: 364, soc: 68, soc12: 86, v12: 14.0,
                cabinTempC: 22.0, cabinHvacMode: 'cooling', stage: 'D', program: 'D', gear: 6,
            },
        };

        r.render(baseModel, { enabled: true }, 7000);
        const pxCool = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxCool.blue > 40 && pxCool.orange === 0, 'AC cooling must render blue cabin temp value pixels, got ' + JSON.stringify(pxCool));

        baseModel.telemetry.cabinHvacMode = 'heating';
        r.render(baseModel, { enabled: true }, 7100);
        const pxHeat = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxHeat.orange > 40 && pxHeat.blue === 0, 'Heating must render orange cabin temp value pixels, got ' + JSON.stringify(pxHeat));

        baseModel.telemetry.cabinHvacMode = 'fan';
        r.render(baseModel, { enabled: true }, 7200);
        const pxFan = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxFan.white > 40 && pxFan.blue === 0 && pxFan.orange === 0, 'Fan-only must render white cabin temp value pixels, got ' + JSON.stringify(pxFan));

        // C. Session addedKwh integration & Non-Redundant Charging Widget clearance above world y = 550
        const chgRaw = { wirePlugged: true, plugLocked: true, phases: 1, lscStatus: 'active', endHour: 16, endMin: 35, residualMin: 129, targetSoc: 100 };
        let cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 70, stage: 'P' }, 10000);
        assert.strictEqual(cState.active, true);
        assert.strictEqual(cState.plugLocked, true);
        assert.strictEqual(cState.phases, 1);
        // 10 seconds later at 3.6 kW = +0.01 kWh; plus SoC rising 70 -> 80% (~1.08 kWh)
        cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 80, stage: 'P' }, 20000);
        assert(cState.addedKwh > 1.0, 'session addedKwh must track charging energy, got ' + cState.addedKwh);

        const chgModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -3.6, hvVolts: 396, battTempC: 24.5, soc: 80, soc12: 91,
                cabinTempC: 21.0, cabinHvacMode: null, stage: 'P', program: 'D', gear: 0,
                charging: cState,
            },
        };
        r.render(chgModel, { enabled: true, rightWidgetScrim: 'off' }, 20100);
        const rwCv = r.layers.right_widget.cv;
        let heroClockPixels = 0;
        let lowerGridPixels = 0;
        let belowSafeZonePixels = 0;
        for (let y = 170; y <= 232; y++) {
            for (let x = 60; x <= 312; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) heroClockPixels++;
            }
        }
        for (let y = 298; y <= 416; y++) {
            for (let x = 28; x <= 346; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) lowerGridPixels++;
            }
        }
        // World y = 550 corresponds to ry = 550 - 88 = 462; verify ry >= 428 has ZERO pixels!
        for (let y = 428; y < rwCv.h; y++) {
            for (let x = 0; x < rwCv.w; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 0) belowSafeZonePixels++;
            }
        }
        assert(heroClockPixels > 800, 'enlarged 68px finish clock must paint substantial hero pixels, got ' + heroClockPixels);
        assert(lowerGridPixels > 500, 'non-redundant 2x2 charging grid must populate lower deck, got ' + lowerGridPixels);
        assert.strictEqual(belowSafeZonePixels, 0, 'charging widget must leave ry >= 428 (world y >= 516) 100% clear of stock range labels');

        // Unplugging resets session addedKwh cleanly
        chgRaw.wirePlugged = false;
        chgRaw.plugLocked = false;
        chgRaw.lscStatus = 'done';
        const cUnplugged = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: 0, soc: 80, stage: 'P' }, 25000);
        assert.strictEqual(cUnplugged.active, false);
        assert.strictEqual(cUnplugged.addedKwh, null);
    });

    /* 20. v0.8.3: Local Timezone Finish Clock, Smoothed Charging ETA, BC Cycling While Charging, Larger Media & Alert Preview */
    await test('v0.8.3: Local timezone Est. Finish (PST vs UTC), smoothed ETA, BC cycling while charging & alert preview', () => {
        // A. Timezone offset from car clock (13:44 PST when UTC is 21:44 -> -480 min)
        const utc2144 = Date.UTC(2026, 10, 19, 21, 44, 0); // Nov 19, 2026 21:44 UTC = 13:44 PST
        assert.strictEqual(calcCarClockOffsetMin(13, 44, utc2144), -480);
        assert.strictEqual(calcCarClockOffsetMin(22, 44, utc2144), 60);

        // With 85 min remaining at 13:44 PST (21:44 UTC), Est. Finish MUST be 15:09 (NEVER 23:09 UTC!)
        const tzRaw = { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 85, targetSoc: 100 };
        const tzState = computeChargingState(tzRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        assert.strictEqual(tzState.remainText, '1h 25m');
        assert.strictEqual(tzState.finishTimeText, '15:09', 'Est. Finish must use car local timezone (15:09 PST, not 23:09 UTC)');

        // B. Fallback ETA smoothing: brief 1-second dip from 2.8 kW -> 1.4 kW must NOT double remainMin!
        const smRaw = { wirePlugged: true, lscStatus: 'active', targetSoc: 100 };
        const s0 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        const s1 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -1.4, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144 + 1000);
        assert(Math.abs(s1.remainMin - s0.remainMin) <= 4,
            'brief 1s kW dip must be smoothed in ETA (s0=' + s0.remainMin + ', s1=' + s1.remainMin + ')');

        // C. BC button cycles Charging -> Media -> Trip -> Off -> Charging while plugged in!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -2.8, hvVolts: 396, battTempC: 24.0, soc: 72, soc12: 91,
                cabinTempC: 20.0, stage: 'P', program: 'D', gear: 0,
                media: { active: true, playing: true, title: 'Finally, a Vaccine for...', artist: 'The Daily - Subscriber Feed', elapsedSec: 120, totalSec: 723, remainSec: 603, frac: 0.17, bcStep: 5 },
                charging: tzState,
            },
        };
        const opts = { enabled: true, widgetMedia: true, widgetTrip: true };
        r.render(model, opts, 1000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging must auto-open on charging widget');
        model.telemetry.media.bcStep = 6;
        r.render(model, opts, 1200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '1st BC click while charging must switch to media');
        model.telemetry.media.bcStep = 7;
        r.render(model, opts, 1400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip', '2nd BC click while charging must switch to trip');
        model.telemetry.media.bcStep = 8;
        r.render(model, opts, 1600);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', '3rd BC click while charging must hide right widget');
        model.telemetry.media.bcStep = 9;
        r.render(model, opts, 1800);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', '4th BC click must cycle back to charging');

        // D. Smart alert preview auto-switches right_widget to 'tpms' & HUD (and NEVER draws tiny text on brake_rail)
        model.previewAlert = {
            id: 'tpms', severity: 'red', corner: 'FL', seq: 1,
            label: 'FL 21psi', hudText: 'Tire Pressure Critical', title: 'TIRE FLAT - CRITICAL',
            detail: 'Front Left: 21 psi (Target 35 psi)',
        };
        r.render(model, opts, 2000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms', 'previewAlert must auto-switch right_widget to tpms alert view');
        assert.strictEqual(r.layers.brake_rail.visible, false, 'brake_rail must stay hidden in Park without tiny alert text');
    });

    /* 21. v0.8.5: Highway Shields (US-101, I-880, CA-85) in HUD Nav + Calibrated Right-Wing Gauge Backdrop */
    await test('v0.8.5: HUD highway shield extraction (US-101, I-880, CA-85), vector shield rendering & calibrated gauge backdrop', () => {
        const { decodeDescription } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudRoadBanner, ROAD_W, ROAD_H } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const { Canvas } = require('./kit/canvas');

        // A. Text extraction: Exit + US-101
        const d1 = decodeDescription({ description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] } }, true);
        assert.strictEqual(d1.exitBadge, '399A');
        assert.deepStrictEqual(d1.shields, [{ kind: 'us', num: '101' }]);
        assert.strictEqual(d1.road, 'N Bayshore Fwy');

        // B. Text extraction: Interstate + State Route interchange
        const d2 = decodeDescription({ description: { elements: [{ text: 'I-880 N / CA-237 W' }] } }, false);
        assert.deepStrictEqual(d2.shields, [{ kind: 'interstate', num: '880' }, { kind: 'state', num: '237' }]);

        // C. Native BMW el.icon objects (Exit icon + Interstate icon + street text)
        const d3 = decodeDescription({
            description: {
                elements: [
                    { icon: { text: '12B' } },
                    { icon: { type: 'INTERSTATE', text: '280' } },
                    { text: 'North / Wolfe Rd' },
                ],
            },
        }, true);
        assert.strictEqual(d3.exitBadge, '12B');
        assert.deepStrictEqual(d3.shields, [{ kind: 'interstate', num: '280' }]);
        assert.strictEqual(d3.road, 'North / Wolfe Rd');

        // D. Must NOT false-trigger on plain street addresses
        const d4 = decodeDescription({ description: { elements: [{ text: '101 Main St' }] } }, false);
        assert.deepStrictEqual(d4.shields, []);
        assert.strictEqual(d4.road, '101 Main St');

        // E. Vector shield rendering produces red/blue Interstate pixels + white US shield pixels + green State pixels
        const cv = new Canvas(ROAD_W, ROAD_H);
        const ok = drawHudRoadBanner(cv, {
            exitBadge: '399A',
            shields: [{ kind: 'interstate', num: '880' }, { kind: 'us', num: '101' }],
            road: 'N Bayshore Fwy',
        });
        assert.strictEqual(ok, true);
        let redPx = 0, bluePx = 0, greenPx = 0, whitePx = 0;
        for (let i = 0; i < cv.d.length; i += 4) {
            if (cv.d[i + 3] < 200) continue;
            const r0 = cv.d[i], g0 = cv.d[i + 1], b0 = cv.d[i + 2];
            if (r0 > 180 && g0 < 80 && b0 < 80) redPx++;
            else if (b0 > 180 && r0 < 70 && g0 < 120) bluePx++;
            else if (g0 > 110 && r0 < 60 && b0 < 90) greenPx++;
            else if (r0 > 220 && g0 > 220 && b0 > 220) whitePx++;
        }
        assert(redPx > 40 && bluePx > 120, 'Interstate shield must paint red crown + royal blue body (red=' + redPx + ', blue=' + bluePx + ')');
        assert(greenPx > 120, 'Exit badge must paint green body');
        assert(whitePx > 200, 'US shield + road text must paint bright white pixels');

        // F. Homography-calibrated G30 right-wing backdrop covers pointed top-left eyebrow tip (1248, 96),
        //    trims top-right bezel purple zone (1560, 122), fills mid-right cyan bezel (1755, 355),
        //    and trims bottom '100 %' / 'Power %' strip (1560, 610 === 0 while 1560, 592 > 20).
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 220) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 252 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert(alphaAt(1248, 96) > 20, 'backdrop must fill pointed top-left eyebrow tip at (1248, 96)');
        assert.strictEqual(alphaAt(1560, 122), 0, 'backdrop must NOT exceed top-right bezel at (1560, 122)');
        assert(alphaAt(1768, 355) > 20, 'backdrop must fill mid-right bezel curve out to (1768, 355)');
        assert.strictEqual(alphaAt(1776, 355), 0, 'backdrop must NOT spill past outer-right bezel at (1776, 355)');
        assert.strictEqual(alphaAt(1400, 600), 0, 'backdrop must NOT spill onto bottom-left map at (1400, 600)');
        assert(alphaAt(1560, 592) > 20, 'backdrop must reach bottom-right gauge curve at (1560, 592)');
        assert.strictEqual(alphaAt(1560, 606), 0, 'backdrop must stop cleanly above Power % / 100% strip at y>=604');
    });

    /* 22. v0.8.6: Two-Level Stacked HUD Lane Guidance & Promotion Slide-Down Animation */
    await test('v0.8.6: Two-level stacked HUD lane guidance (rows[0]+rows[1]), dtd ordering & promotion animation', () => {
        const { NavTracker, decodeLanes } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudNav, hudNavKey, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require('./kit/canvas');

        const rowImmediate = {
            uid: '10',
            distanceToDestination: 5200,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: [], isHighlighted: false, additionalLaneInfo: 'HOV' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: ['RIGHT'], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'SOLID', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 2,
        };
        const rowUpcoming = {
            uid: '11',
            distanceToDestination: 4700,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'SLIGHT_RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 3,
        };

        // A. Multi-row decoding self-orders by distanceToDestination (larger dtd = immediate lower row)
        const decReversed = decodeLanes({ rows: [rowUpcoming, rowImmediate] });
        assert(decReversed && decReversed.uid === '10' && decReversed.next && decReversed.next.uid === '11',
            'decodeLanes must place larger dtd row in primary lower slot and smaller dtd row in upper next slot');

        // B. NavTracker tracks 2 stacked rows and fires promotion animation when upper row promotes into lower row
        const nt = new NavTracker({ crStatusPath: '/nonexistent/cr', wazeStatusPath: '/nonexistent/woc' });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'conclusiveDart', {
            maneuver: {
                branch: {
                    branchType: 'HIGHWAY_OUT_RIGHT',
                    formattedDistance: { distance: '0.4', unit: 'MILE_US' },
                    description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] },
                },
            },
        }, 1050);
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowImmediate, rowUpcoming] }, 1100);
        const snapStacked = nt.snapshot(20000, 1150);
        assert.strictEqual(snapStacked.hasStackedLanes, true);
        assert.strictEqual(snapStacked.laneAnimating, false);
        assert(snapStacked.summary.indexOf('[4+4 lanes]') >= 0, 'summary should note stacked lane counts, got ' + snapStacked.summary);

        // Drive past first split: rowImmediate disappears, rowUpcoming promotes to rows[0]!
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowUpcoming] }, 2000);
        const snapAnimMid = nt.snapshot(20200, 2210);
        assert.strictEqual(snapAnimMid.laneAnimating, true, 'promotion must trigger laneAnimating=true');
        assert(snapAnimMid.show.lanes.anim && snapAnimMid.show.lanes.anim.t > 0.4 && snapAnimMid.show.lanes.anim.t < 0.6);
        assert(snapAnimMid.show.lanes.anim.droppedRow && snapAnimMid.show.lanes.anim.droppedRow.lanes.length === 4);

        // After 420 ms, promotion animation finishes cleanly
        const snapAnimDone = nt.snapshot(20600, 2500);
        assert.strictEqual(snapAnimDone.laneAnimating, false, 'promotion animation must finish cleanly after 420ms');
        assert.strictEqual(snapAnimDone.hasStackedLanes, false);

        // C. Stacked renderer paints both upper tucked tier (y=137..167) and lower primary tier (y=175..225)
        const cvStacked = new Canvas(NW, NH);
        drawHudNav(cvStacked, snapStacked.show, { hideRoad: true });
        let upperLit = 0, lowerLit = 0;
        for (let py = 136; py <= 167; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 80) upperLit++;
            }
        }
        for (let py = 175; py <= 226; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 140) lowerLit++;
            }
        }
        assert(upperLit > 80, 'upper tucked lane row must render visible pixels (got ' + upperLit + ')');
        assert(lowerLit > 200, 'lower primary lane row must render visible pixels (got ' + lowerLit + ')');

        // D. Animation frames produce distinct hudNavKey values & render cleanly
        const kMid = hudNavKey(snapAnimMid.show);
        const kDone = hudNavKey(snapAnimDone.show);
        assert.notStrictEqual(kMid, kDone, 'mid-animation and steady-state must produce distinct hudNavKey');
        const cvAnim = new Canvas(NW, NH);
        drawHudNav(cvAnim, snapAnimMid.show, { hideRoad: true });
        assert(cvAnim.d.some((v, idx) => idx % 4 === 3 && v > 120), 'mid-animation frame must render visible pixels');
    });

    /* 23. Timezone UTC-1.5 Fix (KombiIF/AutoTime/HMIContext), Right-Wing TPMS+Alert Auto-Switch & BC Dismiss, and Stock BMW TTF */
    await test('Timezone UTC-1.5 fix (17:36 PST + 2h 3m = 19:39), Right-Wing TPMS/Alert widget + BC HUD dismiss & BMW TTF rasterizer', () => {
        const {
            calcAutoTimeOffsetMin, calcKombiShowTimeOffsetMin, parseHmiTimeZoneOffsetMin, computeChargingState,
        } = require(path.join(APP_DIR, 'signals'));
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { parseTtf, bakeSizeAtlas } = require(path.join(APP_DIR, 'bmw_font'));

        // A. Exact reproduction & fix of user's 17:36 PST (01:36 UTC) + 2h 03m remaining bug:
        //    - Uninitialized AutoTime.current { year: 0, month: 0, day: 0, hour: 0, minute: 0 } MUST return null (NEVER -90 / UTC-1.5!)
        const utc0136 = Date.UTC(2026, 10, 22, 1, 36, 10); // Nov 21, 2026 17:36:10 PST = Nov 22, 2026 01:36:10 UTC
        assert.strictEqual(
            calcAutoTimeOffsetMin({ time: { hour: 0, minute: 0, second: 0 }, date: { year: 0, month: 0, day: 0 } }, utc0136),
            null,
            'uninitialized zero AutoTime.current struct must NEVER produce UTC-1.5 (-90 min)'
        );
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({ displayHour: 255, displayMinute: 255, displayDateYear: 65535, statusDisplayClockTimeDate: 15 }, utc0136),
            null,
            'uninitialized 0xFF KombiIF.statusShowTimeDate struct must return null'
        );

        // Valid KombiIF.statusShowTimeDate (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({
                displayDateYear: 2026, displayDateMonth: 11, displayDateDay: 21,
                displayHour: 17, displayMinute: 36, displaySecond: 10, statusDisplayClockTimeDate: 1,
            }, utc0136),
            -480
        );
        // Valid AutoTime.current (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcAutoTimeOffsetMin({
                date: { year: 2026, month: 11, day: 21 },
                time: { hour: 17, minute: 36, second: 10 },
            }, utc0136),
            -480
        );
        // Valid HMIContext.currentTimeZone (string & numeric enum)
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_MINUS_0800_1'), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(4), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_PLUS_0530'), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(64), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UNKNOWN'), null);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(0), null);

        // Verify 17:36 PST + 123 min (2h 3m) = 19:39!
        const chg1736 = computeChargingState(
            { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 123, targetSoc: 100 },
            { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 44, stage: 'P', localOffsetMin: -480 },
            utc0136
        );
        assert.strictEqual(chg1736.remainText, '2h 3m');
        assert.strictEqual(chg1736.finishTimeText, '19:39', '17:36 PST + 2h 3m must equal 19:39');

        // B. Readable HUD alert strings & detailed Right-Wing TPMS / Alert auto-switch + BC dismissal
        const aState = { _v12LowSince: 0, _soc12LowSince: 0 };
        const aTpms = detectAnomaly({
            tpms: { FL: { pressureBar: 2.05, targetBar: 2.41, tempC: 24 }, FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 } },
        }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aTpms.hudText, 'Tire Pressure Low');
        assert.strictEqual(aTpms.title, 'TIRE PRESSURE LOW');
        assert(aTpms.detail.indexOf('Front Left') >= 0 && aTpms.detail.indexOf('Target 35 psi') >= 0);

        const aGbx = detectAnomaly({ gearboxOilC: 118 }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aGbx.hudText, 'Gearbox Critical');
        assert.strictEqual(aGbx.severity, 'red');

        detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 1000);
        const aV12 = detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 6500);
        assert.strictEqual(aV12.hudText, '12V Battery Critical');

        // Verify normal 4-wheel TPMS widget + alert auto-switch + BC dismiss (even when bcStep starts at 1!)
        const r = new OverlayRenderer({ allowPanel: true });
        const settingsObj = { enabled: true, widgetMedia: true, widgetTrip: true, widgetTpms: true, rightWidgetScrim: 'off' };
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.2, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, soc: 74, stage: 'D', program: 'D', gear: 5, frictionG: 0,
                oilTempC: 90, coolantTempC: 88, v12: 14.1, soc12: 88,
                tpms: {
                    FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 26 },
                    FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 27 },
                    RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 25 },
                    RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 26 },
                },
                media: { active: true, playing: true, title: 'The Daily', artist: 'NYT', bcStep: 2 },
            },
        };
        // Step 2 in ['media', 'trip', 'tpms', 'off'] -> normal 4-wheel 'tpms' view!
        r.render(m, settingsObj, 3000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms');
        // Upgraded Vehicle Health + 4-wheel TPMS widget keeps ry >= 455 (world y >= 543) clear of stock range labels (world y >= 550)!
        let belowSafe = 0;
        for (let y = 455; y < r.layers.right_widget.cv.h; y++) {
            for (let x = 0; x < r.layers.right_widget.cv.w; x++) {
                if (r.layers.right_widget.cv.d[(y * r.layers.right_widget.cv.w + x) * 4 + 3] > 0) belowSafe++;
            }
        }
        assert.strictEqual(belowSafe, 0, 'Vehicle Health TPMS widget must keep ry >= 455 (world y >= 543) clear of stock labels');

        // Driver is on 'trip' (bcStep = 1), then TPMS Low Alert fires -> auto-switches to 'tpms' + shows HUD alert!
        m.telemetry.media.bcStep = 1;
        r.render(m, settingsObj, 3200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');

        m.profile.alert = aTpms;
        r.render(m, settingsObj, 3400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms', 'alert must auto-switch right_widget to tpms alert view');
        assert(r.lastSummary.activeAlert && r.lastSummary.activeAlert.hudText === 'Tire Pressure Low');
        let hudRow3Lit = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3Lit++;
            }
        }
        assert(hudRow3Lit > 120, 'HUD Row 3 must render readable "Tire Pressure Low" message');

        // Driver presses BC once (bcStep 1 -> 2): HUD alert MUST dismiss AND right_widget MUST switch to 'media' (NOT stay on 'tpms'!)
        m.telemetry.media.bcStep = 2;
        r.render(m, settingsObj, 3600);
        assert.strictEqual(r.lastSummary.alertDismissed, true, 'BC press must dismiss active alert');
        assert.strictEqual(r.lastSummary.activeAlert, null, 'HUD activeAlert must clear on BC press');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'BC dismiss must switch right_widget away from tpms to media');
        let hudRow3AfterDismiss = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3AfterDismiss++;
            }
        }
        assert.strictEqual(hudRow3AfterDismiss, 0, 'HUD Row 3 alert text must clear immediately after BC dismiss');

        // C. Stock BMW TrueType rasterizer + CJK NFC & 1:1 vector Gothic check (incl. '季節は次々死んでいく', SC/TC/KR)
        const { cleanMediaText } = require(path.join(APP_DIR, 'media_tracker'));
        const jpFixed = cleanMediaText('季節は次々死んでいく');
        assert.strictEqual(jpFixed, '季節は次々死んでいく', 'cleanMediaText must keep voiced kana (で U+3067) NFC-composed');
        assert.strictEqual(jpFixed.indexOf('\u3099'), -1, 'cleanMediaText must never leave dangling NFD combining dakuten U+3099');
        assert.strictEqual(cleanMediaText('밤편지 - 아이유'), '밤편지 - 아이유', 'cleanMediaText must preserve NFC Korean Hangul');
        assert.strictEqual(cleanMediaText('Caf\u00E9 R\u00E9sum\u00E9'), 'Cafe Resume', 'cleanMediaText must still fold Latin accents');

        const fontsMod = require('./kit/fonts');
        const { getFontStatus } = require(path.join(APP_DIR, 'bmw_font'));
        const fSt = getFontStatus();
        assert(fSt.source === 'bmw_stock_ttf' || fSt.source === 'bundled_vector_sans',
            'font engine must activate 1:1 vector Latin (BMW TTF or bundled Vector Sans), got ' + fSt.source);
        const f42 = fontsMod.get('bold', 42, jpFixed);
        assert.strictEqual(f42.size, 42, 'vector font handle must match exact requested pixel size (1:1 scale, zero bilinear blur)');
        for (const ch of '季節は次々死んでいく七里香周杰伦밤편지') {
            const rg = fontsMod.resolveGlyph(f42, ch.codePointAt(0));
            assert(rg && rg.g && rg.g[2] >= 12 && rg.g[3] >= 12 && rg.font.size === 42, 'vector CJK must rasterize exact 1:1 glyph for ' + ch);
        }

        const localFontRg = path.resolve(ROOT, '..', 'mgu-fonts', 'mnt-dataro-dataro2-hmi-common-font', 'BMWTARG.ttf');
        if (fs.existsSync(localFontRg)) {
            const parsedRg = parseTtf(fs.readFileSync(localFontRg));
            assert(parsedRg && parsedRg.numGlyphs > 200, 'BMWTARG.ttf must parse cleanly');
            const atlas = bakeSizeAtlas(parsedRg, 36, '19:39 Tire Pressure Low', 0.016);
            assert(atlas.atlasW > 64 && atlas.glyphs[57] && atlas.glyphs[57][2] > 10, 'BMWTARG.ttf must rasterize crisp glyphs');
        }
    });

    /* 24. DME 0x5656 SGBD fuel factor, 16-bit injection counter wraparound, '/' slant bar & white HUD gas mode */
    await test('DME 0x5656 SGBD fuel factor (0.00429153), 16-bit injection wrap, "/" slant bar & white HUD gas mode', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const did5656 = appSpec.config.dids.dme.fuelRate.find((c) => c.did === '5656');
        assert(did5656 && Math.abs(did5656.factor - 0.00429153) < 1e-6,
            'DME DID 5656 must use SGBD factor 0.00119209 * 3.6 = 0.00429153 L/h (never 2.33x inflated 0.01)');

        const { bcToL100 } = require(path.join(APP_DIR, 'signals'));
        assert(Math.abs(bcToL100(35.0, 3) - (235.214583 / 35.0)) < 0.01, 'bcToL100 must decode numeric enum 3 as MPG_US');
        assert(Math.abs(bcToL100(42.0, 2) - (282.480936 / 42.0)) < 0.01, 'bcToL100 must decode numeric enum 2 as MPG_UK');
        assert.strictEqual(bcToL100(35.0, 7), null, 'bcToL100 must reject SIGNAL_UNGUELTIG = 7');

        // 16-bit statusInjectionVolume wraparound (65400 -> 136 = +272 counts over 0.5s = 544 counts/s)
        // must calibrate cleanly against DME L/h and NOT decay toward 0 on unchanged 100ms render ticks!
        const et = new EfficiencyTracker();
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1000);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1100);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1500);
        const rWrap = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1600);
        assert(et.injCalibrated && Math.abs(rWrap.lPerHour - 4.30) < 0.15,
            'calibrated 16-bit wrapped injection counter must match 4.30 L/h (~35 MPG at 40 mph), got ' + rWrap.lPerHour);

        // Verify '/' forward-slash media progress bar (top row extends further right than bottom row) & white HUD gas mode
        const r = new OverlayRenderer({ allowPanel: true });
        const cov176 = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 180) };
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 1850, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 58, coolantTempC: 65,
                stage: 'D', program: 'D', gear: 6, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5000);

        assert.strictEqual(r.lastSummary.heroCol, '#f2f5fa', 'Gas mode MPG hero value must be white (never blue)');
        assert.strictEqual(r.lastSummary.heroUnitCol, '#f2f5fa', 'Gas mode MPG unit must be white (never blue)');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Gas mode Line 2 must be white (never blue)');
        assert.strictEqual(r.lastSummary.subText, '1850 / 3800 RPM', 'Cold gas mode must show Live RPM / Cold Rev Ceiling');

        // Warm gas mode switches Line 2 to Live RPM + Turbo Boost Pressure in white
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 88, rpm: 2143, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 92, coolantTempC: 89,
                stage: 'D', program: 'D', gear: 7, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5200);
        assert.strictEqual(r.lastSummary.subText, '2143 RPM  +5.1 PSI', 'Warm gas mode must show raw Live RPM + Turbo Boost PSI');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Warm gas mode Line 2 must stay white');

        // Check '/' forward-slash right end of cyan progress fill bar at barY=424 (top row y=424 vs bottom row y=435)
        const rw = r.layers.right_widget.cv;
        const maxCyanX = (py) => {
            let mx = -1;
            for (let x = 52; x < 395; x++) {
                const o = (py * rw.w + x) * 4;
                if (rw.d[o + 1] > 190 && rw.d[o + 2] > 235 && rw.d[o + 3] === 255) mx = x;
            }
            return mx;
        };
        const topBarRight = maxCyanX(424);
        const botBarRight = maxCyanX(435);
        assert(topBarRight > botBarRight + 8,
            'Media progress bar must slant "/" (top-right > bottom-right), got top=' + topBarRight + ' vs bot=' + botBarRight);
    });

    /* 25. Option D: Idle Brake-Rail Engine Battery-Charge Bar (PHEV), FastKw ICE Gate & Instant Brake Yield */
    await test('Option D: Idle brake_rail shows ICE -> HV battery charging, rejects DFCO/regen, keeps RPM+Boost & Media intact, and yields 0ms on brake', async () => {
        // 1. decodeIceStartReason handles numeric codes and BMW enum strings
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 3 }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'VM_LAEUFT_WEGEN_BATTERIELADEZUSTAND' }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'KEIN_ENGOFFPROHIBITOR' }), 'NONE');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 255 }), null);

        // 2. computeIceBatteryCharge unit matrix
        const st = {};
        // Pure EV regen (rpm=0) -> rejected
        let c = computeIceBatteryCharge({ speedKmh: 65, rpm: 0, engineOn: false, hvKw: -18.0, pedalPct: 0, torqueNm: 0 }, st, 1000);
        assert.strictEqual(c.active, false);

        // Manual-throttle low-SoC cruise charging -> active!
        c = computeIceBatteryCharge({ speedKmh: 102, rpm: 1780, engineOn: true, hvKw: -6.0, pedalPct: 24, torqueNm: 138, isDfco: false }, st, 2000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Brief 400ms 8HP upshift dip while still running & unbraked -> held smoothly without blinking
        c = computeIceBatteryCharge({ speedKmh: 103, rpm: 1420, engineOn: true, hvKw: -0.1, pedalPct: 22, torqueNm: 60, isDfco: false }, st, 2400);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Highway lift-off DFCO wheel regen with spinning ICE (rpm=1750, hvKw=-16.5, torqueNm=-24, isDfco=true) -> immediately rejected!
        c = computeIceBatteryCharge({ speedKmh: 98, rpm: 1750, engineOn: true, hvKw: -16.5, pedalPct: 0, torqueNm: -24, isDfco: true }, st, 2500);
        assert.strictEqual(c.active, false);

        // Off-throttle coasting without torque proof (pedalPct=0, torqueNm=null) -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 90, rpm: 1600, engineOn: true, hvKw: -11.0, pedalPct: 0, torqueNm: null, isDfco: false }, st, 3000);
        assert.strictEqual(c.active, false);

        // Hands-free ACC highway cruise (pedalPct=0, positive DME torqueNm=132, recupPct=0, gLong=0.0) -> active!
        c = computeIceBatteryCharge({ speedKmh: 108, rpm: 1680, engineOn: true, hvKw: -5.8, pedalPct: 0, torqueNm: 132, recupPct: 0, gLong: 0.0, isDfco: false }, st, 4000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 5.8) < 0.05);

        // Stationary red-light idle generation (speedKmh=0, rpm=1050, hvKw=-3.2, unplugged) -> active!
        const stIdle = {};
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.2, pedalPct: 0, torqueNm: 38, plugConnected: false }, stIdle, 5000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 3.2) < 0.05);

        // Plug-in shore charging -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.5, plugConnected: true }, stIdle, 5200);
        assert.strictEqual(c.active, false);

        // 3. FastKw ICE gate in SignalHub: steady-throttle ICE charging (needle 0/0, udsKw=-6.4) must NOT be masked by FastKw!
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', vehicle: 'phev', iceChargeBar: true }, get(k) { return this.values[k]; } },
            signals: null,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-no-ipc-' + process.pid), edriveSharedPath: '' });
        const now0 = Date.now();
        hub.lastRealSignalT = now0;
        // Pre-train FastKw in pure EV mode so fastKw.now() would return ~+0.6 kW at needle [0, 0]
        for (let k = 0; k < 6; k++) {
            hub.fastKw.needle(20, 0, now0 - 1500 + k * 100);
            hub.fastKw.reading(17.6, now0 - 1480 + k * 100);
        }
        hub.fastKw.needle(0, 0, now0);
        const thetaRestBefore = hub.fastKw.theta[2];
        assert(hub.fastKw.now(now0) !== null, 'FastKw must be primed in EV mode');

        // Switch to ICE running (rpm=1780) with SME udsKw = -6.4 kW
        hub.live.stage = 'D';
        hub.live.speedKmh = 102;
        hub.live.rpm = 1780;
        hub.live.udsKw = -6.4;
        hub.live.udsKwT = now0;
        const snapIce = hub.snapshot(now0);
        assert.strictEqual(snapIce.hvKw, -6.4, 'snapshot() must report raw SME udsKw (-6.4 kW) instead of FastKw when ICE is running');
        assert.strictEqual(hub.fastKw.theta[2], thetaRestBefore, 'EV resting offset theta[2] must stay uncorrupted');

        // Demand gating of Efficiencytainment (effReason) when iceChargeBar is toggled off
        hub._started = true;
        hub.ctx.signals = {
            watch() {
                let closed = false;
                return Promise.resolve({ shutdown() { closed = true; }, get closed() { return closed; } });
            },
        };
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: true, widgetTrip: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must watch when iceChargeBar is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetTrip: true }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must watch when Efficiency widget (widgetTrip) is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetTrip: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, false, 'effReason must tear down when both iceChargeBar and widgetTrip are disabled');
        hub.stop();

        // 4. OverlayRenderer Option D visual rendering, layout isolation & 0ms brake priority
        const r = new OverlayRenderer({ allowPanel: true });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: 10.8, isDfco: false },
            telemetry: {
                speedKmh: 102, rpm: 1780, boostBar: 0.14, hvKw: -6.0, soc: 11, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 24, torqueNm: 140, gLong: 0.02,
                stage: 'D', program: 'D', gear: 7, frictionG: 0, driverBraking: false,
                media: { active: true, playing: true, title: 'Night Drive', artist: 'amazarashi', totalSec: 200, elapsedSec: 80, remainSec: 120, frac: 0.4, bcStep: 0 },
            },
        };
        r.render(baseModel, { enabled: true, widgetMedia: true, brakeIndicator: 'bar_num', iceChargeBar: true, hudLine3: 'brake' }, 10000);

        assert.strictEqual(r.lastSummary.iceChargeActive, true);
        assert.strictEqual(r.lastSummary.iceChargeLit, 8, '6.0 / 15.0 kW must light 8/20 left-to-right segments');
        assert.strictEqual(r.lastSummary.subText, '1780 RPM  +2.0 PSI', 'Line 2 RPM + Boost must stay 100% untouched');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'Now Playing media card must remain active on right wing');

        const brCv = r.layers.brake_rail.cv;
        // Leftmost segment (x=6, y=24) must be bright cyan (#38c7ff -> R=56, G=199, B=255), while rightmost (x=288, y=24) stays dim
        const leftOff = (24 * brCv.w + 6) * 4;
        const rightOff = (24 * brCv.w + 288) * 4;
        assert(brCv.d[leftOff + 1] > 180 && brCv.d[leftOff + 2] > 240 && brCv.d[leftOff + 3] === 255, 'Leftmost brake_rail segment must be lit cyan');
        assert(brCv.d[rightOff + 3] < 160, 'Rightmost brake_rail segment must stay dim at 8/20');

        // Top half (y=0..18): 'CHG +6.0 kW' text + bolt sits strictly on left (x < 160), leaving KOMBI4 'Power %' (x >= 195) 100% clear!
        let leftLabelPx = 0;
        let powerPctZonePx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) {
                    if (px < 165) leftLabelPx++;
                    if (px >= 195) powerPctZonePx++;
                }
            }
        }
        assert(leftLabelPx > 80, 'expected bolt + CHG +6.0 kW label in left half of brake_rail');
        assert.strictEqual(powerPctZonePx, 0, 'CHG label must stay 100% clear of stock Power % label on right');

        // HUD Line 3 ('brake') must also render cyan charge bar + '+6.0 kW'
        const hudCv = r.layers.hud_main.cv;
        let hudRow3Cyan = 0;
        for (let py = 74; py < 98; py++) {
            for (let px = 4; px < hudCv.w; px++) {
                const o = (py * hudCv.w + px) * 4;
                if (hudCv.d[o + 1] > 180 && hudCv.d[o + 2] > 240 && hudCv.d[o + 3] > 200) hudRow3Cyan++;
            }
        }
        assert(hudRow3Cyan > 60, 'HUD Line 3 brake slot must render cyan ICE charge bar & kW');

        // bar_only mode hides text above segments while keeping cyan segments lit
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_only', iceChargeBar: true }, 10200);
        let barOnlyTopPx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) barOnlyTopPx++;
            }
        }
        assert.strictEqual(barOnlyTopPx, 0, 'bar_only must omit CHG +kW text above segments');

        // Touching the brake yields in 0 ms to right-to-left Amber/Orange/Red friction brake!
        const brakedModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { pedalPct: 0, driverBraking: true, frictionG: 0.24, brakeBar: 18 }),
        });
        r.render(brakedModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: true }, 10250);
        assert.strictEqual(r.lastSummary.iceChargeActive, false, 'ICE charge bar must yield in 0ms when braking');
        assert(r.lastSummary.brakeLit >= 8, 'Friction brake segments must light immediately');
        assert(brCv.d[rightOff + 0] > 220 && brCv.d[rightOff + 3] === 255, 'Rightmost segment must immediately switch to amber/orange brake color');

        // Disabling iceChargeBar turns Option D off completely
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: false }, 11000);
        assert.strictEqual(r.lastSummary.iceChargeActive, false);
        assert.strictEqual(r.lastSummary.iceChargeLit, 0);
    });

    /* 26. Road-Test Feedback Fixes: Raw Telemetry (No Smoothing), Uniform HUD & Zero Headway Overlap, Right-to-Left HUD Brake, Bolt/+ Consistency, Cabin Temp & Bold/Tall Lane Arrows */
    await test('Road-test fixes: zero telemetry smoothing, uniform non-overlapping HUD, R->L HUD brake, bolt/+ power, IHKA cabin temp & bold tall lane arrows', () => {
        // 1. Zero smoothing: immediate step response for EV eff, fuel eff, injection flow, and ICE charging kW
        const et = new EfficiencyTracker();
        let res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, 1000);
        assert(Math.abs(res.evKmPerKwh - 6.0) < 0.01, 'instant EV eff must read 6.0 km/kWh on first moving sample');
        res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 24.0 }, 1200);
        assert(Math.abs(res.evKmPerKwh - 3.0) < 0.01, 'step change 12->24 kW must jump immediately to 3.0 km/kWh with zero smoothing');
        res = et.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.2 }, 1500);
        assert.strictEqual(res.evKmPerKwh, null, 'stopping at 0 mph must return null so UI displays --- mi/kWh');
        res = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.9 }, 1600);
        assert.strictEqual(res.fuelLPer100km, null, 'stopping at 0 mph in gas mode must return null so UI displays --- MPG');

        res = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30 }, 2000);
        const l100A = (4.30 / 64.37) * 100;
        assert(Math.abs(res.fuelLPer100km - l100A) < 0.05, 'instant fuel eff must match raw DME L/h immediately');
        res = et.update({ speedKmh: 64.37, rpm: 2400, engineOn: true, dmeFuelLh: 8.60 }, 2200);
        assert(Math.abs(res.fuelLPer100km - l100A * 2) < 0.05, 'step change in fuel rate must respond 100% immediately with zero lag');

        const iceSt = {};
        let c1 = computeIceBatteryCharge({ speedKmh: 90, rpm: 1800, engineOn: true, hvKw: -4.2, pedalPct: 20, torqueNm: 120 }, iceSt, 1000);
        assert(Math.abs(c1.chargeKw - 4.2) < 0.01);
        let c2 = computeIceBatteryCharge({ speedKmh: 90, rpm: 2100, engineOn: true, hvKw: -11.4, pedalPct: 35, torqueNm: 180 }, iceSt, 1200);
        assert(Math.abs(c2.chargeKw - 11.4) < 0.01, 'ICE charging kW must jump immediately from 4.2 to raw 11.4 kW (zero EMA lag), got ' + c2.chargeKw);

        // 2. Uniform HUD font/layout across nav & headway states + ZERO overlap with hud_headway
        const r = new OverlayRenderer({ allowPanel: true });
        const navRoad = {
            routeActive: true, guide: 'BMW', hasLanes: false, miniMapActive: false, wocHudShowing: false,
            show: { kind: 'turn', dir: 'RIGHT', dist: '0.4', unit: 'mi', exitBadge: '14B', road: 'I-280 North' },
        };
        const leadOn = { active: true, gapM: 32.0, headwaySec: 1.3, relSpeedKmh: -9.0, status: 'ok' };
        const makeHudModel = (withRoad, withLead, isEv, hvKw, frictionG, brakeBar) => ({
            units: unitsMod.US_PRESET,
            profile: isEv
                ? { vehicleType: 'phev', engineOn: false, mode: hvKw < -0.5 ? 'ev_regen' : 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null }
                : { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: isEv ? 0 : 2143, boostBar: 0.35, hvKw, soc: 45, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 22, torqueNm: 140,
                stage: 'D', program: 'D', gear: 7, frictionG: frictionG || 0, brakeBar: brakeBar || 0,
                leadVehicle: withLead ? leadOn : { active: false },
                hudNav: withRoad ? navRoad : { routeActive: false, show: null },
            },
        });
        const hudOpts = { enabled: true, hudNavMode: 'own_nav_minimap', hudHeadway: 'full', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' };

        r.render(makeHudModel(false, false, false, 0, 0, 0), hudOpts, 1000);
        const hudBufNoNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(false, true, false, 0, 0, 0), hudOpts, 1100);
        const hudBufNoNavWithLead = Buffer.from(r.layers.hud_main.cv.d);
        const hwRect = r.layers.hud_headway.rect;
        r.render(makeHudModel(true, false, false, 0, 0, 0), hudOpts, 1200);
        const hudBufNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(true, true, false, 0, 0, 0), hudOpts, 1300);
        const hudBufNavWithLead = Buffer.from(r.layers.hud_main.cv.d);

        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNoNavWithLead), 0, 'hud_main must stay pixel-identical when lead vehicle appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavNoLead), 0, 'hud_main must stay pixel-identical when hud_road appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavWithLead), 0, 'hud_main must stay pixel-identical with both hud_road and hud_headway');

        // Verify ZERO painted hud_main pixels fall inside hud_headway bounding box in world space!
        const hudRect = r.layers.hud_main.rect;
        let hwOverlapPx = 0;
        for (let py = 0; py < hudRect.h; py++) {
            const wy = hudRect.y + py;
            if (wy < hwRect.y || wy >= hwRect.y + hwRect.h) continue;
            for (let px = 0; px < hudRect.w; px++) {
                const wx = hudRect.x + px;
                if (wx < hwRect.x || wx >= hwRect.x + hwRect.w) continue;
                if (hudBufNavWithLead[(py * hudRect.w + px) * 4 + 3] > 0) hwOverlapPx++;
            }
        }
        assert.strictEqual(hwOverlapPx, 0, 'hud_main must have 0 pixels overlapping hud_headway, got ' + hwOverlapPx);

        // 3. HUD brake meter grows RIGHT-to-LEFT while HUD ICE charging grows LEFT-to-RIGHT
        r.render(makeHudModel(false, false, false, 0, 0.14, 12), hudOpts, 2000); // ~3/12 brake segments
        const hCv = r.layers.hud_main.cv;
        const leftSegX = 10;                  // i=0 (leftmost segment center)
        const rightSegX = 6 + 11 * 14 + 4;    // i=11 (rightmost segment center)
        const segMidY = 89;
        const leftOff = (segMidY * hCv.w + leftSegX) * 4;
        const rightOff = (segMidY * hCv.w + rightSegX) * 4;
        assert(hCv.d[rightOff] > 220 && hCv.d[rightOff + 3] === 255, 'HUD brake light pressure must light RIGHTMOST segment amber');
        assert(hCv.d[leftOff] < 80 && hCv.d[leftOff + 1] < 90, 'HUD brake light pressure must leave LEFTMOST segment dim (right-to-left growth)');

        r.render(makeHudModel(false, false, false, -5.0, 0, 0), hudOpts, 2200); // ~4/12 ICE charge segments
        assert(hCv.d[leftOff + 1] > 180 && hCv.d[leftOff + 2] > 240 && hCv.d[leftOff + 3] === 255, 'HUD ICE charge must light LEFTMOST segment cyan');
        assert(hCv.d[rightOff + 1] < 90 && hCv.d[rightOff + 2] < 130, 'HUD ICE charge must leave RIGHTMOST segment dim (left-to-right growth)');

        // 4. Consumption has NO '+' sign; Charging/Regen consistently shows bolt + '+' everywhere
        assert.strictEqual(unitsMod.formatPowerKw(12.4).text, '12.4 kW');
        assert.strictEqual(unitsMod.formatPowerKw(12.4).charging, false);
        assert.strictEqual(unitsMod.formatPowerKw(0.0).text, '0.0 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).text, '+18.5 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).charging, true);

        r.render(makeHudModel(false, false, true, 12.4, 0, 0), hudOpts, 2400);
        assert.strictEqual(r.lastSummary.subText, '12.4 kW');
        assert.strictEqual(r.lastSummary.subBolt, false);

        r.render(makeHudModel(false, false, true, -18.5, 0, 0), hudOpts, 2600);
        assert.strictEqual(r.lastSummary.subText, '+18.5 kW');
        assert.strictEqual(r.lastSummary.subBolt, true);
        // Verify cyan bolt pixels exist left of '+18.5 kW' on HUD Line 2 (x=6..14, y=60..72)
        let hudRegenBoltPx = 0;
        for (let py = 60; py <= 72; py++) {
            for (let px = 6; px <= 14; px++) {
                const o = (py * hCv.w + px) * 4;
                if (hCv.d[o + 1] > 180 && hCv.d[o + 2] > 240 && hCv.d[o + 3] === 255) hudRegenBoltPx++;
            }
        }
        assert(hudRegenBoltPx >= 20, 'EV regen on HUD Line 2 must draw cyan lightning bolt before +18.5 kW, got ' + hudRegenBoltPx);

        // 5. Bold, full-height HUD lane guidance arrows (turning height matches straight; straight stem >= 7px wide)
        const { drawHudNav, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require('./kit/canvas');
        const laneCv = new Canvas(NW, NH);
        drawHudNav(laneCv, {
            kind: 'turn', dir: 'RIGHT', dist: '500', unit: 'ft', road: '',
            lanes: {
                lanes: [
                    { follows: ['LEFT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON', 'RIGHT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                markers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
                rec: 3,
            },
        }, { hideRoad: true });
        // 4 lanes * 40px = 160px centered in 264px -> x = 52..212 (Lane 0: 52..92, Lane 1: 92..132, Lane 3: 172..212), cy = 194 (y = 169..219)
        const spanY = (x0, x1) => {
            let lo = 999, hi = -1;
            for (let y = 166; y <= 220; y++) {
                for (let x = x0; x <= x1; x++) {
                    const o = (y * NW + x) * 4;
                    if (laneCv.d[o] > 200 && laneCv.d[o + 1] > 200 && laneCv.d[o + 2] > 200 && laneCv.d[o + 3] > 200) {
                        if (y < lo) lo = y;
                        if (y > hi) hi = y;
                    }
                }
            }
            return hi - lo + 1;
        };
        const leftTurnH = spanY(56, 88);
        const straightH = spanY(96, 128);
        const rightTurnH = spanY(176, 208);
        assert(leftTurnH >= 36 && rightTurnH >= 36,
            'Turning lane arrows must be tall (>=36px, not stubby 14px), got left=' + leftTurnH + ', right=' + rightTurnH + ', straight=' + straightH);

        // Straight arrow stem thickness at y = 204 (mid-stem well below arrowhead) in Lane 1 (x = 96..128)
        let stemWidthPx = 0;
        for (let x = 96; x <= 128; x++) {
            const o = (204 * NW + x) * 4;
            if (laneCv.d[o] > 200 && laneCv.d[o + 3] > 200) stemWidthPx++;
        }
        assert(stemWidthPx >= 7, 'Straight lane arrow stem must be bold (>=7px wide), got ' + stemWidthPx + 'px');
    });

    /* 27. Stopped '---' Efficiency, KombiIF Trip km->mi Fix, Media Wing Calibration (+22px & Middle-Right Curve), and Cluster Below-Speed Per-Line Off */
    await test('Stopped --- MPG/mi/kWh, KombiIF trip km decoding, calibrated media backdrop & per-line belowSpeed Off toggles', async () => {
        // 1. Stopped at red light: '--- MPG' (Gas) and '--- mi/kWh' (EV)
        assert.strictEqual(unitsMod.formatEvEff(null, unitsMod.US_PRESET).value, '---');
        assert.strictEqual(unitsMod.formatFuelEff(null, false, unitsMod.US_PRESET).value, '---');

        const et = new EfficiencyTracker();
        assert(Math.abs(et.update({ speedKmh: 60, rpm: 1800, engineOn: true, dmeFuelLh: 5.0, bcFuelLPer100km: 8.5 }, 1000).fuelLPer100km - 8.333) < 0.05);
        const gasStopped = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.8, bcFuelLPer100km: 8.5 }, 1500);
        assert.strictEqual(gasStopped.fuelLPer100km, null, 'stopped gas engine must NOT fall back to bcFuelLPer100km');
        assert.strictEqual(gasStopped.isDfco, false);

        // 2. KombiIF.statusBordcomputerTravelData.wayPassed is ALWAYS in km (never double-scaled on US cars!)
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const watchHandlers = {};
        const fakeSigs = {
            watch(iface, inst, handlers) {
                watchHandlers[iface] = handlers;
                return Promise.resolve({ shutdown() {} });
            },
        };
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', unitSystem: 'us' }, get(k) { return this.values[k]; } },
            signals: fakeSigs,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-trip-test-' + process.pid), edriveSharedPath: '' });
        hub.start();
        await new Promise((res) => setTimeout(res, 20));
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({
            wayPassed: 100, rideDurationHours: 1, rideDurationMinutes: 25,
        });
        const snapTrip = hub.snapshot(Date.now());
        assert.strictEqual(snapTrip.tripDistKm, 100, 'wayPassed=100 must stay 100 km (62.1 mi), never 160.9 km on US cars');
        assert.strictEqual(snapTrip.rawWayPassed, 100);
        assert.strictEqual(snapTrip.tripMinutes, 85);
        hub.stop();

        // 3. Media wing backdrop calibration (top inset y>=91, bottom inset y<=599, middle-right reaches x=1768 at y=358)
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 210) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 274 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert.strictEqual(alphaAt(1300, 90), 0, 'top edge must stay inset cleanly below y=90');
        assert.strictEqual(alphaAt(1520, 600), 0, 'bottom edge must stay inset cleanly above y=600');
        assert(alphaAt(1766, 358) > 35, 'middle-right backdrop must reach cyan arc around x=1766 at y=358, got alpha=' + alphaAt(1766, 358));
        assert(alphaAt(1768, 358) > 10, 'middle-right backdrop AA edge must reach x=1768 at y=358, got alpha=' + alphaAt(1768, 358));
        const bgNoVig = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 274, noVignette: true });
        const alphaNoVig = (wx, wy) => bgNoVig[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert.strictEqual(alphaNoVig(1520, 358), 0, 'tightened inner elbow must exclude x=1520 at y=358');
        assert(alphaNoVig(1545, 358) > 60, 'tightened inner elbow must fill x=1545 at y=358, got alpha=' + alphaNoVig(1545, 358));
        assert.strictEqual(alphaNoVig(1595, 599), 0, 'tightened lower-right outer edge must exclude x=1595 at y=599');
        assert(alphaNoVig(1300, 102) > 60, 'calibrated pan-handle must fill (1300, 102), got alpha=' + alphaNoVig(1300, 102));
        assert.strictEqual(alphaNoVig(1300, 118), 0, 'calibrated pan-handle underside must exclude (1300, 118)');

        // 4. Cluster below_speed & map_speed per-line Off settings
        const r = new OverlayRenderer({ allowPanel: true });
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 12.4, soc: 68, soc12: 88, stage: 'D', program: 'D', gear: 5, frictionG: 0 },
        };
        const countBandPx = (cv, y0, y1) => {
            let n = 0;
            for (let y = y0; y < y1; y++) {
                for (let x = 0; x < cv.w; x++) if (cv.d[(y * cv.w + x) * 4 + 3] > 180) n++;
            }
            return n;
        };

        // Line 1 ON, Line 2 OFF -> top band painted, bottom band empty
        r.render(m, { enabled: true, belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5000);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 4, 52) > 200, 'Line 1 ON must paint top band');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 55, 84), 0, 'Line 2 OFF must leave bottom band completely empty');

        // Line 1 OFF, Line 2 ON -> Line 2 shifts cleanly up to y=44
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'power', gearDisplay: 'next_to_d' }, 5100);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 20, 52) > 100, 'Line 1 OFF + Line 2 ON must draw power line cleanly up at y=44');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 56, 84), 0, 'bottom band must stay clean when Line 2 shifts up');

        // BOTH OFF -> below_speed hidden completely (and HUD stays visible!)
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'next_to_d', hudLine1: 'efficiency_gear' }, 5200);
        assert.strictEqual(r.layers.below_speed.visible, false, 'both lines OFF must hide below_speed layer completely');
        assert.strictEqual(r.lastSummary.showBelowSpeed, false);
        assert.strictEqual(r.layers.hud_main.visible, true, 'disabling cluster below_speed must not hide HUD');

        // Also hides map_speed in legacy 0x202 conflict fallback mode
        const tmpConf27 = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-conf27-'));
        fs.writeFileSync(path.join(tmpConf27, 'cluster-render.local.conf'), 'panel_slot = 0x202\n');
        const tmpWaze = path.join(os.tmpdir(), 'cm-waze-test27-' + process.pid + '.json');
        fs.writeFileSync(tmpWaze, JSON.stringify({ state: 'showing', target: 'map' }));
        const rMap = new OverlayRenderer({ allowPanel: false, confDir: tmpConf27, wazeStatusPath: tmpWaze });
        rMap.render(m, { enabled: true, belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power', gearDisplay: 'next_to_d' }, 5300);
        assert.strictEqual(rMap.layers.map_speed.visible, true);
        rMap.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5350);
        assert.strictEqual(rMap.layers.map_speed.visible, false, 'both lines OFF must also hide map_speed in 0x202 fallback mode');
        fs.unlinkSync(tmpWaze);
        fs.rmSync(tmpConf27, { recursive: true, force: true });
    });

    /* 28. Cockpit+ 5AU-Pocket iOS Turn Card, Bottom ETA Pill, Frameless Speed, HUD Lanes Kept & Locked Right Wing */
    await test('Cockpit+ 5AU-pocket iOS turn card (<=350m trigger + clearance), bottom ETA pill, HUD lanes kept & locked right_widget', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plus-ui-'));
        const layoutPath = path.join(tmpDir, 'cockpit_layout.json');
        const crFile = path.join(tmpDir, 'cr_status.txt');
        const wazeFile = path.join(tmpDir, 'waze_status.json');
        fs.writeFileSync(crFile, '');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));

        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        // 1. Active CarPlay route with standalone 5AU lanes + waypoints (even BEFORE any maneuver arrives!)
        nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        nt.feedField('phone', 'currentLaneGuiding', {
            rows: [{
                lanes: [
                    { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                    { directionToFollow: 'STRAIGHT_ON', otherDirections: ['RIGHT'], isHighlighted: true, additionalLaneInfo: 'NONE' },
                    { directionToFollow: 'NONE', otherDirections: ['RIGHT'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                ],
                laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'SOLID'],
                recommendedCarPositionLaneIndex: 1,
            }],
        }, 1050);
        nt.feedField('phone', 'waypoints', [{
            estimatedArrivalTime: { time: { hour: 14, minute: 38 } },
            travelTime: 720,
            formattedDistance: { rawDistance: 4200 },
        }], 1100);

        const wallNow = Date.UTC(2026, 10, 25, 6, 26, 0);
        let hn = nt.snapshot(wallNow, 1150, 480);
        assert.strictEqual(hn.routeActive, true);
        assert.strictEqual(hn.show, null);
        assert.strictEqual(hn.hasLanes, true);
        assert.strictEqual(hn.eta && hn.eta.text, '14:38');
        assert.strictEqual(hn.eta && hn.eta.remainSec, 720);
        assert.strictEqual(hn.eta && hn.eta.remainMeters, 4200);

        const r = new OverlayRenderer({ allowPanel: true, layoutPath, crStatusPath: crFile, wazeStatusPath: wazeFile });
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 1850, stage: 'D', program: 'D', gear: 6,
                media: { active: true, title: 'Midnight City', artist: 'M83', cover: null, playing: true, page: 'media', bcStep: 0 },
                hudNav: hn,
            },
        };
        const settings = { enabled: true, hudNavMode: 'own_nav_minimap', turnCardTriggerM: '350', clusterSpeedOverlay: 'on' };
        r.render(model, settings, 1200);

        // Verify cluster lane_guidance is removed (stock OEM cluster lanes used) while ETA pill & speed work cleanly
        assert.strictEqual(r.layers.lane_guidance, undefined, 'cluster lane_guidance must not be created');
        assert.strictEqual(r.layers.eta_pill.visible, true);
        assert.strictEqual(r.layers.eta_pill.rect.x, 760);
        assert.strictEqual(r.layers.eta_pill.rect.y, 628);
        assert(!r.layers.guidance_turn_card || !r.layers.guidance_turn_card.visible, 'turn card must wait until within trigger distance');
        assert.strictEqual(r.layers.speed.visible, true);
        assert.strictEqual(r.layers.speed.rect.x, 334);
        assert.strictEqual(r.layers.speed.cv.d[3], 0, 'frameless digital speed corners must remain transparent');

        // Verify scalable speed / turn card / ETA pill + sporty italic speed + turnCardAlign & turnCardTextOffsetX
        const sportRes = Object.assign({}, settings, {
            speedScale: 'large', speedFontStyle: 'sport_italic',
            turnCardScale: 'large', turnCardAlign: 'auto_fit', turnCardTextOffsetX: 20, turnCardTriggerM: 'always',
            etaPillScale: 'large',
        });
        r.render(model, sportRes, 1300);
        assert(r.layers.speed.rect.w > SPEED_BASE.w, 'speedScale=large must enlarge speed canvas');
        assert(r.layers.eta_pill.rect.w > ETA_PILL_BASE.w, 'etaPillScale=large must enlarge ETA capsule');
        r.render(model, settings, 1400);

        const countOpaque = (cv) => {
            let n = 0;
            for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 140) n++;
            return n;
        };
        assert(countOpaque(r.layers.eta_pill.cv) > 200, 'eta_pill must render CJK arrival ETA');
        assert(countOpaque(r.layers.speed.cv) > 150, 'speed overlay must render digits');

        // 2. Feed maneuver at 600m -> still > 350m threshold -> turn card stays hidden; HUD lanes + nav still render cleanly!
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { distance: '600', unit: 'METER' }, description: { elements: [{ text: '\u4e2d\u5c71\u4e1c\u4e00\u8def' }] } } }] }],
        }, 1500, 1480);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '600', unit: 'METER' } }, 1500);
        model.telemetry.hudNav = nt.snapshot(wallNow + 300, 1550, 480);
        assert.strictEqual(model.telemetry.hudNav.guide, 'CAR_PLAY');
        assert.strictEqual(model.telemetry.hudNav.show.dir, 'LEFT');
        assert.strictEqual(model.telemetry.hudNav.show.road, '\u4e2d\u5c71\u4e1c\u4e00\u8def');
        r.render(model, settings, 1550);
        assert(!r.layers.guidance_turn_card || !r.layers.guidance_turn_card.visible, 'turn card at 600m must not appear before 350m trigger');
        assert.strictEqual(r.layers.hud_nav.visible, true, 'HUD vector nav & lanes must stay active');

        // 3. Distance drops to 220m <= 350m -> iOS turn card triggers cleanly in 5AU top-center pocket (760, 18)!
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '220', unit: 'METER' } }, 2000);
        model.telemetry.hudNav = nt.snapshot(wallNow + 800, 2050, 480);
        r.render(model, settings, 2050);
        assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must trigger at 220m <= 350m');
        const tc = r.layers.guidance_turn_card;
        const rw = r.layers.right_widget;
        assert.strictEqual(tc.rect.x, 760);
        assert.strictEqual(tc.rect.y, 18);
        assert.strictEqual(tc.rect.w, 400);
        assert.strictEqual(tc.rect.h, 96);
        assert(tc.rect.x > 722 && (tc.rect.x + tc.rect.w) < 1198, '5AU turn card must sit cleanly between left ring (<=722) and right redline (>=1198)');
        assert(tc.rect.x + tc.rect.w + 80 <= rw.rect.x, 'turn card must leave >=80px gap left of right_widget (x=1244)');
        assert(countOpaque(tc.cv) > 300, 'turn card must draw vector arrow + distance + CJK street name');
        // Verify real maneuver arrow + live distance ('220 m') rendered rather than fallback dot/'--'
        let brightTextPx = 0;
        for (let py = 20; py < 62; py++) {
            for (let px = 104; px < 260; px++) {
                const o = (py * tc.cv.w + px) * 4;
                if (tc.cv.d[o + 3] > 200 && tc.cv.d[o] > 180) brightTextPx++;
            }
        }
        assert(brightTextPx > 120, 'turn card must render bright distance digits (not "--"), got px=' + brightTextPx);

        // 4. Hysteresis (2.5s hold) and clean hide on route cancel (never stuck on '--:--'!)
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '520', unit: 'METER' } }, 2400);
        model.telemetry.hudNav = nt.snapshot(wallNow + 1200, 2450, 480);
        r.render(model, settings, 2450);
        assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must hold inside 2.5s dismiss hysteresis');

        nt.feedField('carplay', 'projectedGuidanceActive', false, 6000);
        nt.feedField('guidance', 'guidanceState', 'INACTIVE', 6000);
        model.telemetry.hudNav = nt.snapshot(wallNow + 4800, 6050, 480);
        assert.strictEqual(model.telemetry.hudNav.routeActive, false);
        assert.strictEqual(model.telemetry.hudNav.eta, null);
        r.render(model, settings, 6050);
        assert.strictEqual(r.layers.guidance_turn_card.visible, false, 'turn card must hide immediately on route end');
        assert.strictEqual(r.layers.eta_pill.visible, false, 'eta_pill must hide immediately on route end');

        // 5. Adjustable layout config moves custom widgets while locking right_widget and protecting GEAR_WIN (>=1461)
        nt.feedField('carplay', 'projectedGuidanceActive', true, 7000);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '150', unit: 'METER' } }, 7000);
        nt.feedField('phone', 'currentLaneGuiding', {
            rows: [{
                lanes: [{ directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' }],
                laneMarkers: ['SOLID', 'SOLID'],
            }],
        }, 7000);
        nt.feedField('phone', 'waypoints', [{ travelTime: 300, formattedDistance: { rawDistance: 1500 } }], 7000);
        fs.writeFileSync(layoutPath, JSON.stringify({
            widgets: {
                right_widget: { x: 100, y: 100, w: 200, h: 200 },
                guidance_turn_card: { x: 730, y: 140 },
                eta_pill: { x: 745, y: 632 },
                speed: { x: 380, y: 315 },
                gear_d: { x: 1200, y: 650 },
            },
        }));
        model.telemetry.hudNav = nt.snapshot(wallNow + 6000, 7050, 480);
        r.render(model, Object.assign({}, settings, { gearDisplay: 'next_to_d' }), 8200);
        assert.strictEqual(r.layers.right_widget.rect.x, RIGHT_WIDGET_BASE.x, 'right_widget MUST stay locked against layout overrides');
        assert.strictEqual(r.layers.right_widget.rect.y, RIGHT_WIDGET_BASE.y);
        assert.strictEqual(r.layers.right_widget.rect.w, RIGHT_WIDGET_BASE.w);
        assert.strictEqual(r.layers.guidance_turn_card.rect.x, 730);
        assert.strictEqual(r.layers.guidance_turn_card.rect.y, 140);
        assert.strictEqual(r.layers.eta_pill.rect.x, 745);
        assert.strictEqual(r.layers.speed.rect.x, 380);
        assert.strictEqual(r.layers.gear_d.rect.x, 1461, 'gear_d custom override must never breach KOMBI4 GEAR_WIN x>=1461 floor');

        // 6. clusterSpeedOverlay=false disables frameless speed overlay cleanly
        r.render(model, Object.assign({}, settings, { clusterSpeedOverlay: false }), 8300);
        assert.strictEqual(r.layers.speed.visible, false);

        nt.stop();
        r.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 29. Cockpit+ Manifest, Genuine WOC Icon, and MGU Store Repo Integrity */
    await test('Cockpit+ app.json, mgu-repo.json, package.json, icon.png & build_catalog.js offline validation', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        assert.strictEqual(appSpec.id, 'id7_cockpit_plus');
        assert.strictEqual(appSpec.title, 'Cockpit+');
        assert.strictEqual(appSpec.loggingId, 'OA7C');
        assert.strictEqual(appSpec.requires && appSpec.requires['cluster-render'], '2.9.12');
        assert.strictEqual(appSpec.requires && appSpec.requires['waze-on-cluster'], '2.9.9');
        assert.strictEqual(appSpec.requires && appSpec.requires['cockpit-fullview'], '1.1.0');
        assert(!appSpec.npmFiles, 'jpeg_decoder.js must be bundled directly without npmFiles');
        assert(fs.existsSync(path.join(APP_DIR, 'jpeg_decoder.js')));

        const iconBuf = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        assert.strictEqual(iconBuf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png must be valid PNG');

        const mguRepo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
        assert.strictEqual(mguRepo.schema, 1);
        assert(Array.isArray(mguRepo.components) && mguRepo.components.length === 2);
        const repoTool = mguRepo.components.find((c) => c.id === 'cockpit-fullview');
        const repoApp = mguRepo.components.find((c) => c.id === 'id7_cockpit_plus');
        assert(repoTool && repoTool.kind === 'tool' && fs.existsSync(path.join(ROOT, repoTool.path, 'component.json')));
        assert(repoApp && repoApp.version === appSpec.version);
        assert(fs.existsSync(path.join(ROOT, repoApp.icon)));
        assert(fs.existsSync(path.join(ROOT, repoApp.build.python)));

        const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(pkgJson.name, 'idrive7-cockpit-plus');
        assert.strictEqual(pkgJson.version, appSpec.version);

        // Verify DestinationInfo decoder handles BMW minute/hour & meter formatting safely
        const dInfo = decodeDestinationInfo({
            arrivalTime: { hour: 9, minute: 5 },
            distanceToDestination: { distance: '12.4', unit: 'KM' },
            timeToDestination: 2100,
        });
        assert(dInfo && dInfo.hour === 9 && dInfo.min === 5 && dInfo.remainMeters === 12400 && dInfo.remainSec === 2100);

        // Verify release/build_catalog.js matches build.py's dist/<id>/source + package/*.tgz layout
        const { execFileSync } = require('child_process');
        const { verifyPackage } = require(path.join(ROOT, 'release', 'build_catalog'));
        const mockBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-pkg-test-'));
        const mockStage = path.join(mockBase, appSpec.id);
        const mockSrc = path.join(mockStage, 'source');
        fs.mkdirSync(path.join(mockSrc, 'javascript'), { recursive: true });
        fs.writeFileSync(path.join(mockSrc, 'package.json'), JSON.stringify({
            name: appSpec.id,
            version: appSpec.version,
            private: false,
            main: 'javascript/app.js',
            oapAppSettings: { someipManifest: 'manifest.json' },
        }));
        fs.writeFileSync(path.join(mockSrc, 'manifest.json'), '{}');
        fs.writeFileSync(path.join(mockSrc, 'javascript', 'app.js'), "'use strict';\n");
        const mockTgz = path.join(mockBase, appSpec.id + '@' + appSpec.version + '.tgz');
        const pkgLink = path.join(mockBase, 'package');
        fs.renameSync(mockSrc, pkgLink);
        const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
        execFileSync(tarCmd, ['-czf', mockTgz, '-C', mockBase, 'package']);
        fs.renameSync(pkgLink, mockSrc);
        const vRes = verifyPackage(mockStage, mockTgz, appSpec);
        assert(vRes && vRes.size > 0 && vRes.entryCount >= 3);
        fs.rmSync(mockBase, { recursive: true, force: true });
    });

    /* 30. FullView Host, Native 0x100 Unhost, and Shader-Level Alpha Cutout Contract */
    await test('FullView host uses native video-shader mask_mode cutout (zero blackening effects), auto-hides double speed, and falls back without host_mask', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fullview-shader-mask-test-'));
        const confDir = path.join(tmpDir, 'conf');
        fs.mkdirSync(confDir);
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));

        function makeMockCR(helloCaps) {
            const ops = [];
            let serverSock = null;
            class MockCR extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    const serverEnd = new EventEmitter();
                    serverSock = serverEnd;
                    let buf = Buffer.alloc(0);
                    const sendEv = (obj) => {
                        const ev = Buffer.from(JSON.stringify(obj), 'utf8');
                        const msg = Buffer.alloc(5 + ev.length);
                        msg.writeUInt32LE(ev.length + 1, 0);
                        msg[4] = 0x4a;
                        ev.copy(msg, 5);
                        setImmediate(() => clientEnd.emit('data', msg));
                    };
                    serverEnd.on('data', (chunk) => {
                        buf = Buffer.concat([buf, chunk]);
                        while (buf.length >= 5) {
                            const len = buf.readUInt32LE(0);
                            if (buf.length < 4 + len) break;
                            const type = buf[4];
                            const body = buf.slice(5, 4 + len);
                            buf = buf.slice(4 + len);
                            if (type === 0x4a) {
                                const m = JSON.parse(body.toString('utf8'));
                                ops.push(m);
                                if (m.op === 'hello') {
                                    sendEv(Object.assign({
                                        ev: 'hello',
                                        backend: 'id7',
                                        targets: 'map:1632x720,panel:1920x720,hud:800x480',
                                        proto: 1,
                                    }, helloCaps));
                                } else if (m.op === 'host') {
                                    sendEv({ ev: 'hosting', target: m.target, into: m.into, state: 'live', reason: '' });
                                    sendEv({ ev: 'host', target: m.target, into: m.into, shown: 1, x: m.x, y: m.y, w: m.w, h: m.h });
                                } else if (m.op === 'unhost') {
                                    sendEv({ ev: 'host', target: m.target, into: '', shown: 0 });
                                }
                            }
                        }
                    });
                    clientEnd.write = (b) => { setImmediate(() => serverEnd.emit('data', Buffer.from(b))); return true; };
                    clientEnd.destroy = () => {
                        setImmediate(() => {
                            clientEnd.emit('close');
                            serverEnd.emit('close');
                        });
                    };
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    setImmediate(() => {
                        this.connected = true;
                        this._send({ op: 'hello', app: this.app, proto: 1 });
                    });
                }
            }
            return { MockCR, ops, closeServer: () => { if (serverSock) serverSock.removeAllListeners(); } };
        }

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'cruise', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4, isDfco: false },
            telemetry: { speedKmh: 62, rpm: 1650, stage: 'D', program: 'D', gear: 5, navRouteActive: false, navHasLanes: false },
        };

        // 1. Modern cluster-render 2.9.1+ (host_layers: 1, host_mask: 1)
        const env1 = makeMockCR({ host_layers: 1, host_mask: 1, render_state: 1 });
        const crStatFile = path.join(tmpDir, 'cr-status.txt');
        fs.writeFileSync(crStatFile, '');
        const r1 = new OverlayRenderer({ ClusterRender: env1.MockCR, confDir, crStatusPath: crStatFile, wazeStatusPath: wazeFile, allowPanel: true });
        r1.connect();
        await wait(50);

        // 1a. Default fullview_dials -> hosts 1632x540 (y=76..616) with mask_mode=1, mask_feather=52, ZERO effect layers, speed ON (auto)
        r1.render(model, { enabled: true }, 1000);
        await wait(50);

        const hostOps1 = env1.ops.filter((o) => o.op === 'host');
        assert(hostOps1.length >= 1, 'fullview_dials must host map on panel');
        const lastHost1 = hostOps1[hostOps1.length - 1];
        assert.deepStrictEqual({ into: lastHost1.into, x: lastHost1.x, y: lastHost1.y, w: lastHost1.w, h: lastHost1.h, mask_mode: lastHost1.mask_mode, mask_feather: lastHost1.mask_feather }, {
            into: 'panel', x: 144, y: 76, w: 1632, h: 540, mask_mode: 1, mask_feather: 52,
        });
        assert.strictEqual(env1.ops.some((o) => o.op === 'layer' && o.kind === 'effect'), false, 'must NEVER create separate effect mask layer');
        assert.strictEqual(r1.lastSummary.bezelMaskMode, 'dials');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, true, 'speed overlay auto-enables in calibrated fullview_dials mode');

        // 1b. Legacy fullview normalizes to fullview_dials (mask_mode = 1, feather tight = 36)
        r1.render(model, { enabled: true, mapHostMode: 'fullview', mapBezelFeather: 'tight' }, 1600);
        await wait(50);
        const hostOps2 = env1.ops.filter((o) => o.op === 'host');
        const lastHost2 = hostOps2[hostOps2.length - 1];
        assert.strictEqual(lastHost2.mask_mode, 1);
        assert.strictEqual(lastHost2.mask_feather, 36);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'fullview_dials');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, true);

        // 1c. Feather wide = 84
        r1.render(model, { enabled: true, mapHostMode: 'fullview_dials', mapBezelFeather: 'wide' }, 1900);
        await wait(50);
        const hostOps3 = env1.ops.filter((o) => o.op === 'host');
        const lastHost3 = hostOps3[hostOps3.length - 1];
        assert.strictEqual(lastHost3.mask_mode, 1);
        assert.strictEqual(lastHost3.mask_feather, 84);

        // 1c2. Custom feather width ('custom' + mapBezelFeatherCustomPx = 44 -> sends mask_feather: 44)
        r1.render(model, { enabled: true, mapHostMode: 'fullview_dials', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 44 }, 2000);
        await wait(50);
        const hostCustom = env1.ops.filter((o) => o.op === 'host').pop();
        assert.strictEqual(hostCustom.mask_mode, 1);
        assert.strictEqual(hostCustom.mask_feather, 44);
        assert.strictEqual(r1.lastSummary.mapFeatherPx, 44);

        // 1d. Center Small Map ('center_panel' / legacy 'center'):
        // Unhosts map back to native BMW 0x100 slot (preserving OEM cutout + OEM speed box) while keeping
        // 0x203 overlay active for self-drawn right_widget BC cards, turn card, ETA pill, and outer vitals!
        for (const cMode of ['center_panel', 'center']) {
            const unhostsBefore = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
            r1.render(model, { enabled: true, mapHostMode: cMode, mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 52 }, 2200);
            await wait(30);
            assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
            assert.strictEqual(r1.lastSummary.panelAllowed, true);
            assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
            assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
            assert.strictEqual(r1.lastSummary.showClusterSpeed, false, 'center_panel uses native OEM speed under default auto');
            assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off', 'center_panel keeps Cockpit+ right_widget active');
            if (cMode === 'center_panel') {
                assert(env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length > unhostsBefore, 'center_panel must unhost map to OEM 0x100');
            }
        }
        const standbyModel = Object.assign({}, model, {
            telemetry: { speedKmh: 0, rpm: 0, stage: null, program: 'D', gear: 0, navRouteActive: true, navHasLanes: false },
        });
        r1.render(standbyModel, { enabled: true, mapHostMode: 'center_panel', mapBezelFeather: 'standard' }, 2500);
        await wait(40);
        assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
        assert.strictEqual(r1.lastSummary.panelAllowed, true);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
        assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off');

        // Engine restarts -> stays in native 0x100 + 0x203 widgets cleanly without forced redrawn speed
        const drivingModel = Object.assign({}, model, {
            telemetry: { speedKmh: 0, rpm: 850, stage: 'D', program: 'D', gear: 1, navRouteActive: true, navHasLanes: false },
        });
        r1.render(drivingModel, { enabled: true, mapHostMode: 'center_panel' }, 2700);
        await wait(40);
        assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
        assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off');

        // 1e. Pure Stock Mode ('native' / legacy 'off') releases panel 0x203 and unhosts to native 0x100
        // in BOTH driving and engine-off so BMW KOMBI4 displays genuine stock map + stock 0x200 BC card while HUD stays active!
        for (const mMode of ['native', 'off']) {
            for (const testMod of [drivingModel, standbyModel]) {
                const unhostsBefore = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
                r1.render(testMod, { enabled: true, mapHostMode: mMode, clusterSpeedOverlay: 'on' }, 3100);
                await wait(30);
                assert.strictEqual(r1.lastSummary.isPureNativeMode, true);
                assert.strictEqual(r1.lastSummary.nativePanelReleased, true, 'pure stock mode must release panel 0x203');
                assert.strictEqual(r1.lastSummary.panelAllowed, false);
                assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
                assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
                assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
                assert.strictEqual(r1.lastSummary.rightWidgetPage, 'off');
                assert.strictEqual(r1.lastSummary.showHud, true, 'HUD stays active in pure stock mode');
                Object.keys(r1.layers).forEach((lname) => {
                    if (r1.layers[lname].target === 'panel') {
                        assert.strictEqual(r1.layers[lname].visible, false, 'panel layer ' + lname + ' must hide in pure stock mode');
                    }
                });
                const unhostsAfter = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
                assert(unhostsAfter >= 1, 'unhost("map") must run in pure stock mode (' + unhostsBefore + ' -> ' + unhostsAfter + ')');
            }
        }

        // Disabling Cockpit+ unhosts back to native 0x100
        r1.render(drivingModel, { enabled: false, mapHostMode: 'native' }, 3900);
        await wait(30);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert(env1.ops.some((o) => o.op === 'unhost' && o.target === 'map'), 'disabling must call unhost("map")');

        r1.close();
        env1.closeServer();

        // 2. Older cluster-render <= 2.9.0 without host_mask: fullview_dials safely falls back to native 0x100
        const env2 = makeMockCR({ host_layers: 1, host_mask: 0, render_state: 1 });
        const r2 = new OverlayRenderer({ ClusterRender: env2.MockCR, confDir, wazeStatusPath: wazeFile, allowPanel: true });
        r2.connect();
        await wait(50);
        r2.render(model, { enabled: true, mapHostMode: 'fullview_dials' }, 3000);
        await wait(50);
        assert.strictEqual(r2.lastSummary.hostModeActive, 'native', 'missing host_mask must safely fall back from fullview_dials to native');
        assert.strictEqual(env2.ops.some((o) => o.op === 'layer' && o.kind === 'effect'), false);
        assert.strictEqual(env2.ops.some((o) => o.op === 'host'), false, 'fallback must not host over dials');
        assert(env2.ops.some((o) => o.op === 'unhost' && o.target === 'map'));
        r2.close();
        env2.closeServer();

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 31. Auto Vehicle Detection (BEV / PHEV / ICE) + Adaptive M-Cluster Anti-Blackbox + Independent gearNudgeX */
    await test('Auto BEV/PHEV/ICE detection & adaptive MDrive anti-blackbox protect GEAR_WIN across variants', () => {
        const vp = new VehicleProfile();
        // BEV detection: zero ICE combustion, valid HV SoC, explicit frangeKm === 0 (no wait needed) or 3s sustained BEV telemetry
        const bevProf = vp.evaluate({ rpm: 0, hvSocPct: 82, erangeKm: 340, frangeKm: 0, speedKmh: 45 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(bevProf.vehicleType, 'bev', 'Zero fuel range + HV SoC must auto-detect BEV');

        const vpIce = new VehicleProfile();
        const iceProf = vpIce.evaluate({ rpm: 1400, oilTempC: 92, coolantTempC: 90, frangeKm: 410, speedKmh: 60 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(iceProf.vehicleType, 'ice');

        const vpPhev = new VehicleProfile();
        const phevProf = vpPhev.evaluate({ rpm: 1400, hvSocPct: 55, erangeKm: 32, frangeKm: 380, speedKmh: 60 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(phevProf.vehicleType, 'phev');

        const r = new OverlayRenderer({ allowPanel: true });
        const phevUsModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, soc: 68, hvSocPct: 68, soc12: 86, cabinTempC: 22.0,
                oilTempC: 55, coolantTempC: 72, stage: 'D', program: 'D', gear: 5, frictionG: 0.12,
                hudNav: { routeActive: true, eta: { text: '14:20', remainSec: 600, remainMeters: 5400 } },
            },
        };

        // 1. Standard non-M ICE/PHEV with gearDisplay=next_to_d keeps [1461..1464] clamp; gearNudgeX=40 shifts past 1490
        r.render(phevUsModel, { enabled: true, gearDisplay: 'next_to_d', gearNudgeX: 0 }, 1000);
        assert.strictEqual(r.layers.gear_d.visible, true);
        assert.strictEqual(r.layers.gear_d.rect.x, 1461);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1488);

        r.render(phevUsModel, { enabled: true, gearDisplay: 'next_to_d', gearNudgeX: 40 }, 1100);
        assert.strictEqual(r.layers.gear_d.visible, true);
        assert.strictEqual(r.layers.gear_d.rect.x, 1501);

        // 1b. below_speed gear mode supports free X/Y nudging via independent gear_badge layer
        r.render(phevUsModel, { enabled: true, gearDisplay: 'below_speed', gearNudgeX: 50, gearNudgeY: -40 }, 1150);
        assert.strictEqual(r.layers.gear_badge.visible, true, 'below_speed nudged gear must render on standalone gear_badge layer');
        assert.strictEqual(r.layers.gear_badge.rect.x, 510);
        assert.strictEqual(r.layers.gear_badge.rect.y, 432);
        assert.strictEqual(r.layers.gear_d.visible, false);

        // 2. Adaptive M-cluster anti-blackbox (mdriveActive=true): automatically protects GEAR_WIN even if gearDisplay=next_to_d!
        const mClusterModel = Object.assign({}, phevUsModel, {
            telemetry: Object.assign({}, phevUsModel.telemetry, { mdriveActive: true }),
        });
        r.render(mClusterModel, {
            enabled: true, gearDisplay: 'next_to_d',
            belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
            etaPillNudgeX: 520, etaPillNudgeY: 40,
        }, 1200);
        assert.strictEqual(r.layers.gear_d.visible, false, 'mdriveActive must auto-hide bottom-bar gear_d to prevent BLACK_BOX');
        assert.strictEqual(r.layers.below_speed.visible, true, 'mdriveActive must keep D5 readable under speed');
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'mdriveActive must keep US PHEV cabin_temp clear of 1488..1539');
        assert(r.layers.eta_pill.rect.x + r.layers.eta_pill.rect.w <= 1258, 'mdriveActive must guard bottom-right bar before x=1258');

        // 3. BEV rendering: corner_left draws BAT/SOC & hv_soc_gauge stays active without ICE coolant/oil
        const bevModel = {
            units: unitsMod.METRIC_PRESET,
            profile: bevProf,
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 60, rpm: 0, hvKw: 18, soc: 82, hvSocPct: 82, erangeKm: 340, frangeKm: 0,
                battTempC: 24, v12: 14.1, soc12: 88, oilTempC: null, coolantTempC: null, stage: 'D', gear: 1,
            },
        };
        r.render(bevModel, { enabled: true }, 1300);
        assert.strictEqual(r.layers.gear_d.visible, false, 'BEV must keep GEAR_WIN protected');
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'BEV must show HV SOC gauge');
        r.close();
    });

    /* 32. MediaTracker Anti-Stutter, Lyric Continuity, BC Dedup & Backdrop Cache */
    await test('MediaTracker holds transient empty/cover drops, ignores lyric updates & deduplicates BC', () => {
        const mt = new MediaTracker({ enabled: true });
        let coverCalls = 0;
        mt._scheduleCoverRefetch = () => { coverCalls++; };

        // 1. Initial track becomes active & starts timer via HMI metadata
        mt.feedHmiMetadata({
            firstLineText: 'Song A',
            secondLineText: 'Singer X',
            firstLineType: 'TRACK',
            secondLineType: 'ARTIST',
            trackId: 101,
        }, 10000);
        const s1 = mt.snapshot(10100, false);
        assert.strictEqual(s1.active, true);
        assert.strictEqual(s1.everActive, true);
        assert.strictEqual(s1.title, 'Song A');
        const initialStartMs = s1.trackSinceMs;
        const callsAfterInitial = coverCalls;
        assert.strictEqual(callsAfterInitial, 1, 'Initial track with no cover must schedule cover refetch');

        // 2. CarPlay dynamic lyric changes `firstLineText` while `artist` & `trackId` stay identical -> preserves timer & skips cover refetch!
        mt.feedHmiMetadata({
            firstLineText: 'Lyric line 2...',
            secondLineText: 'Singer X',
            firstLineType: 'TRACK',
            secondLineType: 'ARTIST',
            trackId: 101,
        }, 12000);
        const sLyric = mt.snapshot(12050, false);
        assert.strictEqual(sLyric.title, 'Lyric line 2...');
        assert.strictEqual(sLyric.trackSinceMs, initialStartMs, 'Lyric updates must preserve trackSinceMs without resetting card');
        assert.strictEqual(coverCalls, callsAfterInitial, 'Lyric updates must not trigger redundant cover refetch');

        // 3. Transient empty metadata + totalSize:0 cover drop during CarPlay buffer glitch / voice ducking holds active media (5000ms) instead of flashing TPMS!
        mt.feedHmiMetadata({ firstLineText: '', secondLineText: '' }, 13000);
        mt.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true);
        const sHold = mt.snapshot(17000, false); // within 5000ms hold window
        assert.strictEqual(sHold.active, true, 'Transient empty HMI metadata must hold previous active media for 5s');
        assert.strictEqual(sHold.everActive, true);
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        assert.strictEqual(resolveRightWidgetPage({ rightWidget: true, widgetMedia: true, widgetTrip: true, widgetTpms: true }, sHold, false, 0), 'media', 'Must not flash TPMS on transient media packet drop');

        // 4. BC cross-channel dedup within 650ms advances page only ONCE, while >= 650ms advances cleanly!
        assert.strictEqual(mt.pageIndex, 0);
        assert.strictEqual(mt.triggerBcClick('stalk_isc', 20000), true);
        assert.strictEqual(mt.pageIndex, 1);
        assert.strictEqual(mt.triggerBcClick('kombi_sel', 20400), false, 'Cross-channel BC duplicate within 650ms must be ignored');
        assert.strictEqual(mt.pageIndex, 1);
        assert.strictEqual(mt.triggerBcClick('kombi_sel', 20700), true, 'BC press after >= 650ms gap must advance page');
        assert.strictEqual(mt.pageIndex, 2);

        // 5. BC false-trigger immunity while driving:
        // 5a. feedKombiSelection ignores statusActivationInstrumentPackContent (c1) popup noise when c2 (BC) is unchanged!
        const mt2 = new MediaTracker({ log: { info: () => {}, warn: () => {}, error: () => {} } });
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 0 }, 30000), false);
        assert.strictEqual(mt2.pageIndex, 0);
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 5, statusActivationInstrumentPackBC: 0 }, 31000), false, 'c1 drive-mode/nav popup open must NOT trigger BC');
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 0 }, 32000), false, 'c1 popup close must NOT trigger BC');
        assert.strictEqual(mt2.pageIndex, 0);
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 2 }, 33000), true, 'Real c2 BC change must trigger BC');
        assert.strictEqual(mt2.pageIndex, 1);

        // 5b. feedStalk uses hardware-verified BMW BC bit 0x40 (64):
        // ignores turn-left (1), turn-right (2), high-beam flash (4!), steady high-beam (8), latched stalk (16/32), HBA, and SNA (255);
        // genuine BC bit 0x40 (0 -> 64 -> 0) on isc triggers once (even with turn signal active: 1 -> 65 -> 1), and isc_complete (16 -> 80 -> 16) 200ms later is cross-deduped!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 40000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 16 }, 40000, 'isc_complete'), false);
        // Turn-left (1), turn-right (2), flash-to-pass high-beam (4), steady high-beam (8), other bits (16, 32), SNA (255) -> ALL ignored!
        for (const bogus of [1, 2, 3, 4, 8, 16, 32, 255]) {
            assert.strictEqual(mt2.feedStalk({ operationColumnStalks: bogus }, 41000 + bogus * 10, 'isc'), false);
            assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 41005 + bogus * 10, 'isc'), false);
        }
        assert.strictEqual(mt2.pageIndex, 1, 'Turn signals & high-beam flash (0x04) must NEVER flip BC page');
        // HBA active -> ignored even if bit 0x40 toggles
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64, statusPushButtonMainBeamAssistant: 'GEDRUECKT' }, 45000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 45100, 'isc'), false);
        assert.strictEqual(mt2.pageIndex, 1);
        // Long-press BC (> 1200ms trip reset) -> ignored!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64 }, 46000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 47500, 'isc'), false);
        assert.strictEqual(mt2.pageIndex, 1);
        // Genuine BC press (0 -> 64 -> 0) triggers ONCE, and isc_complete (16 -> 80 -> 16) 200ms later is cross-deduped!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64 }, 49000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 49100, 'isc'), true);
        assert.strictEqual(mt2.pageIndex, 2);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 80 }, 49200, 'isc_complete'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 16 }, 49300, 'isc_complete'), false, 'isc_complete duplicate 200ms after isc must be cross-deduped');
        assert.strictEqual(mt2.pageIndex, 2);
        // Genuine BC press while turn signal is active (1 -> 65 -> 1) ALSO works cleanly!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 1 }, 50000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 65 }, 50100, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 1 }, 50200, 'isc'), true);
        assert.strictEqual(mt2.pageIndex, 3);

        // 6. Right-wing curved album-art backdrop MUST update when track cover art changes (must NOT stay stuck on song 1)
        const makeSolidCover = (id, r, g, b) => {
            const buf = Buffer.alloc(176 * 176 * 4);
            for (let i = 0; i < buf.length; i += 4) {
                buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
            }
            return { w: 176, h: 176, id, d: buf };
        };
        const rBg = new OverlayRenderer({ allowPanel: true });
        const bgCfg = { enabled: true, mapHostMode: 'fullview_dials', rightWidget: true, widgetMedia: true, widgetTrip: false, widgetTpms: false, rightWidgetScrim: 'off' };
        const cov1 = makeSolidCover('blue-cover', 20, 80, 240);
        const cov2 = makeSolidCover('red-cover', 245, 70, 20);
        const makeMediaModel = (title, artist, cov, rev) => ({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.5 },
            telemetry: {
                speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4,
                media: { active: true, everActive: true, playing: true, title, artist, cover: cov, coverRev: rev, trackSinceMs: 1000, bcStep: 0 },
            },
        });
        const samplePx = (cv, x, y) => {
            const off = (y * cv.w + x) * 4;
            return { r: cv.d[off], g: cv.d[off + 1], b: cv.d[off + 2], a: cv.d[off + 3] };
        };
        rBg.render(makeMediaModel('Song 1', 'Artist 1', cov1, 1), bgCfg, 1000);
        const px1 = samplePx(rBg.layers.right_widget.cv, 350, 260);
        assert(px1.a > 0 && px1.b > px1.r + 20, 'Curved wing backdrop for Song 1 must reflect blue album art, got ' + JSON.stringify(px1));

        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), bgCfg, 2000);
        const px2 = samplePx(rBg.layers.right_widget.cv, 350, 260);
        assert(px2.a > 0 && px2.r > px2.b + 20, 'Curved wing backdrop for Song 2 must update to red/orange art, got ' + JSON.stringify(px2));
        const cachedRef2 = rBg._backdropCache && rBg._backdropCache.buf;
        assert(cachedRef2, 'Backdrop cache must be populated');

        // Re-rendering Song 2 with same cover object must reuse cached backdrop buffer
        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), bgCfg, 2200);
        assert.strictEqual(rBg._backdropCache.buf, cachedRef2, 'Unchanged song cover must hit _backdropCache');

        // 6. mediaBackdrop: false turns off curved ambient album backdrop while keeping cover/text visible
        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), Object.assign({}, bgCfg, { mediaBackdrop: false }), 2300);
        const pxOff = samplePx(rBg.layers.right_widget.cv, 350, 260);
        assert.strictEqual(pxOff.a, 0, 'mediaBackdrop=false must keep curved wing background transparent, got ' + JSON.stringify(pxOff));

        // 7. MediaTracker.onMediaChange + OverlayRenderer.renderMediaFast() pushes lyric updates immediately
        let mediaChangeCount = 0;
        mt.onMediaChange = () => { mediaChangeCount++; };
        mt.feedHmiMetadata({ firstLineText: 'Lyric line 3...', secondLineText: 'Singer X', firstLineType: 'TRACK', secondLineType: 'ARTIST', trackId: 101 }, 25000);
        assert.strictEqual(mediaChangeCount, 1, 'Lyric change must fire onMediaChange callback');
        const fastMedia = mt.snapshot(25010, false);
        assert.strictEqual(rBg.renderMediaFast(fastMedia, bgCfg, 25010), true, 'renderMediaFast must immediately repaint right_widget when lyric changes');
        assert.strictEqual(rBg.renderMediaFast(fastMedia, bgCfg, 25020), false, 'renderMediaFast must skip redundant repaint when media unchanged');
        rBg.close();

        // 8. NavTracker auto-arrival clearing: empty waypoints clears ETA, 3 empty event polls clear stale turn, 0m arrival auto-expires
        const nt = new NavTracker();
        const wall0 = Date.UTC(2026, 5, 1, 4, 0, 0);
        nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        nt.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
        nt.feedField('phone', 'waypoints', [{ travelTime: 60, formattedDistance: { rawDistance: 500 }, estimatedArrivalTime: { hour: 12, minute: 30 } }], 1000);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '120', unit: 'METER' }, intersection: { elements: [{ text: 'Main St' }] } }, 1000);
        const snapInit = nt.snapshot(wall0, 1500, 480);
        assert(snapInit.eta !== null && snapInit.show !== null, 'Active route must show ETA and turn');
        nt.feedField('phone', 'waypoints', [], 2000);
        assert.strictEqual(nt.snapshot(wall0 + 1000, 2100, 480).eta, null, 'Empty waypoints on auto-arrival must clear ETA immediately');
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2200, 2180);
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2500, 2480);
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2800, 2780);
        assert.strictEqual(nt.snapshot(wall0 + 2000, 2900, 480).show, null, 'Three consecutive empty event polls must clear stale turn card');
        nt.feedField('phone', 'waypoints', [{ travelTime: 0, formattedDistance: { rawDistance: 0 }, estimatedArrivalTime: { hour: 12, minute: 31 } }], 3000);
        assert(nt.snapshot(wall0 + 4000, 5000, 480).eta !== null, '0m arrival briefly stays visible within 8s');
        assert.strictEqual(nt.snapshot(wall0 + 10500, 11500, 480).eta, null, 'Stuck 0m arrival with no maneuver must auto-clear after 8s');
    });

    /* 33. High-Speedometer Responsiveness (Event Fast-Path + Native GPU Text Layer) & Speed Display Offset */
    await test('formatSpeed offset compensation, event-driven renderSpeedFast & cluster-render GPU text speedometer', () => {
        // 1. Speed display offset math & standstill guard
        assert.strictEqual(unitsMod.formatSpeed(0.3, unitsMod.METRIC_PRESET, 'oem').value, '0', 'Standstill must stay 0 even with oem offset');
        assert.strictEqual(unitsMod.formatSpeed(0.5, unitsMod.METRIC_PRESET, '3').value, '0', 'Standstill must stay 0 even with +3 offset');
        assert.strictEqual(unitsMod.formatSpeed(80, unitsMod.METRIC_PRESET, '0').value, '80');
        assert.strictEqual(unitsMod.formatSpeed(80, unitsMod.METRIC_PRESET, 'oem').value, '84');  // 80*1.025+1.5 = 83.5 -> 84
        assert.strictEqual(unitsMod.formatSpeed(120, unitsMod.METRIC_PRESET, 'oem').value, '124'); // 120*1.025+1.5 = 124.5 -> 125
        assert.strictEqual(unitsMod.formatSpeed(60, unitsMod.METRIC_PRESET, '3').value, '63');
        assert.strictEqual(unitsMod.formatSpeed(60, unitsMod.METRIC_PRESET, '-2').value, '58');
        assert.strictEqual(unitsMod.formatSpeed(100, unitsMod.US_PRESET, '2').value, '64'); // 62.14 + 2 = 64.14 -> 64

        // 2. Bitmap fallback renderSpeedFast(): skips unchanged integers, uploads minimal pixels when speed changes
        const bmpOps = { pixels: [] };
        class BmpCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = false; }
            connect() { this.emit('ready'); }
            close() {}
            image() { return this._n++; }
            pixels(ref, rects) { bmpOps.pixels.push({ ref, rects }); return true; }
            set() {}
            host() {}
            unhost() {}
        }
        const rBmp = new OverlayRenderer({ ClusterRender: BmpCR, allowPanel: true });
        rBmp.connect();
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.2 },
            telemetry: { speedKmh: 80, rpm: 2100, stage: 'D', program: 'D', gear: 6 },
        };
        // Cold-boot guard: auto speed stays hidden until FullView map is actually live
        rBmp.render(model, { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: '3' }, 950);
        assert.strictEqual(rBmp.lastSummary.showClusterSpeed, false, 'Cold-boot guard must suppress auto redrawn speed before map is live');
        rBmp.cr.emit('hosting', 'map', { state: 'live' });
        rBmp.render(model, { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: '3' }, 1000);
        assert.strictEqual(rBmp.lastSummary.showClusterSpeed, true, 'Auto redrawn speed must enable once hosting state is live');
        assert.strictEqual(rBmp.lastSummary.speedGpuText, false);
        const pxBefore = bmpOps.pixels.length;
        // Same rounded displayed speed ('83') -> zero uploads!
        assert.strictEqual(rBmp.renderSpeedFast(80.2, unitsMod.METRIC_PRESET, { enabled: true, speedDisplayOffset: '3' }), false);
        assert.strictEqual(bmpOps.pixels.length, pxBefore);
        // Changed speed (85 + 3 = '88') -> uploads ONLY speed layer!
        assert.strictEqual(rBmp.renderSpeedFast(85, unitsMod.METRIC_PRESET, { enabled: true, speedDisplayOffset: '3' }), true);
        assert.strictEqual(bmpOps.pixels.length, pxBefore + 1);
        assert.strictEqual(bmpOps.pixels[bmpOps.pixels.length - 1].ref, rBmp.layers.speed.ref);
        rBmp.close();

        // 3. GPU native text layer mode (cr.texts = true) + SignalHub.onSpeedChange trigger
        const gpuOps = { fonts: [], texts: [], setTexts: [], sets: [], drops: [], pixels: [] };
        class GpuTextCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = true; }
            connect() { this.emit('ready'); }
            close() {}
            image() { return this._n++; }
            pixels(ref, rects) { gpuOps.pixels.push({ ref, rects }); return true; }
            set(ref, o) { gpuOps.sets.push({ ref, opts: o }); }
            drop(ref) { gpuOps.drops.push(ref); }
            host() {}
            unhost() {}
            font(o) { const ref = this._n++; gpuOps.fonts.push(Object.assign({ ref }, o)); return ref; }
            text(o) { const ref = this._n++; gpuOps.texts.push(Object.assign({ ref }, o)); return ref; }
            setText(ref, t) { gpuOps.setTexts.push({ ref, text: t }); return true; }
        }
        const rGpu = new OverlayRenderer({ ClusterRender: GpuTextCR, allowPanel: true });
        rGpu.connect();
        rGpu.cr.emit('hosting', 'map', { state: 'live' });
        const cfgGpu = { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: 'oem', speedFontStyle: 'sport' };
        rGpu.render(model, cfgGpu, 2000);
        assert.strictEqual(rGpu.lastSummary.speedGpuText, true, 'Must use GPU text layer when cluster-render announces texts:1');
        assert.strictEqual(gpuOps.fonts.length, 2, 'Must upload 2 R8 digit glyph atlases (main + dilated bold shadow)');
        assert.strictEqual(gpuOps.fonts[0].pixels.length, gpuOps.fonts[0].w * gpuOps.fonts[0].h);
        assert.strictEqual(gpuOps.fonts[1].pixels.length, gpuOps.fonts[1].w * gpuOps.fonts[1].h);
        ['45:', '48:', '49:', '57:'].forEach((prefix) => {
            assert(gpuOps.fonts[0].glyphs.indexOf(prefix) >= 0, 'Atlas must pack glyph code ' + prefix);
        });
        assert.strictEqual(gpuOps.texts.length, 2, 'Must create shadow + main GPU text layers');
        assert(gpuOps.texts.every((t) => t.contend === false), 'GPU speed text layers must set contend:false');
        assert.strictEqual(gpuOps.texts[1].text, '84', 'Initial GPU text must include oem speedDisplayOffset');
        assert.strictEqual(gpuOps.texts[1].align, 'right', 'GPU digits must right-align so unit stays anchored on the right');

        const pxAfterInit = gpuOps.pixels.length;
        // Fast speed update sends setText only -> ZERO pixel uploads!
        assert.strictEqual(rGpu.renderSpeedFast(90, unitsMod.METRIC_PRESET, cfgGpu), true); // 90*1.025+1.5 = 93.75 -> 94
        assert.strictEqual(gpuOps.pixels.length, pxAfterInit, 'GPU text speed update must transmit ZERO bitmap pixels');
        assert.strictEqual(gpuOps.setTexts.length, 2);
        assert.strictEqual(gpuOps.setTexts[1].text, '94');

        // Switching font style drops text layers BEFORE dropping font + shadowFont refs
        rGpu.render(model, Object.assign({}, cfgGpu, { speedFontStyle: 'oem' }), 2250);
        assert.strictEqual(gpuOps.fonts.length, 4);
        assert.strictEqual(gpuOps.drops.length, 4);
        assert.strictEqual(gpuOps.drops[2], gpuOps.fonts[0].ref, 'Font asset must be dropped AFTER its text layers');
        assert.strictEqual(gpuOps.drops[3], gpuOps.fonts[1].ref, 'Shadow font asset must be dropped AFTER its text layers');

        // All 4 speedScale x 2 speedFontStyle presets MUST produce power-of-two w, 4-byte aligned w & h (prevents GL_R8 GL_UNPACK_ALIGNMENT=4 shearing!)
        let tAtlas = 2300;
        for (const sc of ['compact', 'standard', 'large', 'xlarge']) {
            for (const fsName of ['sport', 'oem']) {
                tAtlas += 100;
                rGpu.render(model, Object.assign({}, cfgGpu, { speedScale: sc, speedFontStyle: fsName }), tAtlas);
                for (const latestFont of gpuOps.fonts.slice(-2)) {
                    assert.strictEqual(latestFont.w & (latestFont.w - 1), 0, 'GPU R8 atlas w must be power-of-two for ' + sc + '/' + fsName + ', got ' + latestFont.w);
                    assert.strictEqual(latestFont.w % 4, 0, 'GPU R8 atlas w must be 4-byte aligned for ' + sc + '/' + fsName);
                    assert.strictEqual(latestFont.h % 4, 0, 'GPU R8 atlas h must be 4-byte aligned for ' + sc + '/' + fsName);
                    assert.strictEqual(latestFont.pixels.length, latestFont.w * latestFont.h, 'Atlas buffer length must equal w*h');
                }
            }
        }

        // Hiding speed hides both GPU text layers cleanly
        rGpu.render(model, Object.assign({}, cfgGpu, { clusterSpeedOverlay: 'off' }), tAtlas + 200);
        assert.strictEqual(rGpu.lastSummary.speedGpuText, false);
        assert(gpuOps.sets.some((s) => s.opts.visible === false));
        rGpu.close();

        // 4. SignalHub fires onSpeedChange when statusCarSpeed2 arrives (and skips identical values)
        const watchHandlers = {};
        const mockHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')),
            signals: {
                watch(iface, _inst, handlers) {
                    watchHandlers[iface] = handlers;
                    return Promise.resolve({ shutdown() {} });
                },
            },
        });
        const seen = [];
        mockHub.onSpeedChange = (val) => seen.push(val);
        mockHub.start();
        const spdCb = watchHandlers['de.bmw.infotainment.vehicle.Vehicle2'].statusCarSpeed2;
        spdCb({ speedVehicleCentreOfGravity: 5120 }); // 5120 * 0.015625 = 80 km/h
        spdCb({ speedVehicleCentreOfGravity: 5120 }); // duplicate -> no fire
        spdCb({ speedVehicleCentreOfGravity: 5248 }); // 82 km/h
        assert.deepStrictEqual(seen, [80, 82]);
        mockHub.stop();
    });

    /* 34. Walkthrough Polish: Clean Defaults, 3-Tier (38/35/32) BC Title, Trip Avg, Phone Call Yield & contend:false */
    await test('Walkthrough polish: off defaults, 3-tier 38/35/32 BC title, Trip Avg, phone call yield & contend=false', () => {
        const { decodeCallState } = require(path.join(APP_DIR, 'signals'));
        const { paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
        const { EventEmitter } = require('events');

        // 1. Clean minimal defaults: belowSpeedLine1/2 & hudLine1/2/3 default to 'off', hud_main hidden, gear_badge still active
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const settingDefault = (k) => appSpec.settings.find((x) => x.key === k).default;
        assert.strictEqual(settingDefault('belowSpeedLine1'), 'off');
        assert.strictEqual(settingDefault('belowSpeedLine2'), 'off');
        assert.strictEqual(settingDefault('hudLine1'), 'off');
        assert.strictEqual(settingDefault('hudLine2'), 'off');
        assert.strictEqual(settingDefault('hudLine3'), 'off');
        assert.strictEqual(settingDefault('gearDisplay'), 'below_speed');

        const createdLayers = [];
        class ContendCheckCR extends EventEmitter {
            constructor() { super(); this._n = 1; }
            connect() { this.emit('connect', { protocol: 3, targets: ['panel', 'hud', 'map'], host: ['map'] }); }
            close() {}
            image(o) { createdLayers.push(o); return this._n++; }
            pixels() { return true; }
            set() {}
            drop() {}
            host() {}
            unhost() {}
        }
        const rClean = new OverlayRenderer({ ClusterRender: ContendCheckCR, allowPanel: true });
        rClean.connect();
        const baseModel = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'ice_drive', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 8.2, tripAvgFuelL100: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 65, rpm: 2100, stage: 'D', program: 'D', gear: 5,
                oilTempC: 92, coolantTempC: 90, gearboxOilC: 78, v12: 14.1, soc12: 88,
                frangeKm: 420, tripDistKm: 18.5, bcFuelLPer100km: 7.6,
                media: { active: true, playing: true, title: 'A Very Long Chinese And English Song Title That Must Stay 42px', artist: 'Artist', elapsedSec: 30, totalSec: 210, remainSec: 180, frac: 0.14, trackSinceMs: 1000 },
                callState: 0, callActive: false, callRinging: false, callEndedAt: 0, callHoldActive: false,
            },
        };
        rClean.render(baseModel, { enabled: true }, 5000);
        assert.strictEqual(rClean.lastSummary.belowSpeedLine1, 'off');
        assert.strictEqual(rClean.lastSummary.belowSpeedLine2, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine1, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine2, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine3, 'off');
        assert.strictEqual(rClean.lastSummary.showHudMain, false, 'hud_main must stay hidden when all 3 HUD lines are off and no alert');
        assert(!rClean.layers.hud_main || !rClean.layers.hud_main.visible);
        assert.strictEqual(rClean.layers.gear_badge.visible, true, 'D5 gear_badge must remain visible even when below-speed lines are off');
        assert(createdLayers.length > 0 && createdLayers.every((l) => l.contend === false), 'All overlay layers must default to contend:false so stock Phone Menu is never evicted');

        // 2. BC Media title uses 3-tier sizing [38, 35, 32] (short -> 38px, long -> 32px)
        const cv = new Canvas(440, 520);
        const shortT = paginateTitle(cv, 'Short', 392, [38, 35, 32], 32, 0);
        const longT = paginateTitle(cv, 'A Very Long Song Title That Steps Down Smoothly To 32px', 392, [38, 35, 32], 32, 0);
        assert.strictEqual(shortT.size, 38);
        assert.strictEqual(longT.size, 32);

        // 3. EfficiencyTracker tripAvgFuelL100 integration & BC Trip card rendering with TRIP AVG (no IAT dependency)
        const et = new EfficiencyTracker();
        for (let i = 0; i <= 10; i++) {
            et.update({ speedKmh: 72, rpm: 2000, engineOn: true, dmeFuelLh: 5.76 }, 10000 + i * 1000);
        }
        const effSnap = et.update({ speedKmh: 72, rpm: 2000, engineOn: true, dmeFuelLh: 5.76 }, 21000);
        assert(typeof effSnap.tripAvgFuelL100 === 'number' && Math.abs(effSnap.tripAvgFuelL100 - 8.0) < 0.2, 'Expected ~8.0 L/100km tripAvgFuelL100, got ' + effSnap.tripAvgFuelL100);

        rClean.render(baseModel, { enabled: true, widgetMedia: false, widgetTrip: true }, 5200);
        assert.strictEqual(rClean.lastSummary.rightWidgetPage, 'trip');
        assert(rClean.lastRightWidgetKey.indexOf('|76|') >= 0, 'Trip rwKey must track bcFuelLPer100km (7.6 -> 76)');

        // 4. Phone call state decoding + SignalHub subscription + full-call panel yield & ringing HUD yield
        assert.strictEqual(decodeCallState(0), 0);
        assert.strictEqual(decodeCallState(1), 1);
        assert.strictEqual(decodeCallState(2), 2);
        assert.strictEqual(decodeCallState(3), 3);
        assert.strictEqual(decodeCallState(4), 4);
        assert.strictEqual(decodeCallState('INCOMING'), 1);
        assert.strictEqual(decodeCallState('ACTIVE'), 2);
        assert.strictEqual(decodeCallState('DIALING'), 3);
        assert.strictEqual(decodeCallState('HELD'), 4);
        assert.strictEqual(decodeCallState('DISCONNECTED'), 0);
        assert.strictEqual(decodeCallState({ aggregatedCallState: 2 }), 2);

        const watchMap = {};
        const callHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            signals: {
                watch(iface, _inst, handlers) {
                    watchMap[iface] = handlers;
                    return Promise.resolve({ shutdown() {} });
                },
            },
        });
        const callTransitions = [];
        callHub.onCallStateChange = (st, prev) => callTransitions.push([prev, st]);
        callHub.start();
        const callCb = watchMap['de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator'].aggregatedCallState;
        assert(typeof callCb === 'function', 'SignalHub must watch ConnectivityAggregator.aggregatedCallState');
        callCb(1); // INCOMING
        const snapRing = callHub.snapshot(Date.now());
        assert.strictEqual(snapRing.callState, 1);
        assert.strictEqual(snapRing.callActive, true);
        assert.strictEqual(snapRing.callRinging, true);
        assert.strictEqual(snapRing.callHoldActive, true);

        callCb(2); // ACTIVE
        const snapAct = callHub.snapshot(Date.now());
        assert.strictEqual(snapAct.callActive, true);
        assert.strictEqual(snapAct.callRinging, false);
        assert.strictEqual(snapAct.callHoldActive, true);

        callCb(0); // DISCONNECTED -> 2s grace hold
        const tHangup = callHub.callEndedAt;
        assert.strictEqual(callHub.snapshot(tHangup + 500).callHoldActive, true, 'Must hold panel yield for 2s after hangup');
        assert.strictEqual(callHub.snapshot(tHangup + 2500).callHoldActive, false, 'Must restore panel after 2s hangup grace');
        assert.deepStrictEqual(callTransitions, [[0, 1], [1, 2], [2, 0]]);
        callHub.stop();

        // Renderer behavior during ringing (yields panel + HUD) vs active call (yields panel, keeps HUD)
        const hudOnCfg = { enabled: true, hudLine1: 'efficiency_gear' };
        const ringModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { callState: 1, callActive: true, callRinging: true, callHoldActive: true }),
        });
        rClean.render(ringModel, hudOnCfg, 6000);
        assert.strictEqual(rClean.lastSummary.phoneCallYield, true);
        assert.strictEqual(rClean.lastSummary.panelAllowed, false, 'Incoming call must yield panel 0x203 to BMW Call Card');
        assert.strictEqual(rClean.lastSummary.hudYieldedToNav, true, 'Incoming/dialing call must yield HUD 0x323');
        assert.strictEqual(rClean.lastSummary.hudYieldReason, 'phone_call');

        const activeCallModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { callState: 2, callActive: true, callRinging: false, callHoldActive: true }),
        });
        rClean.render(activeCallModel, hudOnCfg, 7000);
        assert.strictEqual(rClean.lastSummary.phoneCallYield, true);
        assert.strictEqual(rClean.lastSummary.panelAllowed, false, 'Active call must keep panel 0x203 yielded so Call Card stays visible instead of BC Music');
        assert.strictEqual(rClean.lastSummary.hudYieldedToNav, false, 'Active call allows HUD telemetry back');
        rClean.close();
    });

    /* 35. v0.9.23 Regression Suite: Zoom, Native 0x100 Nav, i18n, Marquee, BC Shadows, Gearbox UDS, BT/USB Media, Disconnected FullView Speed */
    await test('v0.9.23 regressions: native zoom, 0x100 turn/ETA, multi-lang RHMI, marquee, BC shadows, EGS polling, BT/USB media, CarPlay speed guard', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v0923-reg-'));
        const zoomFile = path.join(tmpDir, 'native-zoom');
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        const crFile = path.join(tmpDir, 'cr-status.txt');
        fs.writeFileSync(crFile, '');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'panel', reason: "Waiting for the phone's map" }));

        const modelBase = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.4, tripAvgFuelL100: 7.9 },
            telemetry: {
                speedKmh: 68, rpm: 1950, stage: 'D', program: 'D', gear: 5,
                oilTempC: 92, coolantTempC: 90, gearboxOilC: 76, tripDistKm: 24.5, frangeKm: 420,
                v12: 14.2, soc12: 88, navRouteActive: true,
                hudNav: {
                    routeActive: true,
                    turnDistMeters: 180,
                    show: { arrow: 'right', dist: '180', unit: 'm', road: 'Main St', src: 'carplay' },
                    eta: { text: '19:45', remainSec: 900, remainMeters: 11200 },
                },
            },
        };

        // 1. Disconnected CarPlay FullView speed guard (Item 9) & nativeMapZoom writer (Item 1)
        class GuardCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = false; this.created = []; }
            connect() { this.emit('ready'); }
            close() {}
            image(opts) { const ref = this._n++; this.created.push(Object.assign({ ref }, opts)); return ref; }
            pixels() { return true; }
            set() {}
            host() {}
            unhost() {}
        }
        const rGuard = new OverlayRenderer({ ClusterRender: GuardCR, allowPanel: true, wazeStatusPath: wazeFile, crStatusPath: crFile, nativeZoomPath: zoomFile });
        rGuard.connect();
        rGuard.cr.emit('host', 'map', { into: 'panel' });
        rGuard.cr.emit('hosting', 'map', { state: 'live' });
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials', nativeMapZoom: '120' }, 1000);
        assert.strictEqual(rGuard.lastSummary.showClusterSpeed, false, 'FullView auto speed MUST stay hidden when CarPlay is not connected (wazeStatus=idle)');
        assert.strictEqual(fs.readFileSync(zoomFile, 'utf8').trim(), '120', 'nativeMapZoom setting must write atomically to nativeZoomPath');

        // Once CarPlay stream is actually showing, FullView auto speed enables cleanly
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'panel' }));
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials', nativeMapZoom: '100' }, 1600);
        assert.strictEqual(rGuard.lastSummary.showClusterSpeed, true, 'FullView auto speed must show once waze-on-cluster is actively showing');
        assert.strictEqual(fs.readFileSync(zoomFile, 'utf8').trim(), '100', 'nativeMapZoom update to 1.0x must write 100');

        // 2. Pure Native mode (0x100) Turn Card & ETA Pill with toggles and position nudges (Item 2)
        rGuard.render(modelBase, {
            enabled: true, mapHostMode: 'native', clusterTurnCard: true, clusterEtaPill: true,
            turnCardNudgeX: 40, turnCardNudgeY: 20, etaPillNudgeX: -30, etaPillNudgeY: -25,
        }, 2200);
        assert.strictEqual(rGuard.lastSummary.panelAllowed, false, 'Pure Native mode releases panel 0x203');
        assert.strictEqual(rGuard.lastSummary.showNativeMapTurnCard, true, 'Pure Native mode renders turn card on 0x100');
        assert.strictEqual(rGuard.lastSummary.showNativeMapEtaPill, true, 'Pure Native mode renders ETA pill on 0x100');
        assert.strictEqual(rGuard.layers.map_turn_card.target, 'map');
        assert.strictEqual(rGuard.layers.map_turn_card.visible, true);
        assert.strictEqual(rGuard.layers.map_eta_pill.target, 'map');
        assert.strictEqual(rGuard.layers.map_eta_pill.visible, true);
        const mtcCreated = rGuard.cr.created.find((c) => c.target === 'map' && c.z === 22);
        const mepCreated = rGuard.cr.created.find((c) => c.target === 'map' && c.z === 21);
        assert(mtcCreated && mtcCreated.contend === false, 'map_turn_card must use contend: false');
        assert(mepCreated && mepCreated.contend === false, 'map_eta_pill must use contend: false');
        assert(rGuard.layers.map_turn_card.rect.x > 354, 'turnCardNudgeX must shift map_turn_card right');
        assert(rGuard.layers.map_turn_card.rect.y > 12, 'turnCardNudgeY must shift map_turn_card down');
        assert(rGuard.layers.map_eta_pill.rect.x < 364, 'etaPillNudgeX must shift map_eta_pill left');
        assert(rGuard.layers.map_eta_pill.rect.y < 422, 'etaPillNudgeY must shift map_eta_pill up');

        // Toggling turn card & ETA off in Pure Native mode hides both 0x100 layers
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'native', clusterTurnCard: false, clusterEtaPill: false }, 2800);
        assert.strictEqual(rGuard.lastSummary.showNativeMapTurnCard, false);
        assert.strictEqual(rGuard.lastSummary.showNativeMapEtaPill, false);
        assert.strictEqual(rGuard.layers.map_turn_card.visible, false);
        assert.strictEqual(rGuard.layers.map_eta_pill.visible, false);
        rGuard.close();

        // 3. Multi-language RHMI bundle & runtime i18n auto-follow (Item 4)
        const i18nMod = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'i18n'));
        assert.strictEqual(i18nMod.normalizeLanguage('en_US.UTF-8'), 'en');
        assert.strictEqual(i18nMod.normalizeLanguage('de_DE'), 'en');
        assert.strictEqual(i18nMod.normalizeLanguage('zh_CN'), 'zh-CN');
        assert.strictEqual(i18nMod.normalizeLanguage('zh_TW'), 'zh-TW');
        i18nMod.setSystemLanguage('zh_CN');
        assert.strictEqual(i18nMod.setLanguage('auto'), 'zh-CN');
        i18nMod.setSystemLanguage('en_GB');
        assert.strictEqual(i18nMod.setLanguage('auto'), 'en');
        i18nMod.setSystemLanguage(null);
        i18nMod.setLanguage('en');

        const distAppDir = path.join(ROOT, 'dist', 'id7_cockpit_plus');
        if (fs.existsSync(path.join(distAppDir, 'rhmiData', 'strings', 'en_US.json'))) {
            const enStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'en_US.json'), 'utf8'));
            const deStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'de_DE.json'), 'utf8'));
            const cnStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'zh_CN.json'), 'utf8'));
            const twStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'zh_TW.json'), 'utf8'));
            assert.strictEqual(enStr.SID_APP_LANG_DETECT, 'en');
            assert.strictEqual(deStr.SID_APP_LANG_DETECT, 'en');
            assert.strictEqual(cnStr.SID_APP_LANG_DETECT, 'zh-CN');
            assert.strictEqual(twStr.SID_APP_LANG_DETECT, 'zh-TW');
            assert.strictEqual(enStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'en_US.json must have English submenu titles');
            assert.strictEqual(deStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'de_DE.json must fall back to English, not Chinese');
            assert.notStrictEqual(cnStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'zh_CN.json must have Chinese submenu titles');
            assert(fs.existsSync(path.join(distAppDir, 'source', 'javascript', 'kit', 'rhmi-strings.json')), 'rhmi-strings.json must be emitted for runtime submenu switching');
            const rtSpec = JSON.parse(fs.readFileSync(path.join(distAppDir, 'source', 'javascript', 'kit', 'app-spec.json'), 'utf8'));
            const wmSetting = rtSpec.settings.find((x) => x.key === 'widgetMedia');
            assert.strictEqual(wmSetting.label, 'Right widget: Media playback', 'app-spec.json must retain canonical English keys');
        }

        // 4. Smooth Lyrics Marquee + titleSinceMs reset on lyric change (Item 5)
        const { computeTitleMarquee } = require(path.join(APP_DIR, 'media_tracker'));
        const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
        const mqCv = new Canvas(420, 60);
        const shortMq = computeTitleMarquee(mqCv, 'Midnight City', 392, [38, 35, 32], 32, 2000);
        assert.strictEqual(shortMq.scrolling, false);
        assert.strictEqual(shortMq.offsetPx, 0);
        const longLyric = 'When the streetlights shimmer across the midnight boulevard we keep driving forward together';
        const mq0 = computeTitleMarquee(mqCv, longLyric, 392, [38, 35, 32], 32, 0);
        const mqMid = computeTitleMarquee(mqCv, longLyric, 392, [38, 35, 32], 32, 1800);
        assert.strictEqual(mq0.scrolling, true);
        assert.strictEqual(mq0.offsetPx, 0, 'Marquee must start at left edge (0px)');
        assert(mqMid.offsetPx > 0 && mqMid.offsetPx <= mq0.overflow, 'Marquee must advance smoothly right');

        // 5. BT/USB playback: stale CarPlayMedia PAUSED must not pause advancing BT/USB; lyrics preserved; cover refetch on 1st track (Item 8)
        const mt = new MediaTracker();
        let coverQueries = 0;
        mt._hmiSub = { proxy: { getValue: (k) => { if (k === 'coverArt') coverQueries++; return Promise.resolve(null); } } };
        mt.feedMediaPlayerState('PAUSED', 1000);
        mt.feedHmiMainMenuMetadata({ firstLineText: 'Artist Name', secondLineText: 'Album Name', thirdLineText: 'Static Album Tag' });
        mt.feedHmiMetadata({ firstLineText: 'First Lyric Line Over Bluetooth', firstLineType: 0, secondLineText: 'Artist Name', secondLineType: 1, trackId: 42 }, 1500);
        mt.feedHmiProgress({ elapsed: 10, total: 240, hasProgress: true }, 2000);
        mt.feedHmiProgress({ elapsed: 12, total: 240, hasProgress: true }, 4000);
        mt.feedMediaPlayerState('PAUSED', 4200); // stale CarPlayMedia pause must NOT override active BT/USB!
        const btSnap1 = mt.snapshot(4300, false);
        assert.strictEqual(btSnap1.playing, true, 'Advancing BT/USB progress must stay playing=true despite stale CarPlayMedia PAUSED');
        assert.strictEqual(btSnap1.title, 'First Lyric Line Over Bluetooth', 'BT/USB UNDEFINED-type lyrics must not be overwritten by hmiMainThird');
        const ts1 = btSnap1.titleSinceMs;
        // Next lyric line within same trackId resets titleSinceMs so marquee starts from left!
        mt.feedHmiMetadata({ firstLineText: 'Second Lyric Line Over Bluetooth', firstLineType: 0, secondLineText: 'Artist Name', secondLineType: 1, trackId: 42 }, 7000);
        const btSnap2 = mt.snapshot(7100, false);
        assert.strictEqual(btSnap2.title, 'Second Lyric Line Over Bluetooth');
        assert(btSnap2.titleSinceMs > ts1, 'titleSinceMs must reset on every lyric change within the same track');
        assert(mt._coverRefetchTimer && mt._coverRefetchTimer2, 'First BT/USB track must arm 2-stage cover refetch timers');
        mt.stop();

        // 6. Gearbox oil temp: DA12 fallback DID + BasicDataSet raw-48 fallback without overriding fresh EGS (Item 7)
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const egsDids = appSpec.config && appSpec.config.dids && appSpec.config.dids.egs && appSpec.config.dids.egs.gearboxOil;
        assert(Array.isArray(egsDids) && egsDids.some((d) => d.did === '6000') && egsDids.some((d) => d.did === 'DA12'), 'app.json must include both 6000 and DA12 EGS DIDs');
        const gbxWatch = {};
        const gbxHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { get: (k) => (k === 'demo' ? 'off' : undefined) },
            signals: {
                watch(iface, _inst, handlers) { gbxWatch[iface] = handlers; return Promise.resolve({ shutdown() {} }); },
            },
        });
        gbxHub.start();
        const bdsCb = gbxWatch['de.bmw.infrastructure.analytics.BasicDataSet'].basicDataSet;
        bdsCb({ valueTemperatureTransmissionOil: 118 }); // 118 - 48 = 70 C
        assert.strictEqual(gbxHub.snapshot(Date.now()).gearboxOilC, 70, 'BasicDataSet raw 118 must decode to 70C (raw - 48)');
        gbxHub.live.gearboxOilEgsC = 84;
        gbxHub.live.gearboxOilEgsT = Date.now();
        bdsCb({ valueTemperatureTransmissionOil: 120 }); // 72 C stale BasicDataSet must NOT override fresh EGS 84 C
        assert.strictEqual(gbxHub.snapshot(Date.now()).gearboxOilC, 84, 'Fresh EGS UDS temp must take priority over BasicDataSet');
        gbxHub.stop();

        // 7. BC card shadow uniformity check (Item 6): _paintRightTrip renders cleanly with lighter uniform shadows
        const tripCv = new Canvas(536, 520);
        const rSh = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile, nativeZoomPath: zoomFile });
        rSh._paintRightTrip(tripCv, modelBase.telemetry, { value: '7.4', unit: 'L/100' }, modelBase.profile, unitsMod.METRIC_PRESET, modelBase.efficiency);
        let nonZeroPx = 0;
        for (let i = 3; i < tripCv.d.length; i += 4) if (tripCv.d[i] > 0) nonZeroPx++;
        assert(nonZeroPx > 1000, 'BC trip card must render visible text with uniform lighter shadow');
        rSh.close();

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 36. v0.9.24 Cover Art Stability Regressions */
    await test('v0.9.24 cover art stability: poll immunity, timer cancel, same-track protection, inline-over-uri, strict chunking', () => {
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));

        // 1. Transition { totalSize: 0 } followed by valid cover cancels _hmiEmptyRefetchTimer & never clears cover after +6s
        const mt1 = new MediaTracker();
        mt1.feedHmiMetadata({ firstLineText: 'Song 1', firstLineType: 3, secondLineText: 'Artist 1', secondLineType: 1, trackId: 1 }, Date.now());
        mt1.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert(mt1._hmiEmptyRefetchTimer, 'Empty transition cover should arm _hmiEmptyRefetchTimer while pending');
        assert(mt1._coverClearAt > 0, 'Empty transition cover should arm 5s grace clear while pending');
        assert.strictEqual(mt1.feedHmiCoverArt({ coverArtId: 1, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        assert.strictEqual(mt1._hmiEmptyRefetchTimer, null, 'Valid cover arrival must cancel _hmiEmptyRefetchTimer');
        assert.strictEqual(mt1._coverClearAt, 0, 'Valid cover arrival must clear _coverClearAt');
        assert.strictEqual(mt1._coverPending, false, 'Valid cover arrival must mark _coverPending=false');
        const snap1 = mt1.snapshot(Date.now() + 6000, false);
        assert(snap1.cover && snap1.cover.d, 'Cover must remain present past 5s window after valid arrival');
        mt1.stop();

        // 2. Cover arrives BEFORE playerMetadata and CarPlayMedia arrives after; poll { totalSize: 0 } never clears cover or _chunkState
        const mt2 = new MediaTracker();
        // one clock reading for the three calls: whether a second track-change notice for the same song may re-mark
        // the cover pending (it does when the clock ticks in between) is a separate question; this step tests ordering
        const realNow2 = Date.now;
        const t2 = realNow2();
        Date.now = () => t2;
        try {
            assert.strictEqual(mt2.feedHmiCoverArt({ coverArtId: 2, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
            mt2.feedHmiMetadata({ firstLineText: 'Song 2', firstLineType: 3, secondLineText: 'Artist 2', secondLineType: 1, trackId: 2 }, t2);
            mt2.feedMediaPlayerMetadata([{ key: 'TITLE', value: 'Song 2' }, { key: 'ARTIST', value: 'Artist 2' }], t2);
        } finally {
            Date.now = realNow2;
        }
        assert.strictEqual(mt2._coverPending, false, 'Cover received just before metadata must keep _coverPending=false');
        const half = Math.floor(iconPng.length / 2);
        assert.strictEqual(mt2.feedHmiCoverArt({ coverArtId: 99, totalSize: iconPng.length, offset: 0, coverArt: iconPng.slice(0, half) }, true, false), false);
        assert(mt2._chunkState, 'Chunk 0 should start multi-chunk state');
        assert.strictEqual(mt2.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, false, true), false, 'Poll empty response must return false');
        assert.strictEqual(mt2._coverClearAt, 0, 'fromPoll=true empty response must NEVER arm _coverClearAt');
        assert(mt2._chunkState, 'fromPoll=true empty response must NEVER abort active _chunkState');
        assert.strictEqual(mt2.snapshot(Date.now() + 6000, false).cover.id, mt2.cover.id, 'Poll empty response must NEVER clear cover');
        mt2.stop();

        // 3. Mid-song stray { totalSize: 0 } broadcast on same track after cover is shown must NOT wipe cover
        const mt3 = new MediaTracker();
        mt3.feedHmiMetadata({ firstLineText: 'Song 3', firstLineType: 3, secondLineText: 'Artist 3', secondLineType: 1, trackId: 3 }, Date.now());
        assert.strictEqual(mt3.feedHmiCoverArt({ coverArtId: 3, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt3.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert.strictEqual(mt3._coverClearAt, 0, 'Mid-song stray totalSize:0 broadcast must NOT arm _coverClearAt');
        assert(mt3.snapshot(Date.now() + 6000, false).cover, 'Cover must remain intact on mid-song stray totalSize:0');
        mt3.stop();

        // 4a. Track A (with cover) -> Track B (no cover): meta -> empty clears stale Cover A after 5s
        const mt4a = new MediaTracker();
        mt4a.feedHmiMetadata({ firstLineText: 'Track A', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1, trackId: 10 }, Date.now());
        assert.strictEqual(mt4a.feedHmiCoverArt({ coverArtId: 10, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt4a._coverUpdatedAt = Date.now() - 3000;
        mt4a._lastTrackChangeAt = Date.now() - 3000;
        mt4a.feedHmiMetadata({ firstLineText: 'Track B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 11 }, Date.now());
        assert.strictEqual(mt4a._coverPending, true, 'Switching to new track after >1.2s must set _coverPending=true');
        mt4a.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert(mt4a._coverClearAt > 0, 'New track without cover must arm 5s clear on empty broadcast');
        assert.strictEqual(mt4a.snapshot(Date.now() + 6000, false).cover, null, 'Stale Cover A must clear after 5s grace on Track B');
        mt4a.stop();

        // 4b. Track A (with cover) -> Track B (no cover): empty -> meta clears stale Cover A after 5s
        const mt4b = new MediaTracker();
        mt4b.feedHmiMetadata({ firstLineText: 'Track A', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1, trackId: 20 }, Date.now());
        assert.strictEqual(mt4b.feedHmiCoverArt({ coverArtId: 20, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt4b._coverUpdatedAt = Date.now() - 3000;
        mt4b._lastTrackChangeAt = Date.now() - 3000;
        mt4b.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert.strictEqual(mt4b._coverClearAt, 0, 'Empty before metadata must not clear Track A before switch');
        mt4b.feedHmiMetadata({ firstLineText: 'Track B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 21 }, Date.now());
        assert(mt4b._coverClearAt > 0, 'Track switch immediately after empty broadcast must arm 5s clear');
        assert.strictEqual(mt4b.snapshot(Date.now() + 6000, false).cover, null, 'Stale Cover A must clear after 5s grace (empty->meta order)');
        mt4b.stop();

        // 5. Inline coverArt bytes take priority over unreadable uri/filePath
        const mt5 = new MediaTracker();
        mt5.feedHmiMetadata({ firstLineText: 'Song 5', firstLineType: 3, secondLineText: 'Artist 5', secondLineType: 1, trackId: 5 }, Date.now());
        assert.strictEqual(mt5.feedHmiCoverArt({
            coverArtId: 5,
            uri: '/nonexistent/path/cover.png',
            totalSize: iconPng.length,
            offset: 0,
            coverArt: iconPng,
        }, true, false), true, 'Inline coverArt bytes must take priority over unreadable uri');
        assert(mt5.cover && mt5.cover.d, 'Inline cover must decode cleanly despite unreadable uri');
        mt5.stop();

        // 6. Orphaned trailing chunk (offset > 0 without chunk 0) and non-image garbage do not clobber cover or _decodeSeq
        const mt6 = new MediaTracker();
        mt6.feedHmiMetadata({ firstLineText: 'Song 6', firstLineType: 3, secondLineText: 'Artist 6', secondLineType: 1, trackId: 6 }, Date.now());
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 6, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        const seqBefore = mt6._decodeSeq;
        const coverIdBefore = mt6.cover.id;
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 60, totalSize: iconPng.length, offset: 16, coverArt: iconPng.slice(16) }, true, false), false, 'Orphaned trailing chunk must be rejected');
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 61, totalSize: 64, offset: 0, coverArt: Buffer.alloc(64, 0x00) }, true, false), false, 'Non-JPEG/PNG garbage buffer must be rejected');
        assert.strictEqual(mt6._decodeSeq, seqBefore, 'Rejected orphan/garbage packets must not bump _decodeSeq');
        assert.strictEqual(mt6.cover.id, coverIdBefore, 'Existing cover must remain intact after orphan/garbage packets');
        mt6.stop();
    });

    /* 37. v0.9.25 Bluetooth & USB Multi-Instance MediaPlayer Regressions */
    await test('v0.9.25 BT/USB multi-instance MediaPlayer: discovery, live lyrics, pause freeze, silence fallback, COVER_FILE & same-artist cover refresh', async () => {
        const { discoverMediaPlayerInstances, sourceLabelForInstance } = require(path.join(APP_DIR, 'media_tracker'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const mpSig = appSpec.signals['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer'];
        assert.strictEqual(mpSig._instances, '*', 'app.json MediaPlayer must declare wildcard _instances for BT/USB/CarPlay/AA');

        // 1. Instance discovery filters out overlay/chime and prioritizes CarPlay, BT, USB, AA
        const mockSigApi = {
            loadConfig: () => ({
                instances: {
                    OapGenericOverlay: 42,
                    UsbFrontA: 2,
                    ExternalDeviceBtA: 4,
                    ExternalDeviceBtB: 5,
                    CarPlayMedia: 10,
                    AndroidAutoProjected: 41,
                    UsbFrontB: 3,
                },
            }),
        };
        const discovered = discoverMediaPlayerInstances(mockSigApi);
        assert(discovered.indexOf('OapGenericOverlay') < 0, 'Overlay sink must be excluded from MediaPlayer discovery');
        assert(discovered.indexOf('CarPlayMedia') === 0, 'CarPlayMedia should rank first');
        assert(discovered.indexOf('ExternalDeviceBtA') >= 0 && discovered.indexOf('UsbFrontA') >= 0, 'BT and USB instances must be discovered');
        assert.strictEqual(sourceLabelForInstance('ExternalDeviceBtA'), 'Bluetooth');
        assert.strictEqual(sourceLabelForInstance('UsbFrontA'), 'USB');

        const watchedInsts = [];
        let shutCount = 0;
        const mtDisc = new MediaTracker();
        mtDisc.start({
            signals: {
                loadConfig: mockSigApi.loadConfig,
                watch: (iface, inst) => {
                    if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') watchedInsts.push(inst);
                    return Promise.resolve({ shutdown: () => { shutCount++; } });
                },
            },
        }, { info: () => {}, warn: () => {}, error: () => {} }, { skipStalk: true });
        await new Promise((res) => setTimeout(res, 15));
        assert.strictEqual(watchedInsts.length, 6, 'start() must subscribe to all 6 discovered MediaPlayer instances');
        mtDisc.stop();
        assert(shutCount >= 7, 'stop() must shut down HmiMediaState + all MediaPlayer subscriptions');

        // 2. Bluetooth (ExternalDeviceBtA) live lyrics override stale HmiMediaState line 1 + fire onMediaChange
        const changes = [];
        const mtBt = new MediaTracker({ onMediaChange: (r) => changes.push(r) });
        mtBt.feedHmiMetadata({ firstLineText: 'First Lyric Line', firstLineType: 3, secondLineText: 'Jay Chou', secondLineType: 1, trackId: 1 }, 1000);
        mtBt.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'ExternalDeviceBtA');
        mtBt.feedMediaPlayerMetadata([{ key: 3, value: 'First Lyric Line' }, { key: 5, value: 'Jay Chou' }], 1000, 'ExternalDeviceBtA');
        // Stale CarPlayMedia PAUSE must NOT pause active Bluetooth!
        mtBt.feedMediaPlayerState('PLAYER_STATE_PAUSE', 1500, 'CarPlayMedia');
        // Next lyric arrives ONLY on ExternalDeviceBtA while HmiMediaState stays stuck on line 1
        mtBt.feedMediaPlayerMetadata([{ key: 3, value: 'Second Lyric Line BT' }, { key: 5, value: 'Jay Chou' }], 4000, 'ExternalDeviceBtA');
        mtBt.feedMediaPlayerTime({ elapsed: 30000, total: 240000 }, 4000, 'ExternalDeviceBtA');
        const btSnap = mtBt.snapshot(5000, false);
        assert.strictEqual(btSnap.title, 'Second Lyric Line BT', 'Live BT lyric from ExternalDeviceBtA must override stale HmiMediaState line 1');
        assert.strictEqual(btSnap.playing, true, 'Idle CarPlayMedia PAUSE must not pause active BT playback');
        assert.strictEqual(btSnap.source, 'Bluetooth');
        assert(Math.abs(btSnap.elapsedSec - 31) < 0.2, 'Active BT progress should advance while playing');

        // 3. Manual Pause on BT/USB immediately freezes progress bar; Resume immediately resumes
        mtBt.feedMediaPlayerState('PLAYER_STATE_PAUSE', 5000, 'ExternalDeviceBtA');
        const pausedSnap1 = mtBt.snapshot(5000, false);
        const pausedSnap2 = mtBt.snapshot(12000, false);
        assert.strictEqual(pausedSnap1.playing, false, 'BT PAUSE must immediately set playing=false');
        assert.strictEqual(pausedSnap2.playing, false, 'BT PAUSE must remain playing=false');
        assert(Math.abs(pausedSnap2.elapsedSec - pausedSnap1.elapsedSec) < 0.01, 'Progress bar must freeze while BT is paused');
        assert(changes.indexOf('mp_pause') >= 0, 'BT PAUSE must notify onMediaChange immediately');
        mtBt.feedMediaPlayerState('PLAYER_STATE_PLAY', 13000, 'ExternalDeviceBtA');
        const resumedSnap = mtBt.snapshot(15000, false);
        assert.strictEqual(resumedSnap.playing, true, 'BT PLAY must immediately resume');
        assert(resumedSnap.elapsedSec > pausedSnap2.elapsedSec + 1.5, 'Progress bar must advance again after BT resume');
        mtBt.stop();

        // 4. Pure HmiMediaState.trackProgress silence fallback freezes after >= 3.5s silence with no MediaPlayer PLAY
        const mtSil = new MediaTracker();
        mtSil.feedHmiMetadata({ firstLineText: 'USB Track', firstLineType: 3, secondLineText: 'Artist U', secondLineType: 1, trackId: 9 }, 1000);
        mtSil.feedHmiProgress({ elapsed: 10, total: 200, hasProgress: true }, 1000);
        mtSil.feedHmiProgress({ elapsed: 11, total: 200, hasProgress: true }, 2000);
        mtSil.feedHmiProgress({ elapsed: 12, total: 200, hasProgress: true }, 3000);
        assert.strictEqual(mtSil.snapshot(4500, false).playing, true, 'Within 3.5s of last tick, pure HMI remains playing');
        const silSnap = mtSil.snapshot(7000, false);
        assert.strictEqual(silSnap.playing, false, 'After >= 3.5s of trackProgress silence without MediaPlayer PLAY, must freeze as paused');
        assert(Math.abs(silSnap.elapsedSec - 12) < 0.01, 'Frozen elapsedSec must not run away during silence');
        mtSil.feedHmiProgress({ elapsed: 13, total: 200, hasProgress: true }, 8000);
        assert.strictEqual(mtSil.snapshot(8500, false).playing, true, 'New advancing trackProgress tick must resume playing');
        mtSil.stop();

        // 5. USB/BT COVER_FILE (including file:// prefix) + same-artist track switch detected by album/duration change
        const tmpCovDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-cov-'));
        const covA = path.join(tmpCovDir, 'cover_a.png');
        const covB = path.join(tmpCovDir, 'cover_b.png');
        const iconBuf = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        // Make two distinct valid PNGs by tweaking a tEXt/comment or using solid PNG generator -> append benign trailing bytes after IEND? Better: copy icon + modify 1 byte? No, generate two distinct tiny valid PNGs!
        const zlibMod = require('zlib');
        function makeTinyPng(r, g, b) {
            const crcTbl = new Uint32Array(256);
            for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTbl[n] = c >>> 0; }
            const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
            const chunk = (type, data) => {
                const b = Buffer.alloc(12 + data.length);
                b.writeUInt32BE(data.length, 0);
                b.write(type, 4, 4, 'ascii');
                data.copy(b, 8);
                b.writeUInt32BE(crc32(b.slice(4, 8 + data.length)), 8 + data.length);
                return b;
            };
            const ihdr = Buffer.alloc(13);
            ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
            const raw = Buffer.from([0, r, g, b, r, g, b, 0, r, g, b, r, g, b]);
            return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibMod.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
        }
        fs.writeFileSync(covA, makeTinyPng(220, 40, 40));
        fs.writeFileSync(covB, makeTinyPng(40, 120, 240));
        const mtUsb = new MediaTracker();
        mtUsb.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'UsbFrontA');
        mtUsb.feedMediaPlayerMetadata([
            { key: 3, value: 'USB Song 1' },
            { key: 5, value: 'Same Artist' },
            { key: 7, value: 'Album One' },
            { key: 17, value: 'file://' + covA },
        ], 1000, 'UsbFrontA');
        mtUsb.feedMediaPlayerTime({ elapsed: 1000, total: 180000 }, 1000, 'UsbFrontA');
        await new Promise((res) => setTimeout(res, 60));
        assert(mtUsb.cover && mtUsb.cover.id, 'USB file:// COVER_FILE must load and decode');
        const usbCov1 = mtUsb.cover.id;
        // Switch to Track 2 by SAME artist with new COVER_FILE & duration
        mtUsb.feedMediaPlayerMetadata([
            { key: 3, value: 'USB Song 2' },
            { key: 5, value: 'Same Artist' },
            { key: 7, value: 'Album Two' },
            { key: 17, value: covB },
        ], 5000, 'UsbFrontA');
        mtUsb.feedMediaPlayerTime({ elapsed: 1000, total: 240000 }, 5000, 'UsbFrontA');
        await new Promise((res) => setTimeout(res, 60));
        assert(mtUsb.cover && mtUsb.cover.id !== usbCov1, 'Switching USB track by same artist must update cover art to new COVER_FILE');
        assert.strictEqual(mtUsb.snapshot(5200, false).source, 'USB');
        mtUsb.stop();
        fs.rmSync(tmpCovDir, { recursive: true, force: true });
    });

    /* 37. v0.9.27 BDC Sleep Guard & ReadOnlyDiag parked protection */
    await test('v0.9.27 BDC sleep guard & ReadOnlyDiag parked protection (no false silent lockout)', async () => {
        const cond = require(path.join(KIT_RT, 'condition'));
        const { ReadOnlyDiag } = require(path.join(KIT_RT, 'readonly-diag'));

        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'FAHREN' })), false);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'WOHNEN' })), false);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'PARKEN_BN_IO' })), true);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'PARKEN_BN_NIO' })), true);
        assert.strictEqual(cond.powerOn('FULL_ON_USER_ON'), true);
        assert.strictEqual(cond.powerOn('POWERDOWN_MODE_USER_OFF'), false);

        const origNow = Date.now;
        let fakeNow = 1000000;
        Date.now = () => fakeNow;
        try {
            const watches = {};
            const mockSignals = {
                watch(iface, _inst, h) { watches[iface] = h; return Promise.resolve({ shutdown() {} }); },
                proxy() { return Promise.resolve(null); },
                on() { return Promise.resolve(); },
                onAvailable() { return Promise.resolve(); },
            };
            const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
            const rod = new ReadOnlyDiag(mockSignals, noopLog, { silentAfter: 2 });
            await rod.init();
            watches[cond.IFACE].VehicleCondition({ statusConditionVehicle: 'PARKEN_BN_IO' });
            assert.strictEqual(rod.parked, false, 'before 60s grace elapses, parked must be false');
            fakeNow += 65000;
            assert.strictEqual(rod.parked, true, 'after 60s grace while PARKEN_BN_IO, parked must be true');

            const r1 = await rod.physical(0x18, 0x22, [0xF1, 0x90]);
            assert.strictEqual(r1, null, 'parked physical() must resolve null without sending');
            assert.strictEqual(rod.stats.sent, 0, 'parked physical() must not send on TASU');
            assert.strictEqual(rod.stats.missed, 0, 'parked physical() must not increment missed');
            assert.strictEqual(rod.misses[0x18] || 0, 0, 'parked physical() must not increment per-ECU misses');
            assert.strictEqual(rod.silent(0x18), false, 'parked physical() must not mark ECU silent');

            const disc = await rod.discover();
            assert.strictEqual(disc.size, 0, 'parked discover() must return empty map');
            assert.strictEqual(rod.stats.sent, 0);

            watches[cond.IFACE].VehicleCondition({ statusConditionVehicle: 'FAHREN' });
            assert.strictEqual(rod.parked, false, 'FAHREN must exit parked immediately');
        } finally {
            Date.now = origNow;
        }
    });

    /* 38. v0.9.27 Language normalization, detection priority & locale catalogs */
    await test('v0.9.27 i18n language auto-detection, BMW enum mapping & locale coverage', () => {
        const distKitDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit');
        const i18n = require(path.join(fs.existsSync(path.join(distKitDir, 'locale.json')) ? distKitDir : KIT_RT, 'i18n'));
        assert.strictEqual(i18n.normalizeLanguage('CHINESISCH_SIMPLE'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('KANTONESISCH_SIMPLE'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('CHINESISCH_TRADITIONELL'), 'zh-TW');
        assert.strictEqual(i18n.normalizeLanguage('ENGLISCH_UK'), 'en');
        assert.strictEqual(i18n.normalizeLanguage({ currentDisplayLanguage: 'CHINESISCH_SIMPLE' }), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('auto'), null);

        // Ensure mgu.js checks screen _TITLE StringBundle & ignores POSIX LANG=en_US.UTF-8 false-positive
        const mguSrc = fs.readFileSync(path.join(KIT_RT, 'mgu.js'), 'utf8');
        const detectSrc = fs.readFileSync(path.join(KIT_RT, 'lang-detect.js'), 'utf8');
        assert.ok(detectSrc.includes("'_TITLE'") && detectSrc.includes('SID_APP_LANG_DETECT'), 'lang-detect.js must probe screen _TITLE StringBundle');
        assert.ok(mguSrc.includes('_lastDetectedLang'), 'mgu.js must persist _lastDetectedLang');
        // Detection priority (kit/runtime/lang-detect.js): a Chinese answer from any probe beats the SDK's English
        // default fields, and LANG=en_US never decides the language on its own.
        const langDetect = require(path.join(KIT_RT, 'lang-detect'));
        const savedLang = process.env.LANG;
        const savedLcAll = process.env.LC_ALL;
        try {
            process.env.LANG = 'en_US.UTF-8';
            delete process.env.LC_ALL;
            const screens = [{ name: 'MAIN' }];
            const zhBundle = { getStringBundle: () => ({ getString: (k) => (k === 'SID_APP_LANG_DETECT' ? 'zh-CN' : '') }), getLanguage: () => 'en_GB' };
            const det1 = langDetect.detectSystemLanguageInfo({ language: 'en_GB' }, zhBundle, screens);
            assert.strictEqual(det1.lang, 'zh-CN');
            assert.strictEqual(det1.marker, true);
            const det2 = langDetect.detectSystemLanguageInfo({ language: 'en_GB' }, null, screens);
            assert.strictEqual(det2.lang, 'en');
            assert.strictEqual(det2.marker, false, 'an SDK default field is weak evidence');
            assert.strictEqual(langDetect.detectSystemLanguageInfo({}, null, screens).lang, null, 'LANG=en_US alone must not resolve a language');
            process.env.LANG = 'zh_CN.UTF-8';
            assert.strictEqual(langDetect.detectSystemLanguageInfo({}, null, screens).lang, 'zh-CN');
            const enBundle = { getStringBundle: () => ({ getString: (k) => (k === 'SID_APP_LANG_DETECT' ? 'en' : '') }) };
            assert.strictEqual(langDetect.detectSystemLanguageInfo({}, enBundle, screens).lang, 'en',
                'the text file the HMI loaded outranks a Chinese process environment');
        } finally {
            if (savedLang === undefined) delete process.env.LANG; else process.env.LANG = savedLang;
            if (savedLcAll !== undefined) process.env.LC_ALL = savedLcAll;
        }
        // Wider HMI spellings: SDK text-file names, Cantonese, numbers through an enum table
        assert.strictEqual(i18n.normalizeLanguage('zh_Hans_CN'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('zh_yue_Hans_CN'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('zh_yue_Hant_CN'), 'zh-TW');
        assert.strictEqual(i18n.normalizeLanguage('ENGLISCH__US'), 'en');
        assert.strictEqual(i18n.normalizeLanguage(7), null, 'a wire number needs the enum table');
        const table = i18n.findLanguageEnum({ types: { Language: [{ name: 'DEUTSCH', value: 0 }, { name: 'CHINESISCH_SIMPLE', value: 7 }] } });
        assert.deepStrictEqual(i18n.classifyLanguage(7, table), { lang: 'zh-CN', kind: 'enum-number', name: 'CHINESISCH_SIMPLE' });
        assert.strictEqual(i18n.classifyLanguage('7', table).lang, 'zh-CN');

        const cn = JSON.parse(fs.readFileSync(path.join(KIT_RT, 'locales', 'zh-CN.json'), 'utf8'));
        const tw = JSON.parse(fs.readFileSync(path.join(KIT_RT, 'locales', 'zh-TW.json'), 'utf8'));
        ['Oil red warning temp', 'Coolant red warning temp', 'Gearbox red warning temp', 'Media card show album line',
            'EV REGEN', 'GAS ENGINE', 'SAILING  -  COASTING FREE', 'CHECK', 'Since start'].forEach((k) => {
            assert.ok(Object.prototype.hasOwnProperty.call(cn, k) && cn[k], 'zh-CN missing key: ' + k);
            assert.ok(Object.prototype.hasOwnProperty.call(tw, k) && tw[k], 'zh-TW missing key: ' + k);
        });
    });

    /* 39. v0.9.27 Right Media progress bar (ICE orange vs EV cyan) & album line */
    await test('v0.9.27 Right Media bar color adapts to ICE orange vs EV/PHEV cyan + 3-line album', () => {
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-media-col-'));
        const rMed = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });
        const cvIce = new Canvas(536, 520);
        const cvEv = new Canvas(536, 520);
        const mediaObj = {
            active: true, playing: true, title: 'Midnight City', artist: 'M83', album: 'Hurry Up, We\'re Dreaming',
            totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, source: 'CarPlay',
        };
        rMed._paintRightMedia(cvIce, mediaObj, null, 1244, 88, false, { isIce: true, showAlbum: true });
        rMed._paintRightMedia(cvEv, mediaObj, null, 1244, 88, false, { isIce: false, showAlbum: false });

        // Sample progress bar filled region (barX0=42..220 at y=428, shifted UP 16px from 444)
        let iceOrangePx = 0;
        let evCyanPx = 0;
        let oldZonePx = 0;
        for (let x = 60; x < 180; x++) {
            const oi = (428 * 536 + x) * 4;
            if (cvIce.d[oi + 3] > 200 && cvIce.d[oi] > 220 && cvIce.d[oi + 1] >= 90 && cvIce.d[oi + 1] <= 150 && cvIce.d[oi + 2] < 60) iceOrangePx++;
            if (cvEv.d[oi + 3] > 200 && cvEv.d[oi] < 100 && cvEv.d[oi + 1] > 180 && cvEv.d[oi + 2] > 220) evCyanPx++;
            if (cvIce.d[(444 * 536 + x) * 4 + 3] > 0) oldZonePx++;
        }
        assert(iceOrangePx > 80, 'ICE Media progress bar must render BMW orange pixels, got ' + iceOrangePx);
        assert(evCyanPx > 80, 'EV/PHEV Media progress bar must render cyan pixels, got ' + evCyanPx);
        assert.strictEqual(oldZonePx, 0, 'Raised progress bar must leave old y=444 zone clear');

        // Verify 3-line mode leaves clean transparent gap between OEM cover bottom (y=274) and title top (y>=288)
        let gapPx = 0;
        for (let y = 276; y <= 283; y++) {
            for (let x = 100; x < 340; x++) {
                if (cvIce.d[(y * 536 + x) * 4 + 3] > 0) gapPx++;
            }
        }
        assert.strictEqual(gapPx, 0, '3-line Media title must not overlap OEM cover bottom (gap y=276..283 must be empty), got ' + gapPx);
        rMed.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 40. v0.9.27 Curved Efficiency widget (BEV / PHEV / ICE) & ResetLogic3 decoding */
    await test('v0.9.27 Curved Efficiency boomerang widget (BEV/PHEV/ICE) & ResetLogic3', () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { decodeResetLogicData, RegenTracker } = require(path.join(APP_DIR, 'signals'));
        const { formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));

        const rl = decodeResetLogicData({
            activeResetLogic: 4,
            bcUnits: { averageConsumptionCombustion: 1, averageConsumptionElectric: 1, tachoDigital: 1 },
            bcData3: [{
                resetOption: 4,
                consumptionCombustionAverageDigit: 72,
                consumptionElectricAverageDigit: 168,
                counterDistanceEDrive: 245,
                counterDistanceCoasting: 42,
                counterDistance: 342,
                speedAverage: 480,
            }],
        }, unitsMod.METRIC_PRESET);
        assert.strictEqual(rl.resetLabel, 'SINCE START');
        assert(Math.abs(rl.avgFuelL100 - 7.2) < 0.05);
        assert(Math.abs(rl.avgEvKmPerKwh - (100 / 16.8)) < 0.05);
        assert(Math.abs(rl.edriveDistKm - 24.5) < 0.05);
        assert(Math.abs(rl.coastingDistKm - 4.2) < 0.05);

        const rt = new RegenTracker();
        rt.update(-18, 6, 60, 'D', 1000);
        rt.update(-18, 6, 55, 'D', 3000);
        assert.strictEqual(rt.pct(), 75);

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-eff-'));
        const rEff = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });
        const baseTel = {
            frangeKm: 420, erangeKm: 65, tripDistKm: 34.2, tripMinutes: 42,
            bcEdriveKm: 18.4, bcCoastingKm: 3.1, bcAvgSpeedKmh: 52, bcResetLabel: 'Since start',
            avgFuelL100: 7.4, avgEvKmPerKwh: 5.8, hvKw: -12, regenRecoveryPct: 38,
        };
        const cvIceEff = new Canvas(536, 520);
        const cvPhevEff = new Canvas(536, 520);
        const cvBevEff = new Canvas(536, 520);
        rEff._paintRightTrip(cvIceEff, Object.assign({}, baseTel, { hvKw: null }), { value: '6.8', unit: 'L/100' }, { vehicleType: 'ice', isEv: false, mode: 'gas_warm' }, unitsMod.METRIC_PRESET, { fuelLPer100km: 6.8, isDfco: false, tripAvgFuelL100: 7.4 });
        rEff._paintRightTrip(cvPhevEff, baseTel, { value: '6.2', unit: 'km/kWh' }, { vehicleType: 'phev', isEv: true, mode: 'ev_regen' }, unitsMod.METRIC_PRESET, { evKmPerKwh: 6.2, isDfco: false });
        rEff._paintRightTrip(cvBevEff, baseTel, { value: '6.4', unit: 'km/kWh' }, { vehicleType: 'bev', isEv: true, mode: 'ev_drive' }, unitsMod.METRIC_PRESET, { evKmPerKwh: 6.4, isDfco: false });

        const countNz = (cv) => { let n = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 0) n++; return n; };
        assert(countNz(cvIceEff) > 15000 && countNz(cvPhevEff) > 15000 && countNz(cvBevEff) > 15000, 'Curved Efficiency gauge must paint across ICE/PHEV/BEV');
        assert.ok(formatEfficiencyStatus({ sailing: true }, {}, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET).text.length > 0);
        rEff.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 41. v0.9.27 Vehicle Health schematic & custom red warning temps */
    await test('v0.9.27 Vehicle Health top-down schematic & custom bottom-left red warning thresholds', () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { getCarTopSchematic } = require(path.join(APP_DIR, 'car_schematic'));
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { formatCornerRightMetric, resolveTempThresholds } = require(path.join(APP_DIR, 'overlay_renderer'));

        const schem = getCarTopSchematic();
        assert(schem && schem.w === 108 && schem.h === 216 && schem.d.length === 108 * 216 * 4, 'Car schematic must render 108x216 RGBA sprite');

        const customThresh = resolveTempThresholds({ coldOilC: 70, oilWarnC: 110, coolantWarnC: 100, gearboxWarnC: 95 });
        assert.strictEqual(customThresh.oilWarnC, 110);
        assert.strictEqual(customThresh.coolantWarnC, 100);
        assert.strictEqual(customThresh.gearboxWarnC, 95);

        const gbxRight = formatCornerRightMetric({ gearboxOilC: 96 }, unitsMod.METRIC_PRESET, 'gbx', customThresh);
        assert.strictEqual(gbxRight.col, '#ef4444', 'GBX corner_right must turn red at custom gearboxWarnC=95');
        const gbxAlert = detectAnomaly({ gearboxOilC: 96 }, unitsMod.METRIC_PRESET, {}, 5000, { gearboxWarnC: 95 });
        assert(gbxAlert && gbxAlert.id === 'gbox', 'detectAnomaly must respect custom gearboxWarnC=95');

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-health-'));
        const rH = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });

        // Bottom-left & map-left red pixel check at custom thresholds
        const cvCl = new Canvas(132, 68);
        const cvMl = new Canvas(148, 70);
        rH._paintCornerLeft(cvCl, { oilTempC: 112, coolantTempC: 102, gearboxOilC: 97 }, unitsMod.METRIC_PRESET, 'oil_cool', customThresh, false);
        rH._paintMapLeft(cvMl, { oilTempC: 112, coolantTempC: 102, gearboxOilC: 97 }, unitsMod.METRIC_PRESET, 'oil_gbx', customThresh);
        const countRedPx = (cv) => {
            let n = 0;
            for (let i = 0; i < cv.d.length; i += 4) if (cv.d[i + 3] > 180 && cv.d[i] > 210 && cv.d[i + 1] < 100 && cv.d[i + 2] < 100) n++;
            return n;
        };
        assert(countRedPx(cvCl) > 40, 'corner_left must render red digits when oil/coolant exceed custom warn thresholds');
        assert(countRedPx(cvMl) > 40, 'map_left must render red digits when oil/gbx exceed custom warn thresholds');

        // Vehicle Health normal views (PHEV / ICE / BEV) + TPMS alert view
        const cvHealthPhev = new Canvas(536, 520);
        const cvHealthIce = new Canvas(536, 520);
        const cvHealthBev = new Canvas(536, 520);
        const tpmsSample = {
            FL: { pressureBar: 2.5, targetBar: 2.5, tempC: 32 },
            FR: { pressureBar: 2.5, targetBar: 2.5, tempC: 33 },
            RL: { pressureBar: 2.7, targetBar: 2.7, tempC: 34 },
            RR: { pressureBar: 2.7, targetBar: 2.7, tempC: 34 },
        };
        rH._paintRightTpmsAlerts(cvHealthPhev, { tpms: tpmsSample, v12: 14.1, soc12: 88, hvVolts: 356, battTempC: 24, gearboxOilC: 68 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'phev' }, thresholds: customThresh });
        rH._paintRightTpmsAlerts(cvHealthIce, { tpms: tpmsSample, v12: 14.2, soc12: 91, oilTempC: 98, gearboxOilC: 82 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'ice' }, thresholds: customThresh });
        rH._paintRightTpmsAlerts(cvHealthBev, { tpms: tpmsSample, v12: 14.0, soc12: 90, hvVolts: 398, battTempC: 26, hvSocPct: 78, erangeKm: 320 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'bev' }, thresholds: customThresh });
        const countNz = (cv) => { let n = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 0) n++; return n; };
        assert(countNz(cvHealthPhev) > 15000 && countNz(cvHealthIce) > 15000 && countNz(cvHealthBev) > 15000, 'Vehicle Health must render schematic + vitals cleanly across PHEV/ICE/BEV');

        rH.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 42. v0.9.28 Media pause/disconnect/Android Auto & Efficiency card polish */
    await test('v0.9.28 media pause freeze, disconnect reset, Android Auto metadata/cover & Efficiency polish', async () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { imageSize } = require(path.join(APP_DIR, 'image_decode'));
        const { decodeResetLogicData } = require(path.join(APP_DIR, 'signals'));
        const { formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Pause-at-boot stays frozen; play advances; pause + re-emitted HmiMediaState metadata stays frozen; numeric 0 / IDLE pauses; silent pause works without >=2 ticks
        const mtP = new MediaTracker();
        mtP.feedHmiMetadata({ firstLineText: 'Song P', firstLineType: 3, secondLineText: 'Artist P', secondLineType: 1, trackId: 10 }, 1000);
        mtP.feedHmiProgress({ elapsed: 40, total: 200, hasProgress: true }, 1000);
        const bootPaused1 = mtP.snapshot(1000, false);
        const bootPaused2 = mtP.snapshot(6000, false);
        assert.strictEqual(bootPaused1.playing, false, 'Fresh MediaTracker must start paused until playback confirmed');
        assert(Math.abs(bootPaused2.elapsedSec - 40) < 0.01, 'Boot-paused progress bar must NOT advance');

        mtP.feedMediaPlayerState('PLAYER_STATE_PLAY', 7000, 'CarPlayMedia');
        mtP.feedMediaPlayerMetadata([{ key: 3, value: 'Song P' }, { key: 5, value: 'Artist P' }], 7000, 'CarPlayMedia');
        mtP.feedMediaPlayerTime({ elapsed: 40000, total: 200000 }, 7000, 'CarPlayMedia');
        const playingSnap = mtP.snapshot(10000, false);
        assert.strictEqual(playingSnap.playing, true);
        assert(playingSnap.elapsedSec > 42.5, 'Playing track must advance progress');

        mtP.feedMediaPlayerState('PLAYER_STATE_PAUSE', 10000, 'CarPlayMedia');
        // Re-emitted HmiMediaState metadata on pause must NOT flip playing back to true!
        mtP.feedHmiMetadata({ firstLineText: 'Song P', firstLineType: 3, secondLineText: 'Artist P', secondLineType: 1, trackId: 10 }, 10200);
        const pAfter1 = mtP.snapshot(10500, false);
        const pAfter2 = mtP.snapshot(18000, false);
        assert.strictEqual(pAfter1.playing, false, 'Re-emitted HMI metadata after PAUSE must stay paused');
        assert(Math.abs(pAfter2.elapsedSec - pAfter1.elapsedSec) < 0.01, 'Progress bar must remain frozen after pause + HMI metadata re-emit');

        mtP.feedMediaPlayerState(1, 19000, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(19500, false).playing, true);
        mtP.feedMediaPlayerState({ playerState: 0 }, 20000, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(20500, false).playing, false, 'Numeric 0 (STOPPED/IDLE) playerState must set playing=false');
        mtP.feedMediaPlayerState('PLAYER_STATE_PLAY', 21000, 'CarPlayMedia');
        mtP.feedMediaPlayerState('IDLE', 21500, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(22000, false).playing, false, 'String IDLE playerState must set playing=false');
        mtP.stop();

        // Silent pause freezes even when _hmiProgAdvCount === 1 (single advancing pair after track switch)
        const mtSil1 = new MediaTracker();
        mtSil1.feedHmiMetadata({ firstLineText: 'OneTick', firstLineType: 3, secondLineText: 'Art', secondLineType: 1, trackId: 2 }, 1000);
        mtSil1.feedHmiProgress({ elapsed: 5, total: 180, hasProgress: true }, 1000);
        mtSil1.feedHmiProgress({ elapsed: 6, total: 180, hasProgress: true }, 2000);
        assert.strictEqual(mtSil1.snapshot(3000, false).playing, true);
        assert.strictEqual(mtSil1.snapshot(6000, false).playing, false, 'Silent pause must freeze after >=3.5s even with _hmiProgAdvCount=1');
        mtSil1.stop();

        // 2. Full disconnect resets active=false after 5s hold even if stale MediaPlayer & hmiMain exist
        const mtDisc = new MediaTracker();
        mtDisc.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'CarPlayMedia');
        mtDisc.feedMediaPlayerMetadata([{ key: 3, value: 'Last Song' }, { key: 5, value: 'Last Artist' }, { key: 7, value: 'Last Album' }], 1000, 'CarPlayMedia');
        mtDisc.feedHmiMainMenuMetadata({ firstLineText: 'Last Artist', secondLineText: 'Last Album', thirdLineText: 'Last Song' });
        mtDisc.feedHmiMetadata({ firstLineText: 'Last Song', firstLineType: 3, secondLineText: 'Last Artist', secondLineType: 1, trackId: 5 }, 1000);
        mtDisc.feedMediaPlayerState('PLAYER_STATE_PAUSE', 2000, 'CarPlayMedia');
        mtDisc.feedHmiMetadata({ firstLineText: '', secondLineText: '' }, 2000);
        assert.strictEqual(mtDisc.snapshot(5500, false).active, true, 'Within 5s disconnect hold, keep previous track');
        const discSnap = mtDisc.snapshot(7500, false);
        assert.strictEqual(discSnap.active, false, 'After >=5s empty HMI with no playing MediaPlayer, must reset to No Media Playing');
        assert.strictEqual(discSnap.title, '');
        assert.strictEqual(discSnap.cover, null);
        mtDisc.stop();

        // 3. Android Auto: 3-row Title/Artist/Album keeps title != album, refreshes album without stale m.album, accepts totalSize:0 & file:/// cover & FF FF JPEG
        const aaParsed = parseHmiPlayerMetadata({
            firstLineText: 'Song AA',
            firstLineType: 0,
            secondLineText: 'Artist AA',
            secondLineType: 1,
            threeRowText: 'Song AA\nArtist AA\nAlbum AA',
            uiType: 2,
            trackId: 1,
        });
        assert.strictEqual(aaParsed.title, 'Song AA', 'Android Auto 3-row title must NOT become album');
        assert.strictEqual(aaParsed.artist, 'Artist AA');
        assert.strictEqual(aaParsed.album, 'Album AA', 'Android Auto 3-row album must be extracted from 3rd line');

        const mtAa = new MediaTracker();
        // Stale non-playing CarPlayMedia with an old album must NOT stick onto Android Auto tracks!
        mtAa.feedMediaPlayerState('PLAYER_STATE_PAUSE', 500, 'CarPlayMedia');
        mtAa.feedMediaPlayerMetadata([{ key: 3, value: 'Old CarPlay' }, { key: 5, value: 'Old Artist' }, { key: 7, value: 'Stuck Album' }], 500, 'CarPlayMedia');
        mtAa.feedHmiMetadata({ firstLineText: 'AA Track 1', firstLineType: 0, secondLineText: 'AA Singer 1', secondLineType: 1, threeRowText: 'AA Track 1\nAA Singer 1\nAA Album 1', trackId: 1 }, 2000);
        assert.strictEqual(mtAa.snapshot(2100, false).album, 'AA Album 1', 'Album must come from active AA track, not stale CarPlayMedia');
        mtAa.feedHmiMetadata({ firstLineText: 'AA Track 2', firstLineType: 0, secondLineText: 'AA Singer 2', secondLineType: 1, threeRowText: 'AA Track 2\nAA Singer 2\nAA Album 2', trackId: 2 }, 4000);
        assert.strictEqual(mtAa.snapshot(4100, false).album, 'AA Album 2', 'Album must refresh cleanly on track change');

        // Cover with totalSize:0 & valid PNG bytes must decode (not be dropped!)
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        assert.strictEqual(mtAa.feedHmiCoverArt({ totalSize: 0, offset: 0, coverArt: iconPng }, true), true, 'Valid single-shot cover with totalSize:0 must decode');
        assert(mtAa.cover && mtAa.cover.w === 176);

        // Cover with file:/// URI must load
        const tmpAaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-aa-cov-'));
        const aaCovPath = path.join(tmpAaDir, 'aa_cover.png');
        fs.writeFileSync(aaCovPath, iconPng);
        const mtAaUri = new MediaTracker();
        assert.strictEqual(mtAaUri.feedHmiCoverArt({ coverArtUri: 'file:///' + aaCovPath.replace(/\\/g, '/').replace(/^\//, '') }, true), true);
        await new Promise((res) => setTimeout(res, 60));
        if (process.platform !== 'win32') {
            assert(mtAaUri.cover && mtAaUri.cover.w === 176);
        }
        mtAaUri.stop();
        fs.rmSync(tmpAaDir, { recursive: true, force: true });
        mtAa.stop();

        // JPEG with 0xFF 0xFF padding bytes before SOF0 must parse dimensions cleanly
        const jpegPad = Buffer.from([0xFF, 0xD8, 0xFF, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0x00, 0x00]);
        const jDim = imageSize(jpegPad);
        assert(jDim && jDim.kind === 'jpeg' && jDim.w === 256 && jDim.h === 256, 'JPEG with 0xFF fill bytes must parse SOF dimensions');

        // 4. Efficiency card: ResetLogic3 dateTimeTrip:{hour:0,minute:0} ignored; ICE status returns null (no duplicate AVG SPEED); display damper throttles to 750ms
        const rlZero = decodeResetLogicData({
            activeResetLogic: 4,
            bcUnits: { averageConsumptionCombustion: 1, tachoDigital: 1 },
            bcData3: [{
                resetOption: 4,
                consumptionCombustionAverageDigit: 85,
                counterDistance: 342,
                speedAverage: 520,
                dateTimeTrip: { hour: 0, minute: 0 },
            }],
        }, unitsMod.METRIC_PRESET);
        assert.strictEqual(rlZero.tripMinutes, null, 'ResetLogic3 dateTimeTrip (reset timestamp) must NOT set tripMinutes=0');

        const effHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')),
            settings: { get: (k) => (k === 'demo' ? 'off' : undefined) },
            signals: { watch: () => Promise.resolve({ shutdown() {} }) },
        });
        effHub.live.bcTripDistKm = 34.2;
        effHub.live.rlAvgSpeedKmh = 52;
        effHub.live.tripMinutes = 0; // stale 0 from KombiIF
        const effSnap = effHub.snapshot(Date.now());
        assert.strictEqual(effSnap.tripMinutes, 39, 'tripMinutes must fall back to tripDistKm/avgSpeedKmh*60 (39 min) when KombiIF is 0');
        effHub.stop();

        assert.strictEqual(formatEfficiencyStatus({ bcAvgSpeedKmh: 52 }, { isDfco: false }, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET), null,
            'ICE normal driving must return null status (no duplicate upper AVG SPEED)');
        assert.ok(formatEfficiencyStatus({ bcAvgSpeedKmh: 52 }, { isDfco: true }, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET).text.length > 0,
            'ICE DFCO coasting must still show status');

        const tmpEffD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-eff-damp-'));
        const rDamp = new OverlayRenderer({ allowPanel: true, wazeStatusPath: path.join(tmpEffD, 'w.json'), nativeZoomPath: path.join(tmpEffD, 'z') });
        const iceProf = { vehicleType: 'ice', isEv: false };
        const d0 = rDamp._smoothTripEfficiency({ fuelLPer100km: 8.0, isDfco: false }, iceProf, 1000);
        const d1 = rDamp._smoothTripEfficiency({ fuelLPer100km: 14.0, isDfco: false }, iceProf, 1250); // +250ms: bar moves smoothly (10.28), number holds (8.0)
        const d2 = rDamp._smoothTripEfficiency({ fuelLPer100km: 14.0, isDfco: false }, iceProf, 1650); // +650ms >= 600ms: number updates to smoothed bar
        const dStop = rDamp._smoothTripEfficiency({ fuelLPer100km: null, isDfco: false }, iceProf, 1800); // stopped -> both immediate
        assert(Math.abs(d0.fuelLPer100km - 8.0) < 0.01 && Math.abs(d0.fuelBarLPer100km - 8.0) < 0.01);
        assert(d1.fuelBarLPer100km > 9.5 && d1.fuelBarLPer100km < 11.0, 'Curved bar must respond smoothly at 250ms, got ' + d1.fuelBarLPer100km);
        assert(Math.abs(d1.fuelLPer100km - 8.0) < 0.01, 'Within 600ms window, numeric readout must hold steady');
        assert(d2.fuelLPer100km > 11.0 && Math.abs(d2.fuelLPer100km - d2.fuelBarLPer100km) < 0.01, 'After 600ms, numeric readout must sync to smoothed bar value, got ' + d2.fuelLPer100km);
        assert.strictEqual(dStop.fuelLPer100km, null, 'Stopped (---) transition must update numeric immediately');
        assert.strictEqual(dStop.fuelBarLPer100km, null, 'Stopped (---) transition must update curved bar immediately');
        rDamp.close();
        fs.rmSync(tmpEffD, { recursive: true, force: true });
    });

    /* 44. v0.9.30 FullView right-wing scrim: dark panel under the right widget only over the live map */
    await test('v0.9.30 right-wing scrim over the FullView map (readability), off elsewhere', () => {
        const ov = require(path.join(APP_DIR, 'overlay_renderer'));
        const host = { x: 144, y: 76, w: 1632, h: 540 };
        assert.strictEqual(ov.resolveWingScrimAlpha('auto', true), 215);
        assert.strictEqual(ov.resolveWingScrimAlpha('strong', true), 235);
        assert.strictEqual(ov.resolveWingScrimAlpha('light', true), 180);
        assert.strictEqual(ov.resolveWingScrimAlpha('off', true), 0);
        assert.strictEqual(ov.resolveWingScrimAlpha('auto', false), 0, 'no map under the widget: no scrim');
        assert.strictEqual(ov.resolveWingScrimAlpha(undefined, true), 215);
        // the JS mask port: opaque map under the widget's text, none outside the hosted rect
        assert(ov.fullviewMapAlphaAt(1464, 300, 52, host) > 0.99);
        assert.strictEqual(ov.fullviewMapAlphaAt(1800, 300, 52, host), 0);
        const w = RIGHT_WIDGET_BASE.w, h = RIGHT_WIDGET_BASE.h;
        const buf = ov.buildWingScrim(w, h, 1244, 88, 215, 52, host);
        const aAt = (x, y) => buf[(y * w + x) * 4 + 3];
        assert(aAt(213, 262) >= 210, 'scrim core behind the text, got ' + aAt(213, 262));
        assert(aAt(0, 262) <= 10, 'no hard seam where the map continues left of the widget, got ' + aAt(0, 262));
        assert(aAt(30, 262) > 150, 'left ramp reaches full strength quickly, got ' + aAt(30, 262));
        // pixels where the KOMBI shows through (map alpha 0) stay untouched
        let dimmedOverKombi = 0;
        for (let y = 0; y < h; y += 2) {
            for (let x = 0; x < w; x += 2) {
                if (ov.fullviewMapAlphaAt(1244 + x + 0.5, 88 + y + 0.5, 52, host) === 0 && aAt(x, y) > 0) dimmedOverKombi++;
            }
        }
        assert.strictEqual(dimmedOverKombi, 0, 'scrim must not dim stock KOMBI graphics outside the map');
        let overBright = 0;
        for (let y = 0; y < h; y += 3) {
            for (let x = 0; x < w; x += 3) {
                const bright = ov.fullviewMapAlphaAt(1244 + x + 0.5, 88 + y + 0.5, 52, host, 1);
                if (aAt(x, y) > 215 * bright + 2) overBright++;
            }
        }
        assert.strictEqual(overBright, 0, 'scrim never covers more than the map does on a bright picture');

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-scrim-'));
        const mk = () => new OverlayRenderer({ allowPanel: true, wazeStatusPath: path.join(tmpD, 'w.json'), nativeZoomPath: path.join(tmpD, 'z') });
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.5 },
            telemetry: { speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4,
                media: { active: true, everActive: true, playing: true, title: 'Song', artist: 'Artist', trackSinceMs: 1000, bcStep: 0 } },
        };
        const cfg = { enabled: true, mapHostMode: 'fullview_dials', widgetMedia: true, widgetTrip: false, widgetTpms: false, mediaBackdrop: false };
        const rOn = mk();
        rOn.render(model, cfg, 1000);
        const cvOn = rOn.layers.right_widget.cv;
        assert(cvOn.d[(262 * cvOn.w + 60) * 4 + 3] >= 200, 'default FullView: scrim behind the media card');
        const rOff = mk();
        rOff.render(model, Object.assign({}, cfg, { rightWidgetScrim: 'off' }), 1000);
        const cvOff = rOff.layers.right_widget.cv;
        assert.strictEqual(cvOff.d[(262 * cvOff.w + 60) * 4 + 3], 0, "rightWidgetScrim 'off' keeps the old transparent background");
        const rCenter = mk();
        rCenter.render(model, Object.assign({}, cfg, { mapHostMode: 'center_panel' }), 1000);
        const cvC = rCenter.layers.right_widget && rCenter.layers.right_widget.cv;
        assert(!cvC || cvC.d[(262 * cvC.w + 60) * 4 + 3] === 0, 'center_panel has no map under the widget: no scrim');
        // turning it off repaints at once
        rOn.render(model, Object.assign({}, cfg, { rightWidgetScrim: 'off' }), 1100);
        assert.strictEqual(rOn.layers.right_widget.cv.d[(262 * cvOn.w + 60) * 4 + 3], 0);
        [rOn, rOff, rCenter].forEach((r) => r.close());

        // Every page keeps the scrim under its text: the glow and wing backdrops blend over it (no lighter holes)
        const rPages = mk();
        const pageCv = new Canvas(w, h);
        rPages._syncWingScrim(pageCv, { x: 1244, y: 88 }, 215);
        const scrimBuf = rPages._wingScrim.buf;
        const holes = (cv) => {
            let n = 0;
            for (let i = 3; i < scrimBuf.length; i += 4) if (scrimBuf[i] >= 200 && cv.d[i] < 190) n++;
            return n;
        };
        const tel = { speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4, soc: 64, hvKw: 12, battTempC: 24,
            tpms: { FL: { pressureBar: 2.4, targetBar: 2.4, tempC: 26 }, FR: { pressureBar: 2.4, targetBar: 2.4, tempC: 27 },
                RL: { pressureBar: 2.6, targetBar: 2.6, tempC: 25 }, RR: { pressureBar: 2.6, targetBar: 2.6, tempC: 26 } } };
        const phev = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, alert: null };
        rPages._paintRightTrip(pageCv, tel, { value: '5.4', unit: 'mi/kWh' }, phev, unitsMod.METRIC_PRESET, { evKmPerKwh: 6.1 });
        assert.strictEqual(holes(pageCv), 0, 'trip page keeps the scrim');
        rPages._paintRightTpmsAlerts(pageCv, tel, null, unitsMod.METRIC_PRESET, { profile: phev });
        assert.strictEqual(holes(pageCv), 0, 'vehicle health page keeps the scrim');
        rPages._paintRightTpmsAlerts(pageCv, tel, { id: 'tpms', severity: 'red', corner: 'FL', label: 'FL 1.4b', title: 'TIRE FLAT - CRITICAL',
            heroVal: '1.4 bar', detail: 'Front Left', advice: 'Stop safely' }, unitsMod.METRIC_PRESET, { profile: phev });
        assert.strictEqual(holes(pageCv), 0, 'tyre alert page keeps the scrim');
        rPages._paintRightCharging(pageCv, { active: true, finishTimeText: '16:35', remainText: '2h 9m', remainMin: 129, chargeKw: 3.6 }, tel, unitsMod.METRIC_PRESET);
        assert.strictEqual(holes(pageCv), 0, 'charging page keeps the scrim');
        rPages._paintRightMedia(pageCv, { active: true, playing: true, title: 'Blinding Lights', artist: 'The Weeknd', remainSec: 120, totalSec: 200 },
            null, 1244, 88, true, {});
        assert.strictEqual(holes(pageCv), 0, 'media page without a cover keeps the scrim under its glow');

        // A long title resting between marquee passes stays in its clipped strip (not centred across the canvas)
        const { computeTitleMarquee: ctm } = require(path.join(APP_DIR, 'media_tracker'));
        const longT = 'An Extremely Long Song Title That Cannot Fit Inside The Right Widget Card At Any Size';
        const probeInfo = ctm(pageCv, longT, 392, [38, 35, 32], 32, 0);
        const cyc = 750 + Math.max(900, Math.round((probeInfo.overflow / 75) * 1000)) + 950 + Math.max(700, Math.round((probeInfo.overflow / 95) * 1000));
        const restInfo = ctm(pageCv, longT, 392, [38, 35, 32], 32, 2 * cyc + 5000);
        assert.strictEqual(restInfo.resting, true);
        const titleCv = new Canvas(w, h);
        rPages._drawMarqueeTitle(titleCv, restInfo, 220, 324, 392);
        let outside = 0;
        for (let y = 270; y < 345; y++) {
            for (let x = 0; x < w; x++) {
                if ((x < 20 || x > 420) && titleCv.d[(y * w + x) * 4 + 3] > 0) outside++;
            }
        }
        assert.strictEqual(outside, 0, 'resting title stays inside the 392 px strip');
        rPages.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 45. v0.9.30 Chinese labels for the corner tags, charge time left and media source */
    await test('v0.9.30 zh labels: corner tags, charging time left, media source names', () => {
        const i18nMod = require(path.join(KIT_RT, 'i18n'));
        const ov = require(path.join(APP_DIR, 'overlay_renderer'));
        const drawn = [];
        const origText = Canvas.prototype.text;
        Canvas.prototype.text = function (str) { drawn.push(String(str)); return origText.apply(this, arguments); };
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-zh-'));
        try {
            i18nMod.setLanguage('zh-CN');
            assert.strictEqual(ov.formatChargeRemaining(102, '1h 42m'), '\u5269\u4f59 1\u5c0f\u65f642\u5206');
            assert.strictEqual(ov.formatChargeRemaining(45, '45m'), '\u5269\u4f59 45\u5206');
            assert.strictEqual(ov.formatChargeRemaining(120, '2h'), '\u5269\u4f59 2\u5c0f\u65f6');
            assert.strictEqual(ov.mediaSourceLabel('Bluetooth'), '\u84dd\u7259');
            assert.strictEqual(ov.mediaSourceLabel('Android Auto'), 'Android Auto', 'brand names stay, never "Android \u81ea\u52a8"');
            assert.strictEqual(ov.mediaSourceLabel('HMI'), '\u5a92\u4f53');
            const r = new OverlayRenderer({ allowPanel: true, wazeStatusPath: path.join(tmpD, 'w.json'), nativeZoomPath: path.join(tmpD, 'z') });
            const model = {
                units: unitsMod.METRIC_PRESET,
                profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
                efficiency: { fuelLPer100km: 7.5 },
                telemetry: { speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4, gearboxOilC: 82, iatC: 25, oilTempC: 95, coolantC: 90 },
            };
            ['gbx', 'iat', 'batt', 'soc'].forEach((m, i) => {
                r.render(model, { enabled: true, mapHostMode: 'center_panel', cornerRightDisplay: m }, 1000 + i * 100);
            });
            ['GBX', 'IAT', 'BAT', 'SOC'].forEach((tag) => {
                assert(drawn.indexOf(tag) < 0, 'corner tag ' + tag + ' must be translated in zh-CN');
            });
            assert(drawn.indexOf('\u6ce2\u7bb1') >= 0 && drawn.indexOf('\u8fdb\u6c14') >= 0, 'zh corner tags drawn');
            r.close();
            i18nMod.setLanguage('en');
            assert.strictEqual(ov.formatChargeRemaining(102, '1h 42m'), '1h 42m remaining');
            assert.strictEqual(ov.mediaSourceLabel('Bluetooth'), 'Bluetooth');
            assert.strictEqual(ov.mediaSourceLabel('HMI'), 'Media');
        } finally {
            Canvas.prototype.text = origText;
            i18nMod.setLanguage('en');
            fs.rmSync(tmpD, { recursive: true, force: true });
        }
    });

    /* 46. v0.9.30 Long titles scroll in bursts, not for the whole track */
    await test('v0.9.30 title marquee rests after two passes, then one pass every 20 s', () => {
        const { computeTitleMarquee } = require(path.join(APP_DIR, 'media_tracker'));
        const cv = new Canvas(536, 520);
        const longTitle = 'An Extremely Long Song Title That Cannot Fit Inside The Right Widget Card At Any Size';
        const first = computeTitleMarquee(cv, longTitle, 392, [38, 35, 32], 32, 1800);
        assert.strictEqual(first.scrolling, true);
        const overflow = first.overflow;
        const cycle = 750 + Math.max(900, Math.round((overflow / 75) * 1000)) + 950 + Math.max(700, Math.round((overflow / 95) * 1000));
        assert.strictEqual(computeTitleMarquee(cv, longTitle, 392, [38, 35, 32], 32, cycle + 1800).scrolling, true, 'second pass scrolls');
        const rest = computeTitleMarquee(cv, longTitle, 392, [38, 35, 32], 32, 2 * cycle + 5000);
        assert.strictEqual(rest.scrolling, false, 'rests after two passes');
        assert.strictEqual(rest.offsetPx, 0);
        assert.strictEqual(computeTitleMarquee(cv, longTitle, 392, [38, 35, 32], 32, 2 * cycle + 20000 + 1800).scrolling, true, 'one pass after the idle gap');
    });

    /* 47. v0.9.30 Startup: no demo values on a head unit at boot; first frame on cluster-render ready */
    await test('v0.9.30 startup: demo auto waits for real signals on a head unit, host and first tick wait for ready', async () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const values = { demo: 'auto', enabled: true };
        const mkHub = (signals) => new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values, get: (k) => values[k] },
            signals,
        }, { ipcDir: path.join(os.tmpdir(), 'nonexistent-ipc-' + process.pid), edriveWantedPath: path.join(os.tmpdir(), 'w-' + process.pid + '.json') });
        const offCar = mkHub(null);
        assert.strictEqual(offCar.isDemoActive(), true, 'off the car demo auto shows demo data');
        const onCar = mkHub({ hasNative: () => true, watch: () => Promise.resolve({ available: false, shutdown: () => Promise.resolve() }) });
        onCar.startedAtMono = process.hrtime();
        assert.strictEqual(onCar.isDemoActive(), false, 'head unit at boot: placeholders, not demo values');
        const nowHr = process.hrtime();
        onCar.startedAtMono = [nowHr[0] - 21, nowHr[1]];
        assert.strictEqual(onCar.isDemoActive(), true, 'bench head unit with no car: demo after the grace period');
        values.demo = 'charging';
        onCar.startedAtMono = process.hrtime();
        assert.strictEqual(onCar.isDemoActive(), true, "the explicit charging demo shows at once, as before");
        values.demo = 'auto';
        onCar.lastRealSignalT = Date.now();
        assert.strictEqual(onCar.isDemoActive(), false, 'real signals end demo for good');

        const hosts = [];
        class LateCR extends EventEmitter {
            constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.renderState = true; }
            connect() {}
            close() {}
            image() { return this._next++; }
            effect() { return this._next++; }
            pixels() { return true; }
            set() {}
            uniform() {}
            host(into, opts) { hosts.push(opts); }
            unhost() {}
        }
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ready-'));
        const r = new OverlayRenderer({ ClusterRender: LateCR, allowPanel: true, wazeStatusPath: path.join(tmpD, 'w.json'), nativeZoomPath: path.join(tmpD, 'z') });
        let readyTicks = 0;
        r.onReady = () => { readyTicks++; };
        r.connect();
        const model = { units: unitsMod.METRIC_PRESET, profile: { vehicleType: 'ice' }, telemetry: { speedKmh: 0 }, efficiency: {} };
        let unhosts = 0;
        r.cr.unhost = () => { unhosts++; };
        r.render(model, { enabled: true, mapHostMode: 'fullview_dials' }, 1000);
        assert.strictEqual(hosts.length, 0, 'no host before ready: it would go out without mask_mode');
        r.render(model, { enabled: true, mapHostMode: 'center_panel' }, 1010);
        assert(unhosts >= 1, 'leaving FullView while cluster-render is down still drops the kept host');
        r.cr.emit('ready');
        assert.strictEqual(readyTicks, 0, 'ready tick runs outside the client event');
        await new Promise((res) => setImmediate(res));
        assert.strictEqual(readyTicks, 1, 'first tick on ready');
        r.render(model, { enabled: true, mapHostMode: 'fullview_dials' }, 1100);
        assert.strictEqual(hosts.length, 1);
        assert.strictEqual(hosts[0].mask_mode, 1, 'the first host already carries the bezel mask');
        r.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    await test('perf: baked car schematic matches the renderer (no 300 ms render on first TPMS view)', () => {
        const cs = require(path.join(APP_DIR, 'car_schematic'));
        const baked = require(path.join(APP_DIR, 'car_schematic_baked'));
        const rendered = cs.renderCarSchematic();
        const raw = Buffer.from(rendered.d.buffer, rendered.d.byteOffset, rendered.d.byteLength);
        assert.strictEqual(baked.sha1, require('crypto').createHash('sha1').update(raw).digest('hex'),
            'car_schematic_baked.js is stale: regenerate it from renderCarSchematic()');
        const fromBake = cs.loadBakedSchematic();
        assert(fromBake, 'the baked schematic loads (no render on the first TPMS view)');
        assert(Buffer.from(fromBake.d.buffer, fromBake.d.byteOffset, fromBake.d.byteLength).equals(raw), 'baked pixels = renderer pixels');
        // a fresh module instance whose baked file holds a marker image: getCarTopSchematic() must return it
        const csPath = require.resolve(path.join(APP_DIR, 'car_schematic'));
        const bakedPath = require.resolve(path.join(APP_DIR, 'car_schematic_baked'));
        const savedCs = require.cache[csPath];
        const savedBaked = require.cache[bakedPath].exports;
        try {
            delete require.cache[csPath];
            require.cache[bakedPath].exports = { w: baked.w, h: baked.h, b64: require('zlib').deflateRawSync(Buffer.alloc(baked.w * baked.h * 4, 7)).toString('base64') };
            const fresh = require(csPath).getCarTopSchematic();
            assert(fresh.d.every((v) => v === 7), 'getCarTopSchematic() uses the baked pixels, no render');
        } finally {
            require.cache[bakedPath].exports = savedBaked;
            require.cache[csPath] = savedCs;
        }
        const got = cs.getCarTopSchematic();
        assert.strictEqual(got.w, rendered.w);
        assert.strictEqual(got.h, rendered.h);
        assert(Buffer.from(got.d.buffer, got.d.byteOffset, got.d.byteLength).equals(raw), 'baked pixels differ from the renderer');
        assert(got.d instanceof Uint8ClampedArray);
    });

    await test('perf: V8 code cache produces, reuses and survives a corrupt entry (one process per start)', async () => {
        const { execFileSync } = require('child_process');
        const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-cc-app-'));
        const tmpCache = path.join(tmpApp, 'cache');
        // each run is a fresh process, as each start on the car is (V8's in-process compile cache would hide the file)
        const child = [
            'const vm = require("vm"); const path = require("path");',
            'const stats = require(' + JSON.stringify(path.join(APP_DIR, 'code_cache')) + ').install(' + JSON.stringify(tmpApp) + ', ' + JSON.stringify(tmpCache) + ');',
            'const ex = {}; vm.runInThisContext("(function (exports) { exports.v = 6 * 7; })", { filename: path.join(' + JSON.stringify(tmpApp) + ', "mod.js"), lineOffset: 0, displayErrors: true })(ex);',
            'const other = vm.runInThisContext("1 + 1", { filename: "/elsewhere/other.js" });',
            'setTimeout(() => console.log(JSON.stringify({ v: ex.v, other, hits: stats.hits, rejected: stats.rejected, produced: stats.produced })), 300);',
        ].join('\n');
        const start = () => JSON.parse(execFileSync(process.execPath, ['-e', child], { encoding: 'utf8' }).trim().split('\n').pop());
        const entries = () => (fs.existsSync(tmpCache) ? fs.readdirSync(tmpCache).filter((n) => /\.v8c$/.test(n)) : []);
        try {
            const s1 = start();
            assert.deepStrictEqual([s1.v, s1.other, s1.produced, s1.hits], [42, 2, 1, 0], 'first start produces: ' + JSON.stringify(s1));
            assert.strictEqual(entries().length, 1, 'cache file written in the background (files outside the app are not cached)');
            const s2 = start();
            assert.deepStrictEqual([s2.v, s2.hits, s2.rejected, s2.produced], [42, 1, 0, 0], 'second start uses the cache file: ' + JSON.stringify(s2));
            fs.writeFileSync(path.join(tmpCache, entries()[0]), Buffer.from('not a v8 code cache'));
            const s3 = start();
            assert.deepStrictEqual([s3.v, s3.rejected, s3.hits], [42, 1, 0], 'a corrupt entry is rejected and the module still loads: ' + JSON.stringify(s3));
            assert.strictEqual(entries().length, 0, 'the corrupt entry is deleted');
            const s4 = start();
            assert.deepStrictEqual([s4.v, s4.produced], [42, 1], 'and produced again on the next start: ' + JSON.stringify(s4));
        } finally {
            fs.rmSync(tmpApp, { recursive: true, force: true });
        }
    });

    await test('perf: CJK pack stored uncompressed (no main-thread inflate) and serves glyphs', () => {
        const raw = fs.readFileSync(path.join(APP_DIR, 'cjk_gothic.pack'));
        assert.strictEqual(raw.toString('ascii', 0, 5), 'CGOTR', 'cjk_gothic.pack holds the TTF as is');
        assert.strictEqual(raw.readUInt32BE(8), raw.length - 12, 'header length matches the stored TTF');
        const bf = require(path.join(APP_DIR, 'bmw_font'));
        const ttf = bf.parseTtf(raw.slice(12));
        assert(ttf && ttf.numGlyphs > 10000 && ttf.cmapLookup('晴'.codePointAt(0)) > 0);
        const fontsK = require(path.join(KIT_RT, 'fonts'));
        bf.installStockBmwFonts(fontsK, {});
        const f = fontsK.get('cjk', 28, '晴天');
        const g = fontsK.resolveGlyph(f, '晴'.codePointAt(0));
        assert(g && g.g && g.g[2] > 0 && g.g[3] > 0, 'CJK glyph rasterises from the stored pack');
        assert(f && f._vec === 'cjk' && g.font.size === 28, 'served by the 1:1 vector CJK handle, not the baked atlas');
    });

    /* perf: render loop, cover decode, start-up and timer changes */
    const perfWait = (ms) => new Promise((r) => setTimeout(r, ms));
    function perfMockCR() {
        return class PerfMockCR extends ClusterRender {
            _open() {
                if (this.closed || this.sock) return;
                const clientEnd = new EventEmitter();
                const serverEnd = new EventEmitter();
                let buf = Buffer.alloc(0);
                const sendEv = (obj) => {
                    const ev = Buffer.from(JSON.stringify(obj), 'utf8');
                    const msg = Buffer.alloc(5 + ev.length);
                    msg.writeUInt32LE(ev.length + 1, 0);
                    msg[4] = 0x4a;
                    ev.copy(msg, 5);
                    setImmediate(() => clientEnd.emit('data', msg));
                };
                serverEnd.on('data', (chunk) => {
                    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
                    while (buf.length >= 5) {
                        const len = buf.readUInt32LE(0);
                        if (buf.length < 4 + len) break;
                        const type = buf[4];
                        const body = buf.slice(5, 4 + len);
                        buf = buf.slice(4 + len);
                        if (type !== 0x4a) continue;
                        let m;
                        try { m = JSON.parse(body.toString('utf8')); } catch (e) { continue; }
                        if (m.op === 'hello') {
                            sendEv({ ev: 'hello', backend: 'id7', targets: 'map:1632x720,panel:1920x720,hud:800x480', proto: 1, host_layers: 1, host_mask: 1, render_state: 1 });
                        } else if (m.op === 'host') {
                            sendEv({ ev: 'hosting', target: m.target, into: m.into, state: 'live', reason: '' });
                            sendEv({ ev: 'host', target: m.target, into: m.into, shown: 1, x: m.x, y: m.y, w: m.w, h: m.h });
                        }
                    }
                });
                clientEnd.write = (b) => { const c = Buffer.from(b); setImmediate(() => serverEnd.emit('data', c)); return true; };
                clientEnd.end = () => {};
                clientEnd.destroy = () => { setImmediate(() => clientEnd.emit('close')); };
                clientEnd.setNoDelay = () => {};
                this.sock = clientEnd;
                this.blocked = false;
                this.connected = false;
                this.inbuf = Buffer.alloc(0);
                clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                setImmediate(() => { this.connected = true; this._send({ op: 'hello', app: this.app, proto: 1 }); });
            }
        };
    }
    const cvBytes = (cv) => Buffer.from(cv.d.buffer, cv.d.byteOffset, cv.d.length);

    await test('perf: render keys never leave a readout stale (keyed renderer = always-repaint renderer, server copy = canvas)', async () => {
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-keys-'));
        fs.writeFileSync(path.join(tmpD, 'cluster-render.local.conf'), '# managed\npanel_slot = 0x203\n');
        const wazeFile = path.join(tmpD, 'waze.json');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const values = {};
        appSpec.settings.forEach((st) => { if (st.key) values[st.key] = st.default; });
        Object.assign(values, { demo: 'phev', widgetMedia: false, hudLine1: 'off', belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power' });
        const mk = () => new OverlayRenderer({ ClusterRender: perfMockCR(), allowPanel: true, confDir: tmpD, wazeStatusPath: wazeFile,
            crStatusPath: path.join(tmpD, 'cr.txt'), nativeZoomPath: path.join(tmpD, 'zoom'), layoutPath: path.join(tmpD, 'layout.json') });
        const rKeyed = mk();
        const rFull = mk();
        rFull._stale = function (l, key) { l._renderedKey = key; return true; };   // as before the keys: repaint every tick
        rKeyed.connect();
        rFull.connect();
        await perfWait(30);
        let seed = 12345;
        const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
        const pick = (a) => a[Math.floor(rng() * a.length)];
        const p = (x) => rng() < x;
        const st = { oil: 90, cool: 95, gbx: 80, batt: 25, cabin: 21.5, hvac: 'fan', soc: 55, soc12: 80, v12: 12.6, gear: 4, fg: 0, abs: false, brakeBar: null,
            lead: { active: true, gapM: 30, headwaySec: 1.6, relSpeedKmh: 0 }, oilUndef: false, battUndef: false };
        const profEval = new VehicleProfile();
        const eff = new EfficiencyTracker();
        const i18nK = require(path.join(KIT_RT, 'i18n'));
        const prevLang = i18nK.getLanguage();
        const t0 = 1700000000000;
        const keyedLayers = ['corner_left', 'corner_right', 'hv_soc_gauge', 'cabin_temp', 'brake_rail', 'hud_headway', 'below_speed', 'gear_d'];
        const painted = {};
        let mismatch = '';
        try {
            // one or two inputs change per tick, so a key that misses one input shows as a stale readout
            const steps = [
                () => { st.oil += (rng() - 0.5) * (p(0.15) ? 60 : 0.8); },
                () => { st.oil = values.coldOilC + (rng() - 0.5) * 8; },
                () => { st.cool += (rng() - 0.5) * (p(0.15) ? 40 : 0.8); },
                () => { st.cool = 108 + (rng() - 0.5) * 4; },
                () => { st.gbx += (rng() - 0.5) * (p(0.15) ? 50 : 0.8); },
                () => { st.gbx = 105 + (rng() - 0.5) * 4; },
                () => { st.batt += (rng() - 0.5) * (p(0.15) ? 30 : 0.8); },
                () => { st.cabin += (rng() - 0.5) * 0.6; },
                () => { st.hvac = pick(['cooling', 'heating', 'fan', 'off', null]); },
                () => { st.soc = Math.max(0, Math.min(100, st.soc + (rng() - 0.5) * (p(0.15) ? 60 : 0.9))); },
                () => { st.soc12 = Math.max(0, Math.min(100, st.soc12 + (rng() - 0.5) * (p(0.15) ? 60 : 0.9))); },
                () => { st.v12 += (rng() - 0.5) * (p(0.15) ? 1.5 : 0.08); },
                () => { st.gear = 1 + Math.floor(rng() * 8); },
                () => { st.fg = p(0.4) ? 0 : rng() * 0.6; },
                () => { st.abs = !st.abs; },
                () => { st.brakeBar = p(0.5) ? null : rng() * 60; },
                () => { st.lead.gapM = Math.max(1, st.lead.gapM + (rng() - 0.5) * (p(0.15) ? 40 : 1.2)); },
                () => { st.lead.headwaySec = p(0.1) ? undefined : Math.max(0.2, (st.lead.headwaySec || 1.5) + (rng() - 0.5) * 0.2); },
                () => { st.lead.relSpeedKmh = (rng() - 0.5) * 40; },
                () => { st.lead.active = !st.lead.active; },
                () => { st.battUndef = !st.battUndef; },
                () => { st.oilUndef = !st.oilUndef; },
                () => { i18nK.setLanguage(pick(['en', 'zh-CN', 'zh-TW', 'ru', 'ko'])); },
                () => { values.unitSystem = pick(['auto', 'us', 'metric', 'uk']); },
                () => { values.tempUnit = pick(['auto', 'F', 'C']); },
                () => { values.cornerLeftDisplay = pick(['oil_cool', 'oil_gbx', 'oil_cool', 'off']); },
                () => { values.cornerRightDisplay = pick(['auto', 'soc12', 'batt', 'gbx', 'v12', 'iat', 'soc']); },
                () => { values.brakeIndicator = pick(['bar_num', 'bar_num', 'bar_only', 'off']); },
                () => { values.hudHeadway = pick(['full', 'compact', 'off']); },
                () => { values.gearDisplay = pick(['below_speed', 'next_to_d', 'off']); },
                () => { values.belowSpeedLine1 = pick(['efficiency', 'efficiency', 'off']); },
                () => { values.belowSpeedLine2 = pick(['power', 'power', 'off']); },
                () => { values.belowSpeedPlate = pick(['none', 'glass_light', 'glass', 'outline_only']); },
                () => { values.coldOilC = pick([60, 75, 90]); },
                () => { values.oilWarnC = pick([110, 118, 125]); st.oil = values.oilWarnC + (rng() - 0.5) * 10; },
                () => { values.oilWarnC = pick([110, 118, 125]); },
                () => { values.coolantWarnC = pick([100, 108, 115]); },
                () => { values.gearboxWarnC = pick([98, 105, 112]); },
                () => { st.fg = 0.36 + rng() * 0.3; },
                () => { st.lead.active = true; values.hudHeadway = pick(['full', 'compact']); },
            ];
            for (let i = 0; i < 500 && !mismatch; i++) {
                const nSteps = p(0.8) ? 1 : 2;
                for (let k = 0; k < nSteps; k++) pick(steps)();
                const now = t0 + i * 250;
                const units = unitsMod.resolveUnits(values);
                const telemetry = {
                    speedKmh: 40 + 30 * Math.sin(i / 9), rpm: 1800, stage: 'D', program: 'D', gear: st.gear, hvKw: 12, soc: st.soc, hvSocPct: st.soc,
                    oilTempC: st.oilUndef ? undefined : st.oil, coolantTempC: st.oilUndef ? undefined : st.cool, gearboxOilC: st.gbx,
                    battTempC: st.battUndef ? undefined : st.batt, cabinTempC: st.cabin, cabinHvacMode: st.hvac, soc12: st.soc12, v12: st.v12,
                    frictionG: st.fg, absActive: st.abs, brakeBar: st.brakeBar, leadVehicle: Object.assign({}, st.lead),
                };
                const profile = profEval.evaluate(telemetry, values, units, now);
                const efficiency = eff.update({ speedKmh: telemetry.speedKmh, rpm: telemetry.rpm, engineOn: profile.engineOn, hvKw: telemetry.hvKw }, now);
                const model = { telemetry, units, profile, efficiency };
                rKeyed.render(JSON.parse(JSON.stringify(model)), Object.assign({}, values), now);
                rFull.render(JSON.parse(JSON.stringify(model)), Object.assign({}, values), now);
                await new Promise((r) => setImmediate(r));
                const names = Object.keys(rFull.layers).sort();
                for (let n = 0; n < names.length; n++) {
                    const lf = rFull.layers[names[n]];
                    const lk = rKeyed.layers[names[n]];
                    if (!lf.visible) continue;
                    if (!lk || !lk.visible) { mismatch = 'tick ' + i + ': layer ' + names[n] + ' missing'; break; }
                    if (Buffer.compare(cvBytes(lf.cv), cvBytes(lk.cv)) !== 0) { mismatch = 'tick ' + i + ': ' + names[n] + ' differs from a full repaint'; break; }
                    const cl = rKeyed.cr.layers.get(lk.ref);
                    if (cl && cl.image && lk.prevBuf && Buffer.compare(cl.image, cvBytes(lk.cv)) !== 0) { mismatch = 'tick ' + i + ': server copy of ' + names[n] + ' differs from its canvas'; break; }
                    if (keyedLayers.indexOf(names[n]) >= 0) painted[names[n]] = (painted[names[n]] || 0) + 1;
                }
            }
        } finally {
            i18nK.setLanguage(prevLang);
            rKeyed.close();
            rFull.close();
            fs.rmSync(tmpD, { recursive: true, force: true });
        }
        assert.strictEqual(mismatch, '', mismatch);
        console.log('    keyed layers compared: ' + JSON.stringify(painted));
        keyedLayers.forEach((n) => { if (n !== 'gear_d') assert(painted[n] > 10, n + ' was exercised (' + painted[n] + ' ticks)'); });
    });

    await test('perf: changed regions go up as separate bands that rebuild the image exactly', () => {
        const { changedBands } = require(path.join(APP_DIR, 'overlay_renderer'));
        const w = 120, h = 90;
        const was = Buffer.alloc(w * h * 4, 7);
        const now = Buffer.from(was);
        for (let y = 10; y < 14; y++) for (let x = 20; x < 60; x++) now[(y * w + x) * 4] = 200;   // title strip
        for (let y = 70; y < 73; y++) for (let x = 5; x < 100; x++) now[(y * w + x) * 4 + 1] = 99; // progress bar
        const rects = changedBands(was, now, w, h);
        assert.strictEqual(rects.length, 2, 'two separate changes give two bands');
        const area = rects.reduce((a, r) => a + r.w * r.h, 0);
        assert(area <= 40 * 4 + 95 * 3, 'only the changed pixels (got ' + area + ')');
        const rebuilt = Buffer.from(was);
        rects.forEach((r) => { for (let y = r.y; y < r.y + r.h; y++) now.copy(rebuilt, (y * w + r.x) * 4, (y * w + r.x) * 4, (y * w + r.x + r.w) * 4); });
        assert(rebuilt.equals(now));
        assert.strictEqual(changedBands(now, now, w, h), null, 'no change, no rect');
        const many = Buffer.from(was);
        for (let k = 0; k < 9; k++) many[((k * 10) * w + 3) * 4] = 1;
        assert(changedBands(was, many, w, h).length <= 4, 'at most 4 bands');
    });

    await test('perf: lane-change frames redraw only the HUD nav layer', () => {
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const lanes = (n, hi) => Array.from({ length: n }, (_, k) => ({ directionToFollow: k === hi ? 'RIGHT' : 'NONE', otherDirections: k === hi ? [] : ['STRAIGHT_ON'], isHighlighted: k === hi, additionalLaneInfo: 'NONE' }));
        const rowA = { uid: '10', distanceToDestination: 5200, lanes: lanes(4, 2), laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'], recommendedCarPositionLaneIndex: 2 };
        const rowB = { uid: '11', distanceToDestination: 4700, lanes: lanes(4, 3), laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'], recommendedCarPositionLaneIndex: 3 };
        const nt = new NavTracker({ crStatusPath: '/nonexistent/cr', wazeStatusPath: '/nonexistent/woc' });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'conclusiveDart', { maneuver: { branch: { branchType: 'HIGHWAY_OUT_RIGHT', formattedDistance: { distance: '0.4', unit: 'MILE_US' }, description: { elements: [{ text: 'Exit 399A' }] } } } }, 1050);
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowA, rowB] }, 1100);
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowB] }, 2000);
        const hn1 = nt.snapshot(20100, 2100);
        const hn2 = nt.snapshot(20250, 2250);
        assert(hn1.laneAnimating && hn2.laneAnimating, 'promotion animation running');
        const r = new OverlayRenderer({ allowPanel: true });
        const settingsObj = { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' };
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'cruise', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.4 },
            telemetry: { speedKmh: 90, rpm: 2000, stage: 'D', program: 'D', gear: 6, hudNav: hn1 },
        };
        r.render(model, settingsObj, 20100);
        assert(r.layers.hud_nav && r.layers.hud_nav.visible, 'HUD nav shown');
        const before = {};
        Object.keys(r.layers).forEach((n) => { if (n !== 'hud_nav') before[n] = Buffer.from(cvBytes(r.layers[n].cv)); });
        assert.strictEqual(r.renderLaneFast(hn2, settingsObj), true, 'a new animation frame repaints');
        assert.strictEqual(r.renderLaneFast(hn2, settingsObj), false, 'the same frame does not');
        Object.keys(before).forEach((n) => assert(before[n].equals(cvBytes(r.layers[n].cv)), n + ' untouched by a lane frame'));
        const ref = new OverlayRenderer({ allowPanel: true });
        ref.render(Object.assign({}, model, { telemetry: Object.assign({}, model.telemetry, { hudNav: hn2 }) }), settingsObj, 20250);
        assert(cvBytes(ref.layers.hud_nav.cv).equals(cvBytes(r.layers.hud_nav.cv)), 'lane frame = full render of the same frame');
        assert.strictEqual(r.renderLaneFast(hn2, { enabled: false }), false, 'switched off: no drawing');
        r.close();
        ref.close();
    });

    await test('perf: scrolling title step (strip restore) = full repaint of the media page', () => {
        const r = new OverlayRenderer({ allowPanel: true });
        const cfg = { enabled: true, mapHostMode: 'fullview_dials', rightWidget: true, widgetMedia: true, widgetTrip: false, widgetTpms: false, rightWidgetScrim: 'off' };
        const cover = { w: 176, h: 176, id: 'c1', d: Buffer.alloc(176 * 176 * 4, 120) };
        const title = 'An Extremely Long Song Title That Cannot Fit Inside The Right Widget Card At Any Size';
        const media = { active: true, everActive: true, playing: true, title, artist: 'Artist', cover, coverRev: 1, trackSinceMs: 1000, bcStep: 0, totalSec: 200, elapsedSec: 20, remainSec: 180, frac: 0.1 };
        const model = { units: unitsMod.METRIC_PRESET, profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.5 }, telemetry: { speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4, media } };
        r.render(model, cfg, 1000);
        let strips = 0;
        for (let k = 0; k < 16; k++) {
            const tNow = 1000 + 1000 + k * 66;
            const shownBefore = Buffer.from(cvBytes(r.layers.right_widget.cv));
            // mid-scroll, something below the title changes: that step must not reuse the title strip alone
            if (k === 3) { media.elapsedSec = 20.9; media.remainSec = 179.1; media.frac = 0.1045; }   // fill moves, seconds do not
            if (k === 5) { media.elapsedSec = 40; media.remainSec = 160; media.frac = 0.2; }
            if (k === 7) { media.artist = ''; media.source = 'Bluetooth'; }
            if (k === 8) media.source = 'Music';                                                  // the label on the artist line
            if (k === 9) media.artist = 'Another Artist';
            if (k === 12) media.playing = false;
            const viaStrip = Boolean(r._mqStrip);
            if (!r.renderMediaFast(media, cfg, tNow)) continue;
            if (viaStrip && r._mqStrip && r._mqStrip.shownKey === r.lastRightWidgetKey) strips++;
            const fast = Buffer.from(cvBytes(r.layers.right_widget.cv));
            const key = r.lastRightWidgetKey;
            r._mqStrip = null;
            r.lastRightWidgetKey = '';
            r.renderMediaFast(media, cfg, tNow);
            assert.strictEqual(r.lastRightWidgetKey, key);
            assert(fast.equals(cvBytes(r.layers.right_widget.cv)), 'step ' + k + ': strip repaint differs from a full repaint');
            if (k === 3 || k === 8) assert(!fast.equals(shownBefore), 'step ' + k + ': the change reached the page');
        }
        assert(strips > 0, 'scroll steps took the strip path');
        r.close();
    });

    const COVER_DIR = path.join(__dirname, 'fixtures', 'covers');
    await test('perf: JPEG decode is exact, scaled cover thumbnails are as sharp as before', () => {
        const id = require(path.join(APP_DIR, 'image_decode'));
        const dec = require(path.join(APP_DIR, 'jpeg_decoder'));
        // SHA-1 of the full-size RGBA from the jpeg-js decoder of v0.9.30, and the thumbnail PSNR v0.9.30 reached
        const ref = {
            'c1203x1001_prog.jpg': { sha: '0b49d1ac1a7ed922', minDb: 44.85 },
            'c1400_420.jpg': { sha: '8b8b005f9233c154', minDb: 46.93 },
            'c300_420.jpg': { sha: '4d62e37462b3b530', minDb: 31.83 },
            'c517x389_422.jpg': { sha: 'c80fcc8c9b3bea9e', minDb: 34.46 },
            'c733_444.jpg': { sha: '44e029e52621aeee', minDb: 40.37 },
        };
        Object.keys(ref).forEach((f) => {
            const buf = fs.readFileSync(path.join(COVER_DIR, f));
            const o = dec(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true });
            const full = Buffer.from(o.data.buffer, o.data.byteOffset, o.data.length);
            assert.strictEqual(require('crypto').createHash('sha1').update(full).digest('hex').slice(0, 16), ref[f].sha, f + ': full decode changed');
            const side = 176;
            const s = Math.min(o.width, o.height), ox = (o.width - s) >> 1, oy = (o.height - s) >> 1, k = s / side;
            const thumb = id.decodeCoverThumb(buf, side);
            let se = 0;
            for (let y = 0; y < side; y++) {
                for (let x = 0; x < side; x++) {
                    const ax = x * k, bx = Math.min(s, (x + 1) * k), ay = y * k, by = Math.min(s, (y + 1) * k);
                    const acc = [0, 0, 0];
                    let wsum = 0;
                    for (let yy = Math.floor(ay); yy < Math.ceil(by); yy++) {
                        const wy = Math.min(by, yy + 1) - Math.max(ay, yy);
                        for (let xx = Math.floor(ax); xx < Math.ceil(bx); xx++) {
                            const wx = Math.min(bx, xx + 1) - Math.max(ax, xx);
                            const p = ((oy + yy) * o.width + ox + xx) * 4;
                            acc[0] += full[p] * wx * wy; acc[1] += full[p + 1] * wx * wy; acc[2] += full[p + 2] * wx * wy;
                            wsum += wx * wy;
                        }
                    }
                    for (let c = 0; c < 3; c++) { const e = thumb.d[(y * side + x) * 4 + c] - acc[c] / wsum; se += e * e; }
                }
            }
            const db = 10 * Math.log10(255 * 255 / (se / (side * side * 3)));
            assert(db >= ref[f].minDb - 0.05, f + ': thumbnail ' + db.toFixed(2) + ' dB against an exact-area downscale, v0.9.30 had ' + ref[f].minDb);
        });
        // header size and decoded frame disagree (a stray SOF in a malformed block): no throw, right crop
        ['bad_fake_sof_400x1600_real_400.jpg', 'bad_app1_exif_512x384_real_1200x900.jpg'].forEach((f) => {
            const buf = fs.readFileSync(path.join(COVER_DIR, f));
            const o = dec(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true });
            const full = Buffer.from(o.data.buffer, o.data.byteOffset, o.data.length);
            const side = 176;
            const sq = Math.min(o.width, o.height), ox = (o.width - sq) >> 1, oy = (o.height - sq) >> 1, k = sq / side;
            const thumb = id.decodeCoverThumb(buf, side);
            assert(thumb, f + ': thumbnail made');
            let se = 0;
            for (let y = 0; y < side; y++) {
                for (let x = 0; x < side; x++) {
                    const cx = Math.min(o.width - 1, ox + Math.floor((x + 0.5) * k)), cy = Math.min(o.height - 1, oy + Math.floor((y + 0.5) * k));
                    for (let c = 0; c < 3; c++) { const e = thumb.d[(y * side + x) * 4 + c] - full[(cy * o.width + cx) * 4 + c]; se += e * e; }
                }
            }
            const db = 10 * Math.log10(255 * 255 / (se / (side * side * 3)));
            assert(db > 25, f + ': the thumbnail shows the centre of the decoded frame (' + db.toFixed(1) + ' dB)');
        });
        assert.strictEqual(id.jpegScaleFor(1400, 1400, 176), 4);
        assert.strictEqual(id.jpegScaleFor(733, 733, 176), 2, '1/4 only with 1.5x to spare');
        assert.strictEqual(id.jpegScaleFor(300, 300, 176), 1);
    });

    await test('perf: sliced async cover decode = sync decode; cancel() never calls back', async () => {
        const id = require(path.join(APP_DIR, 'image_decode'));
        const files = fs.readdirSync(COVER_DIR).filter((f) => /\.jpg$/.test(f)).sort();
        for (const f of files) {
            const buf = fs.readFileSync(path.join(COVER_DIR, f));
            const s = id.decodeCoverThumb(buf, 176);
            const a = await new Promise((r) => id.decodeCoverThumbAsync(buf, 176, r, { budgetMs: 2 }));
            assert(s && a && s.d.equals(a.d) && String(s.accent) === String(a.accent), f + ': async thumbnail differs');
        }
        let called = 0;
        const h = id.decodeCoverThumbAsync(fs.readFileSync(path.join(COVER_DIR, 'c1400_420.jpg')), 176, () => { called++; }, { budgetMs: 2 });
        await perfWait(10);
        h.cancel();
        await perfWait(300);
        assert.strictEqual(called, 0);
    });

    await test('perf: a cover that comes back while the same source decodes another one stays shown', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const A = fs.readFileSync(path.join(COVER_DIR, 'c300_420.jpg'));
        const B = fs.readFileSync(path.join(COVER_DIR, 'c1400_420.jpg'));
        const feed = (mt, buf, cid) => mt.feedHmiCoverArt({ coverArtId: cid, totalSize: buf.length, offset: 0, coverArt: buf }, false);
        for (const gap of [10, 70]) {
            const mt = new MediaTracker();
            mt.onMediaChange = () => {};
            feed(mt, A, 1);
            await perfWait(400);
            const idA = mt.cover && mt.cover.id;
            assert(idA, 'first cover decoded');
            feed(mt, B, 2);
            await perfWait(gap);
            feed(mt, A, 1);
            await perfWait(1200);
            assert.strictEqual(mt.cover && mt.cover.id, idA, 'gap ' + gap + ' ms: the last delivered cover (cached) must stay');
            mt.stop();
        }
        // a pending decode of the other source is left alone: the newer CarPlay cover still lands
        const mt2 = new MediaTracker();
        mt2.onMediaChange = () => {};
        feed(mt2, A, 1);
        await perfWait(400);
        const idA2 = mt2.cover.id;
        mt2._applyCoverBytes('mp:0', B, false);
        await perfWait(10);
        feed(mt2, A, 1);
        await perfWait(1200);
        assert(mt2.cover && mt2.cover.id !== idA2, 'CarPlay cover decoding while HMI re-sends the old one still lands');
        mt2.stop();
        // the same bytes again and again (CarPlay re-sends the cover with every lyric line): one decode, cover shows
        const mt3 = new MediaTracker();
        mt3.onMediaChange = () => {};
        const seq0 = mt3._decodeSeq;
        for (let i = 0; i < 10; i++) { feed(mt3, B, 7); await perfWait(45); }
        assert.strictEqual(mt3._decodeSeq - seq0, 1, 're-sends during the debounce or the decode do not restart it');
        await perfWait(800);
        assert(mt3.cover && mt3.coverCache.length === 1, 'the cover shows');
        mt3.stop();
        // wing backdrops (1.1 MB each) stay with the two most recently shown covers, also when covers repeat
        const mt4 = new MediaTracker();
        mt4.onMediaChange = () => {};
        const covers = [];
        for (let i = 0; i < 5; i++) {
            const th = { w: 176, h: 176, id: 'k' + i, d: Buffer.alloc(16) };
            mt4._cachePut('k' + i, th);
            covers.push(th);
        }
        for (let round = 0; round < 2; round++) {
            for (let i = 0; i < 5; i++) {
                const c = mt4._cacheGet('k' + i);
                mt4.cover = c;
                c._backdrop = Buffer.alloc(8);   // what the renderer builds when it shows the cover
                c._backdropKey = 'x';
            }
        }
        assert(covers.filter((c) => c._backdrop).length <= 2, 'backdrops held: ' + covers.filter((c) => c._backdrop).length);
        assert.strictEqual(mt4.coverCache[0].key, 'k4', 'a cache hit moves the cover to the front');
        mt4.stop();
    });

    await test('perf: cluster-render config read every 10 s and at ready, not every frame', async () => {
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-slot-'));
        fs.writeFileSync(path.join(tmpD, 'cluster-render.local.conf'), '# managed\npanel_slot = 0x203\n');
        const r = new OverlayRenderer({ allowPanel: true, confDir: tmpD, wazeStatusPath: path.join(tmpD, 'w.json') });
        const model = { units: unitsMod.METRIC_PRESET, profile: { vehicleType: 'ice', engineOn: true, mode: 'cruise', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7 }, telemetry: { speedKmh: 50, rpm: 1500, stage: 'D', program: 'D', gear: 4 } };
        const origRead = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = function (p) { if (String(p).indexOf(tmpD) === 0 && /cluster-render/.test(String(p))) reads++; return origRead.apply(this, arguments); };
        try {
            for (let i = 0; i < 20; i++) r.render(model, { enabled: true }, 50000 + i * 250);
            assert(reads <= 2, 'one read (two files) in 5 s of frames, got ' + reads);
            const n = reads;
            r.render(model, { enabled: true }, 50000 + 10500);
            assert(reads > n, 're-read after 10 s');
        } finally {
            fs.readFileSync = origRead;
            r.close();
        }
        // a restarted cluster-render may come back with an edited config: 'ready' reads it at once
        const r2 = new OverlayRenderer({ ClusterRender: perfMockCR(), allowPanel: true, confDir: tmpD, wazeStatusPath: path.join(tmpD, 'w.json'),
            crStatusPath: path.join(tmpD, 'cr.txt'), nativeZoomPath: path.join(tmpD, 'zoom'), layoutPath: path.join(tmpD, 'layout.json') });
        try {
            r2.connect();
            await perfWait(40);
            r2.render(model, { enabled: true }, Date.now());
            const before = r2.slotStatus.panelSlot;
            fs.writeFileSync(path.join(tmpD, 'cluster-render.local.conf'), '# managed\npanel_slot = 0x202\n');
            r2.render(model, { enabled: true }, Date.now() + 1000);
            assert.strictEqual(r2.slotStatus.panelSlot, before, 'not re-read within 10 s');
            r2.cr.emit('ready');
            assert.notStrictEqual(r2.slotStatus.panelSlot, before, 're-read at ready (' + before + ' -> ' + r2.slotStatus.panelSlot + ')');
        } finally {
            r2.close();
            fs.rmSync(tmpD, { recursive: true, force: true });
        }
    });

    await test('perf: no Cluster Info producer: IPC directory scanned every 2 s after a 10 s grace', () => {
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ipc-'));
        const values = { enabled: true };
        const ctx = { dataDir: tmpD, log: { info() {}, warn() {}, error() {} }, settings: { values, get: (k) => values[k] }, signals: null };
        const hub = new SignalHub(ctx, { ipcDir: path.join(tmpD, 'absent'), edriveWantedPath: path.join(tmpD, 'wanted.json'), probeLogPath: path.join(tmpD, 'probe.log'), noDiag: true });
        const origNow = Date.now;
        const origReaddir = fs.readdirSync;
        let scans = 0;
        let clock = 1000000;
        Date.now = () => clock;
        fs.readdirSync = function (p) { if (String(p) === path.join(tmpD, 'absent')) scans++; return origReaddir.apply(this, arguments); };
        try {
            hub.start();
            assert.strictEqual(hub._ipcSeenAt, clock, 'start() begins the 10 s grace');
            scans = 0;
            for (let t = 0; t < 10000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert.strictEqual(scans, 20, 'every 500 ms during the grace');
            scans = 0;
            for (let t = 10000; t < 20000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert(scans >= 4 && scans <= 6, 'every 2 s once idle, got ' + scans);
            fs.mkdirSync(path.join(tmpD, 'absent'));
            scans = 0;
            for (let t = 20000; t < 24000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert(scans >= 2, 'a directory that appears is found within 2 s');
            for (let t = 24000; t < 26000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            scans = 0;
            for (let t = 26000; t < 28000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert.strictEqual(scans, 4, 'back to 500 ms once the directory exists');
            values.enabled = false;
            for (let t = 28000; t < 30000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            scans = 0;
            for (let t = 30000; t < 34000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert(scans >= 1 && scans <= 3, 'switched off: every 2 s, got ' + scans);
            values.enabled = true;
            hub.live.carLocked = true;
            scans = 0;
            for (let t = 34000; t < 38000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert(scans >= 1 && scans <= 3, 'parked and locked: every 2 s, got ' + scans);
            hub.live.carLocked = false;
            scans = 0;
            for (let t = 38000; t < 40000; t += 500) { clock = 1000000 + t; hub._scanIpc(true); }
            assert(scans >= 3, 'unlocked: 500 ms again, got ' + scans);
        } finally {
            hub.stop();
            Date.now = origNow;
            fs.readdirSync = origReaddir;
            fs.rmSync(tmpD, { recursive: true, force: true });
        }
    });

    await test('audio: lyric lines are fitted, not scrolled (no 15 Hz repaint for a whole lyric song)', () => {
        const { MediaTracker, computeTitleMarquee } = require(path.join(APP_DIR, 'media_tracker'));
        const mt = new MediaTracker();
        const lines = ['第一句很长很长的歌词在这里出现然后继续唱下去', '第二句歌词也同样很长很长很长很长很长', '第三句歌词依然很长很长很长很长很长很长'];
        let t = 100000;
        const snaps = lines.map((line) => {
            mt.feedHmiMetadata({ firstLineText: line, firstLineType: 'TRACK', secondLineText: '周杰伦', secondLineType: 'ARTIST', trackId: 55 }, t);
            const sn = mt.snapshot(t, false);
            t += 4000;
            return sn;
        });
        assert.strictEqual(snaps[0].lyric, false, 'one title is not a lyric yet');
        assert.strictEqual(snaps[1].lyric, false, 'one change could be a correction');
        assert.strictEqual(snaps[2].lyric, true, 'the title changing twice in one song is a lyric');
        mt.feedHmiMetadata({ firstLineText: 'Next Song', firstLineType: 'TRACK', secondLineText: 'Other Artist', secondLineType: 'ARTIST', trackId: 56 }, t);
        assert.strictEqual(mt.snapshot(t, false).lyric, false, 'a new song starts without the lyric flag');
        mt.stop();

        const cv = new Canvas(536, 520);
        const long = 'An Extremely Long Song Title That Cannot Fit Inside The Right Widget Card At Any Size';
        const fit = computeTitleMarquee(cv, long, 392, [38, 35, 32, 30, 28, 26], 26, 1800, { noScroll: true });
        assert.strictEqual(fit.scrolling, false);
        assert(/\.\.\.$/.test(fit.text) && fit.textW <= 392 && fit.size === 26, 'ends in ... and fits: ' + fit.text + ' ' + fit.textW);
        const cjk = computeTitleMarquee(cv, lines[0] + lines[1], 392, [38, 35, 32, 30, 28, 26], 26, 1800, { noScroll: true });
        assert(cjk.textW <= 392 && cjk.text.length > 4, 'CJK line cut on a character');
        assert.strictEqual(computeTitleMarquee(cv, long, 392, [38, 35, 32], 32, 1800).scrolling, true, 'a long normal title still scrolls');

        const { mediaTitleInfo } = require(path.join(APP_DIR, 'overlay_renderer'));
        const r = new OverlayRenderer({ allowPanel: true });
        const cfg = { enabled: true, mapHostMode: 'fullview_dials', rightWidget: true, widgetMedia: true, widgetTrip: false, widgetTpms: false, rightWidgetScrim: 'off' };
        const media = { active: true, everActive: true, playing: true, title: long, artist: 'A', cover: null, coverRev: 0, trackSinceMs: 1000, titleSinceMs: 1000, bcStep: 0 };
        const model = { units: unitsMod.METRIC_PRESET, profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.5 }, telemetry: { speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4, media } };
        r.render(model, cfg, 2800);
        assert.strictEqual(r.mediaMarqueeActive, true, 'a long title scrolls');
        media.lyric = true;
        r.render(model, cfg, 3000);
        assert.strictEqual(r.mediaMarqueeActive, false, 'a lyric line does not start the 66 ms marquee timer');
        assert(mediaTitleInfo(r.layers.right_widget.cv, media, false, 1800).text.endsWith('...'));
        r.close();
    });

    await test('audio: overlay yields CPU on the head unit, CarPlay Wi-Fi band read for DIAG and the log', () => {
        const cl = require(path.join(APP_DIR, 'carplay_link'));
        const logs = [];
        const log = { info: (m) => logs.push(m) };
        const calls = [];
        const fake = new EventEmitter();
        fake.unref = () => {};
        cl.lowerOwnPriority(log, (cmd, args) => { calls.push([cmd].concat(args)); return fake; });
        assert.deepStrictEqual(calls[0], ['renice', '-n', '5', '-p', String(process.pid)]);
        fake.emit('exit', 0);
        assert(logs.some((m) => /nice \+5/.test(m)));
        const missing = new EventEmitter();
        cl.lowerOwnPriority(log, () => missing);
        missing.emit('error', Object.assign(new Error('spawn renice ENOENT'), { code: 'ENOENT' }));
        assert(logs.some((m) => /renice unavailable \(ENOENT\)/.test(m)), 'a missing renice is only logged');
        assert.strictEqual(cl.lowerOwnPriority(log, () => { throw new Error('EPERM'); }), null, 'a throwing spawn is caught');

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-wifi-'));
        try {
            const f = path.join(tmpD, 'wifi-band.json');
            fs.writeFileSync(f, JSON.stringify({ at: 'x', carplay: true, band: '5', iface: 'p2p-wlan0-1', freq: 5180, rate: 400 }));
            const w5 = cl.readCarplayWifi(f);
            assert.deepStrictEqual(w5, { band: '5', freq: 5180, iface: 'p2p-wlan0-1', carplay: true });
            assert.strictEqual(cl.formatWifiLine(w5), 'CarPlay Wi-Fi 5 GHz (5180 MHz)');
            fs.writeFileSync(f, JSON.stringify({ carplay: true, band: '2.4', freq: 2437 }));
            assert(/2\.4 GHz \(2437 MHz\) - audio may cut out/.test(cl.formatWifiLine(cl.readCarplayWifi(f))));
            fs.writeFileSync(f, JSON.stringify({ carplay: false, band: null }));
            assert.strictEqual(cl.formatWifiLine(cl.readCarplayWifi(f)), 'CarPlay Wi-Fi: no session');
            fs.writeFileSync(f, '{broken');
            assert.strictEqual(cl.readCarplayWifi(f), null);
            assert.strictEqual(cl.formatWifiLine(cl.readCarplayWifi(path.join(tmpD, 'absent.json'))), 'CarPlay Wi-Fi: n/a');
        } finally {
            fs.rmSync(tmpD, { recursive: true, force: true });
        }
    });

    /* Music dropout report: marks, link watch, the logs service, the map size, the QR page */
    await test('report: LinkWatch notes a silent phone link only while music plays', () => {
        const { LinkWatch, p2pRxBytes } = require(path.join(APP_DIR, 'dropout_report'));
        const dev = 'Inter-|   Receive\n face |bytes\n  eth0: 999 1 0\np2p-wlan0-1: 5000 3 0 0 0 0 0 0 700 2\n p2p-wfd0-0:250 1 0\n';
        assert.strictEqual(p2pRxBytes(dev), 5250);
        assert.strictEqual(p2pRxBytes('  eth0: 1 2'), null);
        const run = (steps) => {          // [KB/s, play] each half second
            const w = new LinkWatch(), got = [];
            let rx = 1e7, t = 0;
            steps.forEach(([kb, play]) => { rx += kb * 512; t += 500; const e = w.sample(rx, play, 1e12 + t, t); if (e) got.push(e); });
            return got;
        };
        const on = (n, kb, play) => Array.from({ length: n }, () => [kb, play || 'yes']);
        const g = run([].concat(on(20, 40), on(4, 0), on(10, 40)));
        assert.strictEqual(g.length, 1);
        assert.strictEqual(g[0].type, 'silence');
        assert.strictEqual(g[0].sec, 2.5);
        assert.strictEqual(g[0].at, 1e12 + 10000, 'from when it went quiet');
        assert.strictEqual(g[0].unsure, undefined);
        assert.strictEqual(run([].concat(on(20, 40), on(1, 0), on(10, 40))).length, 0, 'one quiet sample is not reported');
        assert.strictEqual(run([].concat(on(20, 40), on(4, 0), on(1, 0, 'no'), on(10, 40))).length, 0, 'a pause is not a dropout');
        assert.strictEqual(run([].concat(on(20, 40), on(80, 0), on(10, 40))).length, 0, 'a phone that left is not a dropout');
        assert.strictEqual(run([].concat(on(20, 1), on(6, 0), on(10, 1))).length, 0, 'an idle link is not watched');
        assert.strictEqual(run([].concat(on(20, 40), on(4, -900), on(10, 40))).length, 0, 'counters that start again');
        assert.strictEqual(run([].concat(on(20, 40, 'no'), on(8, 0, 'no'), on(10, 40, 'no'))).length, 0, 'music from another source');
        const u = run([].concat(on(20, 40, 'maybe'), on(7, 0, 'maybe'), on(5, 0, 'stopped'), on(10, 40, 'maybe')));
        assert.strictEqual(u.length, 1, 'only the HMI tells: its progress stops with the outage, which must not hide it');
        assert.strictEqual(u[0].unsure, true, 'but it may have been a pause');
        // every phase of a full outage: from 1.5 s on always seen
        [1500, 2000, 2700].forEach((len) => {
            for (let ph = 0; ph < 500; ph += 50) {
                const w = new LinkWatch();
                let n = 0;
                for (let t = 500; t <= 20000; t += 500) {
                    const cut = Math.max(0, Math.min(t, 10000 + ph + len) - (10000 + ph));
                    if (w.sample(Math.round((t - cut) * 40), 'yes', t, t)) n++;
                }
                assert.strictEqual(n, 1, len + ' ms at phase ' + ph);
            }
        });
    });

    await test('report: a mark is kept, writes the files, saves once per press and survives a missing service', async () => {
        const { DropoutReport } = require(path.join(APP_DIR, 'dropout_report'));
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-report-'));
        const sockP = path.join(tmpD, 'logs.sock'), patchP = path.join(tmpD, 'patch.sock');
        const out = path.join(tmpD, 'out');
        fs.writeFileSync(path.join(tmpD, 'app.log'), 'line one\nline two\n');
        const until = async (what, f) => { for (let i = 0; i < 1000; i++) { if (f()) return; await perfWait(10); } throw new Error('no ' + what); };
        const mk = (extra) => new DropoutReport(Object.assign({ dataDir: tmpD, logFile: path.join(tmpD, 'app.log'), version: '9.9.9', settings: () => ({ a: 1 }), state: () => ({ map: 'x' }),
            logsSock: sockP, patchSock: patchP, outDir: out, retryMs: 30, saveGapMs: 120, saveAckMs: 200, noServiceMs: 150, hideMs: 40 }, extra));
        // no service: the event is kept, the save is given up, nothing hangs on
        const r0 = mk();
        r0.mark();
        assert.strictEqual(r0.view().saving, true);
        await until('giving up', () => r0.view().error === 'no-service' && !r0.view().saving);
        assert.strictEqual(r0.logs.wanted, false, 'stops trying to connect');
        r0.stop();
        // the logs service (upstream's protocol): ignores a save too soon after another
        let saves = 0, saving = false, ignore = 0, die = 0;
        const conns = new Set();
        const stateMsg = () => JSON.stringify({ ev: 'state', url: 'http://10.0.0.1:8475/abc/', saving, error: null, saved: saves && !saving ? 'woc-logs-x.tar.gz' : null, archives: saves ? [{ name: 'woc-logs-x.tar.gz', size: 2048, mtime: 1 }] : [] }) + '\n';
        const all = () => conns.forEach((c) => c.write(stateMsg()));
        const seen = [];
        const srv = net.createServer((c) => {
            conns.add(c); c.on('close', () => conns.delete(c)); c.on('error', () => {}); c.write(stateMsg());
            c.on('data', () => {
                if (ignore) { ignore--; return; }
                seen.push(fs.readFileSync(path.join(out, 'report.txt'), 'utf8'));
                saving = true; all();
                if (die) { die--; saving = false; setTimeout(() => conns.forEach((x) => x.destroy()), 20); return; }     // killed at it
                setTimeout(() => { saving = false; saves++; all(); }, 40);
            });
        });
        await new Promise((res) => srv.listen(sockP, res));
        const asked = [];
        const psrv = net.createServer((c) => {
            c.on('error', () => {});
            const st = (size, pending, more) => c.write(JSON.stringify(Object.assign({ ev: 'status', busy: null, pending, cockpit_map_size: size, cockpit_map_planned: true }, more)) + '\n');
            st('detail', null);
            c.on('data', (d) => {
                asked.push(JSON.parse(String(d)));
                if (asked.length === 1) { st('detail', null, { state: 'error', reason: 'another change to / is running; try again' }); return; }
                st('detail', null, { busy: 'carplay' });
                setTimeout(() => st('large', 'apply'), 60);
            });
        });
        await new Promise((res) => psrv.listen(patchP, res));
        const { sizeNote, filesText } = require(path.join(APP_DIR, 'dropout_report'));
        const en = (x) => x;
        const r = mk();
        assert.strictEqual(r.events.length, 1, 'the mark from the run before is still there');
        r.page(true);
        assert.strictEqual(filesText(r.view(), en).text, 'Connecting...', 'no answer yet is not "not installed"');
        assert.strictEqual(sizeNote(r.view(), en), 'Connecting...');
        await until('state', () => r.view().service && r.view().size);
        ignore = 1;                       // the first save is not taken: asked again
        r.mark();
        r.mark();
        await until('the save', () => saves === 1 && !r.view().saving);
        const v = r.view();
        assert.strictEqual(v.marks.length, 3);
        assert.strictEqual(v.newest.name, 'woc-logs-x.tar.gz');
        assert.strictEqual((seen[0].match(/Z mark /g) || []).length, 3, 'the report the archive takes has every mark');
        assert(/Cockpit\+ 9\.9\.9/.test(seen[0]));
        assert.strictEqual(fs.readFileSync(path.join(out, 'app.log'), 'utf8'), 'line one\nline two\n');
        assert.strictEqual(fs.statSync(path.join(out, 'report.txt')).mode & 0o777, 0o644, 'the logs service can read it');
        assert.strictEqual(fs.statSync(out).mode & 0o777, 0o755);
        // the service is killed during a save: asked again, and no older file is passed off as the new one
        fs.appendFileSync(path.join(tmpD, 'app.log'), 'cut\0\0\0\nend\n');
        die = 1;
        r.mark();
        await until('the save after the crash', () => saves === 2 && !r.view().saving);
        assert.strictEqual(r.view().error, null);
        assert(/cut<NUL>\nend/.test(fs.readFileSync(path.join(out, 'app.log'), 'utf8')), 'no NUL: the service would drop the whole file');
        // it takes no save any more: given up after a few, and said so
        ignore = 99;
        r.mark();
        await until('giving up', () => !r.view().saving);
        assert.strictEqual(r.view().error, 'failed');
        assert.strictEqual(99 - ignore, 3, 'saves asked for');
        // the map size: a change patchd could not make is told, not shown as made
        assert.strictEqual(r.view().size, 'detail');
        assert.strictEqual(r.toggleMapSize(), true);
        assert.strictEqual(sizeNote(r.view(), en), 'Changing...', 'at once');
        assert.strictEqual(r.toggleMapSize(), false, 'a second press meanwhile does nothing');
        await until('the error', () => r.view().sizeError);
        assert.strictEqual(r.view().size, 'detail');
        assert(/^Not changed/.test(sizeNote(r.view(), en)));
        assert.strictEqual(r.toggleMapSize(), true);
        await until('the size', () => r.view().size === 'large');
        assert.deepStrictEqual(asked, [{ cmd: 'cockpit-map-size', value: 'large' }, { cmd: 'cockpit-map-size', value: 'large' }]);
        assert.strictEqual(sizeNote(r.view(), en), 'Restart the head unit to apply it');
        // from one page to the next the HMI hides first: the connections stay
        const c0 = r.logs.sock;
        r.page(false); r.page(true);
        await perfWait(80);
        assert.strictEqual(r.logs.sock, c0);
        assert(r.view().service);
        r.page(false);
        await until('closing', () => !r.logs.wanted && !r.patchd.wanted);
        assert.strictEqual(r.toggleMapSize(), false, 'nothing to switch without patchd');
        // many silences do not push the driver's marks out
        const marks = r.view().marks.length;
        for (let i = 0; i < 90; i++) r._add({ type: 'silence', at: i, sec: 2, before: 9000 });
        assert.strictEqual(r.events.length, 60);
        assert.strictEqual(r.view().marks.length, marks);
        // our own files could not be written: the page says so
        fs.writeFileSync(path.join(tmpD, 'file'), '');
        const rf = mk({ outDir: path.join(tmpD, 'file', 'x') });
        assert.strictEqual(rf.writeFiles(), false);
        assert(/^Saved without/.test(filesText(Object.assign(rf.view(), { service: true, filesOk: false, newest: { name: 'n', size: 1 } }), en).text));
        rf.stop();
        r.stop(); srv.close(); psrv.close(); conns.forEach((c) => c.destroy());
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    await test('report: the QR page draws the address readably, and says what is missing without it', () => {
        const { drawQrPage, PAGE_W, PAGE_H } = require(path.join(APP_DIR, 'dropout_report'));
        const qrK = require(path.join(KIT_RT, 'qr'));
        const i18nK = require(path.join(KIT_RT, 'i18n'));
        const url = 'http://192.168.43.1:8475/0123456789abcdef0123456789abcdef/';
        const view = { service: true, saving: false, error: null, url, count: 1, newest: { name: 'woc-logs-x.tar.gz', size: 2048 }, filesOk: true, connecting: false, watchedMin: 5, marks: [1000], silences: [{ at: 1000, sec: 2 }], size: 'large', sizePlanned: true, sizePending: true };
        const info = { version: '1.9.30', wifi: 'CarPlay Wi-Fi 2.4 GHz (2437 MHz)', wifiBand: '2.4', offsetMin: 480, nowMs: 86400000 * 3 };
        const cv = drawQrPage(new Canvas(PAGE_W, PAGE_H), view, info, (x) => x);
        const q = qrK.encode(Buffer.from(url), { ecl: 'M' });
        const px = Math.floor(440 / (q.size + 8)), o = 40 + Math.floor((440 - q.size * px) / 2);
        assert(px >= 7, 'modules big enough for a phone: ' + px + ' px');
        for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) {
            const i = ((o + y * px + (px >> 1)) * PAGE_W + o + x * px + (px >> 1)) * 4;
            assert.strictEqual(cv.d[i] < 128, q.get(x, y), 'module ' + x + ',' + y);
        }
        const { hms, silencesText } = require(path.join(APP_DIR, 'dropout_report'));
        assert.strictEqual(hms(1000, 480, 2000), '08:00:01');
        assert.strictEqual(hms(1000, 480, 86400000 * 3), '01-01 08:00:01', 'an earlier day is said');
        assert.strictEqual(silencesText(Object.assign({}, view, { silences: [], watchedMin: 0 }), 1, String, (x) => x), '--', 'not watched is not "none"');
        // nothing runs off the page or is cut, in the longest state, in any language
        const long = Object.assign({}, view, { newest: { name: 'woc-logs-20261222T191201Z.tar.gz', size: 9e6 }, filesOk: false, marks: [1e3, 2e3, 3e3, 4e3], silences: [1e3, 2e3, 3e3].map((at) => ({ at, sec: 12.5, unsure: true })) });
        const prevL = i18nK.getLanguage();
        ['en', 'zh-CN', 'zh-TW'].forEach((lang) => {
            i18nK.setLanguage(lang);
            const c2 = new Canvas(PAGE_W, PAGE_H), tw = PAGE_W - 30 - 530, said = [];
            const text = c2.text.bind(c2);
            c2.text = (t, x, y, size, col, opts) => { if (x === 530) { said.push(t); assert(c2.textWidth(t, size, opts) <= tw && y <= 505, lang + ': ' + t); } return text(t, x, y, size, col, opts); };
            drawQrPage(c2, long, info, i18nK.t);
            assert(said.length >= 11, lang + ' lines: ' + said.length);
            assert.strictEqual(said[said.length - 1], i18nK.t("2.4 GHz: the sound may cut out. Turn the iPhone's Wi-Fi off and on again"), lang + ': the advice whole');
            assert(said.some((t) => t.indexOf('woc-logs-20261222T191201Z.tar.gz (8789 KB)') > 0), lang + ': the file name whole');
            assert(said.some((t) => (t.match(/12\.5 s\?/g) || []).length === 3), lang + ': three silences whole');
        });
        i18nK.setLanguage(prevL);
        const none = drawQrPage(new Canvas(PAGE_W, PAGE_H), Object.assign({}, view, { url: null }), info, (x) => x);
        assert(!Buffer.from(none.d).equals(Buffer.from(cv.d)));
        assert(none.d[(60 * PAGE_W + 60) * 4] < 128, 'no white code box without an address');
        // every text of the two pages has a Chinese translation
        const prev = i18nK.getLanguage();
        ['zh-CN', 'zh-TW'].forEach((lang) => {
            i18nK.setLanguage(lang);
            const src = fs.readFileSync(path.join(APP_DIR, 'dropout_report.js'), 'utf8') + fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8').split('function syncReport')[1].split("ui.onVisible(")[0];
            const keys = [];
            src.replace(/tr\('((?:[^'\\]|\\.)*)'\)/g, (m, k) => { keys.push(k.replace(/\\'/g, "'")); return m; });
            keys.push('larger, as 0.9.22', 'more map', 'Newest file', 'Music dropouts', 'Music dropouts: record & QR code', 'Music just cut out: record and save', 'Show the QR code (download to a phone)');
            assert(keys.length > 20, 'found the texts');
            keys.forEach((k) => assert.notStrictEqual(i18nK.t(k), k, lang + ' has no "' + k + '"'));
        });
        i18nK.setLanguage(prev);
    });

    console.log('\nAll ' + passed + ' tests passed.');
    process.exit(0);
})().catch((err) => {
    console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
});
