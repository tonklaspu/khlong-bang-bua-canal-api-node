/**
 * Pure, side-effect-free signal processing & reach hydraulics functions.
 *
 * Enumerations used throughout:
 *  - SamplingMode: 'NORMAL' | 'FAST_ALARM'
 *  - AlertStatus:  'NORMAL' | 'WARNING' | 'CRITICAL' | 'OVERFLOW' | 'SENSOR_FAULT' | 'OFFLINE'
 *  - WaterTrend:   'RISING_FAST' | 'RISING' | 'STEADY' | 'FALLING' | 'FALLING_FAST' | 'UNKNOWN'
 *  - FlowStatus:   'FLOWING_DOWNSTREAM' | 'STAGNANT' | 'BACKWATER_REVERSE' | 'UNKNOWN'
 *  - QualityFlag:  'OK' | 'DEBRIS_FILTERED' | 'LOW_SAMPLE_COUNT' | 'SENSOR_FAULT'
 */

export const ULTRASONIC_BLINDING_ZONE_MM = 200;
export const ULTRASONIC_MAX_RANGE_MM = 10_000;
export const DEBRIS_SPIKE_THRESHOLD_MM = 150;
export const STAGNANT_HEAD_THRESHOLD_M = 0.015;
export const NORMAL_SAMPLING_INTERVAL_SIM_S = 600;
export const FAST_ALARM_SAMPLING_INTERVAL_SIM_S = 60;

export function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function computeMedian(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const lower = sorted[mid - 1];
  const upper = sorted[mid];
  if (lower === undefined || upper === undefined) return null;
  return (lower + upper) / 2;
}

/**
 * Filters a raw ultrasonic burst by discarding blinding-zone (< 200 mm),
 * out-of-range (> 10,000 mm), and non-finite shots before computing the median.
 */
export function filterUltrasonicBurst(samplesMm) {
  const validSamplesMm = [];
  const rejectedSamplesMm = [];

  for (const sample of samplesMm) {
    if (
      !Number.isFinite(sample) ||
      sample < ULTRASONIC_BLINDING_ZONE_MM ||
      sample > ULTRASONIC_MAX_RANGE_MM
    ) {
      rejectedSamplesMm.push(sample);
    } else {
      validSamplesMm.push(sample);
    }
  }

  const rawMedian = computeMedian(validSamplesMm);
  if (rawMedian === null) {
    return {
      valid: false,
      medianMm: null,
      validSamplesMm,
      rejectedSamplesMm,
      spikeSamplesMm: [],
      spreadMm: null,
      qualityFlag: 'SENSOR_FAULT',
    };
  }

  const medianMm = roundTo(rawMedian, 2);
  const spikeSamplesMm = validSamplesMm.filter(
    (sample) => Math.abs(sample - medianMm) > DEBRIS_SPIKE_THRESHOLD_MM,
  );
  const spreadMm = roundTo(Math.max(...validSamplesMm) - Math.min(...validSamplesMm), 2);

  let qualityFlag = 'OK';
  if (spikeSamplesMm.length > 0) {
    qualityFlag = 'DEBRIS_FILTERED';
  } else if (validSamplesMm.length < 3) {
    qualityFlag = 'LOW_SAMPLE_COUNT';
  }

  return {
    valid: true,
    medianMm,
    validSamplesMm,
    rejectedSamplesMm,
    spikeSamplesMm,
    spreadMm,
    qualityFlag,
  };
}

/** Server-side station calibration: water_level (m.MSL) = sensorElevationMsl - medianMm / 1000 */
export function distanceMmToWaterLevelMsl(sensorElevationMsl, medianMm) {
  return roundTo(sensorElevationMsl - medianMm / 1000, 4);
}

/** Positive freeboard = water below bank; <= 0 indicates overbank flooding (OVERFLOW). */
export function computeFreeboardM(bankElevationMsl, waterLevelMsl) {
  return roundTo(bankElevationMsl - waterLevelMsl, 4);
}

export function computeWaterDepthM(bedElevationMsl, waterLevelMsl) {
  return roundTo(Math.max(0, waterLevelMsl - bedElevationMsl), 4);
}

/**
 * Computes water level rise rate in cm/hr from a chronologically sorted series of
 * `{ recordedAtMs, waterLevelMsl }` using simulated `recorded_at` timestamps.
 */
