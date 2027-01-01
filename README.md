# Khlong Bang Bua (คลองบางบัว) Canal Telemetry REST API & Multi-Node IoT Simulator

**100% Pure Node.js (v20+ / v22 LTS) + JavaScript (ES Modules)** backend, 4-station canal hydrodynamics & ultrasonic IoT hardware simulator, and live single-page web test console for **Khlong Bang Bua (4.2 km reach)**.

---

## Features

- **ElysiaJS on Node.js (`@elysiajs/node` + `@elysiajs/cors`)**: Strict TypeBox schema validation on every endpoint, zero TypeScript build step, and zero Bun runtime dependencies.
- **4 Realistic Canal Stations (`KBB-01` → `KBB-04`)**:
  | Station | Device ID | Location | Chainage | Bed (m.MSL) | Bank (m.MSL) | Sensor (m.MSL) |
  | :--- | :--- | :--- | ---: | ---: | ---: | ---: |
  | `KBB-01` | `NODE-KBB-01` | Vibhavadi Upstream | `0.20 km` | `-1.80` | `+1.60` | `+3.60` |
  | `KBB-02` | `NODE-KBB-02` | Wat Bang Bua (Low-Bank) | `1.50 km` | `-1.90` | `+1.40` | `+3.40` |
  | `KBB-03` | `NODE-KBB-03` | Phahonyothin BTS Bang Bua | `2.80 km` | `-2.00` | `+1.50` | `+3.50` |
  | `KBB-04` | `NODE-KBB-04` | Lat Phrao Sluice Gate & Pump | `4.10 km` | `-2.15` | `+1.55` | `+3.55` |
- **Physical Hydrodynamics (`KhlongBangBuaHydrology`)**: Continuous water surface model `H(x, t)` with wave travel celerity (`0.55 m/s`), exponential attenuation, semi-diurnal downstream tide, `UPSTREAM_STORM`, `LAT_PHRAO_BACKWATER`, and `PUMP_ACTIVE` scenarios.
- **Independent Hardware Nodes (`CanalSensorNode`)**: 5-shot ultrasonic bursts with temperature-compensated Time-of-Flight (`tof_us`), surface ripples (`±8 mm`), debris spikes (~6%), echo loss (~2%), RTC drift, diurnal solar/battery curve, 4G drops (~7%), Store-and-Forward flash buffering, restart-safe `initialSeq`, and adaptive `NORMAL` (`600s`) ↔ `FAST_ALARM` (`60s`) sampling.
- **Single-Page Web Test Console (`GET /`)**: Live Longitudinal Canal Profile SVG, Multi-Station Hydrograph wave comparison, Hardware Health & 5-Shot Ultrasonic Burst Inspector, and live scenario controls.

---

## Project Structure

```text
├── public/
│   └── index.html              # Self-contained single-page web test console
├── src/
│   ├── config/
│   │   └── stations.js         # Station metadata, elevations, chainage & device tokens
│   ├── api/
│   │   ├── processing.js       # Ultrasonic median filter, m.MSL calibration & reach hydraulics
│   │   ├── store.js            # 1,000-pt chronological ring buffer & seq deduplication
│   │   └── server.js           # ElysiaJS (@elysiajs/node) REST API on port 3000
│   └── simulator/
│       ├── hydrology.js        # SimulationClock & KhlongBangBuaHydrology H(x, t)
│       ├── sensor-node.js      # Isolated CanalSensorNode hardware simulator
│       └── run.js              # 4-node simulator entrypoint (default TIME_SCALE=120)
├── tests/
│   └── canal-system.test.js    # Automated test suite using built-in node:test
├── AGENTS.md
└── package.json
```

---

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Start the REST API Server (Terminal 1)
```bash
npm run dev:api
# or production mode:
npm run start:api
```
Opens on `http://localhost:3000` (override with `PORT=3000`).

### 3. Start the 4-Node IoT Simulator (Terminal 2)
```bash
npm run dev:sim
# or production mode:
npm run start:sim
```
Optional environment variables:
- `API_BASE_URL` (default `http://localhost:3000`)
- `TIME_SCALE` (default `120`, range `1`–`3600`)
- `TOKEN_KBB_01` .. `TOKEN_KBB_04` (device authentication tokens)

### 4. Open Web Test Console
Visit `http://localhost:3000` in your browser to watch live water levels and trigger `UPSTREAM_STORM`, `LAT_PHRAO_BACKWATER`, or `PUMP_ACTIVE`.

### 5. Run Automated Tests
```bash
npm test
```

---

## REST API Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Single-page Web Test Console (`public/index.html`) |
| `GET` | `/health` | Health check & active Node.js runtime version |
| `POST` | `/api/v1/ingest/telemetry` | Authenticated batch ingestion (`X-Device-Token` header) |
| `GET` | `/api/v1/stations` | Latest water level, freeboard, trend & hardware health for all 4 stations |
| `GET` | `/api/v1/stations/:id/timeseries` | Historical series (`?limit=100&include_raw=true`) |
| `GET` | `/api/v1/canal/profile` | Ordered longitudinal profile + reach `head_diff_m`, slope & `flow_status` |
| `GET` | `/api/v1/canal/timeseries-compare` | Time-aligned 4-station series & flood wave peak timestamps |
| `GET` | `/api/v1/sim-control/scenario` | Inspect current scenario, `time_scale`, and `offline_nodes` |
| `POST` | `/api/v1/sim-control/scenario` | Switch scenario, adjust `time_scale`, or `force_offline_node` / `restore_node` |
