import { matchOsmPoiToMerchant } from './engine.js';

const PRIMARY_OVERPASS_ENDPOINT = 'https://overpass-api.de/api/interpreter';
const FALLBACK_OVERPASS_ENDPOINTS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];
const PHOTON_REVERSE_ENDPOINT = 'https://photon.komoot.io/reverse';
const NOMINATIM_REVERSE_ENDPOINT = 'https://nominatim.openstreetmap.org/reverse';

const OVERPASS_TIMEOUT_MS = 4200;
const OVERPASS_FAST_RADIUS_M = 500;
const PHOTON_TIMEOUT_MS = 5500;
const NOMINATIM_TIMEOUT_MS = 4800;
const NEARBY_UNREGISTERED_RADIUS_M = 450;
const NEARBY_EXPANDED_RADIUS_M = 800;
const DEFAULT_SORT_RADIUS_M = 1200;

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

async function getCurrentPositionWithFallback(onProgress) {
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

  onProgress?.({ step: 'locating', label: 'GPS測位中' });

  // 1st attempt: high accuracy GPS / fused location (accept recent 60s cache for instant fix)
  try {
    const pos = await requestPosition({
      enableHighAccuracy: true,
      timeout: 5500,
      maximumAge: 60000
    });
    return { pos, fallbackUsed: false };
  } catch (firstErr) {
    // Permission denied must not retry silently
    if (firstErr && firstErr.code === 1) {
      throw firstErr;
    }

    // 2nd attempt: network / cell / cached fallback
    onProgress?.({ step: 'locating_fallback', label: '簡易測位に切替中' });
    const pos = await requestPosition({
      enableHighAccuracy: false,
      timeout: 7000,
      maximumAge: 300000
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

async function queryOverpassEndpoint(endpoint, query) {
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Accept': 'application/json'
      },
      body: `data=${encodeURIComponent(query)}`
    },
    OVERPASS_TIMEOUT_MS
  );
  if (!res.ok) {
    throw new Error(`Overpass HTTP ${res.status}`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Overpass returned non-JSON response');
  }
  if (!Array.isArray(data?.elements)) {
    throw new Error('Overpass invalid response');
  }
  return data.elements;
}

async function fetchOverpassFast(lat, lon) {
  const query = `
[out:json][timeout:4];
(
  nwr(around:${OVERPASS_FAST_RADIUS_M},${lat},${lon})["shop"];
  nwr(around:${OVERPASS_FAST_RADIUS_M},${lat},${lon})["amenity"~"cafe|fast_food|restaurant|pharmacy|ice_cream|food_court|bar|pub|cinema|karaoke_box"];
);
out center tags 120;
`.trim();

  try {
    return await queryOverpassEndpoint(PRIMARY_OVERPASS_ENDPOINT, query);
  } catch {
    return Promise.any(FALLBACK_OVERPASS_ENDPOINTS.map((ep) => queryOverpassEndpoint(ep, query)));
  }
}

function convertPhotonFeaturesToElements(features) {
  const seen = new Set();
  const elements = [];
  for (const feat of features) {
    const props = feat?.properties || {};
    const coords = feat?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const name = props.name || props.street || '';
    if (!name) continue;
    const key = props.osm_id ? `${props.osm_type || 'N'}:${props.osm_id}` : `${name}:${lat.toFixed(5)}:${lon.toFixed(5)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const tags = { name };
    if (props.osm_key && props.osm_value) {
      tags[props.osm_key] = props.osm_value;
    }
    if (props.brand) {
      tags.brand = props.brand;
    }
    elements.push({ lat, lon, tags });
  }
  return elements;
}

async function fetchPhotonNearby(lat, lon) {
  const urls = [
    `${PHOTON_REVERSE_ENDPOINT}?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius=0.8&limit=25&osm_tag=shop`,
    `${PHOTON_REVERSE_ENDPOINT}?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius=0.8&limit=25&osm_tag=amenity:cafe&osm_tag=amenity:fast_food&osm_tag=amenity:restaurant&osm_tag=amenity:pharmacy&osm_tag=amenity:ice_cream&osm_tag=amenity:food_court&osm_tag=amenity:bar&osm_tag=amenity:pub&osm_tag=amenity:cinema&osm_tag=amenity:karaoke_box`
  ];

  const settled = await Promise.allSettled(
    urls.map(async (url) => {
      const res = await fetchWithTimeout(
        url,
        { headers: { Accept: 'application/json' } },
        PHOTON_TIMEOUT_MS
      );
      if (!res.ok) {
        throw new Error(`Photon HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!Array.isArray(data?.features)) {
        throw new Error('Photon invalid response');
      }
      return data.features;
    })
  );

  let anyOk = false;
  const allFeatures = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') {
      anyOk = true;
      allFeatures.push(...r.value);
    }
  }
  if (!anyOk) {
    throw new Error('Photon all endpoints failed');
  }

  return convertPhotonFeaturesToElements(allFeatures);
}

