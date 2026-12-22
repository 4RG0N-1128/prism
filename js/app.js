import { icon } from './icons.js';
import {
  searchMerchants,
  findBestLocalMerchant,
  extractStoreNameFromShare,
  resolveMerchantRule,
  filterCampaignsForMerchant,
  buildRankedPaymentRoutes,
  splitCampaignsForTopRoute,
  normalizeText,
  formatShortDate,
  formatRate
} from './engine.js';
import {
  getAiCacheCount,
  clearAiMerchantCache,
  getCachedAiMerchant,
  searchCachedAiMerchants,
  lookupMerchantWithGemini
} from './ai-lookup.js';
import { findNearbyMerchants, formatDistance } from './geo.js';
import { buildAndroidIntentUri, handleAppLaunch, isAndroidDevice } from './launcher.js';
import { initLiquidInteractions, moveSlidingLens, pulseGlassRefraction } from './liquid.js';
import {
  STORAGE_KEYS,
  PAYMENT_PRESETS,
  POINT_PRESETS,
  loadTheme,
  saveTheme,
  applyTheme,
  loadShortcutSort,
  saveShortcutSort,
  loadGeminiApiKey,
  saveGeminiApiKey,
  hasGeminiApiKey,
  normalizeVpointDockTarget,
  loadStoreConfig,
  saveStoreConfig,
  resetStoreConfig,
  buildCustomMerchantRecord,
  buildMergedRules
} from './store.js';

const FIXED_DOCK_SLOTS = [
  { id: 'google_wallet', label: 'Wallet' },
  { id: 'paypay', label: 'PayPay' },
  { id: 'rakuten_pay', label: '楽天ペイ' },
  { id: 'dpoint', label: 'dポイント' },
  { id: 'vpoint_slot', label: 'Vポイント' },
  { id: 'ponta', label: 'Ponta' }
];

const state = {
  baseRules: null,
  rules: null,
  campaignsData: null,
  storeConfig: null,
  theme: 'dark',
  shortcutSortMode: 'custom', // custom | nearest
  merchantDistances: {}, // { [merchantId]: meters }
  activeMerchantId: null,
  activeCustomLabel: null,
  activeDistance: null,
  activeRouteIndex: 0,
  preview20th: false,
  geoStatus: 'idle', // idle | loading | ready | empty | error
  geoStep: 'idle', // idle | locating | locating_fallback | matching | done | error
  geoCoords: null,
  geoFallbackUsed: false,
  geoOverpassFailed: false,
  geoSource: 'none',
  geoAreaLabel: '',
  geoMatchedCount: 0,
  geoTotalPois: 0,
  geoErrorTitle: '',
  geoMessage: '',
  geoErrorDismissed: false,
  nearbyCandidates: [],
  nearbyOpen: false,
  searchQuery: '',
  searchOpen: false,
  searchHighlightIndex: -1,
  activeAiMerchant: null,
  aiLookupLoading: false,
  aiLookupError: '',
  otherCampaignsOpen: false,
  currentMatchedCampaigns: [],
  currentRankedRoutes: [],
  resetConfirming: false,
  toastTimer: null,
  swipeDir: null,
  lastDockActiveSlot: null,
  lastShortcutSignature: ''
};

const el = {};

function escapeHtml(value = '') {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getMerchantById(id) {
  if (state.activeAiMerchant && state.activeAiMerchant.id === id) {
    return state.activeAiMerchant;
  }
  return state.rules?.merchants?.find((m) => m.id === id) || null;
}

function getAppById(id) {
  return state.rules?.apps?.find((a) => a.id === id) || null;
}

function getVpointDockAppId() {
  return normalizeVpointDockTarget(state.storeConfig?.vpointDockTarget);
}

function getDockSlotApp(slotId) {
  const actualId = slotId === 'vpoint_slot' ? getVpointDockAppId() : slotId;
  return getAppById(actualId);
}

function formatUpdatedAt(isoStr) {
  if (!isoStr) return '';
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function rebuildRules() {
  state.rules = buildMergedRules(state.baseRules, state.storeConfig);
}

function getDisplayedShortcutIds() {
  const allOrder = state.rules?.shortcuts || [];
  const hiddenSet = new Set(state.storeConfig?.hiddenIds || []);
  const visible = allOrder.filter((id) => !hiddenSet.has(id) && getMerchantById(id));
  if (visible.length === 0 && allOrder.length > 0) {
    return [allOrder[0]];
  }

  if (state.shortcutSortMode === 'nearest' && Object.keys(state.merchantDistances).length > 0) {
    const withDist = [];
    const withoutDist = [];
    for (const id of visible) {
      const dist = state.merchantDistances[id];
      if (typeof dist === 'number') {
        withDist.push({ id, dist });
      } else {
        withoutDist.push(id);
      }
    }
    withDist.sort((a, b) => a.dist - b.dist);
    return [...withDist.map((item) => item.id), ...withoutDist];
  }

  return visible;
}

function selectMerchant(merchantId, options = {}) {
  if (options.aiMerchant) {
    state.activeAiMerchant = options.aiMerchant;
  }
  const merchant = options.aiMerchant || getMerchantById(merchantId);
  if (!merchant) return;

  const nextCustomLabel = merchant.isAiResult ? null : (options.customLabel || null);
  const changed =
    state.activeMerchantId !== merchant.id ||
    state.activeCustomLabel !== nextCustomLabel;

  state.activeMerchantId = merchant.id;
  state.activeCustomLabel = nextCustomLabel;
  if (!merchant.isAiResult && options.clearAi !== false) {
    state.activeAiMerchant = null;
  }
  if (typeof options.distance === 'number') {
    state.activeDistance = options.distance;
  } else if (typeof state.merchantDistances[merchant.id] === 'number' && !nextCustomLabel && !merchant.isAiResult) {
    state.activeDistance = state.merchantDistances[merchant.id];
  } else {
    state.activeDistance = null;
  }
  state.activeRouteIndex = 0;
  state.preview20th = false;
  state.searchOpen = false;
  state.searchQuery = '';
  state.searchHighlightIndex = -1;
  state.swipeDir = options.swipeDir || null;
  if (changed) {
    state.otherCampaignsOpen = false;
    state.aiLookupError = '';
  }

  if (options.closeNearby) {
    state.nearbyOpen = false;
  }

  if (el.searchInput) {
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
  }

  try {
    if (merchant.isAiResult) {
      localStorage.setItem(STORAGE_KEYS.lastMerchant, 'generic_store');
      localStorage.setItem(STORAGE_KEYS.lastPoiLabel, merchant.aiQuery || merchant.name);
    } else {
      localStorage.setItem(STORAGE_KEYS.lastMerchant, merchant.id);
      if (state.activeCustomLabel) {
        localStorage.setItem(STORAGE_KEYS.lastPoiLabel, state.activeCustomLabel);
      } else {
        localStorage.removeItem(STORAGE_KEYS.lastPoiLabel);
      }
    }
  } catch {
    // ignore storage errors
  }

  if (changed) {
    pulseGlassRefraction(4.5, 300);
  }
  renderAll({ animateLens: changed });
  state.swipeDir = null;
}

async function runAiLookupForStore(storeName, options = {}) {
  const cleaned = String(storeName || '').trim();
  if (!cleaned) return;

  const cached = !options.forceRefresh ? getCachedAiMerchant(cleaned) : null;
  if (cached) {
    selectMerchant(cached.id, { aiMerchant: cached, closeNearby: options.closeNearby });
    showSimpleToast(`「${cached.name}」の保存済み結果を表示（消費ゼロ）`);
    return;
  }

  const apiKey = loadGeminiApiKey();
  if (!apiKey) {
    selectMerchant('generic_store', { customLabel: cleaned, closeNearby: options.closeNearby });
    showSimpleToast('AIキー未設定のため一般ルールと確認リンクを表示しています');
    return;
  }

  state.aiLookupLoading = true;
  state.aiLookupError = '';
  state.searchOpen = false;
  state.activeMerchantId = 'generic_store';
  state.activeCustomLabel = cleaned;
  state.activeAiMerchant = null;
  state.activeRouteIndex = 0;
  if (el.searchInput) {
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
  }
  renderAll({ animateLens: false });

  try {
    const { merchant, fromCache } = await lookupMerchantWithGemini(cleaned, apiKey, {
      forceRefresh: Boolean(options.forceRefresh)
    });
    state.aiLookupLoading = false;
    state.aiLookupError = '';
    selectMerchant(merchant.id, { aiMerchant: merchant });
    showSimpleToast(
      fromCache
        ? `「${merchant.name}」のキャッシュを表示しました`
        : `「${merchant.name}」の最適決済を判定しました`
    );
  } catch (err) {
    state.aiLookupLoading = false;
    state.aiLookupError = err?.message || 'AI検索に失敗しました。少し置いて再試行してください。';
    renderAll({ animateLens: false });
  }
}

function showSimpleToast(message) {
  clearTimeout(state.toastTimer);
  el.toast.innerHTML = `
    <div class="toast-body">
      <div class="toast-icon">${icon('check', 'icon-sm')}</div>
      <div class="toast-copy">
        <p class="toast-title">${escapeHtml(message)}</p>
      </div>
    </div>
  `;
  el.toast.classList.add('is-visible');
  state.toastTimer = setTimeout(() => {
    el.toast.classList.remove('is-visible');
  }, 2400);
}

function showLaunchToast(app, customFallbackUrl = '') {
  clearTimeout(state.toastTimer);
  const intentUri = buildAndroidIntentUri(app);
  const openUrl = customFallbackUrl || app.fallback_url || '#';
  el.toast.innerHTML = `
    <div class="toast-body">
      <div class="toast-icon">${icon(app.icon || 'smartphone')}</div>
      <div class="toast-copy">
        <p class="toast-title">Android 実機では「${escapeHtml(app.name)}」を直起動</p>
        <p class="toast-meta">package: <code>${escapeHtml(app.package)}</code></p>
      </div>
      <a class="toast-action" data-liquid="pill" href="${escapeHtml(openUrl)}" target="_blank" rel="noopener" aria-label="公式サイトを開く">
        <span>Web</span>
        ${icon('externalLink', 'icon-xs')}
      </a>
    </div>
    <div class="toast-sub">
      <span>Intent直起動（Playストア誘導なし / ${isAndroidDevice() ? 'Android' : 'PC確認用'}）</span>
      <button type="button" class="toast-copy-btn" data-liquid="pill" data-intent="${escapeHtml(intentUri)}">URI コピー</button>
    </div>
  `;
  el.toast.classList.add('is-visible');

  const copyBtn = el.toast.querySelector('.toast-copy-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copyBtn.dataset.intent);
        copyBtn.textContent = 'コピー済み';
      } catch {
        copyBtn.textContent = 'コピー不可';
      }
    });
  }

  state.toastTimer = setTimeout(() => {
    el.toast.classList.remove('is-visible');
  }, 4200);
}

