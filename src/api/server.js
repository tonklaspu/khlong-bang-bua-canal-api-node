import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cors } from '@elysiajs/cors';
import { node } from '@elysiajs/node';
import { Elysia, t } from 'elysia';
import {
  CANAL_NAME,
  getStationByDeviceId,
  getStationById,
  getStationByToken,
  resolveStationId,
} from '../config/stations.js';
import { CanalDataStore } from './store.js';

const INDEX_HTML_PATH = fileURLToPath(new URL('../../public/index.html', import.meta.url));

// ---------------------------------------------------------------------------
// TypeBox schemas
// ---------------------------------------------------------------------------

const SamplingModeSchema = t.Union([t.Literal('NORMAL'), t.Literal('FAST_ALARM')]);

const AlertStatusSchema = t.Union([
  t.Literal('NORMAL'),
  t.Literal('WARNING'),
  t.Literal('CRITICAL'),
  t.Literal('OVERFLOW'),
  t.Literal('SENSOR_FAULT'),
  t.Literal('OFFLINE'),
]);

const WaterTrendSchema = t.Union([
  t.Literal('RISING_FAST'),
  t.Literal('RISING'),
  t.Literal('STEADY'),
  t.Literal('FALLING'),
  t.Literal('FALLING_FAST'),
  t.Literal('UNKNOWN'),
]);

const QualityFlagSchema = t.Union([
  t.Literal('OK'),
  t.Literal('DEBRIS_FILTERED'),
  t.Literal('LOW_SAMPLE_COUNT'),
  t.Literal('SENSOR_FAULT'),
]);

const FlowStatusSchema = t.Union([
  t.Literal('FLOWING_DOWNSTREAM'),
  t.Literal('STAGNANT'),
  t.Literal('BACKWATER_REVERSE'),
  t.Literal('UNKNOWN'),
]);

const ScenarioNameSchema = t.Union([
  t.Literal('NORMAL_FLOW'),
  t.Literal('UPSTREAM_STORM'),
  t.Literal('LAT_PHRAO_BACKWATER'),
  t.Literal('PUMP_ACTIVE'),
]);

const StationIdSchema = t.Union([
  t.Literal('KBB-01'),
  t.Literal('KBB-02'),
  t.Literal('KBB-03'),
  t.Literal('KBB-04'),
]);

const ErrorResponseSchema = t.Object({
  error: t.String(),
  message: t.String(),
});

const RawTelemetryRecordSchema = t.Object({
  seq: t.Integer({ minimum: 0 }),
  recorded_at: t.String({
    minLength: 20,
    pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$',
  }),
  samples_mm: t.Array(t.Number(), { minItems: 1, maxItems: 20 }),
  tof_us: t.Optional(t.Array(t.Number(), { maxItems: 20 })),
  air_temp_c: t.Number({ minimum: -20, maximum: 80 }),
  battery_v: t.Number({ minimum: 0, maximum: 30 }),
  solar_ma: t.Number({ minimum: 0, maximum: 5000 }),
  rssi_dbm: t.Number({ minimum: -140, maximum: 0 }),
  sampling_mode: t.Optional(SamplingModeSchema),
  rtc_drift_ms: t.Optional(t.Number()),
});

const IngestTelemetryBodySchema = t.Object({
  device_id: t.String({ minLength: 1 }),
  firmware_version: t.Optional(t.String()),
  sampling_mode: t.Optional(SamplingModeSchema),
  buffer_depth: t.Optional(t.Integer({ minimum: 0 })),
  records: t.Array(RawTelemetryRecordSchema, { minItems: 1, maxItems: 200 }),
});

const IngestTelemetryResponseSchema = t.Object({
  status: t.Literal('ok'),
  device_id: t.String(),
  station_id: StationIdSchema,
  received_count: t.Integer(),
  accepted_count: t.Integer(),
  duplicate_count: t.Integer(),
  fault_count: t.Integer(),
  latest_water_level_msl: t.Nullable(t.Number()),
  latest_alert_status: AlertStatusSchema,
  server_time: t.String(),
});

