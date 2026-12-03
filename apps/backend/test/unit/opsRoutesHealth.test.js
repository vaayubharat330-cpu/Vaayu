'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpsRoutes } = require('../../src/http/opsRoutes');

function createHarness({ checkPersistenceHealth, redisHealthy = true, pubSubConfigured = true }) {
  const handle = createOpsRoutes({
    db: {
      getDrivers: () => [],
      getVehicles: () => [],
      getTrips: () => [],
      getPayouts: () => [],
      getDailyLogs: () => [],
      getDb: () => ({ telemetry_logs: [] }),
      checkPersistenceHealth,
    },
    redisRateLimiter: {
      redis: {
        redis: { ping: async () => (redisHealthy ? 'PONG' : null) },
        connect: async () => redisHealthy,
      },
    },
    websocketService: pubSubConfigured ? { pubSub: {}, clients: new Map(), rooms: new Map() } : { clients: new Map(), rooms: new Map() },
    routeRegistryService: {
      getRegisteredRoutes: () => [{ path: '/api/health', method: 'GET', description: 'Health check', category: 'ops' }],
      routes: new Map([['GET:/api/health', {}]])
    },
    PortalContextService: { PORTALS: {} },
    circuitBreakerService: { getStatus: () => ({}) },
    metricsService: { getPrometheusFormat: () => '', getSnapshot: () => ({}) },
  });

  return async function get(pathname) {
    let statusCode;
    let payload;
    await handle(
      { method: 'GET', headers: {} },
      {
        writeHead(code) { statusCode = code; },
        end(body) { payload = JSON.parse(body); },
      },
      { pathname, parsedUrl: { query: {} } }
    );
    return { statusCode, payload };
  };
}

test('health and readiness report real CONNECTED / UP status when DB and Redis are healthy', async () => {
  const get = createHarness({
    checkPersistenceHealth: async () => ({ healthy: true, provider: 'postgres' }),
    redisHealthy: true,
  });

  const health = await get('/api/health');
  assert.equal(health.statusCode, 200);
  assert.equal(health.payload.status, 'UP');
  assert.equal(health.payload.database.status, 'CONNECTED');

  const ready = await get('/health/ready');
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.payload.status, 'UP');
  assert.equal(ready.payload.readiness, 'ready');
  assert.equal(ready.payload.services.database, 'healthy');
  assert.equal(ready.payload.services.redis, 'healthy');
});

test('health reports DEGRADED/DISCONNECTED and readiness fails closed with 503 when DB check fails', async () => {
  const get = createHarness({
    checkPersistenceHealth: async () => ({ healthy: false, provider: 'postgres', error: 'Connection refused' }),
    redisHealthy: true,
  });

  const health = await get('/api/health');
  assert.equal(health.statusCode, 200);
  assert.equal(health.payload.status, 'DEGRADED');
  assert.equal(health.payload.database.status, 'DISCONNECTED');
  assert.equal(health.payload.database.error, 'Connection refused');

  const ready = await get('/health/ready');
  assert.equal(ready.statusCode, 503);
  assert.equal(ready.payload.status, 'DOWN');
  assert.equal(ready.payload.readiness, 'not_ready');
  assert.equal(ready.payload.services.database, 'unavailable');
});

test('system diagnostics and openapi routes return live runtime, dependency latency, and registered paths', async () => {
  const get = createHarness({
    checkPersistenceHealth: async () => ({ healthy: true, provider: 'postgres' }),
    redisHealthy: true,
  });

  const diag = await get('/api/system/diagnostics');
  assert.equal(diag.statusCode, 200);
  assert.equal(diag.payload.success, true);
  assert.equal(diag.payload.dependencies.database.healthy, true);
  assert.equal(diag.payload.dependencies.redis.healthy, true);
  assert.equal(diag.payload.totalRegisteredRoutes, 1);

  const spec = await get('/api/system/openapi.json');
  assert.equal(spec.statusCode, 200);
  assert.equal(spec.payload.openapi, '3.0.3');
  assert.ok(spec.payload.paths['/api/health']?.get);
});
