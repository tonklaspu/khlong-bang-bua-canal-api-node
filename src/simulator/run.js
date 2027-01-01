import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANAL_NAME, STATIONS } from '../config/stations.js';
import { KhlongBangBuaHydrology, SimulationClock } from './hydrology.js';
import { CanalSensorNode } from './sensor-node.js';

function parseInitialTimeScale() {
  const raw = Number(process.env.TIME_SCALE);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 3600) return raw;
  return 120;
}

/**
 * Sequence base for this simulator boot: epoch-seconds * 100.
 *
 * The base grows by 100 per wall-clock second, while a node emits at most ~7 records per
 * wall second (wake delay is clamped to >= 150 ms). So any restarted simulator starts above
 * every `seq` the previous run could have used, and a running API server never drops the
 * new telemetry as duplicates.
 */
export function computeBootSeqBase(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000) * 100;
}

/** Cross-platform (Windows + POSIX) ESM entrypoint detection. */
function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(metaUrl);
  const entryPath = resolve(entry);
  return process.platform === 'win32'
    ? modulePath.toLowerCase() === entryPath.toLowerCase()
    : modulePath === entryPath;
}

export async function main() {
  const apiBaseUrl = process.env.API_BASE_URL ?? 'http://localhost:3000';
  const initialTimeScale = parseInitialTimeScale();
  const pollIntervalMs = Number(process.env.SCENARIO_POLL_MS ?? 2000);
  const initialSeq = computeBootSeqBase();

  const clock = new SimulationClock({ initialTimeScale });
  const hydrology = new KhlongBangBuaHydrology({
    clock,
    initialScenario: 'NORMAL_FLOW',
    enableLogging: true,
  });

  console.log(
    `[SIM] Starting ${CANAL_NAME} 4-Node IoT Simulator on node ${process.version} (API=${apiBaseUrl}, TIME_SCALE=${initialTimeScale}x, seq base=${initialSeq})`,
  );

  // Sync initial scenario from the API, then poll live for dashboard scenario changes
  await hydrology.syncScenarioOnce(apiBaseUrl);
  hydrology.startScenarioPolling(apiBaseUrl, pollIntervalMs);

  // 4 strictly independent bridge-mounted nodes: each only sees water at its own chainage.
  const nodes = STATIONS.map(
    (station) =>
      new CanalSensorNode({
        station,
        apiBaseUrl,
        initialSeq,
        measureWaterSurfaceMsl: (simTimeMs) =>
          hydrology.getWaterLevelMsl(station.chainageKm, simTimeMs),
        getSimTimeMs: () => hydrology.getSimulationNowMs(),
        getTimeScale: () => hydrology.getTimeScale(),
        isForcedOffline: () => hydrology.isNodeForcedOffline(station.stationId, station.deviceId),
        enableLogging: true,
      }),
  );

  for (const sensorNode of nodes) {
    sensorNode.start();
  }

  const shutdown = (signal) => {
    console.log(`[SIM] Received ${signal}; shutting down simulator nodes...`);
    hydrology.stopScenarioPolling();
    for (const sensorNode of nodes) {
      sensorNode.stop();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error('[SIM] Fatal error:', err);
    process.exit(1);
  });
}
