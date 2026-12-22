/**
 * Pure deterministic rule matching, search, and effective-rate ranking engine.
 * Zero AI / LLM API usage.
 */

const STRIP_SYMBOLS_RE = /[\s\u3000\-‐‑‒–—―−ーｰ－﹣~〜～・･_'’‘"“”`´/／\\()（）[\]［］{}「」『』【】〈〉《》.,。、:：;；!！?？&＆+＋*＊#＃@＠|｜=＝^＾$＄%％<>＜＞]+/g;

export function normalizeText(input = '') {
  const nfkc = String(input || '').normalize('NFKC').toLowerCase();
  const kata = nfkc.replace(/[\u3041-\u3096]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60)
  );
  return kata.replace(STRIP_SYMBOLS_RE, '');
}

function isAsciiOnly(str = '') {
  return /^[a-z0-9]+$/.test(str);
}

function getMerchantTargetNorms(merchant) {
  const nameNorm = normalizeText(merchant?.name);
  const shortNorm = normalizeText(merchant?.short_name);
  const catNorm = normalizeText(merchant?.category);
  const kwRaw = [
    ...(Array.isArray(merchant?.keywords) ? merchant.keywords : []),
    ...(Array.isArray(merchant?.aliases) ? merchant.aliases : [])
  ];
  const kwNorms = kwRaw.map(normalizeText).filter(Boolean);
  const allMatchTargets = Array.from(new Set([nameNorm, shortNorm, ...kwNorms].filter(Boolean)));
  return { nameNorm, shortNorm, catNorm, kwNorms, allMatchTargets };
}

function scoreMerchantMatch(merchant, q) {
  if (!merchant || !q) return 0;
  const isGeneric = merchant.id === 'generic_store';
  const { nameNorm, shortNorm, catNorm, kwNorms, allMatchTargets } = getMerchantTargetNorms(merchant);

  if (allMatchTargets.includes(q)) {
    return 100;
  }
  if (allMatchTargets.some((t) => t.startsWith(q))) {
    return 85;
  }
  if (!isGeneric) {
    const prefixTargets = allMatchTargets.filter((t) => {
      const minLen = isAsciiOnly(t) ? 3 : 2;
      return t.length >= minLen && q.startsWith(t);
    });
    if (prefixTargets.length > 0) {
      const bestLen = Math.max(...prefixTargets.map((t) => t.length));
      return 75 + Math.min(10, bestLen);
    }
  }
  if (nameNorm.includes(q) || (shortNorm && shortNorm.includes(q))) {
    return 60;
  }
  if (kwNorms.some((k) => k.includes(q))) {
    return 50;
  }
  if (!isGeneric) {
    const revTargets = allMatchTargets.filter((t) => {
      const minLen = isAsciiOnly(t) ? 3 : 2;
      return t.length >= minLen && q.includes(t);
    });
    if (revTargets.length > 0) {
      const bestLen = Math.max(...revTargets.map((t) => t.length));
      return 45 + Math.min(10, bestLen);
    }
  }
  if (catNorm && catNorm.includes(q)) {
    return 30;
  }
  if (isGeneric && kwNorms.some((k) => k.length >= 2 && q.includes(k))) {
    return 20;
  }
  return 0;
}

