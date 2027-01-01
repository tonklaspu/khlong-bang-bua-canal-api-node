import {
  FAST_ALARM_SAMPLING_INTERVAL_SIM_S,
  NORMAL_SAMPLING_INTERVAL_SIM_S,
  ULTRASONIC_BLINDING_ZONE_MM,
  ULTRASONIC_MAX_RANGE_MM,
  computeMedian,
  roundTo,
} from '../api/processing.js';

const BURST_SHOT_COUNT = 5;
const MAX_UPLOAD_BATCH_SIZE = 100;
const FAST_ALARM_RISE_RATE_CM_HR = 15;
const NORMAL_HYSTERESIS_FREEBOARD_BUFFER_M = 0.1;
const NORMAL_HYSTERESIS_RISE_RATE_CM_HR = 10;
const FIRMWARE_VERSION = 'kbb-mcu-2.5.0-node';

/**
 * Upper bound on simulated hours applied to a single battery update.
 * Prevents sudden clock jumps (TIME_SCALE changes, scenario restarts, long forced-offline
 * gaps) from over-draining or over-charging the battery in one wake cycle.
 */
export const MAX_BATTERY_DT_SIM_HOURS = 0.25;

/**
 * Independent microcontroller water-level sensor box mounted under a single bridge.
 * Measures 5-shot ultrasonic bursts + temperature-compensated ToF, adapts wake intervals,
 * simulates solar/battery/4G field conditions, and buffers failed posts in internal flash.
 *
 * Nodes never share memory or read each other's state: each node only receives a
 * `measureWaterSurfaceMsl` probe for the water surface directly below its own bridge.
 */
export class CanalSensorNode {
  /**
   * @param {{
   *   station: object,
   *   apiBaseUrl: string,
   *   measureWaterSurfaceMsl: (simTimeMs: number) => number,
   *   getSimTimeMs: () => number,
   *   getTimeScale: () => number,
   *   isForcedOffline?: () => boolean,
   *   fetchImpl?: typeof fetch,
   *   random?: () => number,
   *   initialSeq?: number,
   *   bootJitterRangeMs?: [number, number],
   *   networkDropProbability?: number,
   *   debrisSpikeProbability?: number,
   *   echoLossProbability?: number,
   *   maxFlashBufferSize?: number,
   *   enableLogging?: boolean,
   * }} options
   */
  constructor(options) {
    this.station = options.station;
    this.ingestUrl = `${options.apiBaseUrl.replace(/\/+$/, '')}/api/v1/ingest/telemetry`;
    this.measureWaterSurfaceMsl = options.measureWaterSurfaceMsl;
    this.getSimTimeMs = options.getSimTimeMs;
    this.getTimeScale = options.getTimeScale;
    this.isForcedOffline = options.isForcedOffline ?? (() => false);
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.random = options.random ?? Math.random;
    this.bootJitterRangeMs = options.bootJitterRangeMs ?? [200, 1400];
    this.networkDropProbability = options.networkDropProbability ?? 0.07;
    this.debrisSpikeProbability = options.debrisSpikeProbability ?? 0.06;
    this.echoLossProbability = options.echoLossProbability ?? 0.02;
    this.maxFlashBufferSize = options.maxFlashBufferSize ?? 500;
    this.enableLogging = options.enableLogging ?? true;

    const initialSeq = options.initialSeq ?? 0;
    if (!Number.isSafeInteger(initialSeq) || initialSeq < 0) {
      throw new RangeError(`initialSeq must be a non-negative safe integer (got ${initialSeq})`);
    }
    this.seq = initialSeq;

    this.bootSimTimeMs = this.getSimTimeMs();
    // Independent quartz RTC offset (-3.5 s .. +3.5 s) and drift (-25 .. +25 ppm)
    this.rtcInitialOffsetMs = (this.random() * 2 - 1) * 3500;
    this.rtcDriftPpm = (this.random() * 2 - 1) * 25;
    this.batteryV = roundTo(12.55 + (this.random() - 0.5) * 0.45, 3);

    this.samplingMode = 'NORMAL';
    this.calmStreak = 0;
    this.lastWakeSimTimeMs = null;
    this.lastLocalEstimate = null;

    this.flashBuffer = [];
    this.timer = null;
    this.running = false;
  }

