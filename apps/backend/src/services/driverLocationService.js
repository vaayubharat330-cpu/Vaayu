const { getActiveDriverLocationStore, calcHaversine } = require('./driverLocationStore');

/**
 * VAAYU Production-Hardened Driver GPS & Telemetry Engine (V2)
 *
 * Features & Hardening:
 * 1. Phase-2 liveness: HEALTHY/DEGRADED within 0-5s/5-15s, STALE 15-60s, OFFLINE >60s.
 * 2. Device packet-age validation against server receipt time, not an inferred server clock.
 * 3. Monotonic sequence protection for duplicate/out-of-order telemetry packets.
 * 4. Replay protection and physical jump/glitch filtering.
 * 5. Trip active protection: telemetry loss never terminates an active delivery state.
 * 6. Liveness considers both transport freshness and device packet age, so a delayed old GPS packet cannot masquerade as a fresh ONLINE driver.
 */
class DriverLocationService {
  constructor(store = null) {
    this.store = store || getActiveDriverLocationStore();
    this.LIVENESS_CONFIG = { HEALTHY_THRESHOLD_SEC: 5, DEGRADED_THRESHOLD_SEC: 15, STALE_THRESHOLD_SEC: 60, OFFLINE_THRESHOLD_SEC: 60 };
    this.MAX_REALISTIC_SPEED_KMH = 130;
    this.MAX_ALLOWED_FUTURE_MS = 5000;
    this.MAX_ALLOWED_PAST_MS = 300000;
    this.STATIONARY_DISTANCE_KM = 0.005;
  }

  normalizeTimestamp(rawTimestamp, fallbackMs) {
    if (rawTimestamp === undefined || rawTimestamp === null || rawTimestamp === '') return fallbackMs;
    const numeric = Number(rawTimestamp);
    if (!Number.isFinite(numeric)) return NaN;
    return numeric < 100000000000 ? Math.round(numeric * 1000) : Math.round(numeric);
  }

  validateTelemetry(rawLat, rawLng, rawSpeed = 0, rawAccuracy = 10, rawTimestamp = null, existing = null, serverReceivedAt = Date.now(), rawSequence = null) {
    const lat = parseFloat(rawLat);
    const lng = parseFloat(rawLng);
    const speed = parseFloat(rawSpeed) || 0;
    const accuracy = parseFloat(rawAccuracy) || 5;
    if (isNaN(lat) || isNaN(lng)) return { valid: false, reason: 'NaN coordinates' };
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return { valid: false, reason: 'Coordinates out of bounds' };
    if (lat === 0 && lng === 0) return { valid: false, reason: 'Zero null island coordinates' };
    if (accuracy > 100) return { valid: false, reason: `Low GPS accuracy (${accuracy}m)` };
    const pingTimestampMs = this.normalizeTimestamp(rawTimestamp, serverReceivedAt);
    if (!Number.isFinite(pingTimestampMs)) return { valid: false, reason: 'Invalid timestamp format' };
    if (pingTimestampMs > serverReceivedAt + this.MAX_ALLOWED_FUTURE_MS) return { valid: false, reason: 'Future timestamp detected' };
    if (pingTimestampMs < serverReceivedAt - this.MAX_ALLOWED_PAST_MS) return { valid: false, reason: 'Stale/expired timestamp detected' };
    const sequence = rawSequence === undefined || rawSequence === null || rawSequence === '' ? null : Number(rawSequence);
    if (sequence !== null && (!Number.isSafeInteger(sequence) || sequence < 0)) return { valid: false, reason: 'Invalid telemetry sequence' };
    if (existing && sequence !== null && Number.isSafeInteger(existing.lastSequence) && sequence <= existing.lastSequence) return { valid: false, reason: sequence === existing.lastSequence ? 'Duplicate telemetry sequence rejected' : 'Replayed or out-of-order telemetry sequence rejected' };
    if (existing && existing.lastPingMs && pingTimestampMs < existing.lastPingMs) return { valid: false, reason: 'Replayed or out-of-order telemetry packet rejected' };
    return { valid: true, lat, lng, speed, accuracy, pingTimestampMs, sequence, serverReceivedAt };
  }

