import {
  CANAL_LENGTH_KM,
  CANAL_NAME,
  STATIONS,
  getStationById,
  resolveStationId,
} from '../config/stations.js';
import {
  classifyTrend,
  computeFreeboardM,
  computeOfflineThresholdMs,
  computeReachSegment,
  computeRiseRateCmPerHr,
  computeWaterDepthM,
  distanceMmToWaterLevelMsl,
  evaluateAlertStatus,
  filterUltrasonicBurst,
  roundTo,
} from './processing.js';

/**
 * Storage abstraction for canal telemetry.
 *
 * Any replacement backend (e.g. PostgreSQL / TimescaleDB) must implement the same
 * method contract as `CanalDataStore`:
 *   ingestBatch(station, records, options?) -> IngestBatchResult
 *   getStationSnapshot(stationId, nowMs?) -> StationSnapshot
 *   getAllStationSnapshots(nowMs?) -> StationSnapshot[]
 *   getStationTimeSeries(stationId, { limit, includeRaw }?) -> TimeSeriesPoint[]
 *   getCanalProfile(nowMs?) -> CanalProfileResponse
 *   getAlignedTimeSeriesCompare({ limit, bucketSeconds, fill, nowMs }?) -> TimeSeriesCompareResponse
 *   getScenario() -> ScenarioState
 *   updateScenario(patch, nowMs?) -> ScenarioState
 *   reset(nowMs?) -> void
 */

export const SCENARIO_NAMES = Object.freeze([
  'NORMAL_FLOW',
  'UPSTREAM_STORM',
  'LAT_PHRAO_BACKWATER',
  'PUMP_ACTIVE',
]);

export const MAX_POINTS_PER_STATION = 1000;
const MAX_TRACKED_SEQS_PER_DEVICE = 50_000;
const MAX_INTERPOLATION_GAP_MS = 15 * 60 * 1000;

function createEmptyBucket() {
  return {
    records: [],
    seenSeqs: new Set(),
    seqOrderQueue: [],
    lastReceivedAtMs: null,
    totalAccepted: 0,
    totalDuplicates: 0,
    totalFaults: 0,
  };
}

function defaultTimeScaleFromEnv() {
  const parsed = Number(process.env.TIME_SCALE);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3600) return parsed;
  return 120;
}

export class CanalDataStore {
  constructor(initialTimeScale = defaultTimeScaleFromEnv(), nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    this.buckets = new Map();
    this.scenarioState = {
      scenario: 'NORMAL_FLOW',
      time_scale: initialTimeScale,
      offline_nodes: [],
      revision: 1,
      scenario_started_at: nowIso,
      updated_at: nowIso,
    };
    this.initBuckets();
  }

  initBuckets() {
    this.buckets.clear();
    for (const station of STATIONS) {
      this.buckets.set(station.stationId, createEmptyBucket());
    }
  }

  getBucket(stationId) {
    const bucket = this.buckets.get(stationId);
    if (!bucket) throw new Error(`Unknown station bucket: ${stationId}`);
    return bucket;
  }

  trackSeq(bucket, seq) {
    bucket.seenSeqs.add(seq);
    bucket.seqOrderQueue.push(seq);
    if (bucket.seqOrderQueue.length > MAX_TRACKED_SEQS_PER_DEVICE) {
      const evicted = bucket.seqOrderQueue.shift();
      if (evicted !== undefined) bucket.seenSeqs.delete(evicted);
    }
  }

  /** Binary-inserts a record by (recordedAtMs, seq) so delayed batches stay chronologically sorted. */
  insertChronologically(records, record) {
    const len = records.length;
    if (len === 0) {
      records.push(record);
      return 0;
    }

    const last = records[len - 1];
    if (
      record.recordedAtMs > last.recordedAtMs ||
      (record.recordedAtMs === last.recordedAtMs && record.seq >= last.seq)
    ) {
      records.push(record);
      return len;
    }

    let low = 0;
    let high = len;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const midRecord = records[mid];
      if (
        midRecord.recordedAtMs < record.recordedAtMs ||
        (midRecord.recordedAtMs === record.recordedAtMs && midRecord.seq < record.seq)
      ) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    records.splice(low, 0, record);
    return low;
  }

