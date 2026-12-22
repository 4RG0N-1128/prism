/**
 * Local persistence store for Prism settings, custom merchants, theme, and optional local-only API key.
 */

export const STORAGE_KEYS = {
  theme: 'prism:theme',
  storeConfig: 'prism:store_config',
  shortcutSort: 'prism:shortcut_sort',
  lastMerchant: 'prism:last_merchant_id',
  lastPoiLabel: 'prism:last_poi_label',
  geminiApiKey: 'prism:gemini_api_key',
  aiCache: 'prism:ai_lookup_cache_v1'
};

const VALID_VPOINT_TARGETS = new Set(['vpoint', 'vpoint_pay', 'vpass']);

export function normalizeVpointDockTarget(value) {
  return VALID_VPOINT_TARGETS.has(value) ? value : 'vpoint';
}

export const PAYMENT_PRESETS = {
  olive_credit: {
    label: 'Olive タッチ (8%)',
    baseRate: 8.0,
    method: 'olive_credit',
    step2Title: 'Olive スマホタッチ決済',
    step2Detail: 'Google ウォレットの Visa のタッチ決済（クレジットモード）で支払う。',
    caution: 'カード現物タッチ・iD決済・差し込み決済は 8.0% 対象外',
    appId: 'google_wallet'
  },
  rakuten_card: {
    label: '楽天カード (1%)',
    baseRate: 1.0,
    method: 'rakuten_card',
    step2Title: '楽天カードで決済',
    step2Detail: '基本還元率 1.0% の楽天カード（タッチまたは差し込み）で支払う。',
    caution: 'Olive 対象外店舗では楽天カードを優先',
    appId: 'google_wallet'
  },
  rakuten_pay: {
    label: '楽天ペイ (1.5%)',
    baseRate: 1.5,
    method: 'rakuten_pay',
    step2Title: '楽天ペイでコード決済',
    step2Detail: '楽天カード経由の楽天キャッシュ払いで支払う。',
    caution: '店舗によって対象外・還元率条件あり',
    appId: 'rakuten_pay'
  },
  paypay: {
    label: 'PayPay (0.5%)',
    baseRate: 0.5,
    method: 'paypay',
    step2Title: 'PayPay でコード決済',
    step2Detail: 'クーポンがある場合は決済前に必ず獲得してから支払う。',
    caution: 'クーポン未配布時は楽天カード（1.0%）がお得',
    appId: 'paypay'
  }
};

export const POINT_PRESETS = {
  none: { label: 'なし', rate: 0, method: null, appId: null, name: '' },
  rakuten_point: { label: '楽天ポイント', rate: 0.5, method: 'rakuten_point', appId: 'rakuten_pay', name: '楽天ポイント' },
  dpoint: { label: 'dポイント', rate: 0.5, method: 'dpoint', appId: 'dpoint', name: 'dポイント' },
  vpoint: { label: 'Vポイント', rate: 0.5, method: 'vpoint', appId: 'vpoint', name: 'Vポイント' },
  ponta: { label: 'Ponta', rate: 0.5, method: 'ponta', appId: 'ponta', name: 'Ponta' }
};

export function loadTheme() {
  try {
    const val = localStorage.getItem(STORAGE_KEYS.theme);
    if (val === 'dark' || val === 'light' || val === 'system') return val;
  } catch {
    // ignore
  }
  return 'dark';
}

export function saveTheme(theme) {
  try {
    localStorage.setItem(STORAGE_KEYS.theme, theme);
  } catch {
    // ignore
  }
}

export function resolveEffectiveTheme(theme) {
  if (theme === 'light' || theme === 'dark') return theme;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function applyTheme(theme) {
  const effective = resolveEffectiveTheme(theme);
  document.documentElement.dataset.theme = effective;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', effective === 'light' ? '#EEF3F9' : '#060911');
  }
  return effective;
}

export function loadShortcutSort() {
  try {
    const val = localStorage.getItem(STORAGE_KEYS.shortcutSort);
    if (val === 'nearest' || val === 'custom') return val;
  } catch {
    // ignore
  }
  return 'custom';
}

export function saveShortcutSort(sortMode) {
  try {
    localStorage.setItem(STORAGE_KEYS.shortcutSort, sortMode);
  } catch {
    // ignore
  }
}

export function loadGeminiApiKey() {
  try {
    return String(localStorage.getItem(STORAGE_KEYS.geminiApiKey) || '').trim();
  } catch {
    return '';
  }
}

export function saveGeminiApiKey(key) {
  try {
    const trimmed = String(key || '').trim();
    if (!trimmed) {
      localStorage.removeItem(STORAGE_KEYS.geminiApiKey);
    } else {
      localStorage.setItem(STORAGE_KEYS.geminiApiKey, trimmed);
    }
  } catch {
    // ignore
  }
}

export function hasGeminiApiKey() {
  return loadGeminiApiKey().length > 0;
}