function renderLocationPill() {
  const merchant = getMerchantById(state.activeMerchantId);
  const label = state.activeCustomLabel || merchant?.short_name || '店舗を選択';
  const dist =
    typeof state.activeDistance === 'number'
      ? state.activeDistance
      : merchant && !state.activeCustomLabel
      ? state.merchantDistances[merchant.id]
      : null;

  let dotClass = 'status-dot';
  let metaText = '現在地';
  if (state.geoStatus === 'loading') {
    dotClass += ' is-loading';
    if (state.geoStep === 'matching') {
      metaText = '照合中';
    } else if (state.geoStep === 'locating_fallback') {
      metaText = '簡易測位';
    } else {
      metaText = '測位中';
    }
  } else if (state.geoStatus === 'ready') {
    dotClass += ' is-ready';
    metaText = typeof dist === 'number' ? formatDistance(dist) : `${state.nearbyCandidates.length}件`;
  } else if (state.geoStatus === 'empty') {
    dotClass += ' is-ready';
    metaText = state.geoOverpassFailed ? '測位済' : '周辺なし';
  } else if (state.geoStatus === 'error') {
    dotClass += ' is-error';
    metaText = '再試行';
  }

  el.locationPill.innerHTML = `
    <span class="${dotClass}"></span>
    ${icon(state.geoStatus === 'loading' ? 'crosshair' : 'mapPin', 'icon-xs pill-icon')}
    <span class="pill-name">${escapeHtml(label)}</span>
    <span class="pill-meta">${escapeHtml(metaText)}</span>
  `;
  el.locationPill.setAttribute('aria-expanded', String(state.nearbyOpen));
}

function renderGeoErrorBar() {
  if (state.geoStatus !== 'error' || state.geoErrorDismissed || state.nearbyOpen) {
    el.geoErrorBar.hidden = true;
    return;
  }
  el.geoErrorBar.hidden = false;
  el.geoErrorBar.innerHTML = `
    <div class="geo-status-copy">
      ${icon('alertCircle', 'icon-xs')}
      <div class="geo-status-text">
        <span class="geo-status-title">${escapeHtml(state.geoErrorTitle || '現在地を取得できません')}</span>
        <span class="geo-status-detail">${escapeHtml(state.geoMessage)}</span>
      </div>
    </div>
    <div class="geo-status-actions">
      <button type="button" class="text-btn" data-liquid="pill" id="geoBarRetryBtn">再試行</button>
      <button type="button" class="mini-icon-btn" id="geoBarCloseBtn" aria-label="閉じる">${icon('x', 'icon-xs')}</button>
    </div>
  `;
  el.geoErrorBar.querySelector('#geoBarRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
  el.geoErrorBar.querySelector('#geoBarCloseBtn')?.addEventListener('click', () => {
    state.geoErrorDismissed = true;
    renderGeoErrorBar();
  });
}

function buildGoogleMapsNearbyUrl(coords = state.geoCoords) {
  if (coords && typeof coords.lat === 'number' && typeof coords.lon === 'number') {
    return `https://www.google.com/maps/@${coords.lat.toFixed(6)},${coords.lon.toFixed(6)},17z`;
  }
  return 'https://www.google.com/maps/';
}

function syncMapPickHref() {
  if (el.mapPickBtn) {
    el.mapPickBtn.href = buildGoogleMapsNearbyUrl(state.geoCoords);
  }
}

function buildNearbyMapFooterHtml(soft = false) {
  const mapsUrl = buildGoogleMapsNearbyUrl(state.geoCoords);
  return `
    <div class="nearby-map-footer">
      <a class="nearby-map-btn ${soft ? 'is-soft' : ''}" data-liquid="pill" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener">
        ${icon('mapPin', 'icon-xs')}
        <span>Google マップで周辺のお店を探す</span>
        ${icon('externalLink', 'icon-2xs')}
      </a>
      <p class="nearby-map-hint">マップでお店を開き「共有 → Prism」で判定</p>
    </div>
  `;
}

function renderNearbyPanel() {
  if (!state.nearbyOpen) {
    el.nearbyPanel.hidden = true;
    return;
  }

  el.nearbyPanel.hidden = false;
  const accText = state.geoCoords ? `±${state.geoCoords.accuracy}m` : '';
  const areaPrefix = state.geoAreaLabel ? `${state.geoAreaLabel} · ` : '';
  const coordCaption = state.geoCoords
    ? `現在地取得済み（${areaPrefix}${accText}${state.geoFallbackUsed ? ' · 簡易測位' : ''}）`
    : '';

  if (state.geoStatus === 'loading') {
    const isMatching = state.geoStep === 'matching' || state.geoStep === 'matching_fallback';
    const step1State = isMatching ? 'is-done' : 'is-active';
    const step2State = isMatching ? 'is-done' : 'is-pending';
    const step3State = isMatching ? 'is-active' : 'is-pending';
    const descText =
      state.geoStep === 'matching_fallback'
        ? `${coordCaption} · 代替地図APIで周辺施設を検索しています...`
        : state.geoStep === 'matching'
        ? `${coordCaption} · 周辺の店舗を照合しています...`
        : state.geoStep === 'locating_fallback'
        ? '高精度GPSが応答待ちのため、ネットワーク簡易測位に切り替えています。'
        : 'GPS / 端末の測位情報を取得しています（直近のキャッシュも活用）。';

    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">${isMatching ? '周辺店舗を照合中' : '現在地を測位中'}</span>
      </div>
      <div class="geo-steps-row" aria-label="測位ステップ">
        <span class="geo-step-chip ${step1State}">1. GPS測位</span>
        <span class="geo-step-chip ${step2State}">2. 座標取得</span>
        <span class="geo-step-chip ${step3State}">3. 店舗照合</span>
      </div>
      <p class="nearby-message">${escapeHtml(descText)}</p>
    `;
    return;
  }

  if (state.geoStatus === 'error') {
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">${escapeHtml(state.geoErrorTitle || '現在地を取得できませんでした')}</span>
        <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
          ${icon('refresh', 'icon-xs')}
          <span>再試行</span>
        </button>
      </div>
      <p class="nearby-message">${escapeHtml(state.geoMessage)}</p>
      ${buildNearbyMapFooterHtml(true)}
    `;
    el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
    return;
  }

  if (state.geoOverpassFailed) {
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">現在地取得済み（地図API応答待ち）</span>
        <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
          ${icon('refresh', 'icon-xs')}
          <span>再照合</span>
        </button>
      </div>
      <p class="nearby-message">${escapeHtml(coordCaption)}。周辺の地図APIが一時的に混み合っています。下のボタンから Google マップで現在地周辺のお店を開き、「共有 → Prism」で即判定できます。</p>
      ${buildNearbyMapFooterHtml(false)}
    `;
    el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
    return;
  }

  if (state.nearbyCandidates.length === 0) {
    const matchedCount = Object.keys(state.merchantDistances).length;
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">${matchedCount > 0 ? `半径1.2km以内に登録店 ${matchedCount}件` : '現在地取得済み（近傍に候補なし）'}</span>
        <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
          ${icon('refresh', 'icon-xs')}
          <span>更新</span>
        </button>
      </div>
      <p class="nearby-message">${escapeHtml(coordCaption)}${matchedCount > 0 ? ' · 上の店舗チップは現在地に近い順に並び替え済みです。' : ' · 近傍の地図登録店舗が見つかりませんでした。Google マップからお店を選ぶか検索バーをご利用ください。'}</p>
      ${buildNearbyMapFooterHtml(false)}
    `;
    el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
    return;
  }

  const sourceHint =
    state.geoSource === 'photon'
      ? ' · 周辺POIから取得'
      : state.geoSource === 'nominatim'
      ? ' · 最寄り施設から取得'
      : '';
  const subMeta =
    state.geoMatchedCount === 0
      ? `${coordCaption}${sourceHint} · 周辺は未登録店のみ（選択して確認／AI調査可）`
      : `${coordCaption}${sourceHint} · 登録チェーン ${state.geoMatchedCount}店を測位`;

  el.nearbyPanel.innerHTML = `
    <div class="nearby-header">
      <div class="nearby-title-stack">
        <span class="nearby-title">近くの店舗候補（${state.nearbyCandidates.length}件）</span>
        <span class="nearby-submeta">${escapeHtml(subMeta)}</span>
      </div>
      <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
        ${icon('refresh', 'icon-xs')}
        <span>更新</span>
      </button>
    </div>
    <div class="nearby-list">
      ${state.nearbyCandidates
        .map(
          (c, idx) => `
          <button type="button" class="nearby-item ${c.merchantId === state.activeMerchantId && (!c.isMatchedRule ? c.displayName === state.activeCustomLabel : !state.activeCustomLabel) ? 'is-active' : ''}" data-idx="${idx}">
            <span class="nearby-item-main">
              <span class="nearby-item-name">${escapeHtml(c.displayName)}</span>
              <span class="nearby-item-tag">${c.isMatchedRule ? 'ルール対応' : '未登録・一般'}</span>
            </span>
            <span class="nearby-item-dist">${escapeHtml(formatDistance(c.distance))}</span>
          </button>
        `
        )
        .join('')}
    </div>
    ${buildNearbyMapFooterHtml(true)}
  `;

  el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
  el.nearbyPanel.querySelectorAll('.nearby-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const candidate = state.nearbyCandidates[Number(btn.dataset.idx)];
      if (!candidate) return;
      selectMerchant(candidate.merchantId, {
        customLabel: candidate.isMatchedRule ? null : candidate.displayName,
        distance: candidate.distance,
        closeNearby: true
      });
    });
  });
}

function renderShortcutsBar() {
  const distCount = Object.keys(state.merchantDistances).length;
  const isNearest = state.shortcutSortMode === 'nearest';

  el.shortcutsMeta.textContent =
    isNearest && distCount > 0
      ? `近い順（半径1.2km内 ${distCount}店を測位）`
      : isNearest
      ? '近い順（タップで測位）'
      : 'よく行くお店（マイ順）';

  el.sortToggleBtn.innerHTML = `
    ${icon(isNearest ? 'navigation' : 'listFilter', 'icon-2xs')}
    <span>${isNearest ? '近い順' : 'マイ順'}</span>
  `;
}

function syncShortcuts(animate = false) {
  renderShortcutsBar();
  const ids = getDisplayedShortcutIds();
  const signature = ids.map((id) => `${id}:${state.merchantDistances[id] ?? ''}`).join('|');

  if (signature !== state.lastShortcutSignature) {
    el.shortcuts.innerHTML = ids
      .map((id) => {
        const m = getMerchantById(id);
        if (!m) return '';
        const dist = state.merchantDistances[id];
        const distBadge = typeof dist === 'number' ? `<span class="shortcut-dist">${escapeHtml(formatDistance(dist))}</span>` : '';
        return `
          <button type="button" class="shortcut-pill" data-liquid="pill" data-id="${escapeHtml(m.id)}">
            <span>${escapeHtml(m.short_name)}</span>
            ${distBadge}
          </button>
        `;
      })
      .join('');

    el.shortcuts.querySelectorAll('.shortcut-pill').forEach((btn) => {
      btn.addEventListener('click', () => selectMerchant(btn.dataset.id));
    });
    state.lastShortcutSignature = signature;
  }

  let activeBtn = null;
  el.shortcuts.querySelectorAll('.shortcut-pill').forEach((btn) => {
    const isActive = btn.dataset.id === state.activeMerchantId && !state.activeCustomLabel;
    btn.classList.toggle('is-active', isActive);
    if (isActive) activeBtn = btn;
  });

  moveSlidingLens(el.shortcutLens, activeBtn, { animate, stretch: animate });

  if (activeBtn && el.shortcutsScroll) {
    const targetLeft = activeBtn.offsetLeft - (el.shortcutsScroll.clientWidth - activeBtn.offsetWidth) / 2;
    el.shortcutsScroll.scrollTo({ left: Math.max(0, targetLeft), behavior: animate ? 'smooth' : 'auto' });
  }
}