  getStationId() {
    return this.station.stationId;
  }

  getDeviceId() {
    return this.station.deviceId;
  }

  getSamplingMode() {
    return this.samplingMode;
  }

  getSamplingIntervalSimSeconds() {
    return this.samplingMode === 'FAST_ALARM'
      ? FAST_ALARM_SAMPLING_INTERVAL_SIM_S
      : NORMAL_SAMPLING_INTERVAL_SIM_S;
  }

  getFlashBufferDepth() {
    return this.flashBuffer.length;
  }

  getFlashBufferSnapshot() {
    return [...this.flashBuffer];
  }

  getCurrentSeq() {
    return this.seq;
  }

  getBatteryVoltage() {
    return this.batteryV;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const [minJitter, maxJitter] = this.bootJitterRangeMs;
    const bootDelayMs = Math.round(minJitter + this.random() * Math.max(0, maxJitter - minJitter));

    if (this.enableLogging) {
      console.log(
        `[${this.station.deviceId}] Booting at ${this.station.stationId} (km ${this.station.chainageKm.toFixed(2)}, seq base ${this.seq}, RTC offset ${Math.round(this.rtcInitialOffsetMs)}ms, boot jitter ${bootDelayMs}ms)`,
      );
    }

    this.timer = setTimeout(() => {
      void this.runLoopTick();
    }, bootDelayMs);
  }

