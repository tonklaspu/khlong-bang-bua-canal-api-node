# AGENTS.md - Khlong Bang Bua Realistic Canal Sensor & REST API (Pure Node.js ESM)

## Tech Stack & Runtime
- **Runtime**: Node.js v20+ / v22 LTS (100% Pure JavaScript ES Modules, `"type": "module"`, zero TypeScript / zero Bun dependencies)
- **Web Framework**: ElysiaJS (`elysia`) running on Node HTTP via `@elysiajs/node` and `@elysiajs/cors`
- **Test Runner**: Built-in Node.js test runner (`node:test` + `node:assert/strict`)
- **Architecture**: Modular separation between Ingestion/Public REST API (`src/api/`), Station Configuration (`src/config/`), Web Test Console (`public/`), and Realistic Multi-Node IoT Simulator (`src/simulator/`)

## Domain Rules (Must Preserve)
1. **Strict Layer Separation**:
   - `KhlongBangBuaHydrology` (`src/simulator/hydrology.js`) computes shared physical canal water levels along a 4.2 km reach (upstream to downstream) with wave travel time lag (`c ≈ 0.55 m/s`), exponential wave attenuation, downstream semi-diurnal tide, backwater surge, and pump drawdown.
   - `CanalSensorNode` instances (`src/simulator/sensor-node.js`) represent independent microcontroller boxes mounted under bridges. Nodes MUST NOT share memory or read each other's state; they only read physical distance from their own bridge elevation to the water surface below them and `POST` via HTTP to the REST API.
2. **Realistic Hardware Physics**:
   - Sensors measure raw ultrasonic distance in millimeters (5-shot burst sampling per wake cycle) plus Time-of-Flight (`tof_us`) adjusted by ambient air temperature.
   - Simulate field noise: surface ripples (`±8 mm`), floating debris/boats (~6% chance of sudden shorter distance in individual burst shots), echo loss (~2% chance), independent quartz RTC clock offset & drift between nodes, diurnal solar charging curve by Bangkok time of day (with battery `dtSimHours` clamped to `[0, 0.25]` hours per cycle), and 4G network drops (~5–10% chance).
   - **Store-and-Forward**: Failed HTTP transmissions MUST remain in an internal flash buffer with sequence numbers (`seq`) and original `recorded_at` timestamps, flushing in batches on the next successful connection.
   - **Restart-Safe Sequence Base**: `src/simulator/run.js` initializes `initialSeq: Math.floor(Date.now() / 1000) * 100` so restarting the simulator against a running API server never collides with previously deduplicated `seq` values.
   - **Adaptive Sampling**: Switch node interval from `NORMAL` (`600 s` sim time) to `FAST_ALARM` (`60 s` sim time) when water rises rapidly (`>= 15 cm/hr`) or approaches warning/critical bank clearance, returning to `NORMAL` with 2-cycle hysteresis.
3. **Server-Side Processing**:
   - Deduplicate incoming records by `device_id` + `seq`.
   - Maintain chronologically sorted in-memory ring buffers (max 1,000 points per station) even when delayed Store-and-Forward batches arrive out of order.
   - Apply median filtering on `samples_mm` (ignoring blinding zone `< 200 mm` and out-of-range `> 10000 mm`) before converting to `m.MSL` using server-side station calibration (`sensorElevationMsl - medianMm / 1000`).

## Commands
- Install dependencies: `npm install`
- Start API Server (watch mode): `npm run dev:api`
- Start Multi-Node Simulator (watch mode): `npm run dev:sim`
- Start API Server (production): `npm run start:api`
- Start Multi-Node Simulator (production): `npm run start:sim`
- Run Automated Tests: `npm test`
