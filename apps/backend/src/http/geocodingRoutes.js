// Address search, reverse geocoding, and cached enterprise map tile proxy.
// Routes in this module are public (used before sign-in on Customer and Public Tracking pages).

const TILE_CACHE_MAX = 1200;
const tileCache = new Map();

function getCachedTile(key) {
  const hit = tileCache.get(key);
  if (!hit) return null;
  tileCache.delete(key);
  tileCache.set(key, hit);
  return hit;
}

function setCachedTile(key, entry) {
  if (tileCache.size >= TILE_CACHE_MAX) {
    const oldestKey = tileCache.keys().next().value;
    if (oldestKey !== undefined) tileCache.delete(oldestKey);
  }
  tileCache.set(key, entry);
}

async function fetchUpstreamTile(theme, z, x, y) {
  const servers = theme === 'street' || theme === 'voyager'
    ? [
        `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`,
        `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
      ]
    : theme === 'dark'
      ? [
          `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
          `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
        ]
      : [
          `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
          `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`
        ];

  for (const url of servers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'VAAYU-Logistics-Engine/2.4.1 (+https://vaayu.in)',
          'Accept': 'image/png,image/webp,image/*,*/*;q=0.8'
        }
      });
      if (!response.ok) continue;
      const contentType = response.headers.get('content-type') || 'image/png';
      if (!contentType.startsWith('image/')) continue;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > 0) {
        return { buffer, contentType };
      }
    } catch (_) {
      // Try next tile upstream provider
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function createGeocodingRoutes({ mapEngine, redisRateLimiter }) {
  return async function handleGeocodingRoute(req, res, { pathname, parsedUrl }) {
    const tileMatch = pathname.match(/^\/api\/map\/tiles\/(dark|street|voyager|osm)\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
    if (tileMatch && req.method === 'GET') {
      const theme = tileMatch[1];
      const z = Number(tileMatch[2]);
      const x = Number(tileMatch[3]);
      const y = Number(tileMatch[4]);
      const maxCoord = (1 << z) - 1;
      if (!Number.isInteger(z) || z < 0 || z > 19 || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > maxCoord || y > maxCoord) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid tile coordinates' }));
        return true;
      }

      const cacheKey = `${theme}:${z}:${x}:${y}`;
      let tile = getCachedTile(cacheKey);
      if (!tile) {
        tile = await fetchUpstreamTile(theme, z, x, y);
        if (tile) setCachedTile(cacheKey, tile);
      }

      if (!tile) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Map tile upstream unavailable' }));
        return true;
      }

      res.writeHead(200, {
        'Content-Type': tile.contentType,
        'Content-Length': tile.buffer.length,
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(tile.buffer);
      return true;
    }

    if ((pathname === '/api/geocoding/search' || pathname === '/api/geocoding/reverse') && req.method === 'GET') {
      const rateCheck = await redisRateLimiter.checkRateLimit(req, res, 'public:map');
      if (rateCheck.error && process.env.NODE_ENV === 'production') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Security rate limiting is unavailable.' }));
        return true;
      }
      if (!rateCheck.allowed) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: rateCheck.message || 'Too many requests. Try again later.' }));
        return true;
      }
    }

    if (pathname === '/api/geocoding/search' && req.method === 'GET') {
      const qRaw = (parsedUrl.query.q || '').trim();
      const refLat = parsedUrl.query.refLat == null ? 17.4850 : Number(parsedUrl.query.refLat);
      const refLng = parsedUrl.query.refLng == null ? 78.4041 : Number(parsedUrl.query.refLng);

      const searchResponse = await mapEngine.geocoding.search(qRaw, refLat, refLng);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(searchResponse));
      return true;
    }

    if (pathname === '/api/geocoding/reverse' && req.method === 'GET') {
      const lat = parsedUrl.query.lat;
      const lng = parsedUrl.query.lng;
      if (lat == null || lng == null) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'lat and lng required' }));
        return true;
      }

      const reverseResponse = await mapEngine.geocoding.reverseGeocode(lat, lng);

      if (!reverseResponse.success) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reverseResponse));
        return true;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reverseResponse));
      return true;
    }

    return false;
  };
}

module.exports = { createGeocodingRoutes };
