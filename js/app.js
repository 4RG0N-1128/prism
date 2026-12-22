import { icon } from './icons.js';
import {
  searchMerchants,
  resolveMerchantRule,
  filterCampaignsForMerchant,
  formatShortDate
} from './engine.js';
import { findNearbyMerchants } from './geo.js';
import { buildAndroidIntentUri, handleAppLaunch, isAndroidDevice } from './launcher.js';
import { initLiquidInteractions, moveSlidingLens, pulseGlassRefraction } from './liquid.js';

const STORAGE_KEY_MERCHANT = 'prism:last_merchant_id';
const STORAGE_KEY_POI_LABEL = 'prism:last_poi_label';
const FIXED_DOCK_APP_IDS = [
  'google_wallet',
  'paypay',
  'rakuten_pay',
  'dpoint',
  'vpass',
  'ponta'
];

const state = {
  rules: null,
  campaignsData: null,
  activeMerchantId: null,
  activeCustomLabel: null,
  activeDistance: null,
  preview20th: false,
  geoStatus: 'idle', // idle | loading | ready | empty | error
  geoMessage: '',
  nearbyCandidates: [],
  nearbyOpen: false,
  searchQuery: '',
  searchOpen: false,
  searchHighlightIndex: -1,
  toastTimer: null,
  shortcutsInitialized: false,
  dockInitialized: false,
  lastDockActiveId: null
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
  return state.rules?.merchants?.find((m) => m.id === id) || null;
}

function getAppById(id) {
  return state.rules?.apps?.find((a) => a.id === id) || null;
}

