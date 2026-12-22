import { matchOsmPoiToMerchant } from './engine.js';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function getCurrentPosition(options = {}) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      const err = new Error('このブラウザは位置情報APIに対応していません。');
      err.code = 'UNSUPPORTED';
      reject(err);
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: 30000,
      ...options
    });
  });
}

async function fetchOverpass(lat, lon, radiusMeters = 100) {
  const query = `
[out:json][timeout:6];
(
  node(around:${radiusMeters},${lat},${lon})["name"]["shop"];
  node(around:${radiusMeters},${lat},${lon})["name"]["amenity"~"cafe|fast_food|restaurant|pharmacy|bar|pub|food_court|bakery|ice_cream|convenience"];
  node(around:${radiusMeters},${lat},${lon})["brand"];
  way(around:${radiusMeters},${lat},${lon})["name"]["shop"];
  way(around:${radiusMeters},${lat},${lon})["name"]["amenity"~"cafe|fast_food|restaurant|pharmacy|bar|pub|food_court|bakery|ice_cream|convenience"];
  way(around:${radiusMeters},${lat},${lon})["brand"];
);
out center tags 40;
`.trim();

  let lastError = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(7000)
        : undefined;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: `data=${encodeURIComponent(query)}`,
        signal
      });
      if (!res.ok) {
        throw new Error(`Overpass HTTP ${res.status}`);
      }
      const data = await res.json();
      return Array.isArray(data?.elements) ? data.elements : [];
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('周辺店舗データの取得に失敗しました。');
}

export async function findNearbyMerchants(merchants, radiusMeters = 100) {
  let pos;
  try {
    pos = await getCurrentPosition();
  } catch (err) {
    if (err.code === 1) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '位置情報の利用が許可されていません。検索バーから店舗を選べます。' };
    }
    if (err.code === 2) {
      return { ok: false, errorCode: 'POSITION_UNAVAILABLE', message: '現在地を取得できませんでした。屋内では検索バーをご利用ください。' };
    }
    if (err.code === 3) {
      return { ok: false, errorCode: 'TIMEOUT', message: 'GPS測位がタイムアウトしました。もう一度お試しください。' };
    }
    return { ok: false, errorCode: 'GEO_ERROR', message: err.message || '位置情報の取得に失敗しました。' };
  }

  const { latitude: lat, longitude: lon, accuracy } = pos.coords;

  let elements = [];
  try {
    elements = await fetchOverpass(lat, lon, radiusMeters);
  } catch {
    return {
      ok: false,
      errorCode: 'OVERPASS_ERROR',
      message: '周辺店舗データの取得に接続できませんでした。検索バーをご利用ください。',
      coords: { lat, lon, accuracy: Math.round(accuracy || 0) }
    };
  }

  const seenKeys = new Set();
  const results = [];
  const genericMerchant = merchants.find((m) => m.id === 'generic_store') || merchants[merchants.length - 1];

  for (const el of elements) {
    const tags = el.tags || {};
    const poiName = tags['name:ja'] || tags.name || tags['brand:ja'] || tags.brand || '';
    if (!poiName) continue;

    const elLat = el.lat ?? el.center?.lat;
    const elLon = el.lon ?? el.center?.lon;
    if (typeof elLat !== 'number' || typeof elLon !== 'number') continue;

    const matched = matchOsmPoiToMerchant(poiName, tags, merchants);
    const dedupeKey = matched ? `m:${matched.id}` : `p:${poiName.toLowerCase()}`;
    const distance = haversineMeters(lat, lon, elLat, elLon);

    if (seenKeys.has(dedupeKey)) {
      const existing = results.find((r) => r.dedupeKey === dedupeKey);
      if (existing && distance < existing.distance) {
        existing.distance = distance;
        existing.poiName = poiName;
      }
      continue;
    }

    seenKeys.add(dedupeKey);
    results.push({
      dedupeKey,
      merchantId: matched ? matched.id : genericMerchant.id,
      displayName: matched ? matched.name : poiName,
      shortName: matched ? matched.short_name : poiName,
      poiName,
      distance,
      isMatchedRule: Boolean(matched)
    });
  }

  // Known rule matches prioritized when close, then distance
  results.sort((a, b) => {
    if (Math.abs(a.distance - b.distance) <= 25 && a.isMatchedRule !== b.isMatchedRule) {
      return a.isMatchedRule ? -1 : 1;
    }
    return a.distance - b.distance;
  });

  return {
    ok: true,
    coords: { lat, lon, accuracy: Math.round(accuracy || 0) },
    radiusMeters,
    candidates: results.slice(0, 8)
  };
}
