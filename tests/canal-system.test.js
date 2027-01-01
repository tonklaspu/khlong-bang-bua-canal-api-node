import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeFreeboardM,
  computeReachSegment,
  computeRiseRateCmPerHr,
  distanceMmToWaterLevelMsl,
  evaluateAlertStatus,
  filterUltrasonicBurst,
} from '../src/api/processing.js';
import { createApp } from '../src/api/server.js';
import { CanalDataStore, MAX_POINTS_PER_STATION } from '../src/api/store.js';
import { STATIONS, getStationById } from '../src/config/stations.js';
import { KhlongBangBuaHydrology, SimulationClock } from '../src/simulator/hydrology.js';
import { computeBootSeqBase } from '../src/simulator/run.js';
import { CanalSensorNode } from '../src/simulator/sensor-node.js';

const BASE_TIME_MS = Date.parse('2027-01-01T06:00:00.000Z');
const API = 'http://localhost:3000';

function makeRecord({ seq, recordedAtMs, samplesMm, samplingMode = 'NORMAL' }) {
  return {
    seq,
    recorded_at: new Date(recordedAtMs).toISOString(),
    samples_mm: samplesMm,
    tof_us: samplesMm.map((mm) => Math.round(((2 * (mm / 1000)) / 349.5) * 1_000_000)),
    air_temp_c: 30.0,
    battery_v: 12.8,
    solar_ma: 320,
    rssi_dbm: -74,
    sampling_mode: samplingMode,
    rtc_drift_ms: 120,
  };
}

function ingestRequest(station, records, tokenOverride) {
  const headers = { 'Content-Type': 'application/json' };
  const token = tokenOverride === undefined ? station.deviceToken : tokenOverride;
  if (token !== null) headers['X-Device-Token'] = token;
  return new Request(`${API}/api/v1/ingest/telemetry`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ device_id: station.deviceId, records }),
  });
}

function scenarioRequest(body) {
  return new Request(`${API}/api/v1/sim-control/scenario`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeClock() {
  return new SimulationClock({
    initialTimeScale: 120,
    initialSimMs: BASE_TIME_MS,
    initialWallMs: BASE_TIME_MS,
  });
}

/** Adapts an Elysia app into a fetch-compatible function for sensor nodes. */
function appFetch(app) {
  return async (input, init) => app.handle(new Request(String(input), init));
}

const okFetch = async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 });

const deterministicNodeOptions = {
  apiBaseUrl: API,
  getTimeScale: () => 120,
  random: () => 0.5, // zero ripple, no echo loss, no debris, no 4G drop
  networkDropProbability: 0,
  debrisSpikeProbability: 0,
  echoLossProbability: 0,
  enableLogging: false,
};

