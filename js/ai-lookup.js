import { normalizeText } from './engine.js';
import { STORAGE_KEYS } from './store.js';

const AI_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const AI_CACHE_MAX_ENTRIES = 60;
const INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1/interactions';
const PRIMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-4-hydrogen';

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    store_name: { type: 'string' },
    category: { type: 'string' },
    cash_only: { type: 'boolean' },
    best_payment: {
      type: 'string',
      enum: ['olive_touch_8', 'rakuten_card', 'rakuten_pay', 'paypay', 'cash']
    },
    present_point: {
      type: 'string',
      enum: ['none', 'rakuten_point', 'dpoint', 'vpoint', 'ponta']
    },
    point_rate: { type: 'number' },
    effective_rate: { type: 'number' },
    summary: { type: 'string' },
    caution: { type: 'string' }
  },
  required: [
    'store_name',
    'category',
    'cash_only',
    'best_payment',
    'present_point',
    'point_rate',
    'effective_rate',
    'summary',
    'caution'
  ]
};

const POINT_META = {
  none: { label: '', appId: null },
  rakuten_point: { label: '楽天ポイント', appId: 'rakuten_pay' },
  dpoint: { label: 'dポイント', appId: 'dpoint' },
  vpoint: { label: 'Vポイント', appId: 'vpoint' },
  ponta: { label: 'Pontaポイント', appId: 'ponta' }
};

function readRawCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.aiCache);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawCache(cacheObj) {
  try {
    localStorage.setItem(STORAGE_KEYS.aiCache, JSON.stringify(cacheObj));
  } catch {
    // ignore quota errors
  }
}

function pruneCache(cacheObj) {
  const now = Date.now();
  const entries = Object.entries(cacheObj).filter(([, entry]) => {
    return entry && typeof entry.savedAt === 'number' && now - entry.savedAt < AI_CACHE_TTL_MS && entry.merchant;
  });
  entries.sort((a, b) => b[1].savedAt - a[1].savedAt);
  const trimmed = entries.slice(0, AI_CACHE_MAX_ENTRIES);
  return Object.fromEntries(trimmed);
}

export function getAiCacheCount() {
  const cleaned = pruneCache(readRawCache());
  writeRawCache(cleaned);
  return Object.keys(cleaned).length;
}

export function clearAiMerchantCache() {
  try {
    localStorage.removeItem(STORAGE_KEYS.aiCache);
  } catch {
    // ignore
  }
}

export function getCachedAiMerchant(storeName) {
  const key = normalizeText(storeName);
  if (!key) return null;
  const cleaned = pruneCache(readRawCache());
  writeRawCache(cleaned);
  const entry = cleaned[key];
  return entry?.merchant || null;
}

export function searchCachedAiMerchants(query) {
  const q = normalizeText(query);
  const cleaned = pruneCache(readRawCache());
  writeRawCache(cleaned);
  const list = Object.values(cleaned)
    .map((e) => e.merchant)
    .filter(Boolean);
  if (!q) return [];
  return list.filter((m) => {
    const nameNorm = normalizeText(m.name);
    const shortNorm = normalizeText(m.short_name);
    return nameNorm.includes(q) || shortNorm.includes(q) || (nameNorm.length >= 2 && q.includes(nameNorm));
  });
}

function saveCachedAiMerchant(queryKey, merchant) {
  if (!queryKey || !merchant) return;
  const current = pruneCache(readRawCache());
  current[queryKey] = {
    savedAt: Date.now(),
    merchant
  };
  writeRawCache(pruneCache(current));
}

function extractTextAndCitation(data) {
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  let text = '';
  let sourceUrl = '';
  let sourceTitle = '';

  for (const step of steps) {
    if (step?.type !== 'model_output') continue;
    const contents = Array.isArray(step.content) ? step.content : [];
    for (const item of contents) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        text += item.text;
        if (!sourceUrl && Array.isArray(item.annotations)) {
          const cit = item.annotations.find((a) => a?.type === 'url_citation' && a.url);
          if (cit) {
            sourceUrl = cit.url;
            sourceTitle = cit.title || '';
          }
        }
      }
    }
  }

  return { text: text.trim(), sourceUrl, sourceTitle };
}

function safeParseJsonText(rawText) {
  if (!rawText) throw new Error('AIの応答が空でした');
  try {
    return JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]);
    }
    throw new Error('AI応答のJSON解析に失敗しました');
  }
}

