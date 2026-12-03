// Operational endpoints: liveness, readiness, /api/system/* introspection, and metrics.
// The branch logic is moved unchanged from server_production.js. Dependencies come from createOpsRoutes().
// The caller applies the security gate for /api/system/ and /metrics before calling handleOpsRoute.

function createOpsRoutes({ db, redisRateLimiter, websocketService, routeRegistryService, PortalContextService, circuitBreakerService, metricsService }) {
  return async function handleOpsRoute(req, res, { pathname, parsedUrl }) {
    let handled = false;
    const end = (...args) => {
      handled = true;
      res.end(...args);
      return true;
    };
  if ((pathname === '/api/health' || pathname === '/health' || pathname === '/health/live') && req.method === 'GET') {
    const drivers = db.getDrivers ? db.getDrivers() : [];
    const vehicles = db.getVehicles ? db.getVehicles() : [];
    const trips = db.getTrips ? db.getTrips() : [];
    const payouts = db.getPayouts ? db.getPayouts() : [];
    const dailyLogs = db.getDailyLogs ? db.getDailyLogs() : [];
    const store = db.getDb ? db.getDb() : {};
    const dbHealth = typeof db.checkPersistenceHealth === 'function'
      ? await db.checkPersistenceHealth()
      : { healthy: true, provider: process.env.PERSISTENCE_PROVIDER === 'postgres' ? 'postgres' : process.env.PERSISTENCE_PROVIDER === 'sqlite' ? 'sqlite' : 'json-file' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      status: dbHealth.healthy ? 'UP' : 'DEGRADED',
      liveness: 'healthy',
      app: 'VAAYU Customer Auth & Logistics Engine',
      city: 'Hyderabad, Telangana',
      database: {
        status: dbHealth.healthy ? 'CONNECTED' : 'DISCONNECTED',
        database: process.env.PERSISTENCE_PROVIDER === 'postgres' ? 'PostgreSQL' : process.env.PERSISTENCE_PROVIDER === 'sqlite' ? 'SQLite' : 'JSON file store',
        ...(dbHealth.error ? { error: dbHealth.error } : {}),
        record_counts: { drivers: drivers.length, vehicles: vehicles.length, trips: trips.length, payouts: payouts.length, daily_logs: dailyLogs.length, telemetry_pings: (store.telemetry_logs || []).length }
      },
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/health/ready' && req.method === 'GET') {
    const provider = String(process.env.PERSISTENCE_PROVIDER || 'json').toLowerCase();
    const persistenceStatus = provider === 'postgres'
      ? 'postgres'
      : (provider === 'sqlite' ? 'sqlite' : 'json-file');
    let redisStatus = redisRateLimiter.redis && redisRateLimiter.redis.redis ? 'checking' : 'in-memory-development-only';
    let pubsubStatus = websocketService && websocketService.pubSub ? 'configured' : 'degraded';

    if (redisRateLimiter.redis && redisRateLimiter.redis.redis) {
      try { redisStatus = await redisRateLimiter.redis.connect() ? 'healthy' : 'unavailable'; }
      catch (_) { redisStatus = 'unavailable'; }
    }

    try {
      if (!websocketService || !websocketService.pubSub) pubsubStatus = 'degraded';
    } catch (_) { pubsubStatus = 'unavailable'; }

    const dbHealth = typeof db.checkPersistenceHealth === 'function'
      ? await db.checkPersistenceHealth()
      : { healthy: persistenceStatus === 'postgres' ? Boolean(process.env.DATABASE_URL) : true };
    const isDbReady = Boolean(dbHealth && dbHealth.healthy);
    const isRedisReady = redisStatus === 'healthy' || (process.env.NODE_ENV !== 'production' && redisStatus === 'in-memory-development-only');
    const isReady = isDbReady && isRedisReady;
    const statusCode = isReady ? 200 : 503;

    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      status: isReady ? 'UP' : 'DOWN',
      readiness: isReady ? 'ready' : 'not_ready',
      services: {
        persistence: persistenceStatus,
        database: isDbReady ? 'healthy' : 'unavailable',
        redis: redisStatus,
        pubsub: pubsubStatus
      },
      timestamp: new Date().toISOString()
    }));
  }

  // System Introspection & Route Registry Endpoints
  if (pathname === '/api/system/routes' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      routes: routeRegistryService.getRegisteredRoutes(),
      totalRoutes: routeRegistryService.routes.size,
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/api/system/portals' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      portals: PortalContextService.PORTALS,
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/api/system/context' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      portalContext: req.portalContext,
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/api/system/breakers' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      circuitBreakers: circuitBreakerService.getStatus(),
      timestamp: new Date().toISOString()
    }));
  }

  if (pathname === '/api/system/diagnostics' && req.method === 'GET') {
    const startedAt = Date.now();
    const { evaluateProductionReadiness } = require('../services/productionReadinessService');
    const readiness = evaluateProductionReadiness(process.env);
    const dbCheckStart = Date.now();
    const dbHealth = typeof db.checkPersistenceHealth === 'function'
      ? await db.checkPersistenceHealth()
      : { healthy: true, provider: process.env.PERSISTENCE_PROVIDER || 'json-file' };
    const dbLatencyMs = Date.now() - dbCheckStart;

    let redisHealthy = false;
    let redisLatencyMs = null;
    const redisMode = redisRateLimiter?.redis?.redis ? 'redis' : 'in-memory-fallback';
    if (redisRateLimiter?.redis?.redis) {
      const redisStart = Date.now();
      try {
        const pong = await Promise.race([
          redisRateLimiter.redis.redis.ping(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Redis ping timeout')), 1200))
        ]);
        redisHealthy = pong === 'PONG' || Boolean(pong);
        redisLatencyMs = Date.now() - redisStart;
      } catch (_) {
        redisHealthy = false;
        redisLatencyMs = Date.now() - redisStart;
      }
    }

    let ledgerReconciliation = null;
    try {
      const { paymentIntegrationService } = require('../services/ledger/paymentIntegrationService');
      const recRes = await Promise.race([
        paymentIntegrationService.getReconciliation(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Reconciliation timeout')), 1500))
      ]);
      ledgerReconciliation = recRes?.reconciliation || recRes || null;
    } catch (err) {
      ledgerReconciliation = { unavailable: true, error: err.message };
    }

    const store = db.getDb ? db.getDb() : {};
    const mem = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      success: true,
      timestamp: new Date().toISOString(),
      responseLatencyMs: Date.now() - startedAt,
      runtime: {
        nodeVersion: process.version,
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        memoryRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
        heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
        environment: process.env.NODE_ENV || 'development'
      },
      dependencies: {
        database: {
          provider: process.env.PERSISTENCE_PROVIDER || 'json-file',
          healthy: Boolean(dbHealth?.healthy),
          latencyMs: dbLatencyMs,
          error: dbHealth?.error || null
        },
        redis: {
          mode: redisMode,
          healthy: redisHealthy,
          latencyMs: redisLatencyMs
        },
        websocket: {
          activeClients: websocketService?.clients ? websocketService.clients.size : 0,
          activeRooms: websocketService?.rooms ? websocketService.rooms.size : 0,
          pubSubConfigured: Boolean(websocketService?.pubSub)
        }
      },
      entities: {
        users: (store.users || []).length,
        drivers: (store.drivers || []).length,
        merchants: (store.merchants || []).length,
        vehicles: (store.vehicles || []).length,
        trips: (store.trips || []).length,
        supportTickets: (store.support_tickets || []).length,
        telemetryLogs: (store.telemetry_logs || []).length
      },
      ledgerReconciliation,
      readiness,
      circuitBreakers: circuitBreakerService.getStatus(),
      totalRegisteredRoutes: routeRegistryService.routes.size
    }));
  }

  if (pathname === '/api/system/openapi.json' && req.method === 'GET') {
    const routes = routeRegistryService.getRegisteredRoutes();
    const paths = {};
    for (const r of routes) {
      const routePath = r.path || '/';
      const method = String(r.method || 'GET').toLowerCase();
      if (!paths[routePath]) paths[routePath] = {};
      paths[routePath][method] = {
        summary: r.description || `${String(r.method || 'GET').toUpperCase()} ${routePath}`,
        tags: [r.category || r.portal || 'core'],
        responses: {
          '200': { description: 'Success response' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' }
        }
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return end(JSON.stringify({
      openapi: '3.0.3',
      info: {
        title: 'VAAYU Logistics & Dispatch API',
        version: '2.4.1',
        description: 'Live authoritative endpoint contract exported from RouteRegistryService.'
      },
      servers: [{ url: 'http://127.0.0.1:4000' }],
      paths
    }, null, 2));
  }

  // 1B. Metrics Endpoint
  if ((pathname === '/metrics' || pathname === '/api/metrics') && req.method === 'GET') {
    const format = parsedUrl.query.format || (req.headers.accept && req.headers.accept.includes('text/plain') ? 'prometheus' : 'json');

    if (format === 'prometheus') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      return end(metricsService.getPrometheusFormat());
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return end(JSON.stringify(metricsService.getSnapshot(), null, 2));
    }
  }


    return handled;
  };
}

module.exports = { createOpsRoutes };