export function loadStoreConfig(defaultShortcuts = []) {
  const fallback = {
    shortcutOrder: [...defaultShortcuts],
    hiddenIds: [],
    customMerchants: [],
    vpointDockTarget: 'vpoint'
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.storeConfig);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      shortcutOrder: Array.isArray(parsed.shortcutOrder) && parsed.shortcutOrder.length > 0
        ? parsed.shortcutOrder.filter((id) => typeof id === 'string')
        : [...defaultShortcuts],
      hiddenIds: Array.isArray(parsed.hiddenIds)
        ? parsed.hiddenIds.filter((id) => typeof id === 'string')
        : [],
      customMerchants: Array.isArray(parsed.customMerchants) ? parsed.customMerchants : [],
      vpointDockTarget: normalizeVpointDockTarget(parsed.vpointDockTarget)
    };
  } catch {
    return fallback;
  }
}

export function saveStoreConfig(config) {
  try {
    localStorage.setItem(STORAGE_KEYS.storeConfig, JSON.stringify(config));
  } catch {
    // ignore
  }
}

export function resetStoreConfig(defaultShortcuts = []) {
  const fresh = {
    shortcutOrder: [...defaultShortcuts],
    hiddenIds: [],
    customMerchants: [],
    vpointDockTarget: 'vpoint'
  };
  saveStoreConfig(fresh);
  return fresh;
}

export function buildCustomMerchantRecord(formInput) {
  const name = String(formInput.name || '').trim();
  const shortName = String(formInput.shortName || '').trim() || name.slice(0, 6);
  const category = String(formInput.category || '').trim() || 'マイ店舗';
  const payPreset = PAYMENT_PRESETS[formInput.paymentKey] || PAYMENT_PRESETS.rakuten_card;
  const ptPreset = POINT_PRESETS[formInput.pointKey] || POINT_PRESETS.none;
  const ptRate = ptPreset.method ? Number(formInput.pointRate ?? ptPreset.rate) : 0;
  const computedRate = payPreset.baseRate + ptRate;
  const rawRate = formInput.rate !== '' && formInput.rate !== null && formInput.rate !== undefined
    ? Number(formInput.rate)
    : computedRate;
  const headlineRate = Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 50
    ? rawRate.toFixed(1)
    : computedRate.toFixed(1);
  const memo = String(formInput.memo || '').trim();

  const paymentMethods = [payPreset.method];
  if (payPreset.method === 'olive_credit') paymentMethods.push('vpoint');
  if (ptPreset.method && !paymentMethods.includes(ptPreset.method)) {
    paymentMethods.push(ptPreset.method);
  }

  const recommendedApps = [];
  if (ptPreset.appId) {
    recommendedApps.push({ app_id: ptPreset.appId, step_tag: 'STEP 1' });
  }
  if (!recommendedApps.some((a) => a.app_id === payPreset.appId)) {
    recommendedApps.push({ app_id: payPreset.appId, step_tag: 'STEP 2' });
  }

  const breakdownParts = [`${payPreset.label.split(' ')[0]} ${payPreset.baseRate.toFixed(1)}%`];
  if (ptPreset.method && ptRate > 0) {
    breakdownParts.push(`${ptPreset.name}提示 ${ptRate.toFixed(1)}%`);
  }

  const id = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  return {
    id,
    isCustom: true,
    name,
    short_name: shortName,
    category,
    keywords: [name, shortName, category].filter(Boolean),
    badge: 'マイ店舗',
    default_rule: {
      headline_rate: headlineRate,
      rate_unit: '%',
      rate_label: '基本還元率',
      rate_breakdown: breakdownParts.join(' ＋ '),
      step1_title: ptPreset.method ? `${ptPreset.name}カードを提示` : 'ポイント提示不要',
      step1_detail: ptPreset.method
        ? `会計前に ${ptPreset.name} バーコードを提示（${ptRate.toFixed(1)}% 想定）。`
        : '共通ポイント提示はなしの設定です。',
      step1_optional: !ptPreset.method,
      step2_title: payPreset.step2Title,
      step2_detail: payPreset.step2Detail,
      step2_caution: payPreset.caution,
      alt_note: memo,
      payment_methods: paymentMethods,
      recommended_apps: recommendedApps
    }
  };
}

export function buildMergedRules(baseRules, storeConfig) {
  const customMerchants = Array.isArray(storeConfig?.customMerchants) ? storeConfig.customMerchants : [];
  const mergedMerchants = [...(baseRules?.merchants || []), ...customMerchants];
  const validIds = new Set(mergedMerchants.map((m) => m.id));

  const order = [];
  const seen = new Set();

  for (const id of storeConfig?.shortcutOrder || []) {
    if (validIds.has(id) && !seen.has(id)) {
      order.push(id);
      seen.add(id);
    }
  }
  for (const id of baseRules?.shortcuts || []) {
    if (validIds.has(id) && !seen.has(id)) {
      order.push(id);
      seen.add(id);
    }
  }
  for (const m of customMerchants) {
    if (!seen.has(m.id)) {
      order.push(m.id);
      seen.add(m.id);
    }
  }

  return {
    ...baseRules,
    merchants: mergedMerchants,
    shortcuts: order
  };
}