export function convertAiResultToMerchant(raw, queryName, citation = {}) {
  const normKey = normalizeText(queryName) || normalizeText(raw?.store_name) || Date.now().toString(36);
  const storeName = String(raw?.store_name || queryName || '店舗').trim();
  const shortName = storeName.slice(0, 7);
  const category = String(raw?.category || '一般店舗').trim();
  const cashOnly = Boolean(raw?.cash_only) || raw?.best_payment === 'cash';
  const ptKey = POINT_META[raw?.present_point] ? raw.present_point : 'none';
  const ptMeta = POINT_META[ptKey];
  const ptRate = ptKey === 'none' ? 0 : Math.max(0, Math.min(5, Number(raw?.point_rate) || 0.5));
  const rawSummary = String(raw?.summary || '').trim();
  const rawCaution = String(raw?.caution || '').trim();

  let bestPay = cashOnly ? 'cash' : raw?.best_payment;
  if (!['olive_touch_8', 'rakuten_card', 'rakuten_pay', 'paypay', 'cash'].includes(bestPay)) {
    bestPay = 'rakuten_card';
  }

  let baseRate = 1.0;
  let step2Title = '楽天カードで決済';
  let step2Detail = rawSummary || 'クレカ対応店のため通常 1.0% の楽天カードを優先。';
  let step2Caution = rawCaution || 'Olive は対象外店舗だと 0.5% 還元になるため注意';
  const paymentMethods = [];
  const recommendedApps = [];

  if (bestPay === 'cash') {
    baseRate = 0;
    step2Title = '現金で支払い（キャッシュレス非対応の可能性）';
    step2Detail = rawSummary || '現金のみ、またはキャッシュレス非対応の店舗の可能性があります。念のため店頭掲示をご確認ください。';
    step2Caution = rawCaution || '店頭レジで PayPay・クレカ可否を確認';
  } else if (bestPay === 'olive_touch_8') {
    baseRate = 8.0;
    step2Title = 'Olive スマホタッチ決済';
    step2Detail = rawSummary || 'Google ウォレットの Visa のタッチ決済（クレジットモード）で支払う。';
    step2Caution = rawCaution || 'カード現物タッチ・iD決済・差し込み決済は 8.0% 対象外';
    paymentMethods.push('olive_credit', 'vpoint');
    recommendedApps.push({ app_id: 'google_wallet', step_tag: 'STEP 2' });
  } else if (bestPay === 'rakuten_pay') {
    baseRate = 1.0;
    step2Title = '楽天ペイでコード決済';
    step2Detail = rawSummary || '楽天ペイ（楽天カード経由チャージ等）で支払い。';
    step2Caution = rawCaution || '対象外・還元率条件を決済前に確認';
    paymentMethods.push('rakuten_pay', 'rakuten_card');
    recommendedApps.push({ app_id: 'rakuten_pay', step_tag: 'STEP 2' });
  } else if (bestPay === 'paypay') {
    baseRate = 0.5;
    step2Title = 'PayPay でコード決済';
    step2Detail = rawSummary || 'QR決済のみ対応・またはクーポン対象の可能性あり。';
    step2Caution = rawCaution || 'クレカが使える場合は楽天カード（1.0%）を優先';
    paymentMethods.push('paypay');
    recommendedApps.push({ app_id: 'paypay', step_tag: 'STEP 2' });
  } else {
    baseRate = 1.0;
    step2Title = '楽天カードで決済';
    step2Detail = rawSummary || 'クレカ対応店のため基本 1.0% の楽天カードを優先。';
    step2Caution = rawCaution || 'Olive は対象外店舗だと 0.5% 還元になるため注意';
    paymentMethods.push('rakuten_card', 'paypay');
    recommendedApps.push({ app_id: 'google_wallet', step_tag: 'STEP 2' });
  }

  if (ptKey !== 'none') {
    if (!paymentMethods.includes(ptKey)) paymentMethods.push(ptKey);
    if (ptMeta.appId && !recommendedApps.some((a) => a.app_id === ptMeta.appId)) {
      recommendedApps.unshift({ app_id: ptMeta.appId, step_tag: 'STEP 1' });
    }
  }

  const computedTotal = Math.round((baseRate + ptRate) * 10) / 10;
  const aiRate = Number(raw?.effective_rate);
  const headlineNum = cashOnly
    ? ptRate
    : Number.isFinite(aiRate) && aiRate >= baseRate && aiRate <= 25
    ? Math.round(aiRate * 10) / 10
    : computedTotal;

  const breakdownParts = [];
  if (bestPay === 'cash') {
    breakdownParts.push('現金のみ想定 0.0%');
  } else if (bestPay === 'olive_touch_8') {
    breakdownParts.push('Oliveタッチ 8.0%');
  } else if (bestPay === 'rakuten_pay') {
    breakdownParts.push('楽天ペイ 1.0%');
  } else if (bestPay === 'paypay') {
    breakdownParts.push('PayPay 0.5%');
  } else {
    breakdownParts.push('楽天カード 1.0%');
  }
  if (ptKey !== 'none' && ptRate > 0) {
    breakdownParts.push(`${ptMeta.label}提示 ${ptRate.toFixed(1)}%`);
  }

  const merchant = {
    id: `ai_${normKey}`,
    isAiResult: true,
    aiQuery: String(queryName || storeName).trim(),
    aiSourceUrl: citation.sourceUrl || '',
    aiSourceTitle: citation.sourceTitle || '',
    aiCheckedAt: new Date().toISOString(),
    aiCashOnly: cashOnly,
    name: storeName,
    short_name: shortName,
    category,
    keywords: [storeName, shortName, String(queryName || '').trim()].filter(Boolean),
    badge: 'AI調査済',
    default_rule: {
      headline_rate: headlineNum.toFixed(1),
      rate_unit: '%',
      rate_label: cashOnly ? '現金のみ想定' : 'AI判定 還元率',
      rate_breakdown: breakdownParts.join(' ＋ '),
      step1_title: ptKey !== 'none' ? `${ptMeta.label}カードを提示` : 'ポイント提示不要',
      step1_detail: ptKey !== 'none'
        ? `会計前に ${ptMeta.label} のバーコードを提示（${ptRate.toFixed(1)}% 想定）。`
        : '共通4大ポイント非対応または情報未確認のため提示不要。',
      step1_optional: ptKey === 'none',
      step2_title: step2Title,
      step2_detail: step2Detail,
      step2_caution: step2Caution,
      alt_note: citation.sourceTitle
        ? `AI調査結果（7日間キャッシュ） · 参照: ${citation.sourceTitle} — 店頭掲示もご確認ください`
        : 'AI調査結果（7日間キャッシュ） — 店舗ごとに仕様が異なる場合があるため店頭掲示もご確認ください',
      payment_methods: paymentMethods,
      recommended_apps: recommendedApps
    }
  };

  return merchant;
}