describe('1. Ultrasonic Burst Median Filtering & Calibration', () => {
  it('rejects boat/debris spikes while preserving accurate median water distance', () => {
    const result = filterUltrasonicBurst([3202, 3198, 950, 3205, 3200]);

    assert.equal(result.valid, true);
    assert.equal(result.medianMm, 3200);
    assert.equal(result.qualityFlag, 'DEBRIS_FILTERED');
    assert.deepEqual(result.spikeSamplesMm, [950]);
    assert.deepEqual(result.rejectedSamplesMm, []);

    const kbb01 = getStationById('KBB-01');
    const waterLevelMsl = distanceMmToWaterLevelMsl(kbb01.sensorElevationMsl, result.medianMm);
    assert.equal(waterLevelMsl, 0.4); // 3.60 - 3.200 = +0.40 m.MSL
    assert.equal(computeFreeboardM(kbb01.bankElevationMsl, waterLevelMsl), 1.2);
  });

  it('ignores blinding-zone (< 200 mm) and out-of-range (> 10,000 mm) shots before median', () => {
    const result = filterUltrasonicBurst([75, 199, 3100, 3104, 11_400]);

    assert.equal(result.valid, true);
    assert.deepEqual(result.validSamplesMm, [3100, 3104]);
    assert.deepEqual(result.rejectedSamplesMm, [75, 199, 11_400]);
    assert.equal(result.medianMm, 3102);
    assert.equal(result.qualityFlag, 'LOW_SAMPLE_COUNT');
  });

  it('flags SENSOR_FAULT when all shots fall in blinding zone or out of range', () => {
    const result = filterUltrasonicBurst([50, 120, 199.9, 10_001, 15_000]);

    assert.equal(result.valid, false);
    assert.equal(result.medianMm, null);
    assert.equal(result.qualityFlag, 'SENSOR_FAULT');
    assert.equal(
      evaluateAlertStatus({
        isOffline: false,
        waterLevelMsl: null,
        bankElevationMsl: getStationById('KBB-02').bankElevationMsl,
      }),
      'SENSOR_FAULT',
    );
  });

  it('evaluates rise rate (cm/hr) and alert thresholds accurately', () => {
    const riseRate = computeRiseRateCmPerHr([
      { recordedAtMs: BASE_TIME_MS, waterLevelMsl: 0.4 },
      { recordedAtMs: BASE_TIME_MS + 10 * 60_000, waterLevelMsl: 0.55 },
      { recordedAtMs: BASE_TIME_MS + 20 * 60_000, waterLevelMsl: 0.7 },
    ]);
    assert.equal(riseRate, 90); // +30 cm in 20 min = 90 cm/hr

    const alert = (waterLevelMsl, isOffline = false) =>
      evaluateAlertStatus({ isOffline, waterLevelMsl, bankElevationMsl: 1.4 });
    assert.equal(alert(0.6), 'NORMAL');
    assert.equal(alert(0.9), 'WARNING');
    assert.equal(alert(1.2), 'CRITICAL');
    assert.equal(alert(1.42), 'OVERFLOW');
    assert.equal(alert(0.6, true), 'OFFLINE');
  });
});

describe('2. Sequence Deduplication, Out-of-Order Sorting & Auth', () => {
  it('deduplicates repeated seq numbers while sorting delayed flash-buffer batches chronologically', async () => {
    const app = createApp(new CanalDataStore(120, BASE_TIME_MS));
    const kbb01 = getStationById('KBB-01');

    // Newer seq=10 arrives live first
    const liveRes = await app.handle(
      ingestRequest(kbb01, [
        makeRecord({
          seq: 10,
          recordedAtMs: BASE_TIME_MS + 30 * 60_000,
          samplesMm: [3000, 3002, 2998, 3001, 2999],
        }),
      ]),
    );
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.accepted_count, 1);
    assert.equal(liveBody.duplicate_count, 0);

    // Delayed flash-buffer batch arrives out of order: 8, 7, duplicate 10, 9
    const batchRes = await app.handle(
      ingestRequest(kbb01, [
        makeRecord({
          seq: 8,
          recordedAtMs: BASE_TIME_MS + 10 * 60_000,
          samplesMm: [3150, 3152, 1100, 3148, 3150], // debris spike
        }),
        makeRecord({
          seq: 7,
          recordedAtMs: BASE_TIME_MS,
          samplesMm: [3200, 3201, 3199, 3200, 3202],
        }),
        makeRecord({
          seq: 10, // duplicate!
          recordedAtMs: BASE_TIME_MS + 30 * 60_000,
          samplesMm: [3000, 3002, 2998, 3001, 2999],
        }),
        makeRecord({
          seq: 9,
          recordedAtMs: BASE_TIME_MS + 20 * 60_000,
          samplesMm: [3080, 3082, 120, 3078, 3080], // blinding-zone glitch
        }),
      ]),
    );
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.received_count, 4);
    assert.equal(batchBody.accepted_count, 3);
    assert.equal(batchBody.duplicate_count, 1);

    const tsRes = await app.handle(
      new Request(`${API}/api/v1/stations/KBB-01/timeseries?limit=20&include_raw=true`),
    );
    assert.equal(tsRes.status, 200);
    const tsBody = await tsRes.json();
    assert.equal(tsBody.count, 4);
    assert.equal(tsBody.include_raw, true);
    assert.deepEqual(
      tsBody.points.map((p) => p.seq),
      [7, 8, 9, 10],
    );

    for (let i = 1; i < tsBody.points.length; i += 1) {
      assert.ok(
        Date.parse(tsBody.points[i].recorded_at) > Date.parse(tsBody.points[i - 1].recorded_at),
        'points must be strictly chronological',
      );
    }
    assert.equal(tsBody.points[1].raw.spike_count, 1);
    assert.equal(tsBody.points[1].water_level_msl, 0.45); // 3.60 - 3.150
  });

  it('enforces X-Device-Token authentication and 1,000-point station ring buffer cap', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const kbb01 = getStationById('KBB-01');
    const kbb02 = getStationById('KBB-02');
    const one = [makeRecord({ seq: 1, recordedAtMs: BASE_TIME_MS, samplesMm: [3100] })];

    const noTokenRes = await app.handle(ingestRequest(kbb01, one, null));
    assert.equal(noTokenRes.status, 401);

    const mismatchRes = await app.handle(ingestRequest(kbb01, one, kbb02.deviceToken));
    assert.equal(mismatchRes.status, 403);

    const manyRecords = Array.from({ length: 1050 }, (_, idx) =>
      makeRecord({
        seq: idx + 1,
        recordedAtMs: BASE_TIME_MS + idx * 60_000,
        samplesMm: [3100, 3102, 3098, 3101, 3099],
      }),
    );
    store.ingestBatch(kbb01, manyRecords, { receivedAtMs: BASE_TIME_MS });
    const storedSeries = store.getStationTimeSeries('KBB-01', { limit: 1000 });
    assert.equal(storedSeries.length, MAX_POINTS_PER_STATION);
    assert.equal(storedSeries[0].seq, 51);
    assert.equal(storedSeries[storedSeries.length - 1].seq, 1050);
  });
});