  getLivenessState(lastServerReceivedAt, lastPingMs = null, packetAgeMs = null) {
    if (!lastServerReceivedAt && !lastPingMs) return 'OFFLINE';
    const serverAgeSec = lastServerReceivedAt ? Math.max(0, (Date.now() - lastServerReceivedAt) / 1000) : 0;
    const deviceAgeSec = lastPingMs ? Math.max(0, (Date.now() - lastPingMs) / 1000) : 0;
    const packetAgeSec = packetAgeMs === null || packetAgeMs === undefined ? 0 : Math.max(0, Number(packetAgeMs) / 1000);
    const ageSec = Math.max(serverAgeSec, deviceAgeSec, packetAgeSec);
    if (ageSec > this.LIVENESS_CONFIG.OFFLINE_THRESHOLD_SEC) return 'OFFLINE';
    if (ageSec > this.LIVENESS_CONFIG.DEGRADED_THRESHOLD_SEC) return 'STALE';
    if (ageSec > this.LIVENESS_CONFIG.HEALTHY_THRESHOLD_SEC) return 'DEGRADED';
    return 'HEALTHY';
  }

  async updateDriverLocation(driverId, telemetryData) {
    const serverReceivedAt = Date.now();
    const rawLat = telemetryData.lat !== undefined ? telemetryData.lat : telemetryData.latitude;
    const rawLng = telemetryData.lng !== undefined ? telemetryData.lng : telemetryData.longitude;
    const { bearing = 0, speed = 0, accuracy = 5, timestamp = null, deviceGeneratedAt = timestamp, sequence = telemetryData.seq ?? telemetryData.sequence ?? null, status = 'ONLINE' } = telemetryData;
    const tripBindingProvided = Object.prototype.hasOwnProperty.call(telemetryData, 'tripId');
    const requestedTripId = telemetryData.tripId;

    const existing = await this.store.getDriverLocation(driverId);
    const validation = this.validateTelemetry(rawLat, rawLng, speed, accuracy, deviceGeneratedAt, existing, serverReceivedAt, sequence);
    if (!validation.valid) {
      console.warn(`[DriverLocationService] Ping rejected for ${driverId}: ${validation.reason}`);
      return { success: false, reason: validation.reason };
    }

    const deviceGeneratedMs = validation.pingTimestampMs;
    const packetAgeMs = Math.max(0, serverReceivedAt - deviceGeneratedMs);
    if (existing && existing.lat && existing.lng && existing.lastPingMs) {
      const timeDeltaSec = Math.max(0.1, (deviceGeneratedMs - existing.lastPingMs) / 1000);
      const distanceKm = calcHaversine(existing.lat, existing.lng, validation.lat, validation.lng);
      const calculatedSpeedKmh = (distanceKm / timeDeltaSec) * 3600;
      if (!telemetryData.bypassSpeedFilter && calculatedSpeedKmh > this.MAX_REALISTIC_SPEED_KMH && distanceKm > 0.5) {
        console.warn(`[DriverLocationService] Telemetry speed jump rejected for ${driverId}: ${calculatedSpeedKmh.toFixed(1)} km/h`);
        return { success: false, reason: 'Impossible GPS position jump (speed anomaly)' };
      }
    }

    let finalBearing = parseFloat(bearing) || 0;
    let bearingConfidence = 'HARDWARE_COMPASS';
    if (existing && existing.lat && existing.lng) {
      const moveDistanceKm = calcHaversine(existing.lat, existing.lng, validation.lat, validation.lng);
      if (moveDistanceKm < this.STATIONARY_DISTANCE_KM) {
        finalBearing = existing.bearing || 0;
        bearingConfidence = 'STATIONARY_HOLD';
      } else if (!bearing) {
        finalBearing = this.calculateBearing(existing.lat, existing.lng, validation.lat, validation.lng);
        bearingConfidence = 'CALCULATED_DELTA';
      }
    }

    const usableIdentityValue = value => {
      if (value === undefined || value === null) return false;
      const normalized = String(value).trim();
      return normalized.length > 0 && !/^(undefined|null)$/i.test(normalized);
    };

    // A telemetry packet explicitly carrying tripId:null is an authoritative
    // request to unbind the driver's active trip. Previously a null value fell
    // back to the previous currentTripId, making trip clearing impossible and
    // allowing stale trip bindings to suppress spatial candidates.
    const currentTripId = tripBindingProvided
      ? (requestedTripId || null)
      : (existing ? existing.currentTripId : null);

    const parsedBattery = Number(telemetryData.batteryLevel);
    const batteryLevel = Number.isFinite(parsedBattery) && parsedBattery >= 0 && parsedBattery <= 100
      ? Math.round(parsedBattery)
      : (existing?.batteryLevel ?? null);
    const networkType = typeof telemetryData.networkType === 'string' && telemetryData.networkType.trim()
      ? telemetryData.networkType.trim().slice(0, 24)
      : (existing?.networkType ?? null);
    const nextStatus = requestedTripId ? 'ON_TRIP' : (status || 'ONLINE');
    const shiftStartedAt = nextStatus === 'OFFLINE'
      ? null
      : (existing?.shiftStartedAt || new Date(serverReceivedAt).toISOString());

    const updatedRecord = {
      driverId,
      name: usableIdentityValue(telemetryData.name) ? String(telemetryData.name).trim() : (usableIdentityValue(existing?.name) ? existing.name : `Driver ${driverId}`),
      phone: usableIdentityValue(telemetryData.phone) ? String(telemetryData.phone).trim() : (usableIdentityValue(existing?.phone) ? existing.phone : ''),
      vehicleId: telemetryData.vehicleId || (existing ? existing.vehicleId : 'v_ace'),
      lat: validation.lat,
      lng: validation.lng,
      bearing: Math.round(finalBearing),
      bearingConfidence,
      speed: validation.speed,
      accuracy: validation.accuracy,
      batteryLevel,
      networkType,
      shiftStartedAt,
      status: nextStatus,
      livenessState: 'HEALTHY',
      currentTripId,
      lastPingMs: deviceGeneratedMs,
      lastServerReceivedAt: serverReceivedAt,
      packetAgeMs,
      lastSequence: validation.sequence !== null ? validation.sequence : (existing?.lastSequence ?? null),
      updatedAt: new Date(serverReceivedAt).toISOString()
    };

    await this.store.saveDriverLocation(driverId, updatedRecord);
    await this.store.appendHistory(driverId, { lat: validation.lat, lng: validation.lng, bearing: Math.round(finalBearing), speed: validation.speed, tripId: updatedRecord.currentTripId, sequence: validation.sequence, deviceGeneratedAt: new Date(deviceGeneratedMs).toISOString(), serverReceivedAt: new Date(serverReceivedAt).toISOString(), packetAgeMs, timestampMs: deviceGeneratedMs, isoTime: new Date(deviceGeneratedMs).toISOString() });
    return { success: true, driver: updatedRecord };
  }