  recomputeRiseRatesFrom(records, startIndex) {
    for (let i = Math.max(0, startIndex); i < records.length; i += 1) {
      const current = records[i];
      if (current.water_level_msl === null) {
        current.rise_rate_cm_hr = null;
        continue;
      }
      const prefix = records
        .slice(Math.max(0, i - 60), i + 1)
        .map((r) => ({ recordedAtMs: r.recordedAtMs, waterLevelMsl: r.water_level_msl }));
      current.rise_rate_cm_hr = computeRiseRateCmPerHr(prefix);
    }
  }

  ingestBatch(station, records, options = {}) {
    const receivedAtMs = options.receivedAtMs ?? Date.now();
    const receivedAtIso = new Date(receivedAtMs).toISOString();
    const defaultSamplingMode = options.defaultSamplingMode ?? 'NORMAL';
    const bucket = this.getBucket(station.stationId);

    let acceptedCount = 0;
    let duplicateCount = 0;
    let faultCount = 0;
    let earliestInsertedIndex = Number.POSITIVE_INFINITY;

    for (const rawRecord of records) {
      if (bucket.seenSeqs.has(rawRecord.seq)) {
        duplicateCount += 1;
        bucket.totalDuplicates += 1;
        continue;
      }

      const parsedMs = Date.parse(rawRecord.recorded_at);
      if (!Number.isFinite(parsedMs)) {
        throw new Error(`Invalid ISO-8601 recorded_at timestamp for seq ${rawRecord.seq}`);
      }

      const filtered = filterUltrasonicBurst(rawRecord.samples_mm);
      const waterLevelMsl =
        filtered.valid && filtered.medianMm !== null
          ? distanceMmToWaterLevelMsl(station.sensorElevationMsl, filtered.medianMm)
          : null;
      const freeboardM =
        waterLevelMsl !== null ? computeFreeboardM(station.bankElevationMsl, waterLevelMsl) : null;
      const waterDepthM =
        waterLevelMsl !== null ? computeWaterDepthM(station.bedElevationMsl, waterLevelMsl) : null;
      const alertStatus = evaluateAlertStatus({
        isOffline: false,
        waterLevelMsl,
        bankElevationMsl: station.bankElevationMsl,
        warningFreeboardM: station.warningFreeboardM,
        criticalFreeboardM: station.criticalFreeboardM,
      });

      if (!filtered.valid) {
        faultCount += 1;
        bucket.totalFaults += 1;
      }

      const stored = {
        seq: rawRecord.seq,
        recordedAtMs: parsedMs,
        recorded_at: new Date(parsedMs).toISOString(),
        received_at: receivedAtIso,
        water_level_msl: waterLevelMsl,
        freeboard_m: freeboardM,
        water_depth_m: waterDepthM,
        median_distance_mm: filtered.medianMm,
        rise_rate_cm_hr: null,
        alert_status: alertStatus,
        quality_flag: filtered.qualityFlag,
        air_temp_c: roundTo(rawRecord.air_temp_c, 2),
        battery_v: roundTo(rawRecord.battery_v, 3),
        solar_ma: roundTo(rawRecord.solar_ma, 1),
        rssi_dbm: Math.round(rawRecord.rssi_dbm),
        sampling_mode: rawRecord.sampling_mode ?? defaultSamplingMode,
        raw: {
          samples_mm: rawRecord.samples_mm.map((v) => roundTo(v, 2)),
          tof_us: (rawRecord.tof_us ?? []).map((v) => roundTo(v, 1)),
          valid_sample_count: filtered.validSamplesMm.length,
          rejected_sample_count: filtered.rejectedSamplesMm.length,
          spike_count: filtered.spikeSamplesMm.length,
          spread_mm: filtered.spreadMm,
          rtc_drift_ms: roundTo(rawRecord.rtc_drift_ms ?? 0, 1),
        },
      };

      this.trackSeq(bucket, rawRecord.seq);
      const insertedIndex = this.insertChronologically(bucket.records, stored);
      if (insertedIndex < earliestInsertedIndex) earliestInsertedIndex = insertedIndex;
      acceptedCount += 1;
      bucket.totalAccepted += 1;
    }

    bucket.lastReceivedAtMs = receivedAtMs;

    if (bucket.records.length > MAX_POINTS_PER_STATION) {
      const overflow = bucket.records.length - MAX_POINTS_PER_STATION;
      bucket.records.splice(0, overflow);
      earliestInsertedIndex = Math.max(0, earliestInsertedIndex - overflow);
    }

    if (acceptedCount > 0 && Number.isFinite(earliestInsertedIndex)) {
      this.recomputeRiseRatesFrom(bucket.records, earliestInsertedIndex);
    }

    const latest = bucket.records[bucket.records.length - 1];
    const latestAlert = latest
      ? latest.alert_status
      : evaluateAlertStatus({
          isOffline: false,
          waterLevelMsl: null,
          bankElevationMsl: station.bankElevationMsl,
        });

    return {
      device_id: station.deviceId,
      station_id: station.stationId,
      received_count: records.length,
      accepted_count: acceptedCount,
      duplicate_count: duplicateCount,
      fault_count: faultCount,
      latest_water_level_msl: latest?.water_level_msl ?? null,
      latest_alert_status: latestAlert,
      server_time: receivedAtIso,
    };
  }