function formatUpdatedAt(isoStr) {
  if (!isoStr) return '';
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function selectMerchant(merchantId, options = {}) {
  const merchant = getMerchantById(merchantId);
  if (!merchant) return;

  const changed =
    state.activeMerchantId !== merchant.id ||
    state.activeCustomLabel !== (options.customLabel || null);

  state.activeMerchantId = merchant.id;
  state.activeCustomLabel = options.customLabel || null;
  state.activeDistance = typeof options.distance === 'number' ? options.distance : null;
  state.preview20th = false;
  state.searchOpen = false;
  state.searchQuery = '';
  state.searchHighlightIndex = -1;
  if (options.closeNearby) {
    state.nearbyOpen = false;
  }

  if (el.searchInput) {
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
  }

  try {
    localStorage.setItem(STORAGE_KEY_MERCHANT, merchant.id);
    if (state.activeCustomLabel) {
      localStorage.setItem(STORAGE_KEY_POI_LABEL, state.activeCustomLabel);
    } else {
      localStorage.removeItem(STORAGE_KEY_POI_LABEL);
    }
  } catch {
    // Ignore storage quota errors
  }

  if (changed) {
    pulseGlassRefraction(4.8, 320);
  }
  renderAll({ animateLens: changed });
}

function showToast(app, customFallbackUrl = '') {
  clearTimeout(state.toastTimer);
  const intentUri = buildAndroidIntentUri(app, customFallbackUrl);
  const openUrl = customFallbackUrl || app.fallback_url;
  el.toast.innerHTML = `
    <div class="toast-body">
      <div class="toast-icon">${icon(app.icon || 'smartphone')}</div>
      <div class="toast-copy">
        <p class="toast-title">Android 実機では「${escapeHtml(app.name)}」を起動</p>
        <p class="toast-meta">package: <code>${escapeHtml(app.package)}</code></p>
      </div>
      <a class="toast-action" data-liquid="pill" href="${escapeHtml(openUrl)}" target="_blank" rel="noopener" aria-label="公式サイトをChromeで開く">
        <span>開く</span>
        ${icon('externalLink', 'icon-xs')}
      </a>
    </div>
    <div class="toast-sub">
      <span>Intent URI 準備済み（${isAndroidDevice() ? 'Android' : 'PC プレビューモード'}）</span>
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

  let dotClass = 'status-dot';
  let metaText = '現在地';
  if (state.geoStatus === 'loading') {
    dotClass += ' is-loading';
    metaText = '測位中';
  } else if (state.geoStatus === 'ready' && state.nearbyCandidates.length > 0) {
    dotClass += ' is-ready';
    metaText = state.activeDistance !== null ? `${state.activeDistance}m` : `${state.nearbyCandidates.length}件`;
  } else if (state.geoStatus === 'error') {
    dotClass += ' is-error';
    metaText = '再試行';
  } else if (state.geoStatus === 'empty') {
    metaText = '0件';
  }

  el.locationPill.innerHTML = `
    <span class="${dotClass}"></span>
    ${icon(state.geoStatus === 'loading' ? 'crosshair' : 'mapPin', 'icon-xs pill-icon')}
    <span class="pill-name">${escapeHtml(label)}</span>
    <span class="pill-meta">${escapeHtml(metaText)}</span>
  `;
  el.locationPill.setAttribute('aria-expanded', String(state.nearbyOpen));
}

function renderNearbyPanel() {
  if (!state.nearbyOpen) {
    el.nearbyPanel.hidden = true;
    return;
  }

  el.nearbyPanel.hidden = false;

  if (state.geoStatus === 'loading') {
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">半径100m以内の店舗を検索中</span>
      </div>
      <p class="nearby-message">GPS座標と OpenStreetMap から店舗候補を取得しています。</p>
    `;
    return;
  }

  if (state.geoStatus === 'error') {
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">現在地を取得できませんでした</span>
        <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
          ${icon('refresh', 'icon-xs')}
          <span>再試行</span>
        </button>
      </div>
      <p class="nearby-message">${escapeHtml(state.geoMessage)}</p>
    `;
    el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
    return;
  }

  if (state.geoStatus === 'ready' && state.nearbyCandidates.length === 0) {
    el.nearbyPanel.innerHTML = `
      <div class="nearby-header">
        <span class="nearby-title">半径100m以内に候補なし</span>
        <button type="button" class="text-btn" data-liquid="pill" id="nearbyRetryBtn">
          ${icon('refresh', 'icon-xs')}
          <span>再取得</span>
        </button>
      </div>
      <p class="nearby-message">屋内や地図未登録の店舗は検索バー・ショートカットから即選択できます。</p>
    `;
    el.nearbyPanel.querySelector('#nearbyRetryBtn')?.addEventListener('click', () => triggerGeoLookup());
    return;
  }

  el.nearbyPanel.innerHTML = `
    <div class="nearby-header">
      <span class="nearby-title">近くの店舗候補（${state.nearbyCandidates.length}件）</span>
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
              <span class="nearby-item-tag">${c.isMatchedRule ? 'ルール対応' : '個人店・一般'}</span>
            </span>
            <span class="nearby-item-dist">${c.distance}m</span>
          </button>
        `
        )
        .join('')}
    </div>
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

function initShortcuts() {
  if (state.shortcutsInitialized) return;
  const shortcutIds = state.rules?.shortcuts || [];
  el.shortcuts.innerHTML = shortcutIds
    .map((id) => {
      const m = getMerchantById(id);
      if (!m) return '';
      return `
        <button type="button" class="shortcut-pill" data-liquid="pill" data-id="${escapeHtml(m.id)}">
          <span>${escapeHtml(m.short_name)}</span>
        </button>
      `;
    })
    .join('');

  el.shortcuts.querySelectorAll('.shortcut-pill').forEach((btn) => {
    btn.addEventListener('click', () => selectMerchant(btn.dataset.id));
  });
  state.shortcutsInitialized = true;
}

function syncShortcuts(animate = false) {
  initShortcuts();
  let activeBtn = null;
  el.shortcuts.querySelectorAll('.shortcut-pill').forEach((btn) => {
    const isActive = btn.dataset.id === state.activeMerchantId && !state.activeCustomLabel;
    btn.classList.toggle('is-active', isActive);
    if (isActive) activeBtn = btn;
  });

  moveSlidingLens(el.shortcutLens, activeBtn, { animate, stretch: animate });

  if (activeBtn && animate && el.shortcutsScroll) {
    const targetLeft = activeBtn.offsetLeft - (el.shortcutsScroll.clientWidth - activeBtn.offsetWidth) / 2;
    el.shortcutsScroll.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
  }
}

function renderSearchDropdown() {
  if (!state.searchOpen) {
    el.searchDropdown.hidden = true;
    return;
  }

  const results = searchMerchants(state.rules, state.searchQuery);
  el.searchDropdown.hidden = false;

  if (results.length === 0) {
    el.searchDropdown.innerHTML = `
      <div class="search-empty">
        <p>「${escapeHtml(state.searchQuery)}」に一致する店舗がありません</p>
        <button type="button" class="search-fallback-btn" data-liquid="pill" id="searchUseGenericBtn">
          <span>「${escapeHtml(state.searchQuery)}」を個人店・一般ルールで表示</span>
          ${icon('chevronRight', 'icon-xs')}
        </button>
      </div>
    `;
    el.searchDropdown.querySelector('#searchUseGenericBtn')?.addEventListener('click', () => {
      selectMerchant('generic_store', { customLabel: state.searchQuery.trim() });
    });
    return;
  }

  el.searchDropdown.innerHTML = results
    .map((m, idx) => {
      const isHigh = Number(m.default_rule?.headline_rate || 0) >= 8;
      return `
        <button type="button" class="search-option ${idx === state.searchHighlightIndex ? 'is-highlighted' : ''}" data-id="${escapeHtml(m.id)}" role="option">
          <div class="search-option-left">
            <span class="search-option-name">${escapeHtml(m.name)}</span>
            <span class="search-option-cat">${escapeHtml(m.category)}</span>
          </div>
          <span class="search-option-rate ${isHigh ? 'is-high' : ''}">${escapeHtml(m.default_rule?.headline_rate || '1.0')}%</span>
        </button>
      `;
    })
    .join('');

  el.searchDropdown.querySelectorAll('.search-option').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => selectMerchant(btn.dataset.id));
  });
}

function getHeroStatusPillText(merchant, rule) {
  if (rule.isSpecialActive) {
    return rule.isActual20thToday ? '毎月20日 特例' : '20日プレビュー';
  }
  const badge = merchant.badge || '';
  if (badge.includes('対象外')) return 'Olive 対象外';
  return '';
}

function renderHero(merchant, rule) {
  const displayName = state.activeCustomLabel || merchant.name;
  const statusPill = getHeroStatusPillText(merchant, rule);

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

  const noteHtml = rule.step2_caution
    ? `
      <div class="step-note">
        ${icon('alertCircle', 'icon-xs')}
        <span>${escapeHtml(rule.step2_caution)}</span>
      </div>
    `
    : '';

  const altHtml = rule.alt_note
    ? `
      <div class="hero-footnote">
        ${icon('shieldCheck', 'icon-xs')}
        <span>${escapeHtml(rule.alt_note)}</span>
      </div>
    `
    : '';

  el.heroCard.innerHTML = `
    <span class="glass-refract-rim" aria-hidden="true"></span>

    <div class="hero-header">
      <div class="hero-store-meta">
        <div class="hero-store-row">
          <h1 class="hero-store-name">${escapeHtml(displayName)}</h1>
          ${state.activeDistance !== null ? `<span class="hero-distance">${state.activeDistance}m</span>` : ''}
        </div>
        <p class="hero-category">${escapeHtml(merchant.category)}</p>
      </div>
      ${statusPill ? `<span class="hero-status-pill">${escapeHtml(statusPill)}</span>` : ''}
    </div>

    <div class="hero-rate-row">
      <div class="hero-rate-value">
        <span class="rate-number">${escapeHtml(rule.headline_rate)}</span><span class="rate-unit">${escapeHtml(rule.rate_unit || '%')}</span>
      </div>
      <div class="hero-rate-meta">
        <span class="rate-label">${escapeHtml(rule.rate_label || '最大還元率')}</span>
        <span class="rate-breakdown">${escapeHtml(rule.rate_breakdown || '')}</span>
      </div>
    </div>

    ${specialBanner}

    <div class="hero-step-list">
      <div class="hero-step ${rule.step1_optional ? 'is-optional' : ''}">
        <div class="step-meta">
          <span class="step-num">01</span>
          <span class="step-role">提示</span>
        </div>
        <div class="step-body">
          <p class="step-title">${escapeHtml(rule.step1_title)}</p>
          <p class="step-detail">${escapeHtml(rule.step1_detail)}</p>
        </div>
      </div>

      <div class="hero-step is-primary">
        <div class="step-meta">
          <span class="step-num">02</span>
          <span class="step-role">決済</span>
        </div>
        <div class="step-body">
          <p class="step-title">${escapeHtml(rule.step2_title)}</p>
          <p class="step-detail">${escapeHtml(rule.step2_detail)}</p>
          ${noteHtml}
        </div>
      </div>
    </div>

    ${altHtml}
  `;

  el.heroCard.querySelector('#toggle20thBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.preview20th = !state.preview20th;
    pulseGlassRefraction(4.6, 320);
    renderAll({ animateLens: false });
  });
}

function renderCampaigns(merchant, rule) {
  const matched = filterCampaignsForMerchant(state.campaignsData, merchant, rule);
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

  el.campaignsList.innerHTML = matched
    .map((item) => {
      const hasStart = Boolean(item.start_date);
      const hasEnd = Boolean(item.end_date);
      const periodText =
        hasStart && hasEnd
          ? `${formatShortDate(item.start_date)} – ${formatShortDate(item.end_date)}`
          : hasEnd
          ? `〜 ${formatShortDate(item.end_date)}`
          : hasStart
          ? `${formatShortDate(item.start_date)} 〜`
          : '開催中・常設';
      const remainingText =
        typeof item.daysRemaining === 'number'
          ? item.daysRemaining === 0
            ? '本日終了'
            : `あと${item.daysRemaining}日`
          : '';
      const launchApp = item.launch_app_id ? getAppById(item.launch_app_id) : null;
      const actionsHtml = launchApp
        ? `
            <div class="campaign-actions">
              <a
                class="campaign-link"
                data-liquid="pill"
                data-campaign-app-id="${escapeHtml(launchApp.id)}"
                data-fallback-url="${escapeHtml(item.url)}"
                href="${escapeHtml(buildAndroidIntentUri(launchApp, item.url))}"
              >
                ${icon('smartphone', 'icon-2xs')}
                <span>${escapeHtml(item.action_label || `${launchApp.short_name}で開く`)}</span>
              </a>
              <a class="campaign-link is-secondary" data-liquid="pill" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">
                <span>詳細Web</span>
                ${icon('externalLink', 'icon-2xs')}
              </a>
            </div>
          `
        : `
            <a class="campaign-link" data-liquid="pill" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">
              <span>${escapeHtml(item.action_label || '公式ページ')}</span>
              ${icon('externalLink', 'icon-2xs')}
            </a>
          `;
      return `
        <article class="campaign-card liquid-glass" data-liquid="card">
          <span class="glass-refract-rim" aria-hidden="true"></span>
          <div class="campaign-top">
            <div class="campaign-labels">
              <span class="glass-tag">${escapeHtml(item.source_label)}</span>
              <span class="glass-tag ${item.requires_entry ? 'is-emphasized' : ''}">${escapeHtml(item.entry_label || (item.requires_entry ? '要エントリー' : 'エントリー不要'))}</span>
            </div>
            <span class="campaign-benefit">${escapeHtml(item.benefit_summary)}</span>
          </div>

          <h3 class="campaign-title">${escapeHtml(item.title)}</h3>
          <p class="campaign-desc">${escapeHtml(item.description)}</p>

          <div class="campaign-footer">
            <div class="campaign-period">
              ${icon('calendar', 'icon-2xs')}
              <span>${escapeHtml(periodText)}</span>
              ${remainingText ? `<span class="period-left">${escapeHtml(remainingText)}</span>` : ''}
            </div>
            ${actionsHtml}
          </div>
        </article>
      `;
    })
    .join('');

  el.campaignsList.querySelectorAll('[data-campaign-app-id]').forEach((link) => {
    const app = getAppById(link.dataset.campaignAppId);
    if (!app) return;
    const fallbackUrl = link.dataset.fallbackUrl || '';
    link.addEventListener('click', (event) => handleAppLaunch(event, app, showToast, fallbackUrl));
  });
}

function initDock() {
  if (state.dockInitialized) return;
  const fixedApps = FIXED_DOCK_APP_IDS.map((id) => getAppById(id)).filter(Boolean);

  el.dockScroll.innerHTML = fixedApps
    .map((app) => {
      const intentUri = buildAndroidIntentUri(app);
      return `
        <a
          href="${escapeHtml(intentUri)}"
          class="dock-item"
          data-liquid="dock"
          data-app-id="${escapeHtml(app.id)}"
          aria-label="${escapeHtml(app.name)}を起動"
        >
          <span class="dock-icon">
            ${icon(app.icon || 'smartphone')}
          </span>
          <span class="dock-label">${escapeHtml(app.short_name)}</span>
          <span class="dock-dot-slot" aria-hidden="true">
            <span class="dock-rec-dot"></span>
          </span>
        </a>
      `;
    })
    .join('');

  el.dockScroll.querySelectorAll('.dock-item').forEach((link) => {
    const app = getAppById(link.dataset.appId);
    if (!app) return;
    link.addEventListener('click', (event) => {
      moveSlidingLens(el.dockLens, link, { animate: true, stretch: true });
      state.lastDockActiveId = app.id;
      handleAppLaunch(event, app, showToast);
    });
  });

  state.dockInitialized = true;
}

function syncDock(rule, animateLens = false) {
  initDock();
  const recommended = Array.isArray(rule.recommended_apps) ? rule.recommended_apps : [];
  const fixedSet = new Set(FIXED_DOCK_APP_IDS);
  const recMap = new Map(recommended.map((entry) => [entry.app_id, entry]));

  const primaryCandidates = recommended.filter(
    (r) => fixedSet.has(r.app_id) && (r.step_tag === 'STEP 2' || r.step_tag === 'STEP 1/2')
  );
  const primarySet = new Set(primaryCandidates.map((r) => r.app_id));
  const lensTargetRec =
    primaryCandidates[0] || recommended.find((r) => fixedSet.has(r.app_id)) || null;
  const lensTargetId = lensTargetRec?.app_id || null;

  el.dockScroll.querySelectorAll('.dock-item').forEach((item) => {
    const appId = item.dataset.appId;
    const isRec = recMap.has(appId);
    const isPrimary = primarySet.has(appId);
    item.classList.toggle('is-recommended', isRec);
    item.classList.toggle('is-primary', isPrimary);
  });

  const targetEl = lensTargetId
    ? el.dockScroll.querySelector(`.dock-item[data-app-id="${CSS.escape(lensTargetId)}"]`)
    : null;
  moveSlidingLens(el.dockLens, targetEl, {
    animate: animateLens && state.lastDockActiveId !== lensTargetId,
    stretch: true
  });
  state.lastDockActiveId = lensTargetId;
}

function renderAll(options = {}) {
  const { animateLens = false } = options;
  const merchant = getMerchantById(state.activeMerchantId);
  if (!merchant) return;
  const rule = resolveMerchantRule(merchant, { preview20th: state.preview20th });

  renderLocationPill();
  renderNearbyPanel();
  syncShortcuts(animateLens);
  renderSearchDropdown();
  renderHero(merchant, rule);
  renderCampaigns(merchant, rule);
  syncDock(rule, animateLens);
}

async function triggerGeoLookup() {
  state.geoStatus = 'loading';
  state.geoMessage = '';
  state.nearbyOpen = true;
  renderLocationPill();
  renderNearbyPanel();

  const result = await findNearbyMerchants(state.rules.merchants, 100);
  if (!result.ok) {
    state.geoStatus = 'error';
    state.geoMessage = result.message;
    state.nearbyCandidates = [];
    renderLocationPill();
    renderNearbyPanel();
    return;
  }

  state.nearbyCandidates = result.candidates;
  state.geoStatus = result.candidates.length > 0 ? 'ready' : 'empty';

  if (result.candidates.length > 0) {
    const top = result.candidates[0];
    state.activeMerchantId = top.merchantId;
    state.activeCustomLabel = top.isMatchedRule ? null : top.displayName;
    state.activeDistance = top.distance;
    state.preview20th = false;
  }

  renderAll({ animateLens: true });
}

function bindEvents() {
  el.locationPill.addEventListener('click', () => {
    if (state.geoStatus === 'idle' || state.geoStatus === 'error') {
      triggerGeoLookup();
      return;
    }
    state.nearbyOpen = !state.nearbyOpen;
    renderLocationPill();
    renderNearbyPanel();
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
    const results = searchMerchants(state.rules, state.searchQuery);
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
      const target = results[state.searchHighlightIndex >= 0 ? state.searchHighlightIndex : 0];
      if (target) {
        selectMerchant(target.id);
      } else if (state.searchQuery.trim()) {
        selectMerchant('generic_store', { customLabel: state.searchQuery.trim() });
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
    const activeDock = el.dockScroll?.querySelector(
      state.lastDockActiveId ? `.dock-item[data-app-id="${CSS.escape(state.lastDockActiveId)}"]` : '.dock-item'
    );
    if (activeDock) moveSlidingLens(el.dockLens, activeDock, { animate: false });
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore SW registration failure on unsupported local origins
    });
  }
}

async function init() {
  el.brandIcon = document.getElementById('brandIcon');
  el.locationPill = document.getElementById('locationPill');
  el.searchWrap = document.getElementById('searchWrap');
  el.searchIcon = document.getElementById('searchIcon');
  el.searchInput = document.getElementById('searchInput');
  el.searchClearBtn = document.getElementById('searchClearBtn');
  el.searchDropdown = document.getElementById('searchDropdown');
  el.shortcutsScroll = document.getElementById('shortcutsScroll');
  el.shortcutLens = document.getElementById('shortcutLens');
  el.shortcuts = document.getElementById('shortcuts');
  el.nearbyPanel = document.getElementById('nearbyPanel');
  el.heroCard = document.getElementById('heroCard');
  el.campaignsHeader = document.getElementById('campaignsHeader');
  el.campaignsList = document.getElementById('campaignsList');
  el.dockLens = document.getElementById('dockLens');
  el.dockScroll = document.getElementById('dockScroll');
  el.toast = document.getElementById('toast');

  el.brandIcon.innerHTML = icon('prism', 'brand-svg');
  el.searchIcon.innerHTML = icon('search', 'icon-sm');
  el.searchClearBtn.innerHTML = icon('x', 'icon-xs');

  initLiquidInteractions(document);

  try {
    const [rulesRes, campRes] = await Promise.all([
      fetch('./data/rules.json'),
      fetch('./data/campaigns.json')
    ]);
    state.rules = await rulesRes.json();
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

  let initialId = state.rules.default_merchant_id || 'seven_eleven';
  let initialCustomLabel = null;
  try {
    const savedId = localStorage.getItem(STORAGE_KEY_MERCHANT);
    const savedLabel = localStorage.getItem(STORAGE_KEY_POI_LABEL);
    if (savedId && getMerchantById(savedId)) {
      initialId = savedId;
      initialCustomLabel = savedLabel || null;
    }
  } catch {
    // Ignore storage access errors
  }

  state.activeMerchantId = initialId;
  state.activeCustomLabel = initialCustomLabel;

  bindEvents();
  renderAll({ animateLens: false });

  // Wait for fonts so sliding lens width aligns precisely with Inter / Noto Sans JP
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      syncShortcuts(false);
      const activeDock = state.lastDockActiveId
        ? el.dockScroll.querySelector(`.dock-item[data-app-id="${CSS.escape(state.lastDockActiveId)}"]`)
        : null;
      if (activeDock) moveSlidingLens(el.dockLens, activeDock, { animate: false });
    });
  }

  registerServiceWorker();
}

init();