async function fetchNominatimFallback(lat, lon) {
  const url = `${NOMINATIM_REVERSE_ENDPOINT}?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=18&accept-language=ja`;
  const res = await fetchWithTimeout(
    url,
    { headers: { Accept: 'application/json' } },
    NOMINATIM_TIMEOUT_MS
  );
  if (!res.ok) {
    throw new Error(`Nominatim HTTP ${res.status}`);
  }
  const data = await res.json();
  const addr = data?.address || {};
  const areaParts = [
    addr.city || addr.town || addr.village || addr.county || '',
    addr.suburb || addr.quarter || addr.neighbourhood || ''
  ].filter(Boolean);
  const areaLabel = areaParts.join(' ');

  const elements = [];
  const poiName = data?.name || '';
  const elLat = Number(data?.lat);
  const elLon = Number(data?.lon);
  const isPoiCategory = ['shop', 'amenity', 'tourism', 'leisure'].includes(data?.category);
  if (poiName && isPoiCategory && Number.isFinite(elLat) && Number.isFinite(elLon)) {
    elements.push({
      lat: elLat,
      lon: elLon,
      tags: {
        name: poiName,
        [data.category]: data.type || 'yes'
      }
    });
  }

  return { elements, areaLabel };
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
      message: 'Chrome / 端末のサイト設定で位置情報を許可してから再試行してください。'
    };
  }
  if (err?.code === 3) {
    return {
      ok: false,
      errorCode: 'TIMEOUT',
      errorTitle: 'GPS測位タイムアウト',
      message: '高精度・簡易測位ともに時間切れでした。端末の位置情報設定・電波状況を確認して再試行してください。'
    };
  }
  if (err?.code === 2) {
    return {
      ok: false,
      errorCode: 'POSITION_UNAVAILABLE',
      errorTitle: '位置情報が取得不可',
      message: '屋内や地下・位置情報OFF状態では測位できません。検索バーから即選択できます。'
    };
  }
  return {
    ok: false,
    errorCode: 'GEO_ERROR',
    errorTitle: '位置情報取得エラー',
    message: err?.message || '位置情報の取得に失敗しました。検索バーをご利用ください。'
  };
}

function extractPoiName(tags = {}) {
  return (
    tags['name:ja'] ||
    tags.name ||
    tags['brand:ja'] ||
    tags.brand ||
    tags['official_name:ja'] ||
    tags.official_name ||
    tags['operator:ja'] ||
    tags.operator ||
    ''
  );
}

function buildCandidatesFromElements(elements, lat, lon, merchants, radiusMeters) {
  const genericMerchant = merchants.find((m) => m.id === 'generic_store') || merchants[merchants.length - 1];
  const merchantDistances = {};
  const primarySeen = new Set();
  const primaryCandidates = [];
  const expandedSeen = new Set();
  const expandedCandidates = [];
  let totalPois = 0;

  for (const el of elements) {
    const tags = el.tags || {};
    const poiName = extractPoiName(tags);
    if (!poiName) continue;

    const elLat = el.lat ?? el.center?.lat;
    const elLon = el.lon ?? el.center?.lon;
    if (typeof elLat !== 'number' || typeof elLon !== 'number') continue;

    const distance = haversineMeters(lat, lon, elLat, elLon);
    if (distance > radiusMeters) continue;

    totalPois += 1;

    const matched = matchOsmPoiToMerchant(poiName, tags, merchants);
    if (matched) {
      const prev = merchantDistances[matched.id];
      if (typeof prev !== 'number' || distance < prev) {
        merchantDistances[matched.id] = distance;
      }
    }

    const dedupeKey = matched ? `m:${matched.id}` : `p:${poiName.toLowerCase()}`;
    const entry = {
      dedupeKey,
      merchantId: matched ? matched.id : genericMerchant.id,
      displayName: matched ? matched.name : poiName,
      shortName: matched ? matched.short_name : poiName,
      poiName,
      distance,
      isMatchedRule: Boolean(matched)
    };

    const primaryLimit = matched ? NEARBY_EXPANDED_RADIUS_M : NEARBY_UNREGISTERED_RADIUS_M;
    if (distance <= primaryLimit) {
      if (primarySeen.has(dedupeKey)) {
        const existing = primaryCandidates.find((r) => r.dedupeKey === dedupeKey);
        if (existing && distance < existing.distance) {
          existing.distance = distance;
          existing.poiName = poiName;
        }
      } else {
        primarySeen.add(dedupeKey);
        primaryCandidates.push({ ...entry });
      }
    }

    if (distance <= NEARBY_EXPANDED_RADIUS_M) {
      if (expandedSeen.has(dedupeKey)) {
        const existing = expandedCandidates.find((r) => r.dedupeKey === dedupeKey);
        if (existing && distance < existing.distance) {
          existing.distance = distance;
          existing.poiName = poiName;
        }
      } else {
        expandedSeen.add(dedupeKey);
        expandedCandidates.push({ ...entry });
      }
    }
  }

  const chosen = primaryCandidates.length > 0 ? primaryCandidates : expandedCandidates;
  chosen.sort((a, b) => {
    if (Math.abs(a.distance - b.distance) <= 25 && a.isMatchedRule !== b.isMatchedRule) {
      return a.isMatchedRule ? -1 : 1;
    }
    return a.distance - b.distance;
  });

  return {
    candidates: chosen.slice(0, 12),
    merchantDistances,
    totalPois
  };
}