  getStationSnapshot(stationId, nowMs = Date.now()) {
    const station = getStationById(stationId);
    if (!station) throw new Error(`Unknown station: ${stationId}`);

    const bucket = this.getBucket(station.stationId);
    const latest = bucket.records[bucket.records.length - 1] ?? null;
    const offlineThresholdMs = computeOfflineThresholdMs(this.scenarioState.time_scale);
    const isOnline =
      bucket.lastReceivedAtMs !== null && nowMs - bucket.lastReceivedAtMs <= offlineThresholdMs;

    const alertStatus = evaluateAlertStatus({
      isOffline: !isOnline,
      waterLevelMsl: latest?.water_level_msl ?? null,
      bankElevationMsl: station.bankElevationMsl,
      warningFreeboardM: station.warningFreeboardM,
      criticalFreeboardM: station.criticalFreeboardM,
    });

    const riseRate = latest?.rise_rate_cm_hr ?? null;

    return {
      station_id: station.stationId,
      device_id: station.deviceId,
      name: station.name,
      name_th: station.nameTh,
      location: station.location,
      chainage_km: station.chainageKm,
      coordinates: { lat: station.coordinates.lat, lng: station.coordinates.lng },
      bed_elevation_msl: station.bedElevationMsl,
      bank_elevation_msl: station.bankElevationMsl,
      sensor_elevation_msl: station.sensorElevationMsl,
      water_level_msl: latest?.water_level_msl ?? null,
      freeboard_m: latest?.freeboard_m ?? null,
      water_depth_m: latest?.water_depth_m ?? null,
      distance_mm: latest?.median_distance_mm ?? null,
      rise_rate_cm_hr: riseRate,
      trend: classifyTrend(riseRate),
      alert_status: alertStatus,
      quality_flag: latest?.quality_flag ?? null,
      air_temp_c: latest?.air_temp_c ?? null,
      battery_v: latest?.battery_v ?? null,
      solar_ma: latest?.solar_ma ?? null,
      rssi_dbm: latest?.rssi_dbm ?? null,
      sampling_mode: latest?.sampling_mode ?? null,
      is_online: isOnline,
      last_recorded_at: latest?.recorded_at ?? null,
      last_received_at:
        bucket.lastReceivedAtMs !== null ? new Date(bucket.lastReceivedAtMs).toISOString() : null,
      last_seq: latest?.seq ?? null,
      buffered_points: bucket.records.length,
    };
  }

  getAllStationSnapshots(nowMs = Date.now()) {
    return STATIONS.map((station) => this.getStationSnapshot(station.stationId, nowMs));
  }