const StationSnapshotSchema = t.Object({
  station_id: StationIdSchema,
  device_id: t.String(),
  name: t.String(),
  name_th: t.String(),
  location: t.String(),
  chainage_km: t.Number(),
  coordinates: t.Object({ lat: t.Number(), lng: t.Number() }),
  bed_elevation_msl: t.Number(),
  bank_elevation_msl: t.Number(),
  sensor_elevation_msl: t.Number(),
  water_level_msl: t.Nullable(t.Number()),
  freeboard_m: t.Nullable(t.Number()),
  water_depth_m: t.Nullable(t.Number()),
  distance_mm: t.Nullable(t.Number()),
  rise_rate_cm_hr: t.Nullable(t.Number()),
  trend: WaterTrendSchema,
  alert_status: AlertStatusSchema,
  quality_flag: t.Nullable(QualityFlagSchema),
  air_temp_c: t.Nullable(t.Number()),
  battery_v: t.Nullable(t.Number()),
  solar_ma: t.Nullable(t.Number()),
  rssi_dbm: t.Nullable(t.Number()),
  sampling_mode: t.Nullable(SamplingModeSchema),
  is_online: t.Boolean(),
  last_recorded_at: t.Nullable(t.String()),
  last_received_at: t.Nullable(t.String()),
  last_seq: t.Nullable(t.Integer()),
  buffered_points: t.Integer(),
});

const StationsListResponseSchema = t.Object({
  canal_name: t.String(),
  active_scenario: ScenarioNameSchema,
  time_scale: t.Number(),
  total_stations: t.Integer(),
  online_count: t.Integer(),
  alarm_count: t.Integer(),
  generated_at: t.String(),
  stations: t.Array(StationSnapshotSchema),
});

const TimeSeriesPointSchema = t.Object({
  seq: t.Integer(),
  recorded_at: t.String(),
  received_at: t.String(),
  water_level_msl: t.Nullable(t.Number()),
  freeboard_m: t.Nullable(t.Number()),
  water_depth_m: t.Nullable(t.Number()),
  median_distance_mm: t.Nullable(t.Number()),
  rise_rate_cm_hr: t.Nullable(t.Number()),
  alert_status: AlertStatusSchema,
  quality_flag: QualityFlagSchema,
  air_temp_c: t.Number(),
  battery_v: t.Number(),
  solar_ma: t.Number(),
  rssi_dbm: t.Number(),
  sampling_mode: SamplingModeSchema,
  raw: t.Optional(
    t.Object({
      samples_mm: t.Array(t.Number()),
      tof_us: t.Array(t.Number()),
      valid_sample_count: t.Integer(),
      rejected_sample_count: t.Integer(),
      spike_count: t.Integer(),
      spread_mm: t.Nullable(t.Number()),
      rtc_drift_ms: t.Number(),
    }),
  ),
});

const StationTimeSeriesResponseSchema = t.Object({
  station_id: StationIdSchema,
  device_id: t.String(),
  name: t.String(),
  chainage_km: t.Number(),
  bed_elevation_msl: t.Number(),
  bank_elevation_msl: t.Number(),
  sensor_elevation_msl: t.Number(),
  include_raw: t.Boolean(),
  count: t.Integer(),
  points: t.Array(TimeSeriesPointSchema),
});

const CanalProfileResponseSchema = t.Object({
  canal_name: t.String(),
  total_length_km: t.Number(),
  active_scenario: ScenarioNameSchema,
  time_scale: t.Number(),
  generated_at: t.String(),
  profile: t.Array(
    t.Object({
      station_id: StationIdSchema,
      device_id: t.String(),
      name: t.String(),
      name_th: t.String(),
      chainage_km: t.Number(),
      bed_elevation_msl: t.Number(),
      bank_elevation_msl: t.Number(),
      sensor_elevation_msl: t.Number(),
      water_level_msl: t.Nullable(t.Number()),
      freeboard_m: t.Nullable(t.Number()),
      water_depth_m: t.Nullable(t.Number()),
      rise_rate_cm_hr: t.Nullable(t.Number()),
      trend: WaterTrendSchema,
      alert_status: AlertStatusSchema,
      is_online: t.Boolean(),
      recorded_at: t.Nullable(t.String()),
    }),
  ),
  segments: t.Array(
    t.Object({
      segment_id: t.String(),
      upstream_station_id: StationIdSchema,
      downstream_station_id: StationIdSchema,
      from_km: t.Number(),
      to_km: t.Number(),
      distance_km: t.Number(),
      upstream_level_msl: t.Nullable(t.Number()),
      downstream_level_msl: t.Nullable(t.Number()),
      head_diff_m: t.Nullable(t.Number()),
      hydraulic_slope_m_per_km: t.Nullable(t.Number()),
      hydraulic_slope: t.Nullable(t.Number()),
      flow_status: FlowStatusSchema,
    }),
  ),
});