export function computeRiseRateCmPerHr(sortedSeries, lookbackSimMinutes = 30) {
  let latestIndex = -1;
  for (let i = sortedSeries.length - 1; i >= 0; i -= 1) {
    const point = sortedSeries[i];
    if (point && point.waterLevelMsl !== null) {
      latestIndex = i;
      break;
    }
  }
  if (latestIndex <= 0) return null;

  const latest = sortedSeries[latestIndex];
  if (!latest || latest.waterLevelMsl === null) return null;

  const lookbackWindowMs = lookbackSimMinutes * 60 * 1000;
  const minDeltaMs = 30 * 1000;
  const fallbackMinDeltaMs = 10 * 1000;
  const maxFallbackDeltaMs = 3 * 60 * 60 * 1000;

  let reference = null;
  let nearestPrevious = null;

  for (let i = latestIndex - 1; i >= 0; i -= 1) {
    const candidate = sortedSeries[i];
    if (!candidate || candidate.waterLevelMsl === null) continue;

    const deltaMs = latest.recordedAtMs - candidate.recordedAtMs;
    if (deltaMs <= 0) continue;

    if (nearestPrevious === null && deltaMs >= fallbackMinDeltaMs) {
      nearestPrevious = candidate;
    }

    if (deltaMs >= minDeltaMs && deltaMs <= lookbackWindowMs) {
      reference = candidate;
    } else if (deltaMs > lookbackWindowMs) {
      if (reference === null && deltaMs <= maxFallbackDeltaMs) {
        reference = candidate;
      }
      break;
    }
  }

  const chosen = reference ?? nearestPrevious;
  if (!chosen || chosen.waterLevelMsl === null) return null;

  const deltaHours = (latest.recordedAtMs - chosen.recordedAtMs) / 3_600_000;
  if (deltaHours <= 0) return null;

  const deltaCm = (latest.waterLevelMsl - chosen.waterLevelMsl) * 100;
  return roundTo(deltaCm / deltaHours, 2);
}

export function classifyTrend(riseRateCmPerHr) {
  if (riseRateCmPerHr === null || riseRateCmPerHr === undefined || !Number.isFinite(riseRateCmPerHr)) {
    return 'UNKNOWN';
  }
  if (riseRateCmPerHr >= 10) return 'RISING_FAST';
  if (riseRateCmPerHr >= 1.5) return 'RISING';
  if (riseRateCmPerHr <= -10) return 'FALLING_FAST';
  if (riseRateCmPerHr <= -1.5) return 'FALLING';
  return 'STEADY';
}

/**
 * @param {{ isOffline: boolean, waterLevelMsl: number|null, bankElevationMsl: number,
 *           warningFreeboardM?: number, criticalFreeboardM?: number }} input
 */
export function evaluateAlertStatus(input) {
  if (input.isOffline) return 'OFFLINE';
  if (input.waterLevelMsl === null || input.waterLevelMsl === undefined || !Number.isFinite(input.waterLevelMsl)) {
    return 'SENSOR_FAULT';
  }

  const warningMargin = input.warningFreeboardM ?? 0.55;
  const criticalMargin = input.criticalFreeboardM ?? 0.25;
  const freeboardM = computeFreeboardM(input.bankElevationMsl, input.waterLevelMsl);

  if (freeboardM <= 0) return 'OVERFLOW';
  if (freeboardM <= criticalMargin) return 'CRITICAL';
  if (freeboardM <= warningMargin) return 'WARNING';
  return 'NORMAL';
}

/**
 * Wall-clock silence threshold before a node is considered OFFLINE,
 * scaled to the active simulation TIME_SCALE (~3.5 missed NORMAL wake cycles).
 */
export function computeOfflineThresholdMs(timeScale) {
  const safeScale = Math.max(1, timeScale);
  const expectedNormalWallIntervalMs = (NORMAL_SAMPLING_INTERVAL_SIM_S / safeScale) * 1000;
  return Math.max(15_000, Math.round(expectedNormalWallIntervalMs * 3.5));
}

export function computeReachSegment(upstream, upstreamLevelMsl, downstream, downstreamLevelMsl) {
  const distanceKm = roundTo(downstream.chainageKm - upstream.chainageKm, 3);
  const base = {
    segment_id: `${upstream.stationId}_TO_${downstream.stationId}`,
    upstream_station_id: upstream.stationId,
    downstream_station_id: downstream.stationId,
    from_km: upstream.chainageKm,
    to_km: downstream.chainageKm,
    distance_km: distanceKm,
    upstream_level_msl: upstreamLevelMsl,
    downstream_level_msl: downstreamLevelMsl,
  };

  if (
    upstreamLevelMsl === null ||
    downstreamLevelMsl === null ||
    !Number.isFinite(upstreamLevelMsl) ||
    !Number.isFinite(downstreamLevelMsl) ||
    distanceKm <= 0
  ) {
    return {
      ...base,
      head_diff_m: null,
      hydraulic_slope_m_per_km: null,
      hydraulic_slope: null,
      flow_status: 'UNKNOWN',
    };
  }

  const headDiffM = roundTo(upstreamLevelMsl - downstreamLevelMsl, 4);

  let flowStatus = 'STAGNANT';
  if (headDiffM > STAGNANT_HEAD_THRESHOLD_M) {
    flowStatus = 'FLOWING_DOWNSTREAM';
  } else if (headDiffM < -STAGNANT_HEAD_THRESHOLD_M) {
    flowStatus = 'BACKWATER_REVERSE';
  }

  return {
    ...base,
    head_diff_m: headDiffM,
    hydraulic_slope_m_per_km: roundTo(headDiffM / distanceKm, 4),
    hydraulic_slope: roundTo(headDiffM / (distanceKm * 1000), 6),
    flow_status: flowStatus,
  };
}