describe('3. Hydrodynamics Wave Propagation Lag & Attenuation', () => {
  it('UPSTREAM_STORM flood peak arrives strictly KBB-01 < KBB-02 < KBB-03 < KBB-04 with attenuation', () => {
    const hydrology = new KhlongBangBuaHydrology({
      clock: makeClock(),
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });

    const baselines = new Map(
      STATIONS.map((s) => [s.stationId, hydrology.getWaterLevelMsl(s.chainageKm, BASE_TIME_MS)]),
    );

    hydrology.setScenario('UPSTREAM_STORM', BASE_TIME_MS);

    const peaks = new Map(
      STATIONS.map((s) => [s.stationId, { peakLevel: -Infinity, peakSurge: -Infinity, peakTimeSec: 0 }]),
    );

    // Sample every 60 simulated seconds over 4 hours
    for (let tSec = 0; tSec <= 14_400; tSec += 60) {
      const simMs = BASE_TIME_MS + tSec * 1000;
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        if (level > peaks.get(station.stationId).peakLevel) {
          peaks.set(station.stationId, {
            peakLevel: level,
            peakSurge: level - baselines.get(station.stationId),
            peakTimeSec: tSec,
          });
        }
      }
    }

    const [p1, p2, p3, p4] = STATIONS.map((s) => peaks.get(s.stationId));

    assert.ok(p1.peakTimeSec < p2.peakTimeSec, 'KBB-01 peaks before KBB-02');
    assert.ok(p2.peakTimeSec < p3.peakTimeSec, 'KBB-02 peaks before KBB-03');
    assert.ok(p3.peakTimeSec < p4.peakTimeSec, 'KBB-03 peaks before KBB-04');

    // 1.3 km at c ≈ 0.55 m/s => > 30 min lag per reach
    assert.ok(p2.peakTimeSec - p1.peakTimeSec >= 1800);
    assert.ok(p3.peakTimeSec - p2.peakTimeSec >= 1800);
    assert.ok(p4.peakTimeSec - p3.peakTimeSec >= 1800);

    // Exponential downstream attenuation
    assert.ok(p1.peakSurge > p2.peakSurge);
    assert.ok(p2.peakSurge > p3.peakSurge);
    assert.ok(p3.peakSurge > p4.peakSurge);
    assert.ok(p4.peakSurge > 0.5);
  });

  it('GET /api/v1/canal/timeseries-compare aligns multi-station flood wave peaks in order', async () => {
    const hydrology = new KhlongBangBuaHydrology({
      clock: makeClock(),
      initialScenario: 'UPSTREAM_STORM',
      scenarioStartSimMs: BASE_TIME_MS,
      enableLogging: false,
    });
    const store = new CanalDataStore(120, BASE_TIME_MS);
    store.updateScenario({ scenario: 'UPSTREAM_STORM' }, BASE_TIME_MS);
    const app = createApp(store);

    // 3.5 hours of storm telemetry every 5 simulated minutes
    for (let step = 0; step <= 42; step += 1) {
      const simMs = BASE_TIME_MS + step * 5 * 60_000;
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        const distMm = (station.sensorElevationMsl - level) * 1000;
        store.ingestBatch(station, [
          makeRecord({
            seq: step + 1,
            recordedAtMs: simMs,
            samplesMm: [distMm, distMm + 2, distMm - 2, distMm + 1, distMm - 1],
          }),
        ]);
      }
    }

    const res = await app.handle(
      new Request(`${API}/api/v1/canal/timeseries-compare?limit=60&bucket_seconds=300`),
    );
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.ok(body.timeline.length > 20);
    assert.ok(body.peaks[0].peak_level_msl > 1.3);
    const peakTimes = body.peaks.map((p) => Date.parse(p.peak_at));
    assert.ok(peakTimes[0] < peakTimes[1]);
    assert.ok(peakTimes[1] < peakTimes[2]);
    assert.ok(peakTimes[2] < peakTimes[3]);
  });
});