export function searchMerchants(rules, query) {
  const merchants = rules?.merchants || [];
  const raw = String(query || '').trim();
  if (!raw) {
    return merchants.slice(0, 12);
  }
  const q = normalizeText(raw);
  if (!q) return merchants.slice(0, 12);

  const scored = [];
  for (const merchant of merchants) {
    const score = scoreMerchantMatch(merchant, q);
    if (score > 0) {
      scored.push({ merchant, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (Boolean(a.merchant.isAiResult) !== Boolean(b.merchant.isAiResult)) {
      return a.merchant.isAiResult ? 1 : -1;
    }
    return a.merchant.name.localeCompare(b.merchant.name, 'ja');
  });
  return scored.slice(0, 12).map((entry) => entry.merchant);
}

export function findBestLocalMerchant(rules, query) {
  const merchants = rules?.merchants || [];
  const q = normalizeText(query);
  if (!q) return null;

  let best = null;
  let bestScore = 0;

  for (const merchant of merchants) {
    if (!merchant || merchant.id === 'generic_store' || merchant.isAiResult) continue;
    const score = scoreMerchantMatch(merchant, q);
    if (score >= 45) {
      if (
        score > bestScore ||
        (score === bestScore && best && merchant.name.localeCompare(best.name, 'ja') < 0)
      ) {
        best = merchant;
        bestScore = score;
      }
    }
  }

  return best;
}

const GENERIC_SHARE_LABELS = new Set([
  'googleマップ',
  'googlemaps',
  '地図',
  'マップ',
  '場所を共有',
  '共有',
  'pinnedlocation',
  'droppedpin',
  'ピンをドロップ'
]);

const PREFECTURE_START_RE = /^(北海道|東京都|(大阪|京都)府|.{2,3}県)/;
const RATING_LINE_RE = /^\d(\.\d)?\s*[\u2605\u2606\u2B50]/;
const COORDS_ONLY_RE = /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/;

function cleanShareSegment(raw = '') {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/maps\.app\.goo\.gl\S*/gi, ' ');
  s = s.replace(/goo\.gl\/maps\S*/gi, ' ');
  s = s.replace(/〒\s*\d{3}-?\d{4}.*$/u, ' ');
  s = s.replace(/\s*[-|｜]\s*Google\s*(マップ|Maps)\s*$/i, ' ');
  s = s.replace(/^Google\s*(マップ|Maps)\s*[-|｜]\s*/i, ' ');
  s = s.replace(/Google\s*(マップ|Maps)/gi, ' ');
  s = s.replace(/を(チェック|共有).*$/u, ' ');
  s = s.replace(/^[\s「『"'“‘]+|[\s」』"'”’]+$/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (COORDS_ONLY_RE.test(s)) return '';
  const norm = normalizeText(s);
  if (!norm || GENERIC_SHARE_LABELS.has(norm)) return '';
  return s;
}

function extractCandidateFromUrl(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const placeMatch = u.pathname.match(/\/maps\/place\/([^/]+)/i);
    if (placeMatch && placeMatch[1]) {
      const decoded = decodeURIComponent(placeMatch[1].replace(/\+/g, ' '));
      const cleaned = cleanShareSegment(decoded);
      if (cleaned) return cleaned;
    }
    const qParam = u.searchParams.get('q') || u.searchParams.get('query');
    if (qParam) {
      const cleaned = cleanShareSegment(qParam);
      if (cleaned) return cleaned;
    }
  } catch {
    const placeMatch = trimmed.match(/\/maps\/place\/([^/?#]+)/i);
    if (placeMatch && placeMatch[1]) {
      try {
        const cleaned = cleanShareSegment(decodeURIComponent(placeMatch[1].replace(/\+/g, ' ')));
        if (cleaned) return cleaned;
      } catch {
        // ignore decode error
      }
    }
  }
  return '';
}

export function extractStoreNameFromShare({ title = '', text = '', url = '' } = {}) {
  const titleCandidate = cleanShareSegment(title);
  if (titleCandidate) {
    return titleCandidate;
  }

  const textLines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of textLines) {
    if (/^https?:\/\//i.test(line) || /^maps\.app\.goo\.gl/i.test(line)) continue;
    if (RATING_LINE_RE.test(line)) continue;
    if (/^〒\s*\d{3}-?\d{4}/.test(line)) continue;
    if (PREFECTURE_START_RE.test(line) && !/店$/.test(line)) continue;
    const head = line.split(/\s*[·|｜]\s*/)[0] || line;
    const cleaned = cleanShareSegment(head);
    if (cleaned) {
      return cleaned;
    }
  }

  const urlCandidate = extractCandidateFromUrl(url);
  if (urlCandidate) {
    return urlCandidate;
  }

  // Last resort: check URLs embedded inside text
  const embeddedUrl = String(text || '').match(/https?:\/\/\S+/i);
  if (embeddedUrl && embeddedUrl[0]) {
    const fromEmbedded = extractCandidateFromUrl(embeddedUrl[0]);
    if (fromEmbedded) return fromEmbedded;
  }

  return '';
}

export function resolveMerchantRule(merchant, options = {}) {
  const date = options.date instanceof Date ? options.date : new Date();
  const preview20th = Boolean(options.preview20th);
  const day = date.getDate();

  const specialRules = Array.isArray(merchant.special_rules) ? merchant.special_rules : [];
  const special20 = specialRules.find((r) => r.type === 'day_of_month' && r.day_of_month === 20);
  const activeSpecial = specialRules.find(
    (r) => r.type === 'day_of_month' && (r.day_of_month === day || (preview20th && r.day_of_month === 20))
  );

  if (activeSpecial) {
    return {
      ...merchant.default_rule,
      ...activeSpecial,
      badge: activeSpecial.badge || merchant.badge,
      isSpecialActive: true,
      isActual20thToday: activeSpecial.day_of_month === day,
      hasSpecialPreview: Boolean(special20),
      specialPreviewLabel: special20?.label || '毎月20日 特例'
    };
  }

  return {
    ...merchant.default_rule,
    badge: merchant.badge,
    isSpecialActive: false,
    isActual20thToday: false,
    hasSpecialPreview: Boolean(special20),
    specialPreviewLabel: special20?.label || '毎月20日 特例'
  };
}

function parseIsoDateLocal(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
}

export function filterCampaignsForMerchant(campaignsData, merchant, rule, todayDate = new Date()) {
  const list = Array.isArray(campaignsData?.campaigns) ? campaignsData.campaigns : [];
  const todayStart = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate());
  const merchantPayments = new Set(rule?.payment_methods || merchant?.default_rule?.payment_methods || []);

  const directList = [];
  const generalList = [];

  for (const item of list) {
    const endDt = parseIsoDateLocal(item.end_date);
    if (endDt && endDt < todayStart) {
      continue;
    }

    const hasExplicitMerchants = Array.isArray(item.merchant_ids) && item.merchant_ids.length > 0;
    const directMerchant = hasExplicitMerchants && item.merchant_ids.includes(merchant.id);
    const sameCategory = Array.isArray(item.categories) && item.categories.includes(merchant.category);
    const itemPayments = Array.isArray(item.payment_methods) ? item.payment_methods : [];
    const paymentOverlap = itemPayments.length === 0 || itemPayments.some((p) => merchantPayments.has(p));
    const isAllMerchants = Boolean(item.all_merchants);

    let relevance = 0;
    if (directMerchant) {
      relevance = 100;
    } else if (!hasExplicitMerchants && sameCategory && paymentOverlap) {
      relevance = 55;
    } else if (isAllMerchants && paymentOverlap) {
      relevance = 40;
    }

    if (relevance === 0) continue;

    let daysRemaining = null;
    if (endDt) {
      const endStart = new Date(endDt.getFullYear(), endDt.getMonth(), endDt.getDate());
      daysRemaining = Math.round((endStart - todayStart) / 86400000);
    }

    const enriched = {
      ...item,
      relevance,
      daysRemaining,
      isDirect: directMerchant
    };

    if (directMerchant) {
      directList.push(enriched);
    } else {
      generalList.push(enriched);
    }
  }

  const sorter = (a, b) => {
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    if (Boolean(a.is_fallback) !== Boolean(b.is_fallback)) return a.is_fallback ? 1 : -1;
    const aRate = typeof a.bonus_rate === 'number' ? a.bonus_rate : -1;
    const bRate = typeof b.bonus_rate === 'number' ? b.bonus_rate : -1;
    if (bRate !== aRate) return bRate - aRate;
    if (a.requires_entry !== b.requires_entry) return a.requires_entry ? -1 : 1;
    const da = a.daysRemaining ?? 9999;
    const db = b.daysRemaining ?? 9999;
    return da - db;
  };

  directList.sort(sorter);
  generalList.sort(sorter);

  const pickedGeneral = [];
  const seenGeneralSources = new Set();
  for (const item of generalList) {
    if (seenGeneralSources.has(item.source)) continue;
    seenGeneralSources.add(item.source);
    pickedGeneral.push(item);
    if (pickedGeneral.length >= 3) break;
  }
  if (pickedGeneral.length < 3) {
    for (const item of generalList) {
      if (pickedGeneral.includes(item)) continue;
      pickedGeneral.push(item);
      if (pickedGeneral.length >= 3) break;
    }
  }

  return [...directList, ...pickedGeneral];
}

function roundRate(num) {
  return Math.round(Number(num || 0) * 10) / 10;
}

export function formatRate(num) {
  return roundRate(num).toFixed(1);
}

function detectPresentPointRate(merchant, rule) {
  const headline = Number(rule?.headline_rate || 0);
  const methods = new Set(rule?.payment_methods || merchant?.default_rule?.payment_methods || []);
  const text = `${rule?.rate_breakdown || ''} ${rule?.step1_title || ''} ${rule?.step1_detail || ''}`;

  if (rule?.step1_optional) {
    return 0;
  }
  if (methods.has('olive_credit') && !rule?.isSpecialActive && headline >= 8.0) {
    return roundRate(Math.max(0, headline - 8.0));
  }
  if (/1\.0\s*%/.test(text) || /100円[^0-9]{0,6}1pt/.test(text)) {
    return 1.0;
  }
  if (methods.has('dpoint') || methods.has('ponta') || methods.has('vpoint') || methods.has('rakuten_point')) {
    return 0.5;
  }
  return 0;
}

function findBestCampaignForMethods(campaigns, targetMethods) {
  const methodSet = new Set(targetMethods);
  let bestBonus = null;
  let bestAction = null;

  for (const c of campaigns) {
    const cMethods = Array.isArray(c.payment_methods) ? c.payment_methods : [];
    const overlap = cMethods.some((m) => methodSet.has(m));
    if (!overlap) continue;

    // Definite applicable bonus rate (never inflate using sku_or_cond or all_merchants lottery)
    const isStackableRate =
      typeof c.bonus_rate === 'number' &&
      c.bonus_rate > 0 &&
      (c.scope === 'merchant' || c.scope === 'category') &&
      !c.is_fallback;

    if (isStackableRate) {
      if (!bestBonus || c.bonus_rate > bestBonus.bonus_rate) {
        bestBonus = c;
      }
    }

    if (!bestAction && (c.requires_entry || c.launch_app_id)) {
      if (c.isDirect || c.scope === 'merchant' || c.scope === 'sku_or_cond') {
        bestAction = c;
      }
    }
  }

  return { bestBonus, bestAction };
}

function findSkuCouponForMerchant(campaigns, targetMethods) {
  const methodSet = new Set(targetMethods);
  return (
    campaigns.find(
      (c) =>
        c.isDirect &&
        c.scope === 'sku_or_cond' &&
        typeof c.bonus_rate === 'number' &&
        c.bonus_rate > 0 &&
        (c.payment_methods || []).some((m) => methodSet.has(m))
    ) || null
  );
}

function pickPointApp(merchant) {
  const methods = new Set(merchant?.default_rule?.payment_methods || []);
  if (methods.has('ponta')) return 'ponta';
  if (methods.has('dpoint')) return 'dpoint';
  if (methods.has('vpoint')) return 'vpass';
  if (methods.has('rakuten_point')) return 'rakuten_pay';
  return null;
}

/**
 * Builds top 3 ranked payment routes sorted by effective reward rate (base + applicable bonus).
 */
export function buildRankedPaymentRoutes(merchant, rule, matchedCampaigns = [], options = {}) {
  const methods = new Set(rule?.payment_methods || merchant?.default_rule?.payment_methods || []);
  const pointRate = detectPresentPointRate(merchant, rule);
  const headlineBase = Number(rule?.headline_rate || 1.0);
  const isOliveTarget = !rule?.isSpecialActive && methods.has('olive_credit') && headlineBase >= 8.0;
  const isSpecial20th = Boolean(rule?.isSpecialActive);

  const candidates = [];
  const usedIds = new Set();

  const pushRoute = (route) => {
    if (usedIds.has(route.id)) return;
    usedIds.add(route.id);
    candidates.push(route);
  };

  // 1) Primary rule route (Olive 8% / Welcia 20th / Custom store default)
  const primaryMethods = isSpecial20th
    ? ['vpoint', 'waon_point']
    : isOliveTarget
    ? ['olive_credit', 'vpoint']
    : Array.from(methods);
  const primaryCamp = isSpecial20th
    ? { bestBonus: null, bestAction: null }
    : findBestCampaignForMethods(matchedCampaigns, primaryMethods);
  const primaryBonus = primaryCamp.bestBonus ? Number(primaryCamp.bestBonus.bonus_rate) : 0;
  const primaryEffective = roundRate(headlineBase + primaryBonus);
  const primaryLinked = primaryCamp.bestBonus || primaryCamp.bestAction || null;
  const primaryLaunchApp =
    rule?.recommended_apps?.find((r) => r.step_tag === 'STEP 2' || r.step_tag === 'STEP 1/2')?.app_id ||
    rule?.recommended_apps?.[0]?.app_id ||
    'google_wallet';

  const primaryShortTitle = isSpecial20th
    ? 'ウエル活 1.5倍'
    : isOliveTarget
    ? 'Oliveタッチ'
    : rule?.step2_title?.includes('PayPay')
    ? 'PayPay'
    : rule?.step2_title?.includes('楽天ペイ')
    ? '楽天ペイ'
    : '楽天カード';

  pushRoute({
    id: isSpecial20th ? 'welcia_20th' : isOliveTarget ? 'olive_touch' : 'store_default',
    shortTitle: primaryShortTitle,
    effectiveRate: primaryEffective,
    rateUnit: rule?.rate_unit || '%',
    baseRate: roundRate(headlineBase),
    bonusRate: roundRate(primaryBonus),
    rateBreakdown:
      primaryBonus > 0
        ? `基本 ${formatRate(headlineBase)}% ＋ 特典 +${formatRate(primaryBonus)}%`
        : rule?.rate_breakdown || `基本 ${formatRate(headlineBase)}%`,
    step1Title: rule?.step1_title || 'ポイント提示を確認',
    step1Detail: rule?.step1_detail || '',
    step1Optional: Boolean(rule?.step1_optional),
    step2Title: rule?.step2_title || '楽天カードで決済',
    step2Detail: rule?.step2_detail || '',
    caution: rule?.step2_caution || '',
    altNote: rule?.alt_note || '',
    requiresEntry: Boolean(primaryLinked?.requires_entry),
    entryLabel: primaryLinked?.entry_label || '',
    linkedCampaign: primaryLinked,
    primaryLaunchAppId: primaryLinked?.launch_app_id || primaryLaunchApp,
    recommendedApps: rule?.recommended_apps || [],
    isRuleDefault: true,
    isSkuOnly: false
  });

  // 2) Olive touch when NOT target (show comparison transparently as 0.5% + point)
  if (!isOliveTarget && !isSpecial20th && methods.has('olive_credit')) {
    const oliveCamp = findBestCampaignForMethods(matchedCampaigns, ['olive_credit', 'vpoint']);
    const bonus = oliveCamp.bestBonus ? Number(oliveCamp.bestBonus.bonus_rate) : 0;
    const base = roundRate(0.5 + pointRate);
    pushRoute({
      id: 'olive_normal',
      shortTitle: 'Olive通常',
      effectiveRate: roundRate(base + bonus),
      rateUnit: '%',
      baseRate: base,
      bonusRate: roundRate(bonus),
      rateBreakdown: bonus > 0
        ? `Olive 0.5% ＋ 提示 ${formatRate(pointRate)}% ＋ +${formatRate(bonus)}%`
        : pointRate > 0
        ? `Olive 0.5% ＋ 提示 ${formatRate(pointRate)}%`
        : 'Olive 通常 0.5%',
      step1Title: rule?.step1_title || '共通ポイントを提示',
      step1Detail: rule?.step1_detail || '',
      step1Optional: Boolean(rule?.step1_optional),
      step2Title: 'Olive クレジットモード',
      step2Detail: '対象外店舗では通常 0.5% 還元になります。',
      caution: '楽天カード（1.0%）より基本還元率が下がる点に注意',
      altNote: '',
      requiresEntry: Boolean(oliveCamp.bestBonus?.requires_entry || oliveCamp.bestAction?.requires_entry),
      entryLabel: oliveCamp.bestBonus?.entry_label || oliveCamp.bestAction?.entry_label || '',
      linkedCampaign: oliveCamp.bestBonus || oliveCamp.bestAction || null,
      primaryLaunchAppId: 'google_wallet',
      recommendedApps: [{ app_id: 'google_wallet', step_tag: 'STEP 2' }, { app_id: 'vpass', step_tag: '確認' }],
      isRuleDefault: false,
      isSkuOnly: false
    });
  }

  // 3) Rakuten Card (1.0% + point + applicable campaign)
  if (!isSpecial20th && (isOliveTarget || primaryShortTitle !== '楽天カード')) {
    const rcCamp = findBestCampaignForMethods(matchedCampaigns, ['rakuten_card']);
    const bonus = rcCamp.bestBonus ? Number(rcCamp.bestBonus.bonus_rate) : 0;
    const base = roundRate(1.0 + pointRate);
    pushRoute({
      id: 'rakuten_card',
      shortTitle: '楽天カード',
      effectiveRate: roundRate(base + bonus),
      rateUnit: '%',
      baseRate: base,
      bonusRate: roundRate(bonus),
      rateBreakdown: bonus > 0
        ? `楽天カード 1.0% ＋ 提示 ${formatRate(pointRate)}% ＋ +${formatRate(bonus)}%`
        : pointRate > 0
        ? `楽天カード 1.0% ＋ 提示 ${formatRate(pointRate)}%`
        : '楽天カード 通常 1.0%',
      step1Title: rule?.step1_optional ? '提示不要（対応時は提示）' : rule?.step1_title || '共通ポイントを提示',
      step1Detail: rule?.step1_detail || 'レジ横に4大ポイントマークがあれば先に提示。',
      step1Optional: Boolean(rule?.step1_optional),
      step2Title: '楽天カードで決済',
      step2Detail: '基本還元率 1.0% のメインカードで安定して決済（タッチ・差し込み可）。',
      caution: isOliveTarget ? 'Oliveスマホタッチ（8.0%）を使える場合はそちらを優先' : '',
      altNote: '',
      requiresEntry: Boolean(rcCamp.bestBonus?.requires_entry),
      entryLabel: rcCamp.bestBonus?.entry_label || '',
      linkedCampaign: rcCamp.bestBonus || rcCamp.bestAction || null,
      primaryLaunchAppId: 'google_wallet',
      recommendedApps: [
        ...(pickPointApp(merchant) ? [{ app_id: pickPointApp(merchant), step_tag: 'STEP 1' }] : []),
        { app_id: 'google_wallet', step_tag: 'STEP 2' }
      ],
      isRuleDefault: false,
      isSkuOnly: false
    });
  }

  // 4) Rakuten Pay (1.0% or 1.5% + point if compatible or general alt)
  if (!isSpecial20th && primaryShortTitle !== '楽天ペイ' && (methods.has('rakuten_pay') || !isOliveTarget || methods.has('rakuten_point'))) {
    const rpCamp = findBestCampaignForMethods(matchedCampaigns, ['rakuten_pay']);
    const bonus = rpCamp.bestBonus ? Number(rpCamp.bestBonus.bonus_rate) : 0;
    const payBase = methods.has('rakuten_pay') ? 1.0 : 1.0;
    const base = roundRate(payBase + pointRate);
    pushRoute({
      id: 'rakuten_pay',
      shortTitle: '楽天ペイ',
      effectiveRate: roundRate(base + bonus),
      rateUnit: '%',
      baseRate: base,
      bonusRate: roundRate(bonus),
      rateBreakdown: bonus > 0
        ? `楽天ペイ 1.0% ＋ 提示 ${formatRate(pointRate)}% ＋ +${formatRate(bonus)}%`
        : pointRate > 0
        ? `楽天ペイ 1.0% ＋ 提示 ${formatRate(pointRate)}%`
        : '楽天ペイ 決済 1.0%',
      step1Title: rule?.step1_optional ? '提示不要（対応時は提示）' : '楽天ペイ内のポイントカードを提示',
      step1Detail: '楽天ペイアプリの「楽天ポイント」タブとコード決済を1アプリで完結できます。',
      step1Optional: Boolean(rule?.step1_optional),
      step2Title: '楽天ペイでコード決済',
      step2Detail: '楽天カードからのチャージ残高（楽天キャッシュ）等で支払い。',
      caution: isOliveTarget ? 'Oliveスマホタッチ（8.0%）対応店では基本還元率が下がるため代替用' : '',
      altNote: '',
      requiresEntry: Boolean(rpCamp.bestBonus?.requires_entry),
      entryLabel: rpCamp.bestBonus?.entry_label || '',
      linkedCampaign: rpCamp.bestBonus || rpCamp.bestAction || null,
      primaryLaunchAppId: 'rakuten_pay',
      recommendedApps: [{ app_id: 'rakuten_pay', step_tag: 'STEP 1/2' }],
      isRuleDefault: false,
      isSkuOnly: false
    });
  }

  // 5) PayPay (0.5% + point + applicable campaign / SKU coupon note)
  if (!isSpecial20th && primaryShortTitle !== 'PayPay') {
    const ppCamp = findBestCampaignForMethods(matchedCampaigns, ['paypay']);
    const skuCoupon = !ppCamp.bestBonus ? findSkuCouponForMerchant(matchedCampaigns, ['paypay']) : null;
    const bonus = ppCamp.bestBonus ? Number(ppCamp.bestBonus.bonus_rate) : 0;
    const base = roundRate(0.5 + pointRate);
    const linked = ppCamp.bestBonus || skuCoupon || ppCamp.bestAction || null;
    pushRoute({
      id: 'paypay',
      shortTitle: skuCoupon ? 'PayPay(条件付)' : 'PayPay',
      effectiveRate: roundRate(base + bonus),
      rateUnit: '%',
      baseRate: base,
      bonusRate: roundRate(bonus),
      rateBreakdown: bonus > 0
        ? `PayPay 0.5% ＋ 提示 ${formatRate(pointRate)}% ＋ +${formatRate(bonus)}%`
        : skuCoupon
        ? `基本 ${formatRate(base)}%（対象商品最大${skuCoupon.bonus_rate}%）`
        : pointRate > 0
        ? `PayPay 0.5% ＋ 提示 ${formatRate(pointRate)}%`
        : 'PayPay 通常 0.5%',
      step1Title: rule?.step1_optional ? 'ポイント提示不要' : rule?.step1_title || '共通ポイントを提示',
      step1Detail: rule?.step1_detail || 'クーポン獲得済みの場合はそのまま決済画面へ。',
      step1Optional: Boolean(rule?.step1_optional),
      step2Title: 'PayPay でコード決済',
      step2Detail: skuCoupon
        ? `対象商品限定で最大${skuCoupon.bonus_rate}%還元キャンペーンあり。決済前にクーポン・条件を確認。`
        : '通常還元は0.5%ですが、PayPayクーポン配布時や自治体還元時は最優先になります。',
      caution: skuCoupon
        ? '対象商品・条件を満たさない場合は通常 0.5% 還元'
        : 'クーポン未適用時は楽天カード（1.0%）がお得',
      altNote: '',
      requiresEntry: Boolean(linked?.requires_entry),
      entryLabel: linked?.entry_label || '',
      linkedCampaign: linked,
      primaryLaunchAppId: 'paypay',
      recommendedApps: [
        ...(pickPointApp(merchant) ? [{ app_id: pickPointApp(merchant), step_tag: 'STEP 1' }] : []),
        { app_id: 'paypay', step_tag: 'STEP 2' }
      ],
      isRuleDefault: false,
      isSkuOnly: Boolean(skuCoupon)
    });
  }

  candidates.sort((a, b) => {
    if (b.effectiveRate !== a.effectiveRate) return b.effectiveRate - a.effectiveRate;
    if (a.requiresEntry !== b.requiresEntry) return a.requiresEntry ? 1 : -1;
    if (a.isRuleDefault !== b.isRuleDefault) return a.isRuleDefault ? -1 : 1;
    return 0;
  });

  const top3 = candidates.slice(0, 3).map((item, idx) => ({
    ...item,
    rank: idx + 1
  }));

  return options.limit ? top3.slice(0, options.limit) : top3;
}

const FOUR_MAJOR_POINTS = ['ponta', 'dpoint', 'rakuten_point', 'vpoint'];

/**
 * Picks the single best campaign/coupon linked to the #1 payment route for prominent display,
 * and returns the remaining campaigns for the compact secondary list.
 */
export function splitCampaignsForTopRoute(matchedCampaigns = [], topRoute = null, rule = null) {
  if (!Array.isArray(matchedCampaigns) || matchedCampaigns.length === 0) {
    return { featured: null, featuredLinkLabel: '', others: [] };
  }

  const ruleMethods = new Set(rule?.payment_methods || []);
  const topMethods = new Set();

  if (topRoute?.id === 'olive_touch') {
    topMethods.add('olive_credit');
    topMethods.add('vpoint');
    if (!topRoute.step1Optional) {
      for (const pt of FOUR_MAJOR_POINTS) {
        if (ruleMethods.has(pt)) topMethods.add(pt);
      }
    }
  } else if (topRoute?.id === 'rakuten_card') {
    topMethods.add('rakuten_card');
    if (!topRoute.step1Optional) {
      for (const pt of FOUR_MAJOR_POINTS) {
        if (ruleMethods.has(pt)) topMethods.add(pt);
      }
    }
  } else if (topRoute?.id === 'rakuten_pay') {
    topMethods.add('rakuten_pay');
    topMethods.add('rakuten_point');
    if (!topRoute.step1Optional) {
      for (const pt of FOUR_MAJOR_POINTS) {
        if (ruleMethods.has(pt)) topMethods.add(pt);
      }
    }
  } else if (topRoute?.id === 'paypay') {
    topMethods.add('paypay');
    if (!topRoute.step1Optional) {
      for (const pt of FOUR_MAJOR_POINTS) {
        if (ruleMethods.has(pt)) topMethods.add(pt);
      }
    }
  } else if (topRoute?.id === 'welcia_20th') {
    topMethods.add('vpoint');
    topMethods.add('waon_point');
  } else if (topRoute?.id === 'olive_normal') {
    topMethods.add('olive_credit');
    topMethods.add('vpoint');
    if (!topRoute.step1Optional) {
      for (const pt of FOUR_MAJOR_POINTS) {
        if (ruleMethods.has(pt)) topMethods.add(pt);
      }
    }
  } else {
    for (const m of ruleMethods) {
      topMethods.add(m);
    }
  }

  const overlapsTopRoute = (camp) => {
    const cMethods = Array.isArray(camp?.payment_methods) ? camp.payment_methods : [];
    return cMethods.some((m) => topMethods.has(m));
  };

  const compatible = matchedCampaigns.filter(overlapsTopRoute);
  let featured = null;

  if (compatible.length > 0) {
    // 1. Linked campaign attached directly to topRoute
    if (topRoute?.linkedCampaign && compatible.some((c) => c.id === topRoute.linkedCampaign.id)) {
      featured = compatible.find((c) => c.id === topRoute.linkedCampaign.id);
    }
    // 2. Direct merchant, non-fallback, highest bonus_rate
    if (!featured) {
      const directNonFallback = compatible
        .filter((c) => c.isDirect && !c.is_fallback)
        .sort((a, b) => (Number(b.bonus_rate) || -1) - (Number(a.bonus_rate) || -1));
      featured = directNonFallback[0] || null;
    }
    // 3. Direct merchant (including permanent store guides like V-Coupon)
    if (!featured) {
      const directAny = compatible
        .filter((c) => c.isDirect)
        .sort((a, b) => (Number(b.bonus_rate) || -1) - (Number(a.bonus_rate) || -1));
      featured = directAny[0] || null;
    }
    // 4. Category / all-merchant with highest bonus_rate (or top compatible)
    if (!featured) {
      const rankedGeneral = [...compatible].sort((a, b) => {
        if (Boolean(a.is_fallback) !== Boolean(b.is_fallback)) return a.is_fallback ? 1 : -1;
        return (Number(b.bonus_rate) || -1) - (Number(a.bonus_rate) || -1);
      });
      featured = rankedGeneral[0] || null;
    }
  }

  const others = featured ? matchedCampaigns.filter((c) => c.id !== featured.id) : [...matchedCampaigns];
  const featuredLinkLabel =
    featured && topRoute?.shortTitle
      ? `1位「${topRoute.shortTitle}」対応`
      : '';

  return { featured, featuredLinkLabel, others };
}

export function matchOsmPoiToMerchant(poiName, osmTags = {}, merchants = []) {
  const candidates = [
    poiName,
    osmTags.brand,
    osmTags['brand:ja'],
    osmTags['brand:en'],
    osmTags.operator,
    osmTags['name:ja'],
    osmTags['name:en']
  ].filter(Boolean);

  let bestMerchant = null;
  let bestTargetLen = 0;
  let bestIsExact = false;

  for (const candidate of candidates) {
    const norm = normalizeText(candidate);
    if (!norm) continue;
    for (const merchant of merchants) {
      if (!merchant || merchant.id === 'generic_store') continue;
      const targets = [
        merchant.name,
        merchant.short_name,
        ...(Array.isArray(merchant.keywords) ? merchant.keywords : []),
        ...(Array.isArray(merchant.aliases) ? merchant.aliases : [])
      ]
        .map(normalizeText)
        .filter((k) => k.length >= 2);
      for (const t of targets) {
        const minLen = isAsciiOnly(t) ? 3 : 2;
        if (t.length < minLen) continue;
        const isExact = norm === t;
        const isMatch = isExact || norm.includes(t) || (t.length >= 3 && t.includes(norm));
        if (!isMatch) continue;
        if (
          (isExact && !bestIsExact) ||
          (isExact === bestIsExact && t.length > bestTargetLen)
        ) {
          bestMerchant = merchant;
          bestTargetLen = t.length;
          bestIsExact = isExact;
        }
      }
    }
  }
  return bestMerchant;
}

export function formatShortDate(dateStr) {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}
