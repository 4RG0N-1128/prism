/**
 * Android direct app launcher using CATEGORY_BROWSABLE Intent URIs.
 * - Uses ACTION_VIEW + CATEGORY_BROWSABLE so Android Chrome / WebAPK
 *   ExternalNavigationHandler resolves and launches installed apps in one tap.
 * - Omits S.browser_fallback_url by default so installed apps launch directly
 *   without erroneously bouncing to Google Play or a web page.
 *   Only apps explicitly marked with include_fallback_in_intent: true append it.
 * - Shows a preview toast on non-Android environments (e.g., desktop browsers).
 */

export function isAndroidDevice() {
  return /Android/i.test(navigator.userAgent || '');
}

export function buildAndroidIntentUri(app) {
  if (!app || !app.package) return '#';
  const pkg = String(app.package).trim();

  if (app.intent_scheme) {
    const scheme = String(app.intent_scheme).trim();
    const host = app.intent_host ? String(app.intent_host).trim() : '';
    const rawPath = app.intent_path ? String(app.intent_path).trim() : '';
    const path = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '';
    const authorityAndPath = host ? `${host}${path}` : '';

    let uri = `intent://${authorityAndPath}#Intent;scheme=${scheme};package=${pkg};action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE`;
    if (app.include_fallback_in_intent === true && app.fallback_url) {
      uri += `;S.browser_fallback_url=${encodeURIComponent(String(app.fallback_url).trim())}`;
    }
    return `${uri};end`;
  }

  let fallbackUri = `intent://#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${pkg}`;
  if (app.include_fallback_in_intent === true && app.fallback_url) {
    fallbackUri += `;S.browser_fallback_url=${encodeURIComponent(String(app.fallback_url).trim())}`;
  }
  return `${fallbackUri};end`;
}

export function handleAppLaunch(event, app, onPreviewFallback, customFallbackUrl = '') {
  if (isAndroidDevice()) {
    // Allow native <a> tap navigation directly to the Android Intent URI
    return true;
  }

  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }
  if (typeof onPreviewFallback === 'function') {
    onPreviewFallback(app, customFallbackUrl);
  }
  return false;
}