describe('4. Backwater Scenario & Reach Segment Hydraulics', () => {
  it('LAT_PHRAO_BACKWATER flips downstream reach flow_status to BACKWATER_REVERSE', async () => {
    const hydrology = new KhlongBangBuaHydrology({
      clock: makeClock(),
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });
    const app = createApp(new CanalDataStore(120, BASE_TIME_MS));

    const postAllStations = async (simMs, seq) => {
      for (const station of STATIONS) {
        const level = hydrology.getWaterLevelMsl(station.chainageKm, simMs);
        const distMm = (station.sensorElevationMsl - level) * 1000;
        const res = await app.handle(
          ingestRequest(station, [
            makeRecord({
              seq,
              recordedAtMs: simMs,
              samplesMm: [distMm, distMm + 1, distMm - 1, distMm, distMm + 2],
            }),
          ]),
        );
        assert.equal(res.status, 200);
      }
    };

    // Baseline NORMAL_FLOW: all reaches flow downstream
    await postAllStations(BASE_TIME_MS, 1);
    const normalProfile = await (await app.handle(new Request(`${API}/api/v1/canal/profile`))).json();
    assert.equal(normalProfile.segments.length, 3);
    for (const seg of normalProfile.segments) {
      assert.equal(seg.flow_status, 'FLOWING_DOWNSTREAM');
      assert.ok(seg.head_diff_m > 0.015);
    }

    // Trigger LAT_PHRAO_BACKWATER via sim-control and advance 45 simulated minutes
    const ctrlRes = await app.handle(scenarioRequest({ scenario: 'LAT_PHRAO_BACKWATER' }));
    assert.equal(ctrlRes.status, 200);

    hydrology.setScenario('LAT_PHRAO_BACKWATER', BASE_TIME_MS + 60_000);
    await postAllStations(BASE_TIME_MS + 46 * 60_000, 2);

    const bwRes = await app.handle(new Request(`${API}/api/v1/canal/profile`));
    assert.equal(bwRes.status, 200);
    const bwProfile = await bwRes.json();

    assert.equal(bwProfile.active_scenario, 'LAT_PHRAO_BACKWATER');
    const downstreamSegment = bwProfile.segments.find((s) => s.segment_id === 'KBB-03_TO_KBB-04');
    assert.ok(downstreamSegment);
    assert.equal(downstreamSegment.flow_status, 'BACKWATER_REVERSE');
    assert.ok(downstreamSegment.head_diff_m < -0.015);
    assert.ok(downstreamSegment.hydraulic_slope_m_per_km < 0);
  });

  it('PUMP_ACTIVE draws down downstream water level and increases downstream gradient', () => {
    const hydrology = new KhlongBangBuaHydrology({
      clock: makeClock(),
      initialScenario: 'NORMAL_FLOW',
      enableLogging: false,
    });
    const kbb03 = getStationById('KBB-03');
    const kbb04 = getStationById('KBB-04');

    const normalKbb04 = hydrology.getWaterLevelMsl(kbb04.chainageKm, BASE_TIME_MS);
    hydrology.setScenario('PUMP_ACTIVE', BASE_TIME_MS);

    const afterPumpMs = BASE_TIME_MS + 45 * 60_000;
    const pumpKbb03 = hydrology.getWaterLevelMsl(kbb03.chainageKm, afterPumpMs);
    const pumpKbb04 = hydrology.getWaterLevelMsl(kbb04.chainageKm, afterPumpMs);

    assert.ok(pumpKbb04 < normalKbb04 - 0.5);
    const seg = computeReachSegment(kbb03, pumpKbb03, kbb04, pumpKbb04);
    assert.equal(seg.flow_status, 'FLOWING_DOWNSTREAM');
    assert.ok(seg.head_diff_m > 0.35);
  });
});