  async findNearbyDrivers(lat, lng, radiusKm = 10, vehicleId = null) { return this.store.findNearbyDrivers(lat, lng, radiusKm, vehicleId); }
  async getDriverHistory(driverId, tripId = null) { return this.store.getDriverHistory(driverId, tripId); }
  async clearDriverLocation(driverId) { return this.store.clearDriverLocation(driverId); }

  async getDriverState(driverId) {
    const driver = await this.store.getDriverLocation(driverId);
    if (!driver) return { driverId, status: 'OFFLINE', livenessState: 'OFFLINE', isDispatchEligible: false };
    const livenessState = this.getLivenessState(driver.lastServerReceivedAt, driver.lastPingMs, driver.packetAgeMs);
    const status = driver.currentTripId ? 'ON_TRIP' : driver.status;
    return { ...driver, status, livenessState, isDispatchEligible: !driver.currentTripId && driver.status !== 'OFFLINE' && (livenessState === 'HEALTHY' || livenessState === 'DEGRADED') };
  }

  calculateBearing(lat1, lon1, lat2, lon2) {
    const y = Math.sin((lon2 - lon1) * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180);
    const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) - Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos((lon2 - lon1) * Math.PI / 180);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
}

const driverLocationService = new DriverLocationService();
module.exports = { DriverLocationService, driverLocationService };
