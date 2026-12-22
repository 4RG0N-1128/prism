import { matchOsmPoiToMerchant } from './engine.js';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];

const OVERPASS_TIMEOUT_MS = 8000;
const NEARBY_CANDIDATE_RADIUS_M = 250;
const DEFAULT_SORT_RADIUS_M = 2000;

export function formatDistance(meters) {
  if (typeof meters !== 'number' || Number.isNaN(meters)) return '';
  if (meters < 1000) return `${Math.round(meters)}m`;
  return `${(meters / 1000).toFixed(1)}km`;
}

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

function requestPosition(options) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

async function getCurrentPositionWithFallback() {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    const err = new Error('HTTPS 接続でないため現在地を取得できません。');
    err.customCode = 'INSECURE_CONTEXT';
    throw err;
  }
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    const err = new Error('このブラウザは位置情報APIに対応していません。');
    err.customCode = 'UNSUPPORTED';
    throw err;
  }

  // 1st attempt: high accuracy GPS
  try {
    const pos = await requestPosition({
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: 15000
    });
    return { pos, fallbackUsed: false };
  } catch (firstErr) {
    // Permission denied must not retry silently
    if (firstErr && firstErr.code === 1) {
      throw firstErr;
    }

    // 2nd attempt: network / cell / cached fallback
    const pos = await requestPosition({
      enableHighAccuracy: false,
      timeout: 10000,
      maximumAge: 60000
    });
    return { pos, fallbackUsed: true };
  }
}

async function fetchWithTimeout(url, init, timeoutMs) {
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timerId);
    }
  }
  return fetch(url, init);
}

