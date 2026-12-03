'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createKycFleetRoutes } = require('../../src/http/kycFleetRoutes');

test('GET /api/admin/drivers enriches driver rows with vehicleName and vehicleCapacityKg from vehicles catalog', async () => {
  const handle = createKycFleetRoutes({
    db: {
      getDrivers: () => [
        { id: 'drv_1', userId: 'usr_1', name: 'Suraj', phone: '+91 7842416560', vehicleId: 'v_2w', status: 'ONLINE', kycStatus: 'APPROVED' }
      ],
      getVehicles: () => [
        { id: 'v_2w', name: '2-Wheeler Bike', capacityKg: 20 }
      ],
      getDriverDocuments: () => [],
      getKycSummary: () => ({ total: 0, verified: 0 })
    },
    redisLockManager: {},
    driverLocationService: {},
    websocketService: { broadcastToRoom: () => {} },
    enforceSecurityChecks: async () => true,
    parseJsonBody: (res, raw) => JSON.parse(raw)
  });

  let statusCode = 0;
  let body = null;
  await handle(
    { method: 'GET', headers: {} },
    {
      writeHead(code) { statusCode = code; },
      end(raw) { body = JSON.parse(raw); }
    },
    { pathname: '/api/admin/drivers', parsedUrl: { query: {} } }
  );

  assert.equal(statusCode, 200);
  assert.equal(body.success, true);
  assert.equal(body.drivers.length, 1);
  assert.equal(body.drivers[0].vehicleName, '2-Wheeler Bike');
  assert.equal(body.drivers[0].vehicleCapacityKg, 20);
});