describe('5. Independent Sensor Node Store-and-Forward, Adaptive Sampling & Restart', () => {
  it('retains failed HTTP posts in flash buffer and flushes complete batch on reconnect', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const forward = appFetch(app);

    let simTimeMs = BASE_TIME_MS;
    let simulateOutage = true;
    let postAttemptCount = 0;

    const node = new CanalSensorNode({
      ...deterministicNodeOptions,
      station: getStationById('KBB-02'),
      measureWaterSurfaceMsl: () => 0.35,
      getSimTimeMs: () => simTimeMs,
      fetchImpl: async (input, init) => {
        postAttemptCount += 1;
        if (simulateOutage) return new Response('Service Unavailable', { status: 503 });
        return forward(input, init);
      },
    });

    for (let i = 0; i < 3; i += 1) {
      const outcome = await node.performWakeCycle();
      assert.equal(outcome.transmitted, false);
      assert.equal(outcome.dropReason, 'HTTP_ERROR');
      assert.equal(outcome.bufferDepth, i + 1);
      simTimeMs += 600_000;
    }

    const bufferedBeforeReconnect = node.getFlashBufferSnapshot();
    assert.deepEqual(
      bufferedBeforeReconnect.map((r) => r.seq),
      [1, 2, 3],
    );

    simulateOutage = false;
    const reconnectOutcome = await node.performWakeCycle();
    assert.equal(reconnectOutcome.transmitted, true);
    assert.equal(reconnectOutcome.flushedCount, 4);
    assert.equal(reconnectOutcome.bufferDepth, 0);
    assert.equal(postAttemptCount, 4);

    const stored = store.getStationTimeSeries('KBB-02', { limit: 10, includeRaw: true });
    assert.deepEqual(
      stored.map((p) => p.seq),
      [1, 2, 3, 4],
    );
    assert.equal(stored[0].recorded_at, bufferedBeforeReconnect[0].recorded_at);
    assert.equal(stored[0].raw.samples_mm.length, 5);
    assert.equal(stored[0].raw.tof_us.length, 5);
  });

  it('switches adaptively from NORMAL (600s) to FAST_ALARM (60s) on rapid rise, with hysteresis back', async () => {
    let simTimeMs = BASE_TIME_MS;
    let currentWaterMsl = 0.3;

    const node = new CanalSensorNode({
      ...deterministicNodeOptions,
      station: getStationById('KBB-02'), // bank +1.40 m.MSL
      measureWaterSurfaceMsl: () => currentWaterMsl,
      getSimTimeMs: () => simTimeMs,
      fetchImpl: okFetch,
    });

    await node.performWakeCycle();
    assert.equal(node.getSamplingMode(), 'NORMAL');
    assert.equal(node.getSamplingIntervalSimSeconds(), 600);

    // +20 cm in 10 min = 120 cm/hr
    simTimeMs += 600_000;
    currentWaterMsl = 0.5;
    await node.performWakeCycle();
    assert.equal(node.getSamplingMode(), 'FAST_ALARM');
    assert.equal(node.getSamplingIntervalSimSeconds(), 60);

    simTimeMs += 600_000;
    await node.performWakeCycle();
    assert.equal(node.getSamplingMode(), 'FAST_ALARM'); // calm streak 1

    simTimeMs += 600_000;
    await node.performWakeCycle();
    assert.equal(node.getSamplingMode(), 'NORMAL'); // calm streak 2 -> back to NORMAL
  });

  it('restarted simulator with higher initialSeq is accepted instead of dropped as duplicates', async () => {
    const store = new CanalDataStore(120, BASE_TIME_MS);
    const app = createApp(store);
    const kbb03 = getStationById('KBB-03');
    let simTimeMs = BASE_TIME_MS;

    const bootNode = (initialSeq) =>
      new CanalSensorNode({
        ...deterministicNodeOptions,
        station: kbb03,
        initialSeq,
        measureWaterSurfaceMsl: () => 0.25,
        getSimTimeMs: () => simTimeMs,
        fetchImpl: appFetch(app),
      });

    // First simulator run: seq 1..3 accepted
    const firstRun = bootNode(0);
    for (let i = 0; i < 3; i += 1) {
      await firstRun.performWakeCycle();
      simTimeMs += 600_000;
    }
    assert.equal(store.getStationSnapshot('KBB-03').buffered_points, 3);

    // Legacy behaviour (restart at seq 0) is silently dropped as duplicates by the server
    const legacyRestart = bootNode(0);
    const legacyOutcome = await legacyRestart.performWakeCycle();
    assert.equal(legacyOutcome.transmitted, true);
    assert.equal(store.getStationSnapshot('KBB-03').buffered_points, 3, 'legacy restart data lost');
    simTimeMs += 600_000;

    // Fixed behaviour: restart with an epoch-derived seq base is always accepted
    const bootBase = computeBootSeqBase(Date.parse('2027-01-01T12:00:00Z'));
    assert.equal(bootBase, Math.floor(Date.parse('2027-01-01T12:00:00Z') / 1000) * 100);
    assert.ok(bootBase > computeBootSeqBase(Date.parse('2027-01-01T11:59:59Z')));

    const fixedRestart = bootNode(bootBase);
    for (let i = 0; i < 2; i += 1) {
      await fixedRestart.performWakeCycle();
      simTimeMs += 600_000;
    }

    const series = store.getStationTimeSeries('KBB-03', { limit: 20 });
    assert.deepEqual(
      series.map((p) => p.seq),
      [1, 2, 3, bootBase + 1, bootBase + 2],
    );
    assert.throws(() => bootNode(-1), RangeError);
  });

  it('clamps battery dt so a large simulated clock jump cannot swing voltage in one tick', async () => {
    let simTimeMs = BASE_TIME_MS; // 13:00 ICT, strong solar charging
    const node = new CanalSensorNode({
      ...deterministicNodeOptions,
      station: getStationById('KBB-04'),
      measureWaterSurfaceMsl: () => 0.12,
      getSimTimeMs: () => simTimeMs,
      isForcedOffline: () => true,
      fetchImpl: okFetch,
    });

    await node.performWakeCycle();
    const before = node.getBatteryVoltage();

    simTimeMs += 48 * 3_600_000; // 48 h jump (e.g. TIME_SCALE / scenario clock jump)
    await node.performWakeCycle();
    const after = node.getBatteryVoltage();

    const [r1, r2] = node.getFlashBufferSnapshot();
    assert.equal(r1.battery_v, before);
    assert.equal(r2.battery_v, after);
    assert.ok(Math.abs(after - before) < 0.05, `battery swing ${after - before} V too large`);
    assert.ok(after < 13.85, 'battery must not saturate from a single clock jump');
  });
});

