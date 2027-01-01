/**
 * Khlong Bang Bua station metadata, chainage, elevations (m.MSL), and device tokens.
 * Stations are ordered upstream (KBB-01) -> downstream (KBB-04).
 */

export const CANAL_NAME = 'Khlong Bang Bua (คลองบางบัว)';
export const CANAL_LENGTH_KM = 4.2;

export const STATIONS = Object.freeze([
  Object.freeze({
    stationId: 'KBB-01',
    deviceId: 'NODE-KBB-01',
    name: 'Vibhavadi Upstream',
    nameTh: 'คลองบางบัว - ถนนวิภาวดีรังสิต (ต้นน้ำ)',
    location: 'Vibhavadi Rangsit Rd. Bridge (Upstream)',
    chainageKm: 0.2,
    bedElevationMsl: -1.8,
    bankElevationMsl: 1.6,
    sensorElevationMsl: 3.6,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: Object.freeze({ lat: 13.8648, lng: 100.5732 }),
    deviceToken: process.env.TOKEN_KBB_01 ?? 'kbb-tok-node-01-vibhavadi',
    baselineRssiDbm: -72,
  }),
  Object.freeze({
    stationId: 'KBB-02',
    deviceId: 'NODE-KBB-02',
    name: 'Wat Bang Bua Low-Bank',
    nameTh: 'คลองบางบัว - วัดบางบัว (พื้นที่ตลิ่งต่ำ)',
    location: 'Wat Bang Bua Community Bridge (Low-Bank Zone)',
    chainageKm: 1.5,
    bedElevationMsl: -1.9,
    bankElevationMsl: 1.4,
    sensorElevationMsl: 3.4,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: Object.freeze({ lat: 13.8602, lng: 100.5819 }),
    deviceToken: process.env.TOKEN_KBB_02 ?? 'kbb-tok-node-02-watbangbua',
    baselineRssiDbm: -81,
  }),
  Object.freeze({
    stationId: 'KBB-03',
    deviceId: 'NODE-KBB-03',
    name: 'Phahonyothin BTS Bang Bua',
    nameTh: 'คลองบางบัว - ถนนพหลโยธิน (BTS บางบัว)',
    location: 'Phahonyothin Rd. / BTS Bang Bua Bridge',
    chainageKm: 2.8,
    bedElevationMsl: -2.0,
    bankElevationMsl: 1.5,
    sensorElevationMsl: 3.5,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: Object.freeze({ lat: 13.8568, lng: 100.5858 }),
    deviceToken: process.env.TOKEN_KBB_03 ?? 'kbb-tok-node-03-btsbangbua',
    baselineRssiDbm: -68,
  }),
  Object.freeze({
    stationId: 'KBB-04',
    deviceId: 'NODE-KBB-04',
    name: 'Lat Phrao Sluice Gate & Pump',
    nameTh: 'คลองบางบัว - ประตูระบายน้ำและสถานีสูบน้ำคลองลาดพร้าว',
    location: 'Lat Phrao Canal Confluence Sluice Gate / Pump Station',
    chainageKm: 4.1,
    bedElevationMsl: -2.15,
    bankElevationMsl: 1.55,
    sensorElevationMsl: 3.55,
    warningFreeboardM: 0.55,
    criticalFreeboardM: 0.25,
    coordinates: Object.freeze({ lat: 13.8529, lng: 100.5964 }),
    deviceToken: process.env.TOKEN_KBB_04 ?? 'kbb-tok-node-04-latphrao',
    baselineRssiDbm: -76,
  }),
]);

export const STATION_IDS = Object.freeze(STATIONS.map((s) => s.stationId));

const STATION_BY_ID = new Map(STATIONS.map((s) => [s.stationId, s]));
const STATION_BY_DEVICE_ID = new Map(STATIONS.map((s) => [s.deviceId, s]));
const STATION_BY_TOKEN = new Map(STATIONS.map((s) => [s.deviceToken, s]));

export function getStationById(stationId) {
  return STATION_BY_ID.get(String(stationId).toUpperCase());
}

export function getStationByDeviceId(deviceId) {
  return STATION_BY_DEVICE_ID.get(String(deviceId).toUpperCase());
}

export function getStationByToken(token) {
  return STATION_BY_TOKEN.get(token);
}

/** Resolves either a station ID (KBB-01) or device ID (NODE-KBB-01) to a station ID. */
export function resolveStationId(identifier) {
  const normalized = String(identifier).trim().toUpperCase();
  const byStation = STATION_BY_ID.get(normalized);
  if (byStation) return byStation.stationId;
  const byDevice = STATION_BY_DEVICE_ID.get(normalized);
  if (byDevice) return byDevice.stationId;
  return undefined;
}