function getCombinedSearchResults(query) {
  const localResults = searchMerchants(state.rules, query);
  const raw = String(query || '').trim();
  if (!raw) return localResults;

  const aiResults = searchCachedAiMerchants(raw);
  const seenIds = new Set(localResults.map((m) => m.id));
  const merged = [...localResults];
  for (const ai of aiResults) {
    if (!seenIds.has(ai.id)) {
      merged.push(ai);
      seenIds.add(ai.id);
    }
  }
  return merged.slice(0, 12);
}

function renderSearchDropdown() {
  if (!state.searchOpen) {
    el.searchDropdown.hidden = true;
    return;
  }

  const rawQuery = state.searchQuery.trim();
  const normQuery = normalizeText(rawQuery);
  const results = getCombinedSearchResults(rawQuery);
  const bestLocal = rawQuery ? findBestLocalMerchant(state.rules, rawQuery) : null;
  const hasStrongMatch = Boolean(bestLocal) || (
    Boolean(normQuery) &&
    results.some((m) => {
      const targets = [m.name, m.short_name, ...(m.keywords || []), ...(m.aliases || [])].map(normalizeText);
      return targets.includes(normQuery);
    })
  );
  const canOfferLookup = rawQuery.length >= 2 && !hasStrongMatch;
  const apiReady = hasGeminiApiKey();

  el.searchDropdown.hidden = false;

  const optionsHtml = results
    .map((m, idx) => {
      const isHigh = Number(m.default_rule?.headline_rate || 0) >= 8;
      const aiBadge = m.isAiResult ? '<span class="search-option-tag">AI調査済</span>' : '';
      return `
        <button type="button" class="search-option ${idx === state.searchHighlightIndex ? 'is-highlighted' : ''}" data-id="${escapeHtml(m.id)}" data-is-ai="${m.isAiResult ? '1' : '0'}" role="option">
          <div class="search-option-left">
            <span class="search-option-name-row">
              <span class="search-option-name">${escapeHtml(m.name)}</span>
              ${aiBadge}
            </span>
            <span class="search-option-cat">${escapeHtml(m.category)}</span>
          </div>
          <span class="search-option-rate ${isHigh ? 'is-high' : ''}">${escapeHtml(m.default_rule?.headline_rate || '1.0')}%</span>
        </button>
      `;
    })
    .join('');

  const lookupActionsHtml = canOfferLookup
    ? `
      <div class="search-extra-actions ${results.length === 0 ? 'is-standalone' : ''}">
        ${results.length === 0 ? `<p class="search-empty-note">「${escapeHtml(rawQuery)}」はローカル辞書に未登録です</p>` : ''}
        <button type="button" class="search-ai-btn" data-liquid="pill" id="searchAiLookupBtn">
          <span class="search-ai-btn-main">
            ${icon('sparkles', 'icon-xs')}
            <span>「${escapeHtml(rawQuery)}」の最適決済を調べる</span>
          </span>
          <span class="search-ai-btn-meta">${apiReady ? 'AI検索' : '確認リンク'}</span>
        </button>
        <button type="button" class="search-fallback-btn" data-liquid="pill" id="searchUseGenericBtn">
          <span>「${escapeHtml(rawQuery)}」を個人店・一般ルールで表示</span>
          ${icon('chevronRight', 'icon-xs')}
        </button>
      </div>
    `
    : '';

  if (results.length === 0 && !lookupActionsHtml) {
    el.searchDropdown.innerHTML = `
      <div class="search-empty">
        <p>「${escapeHtml(rawQuery)}」に一致する店舗がありません</p>
        <button type="button" class="search-fallback-btn" data-liquid="pill" id="searchUseGenericBtn">
          <span>「${escapeHtml(rawQuery)}」を個人店・一般ルールで表示</span>
          ${icon('chevronRight', 'icon-xs')}
        </button>
      </div>
    `;
  } else {
    el.searchDropdown.innerHTML = `${optionsHtml}${lookupActionsHtml}`;
  }

  el.searchDropdown.querySelectorAll('.search-option').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.id;
      if (btn.dataset.isAi === '1') {
        const aiObj = results.find((m) => m.id === targetId);
        if (aiObj) {
          selectMerchant(aiObj.id, { aiMerchant: aiObj });
          return;
        }
      }
      if (targetId === 'generic_store' && rawQuery) {
        selectMerchant('generic_store', { customLabel: rawQuery });
        return;
      }
      selectMerchant(targetId);
    });
  });

  el.searchDropdown.querySelector('#searchAiLookupBtn')?.addEventListener('mousedown', (e) => e.preventDefault());
  el.searchDropdown.querySelector('#searchAiLookupBtn')?.addEventListener('click', () => {
    runAiLookupForStore(rawQuery);
  });

  el.searchDropdown.querySelector('#searchUseGenericBtn')?.addEventListener('mousedown', (e) => e.preventDefault());
  el.searchDropdown.querySelector('#searchUseGenericBtn')?.addEventListener('click', () => {
    selectMerchant('generic_store', { customLabel: rawQuery });
  });
}

function getHeroStatusPillText(merchant, rule, activeRoute) {
  if (rule.isSpecialActive) {
    return rule.isActual20thToday ? '毎月20日 特例' : '20日プレビュー';
  }
  if (merchant.isAiResult) {
    return 'AI調査済';
  }
  if (activeRoute && activeRoute.rank === 1 && activeRoute.bonusRate > 0) {
    return 'クーポン上乗せ中';
  }
  const badge = merchant.badge || '';
  if (badge.includes('対象外')) return 'Olive 対象外';
  if (merchant.isCustom) return 'マイ店舗';
  return '';
}

function buildHeroAiLookupBar(merchant, displayName) {
  const isUnregistered = merchant.id === 'generic_store' && Boolean(state.activeCustomLabel);
  if (!isUnregistered && !merchant.isAiResult) return '';

  const targetName = merchant.isAiResult ? (merchant.aiQuery || merchant.name) : displayName;
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(targetName)}`;
  const webUrl = `https://www.google.com/search?q=${encodeURIComponent(`${targetName} 支払い方法 キャッシュレス ポイント`)}`;
  const apiReady = hasGeminiApiKey();

  if (state.aiLookupLoading) {
    return `
      <div class="hero-ai-bar">
        <div class="hero-ai-status">
          ${icon('sparkles', 'icon-xs')}
          <span>「${escapeHtml(targetName)}」の対応決済・ポイントをAI調査中...</span>
        </div>
      </div>
    `;
  }

  if (merchant.isAiResult) {
    return `
      <div class="hero-ai-bar">
        <div class="hero-ai-actions">
          <button type="button" class="action-chip" data-liquid="pill" id="heroSaveAiAsCustomBtn">
            ${icon('plus', 'icon-xs')}
            <span>マイ店舗に保存</span>
          </button>
          <button type="button" class="action-chip" data-liquid="pill" id="heroAiRecheckBtn">
            ${icon('refresh', 'icon-xs')}
            <span>再調査</span>
          </button>
          <a class="action-chip" data-liquid="pill" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener">
            ${icon('mapPin', 'icon-xs')}
            <span>マップ</span>
          </a>
        </div>
      </div>
    `;
  }

  // Unregistered store with custom label
  if (apiReady) {
    return `
      <div class="hero-ai-bar">
        ${state.aiLookupError ? `<p class="hero-ai-error">${escapeHtml(state.aiLookupError)}</p>` : ''}
        <div class="hero-ai-actions">
          <button type="button" class="action-chip is-primary" data-liquid="pill" id="heroAiLookupBtn">
            ${icon('sparkles', 'icon-xs')}
            <span>この店の最適決済をAIで調べる</span>
          </button>
          <a class="action-chip" data-liquid="pill" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener">
            ${icon('mapPin', 'icon-xs')}
            <span>マップ</span>
          </a>
          <a class="action-chip" data-liquid="pill" href="${escapeHtml(webUrl)}" target="_blank" rel="noopener">
            ${icon('externalLink', 'icon-xs')}
            <span>Web検索</span>
          </a>
        </div>
      </div>
    `;
  }

  return `
    <div class="hero-ai-bar">
      <div class="hero-ai-note">一般ルールを表示中です（APIキー未設定でもそのまま使えます）。</div>
      <div class="hero-ai-actions">
        <a class="action-chip" data-liquid="pill" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener">
          ${icon('mapPin', 'icon-xs')}
          <span>Google マップ</span>
        </a>
        <a class="action-chip" data-liquid="pill" href="${escapeHtml(webUrl)}" target="_blank" rel="noopener">
          ${icon('externalLink', 'icon-xs')}
          <span>支払い方法を検索</span>
        </a>
        <button type="button" class="action-chip" data-liquid="pill" id="heroOpenAiSettingsBtn">
          ${icon('settings', 'icon-xs')}
          <span>AIキー設定</span>
        </button>
      </div>
    </div>
  `;
}

function buildStepCouponActionsHtml(activeRoute) {
  const camp = activeRoute?.linkedCampaign;
  if (!camp) return '';

  const launchApp = camp.launch_app_id ? getAppById(camp.launch_app_id) : null;
  const parts = [];

  if (launchApp) {
    parts.push(`
      <a
        class="action-chip is-primary"
        data-liquid="pill"
        data-inline-camp-app="${escapeHtml(launchApp.id)}"
        data-fallback-url="${escapeHtml(camp.url || '')}"
        href="${escapeHtml(buildAndroidIntentUri(launchApp))}"
      >
        ${icon('smartphone', 'icon-xs')}
        <span>${escapeHtml(camp.action_label || `${launchApp.short_name}で開く`)}</span>
      </a>
    `);
  } else if (camp.url) {
    parts.push(`
      <a class="action-chip is-primary" data-liquid="pill" href="${escapeHtml(camp.url)}" target="_blank" rel="noopener">
        <span>${escapeHtml(camp.url_type === 'direct' ? 'エントリーページ' : '公式一覧へ')}</span>
        ${icon('externalLink', 'icon-xs')}
      </a>
    `);
  }

  parts.push(`
    <button type="button" class="action-chip" data-liquid="pill" id="openLinkedCampaignBtn">
      ${icon('tag', 'icon-xs')}
      <span>${escapeHtml(activeRoute.entryLabel || '条件・詳細')}</span>
    </button>
  `);

  return `<div class="step-coupon-actions">${parts.join('')}</div>`;
}