const TimeSeriesCompareResponseSchema = t.Object({
  canal_name: t.String(),
  active_scenario: ScenarioNameSchema,
  bucket_seconds: t.Integer(),
  fill_mode: t.Union([t.Literal('interpolate'), t.Literal('none')]),
  generated_at: t.String(),
  stations: t.Array(
    t.Object({
      station_id: StationIdSchema,
      name: t.String(),
      chainage_km: t.Number(),
      bank_elevation_msl: t.Number(),
    }),
  ),
  peaks: t.Array(
    t.Object({
      station_id: StationIdSchema,
      chainage_km: t.Number(),
      peak_level_msl: t.Nullable(t.Number()),
      peak_at: t.Nullable(t.String()),
    }),
  ),
  timeline: t.Array(
    t.Object({
      timestamp: t.String(),
      levels_msl: t.Object({
        'KBB-01': t.Nullable(t.Number()),
        'KBB-02': t.Nullable(t.Number()),
        'KBB-03': t.Nullable(t.Number()),
        'KBB-04': t.Nullable(t.Number()),
      }),
    }),
  ),
});

const ScenarioStateSchema = t.Object({
  scenario: ScenarioNameSchema,
  time_scale: t.Number(),
  offline_nodes: t.Array(StationIdSchema),
  revision: t.Integer(),
  scenario_started_at: t.String(),
  updated_at: t.String(),
});

const UpdateScenarioBodySchema = t.Object({
  scenario: t.Optional(ScenarioNameSchema),
  time_scale: t.Optional(t.Number({ minimum: 1, maximum: 3600 })),
  TIME_SCALE: t.Optional(t.Number({ minimum: 1, maximum: 3600 })),
  offline_nodes: t.Optional(t.Array(t.String({ minLength: 1 }))),
  force_offline_node: t.Optional(t.String({ minLength: 1 })),
  restore_node: t.Optional(t.String({ minLength: 1 })),
  reset_scenario_timer: t.Optional(t.Boolean()),
});

// ---------------------------------------------------------------------------
// Application factory
// ---------------------------------------------------------------------------

/**
 * Creates the Khlong Bang Bua Elysia app on the Node.js adapter.
 * @param {CanalDataStore} [store]
 */
