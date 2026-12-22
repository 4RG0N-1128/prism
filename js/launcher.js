/**
 * Android Intent URI launcher with non-Android preview fallback.
 */

export function isAndroidDevice() {
  return /Android/i.test(navigator.userAgent || '');
}

export function buildAndroidIntentUri(app, customFallbackUrl = '') {
  const pkg = app.package;
  const fallbackTarget =
    customFallbackUrl || `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}`;
  const fallback = encodeURIComponent(fallbackTarget);
  return `intent://launch#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${pkg};S.browser_fallback_url=${fallback};end`;
}

export function handleAppLaunch(event, app, onPreviewFallback, customFallbackUrl = '') {
  if (isAndroidDevice()) {
    // Allow native anchor navigation to the Android Intent URI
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
