/**
 * Android direct app launcher using Intent URIs without Play Store fallback.
 * - Never appends S.browser_fallback_url so installed apps launch directly
 *   without erroneously bouncing to Google Play or a web page.
 * - Uses native anchor (<a href="intent://...">) navigation on Android devices.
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
    return `intent://${host}#Intent;scheme=${scheme};package=${pkg};end`;
  }
  return `intent://#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${pkg};end`;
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