async function fetchOverpass(lat, lon, sortRadiusMeters = DEFAULT_SORT_RADIUS_M) {
  const nearRadius = Math.min(NEARBY_CANDIDATE_RADIUS_M, sortRadiusMeters);
  const query = `
[out:json][timeout:8];
(
  node(around:${nearRadius},${lat},${lon})["name"]["shop"];
  way(around:${nearRadius},${lat},${lon})["name"]["shop"];
  node(around:${sortRadiusMeters},${lat},${lon})["brand"];
  way(around:${sortRadiusMeters},${lat},${lon})["brand"];
  node(around:${sortRadiusMeters},${lat},${lon})["name"]["shop"~"convenience|chemist|supermarket|drugstore|bakery"];
  way(around:${sortRadiusMeters},${lat},${lon})["name"]["shop"~"convenience|chemist|supermarket|drugstore|bakery"];
  node(around:${sortRadiusMeters},${lat},${lon})["name"]["amenity"~"cafe|fast_food|restaurant|pharmacy|bakery|ice_cream"];
  way(around:${sortRadiusMeters},${lat},${lon})["name"]["amenity"~"cafe|fast_food|restaurant|pharmacy|bakery|ice_cream"];
);
out center tags 450;
`.trim();

  let lastError = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: `data=${encodeURIComponent(query)}`
        },
        OVERPASS_TIMEOUT_MS
      );
      if (!res.ok) {
        throw new Error(`Overpass HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!Array.isArray(data?.elements)) {
        throw new Error('Overpass invalid response');
      }
      return data.elements;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('周辺検索APIエラー');
}

function mapGeoError(err) {
  if (err?.customCode === 'INSECURE_CONTEXT') {
    return {
      ok: false,
      errorCode: 'INSECURE_CONTEXT',
      errorTitle: '位置情報利用不可',
      message: 'HTTPS 接続時のみ現在地を利用できます。検索バーから店舗を選べます。'
    };
  }
  if (err?.customCode === 'UNSUPPORTED') {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED',
      errorTitle: '位置情報非対応',
      message: 'お使いのブラウザは位置情報APIに対応していません。'
    };
  }
  if (err?.code === 1) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      errorTitle: '位置情報の権限が未許可',
      message: 'ブラウザのサイト設定で位置情報を許可してから再試行してください。'
    };
  }
  if (err?.code === 3) {
    return {
      ok: false,
      errorCode: 'TIMEOUT',
      errorTitle: '測位タイムアウト',
      message: '高精度・簡易測位ともに時間切れでした。電波状況を確認して再試行してください。'
    };
  }
  if (err?.code === 2) {
    return {
      ok: false,
      errorCode: 'POSITION_UNAVAILABLE',
      errorTitle: '現在地を特定できません',
      message: '屋内や地下では測位できない場合があります。検索バーから即選択できます。'
    };
  }
  return {
    ok: false,
    errorCode: 'GEO_ERROR',
    errorTitle: '位置情報取得エラー',
    message: err?.message || '位置情報の取得に失敗しました。検索バーをご利用ください。'
  };
}

export async function findNearbyMerchants(merchants, radiusMeters = DEFAULT_SORT_RADIUS_M) {
  let pos;
  let fallbackUsed = false;
  try {
    const res = await getCurrentPositionWithFallback();
    pos = res.pos;
    fallbackUsed = res.fallbackUsed;
  } catch (err) {
    return mapGeoError(err);
  }

  const { latitude: lat, longitude: lon, accuracy } = pos.coords;
  const coords = { lat, lon, accuracy: Math.round(accuracy || 0) };

  let elements = [];
  try {
    elements = await fetchOverpass(lat, lon, radiusMeters);
  } catch {
    return {
      ok: false,
      errorCode: 'OVERPASS_ERROR',
      errorTitle: '周辺検索APIエラー',
      message: '地図APIに接続できませんでした（全3サーバー応答なし）。少し置いて再試行してください。',
      coords,
      fallbackUsed
    };
  }

  const seenCandidateKeys = new Set();
  const candidates = [];
  const merchantDistances = {};
  const genericMerchant = merchants.find((m) => m.id === 'generic_store') || merchants[merchants.length - 1];

  for (const el of elements) {
    const tags = el.tags || {};
    const poiName = tags['name:ja'] || tags.name || tags['brand:ja'] || tags.brand || '';
    if (!poiName) continue;

    const elLat = el.lat ?? el.center?.lat;
    const elLon = el.lon ?? el.center?.lon;
    if (typeof elLat !== 'number' || typeof elLon !== 'number') continue;

    const distance = haversineMeters(lat, lon, elLat, elLon);
    if (distance > radiusMeters) continue;

    const matched = matchOsmPoiToMerchant(poiName, tags, merchants);
    if (matched) {
      const prev = merchantDistances[matched.id];
      if (typeof prev !== 'number' || distance < prev) {
        merchantDistances[matched.id] = distance;
      }
    }

    // Nearby picker list focuses on close stores (<= 250m) plus matched chain stores (<= 600m)
    const candidateLimit = matched ? 600 : NEARBY_CANDIDATE_RADIUS_M;
    if (distance > candidateLimit) continue;

    const dedupeKey = matched ? `m:${matched.id}` : `p:${poiName.toLowerCase()}`;
    if (seenCandidateKeys.has(dedupeKey)) {
      const existing = candidates.find((r) => r.dedupeKey === dedupeKey);
      if (existing && distance < existing.distance) {
        existing.distance = distance;
        existing.poiName = poiName;
      }
      continue;
    }

    seenCandidateKeys.add(dedupeKey);
    candidates.push({
      dedupeKey,
      merchantId: matched ? matched.id : genericMerchant.id,
      displayName: matched ? matched.name : poiName,
      shortName: matched ? matched.short_name : poiName,
      poiName,
      distance,
      isMatchedRule: Boolean(matched)
    });
  }

  candidates.sort((a, b) => {
    if (Math.abs(a.distance - b.distance) <= 25 && a.isMatchedRule !== b.isMatchedRule) {
      return a.isMatchedRule ? -1 : 1;
    }
    return a.distance - b.distance;
  });

  return {
    ok: true,
    coords,
    fallbackUsed,
    radiusMeters,
    merchantDistances,
    candidates: candidates.slice(0, 10)
  };
}
