(function attachVaayuMapEngine(global) {
  const apiPath = '/api/routing/calculate';

  function ensureMapStyles() {}

  const LAYER_STYLES = {
    dark: {
      label: 'Dark',
      type: 'raster',
      url: '/api/map/tiles/osm/{z}/{x}/{y}.png',
      proxyUrl: '/api/map/tiles/street/{z}/{x}/{y}.png',
      darkFilter: true,
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    },
    street: {
      label: 'Street',
      type: 'raster',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      proxyUrl: '/api/map/tiles/street/{z}/{x}/{y}.png',
      darkFilter: false,
      maxZoom: 19,
      attribution: 'Tiles &copy; Esri &amp; OpenStreetMap contributors'
    },
    vector: {
      label: 'Vector',
      type: 'vector',
      styleUrl: 'https://tiles.openfreemap.org/styles/liberty',
      fallbackTheme: 'street',
      attribution: '&copy; OpenFreeMap &copy; OpenStreetMap contributors'
    }
  };

  function hasWebGlSupport() {
    try {
      const canvas = document.createElement('canvas');
      return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
    } catch (_) {
      return false;
    }
  }

  function buildRasterLayer(themeKey) {
    ensureMapStyles();
    const spec = LAYER_STYLES[themeKey] || LAYER_STYLES.dark;
    const layer = global.L.tileLayer(spec.url, {
      maxZoom: spec.maxZoom || 19,
      attribution: spec.attribution
    });
    layer.on('add', () => {
      try {
        const c = layer.getContainer && layer.getContainer();
        if (c) {
          c.classList.toggle('vaayu-dark-tiles', Boolean(spec.darkFilter));
        }
      } catch (_) {}
    });
    let errorCount = 0;
    let switchedToProxy = false;
    layer.on('tileerror', (evt) => {
      errorCount += 1;
      if (evt && evt.tile && !evt.tile.dataset.vaayuProxyTried && evt.coords && spec.proxyUrl) {
        evt.tile.dataset.vaayuProxyTried = '1';
        const { z, x, y } = evt.coords;
        evt.tile.src = spec.proxyUrl
          .replace('{z}', String(z))
          .replace('{x}', String(x))
          .replace('{y}', String(y));
      }
      if (!switchedToProxy && errorCount >= 3 && layer.setUrl && spec.proxyUrl) {
        switchedToProxy = true;
        layer.setUrl(spec.proxyUrl);
      }
    });
    return layer;
  }

  function buildLayerForStyle(styleKey) {
    ensureMapStyles();
    const key = LAYER_STYLES[styleKey] ? styleKey : 'dark';
    const spec = LAYER_STYLES[key];
    if (spec.type === 'vector' && global.L && typeof global.L.maplibreGL === 'function' && hasWebGlSupport()) {
      try {
        return global.L.maplibreGL({
          style: spec.styleUrl,
          attribution: spec.attribution,
          interactive: false
        });
      } catch (_) {
        return buildRasterLayer(spec.fallbackTheme || 'dark');
      }
    }
    return buildRasterLayer(key);
  }

  function attachBaseLayer(map, options = {}) {
    if (!map || !global.L) return null;
    ensureMapStyles();
    const defaultStyle = options.style && LAYER_STYLES[options.style] ? options.style : 'dark';
    let currentKey = defaultStyle;
    let currentLayer = buildLayerForStyle(currentKey).addTo(map);
    map._vaayuBaseLayer = currentLayer;

    const setStyle = (nextKey) => {
      if (!LAYER_STYLES[nextKey] || nextKey === currentKey) return;
      const nextLayer = buildLayerForStyle(nextKey);
      try {
        if (currentLayer && map.hasLayer(currentLayer)) map.removeLayer(currentLayer);
      } catch (_) {}
      currentLayer = nextLayer.addTo(map);
      if (typeof currentLayer.bringToBack === 'function') {
        try { currentLayer.bringToBack(); } catch (_) {}
      }
      map._vaayuBaseLayer = currentLayer;
      currentKey = nextKey;
    };

    if (options.showSwitcher !== false && typeof global.L.Control === 'function') {
      try {
        const SwitcherControl = global.L.Control.extend({
          options: { position: options.switcherPosition || 'topright' },
          onAdd: () => {
            const container = global.L.DomUtil.create('div', 'vaayu-map-switcher');
            container.style.cssText = 'display:flex;gap:4px;background:rgba(15,23,42,0.92);padding:4px;border-radius:10px;border:1px solid rgba(51,65,85,0.9);box-shadow:0 4px 12px rgba(0,0,0,0.45);backdrop-filter:blur(6px);';
            const buttons = {};
            const keys = (typeof global.L.maplibreGL === 'function' && hasWebGlSupport())
              ? ['dark', 'street', 'vector']
              : ['dark', 'street'];
            const renderButtons = () => {
              keys.forEach(k => {
                const btn = buttons[k];
                if (!btn) return;
                const active = k === currentKey;
                btn.style.background = active ? '#06b6d4' : 'transparent';
                btn.style.color = active ? '#020617' : '#cbd5e1';
              });
            };
            keys.forEach(k => {
              const btn = global.L.DomUtil.create('button', '', container);
              btn.type = 'button';
              btn.textContent = LAYER_STYLES[k].label;
              btn.style.cssText = 'border:none;border-radius:7px;padding:3px 8px;font-size:10px;font-weight:700;cursor:pointer;font-family:Inter,sans-serif;transition:all 150ms;';
              global.L.DomEvent.disableClickPropagation(btn);
              global.L.DomEvent.on(btn, 'click', (ev) => {
                global.L.DomEvent.stop(ev);
                setStyle(k);
                renderButtons();
              });
              buttons[k] = btn;
            });
            renderButtons();
            return container;
          }
        });
        new SwitcherControl().addTo(map);
      } catch (_) {}
    }

    return {
      get layer() { return currentLayer; },
      setStyle
    };
  }

  function normalizePoints(points) {
    return (points || []).map(point => Array.isArray(point)
      ? { lat: Number(point[0]), lng: Number(point[1]) }
      : { lat: Number(point.lat), lng: Number(point.lng) });
  }

  async function calculateRoute(points, options = {}) {
    const waypoints = normalizePoints(points);
    if (waypoints.length < 2 || waypoints.some(point =>
      !Number.isFinite(point.lat) || !Number.isFinite(point.lng) ||
      Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180)) {
      throw new Error('Choose at least two valid map points to calculate a route.');
    }

    const response = await fetch(apiPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pickupLat: waypoints[0].lat,
        pickupLng: waypoints[0].lng,
        dropLat: waypoints[waypoints.length - 1].lat,
        dropLng: waypoints[waypoints.length - 1].lng,
        intermediateStops: waypoints.slice(1, -1),
        vehicleId: options.vehicleId,
        isOutstation: options.isOutstation
      })
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || 'Map routing is unavailable.');
    return result;
  }

  function renderGeometry(map, points, options = {}) {
    if (!map || !global.L || !Array.isArray(points) || points.length < 2) return null;
    const color = options.isDegraded ? (options.degradedColor || '#f59e0b') : (options.color || '#10b981');
    const line = global.L.polyline(points, {
      color,
      weight: options.weight || 5,
      opacity: options.opacity ?? 0.9,
      dashArray: options.isDegraded ? '8, 7' : (options.dashArray || null),
      lineCap: 'round',
      lineJoin: 'round'
    }).addTo(map);
    if (options.fitBounds !== false) {
      map.fitBounds(line.getBounds(), { padding: options.padding || [40, 40], maxZoom: options.maxZoom || 16 });
    }
    return line;
  }

  async function drawRoute(map, points, options = {}) {
    const route = await calculateRoute(points, options);
    const geometry = route.routePoints?.length >= 2
      ? route.routePoints
      : normalizePoints(points).map(point => [point.lat, point.lng]);
    return { route, line: renderGeometry(map, geometry, { ...options, isDegraded: route.isDegraded }) };
  }

  global.VaayuMapEngine = Object.freeze({
    LAYER_STYLES,
    attachBaseLayer,
    calculateRoute,
    drawRoute,
    renderGeometry
  });
})(window);