function renderHero(merchant, rule, routes) {
  const displayName = state.activeCustomLabel || merchant.name;
  const safeIdx = Math.min(state.activeRouteIndex, Math.max(0, routes.length - 1));
  state.activeRouteIndex = safeIdx;
  const activeRoute = routes[safeIdx] || routes[0];
  const statusPill = getHeroStatusPillText(merchant, rule, activeRoute);
  const dist =
    typeof state.activeDistance === 'number'
      ? state.activeDistance
      : !state.activeCustomLabel
      ? state.merchantDistances[merchant.id]
      : null;

  const rankBarHtml =
    routes.length > 1
      ? `
        <div class="route-rank-bar" role="tablist" aria-label="お得な支払い方法ランキング">
          ${routes
            .map(
              (r, idx) => `
              <button
                type="button"
                role="tab"
                aria-selected="${idx === safeIdx}"
                class="route-rank-tab ${idx === safeIdx ? 'is-active' : ''}"
                data-route-idx="${idx}"
              >
                <span class="route-rank-top">
                  <span class="route-rank-num">${r.rank}位</span>
                  <span class="route-rank-rate">${escapeHtml(formatRate(r.effectiveRate))}${escapeHtml(r.rateUnit || '%')}</span>
                </span>
                <span class="route-rank-name">${escapeHtml(r.shortTitle)}</span>
              </button>
            `
            )
            .join('')}
        </div>
      `
      : '';

  const specialBanner = rule.hasSpecialPreview
    ? `
      <div class="special-toggle-row ${rule.isSpecialActive ? 'is-on' : ''}">
        <div class="special-toggle-text">
          ${icon('calendar', 'icon-xs')}
          <span>${rule.isSpecialActive
            ? (rule.isActual20thToday ? '毎月20日・ウエル活特例を適用中' : '毎月20日・ウエル活特例を表示中')
            : '毎月20日は Vポイント交換で実質 33.3% オフ'}</span>
        </div>
        <button type="button" class="toggle-chip" data-liquid="pill" id="toggle20thBtn" ${rule.isActual20thToday ? 'disabled' : ''}>
          ${rule.isActual20thToday ? '適用中' : (state.preview20th ? '通常日' : '20日を確認')}
        </button>
      </div>
    `
    : '';

  const noteHtml = activeRoute?.caution
    ? `
      <div class="step-note">
        ${icon('alertCircle', 'icon-xs')}
        <span>${escapeHtml(activeRoute.caution)}</span>
      </div>
    `
    : '';

  const couponActionsHtml = buildStepCouponActionsHtml(activeRoute);

  const altHtml = activeRoute?.altNote
    ? `
      <div class="hero-footnote">
        ${icon('shieldCheck', 'icon-xs')}
        <span>${escapeHtml(activeRoute.altNote)}</span>
      </div>
    `
    : '';

  const aiBarHtml = buildHeroAiLookupBar(merchant, displayName);

  const swipeCls = state.swipeDir === 'next' ? 'is-swipe-next' : state.swipeDir === 'prev' ? 'is-swipe-prev' : '';
  if (swipeCls) {
    el.heroCard.classList.remove('is-swipe-next', 'is-swipe-prev');
    void el.heroCard.offsetWidth;
    el.heroCard.classList.add(swipeCls);
  }

  el.heroCard.innerHTML = `
    <span class="glass-refract-rim" aria-hidden="true"></span>

    <div class="hero-header">
      <div class="hero-store-meta">
        <div class="hero-store-row">
          <h1 class="hero-store-name">${escapeHtml(displayName)}</h1>
          ${typeof dist === 'number' ? `<span class="hero-distance">${escapeHtml(formatDistance(dist))}</span>` : ''}
        </div>
        <p class="hero-category">${escapeHtml(merchant.category)}</p>
      </div>
      ${statusPill ? `<span class="hero-status-pill">${escapeHtml(statusPill)}</span>` : ''}
    </div>

    <div class="hero-rate-row">
      <div class="hero-rate-value">
        <span class="rate-number">${escapeHtml(formatRate(activeRoute.effectiveRate))}</span><span class="rate-unit">${escapeHtml(activeRoute.rateUnit || '%')}</span>
      </div>
      <div class="hero-rate-meta">
        <span class="rate-label">${escapeHtml(activeRoute.rank === 1 ? '実質お得 1位' : `代替ルート ${activeRoute.rank}位`)}</span>
        <span class="rate-breakdown">${escapeHtml(activeRoute.rateBreakdown || '')}</span>
      </div>
    </div>

    ${rankBarHtml}
    ${specialBanner}

    <div class="hero-step-list">
      <div class="hero-step ${activeRoute.step1Optional ? 'is-optional' : ''}">
        <div class="step-meta">
          <span class="step-num">01</span>
          <span class="step-role">提示</span>
        </div>
        <div class="step-body">
          <p class="step-title">${escapeHtml(activeRoute.step1Title)}</p>
          <p class="step-detail">${escapeHtml(activeRoute.step1Detail)}</p>
        </div>
      </div>

      <div class="hero-step is-primary">
        <div class="step-meta">
          <span class="step-num">02</span>
          <span class="step-role">決済</span>
        </div>
        <div class="step-body">
          <p class="step-title">${escapeHtml(activeRoute.step2Title)}</p>
          <p class="step-detail">${escapeHtml(activeRoute.step2Detail)}</p>
          ${noteHtml}
          ${couponActionsHtml}
        </div>
      </div>
    </div>

    ${altHtml}
    ${aiBarHtml}
  `;

  el.heroCard.querySelector('#toggle20thBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.preview20th = !state.preview20th;
    state.activeRouteIndex = 0;
    pulseGlassRefraction(4.6, 300);
    renderAll({ animateLens: false });
  });

  el.heroCard.querySelectorAll('.route-rank-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.routeIdx);
      if (idx === state.activeRouteIndex) return;
      state.activeRouteIndex = idx;
      pulseGlassRefraction(3.8, 240);
      renderAll({ animateLens: false });
    });
  });

  el.heroCard.querySelectorAll('[data-inline-camp-app]').forEach((link) => {
    const app = getAppById(link.dataset.inlineCampApp);
    if (!app) return;
    const fb = link.dataset.fallbackUrl || '';
    link.addEventListener('click', (e) => handleAppLaunch(e, app, showLaunchToast, fb));
  });

  el.heroCard.querySelector('#openLinkedCampaignBtn')?.addEventListener('click', () => {
    if (activeRoute?.linkedCampaign) {
      openFocusModal(activeRoute.linkedCampaign);
    }
  });

  el.heroCard.querySelector('#heroAiLookupBtn')?.addEventListener('click', () => {
    runAiLookupForStore(displayName);
  });

  el.heroCard.querySelector('#heroAiRecheckBtn')?.addEventListener('click', () => {
    runAiLookupForStore(merchant.aiQuery || merchant.name, { forceRefresh: true });
  });

  el.heroCard.querySelector('#heroOpenAiSettingsBtn')?.addEventListener('click', () => {
    openSettingsModal();
  });

  el.heroCard.querySelector('#heroSaveAiAsCustomBtn')?.addEventListener('click', () => {
    if (!merchant.isAiResult) return;
    const methods = merchant.default_rule?.payment_methods || [];
    const paymentKey = methods.includes('olive_credit')
      ? 'olive_credit'
      : methods.includes('rakuten_pay')
      ? 'rakuten_pay'
      : methods.includes('paypay')
      ? 'paypay'
      : 'rakuten_card';
    const pointKey = methods.includes('dpoint')
      ? 'dpoint'
      : methods.includes('ponta')
      ? 'ponta'
      : methods.includes('rakuten_point')
      ? 'rakuten_point'
      : methods.includes('vpoint') && paymentKey !== 'olive_credit'
      ? 'vpoint'
      : 'none';
    const record = buildCustomMerchantRecord({
      name: merchant.name,
      shortName: merchant.short_name,
      category: merchant.category,
      paymentKey,
      pointKey,
      pointRate: 0.5,
      rate: merchant.default_rule?.headline_rate || '1.0',
      memo: merchant.default_rule?.step2_detail || ''
    });
    state.storeConfig.customMerchants = [...(state.storeConfig.customMerchants || []), record];
    state.storeConfig.shortcutOrder = [record.id, ...(state.rules.shortcuts || [])];
    saveStoreConfig(state.storeConfig);
    rebuildRules();
    selectMerchant(record.id);
    showSimpleToast(`「${record.name}」をマイ店舗に保存しました`);
  });
}

function getPeriodText(item) {
  const hasStart = Boolean(item.start_date);
  const hasEnd = Boolean(item.end_date);
  if (hasStart && hasEnd) return `${formatShortDate(item.start_date)} – ${formatShortDate(item.end_date)}`;
  if (hasEnd) return `〜 ${formatShortDate(item.end_date)}`;
  if (hasStart) return `${formatShortDate(item.start_date)} 〜`;
  return '開催中・常設';
}

function getRemainingText(item) {
  if (typeof item.daysRemaining !== 'number') return '';
  return item.daysRemaining === 0 ? '本日終了' : `あと${item.daysRemaining}日`;
}

function buildFeaturedCampaignCardHtml(item, idx, linkLabel) {
  const periodText = getPeriodText(item);
  const remainingText = getRemainingText(item);
  const launchApp = item.launch_app_id ? getAppById(item.launch_app_id) : null;
  const isDirectLink = item.url_type === 'direct';
  const urlBtnLabel = isDirectLink ? 'エントリー・詳細' : '公式ページ';

  const primaryBtnHtml = launchApp
    ? `
      <a
        class="featured-cta-btn"
        data-liquid="pill"
        data-stop-focus="true"
        data-campaign-app-id="${escapeHtml(launchApp.id)}"
        data-fallback-url="${escapeHtml(item.url)}"
        href="${escapeHtml(buildAndroidIntentUri(launchApp))}"
      >
        ${icon('smartphone', 'icon-xs')}
        <span>${escapeHtml(item.action_label || `${launchApp.short_name}で開く`)}</span>
      </a>
    `
    : `
      <a
        class="featured-cta-btn"
        data-liquid="pill"
        data-stop-focus="true"
        href="${escapeHtml(item.url)}"
        target="_blank"
        rel="noopener"
      >
        <span>${escapeHtml(urlBtnLabel)}</span>
        ${icon('externalLink', 'icon-xs')}
      </a>
    `;

  const secondaryBtnHtml = launchApp
    ? `
      <a class="campaign-link is-secondary" data-liquid="pill" data-stop-focus="true" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">
        <span>${escapeHtml(isDirectLink ? '個別ページ' : '公式一覧')}</span>
        ${icon('externalLink', 'icon-2xs')}
      </a>
    `
    : `
      <button type="button" class="campaign-link is-secondary" data-liquid="pill" data-focus-idx="${idx}">
        <span>手順・条件</span>
      </button>
    `;

  return `
    <article class="campaign-card is-featured liquid-glass" data-liquid="card" data-focus-idx="${idx}">
      <span class="glass-refract-rim" aria-hidden="true"></span>
      <div class="featured-top-row">
        <div class="campaign-labels">
          <span class="featured-pill">最適ルート連動</span>
          <span class="featured-pill is-soft">イチオシ</span>
          <span class="glass-tag">${escapeHtml(item.source_label)}</span>
        </div>
        <span class="featured-benefit-badge">${escapeHtml(item.benefit_summary)}</span>
      </div>

      ${linkLabel ? `<p class="featured-link-meta">${escapeHtml(linkLabel)} · ${escapeHtml(item.entry_label || (item.requires_entry ? '要エントリー' : 'エントリー不要'))}</p>` : ''}

      <h3 class="campaign-title is-featured-title">${escapeHtml(item.title)}</h3>
      <p class="campaign-desc">${escapeHtml(item.description)}</p>

      <div class="campaign-footer is-featured-footer">
        <div class="campaign-period">
          ${icon('calendar', 'icon-2xs')}
          <span>${escapeHtml(periodText)}</span>
          ${remainingText ? `<span class="period-left">${escapeHtml(remainingText)}</span>` : ''}
        </div>
        <div class="campaign-actions">
          ${primaryBtnHtml}
          ${secondaryBtnHtml}
        </div>
      </div>
    </article>
  `;
}