async function callInteractionsApi(model, thinkingLevel, prompt, apiKey) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 16000);
  try {
    const res = await fetch(INTERACTIONS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        model,
        store: false,
        input: prompt,
        tools: [{ type: 'google_search' }],
        generation_config: {
          thinking_level: thinkingLevel,
          max_output_tokens: 450
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: RESPONSE_SCHEMA
        }
      }),
      signal: controller.signal
    });

    if (!res.ok) {
      let errMsg = `Gemini API HTTP ${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody?.error?.message) {
          errMsg = errBody.error.message;
        }
      } catch {
        // ignore body parse failure
      }
      const err = new Error(errMsg);
      err.status = res.status;
      throw err;
    }

    return await res.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function lookupMerchantWithGemini(storeName, apiKey, options = {}) {
  const cleanedName = String(storeName || '').trim();
  const cleanedKey = String(apiKey || '').trim();
  if (!cleanedName) {
    throw new Error('店舗名が空です。');
  }
  if (!cleanedKey) {
    const err = new Error('Gemini API キーが未設定です。設定画面から登録してください。');
    err.code = 'MISSING_KEY';
    throw err;
  }

  const normKey = normalizeText(cleanedName);
  if (!options.forceRefresh && normKey) {
    const cached = getCachedAiMerchant(cleanedName);
    if (cached) {
      return { merchant: cached, fromCache: true };
    }
  }

  const prompt = [
    `日本の店舗「${cleanedName}」で使えるキャッシュレス決済と4大共通ポイント（楽天・d・V・Ponta）を簡潔に確認し、次の構成で最適な支払い方法をJSON出力してください。`,
    `構成: 1)三井住友Oliveスマホタッチ(公式対象コンビニ・一部飲食のみ8.0%、対象外は0.5%) 2)楽天カード(クレカ可なら1.0%) 3)楽天ペイ(QR可なら1.0%) 4)PayPay(QRのみ個人店等0.5%) 5)提示ポイント(対応なら0.5〜1.0%)。`,
    `現金のみの可能性が高い店は cash_only=true, best_payment="cash", effective_rate=0 にしてください。Olive対象店か不明な店は絶対に olive_touch_8 にしないでください。summaryとcautionは各45文字以内の日本語。`
  ].join('\n');

  let data;
  try {
    data = await callInteractionsApi(PRIMARY_MODEL, 'minimal', prompt, cleanedKey);
  } catch (primaryErr) {
    // Fallback once only if primary model is unsupported / not found
    if (primaryErr?.status === 404 || (primaryErr?.status === 400 && /model/i.test(primaryErr.message || ''))) {
      data = await callInteractionsApi(FALLBACK_MODEL, 'low', prompt, cleanedKey);
    } else {
      throw primaryErr;
    }
  }

  const { text, sourceUrl, sourceTitle } = extractTextAndCitation(data);
  const parsed = safeParseJsonText(text);
  const merchant = convertAiResultToMerchant(parsed, cleanedName, { sourceUrl, sourceTitle });

  if (normKey) {
    saveCachedAiMerchant(normKey, merchant);
  }
  const actualNorm = normalizeText(merchant.name);
  if (actualNorm && actualNorm !== normKey) {
    saveCachedAiMerchant(actualNorm, merchant);
  }

  return { merchant, fromCache: false };
}
