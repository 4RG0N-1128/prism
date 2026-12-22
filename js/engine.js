/**
 * Pure rule matching & search engine (zero AI/LLM usage).
 */

export function normalizeText(input = '') {
  const nfkc = String(input).normalize('NFKC').toLowerCase();
  // Convert Katakana to Hiragana for unified Japanese matching
  const hira = nfkc.replace(/[\u30a1-\u30f6]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
  return hira.replace(/[\s\-_'"’・/()（）[\]]+/g, '');
}

export function searchMerchants(rules, query) {
  const merchants = rules?.merchants || [];
  const raw = String(query || '').trim();
  if (!raw) {
    return merchants.slice(0, 8);
  }
  const q = normalizeText(raw);
  if (!q) return merchants.slice(0, 8);

  const scored = [];
  for (const merchant of merchants) {
    const nameNorm = normalizeText(merchant.name);
    const shortNorm = normalizeText(merchant.short_name);
    const catNorm = normalizeText(merchant.category);
    const kwNorms = (merchant.keywords || []).map(normalizeText);

    let score = 0;
    if (nameNorm === q || shortNorm === q || kwNorms.includes(q)) {
      score = 100;
    } else if (
      nameNorm.startsWith(q) ||
      shortNorm.startsWith(q) ||
      kwNorms.some((k) => k.startsWith(q))
    ) {
      score = 80;
    } else if (nameNorm.includes(q) || shortNorm.includes(q)) {
      score = 60;
    } else if (kwNorms.some((k) => k.includes(q))) {
      score = 50;
    } else if (catNorm.includes(q)) {
      score = 30;
    }

    if (score > 0) {
      scored.push({ merchant, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.merchant.name.localeCompare(b.merchant.name, 'ja'));
  return scored.map((entry) => entry.merchant);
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
    if (a.requires_entry !== b.requires_entry) return a.requires_entry ? -1 : 1;
    const da = a.daysRemaining ?? 9999;
    const db = b.daysRemaining ?? 9999;
    return da - db;
  };

  directList.sort(sorter);
  generalList.sort(sorter);

  // 汎用・全体枠は同一ソースに偏らないよう、各ソース先頭1件を優先して最大3件選ぶ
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

  for (const candidate of candidates) {
    const norm = normalizeText(candidate);
    if (!norm) continue;
    for (const merchant of merchants) {
      if (merchant.id === 'generic_store') continue;
      const targets = [merchant.name, merchant.short_name, ...(merchant.keywords || [])]
        .map(normalizeText)
        .filter((k) => k.length >= 2);
      if (targets.some((t) => norm === t || norm.includes(t) || (t.length >= 3 && t.includes(norm)))) {
        return merchant;
      }
    }
  }
  return null;
}

export function formatShortDate(dateStr) {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}