export function createApp(store = new CanalDataStore()) {
  return new Elysia({ name: 'khlong-bang-bua-api', adapter: node() })
    .use(cors())
    .get('/', async () => {
      const html = await readFile(INDEX_HTML_PATH, 'utf8');
      return new Response(html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
        },
      });
    })
    .get(
      '/health',
      () => ({
        status: 'ok',
        canal: CANAL_NAME,
        runtime: `node ${process.version}`,
        server_time: new Date().toISOString(),
      }),
      {
        response: {
          200: t.Object({
            status: t.Literal('ok'),
            canal: t.String(),
            runtime: t.String(),
            server_time: t.String(),
          }),
        },
      },
    )
    .post(
      '/api/v1/ingest/telemetry',
      ({ body, headers, status }) => {
        const token = headers['x-device-token'];
        if (!token) {
          return status(401, { error: 'UNAUTHORIZED', message: 'Missing X-Device-Token header' });
        }

        const tokenStation = getStationByToken(token);
        if (!tokenStation) {
          return status(401, { error: 'UNAUTHORIZED', message: 'Invalid X-Device-Token' });
        }

        const bodyStation = getStationByDeviceId(body.device_id);
        if (!bodyStation || bodyStation.deviceId !== tokenStation.deviceId) {
          return status(403, {
            error: 'FORBIDDEN',
            message: `Device token does not authorize device_id '${body.device_id}'`,
          });
        }

        const result = store.ingestBatch(tokenStation, body.records, {
          defaultSamplingMode: body.sampling_mode,
        });

        return status(200, { status: 'ok', ...result });
      },
      {
        headers: t.Object({ 'x-device-token': t.Optional(t.String()) }),
        body: IngestTelemetryBodySchema,
        response: {
          200: IngestTelemetryResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    )
    .get(
      '/api/v1/stations',
      () => {
        const nowMs = Date.now();
        const stations = store.getAllStationSnapshots(nowMs);
        const scenario = store.getScenario();
        return {
          canal_name: CANAL_NAME,
          active_scenario: scenario.scenario,
          time_scale: scenario.time_scale,
          total_stations: stations.length,
          online_count: stations.filter((s) => s.is_online).length,
          alarm_count: stations.filter((s) =>
            ['WARNING', 'CRITICAL', 'OVERFLOW'].includes(s.alert_status),
          ).length,
          generated_at: new Date(nowMs).toISOString(),
          stations,
        };
      },
      { response: { 200: StationsListResponseSchema } },
    )
    .get(
      '/api/v1/stations/:id/timeseries',
      ({ params, query, status }) => {
        const station = getStationById(params.id);
        if (!station) {
          return status(404, { error: 'NOT_FOUND', message: `Station '${params.id}' not found` });
        }

        const includeRaw =
          query.include_raw === true || query.include_raw === 'true' || query.include_raw === '1';

        const points = store.getStationTimeSeries(station.stationId, {
          limit: query.limit,
          includeRaw,
        });

        return status(200, {
          station_id: station.stationId,
          device_id: station.deviceId,
          name: station.name,
          chainage_km: station.chainageKm,
          bed_elevation_msl: station.bedElevationMsl,
          bank_elevation_msl: station.bankElevationMsl,
          sensor_elevation_msl: station.sensorElevationMsl,
          include_raw: includeRaw,
          count: points.length,
          points,
        });
      },
      {
        params: t.Object({ id: t.String({ minLength: 1 }) }),
        query: t.Object({
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 1000 })),
          include_raw: t.Optional(
            t.Union([
              t.Boolean(),
              t.Literal('true'),
              t.Literal('false'),
              t.Literal('1'),
              t.Literal('0'),
            ]),
          ),
        }),
        response: { 200: StationTimeSeriesResponseSchema, 404: ErrorResponseSchema },
      },
    )
    .get('/api/v1/canal/profile', () => store.getCanalProfile(Date.now()), {
      response: { 200: CanalProfileResponseSchema },
    })
    .get(
      '/api/v1/canal/timeseries-compare',
      ({ query }) =>
        store.getAlignedTimeSeriesCompare({
          limit: query.limit,
          bucketSeconds: query.bucket_seconds,
          fill: query.fill,
          nowMs: Date.now(),
        }),
      {
        query: t.Object({
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 1000 })),
          bucket_seconds: t.Optional(t.Numeric({ minimum: 10, maximum: 3600 })),
          fill: t.Optional(t.Union([t.Literal('interpolate'), t.Literal('none')])),
        }),
        response: { 200: TimeSeriesCompareResponseSchema },
      },
    )
    .get('/api/v1/sim-control/scenario', () => store.getScenario(), {
      response: { 200: ScenarioStateSchema },
    })
    .post(
      '/api/v1/sim-control/scenario',
      ({ body, status }) => {
        const candidateIds = [
          ...(body.offline_nodes ?? []),
          ...(body.force_offline_node ? [body.force_offline_node] : []),
          ...(body.restore_node ? [body.restore_node] : []),
        ];

        for (const id of candidateIds) {
          if (!resolveStationId(id)) {
            return status(400, {
              error: 'INVALID_NODE_ID',
              message: `Unknown station or device ID '${id}'`,
            });
          }
        }

        const updated = store.updateScenario({
          scenario: body.scenario,
          time_scale: body.time_scale ?? body.TIME_SCALE,
          offline_nodes: body.offline_nodes,
          force_offline_node: body.force_offline_node,
          restore_node: body.restore_node,
          reset_scenario_timer: body.reset_scenario_timer,
        });

        return status(200, updated);
      },
      {
        body: UpdateScenarioBodySchema,
        response: { 200: ScenarioStateSchema, 400: ErrorResponseSchema },
      },
    );
}

/**
 * Cross-platform (Windows + POSIX) ESM entrypoint detection.
 * Equivalent of `require.main === module` for ES modules.
 */
export function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(metaUrl);
  const entryPath = resolve(entry);
  if (process.platform === 'win32') {
    return modulePath.toLowerCase() === entryPath.toLowerCase();
  }
  return modulePath === entryPath;
}

if (isMainModule(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  const store = new CanalDataStore();
  const app = createApp(store);

  // Disable reusePort so `node --watch` (which sets up IPC) binds an exclusive TCP socket on Windows & POSIX.
  app.listen({ port, reusePort: false }, (info) => {
    info?.raw?.ready?.().catch((err) => {
      console.error('[API] Failed to bind HTTP port:', err);
      process.exitCode = 1;
    });
    const sc = store.getScenario();
    console.log(
      `[API] ${CANAL_NAME} REST API listening on http://localhost:${port} (node ${process.version}, scenario=${sc.scenario}, TIME_SCALE=${sc.time_scale}x)`,
    );
  });
}
