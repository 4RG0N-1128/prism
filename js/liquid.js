/**
 * Apple Liquid Glass interactions (60fps GPU-accelerated, zero dependencies).
 * - Specular touch ripple (--tx, --ty)
 * - Liquid wobble spring feedback + subtle SVG edge refraction pulse
 * - Sliding liquid lens controller for segmented rails & floating dock
 */

const REDUCED_MOTION = () =>
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let refractRafId = null;
let refractStart = 0;
const BASE_REFRACT_SCALE = 1.2;

export function pulseGlassRefraction(intensity = 5.4, durationMs = 340) {
  if (REDUCED_MOTION()) return;
  const mapEl = document.getElementById('liquidRefractMap');
  if (!mapEl) return;

  if (refractRafId !== null) {
    cancelAnimationFrame(refractRafId);
    refractRafId = null;
  }

  refractStart = performance.now();

  const step = (now) => {
    const elapsed = now - refractStart;
    const t = Math.min(elapsed / durationMs, 1);

    // Damped spring wave: peaks quickly then gently oscillates back to baseline
    const decay = Math.exp(-5.2 * t);
    const wave = Math.sin(t * Math.PI * 2.35);
    const nextScale = BASE_REFRACT_SCALE + intensity * decay * wave;

    mapEl.setAttribute('scale', Math.max(0.4, nextScale).toFixed(2));

    if (t < 1) {
      refractRafId = requestAnimationFrame(step);
    } else {
      mapEl.setAttribute('scale', String(BASE_REFRACT_SCALE));
      refractRafId = null;
    }
  };

  refractRafId = requestAnimationFrame(step);
}

function updatePointerCoords(target, event) {
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
  target.style.setProperty('--tx', `${x.toFixed(1)}px`);
  target.style.setProperty('--ty', `${y.toFixed(1)}px`);
}

function triggerWobble(target) {
  if (REDUCED_MOTION()) return;
  target.classList.remove('is-wobbling');
  // Force reflow to restart wobble cleanly on rapid taps
  void target.offsetWidth;
  target.classList.add('is-wobbling');
}

export function initLiquidInteractions(root = document) {
  let activeEl = null;
  let moveRafId = null;
  let pendingEvent = null;

  const findLiquidTarget = (eventTarget) =>
    eventTarget && eventTarget.closest ? eventTarget.closest('[data-liquid]') : null;

  root.addEventListener(
    'pointerdown',
    (event) => {
      const target = findLiquidTarget(event.target);
      if (!target) return;

      activeEl = target;
      updatePointerCoords(target, event);
      target.classList.remove('is-wobbling');
      target.classList.add('is-pressing');

      const kind = target.dataset.liquid;
      if (kind === 'card' || kind === 'sheet') {
        pulseGlassRefraction(4.2, 320);
      } else {
        pulseGlassRefraction(5.6, 340);
      }
    },
    { passive: true }
  );

  root.addEventListener(
    'pointermove',
    (event) => {
      if (!activeEl) return;
      pendingEvent = event;
      if (moveRafId !== null) return;
      moveRafId = requestAnimationFrame(() => {
        if (activeEl && pendingEvent) {
          updatePointerCoords(activeEl, pendingEvent);
        }
        moveRafId = null;
        pendingEvent = null;
      });
    },
    { passive: true }
  );

  const releaseActive = (shouldWobble) => {
    if (!activeEl) return;
    const el = activeEl;
    activeEl = null;
    if (moveRafId !== null) {
      cancelAnimationFrame(moveRafId);
      moveRafId = null;
    }
    el.classList.remove('is-pressing');
    if (shouldWobble) {
      triggerWobble(el);
    }
  };

  root.addEventListener('pointerup', () => releaseActive(true), { passive: true });
  root.addEventListener('pointercancel', () => releaseActive(false), { passive: true });
  root.addEventListener('pointerleave', (event) => {
    if (event.target === document.documentElement || event.target === document) {
      releaseActive(false);
    }
  }, { passive: true });

  root.addEventListener('animationend', (event) => {
    if (
      event.animationName === 'liquid-wobble' ||
      event.animationName === 'liquid-wobble-subtle'
    ) {
      event.target.classList.remove('is-wobbling');
    }
  });
}

const stretchTimers = new WeakMap();

export function moveSlidingLens(lensEl, targetEl, options = {}) {
  if (!lensEl) return;
  const { animate = true, stretch = true } = options;

  if (!targetEl) {
    lensEl.style.opacity = '0';
    return;
  }

  const nextLeft = targetEl.offsetLeft;
  const nextWidth = targetEl.offsetWidth;
  if (!nextWidth) {
    lensEl.style.opacity = '0';
    return;
  }

  if (!animate || REDUCED_MOTION()) {
    lensEl.classList.add('is-instant');
    lensEl.style.width = `${nextWidth}px`;
    lensEl.style.transform = `translate3d(${nextLeft}px, 0, 0)`;
    lensEl.style.opacity = '1';
    void lensEl.offsetWidth;
    lensEl.classList.remove('is-instant');
    return;
  }

  lensEl.style.opacity = '1';
  lensEl.style.width = `${nextWidth}px`;
  lensEl.style.transform = `translate3d(${nextLeft}px, 0, 0)`;

  if (stretch) {
    const prevTimer = stretchTimers.get(lensEl);
    if (prevTimer) clearTimeout(prevTimer);

    lensEl.classList.remove('is-stretching');
    void lensEl.offsetWidth;
    lensEl.classList.add('is-stretching');

    const timer = setTimeout(() => {
      lensEl.classList.remove('is-stretching');
      stretchTimers.delete(lensEl);
    }, 320);
    stretchTimers.set(lensEl, timer);
  }
}