  getStationTimeSeries(stationId, options = {}) {
    const bucket = this.getBucket(stationId);
    const limit = Math.min(MAX_POINTS_PER_STATION, Math.max(1, options.limit ?? 100));
    const includeRaw = options.includeRaw ?? false;

    return bucket.records.slice(-limit).map((record) => {
      const base = {
        seq: record.seq,
        recorded_at: record.recorded_at,
        received_at: record.received_at,
        water_level_msl: record.water_level_msl,
        freeboard_m: record.freeboard_m,
        water_depth_m: record.water_depth_m,
        median_distance_mm: record.median_distance_mm,
        rise_rate_cm_hr: record.rise_rate_cm_hr,
        alert_status: record.alert_status,
        quality_flag: record.quality_flag,
        air_temp_c: record.air_temp_c,
        battery_v: record.battery_v,
        solar_ma: record.solar_ma,
        rssi_dbm: record.rssi_dbm,
        sampling_mode: record.sampling_mode,
      };
      if (!includeRaw) return base;
      return {
        ...base,
        raw: {
          ...record.raw,
          samples_mm: [...record.raw.samples_mm],
          tof_us: [...record.raw.tof_us],
        },
      };
    });
  }

  getCanalProfile(nowMs = Date.now()) {
    const snapshots = this.getAllStationSnapshots(nowMs);
    const profile = snapshots.map((snap) => ({
      station_id: snap.station_id,
      device_id: snap.device_id,
      name: snap.name,
      name_th: snap.name_th,
      chainage_km: snap.chainage_km,
      bed_elevation_msl: snap.bed_elevation_msl,
      bank_elevation_msl: snap.bank_elevation_msl,
      sensor_elevation_msl: snap.sensor_elevation_msl,
      water_level_msl: snap.water_level_msl,
      freeboard_m: snap.freeboard_m,
      water_depth_m: snap.water_depth_m,
      rise_rate_cm_hr: snap.rise_rate_cm_hr,
      trend: snap.trend,
      alert_status: snap.alert_status,
      is_online: snap.is_online,
      recorded_at: snap.last_recorded_at,
    }));

    const segments = [];
    for (let i = 0; i < STATIONS.length - 1; i += 1) {
      segments.push(
        computeReachSegment(
          STATIONS[i],
          snapshots[i].water_level_msl,
          STATIONS[i + 1],
          snapshots[i + 1].water_level_msl,
        ),
      );
    }

    return {
      canal_name: CANAL_NAME,
      total_length_km: CANAL_LENGTH_KM,
      active_scenario: this.scenarioState.scenario,
      time_scale: this.scenarioState.time_scale,
      generated_at: new Date(nowMs).toISOString(),
      profile,
      segments,
    };
  }

  getAlignedTimeSeriesCompare(options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const limit = Math.min(MAX_POINTS_PER_STATION, Math.max(1, options.limit ?? 120));
    const bucketSeconds = Math.min(3600, Math.max(10, options.bucketSeconds ?? 60));
    const bucketMs = bucketSeconds * 1000;
    const fillMode = options.fill ?? 'interpolate';

    const bucketTimestampsSet = new Set();
    const stationValidRecords = new Map();
    const stationBucketValues = new Map();

    for (const station of STATIONS) {
      const validRecords = this.getBucket(station.stationId).records.filter(
        (r) => r.water_level_msl !== null,
      );
      stationValidRecords.set(station.stationId, validRecords);

      const perBucket = new Map();
      for (const rec of validRecords) {
        const alignedTs = Math.floor(rec.recordedAtMs / bucketMs) * bucketMs;
        bucketTimestampsSet.add(alignedTs);
        perBucket.set(alignedTs, rec.water_level_msl);
      }
      stationBucketValues.set(station.stationId, perBucket);
    }

    const sortedTimestamps = [...bucketTimestampsSet].sort((a, b) => a - b).slice(-limit);

    const timeline = sortedTimestamps.map((ts) => {
      const levels = { 'KBB-01': null, 'KBB-02': null, 'KBB-03': null, 'KBB-04': null };
      for (const station of STATIONS) {
        const directValue = stationBucketValues.get(station.stationId)?.get(ts);
        if (directValue !== undefined) {
          levels[station.stationId] = directValue;
        } else if (fillMode === 'interpolate') {
          levels[station.stationId] = this.interpolateAt(
            stationValidRecords.get(station.stationId) ?? [],
            ts,
          );
        }
      }
      return { timestamp: new Date(ts).toISOString(), levels_msl: levels };
    });

    const firstTs = sortedTimestamps[0];
    const lastTs = sortedTimestamps[sortedTimestamps.length - 1];

    const peaks = STATIONS.map((station) => {
      let peakLevel = null;
      let peakAt = null;
      for (const rec of stationValidRecords.get(station.stationId) ?? []) {
        if (firstTs !== undefined && rec.recordedAtMs < firstTs) continue;
        if (lastTs !== undefined && rec.recordedAtMs >= lastTs + bucketMs) continue;
        if (peakLevel === null || rec.water_level_msl > peakLevel) {
          peakLevel = rec.water_level_msl;
          peakAt = rec.recorded_at;
        }
      }
      return {
        station_id: station.stationId,
        chainage_km: station.chainageKm,
        peak_level_msl: peakLevel,
        peak_at: peakAt,
      };
    });

    return {
      canal_name: CANAL_NAME,
      active_scenario: this.scenarioState.scenario,
      bucket_seconds: bucketSeconds,
      fill_mode: fillMode,
      generated_at: new Date(nowMs).toISOString(),
      stations: STATIONS.map((station) => ({
        station_id: station.stationId,
        name: station.name,
        chainage_km: station.chainageKm,
        bank_elevation_msl: station.bankElevationMsl,
      })),
      peaks,
      timeline,
    };
  }