  stop() {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async runLoopTick() {
    if (!this.running) return;
    await this.performWakeCycle();
    if (!this.running) return;

    const intervalSimS = this.getSamplingIntervalSimSeconds();
    const scale = Math.max(1, this.getTimeScale());
    const nextWallDelayMs = Math.max(150, Math.round((intervalSimS / scale) * 1000));

    this.timer = setTimeout(() => {
      void this.runLoopTick();
    }, nextWallDelayMs);
  }

  buildOutcome(recordedAt, transmitted, flushedCount, dropReason) {
    return {
      seq: this.seq,
      recordedAt,
      samplingMode: this.samplingMode,
      transmitted,
      flushedCount,
      bufferDepth: this.flashBuffer.length,
      dropReason,
    };
  }

  /**
   * Executes one hardware wake cycle: sample 5-shot ultrasonic burst, evaluate local
   * adaptive sampling mode, append to flash buffer, and attempt HTTP batch flush.
   */
  async performWakeCycle() {
    const simTimeMs = this.getSimTimeMs();
    const rtcDriftMs = roundTo(
      this.rtcInitialOffsetMs + ((simTimeMs - this.bootSimTimeMs) * this.rtcDriftPpm) / 1_000_000,
      1,
    );
    const recordedAt = new Date(Math.round(simTimeMs + rtcDriftMs)).toISOString();

    const bkkHour = this.getBangkokLocalHour(simTimeMs);
    const airTempC = this.simulateAirTemperatureC(bkkHour);
    const speedOfSoundMs = 331.3 + 0.606 * airTempC;

    // Physical vertical distance from transducer under the bridge down to the water surface
    const trueWaterSurfaceMsl = this.measureWaterSurfaceMsl(simTimeMs);
    const trueDistanceMm = (this.station.sensorElevationMsl - trueWaterSurfaceMsl) * 1000;

    const { samplesMm, tofUs } = this.sampleUltrasonicBurst(trueDistanceMm, speedOfSoundMs);

    this.updateAdaptiveSamplingMode(simTimeMs, samplesMm);

    const solarMa = this.simulateSolarCurrentMa(bkkHour);
    const rawDtSimHours =
      this.lastWakeSimTimeMs !== null
        ? (simTimeMs - this.lastWakeSimTimeMs) / 3_600_000
        : this.getSamplingIntervalSimSeconds() / 3600;
    const dtSimHours = Math.min(MAX_BATTERY_DT_SIM_HOURS, Math.max(0, rawDtSimHours));
    this.updateBatteryVoltage(solarMa, dtSimHours);
    this.lastWakeSimTimeMs = simTimeMs;

    const rssiDbm = Math.round(this.station.baselineRssiDbm + (this.random() * 2 - 1) * 5);

    this.seq += 1;
    const record = {
      seq: this.seq,
      recorded_at: recordedAt,
      samples_mm: samplesMm,
      tof_us: tofUs,
      air_temp_c: airTempC,
      battery_v: this.batteryV,
      solar_ma: solarMa,
      rssi_dbm: rssiDbm,
      sampling_mode: this.samplingMode,
      rtc_drift_ms: rtcDriftMs,
    };

    // Store-and-Forward flash buffer (preserves original seq and recorded_at)
    this.flashBuffer.push(record);
    if (this.flashBuffer.length > this.maxFlashBufferSize) {
      this.flashBuffer.shift();
    }

    if (this.isForcedOffline()) {
      if (this.enableLogging) {
        console.log(
          `[${this.station.deviceId}] FORCED_OFFLINE seq=${this.seq} buffered=${this.flashBuffer.length}`,
        );
      }
      return this.buildOutcome(recordedAt, false, 0, 'FORCED_OFFLINE');
    }

    if (this.random() < this.networkDropProbability) {
      if (this.enableLogging) {
        console.log(
          `[${this.station.deviceId}] 4G drop simulated seq=${this.seq} retained in flash buffer (depth=${this.flashBuffer.length})`,
        );
      }
      return this.buildOutcome(recordedAt, false, 0, 'CELLULAR_DROP');
    }

    let totalFlushed = 0;
    try {
      while (this.flashBuffer.length > 0) {
        const batch = this.flashBuffer.slice(0, MAX_UPLOAD_BATCH_SIZE);
        const response = await this.fetchImpl(this.ingestUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Device-Token': this.station.deviceToken,
          },
          body: JSON.stringify({
            device_id: this.station.deviceId,
            firmware_version: FIRMWARE_VERSION,
            sampling_mode: this.samplingMode,
            buffer_depth: this.flashBuffer.length,
            records: batch,
          }),
        });

        if (!response.ok) {
          if (this.enableLogging) {
            console.warn(
              `[${this.station.deviceId}] HTTP ${response.status} on ingest; keeping ${this.flashBuffer.length} records in flash buffer`,
            );
          }
          return this.buildOutcome(recordedAt, totalFlushed > 0, totalFlushed, 'HTTP_ERROR');
        }

        this.flashBuffer.splice(0, batch.length);
        totalFlushed += batch.length;
      }

      if (this.enableLogging) {
        const batchNote = totalFlushed > 1 ? ` (flushed batch of ${totalFlushed})` : '';
        console.log(
          `[${this.station.deviceId}] Sent seq=${this.seq}${batchNote} mode=${this.samplingMode} trueLevel=${trueWaterSurfaceMsl.toFixed(3)}m batt=${this.batteryV.toFixed(2)}V solar=${solarMa.toFixed(0)}mA`,
        );
      }

      return this.buildOutcome(recordedAt, true, totalFlushed, null);
    } catch {
      if (this.enableLogging) {
        console.warn(
          `[${this.station.deviceId}] Network error posting to API; retained ${this.flashBuffer.length} records in flash buffer`,
        );
      }
      return this.buildOutcome(recordedAt, totalFlushed > 0, totalFlushed, 'HTTP_ERROR');
    }
  }

  sampleUltrasonicBurst(trueDistanceMm, speedOfSoundMs) {
    const samplesMm = [];
    const tofUs = [];

    for (let shot = 0; shot < BURST_SHOT_COUNT; shot += 1) {
      const roll = this.random();
      let measuredMm;

      if (roll < this.echoLossProbability) {
        // ~2% echo loss: blinding-zone glitch (< 200 mm) or echo timeout (> 10,000 mm)
        measuredMm = this.random() < 0.5 ? 50 + this.random() * 130 : 10_500 + this.random() * 1500;
      } else if (roll < this.echoLossProbability + this.debrisSpikeProbability) {
        // ~6% floating debris / passing boat: sudden shorter reflection distance
        const objectHeightMm = 350 + this.random() * 1100;
        measuredMm = Math.max(240, trueDistanceMm - objectHeightMm);
      } else {
        // Water reflection with +-8 mm surface ripple noise (triangular distribution)
        const rippleMm = (this.random() + this.random() - 1) * 8;
        measuredMm = Math.max(205, trueDistanceMm + rippleMm);
      }

      const roundedMm = roundTo(measuredMm, 1);
      // Round-trip Time-of-Flight (µs) adjusted by ambient air temperature
      const roundTripUs = roundTo(((2 * (roundedMm / 1000)) / speedOfSoundMs) * 1_000_000, 1);

      samplesMm.push(roundedMm);
      tofUs.push(roundTripUs);
    }

    return { samplesMm, tofUs };
  }

  updateAdaptiveSamplingMode(simTimeMs, samplesMm) {
    const validMm = samplesMm.filter(
      (s) => s >= ULTRASONIC_BLINDING_ZONE_MM && s <= ULTRASONIC_MAX_RANGE_MM,
    );
    const localMedianMm = computeMedian(validMm);
    if (localMedianMm === null) return;

    const localWaterMsl = this.station.sensorElevationMsl - localMedianMm / 1000;
    const localFreeboardM = this.station.bankElevationMsl - localWaterMsl;

    let localRiseRateCmHr = null;
    if (this.lastLocalEstimate !== null) {
      const dtHours = (simTimeMs - this.lastLocalEstimate.simTimeMs) / 3_600_000;
      if (dtHours > 0) {
        localRiseRateCmHr = ((localWaterMsl - this.lastLocalEstimate.waterLevelMsl) * 100) / dtHours;
      }
    }
    this.lastLocalEstimate = { simTimeMs, waterLevelMsl: localWaterMsl };

    const nearCritical = localFreeboardM <= this.station.warningFreeboardM;
    const risingRapidly =
      localRiseRateCmHr !== null && localRiseRateCmHr >= FAST_ALARM_RISE_RATE_CM_HR;

    const prevMode = this.samplingMode;
    if (nearCritical || risingRapidly) {
      this.samplingMode = 'FAST_ALARM';
      this.calmStreak = 0;
    } else if (this.samplingMode === 'FAST_ALARM') {
      const safelyBelowAlarm =
        localFreeboardM > this.station.warningFreeboardM + NORMAL_HYSTERESIS_FREEBOARD_BUFFER_M;
      const stableRate =
        localRiseRateCmHr === null ||
        Math.abs(localRiseRateCmHr) < NORMAL_HYSTERESIS_RISE_RATE_CM_HR;

      if (safelyBelowAlarm && stableRate) {
        this.calmStreak += 1;
        if (this.calmStreak >= 2) {
          this.samplingMode = 'NORMAL';
          this.calmStreak = 0;
        }
      } else {
        this.calmStreak = 0;
      }
    }

    if (this.enableLogging && prevMode !== this.samplingMode) {
      console.log(
        `[${this.station.deviceId}] Adaptive sampling switched ${prevMode} -> ${this.samplingMode} (freeboard=${localFreeboardM.toFixed(2)}m, riseRate=${localRiseRateCmHr !== null ? localRiseRateCmHr.toFixed(1) : 'n/a'} cm/hr)`,
      );
    }
  }

  getBangkokLocalHour(simTimeMs) {
    const date = new Date(simTimeMs + 7 * 3_600_000);
    return date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  }

  simulateAirTemperatureC(bkkHour) {
    // Bangkok diurnal cycle: ~26 °C near 05:00, ~34.5 °C near 14:30
    const diurnal = 30.2 + 4.3 * Math.sin(((bkkHour - 8.5) / 24) * 2 * Math.PI);
    const noise = (this.random() * 2 - 1) * 0.35;
    return roundTo(diurnal + noise, 2);
  }

  simulateSolarCurrentMa(bkkHour) {
    if (bkkHour < 6.0 || bkkHour > 18.5) {
      return roundTo(this.random() * 1.5, 1);
    }
    const dayFraction = (bkkHour - 6.0) / 12.5;
    const clearSkyMa = 490 * Math.sin(Math.PI * dayFraction);
    const cloudFactor = 0.78 + this.random() * 0.25;
    return roundTo(Math.max(0, clearSkyMa * cloudFactor), 1);
  }

  updateBatteryVoltage(solarMa, dtSimHours) {
    const loadMa = this.samplingMode === 'FAST_ALARM' ? 68 : 26;
    const netCurrentA = (solarMa - loadMa) / 1000;
    // Approximate 12 V LiFePO4 / SLA pack voltage dynamics
    const deltaV = netCurrentA * dtSimHours * 0.35;
    this.batteryV = roundTo(Math.min(13.85, Math.max(11.45, this.batteryV + deltaV)), 3);
  }
}