function buildCompactCampaignRowHtml(item, idx) {
  const launchApp = item.launch_app_id ? getAppById(item.launch_app_id) : null;
  const miniActionHtml = launchApp
    ? `
      <a
        class="compact-mini-btn"
        data-liquid="pill"
        data-stop-focus="true"
        data-campaign-app-id="${escapeHtml(launchApp.id)}"
        data-fallback-url="${escapeHtml(item.url)}"
        href="${escapeHtml(buildAndroidIntentUri(launchApp))}"
        aria-label="${escapeHtml(launchApp.short_name)}で開く"
      >
        ${icon('smartphone', 'icon-2xs')}
        <span>開く</span>
      </a>
    `
    : `
      <a
        class="compact-mini-btn"
        data-liquid="pill"
        data-stop-focus="true"
        href="${escapeHtml(item.url)}"
        target="_blank"
        rel="noopener"
        aria-label="公式ページを開く"
      >
        ${icon('externalLink', 'icon-2xs')}
      </a>
    `;

  return `
    <div class="campaign-compact-row liquid-glass" data-focus-idx="${idx}" role="button" tabindex="0">
      <div class="compact-row-main">
        <div class="compact-row-meta">
          <span class="glass-tag">${escapeHtml(item.source_label)}</span>
          <span class="compact-benefit">${escapeHtml(item.benefit_summary)}</span>
        </div>
        <p class="compact-title">${escapeHtml(item.title)}</p>
      </div>
      <div class="compact-row-action">
        ${miniActionHtml}
      </div>
    </div>
  `;
}

function renderCampaigns(matched, topRoute, rule) {
  const updatedText = formatUpdatedAt(state.campaignsData?.updated_at || state.campaignsData?.updatedAt);
  const isSample = Boolean(state.campaignsData?.is_sample);

  el.campaignsHeader.innerHTML = `
    <div class="section-title-group">
      <h2 class="section-title">キャンペーン・クーポン</h2>
      <span class="count-pill">${matched.length}</span>
    </div>
    <span class="section-meta">${isSample ? 'サンプル · ' : ''}${updatedText ? `更新 ${updatedText}` : ''}</span>
  `;

  if (matched.length === 0) {
    el.campaignsList.innerHTML = `
      <div class="empty-card liquid-glass">
        <span class="glass-refract-rim" aria-hidden="true"></span>
        ${icon('tag', 'icon-sm')}
        <p>現在この店舗に該当する公開キャンペーンはありません。</p>
      </div>
    `;
    return;
  }

  const { featured, featuredLinkLabel, others } = splitCampaignsForTopRoute(matched, topRoute, rule);
  const parts = [];

  if (featured) {
    const featuredIdx = matched.indexOf(featured);
    parts.push(buildFeaturedCampaignCardHtml(featured, featuredIdx, featuredLinkLabel));
  }

  if (others.length > 0) {
    const showListDirectly = !featured || state.otherCampaignsOpen;
    if (featured) {
      parts.push(`
        <button type="button" class="other-campaigns-toggle liquid-glass" data-liquid="pill" id="toggleOtherCampaignsBtn" aria-expanded="${state.otherCampaignsOpen}">
          <span>${state.otherCampaignsOpen ? 'その他のキャンペーンを閉じる' : `その他のキャンペーン・クーポンを見る（${others.length}件）`}</span>
          ${icon(state.otherCampaignsOpen ? 'chevronUp' : 'chevronDown', 'icon-xs')}
        </button>
      `);
    } else {
      parts.push(`<p class="other-campaigns-note">1位ルートに直結するキャンペーンはありません（参考候補 ${others.length}件）</p>`);
    }

    if (showListDirectly) {
      parts.push(`
        <div class="compact-campaigns-list">
          ${others.map((item) => buildCompactCampaignRowHtml(item, matched.indexOf(item))).join('')}
        </div>
      `);
    }
  }

  el.campaignsList.innerHTML = parts.join('');

  el.campaignsList.querySelector('#toggleOtherCampaignsBtn')?.addEventListener('click', () => {
    state.otherCampaignsOpen = !state.otherCampaignsOpen;
    renderCampaigns(matched, topRoute, rule);
  });

  el.campaignsList.querySelectorAll('[data-campaign-app-id]').forEach((link) => {
    const app = getAppById(link.dataset.campaignAppId);
    if (!app) return;
    const fallbackUrl = link.dataset.fallbackUrl || '';
    link.addEventListener('click', (event) => {
      event.stopPropagation();
      handleAppLaunch(event, app, showLaunchToast, fallbackUrl);
    });
  });

  el.campaignsList.querySelectorAll('a[data-stop-focus="true"]').forEach((link) => {
    link.addEventListener('click', (event) => event.stopPropagation());
  });

  el.campaignsList.querySelectorAll('[data-focus-idx]').forEach((node) => {
    const idx = Number(node.dataset.focusIdx);
    node.addEventListener('click', () => {
      const camp = state.currentMatchedCampaigns[idx];
      if (camp) openFocusModal(camp);
    });
    if (node.getAttribute('role') === 'button') {
      node.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const camp = state.currentMatchedCampaigns[idx];
          if (camp) openFocusModal(camp);
        }
      });
    }
  });
}

function openFocusModal(item) {
  const launchApp = item.launch_app_id ? getAppById(item.launch_app_id) : null;
  const periodText = getPeriodText(item);
  const remainingText = getRemainingText(item);
  const isDirectLink = item.url_type === 'direct';
  const steps = Array.isArray(item.guide_steps) && item.guide_steps.length > 0
    ? item.guide_steps
    : [
        '公式ページまたはアプリで適用条件・対象店舗を確認する。',
        item.requires_entry ? '会計前にクーポン獲得またはエントリーを完了させる。' : 'エントリー不要でそのまま適用条件を満たす。',
        'レジでは対象の提示・決済方法で支払う。'
      ];

  el.focusModalCard.innerHTML = `
    <div class="modal-header">
      <div>
        <div class="campaign-labels" style="margin-bottom:6px;">
          <span class="glass-tag">${escapeHtml(item.source_label)}</span>
          <span class="glass-tag ${item.requires_entry ? 'is-emphasized' : ''}">${escapeHtml(item.entry_label || (item.requires_entry ? '要エントリー' : 'エントリー不要'))}</span>
          ${isDirectLink ? '<span class="glass-tag">個別ページあり</span>' : ''}
        </div>
        <h2 class="modal-title" id="focusModalTitle">${escapeHtml(item.title)}</h2>
      </div>
      <button type="button" class="modal-close-btn" id="closeFocusModalBtn" aria-label="閉じる">
        ${icon('x', 'icon-sm')}
      </button>
    </div>

    <div class="focus-benefit-hero">
      <span class="focus-benefit-value">${escapeHtml(item.benefit_summary)}</span>
      <span class="focus-period">${escapeHtml(periodText)}${remainingText ? ` · ${escapeHtml(remainingText)}` : ''}</span>
    </div>

    <p class="focus-desc">${escapeHtml(item.description)}</p>

    <div class="focus-steps">
      <span class="focus-steps-title">レジ前チェック手順</span>
      ${steps
        .map(
          (step, idx) => `
          <div class="focus-step-item">
            <span class="focus-step-num">${idx + 1}</span>
            <span>${escapeHtml(step)}</span>
          </div>
        `
        )
        .join('')}
    </div>

    <div class="focus-actions">
      ${
        launchApp
          ? `
            <a
              class="modal-cta-btn is-primary"
              data-liquid="pill"
              id="focusLaunchAppBtn"
              href="${escapeHtml(buildAndroidIntentUri(launchApp))}"
            >
              ${icon('smartphone', 'icon-sm')}
              <span>${escapeHtml(item.action_label || `${launchApp.name}を開く`)}</span>
            </a>
          `
          : ''
      }
      <a
        class="modal-cta-btn ${launchApp ? '' : 'is-primary'}"
        data-liquid="pill"
        href="${escapeHtml(item.url)}"
        target="_blank"
        rel="noopener"
      >
        <span>${escapeHtml(isDirectLink ? '個別エントリー・詳細ページを開く' : '公式一覧ページをWebで開く')}</span>
        ${icon('externalLink', 'icon-sm')}
      </a>
    </div>
  `;

  el.focusModal.hidden = false;
  document.body.style.overflow = 'hidden';

  el.focusModalCard.querySelector('#closeFocusModalBtn')?.addEventListener('click', closeFocusModal);
  const launchBtn = el.focusModalCard.querySelector('#focusLaunchAppBtn');
  if (launchBtn && launchApp) {
    launchBtn.addEventListener('click', (e) => handleAppLaunch(e, launchApp, showLaunchToast, item.url));
  }
}

function closeFocusModal() {
  el.focusModal.hidden = true;
  if (el.settingsModal.hidden) {
    document.body.style.overflow = '';
  }
}