export async function findNearbyMerchants(merchants, radiusOrOptions = DEFAULT_SORT_RADIUS_M) {
  const options =
    typeof radiusOrOptions === 'object' && radiusOrOptions !== null
      ? radiusOrOptions
      : { radiusMeters: radiusOrOptions };
  const radiusMeters =
    typeof options.radiusMeters === 'number' && options.radiusMeters > 0
      ? options.radiusMeters
      : DEFAULT_SORT_RADIUS_M;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  let pos;
  let fallbackUsed = false;
  try {
    const res = await getCurrentPositionWithFallback(onProgress);
    pos = res.pos;
    fallbackUsed = res.fallbackUsed;
  } catch (err) {
    return mapGeoError(err);
  }

  const { latitude: lat, longitude: lon, accuracy } = pos.coords;
  const coords = { lat, lon, accuracy: Math.round(accuracy || 0) };

  // Immediately report GPS fix before waiting on map APIs
  onProgress?.({
    step: 'matching',
    label: '周辺店舗を照合中',
    coords,
    fallbackUsed
  });

  let elements = [];
  let source = 'none';
  let areaLabel = '';
  let anySucceeded = false;

  // 1) Fast lightweight Overpass query (500m, 4s timeout)
  try {
    const opElements = await fetchOverpassFast(lat, lon);
    anySucceeded = true;
    if (opElements.length > 0) {
      elements = opElements;
      source = 'overpass';
    }
  } catch {
    // Fall through to Photon
  }

  // 2) Fallback: Photon lightweight reverse POI lookup
  if (elements.length === 0) {
    onProgress?.({
      step: 'matching_fallback',
      label: '代替地図APIで周辺施設を取得中',
      coords,
      fallbackUsed
    });
    try {
      const photonElements = await fetchPhotonNearby(lat, lon);
      anySucceeded = true;
      if (photonElements.length > 0) {
        elements = photonElements;
        source = 'photon';
      }
    } catch {
      // Fall through to Nominatim
    }
  }

  // 3) Final fallback: Nominatim reverse geocode (single POI + area label)
  if (elements.length === 0) {
    try {
      const nom = await fetchNominatimFallback(lat, lon);
      anySucceeded = true;
      areaLabel = nom.areaLabel || '';
      if (nom.elements.length > 0) {
        elements = nom.elements;
        source = 'nominatim';
      }
    } catch {
      // All providers failed if !anySucceeded
    }
  }

  if (!anySucceeded) {
    return {
      ok: true,
      overpassFailed: true,
      source: 'none',
      areaLabel: '',
      coords,
      fallbackUsed,
      radiusMeters,
      merchantDistances: {},
      candidates: [],
      totalPois: 0,
      matchedRuleCount: 0
    };
  }

  const { candidates, merchantDistances, totalPois } = buildCandidatesFromElements(
    elements,
    lat,
    lon,
    merchants,
    radiusMeters
  );
  const matchedRuleCount = Object.keys(merchantDistances).length;

  return {
    ok: true,
    overpassFailed: false,
    source,
    areaLabel,
    coords,
    fallbackUsed,
    radiusMeters,
    merchantDistances,
    candidates,
    totalPois,
    matchedRuleCount
  };
}