describe('6. Dashboard Endpoints & Sim-Control API Validation', () => {
  it('serves lightweight single-page web test console at GET /', async () => {
    const app = createApp(new CanalDataStore(120, BASE_TIME_MS));
    const res = await app.handle(new Request(`${API}/`));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    const html = await res.text();
    for (const marker of [
      'Longitudinal Canal Profile',
      'Multi-Station Hydrograph',
      'UPSTREAM_STORM',
      'LAT_PHRAO_BACKWATER',
      'PUMP_ACTIVE',
    ]) {
      assert.ok(html.includes(marker), `index.html should include ${marker}`);
    }
  });

  it('exposes stations list, sim-control updates, and handles 404/400/422 gracefully', async () => {
    const app = createApp(new CanalDataStore(120, BASE_TIME_MS));

    const stationsRes = await app.handle(new Request(`${API}/api/v1/stations`));
    assert.equal(stationsRes.status, 200);
    const stationsBody = await stationsRes.json();
    assert.equal(stationsBody.total_stations, 4);
    assert.deepEqual(
      stationsBody.stations.map((s) => s.station_id),
      ['KBB-01', 'KBB-02', 'KBB-03', 'KBB-04'],
    );

    const updateRes = await app.handle(
      scenarioRequest({
        scenario: 'UPSTREAM_STORM',
        TIME_SCALE: 240,
        force_offline_node: 'NODE-KBB-02',
      }),
    );
    assert.equal(updateRes.status, 200);
    const scenarioBody = await updateRes.json();
    assert.equal(scenarioBody.scenario, 'UPSTREAM_STORM');
    assert.equal(scenarioBody.time_scale, 240);
    assert.deepEqual(scenarioBody.offline_nodes, ['KBB-02']);

    const notFoundRes = await app.handle(new Request(`${API}/api/v1/stations/KBB-99/timeseries`));
    assert.equal(notFoundRes.status, 404);

    const badNodeRes = await app.handle(scenarioRequest({ force_offline_node: 'INVALID-NODE' }));
    assert.equal(badNodeRes.status, 400);

    const kbb01 = getStationById('KBB-01');
    const badTimestampRes = await app.handle(
      ingestRequest(kbb01, [
        {
          seq: 1,
          recorded_at: 'not-a-timestamp',
          samples_mm: [3100, 3102, 3098, 3101, 3099],
          air_temp_c: 30,
          battery_v: 12.6,
          solar_ma: 200,
          rssi_dbm: -75,
        },
      ]),
    );
    assert.equal(badTimestampRes.status, 422);
  });

  it('sensor node computes temperature-compensated ToF and respects forced offline state', async () => {
    let forcedOffline = true;
    const node = new CanalSensorNode({
      ...deterministicNodeOptions,
      station: getStationById('KBB-01'),
      measureWaterSurfaceMsl: () => 0.4, // (3.60 - 0.40) * 1000 = 3200 mm
      getSimTimeMs: () => BASE_TIME_MS,
      isForcedOffline: () => forcedOffline,
      fetchImpl: okFetch,
    });

    const offlineOutcome = await node.performWakeCycle();
    assert.equal(offlineOutcome.transmitted, false);
    assert.equal(offlineOutcome.dropReason, 'FORCED_OFFLINE');
    assert.equal(offlineOutcome.bufferDepth, 1);

    const record = node.getFlashBufferSnapshot()[0];
    assert.deepEqual(record.samples_mm, [3200, 3200, 3200, 3200, 3200]);
    const expectedSpeedOfSound = 331.3 + 0.606 * record.air_temp_c;
    const expectedTofUs = ((2 * 3.2) / expectedSpeedOfSound) * 1_000_000;
    assert.ok(Math.abs(record.tof_us[0] - expectedTofUs) < 1.0);

    forcedOffline = false;
    const onlineOutcome = await node.performWakeCycle();
    assert.equal(onlineOutcome.transmitted, true);
    assert.equal(onlineOutcome.flushedCount, 2);
    assert.equal(onlineOutcome.bufferDepth, 0);
  });
});