function renderSettingsModal() {
  const hiddenSet = new Set(state.storeConfig.hiddenIds || []);
  const order = state.rules.shortcuts || [];
  const visibleCount = order.filter((id) => !hiddenSet.has(id)).length;

  el.settingsModalCard.innerHTML = `
    <div class="modal-header">
      <h2 class="modal-title" id="settingsModalTitle">設定・店舗リスト編集</h2>
      <button type="button" class="modal-close-btn" id="closeSettingsModalBtn" aria-label="閉じる">
        ${icon('x', 'icon-sm')}
      </button>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">外観テーマ</h3>
      <div class="segmented-control" role="radiogroup" aria-label="外観テーマ">
        <button type="button" class="seg-btn ${state.theme === 'dark' ? 'is-active' : ''}" data-theme-val="dark">
          ${icon('moon', 'icon-xs')}
          <span>ダーク</span>
        </button>
        <button type="button" class="seg-btn ${state.theme === 'light' ? 'is-active' : ''}" data-theme-val="light">
          ${icon('sun', 'icon-xs')}
          <span>ホワイト</span>
        </button>
        <button type="button" class="seg-btn ${state.theme === 'system' ? 'is-active' : ''}" data-theme-val="system">
          ${icon('monitor', 'icon-xs')}
          <span>システム</span>
        </button>
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">下部ドック「Vポイント」の起動アプリ</h3>
      <div class="segmented-control" role="radiogroup" aria-label="Vポイント起動アプリ">
        <button type="button" class="seg-btn ${getVpointDockAppId() === 'vpoint' ? 'is-active' : ''}" data-vpoint-target="vpoint">
          <span>Vポイント</span>
        </button>
        <button type="button" class="seg-btn ${getVpointDockAppId() === 'vpoint_pay' ? 'is-active' : ''}" data-vpoint-target="vpoint_pay">
          <span>VポイントPay</span>
        </button>
        <button type="button" class="seg-btn ${getVpointDockAppId() === 'vpass' ? 'is-active' : ''}" data-vpoint-target="vpass">
          <span>Vpass</span>
        </button>
      </div>
    </div>

    <div class="settings-section">
      <div class="settings-section-head">
        <h3 class="settings-section-title">AI店舗検索（任意・未設定でも通常動作）</h3>
        <span class="settings-status-badge ${hasGeminiApiKey() ? 'is-set' : ''}">${hasGeminiApiKey() ? '設定済み（端末内のみ保存）' : '未設定'}</span>
      </div>
      <div class="form-field">
        <label class="form-label" for="geminiApiKeyInput">Gemini API キー</label>
        <input
          class="form-input"
          id="geminiApiKeyInput"
          type="password"
          autocomplete="off"
          spellcheck="false"
          placeholder="${hasGeminiApiKey() ? '保存済み（変更時のみ入力）' : 'AIza...（Google AI Studio）'}"
        >
      </div>
      <div class="ai-key-actions">
        <button type="button" class="text-btn is-primary-lite" data-liquid="pill" id="saveGeminiKeyBtn">キーを保存</button>
        ${hasGeminiApiKey() ? '<button type="button" class="text-btn is-danger-lite" data-liquid="pill" id="clearGeminiKeyBtn">キーを削除</button>' : ''}
      </div>
      <p class="settings-hint">APIキーはこの端末の localStorage のみに保存され、GitHub や他サーバーには一切送信されません。未登録店のみボタン押下時に無料枠優先で判定し（検索枠制限時は軽量モデルへ自動切替）、7日間キャッシュします。</p>
      <div class="ai-cache-row">
        <span class="settings-hint">保存済み AI 検索キャッシュ: ${getAiCacheCount()}件</span>
        <button type="button" class="text-btn" data-liquid="pill" id="clearAiCacheBtn">キャッシュをクリア</button>
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">上部ショートカット店舗（表示 ON/OFF・並び替え）</h3>
      <div class="store-edit-list">
        ${order
          .map((id, idx) => {
            const m = getMerchantById(id);
            if (!m) return '';
            const isHidden = hiddenSet.has(id);
            const disableHide = !isHidden && visibleCount <= 1;
            return `
              <div class="store-edit-row ${isHidden ? 'is-hidden' : ''}">
                <div class="store-edit-info">
                  <span class="store-edit-name">${escapeHtml(m.name)}</span>
                  ${m.isCustom ? '<span class="store-edit-badge">手動</span>' : ''}
                </div>
                <div class="store-edit-controls">
                  <button type="button" class="mini-icon-btn" data-move-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="上へ移動">
                    ${icon('chevronUp', 'icon-xs')}
                  </button>
                  <button type="button" class="mini-icon-btn" data-move-down="${idx}" ${idx === order.length - 1 ? 'disabled' : ''} aria-label="下へ移動">
                    ${icon('chevronDown', 'icon-xs')}
                  </button>
                  <button type="button" class="mini-icon-btn" data-toggle-hide="${escapeHtml(id)}" ${disableHide ? 'disabled' : ''} aria-label="${isHidden ? '表示する' : '非表示にする'}">
                    ${icon(isHidden ? 'eyeOff' : 'eye', 'icon-xs')}
                  </button>
                  ${
                    m.isCustom
                      ? `<button type="button" class="mini-icon-btn is-danger" data-delete-custom="${escapeHtml(id)}" aria-label="削除">${icon('trash', 'icon-xs')}</button>`
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">新しい店舗を手動追加</h3>
      <form class="add-store-form" id="addStoreForm">
        <div class="form-grid-2">
          <div class="form-field">
            <label class="form-label" for="newStoreName">店名（必須）</label>
            <input class="form-input" id="newStoreName" type="text" placeholder="例: コメダ珈琲" required maxlength="32">
          </div>
          <div class="form-field">
            <label class="form-label" for="newStoreCategory">カテゴリ</label>
            <input class="form-input" id="newStoreCategory" type="text" placeholder="例: カフェ" maxlength="16">
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="form-label" for="newStorePay">基本決済</label>
            <select class="form-select" id="newStorePay">
              ${Object.entries(PAYMENT_PRESETS)
                .map(([k, p]) => `<option value="${k}">${escapeHtml(p.label)}</option>`)
                .join('')}
            </select>
          </div>
          <div class="form-field">
            <label class="form-label" for="newStorePoint">提示ポイント</label>
            <select class="form-select" id="newStorePoint">
              ${Object.entries(POINT_PRESETS)
                .map(([k, p]) => `<option value="${k}">${escapeHtml(p.label)}</option>`)
                .join('')}
            </select>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="form-label" for="newStorePointRate">提示還元率 (%)</label>
            <select class="form-select" id="newStorePointRate">
              <option value="0.5">0.5%</option>
              <option value="1.0">1.0%</option>
            </select>
          </div>
          <div class="form-field">
            <label class="form-label" for="newStoreRate">合算還元率 (%)</label>
            <input class="form-input" id="newStoreRate" type="number" step="0.1" min="0" max="50" value="8.0">
          </div>
        </div>
        <div class="form-field">
          <label class="form-label" for="newStoreMemo">メモ（任意）</label>
          <input class="form-input" id="newStoreMemo" type="text" placeholder="例: 券売機はPayPay優先" maxlength="80">
        </div>
        <button type="submit" class="modal-cta-btn is-primary" data-liquid="pill">
          ${icon('plus', 'icon-sm')}
          <span>店舗リストに追加</span>
        </button>
      </form>
    </div>

    <div class="settings-section">
      <div class="settings-reset-row">
        <p class="settings-hint">設定はこの端末に自動保存されます。</p>
        <button type="button" class="reset-btn" id="resetSettingsBtn">
          ${icon('refresh', 'icon-xs')}
          <span>${state.resetConfirming ? '本当に初期化する' : '初期状態へ戻す'}</span>
        </button>
      </div>
    </div>
  `;

  el.settingsModalCard.querySelector('#closeSettingsModalBtn')?.addEventListener('click', closeSettingsModal);

  el.settingsModalCard.querySelectorAll('[data-theme-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.theme = btn.dataset.themeVal;
      saveTheme(state.theme);
      applyTheme(state.theme);
      renderSettingsModal();
    });
  });

  el.settingsModalCard.querySelectorAll('[data-vpoint-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.storeConfig.vpointDockTarget = normalizeVpointDockTarget(btn.dataset.vpointTarget);
      saveStoreConfig(state.storeConfig);
      renderDockItems();
      renderSettingsModal();
      syncDock(state.currentRankedRoutes[state.activeRouteIndex], false);
    });
  });

  el.settingsModalCard.querySelector('#saveGeminiKeyBtn')?.addEventListener('click', () => {
    const inputEl = el.settingsModalCard.querySelector('#geminiApiKeyInput');
    const val = inputEl ? inputEl.value.trim() : '';
    if (!val) {
      showSimpleToast('APIキーを入力してください');
      return;
    }
    saveGeminiApiKey(val);
    renderSettingsModal();
    renderAll({ animateLens: false });
    showSimpleToast('Gemini APIキーを端末内に保存しました');
  });

  el.settingsModalCard.querySelector('#clearGeminiKeyBtn')?.addEventListener('click', () => {
    saveGeminiApiKey('');
    renderSettingsModal();
    renderAll({ animateLens: false });
    showSimpleToast('Gemini APIキーを削除しました');
  });

  el.settingsModalCard.querySelector('#clearAiCacheBtn')?.addEventListener('click', () => {
    clearAiMerchantCache();
    renderSettingsModal();
    showSimpleToast('AI検索キャッシュをクリアしました');
  });

  el.settingsModalCard.querySelectorAll('[data-move-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveUp);
      if (idx <= 0) return;
      const next = [...state.rules.shortcuts];
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
      state.storeConfig.shortcutOrder = next;
      state.shortcutSortMode = 'custom';
      saveShortcutSort('custom');
      saveStoreConfig(state.storeConfig);
      rebuildRules();
      renderSettingsModal();
      renderAll({ animateLens: false });
    });
  });

  el.settingsModalCard.querySelectorAll('[data-move-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveDown);
      if (idx >= state.rules.shortcuts.length - 1) return;
      const next = [...state.rules.shortcuts];
      [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
      state.storeConfig.shortcutOrder = next;
      state.shortcutSortMode = 'custom';
      saveShortcutSort('custom');
      saveStoreConfig(state.storeConfig);
      rebuildRules();
      renderSettingsModal();
      renderAll({ animateLens: false });
    });
  });

  el.settingsModalCard.querySelectorAll('[data-toggle-hide]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.toggleHide;
      const nextHidden = new Set(state.storeConfig.hiddenIds || []);
      if (nextHidden.has(targetId)) {
        nextHidden.delete(targetId);
      } else {
        nextHidden.add(targetId);
      }
      state.storeConfig.hiddenIds = Array.from(nextHidden);
      saveStoreConfig(state.storeConfig);
      const visibleIds = getDisplayedShortcutIds();
      if (!visibleIds.includes(state.activeMerchantId) && visibleIds.length > 0) {
        state.activeMerchantId = visibleIds[0];
        state.activeRouteIndex = 0;
      }
      renderSettingsModal();
      renderAll({ animateLens: false });
    });
  });

  el.settingsModalCard.querySelectorAll('[data-delete-custom]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.deleteCustom;
      state.storeConfig.customMerchants = (state.storeConfig.customMerchants || []).filter((m) => m.id !== targetId);
      state.storeConfig.shortcutOrder = (state.storeConfig.shortcutOrder || []).filter((id) => id !== targetId);
      state.storeConfig.hiddenIds = (state.storeConfig.hiddenIds || []).filter((id) => id !== targetId);
      saveStoreConfig(state.storeConfig);
      rebuildRules();
      if (state.activeMerchantId === targetId) {
        state.activeMerchantId = getDisplayedShortcutIds()[0] || state.baseRules.default_merchant_id;
        state.activeRouteIndex = 0;
      }
      renderSettingsModal();
      renderAll({ animateLens: false });
      showSimpleToast('手動追加店舗を削除しました');
    });
  });

  const paySelect = el.settingsModalCard.querySelector('#newStorePay');
  const ptSelect = el.settingsModalCard.querySelector('#newStorePoint');
  const ptRateSelect = el.settingsModalCard.querySelector('#newStorePointRate');
  const rateInput = el.settingsModalCard.querySelector('#newStoreRate');
  const updateComputedRate = () => {
    const payBase = PAYMENT_PRESETS[paySelect.value]?.baseRate ?? 1.0;
    const ptRate = POINT_PRESETS[ptSelect.value]?.method ? Number(ptRateSelect.value || 0.5) : 0;
    rateInput.value = (payBase + ptRate).toFixed(1);
  };
  paySelect?.addEventListener('change', updateComputedRate);
  ptSelect?.addEventListener('change', updateComputedRate);
  ptRateSelect?.addEventListener('change', updateComputedRate);
  updateComputedRate();

  el.settingsModalCard.querySelector('#addStoreForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const nameInput = el.settingsModalCard.querySelector('#newStoreName');
    const name = nameInput.value.trim();
    if (!name) return;

    const record = buildCustomMerchantRecord({
      name,
      category: el.settingsModalCard.querySelector('#newStoreCategory').value,
      paymentKey: paySelect.value,
      pointKey: ptSelect.value,
      pointRate: ptRateSelect.value,
      rate: rateInput.value,
      memo: el.settingsModalCard.querySelector('#newStoreMemo').value
    });

    state.storeConfig.customMerchants = [...(state.storeConfig.customMerchants || []), record];
    state.storeConfig.shortcutOrder = [record.id, ...(state.rules.shortcuts || [])];
    saveStoreConfig(state.storeConfig);
    rebuildRules();
    state.activeMerchantId = record.id;
    state.activeCustomLabel = null;
    state.activeRouteIndex = 0;
    renderSettingsModal();
    renderAll({ animateLens: true });
    showSimpleToast(`「${record.name}」を追加しました`);
  });

  el.settingsModalCard.querySelector('#resetSettingsBtn')?.addEventListener('click', () => {
    if (!state.resetConfirming) {
      state.resetConfirming = true;
      renderSettingsModal();
      return;
    }
    state.resetConfirming = false;
    state.storeConfig = resetStoreConfig(state.baseRules.shortcuts || []);
    state.shortcutSortMode = 'custom';
    saveShortcutSort('custom');
    rebuildRules();
    renderDockItems();
    const visible = getDisplayedShortcutIds();
    state.activeMerchantId = visible[0] || state.baseRules.default_merchant_id;
    state.activeCustomLabel = null;
    state.activeRouteIndex = 0;
    renderSettingsModal();
    renderAll({ animateLens: true });
    showSimpleToast('店舗リストを初期状態に戻しました');
  });
}

function openSettingsModal() {
  state.resetConfirming = false;
  renderSettingsModal();
  el.settingsModal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeSettingsModal() {
  state.resetConfirming = false;
  el.settingsModal.hidden = true;
  if (el.focusModal.hidden) {
    document.body.style.overflow = '';
  }
}

function renderDockItems() {
  el.dockScroll.innerHTML = FIXED_DOCK_SLOTS.map((slot) => {
    const app = getDockSlotApp(slot.id);
    if (!app) return '';
    const intentUri = buildAndroidIntentUri(app);
    return `
      <a
        href="${escapeHtml(intentUri)}"
        class="dock-item"
        data-liquid="dock"
        data-slot-id="${escapeHtml(slot.id)}"
        data-app-id="${escapeHtml(app.id)}"
        aria-label="${escapeHtml(app.name)}を起動"
      >
        <span class="dock-icon">
          ${icon(app.icon || 'smartphone')}
        </span>
        <span class="dock-label">${escapeHtml(slot.label)}</span>
        <span class="dock-dot-slot" aria-hidden="true">
          <span class="dock-rec-dot"></span>
        </span>
      </a>
    `;
  }).join('');

  el.dockScroll.querySelectorAll('.dock-item').forEach((link) => {
    link.addEventListener('click', (event) => {
      const app = getAppById(link.dataset.appId);
      if (!app) return;
      moveSlidingLens(el.dockLens, link, { animate: true, stretch: true });
      state.lastDockActiveSlot = link.dataset.slotId;
      handleAppLaunch(event, app, showLaunchToast);
    });
  });
}

function mapAppIdToDockSlot(appId) {
  if (appId === 'vpoint' || appId === 'vpoint_pay' || appId === 'vpass') return 'vpoint_slot';
  return FIXED_DOCK_SLOTS.some((s) => s.id === appId) ? appId : null;
}

function syncDock(activeRoute, animateLens = false) {
  if (!el.dockScroll.children.length) {
    renderDockItems();
  }
  const recommended = Array.isArray(activeRoute?.recommendedApps) ? activeRoute.recommendedApps : [];
  const recSlots = new Set();
  const primarySlots = [];

  for (const r of recommended) {
    const slot = mapAppIdToDockSlot(r.app_id);
    if (!slot) continue;
    recSlots.add(slot);
    if (r.step_tag === 'STEP 2' || r.step_tag === 'STEP 1/2') {
      primarySlots.push(slot);
    }
  }

  const directPrimarySlot = activeRoute?.primaryLaunchAppId ? mapAppIdToDockSlot(activeRoute.primaryLaunchAppId) : null;
  const lensTargetSlot = primarySlots[0] || directPrimarySlot || Array.from(recSlots)[0] || null;

  el.dockScroll.querySelectorAll('.dock-item').forEach((item) => {
    const slotId = item.dataset.slotId;
    item.classList.toggle('is-recommended', recSlots.has(slotId));
    item.classList.toggle('is-primary', primarySlots.includes(slotId) || slotId === lensTargetSlot);
  });

  const targetEl = lensTargetSlot
    ? el.dockScroll.querySelector(`.dock-item[data-slot-id="${CSS.escape(lensTargetSlot)}"]`)
    : null;
  moveSlidingLens(el.dockLens, targetEl, {
    animate: animateLens && state.lastDockActiveSlot !== lensTargetSlot,
    stretch: true
  });
  state.lastDockActiveSlot = lensTargetSlot;
}

function renderAll(options = {}) {
  const { animateLens = false } = options;
  const merchant = getMerchantById(state.activeMerchantId) || getMerchantById(getDisplayedShortcutIds()[0]);
  if (!merchant) return;
  state.activeMerchantId = merchant.id;

  const rule = resolveMerchantRule(merchant, { preview20th: state.preview20th });
  const matchedCampaigns = filterCampaignsForMerchant(state.campaignsData, merchant, rule);
  const rankedRoutes = buildRankedPaymentRoutes(merchant, rule, matchedCampaigns);

  state.currentMatchedCampaigns = matchedCampaigns;
  state.currentRankedRoutes = rankedRoutes;

  const activeRoute = rankedRoutes[Math.min(state.activeRouteIndex, Math.max(0, rankedRoutes.length - 1))] || rankedRoutes[0];

  renderLocationPill();
  renderGeoErrorBar();
  renderNearbyPanel();
  syncShortcuts(animateLens);
  renderSearchDropdown();
  renderHero(merchant, rule, rankedRoutes);
  renderCampaigns(matchedCampaigns, rankedRoutes[0] || null, rule);
  syncDock(activeRoute, animateLens);
}

async function triggerGeoLookup() {
  state.geoStatus = 'loading';
  state.geoStep = 'locating';
  state.geoCoords = null;
  state.geoFallbackUsed = false;
  state.geoOverpassFailed = false;
  state.geoSource = 'none';
  state.geoAreaLabel = '';
  state.geoMatchedCount = 0;
  state.geoTotalPois = 0;
  state.geoErrorTitle = '';
  state.geoMessage = '';
  state.geoErrorDismissed = false;
  state.nearbyOpen = true;
  renderLocationPill();
  renderGeoErrorBar();
  renderNearbyPanel();

  const result = await findNearbyMerchants(state.rules.merchants, {
    radiusMeters: 1200,
    onProgress: (prog) => {
      state.geoStep = prog.step;
      if (prog.coords) {
        state.geoCoords = prog.coords;
        syncMapPickHref();
      }
      if (typeof prog.fallbackUsed === 'boolean') {
        state.geoFallbackUsed = prog.fallbackUsed;
      }
      renderLocationPill();
      renderNearbyPanel();
    }
  });

  if (!result.ok) {
    state.geoStatus = 'error';
    state.geoStep = 'error';
    state.geoErrorTitle = result.errorTitle || '現在地取得エラー';
    state.geoMessage = result.message;
    state.nearbyCandidates = [];
    renderLocationPill();
    renderGeoErrorBar();
    renderNearbyPanel();
    return;
  }

  state.geoStep = 'done';
  state.geoCoords = result.coords || state.geoCoords;
  syncMapPickHref();
  state.geoFallbackUsed = Boolean(result.fallbackUsed);
  state.geoOverpassFailed = Boolean(result.overpassFailed);
  state.geoSource = result.source || 'none';
  state.geoAreaLabel = result.areaLabel || '';
  state.geoTotalPois = Number(result.totalPois || 0);
  state.merchantDistances = result.merchantDistances || {};
  state.geoMatchedCount = Object.keys(state.merchantDistances).length;
  state.nearbyCandidates = result.candidates || [];

  if (state.geoOverpassFailed) {
    state.geoStatus = 'empty';
    renderAll({ animateLens: false });
    return;
  }

  state.geoStatus = state.nearbyCandidates.length > 0 || state.geoMatchedCount > 0 ? 'ready' : 'empty';
  state.shortcutSortMode = 'nearest';
  saveShortcutSort('nearest');

  if (state.nearbyCandidates.length > 0) {
    const top = state.nearbyCandidates[0];
    state.activeMerchantId = top.merchantId;
    state.activeCustomLabel = top.isMatchedRule ? null : top.displayName;
    state.activeAiMerchant = null;
    state.activeDistance = top.distance;
    state.activeRouteIndex = 0;
    state.preview20th = false;
    state.otherCampaignsOpen = false;
  } else {
    const nearestIds = getDisplayedShortcutIds();
    const firstWithDist = nearestIds.find((id) => typeof state.merchantDistances[id] === 'number');
    if (firstWithDist) {
      state.activeMerchantId = firstWithDist;
      state.activeCustomLabel = null;
      state.activeAiMerchant = null;
      state.activeDistance = state.merchantDistances[firstWithDist];
      state.activeRouteIndex = 0;
      state.preview20th = false;
      state.otherCampaignsOpen = false;
    }
  }

  renderAll({ animateLens: true });
}

function bindSwipeNavigation() {
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let tracking = false;

  document.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      if (!el.focusModal.hidden || !el.settingsModal.hidden || state.searchOpen) return;
      const target = e.target;
      if (target && target.closest && target.closest('input, select, textarea, [data-no-swipe="true"]')) {
        tracking = false;
        return;
      }
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTime = Date.now();
      tracking = true;
    },
    { passive: true }
  );

  document.addEventListener(
    'touchcancel',
    () => {
      tracking = false;
    },
    { passive: true }
  );

  document.addEventListener(
    'touchend',
    (e) => {
      if (!tracking || !e.changedTouches.length) return;
      tracking = false;
      const elapsed = Date.now() - startTime;
      if (elapsed > 900) return;

      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) <= 48 || Math.abs(dx) < Math.abs(dy) * 1.4) return;

      const ids = getDisplayedShortcutIds();
      if (ids.length < 2) return;
      const currentIdx = ids.indexOf(state.activeMerchantId);
      const safeIdx = currentIdx >= 0 ? currentIdx : 0;

      if (dx < 0 && safeIdx < ids.length - 1) {
        selectMerchant(ids[safeIdx + 1], { swipeDir: 'next' });
      } else if (dx > 0 && safeIdx > 0) {
        selectMerchant(ids[safeIdx - 1], { swipeDir: 'prev' });
      }
    },
    { passive: true }
  );
}

function bindEvents() {
  el.locationPill.addEventListener('click', () => {
    if (state.geoStatus === 'idle' || state.geoStatus === 'error') {
      triggerGeoLookup();
      return;
    }
    state.nearbyOpen = !state.nearbyOpen;
    renderLocationPill();
    renderGeoErrorBar();
    renderNearbyPanel();
  });

  el.settingsBtn.addEventListener('click', openSettingsModal);

  el.sortToggleBtn.addEventListener('click', () => {
    if (state.shortcutSortMode === 'custom') {
      state.shortcutSortMode = 'nearest';
      saveShortcutSort('nearest');
      if (Object.keys(state.merchantDistances).length === 0) {
        triggerGeoLookup();
        return;
      }
    } else {
      state.shortcutSortMode = 'custom';
      saveShortcutSort('custom');
    }
    syncShortcuts(true);
  });

  el.focusModal.addEventListener('click', (e) => {
    if (e.target === el.focusModal) closeFocusModal();
  });

  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!el.focusModal.hidden) closeFocusModal();
      else if (!el.settingsModal.hidden) closeSettingsModal();
      else if (state.searchOpen) {
        state.searchOpen = false;
        renderSearchDropdown();
      }
    }
  });

  el.searchInput.addEventListener('focus', () => {
    state.searchOpen = true;
    state.searchHighlightIndex = -1;
    renderSearchDropdown();
  });

  el.searchInput.addEventListener('input', () => {
    state.searchQuery = el.searchInput.value;
    state.searchOpen = true;
    state.searchHighlightIndex = -1;
    el.searchClearBtn.hidden = state.searchQuery.length === 0;
    renderSearchDropdown();
  });

  el.searchInput.addEventListener('keydown', (e) => {
    const results = getCombinedSearchResults(state.searchQuery);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.searchOpen = true;
      state.searchHighlightIndex = Math.min(state.searchHighlightIndex + 1, results.length - 1);
      renderSearchDropdown();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.searchHighlightIndex = Math.max(state.searchHighlightIndex - 1, 0);
      renderSearchDropdown();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const raw = state.searchQuery.trim();
      const target = results[state.searchHighlightIndex >= 0 ? state.searchHighlightIndex : 0];
      if (target) {
        if (target.isAiResult) {
          selectMerchant(target.id, { aiMerchant: target });
        } else if (target.id === 'generic_store' && raw) {
          selectMerchant('generic_store', { customLabel: raw });
        } else {
          selectMerchant(target.id);
        }
      } else if (raw) {
        selectMerchant('generic_store', { customLabel: raw });
      }
      el.searchInput.blur();
    } else if (e.key === 'Escape') {
      state.searchOpen = false;
      renderSearchDropdown();
      el.searchInput.blur();
    }
  });

  el.searchClearBtn.addEventListener('click', () => {
    state.searchQuery = '';
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
    state.searchHighlightIndex = -1;
    el.searchInput.focus();
    renderSearchDropdown();
  });

  document.addEventListener('click', (e) => {
    if (!el.searchWrap.contains(e.target) && state.searchOpen) {
      state.searchOpen = false;
      renderSearchDropdown();
    }
  });

  window.addEventListener('resize', () => {
    const activeChip = el.shortcuts?.querySelector('.shortcut-pill.is-active');
    if (activeChip) moveSlidingLens(el.shortcutLens, activeChip, { animate: false });
    const activeDock = state.lastDockActiveSlot
      ? el.dockScroll?.querySelector(`.dock-item[data-slot-id="${CSS.escape(state.lastDockActiveSlot)}"]`)
      : null;
    if (activeDock) moveSlidingLens(el.dockLens, activeDock, { animate: false });
  });

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (state.theme === 'system') applyTheme('system');
    });
  }

  bindSwipeNavigation();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        if (reg && typeof reg.update === 'function') {
          reg.update().catch(() => {});
        }
      })
      .catch(() => {
        // Ignore SW registration failure on unsupported local origins
      });
  }
}

function handleIncomingShareParams() {
  const params = new URLSearchParams(window.location.search || '');
  const shareTitle = params.get('share_title') || params.get('title') || '';
  const shareText = params.get('share_text') || params.get('text') || '';
  const shareUrl = params.get('share_url') || params.get('url') || '';

  if (!shareTitle && !shareText && !shareUrl) {
    return false;
  }

  try {
    window.history.replaceState({}, '', window.location.pathname);
  } catch {
    // ignore history replace errors
  }

  const sharedName = extractStoreNameFromShare({
    title: shareTitle,
    text: shareText,
    url: shareUrl
  });

  if (!sharedName) {
    showSimpleToast('共有データから店名を取得できませんでした。検索バーで入力してください');
    return false;
  }

  const localMatched = findBestLocalMerchant(state.rules, sharedName);
  if (localMatched) {
    selectMerchant(localMatched.id, { closeNearby: true });
    showSimpleToast(`共有「${sharedName}」→「${localMatched.name}」を判定（AI消費ゼロ）`);
    return true;
  }

  const cachedAi = getCachedAiMerchant(sharedName);
  if (cachedAi) {
    selectMerchant(cachedAi.id, { aiMerchant: cachedAi, closeNearby: true });
    showSimpleToast(`共有「${sharedName}」の保存済み結果を表示（消費ゼロ）`);
    return true;
  }

  selectMerchant('generic_store', { customLabel: sharedName, closeNearby: true });
  if (hasGeminiApiKey()) {
    runAiLookupForStore(sharedName);
  } else {
    showSimpleToast(`共有「${sharedName}」を一般ルールで表示中`);
  }
  return true;
}

async function init() {
  el.brandIcon = document.getElementById('brandIcon');
  el.locationPill = document.getElementById('locationPill');
  el.settingsBtn = document.getElementById('settingsBtn');
  el.searchWrap = document.getElementById('searchWrap');
  el.searchIcon = document.getElementById('searchIcon');
  el.searchInput = document.getElementById('searchInput');
  el.searchClearBtn = document.getElementById('searchClearBtn');
  el.mapPickBtn = document.getElementById('mapPickBtn');
  el.mapPickIcon = document.getElementById('mapPickIcon');
  el.searchDropdown = document.getElementById('searchDropdown');
  el.shortcutsMeta = document.getElementById('shortcutsMeta');
  el.sortToggleBtn = document.getElementById('sortToggleBtn');
  el.shortcutsScroll = document.getElementById('shortcutsScroll');
  el.shortcutLens = document.getElementById('shortcutLens');
  el.shortcuts = document.getElementById('shortcuts');
  el.geoErrorBar = document.getElementById('geoErrorBar');
  el.nearbyPanel = document.getElementById('nearbyPanel');
  el.heroCard = document.getElementById('heroCard');
  el.campaignsHeader = document.getElementById('campaignsHeader');
  el.campaignsList = document.getElementById('campaignsList');
  el.dockLens = document.getElementById('dockLens');
  el.dockScroll = document.getElementById('dockScroll');
  el.focusModal = document.getElementById('focusModal');
  el.focusModalCard = document.getElementById('focusModalCard');
  el.settingsModal = document.getElementById('settingsModal');
  el.settingsModalCard = document.getElementById('settingsModalCard');
  el.toast = document.getElementById('toast');

  state.theme = loadTheme();
  applyTheme(state.theme);
  state.shortcutSortMode = loadShortcutSort();

  el.brandIcon.innerHTML = icon('prism', 'brand-svg');
  el.settingsBtn.innerHTML = icon('settings', 'icon-sm');
  el.searchIcon.innerHTML = icon('search', 'icon-sm');
  el.searchClearBtn.innerHTML = icon('x', 'icon-xs');
  if (el.mapPickIcon) {
    el.mapPickIcon.innerHTML = icon('mapPin', 'icon-xs');
  }
  syncMapPickHref();

  initLiquidInteractions(document);

  try {
    const [rulesRes, campRes] = await Promise.all([
      fetch('./data/rules.json'),
      fetch('./data/campaigns.json')
    ]);
    state.baseRules = await rulesRes.json();
    state.campaignsData = await campRes.json();
  } catch {
    el.heroCard.innerHTML = `
      <div class="empty-card">
        ${icon('alertCircle', 'icon-sm')}
        <p>データの読み込みに失敗しました。ローカルHTTPサーバー経由で開いてください。</p>
      </div>
    `;
    return;
  }

  state.storeConfig = loadStoreConfig(state.baseRules.shortcuts || []);
  rebuildRules();
  renderDockItems();

  let initialId = state.baseRules.default_merchant_id || 'seven_eleven';
  let initialCustomLabel = null;
  try {
    const savedId = localStorage.getItem(STORAGE_KEYS.lastMerchant);
    const savedLabel = localStorage.getItem(STORAGE_KEYS.lastPoiLabel);
    if (savedId === 'generic_store' && savedLabel) {
      const cachedAi = getCachedAiMerchant(savedLabel);
      if (cachedAi) {
        state.activeAiMerchant = cachedAi;
        initialId = cachedAi.id;
        initialCustomLabel = null;
      } else {
        initialId = savedId;
        initialCustomLabel = savedLabel;
      }
    } else if (savedId && getMerchantById(savedId)) {
      initialId = savedId;
      initialCustomLabel = savedLabel || null;
    }
  } catch {
    // ignore storage errors
  }

  const visibleIds = getDisplayedShortcutIds();
  if (!getMerchantById(initialId) && visibleIds.length > 0) {
    initialId = visibleIds[0];
  }

  state.activeMerchantId = initialId;
  state.activeCustomLabel = initialCustomLabel;

  bindEvents();
  const handledShare = handleIncomingShareParams();
  if (!handledShare) {
    renderAll({ animateLens: false });
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      syncShortcuts(false);
      const activeDock = state.lastDockActiveSlot
        ? el.dockScroll.querySelector(`.dock-item[data-slot-id="${CSS.escape(state.lastDockActiveSlot)}"]`)
        : null;
      if (activeDock) moveSlidingLens(el.dockLens, activeDock, { animate: false });
    });
  }

  registerServiceWorker();
}

init();