  interpolateAt(validRecords, targetMs) {
    if (validRecords.length < 2) return null;

    const first = validRecords[0];
    const last = validRecords[validRecords.length - 1];
    if (targetMs < first.recordedAtMs || targetMs > last.recordedAtMs) return null;

    let low = 0;
    let high = validRecords.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const midRec = validRecords[mid];
      if (midRec.recordedAtMs === targetMs) return midRec.water_level_msl;
      if (midRec.recordedAtMs < targetMs) low = mid + 1;
      else high = mid - 1;
    }

    const prev = validRecords[high];
    const next = validRecords[low];
    if (!prev || !next || prev.water_level_msl === null || next.water_level_msl === null) {
      return null;
    }

    const gapMs = next.recordedAtMs - prev.recordedAtMs;
    if (gapMs <= 0 || gapMs > MAX_INTERPOLATION_GAP_MS) return null;

    const ratio = (targetMs - prev.recordedAtMs) / gapMs;
    return roundTo(prev.water_level_msl + (next.water_level_msl - prev.water_level_msl) * ratio, 4);
  }

  getScenario() {
    return { ...this.scenarioState, offline_nodes: [...this.scenarioState.offline_nodes] };
  }

  updateScenario(patch, nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    let offlineSet = new Set(this.scenarioState.offline_nodes);

    const resolveOrThrow = (id) => {
      const resolved = resolveStationId(id);
      if (!resolved) throw new Error(`Unknown station or device identifier: ${id}`);
      return resolved;
    };

    if (patch.offline_nodes !== undefined) {
      offlineSet = new Set(patch.offline_nodes.map(resolveOrThrow));
    }
    if (patch.force_offline_node !== undefined) {
      offlineSet.add(resolveOrThrow(patch.force_offline_node));
    }
    if (patch.restore_node !== undefined) {
      offlineSet.delete(resolveOrThrow(patch.restore_node));
    }

    const restartTimer = patch.scenario !== undefined || patch.reset_scenario_timer === true;

    this.scenarioState = {
      scenario: patch.scenario ?? this.scenarioState.scenario,
      time_scale: patch.time_scale ?? this.scenarioState.time_scale,
      offline_nodes: STATIONS.map((s) => s.stationId).filter((id) => offlineSet.has(id)),
      revision: this.scenarioState.revision + 1,
      scenario_started_at: restartTimer ? nowIso : this.scenarioState.scenario_started_at,
      updated_at: nowIso,
    };

    return this.getScenario();
  }

  reset(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    this.initBuckets();
    this.scenarioState = {
      scenario: 'NORMAL_FLOW',
      time_scale: defaultTimeScaleFromEnv(),
      offline_nodes: [],
      revision: 1,
      scenario_started_at: nowIso,
      updated_at: nowIso,
    };
  }
}
