/**
 * mgl-web-ime wiring, after xamt (assets/js/hooks/mongolian-ime.js,
 * message-composer.js, utils/ime-keyboard.js, utils/ime.js).
 *
 * Desktop: physical keyboard → IME candidate popup.
 * Mobile:  mgl-web-ime virtual keyboard + candidate bar; the OS keyboard is suppressed
 *           only when built-in IME is active ('mongol' | 'latin'). 'system' uses native IME.
 */
import {
  CandidateProvider,
  LocalCandidateProvider,
  MglIME,
  RemoteCandidateProvider,
  createCustomAdapter,
  measureCaretRect,
} from 'mgl-web-ime';
import 'mgl-web-ime/styles/ime.css';
import { imeBaseUrl } from '../config.js';

const REMOTE_TIMEOUT_MS = 800;
const FAILURES_BEFORE_TRIP = 3;

/** Remote candidates with a circuit breaker; falls back to local transliteration. */
class GatedRemoteProvider extends CandidateProvider {
  constructor(baseUrl) {
    super();
    this.local = new LocalCandidateProvider();
    this.remote = new RemoteCandidateProvider({ baseUrl, timeoutMs: REMOTE_TIMEOUT_MS });
    this.failures = 0;
    this.open = false;
    // Keep listener reference so resetImeProvider() can detach it cleanly
    this.onOnline = () => { this.open = false; this.failures = 0; };
    window.addEventListener('online', this.onOnline);
  }

  destroy() {
    window.removeEventListener('online', this.onOnline);
  }

  async getCandidates(input, context = {}) {
    if (this.open || navigator.onLine === false) return this.local.getCandidates(input, context);
    const started = performance.now();
    const words = await this.remote.getCandidates(input, context);
    if (words.length) {
      this.failures = 0;
      return words;
    }
    if (performance.now() - started >= REMOTE_TIMEOUT_MS - 50) {
      this.failures += 1;
      if (this.failures >= FAILURES_BEFORE_TRIP) this.open = true;
    }
    return this.local.getCandidates(input, context);
  }

  async getNextWords(word) {
    if (this.open || navigator.onLine === false) return [];
    return this.remote.getNextWords(word);
  }
}

let sharedProvider = null;

export function imeProvider() {
  if (!sharedProvider) {
    const base = imeBaseUrl();
    sharedProvider = base ? new GatedRemoteProvider(base) : new LocalCandidateProvider();
  }
  return sharedProvider;
}

/** Rebuild the shared candidate provider after changing IME server URL in Settings. */
export function resetImeProvider() {
  sharedProvider?.destroy?.();
  sharedProvider = null;
  const next = imeProvider();
  instances.forEach((ime) => {
    if (typeof ime.setProvider === 'function') ime.setProvider(next);
    else if (typeof ime.core?.setProvider === 'function') ime.core.setProvider(next);
    else if (ime.core) ime.core.provider = next;
  });
  return next;
}

export function preferVirtualIme() {
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(navigator.userAgent)) {
    return true;
  }
  const touch = 'ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0;
  return touch && window.matchMedia('(max-width: 960px)').matches;
}

// ---------------------------------------------------------------------------
// Mode shared by every instance (toggle button + desktop Shift tap)
// ---------------------------------------------------------------------------

const instances = new Set();
let currentMode = 'mongol';
const modeListeners = new Set();

export function imeMode() {
  return currentMode;
}

function isTargetFocused(target) {
  const active = document.activeElement;
  return Boolean(target && (target === active || target.contains?.(active)));
}

function isReadOnlyContext(target, focusEl = null) {
  if (target?.closest?.('.is-readonly, .is-reading')) return true;
  if (focusEl?.closest?.('.is-readonly, .is-reading')) return true;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    return Boolean(target.readOnly || target.disabled);
  }
  return false;
}

function applyModeToInstance(ime, mode) {
  const target = ime.targetEl;
  const mobile = preferVirtualIme();
  if (mode === 'system' || isReadOnlyContext(target)) {
    ime.disable();
    if (mobile) ime.setKeyboardMode('system');
    dismissVirtualIme(ime);
    if (owner === ime) owner = null;
    restoreNativeKeyboard(target);
  } else {
    ime.enable();
    if (ime.getState().mode !== mode) ime.setMode(mode);
    if (mobile) ime.setKeyboardMode('virtual');
    if (ime.keyboardMode === 'virtual') {
      suppressSystemKeyboard(target);
      if (isTargetFocused(target) && !document.activeElement?.closest?.('.mgl-code-block')) {
        owner = ime;
        ime.showKeyboard();
      } else {
        ime.hideKeyboard();
      }
    }
  }
}

export function setImeMode(mode) {
  const next = mode === 'latin' ? 'latin' : mode === 'system' ? 'system' : 'mongol';
  currentMode = next;
  instances.forEach((ime) => applyModeToInstance(ime, next));
  modeListeners.forEach((fn) => fn(next));
}

export function toggleImeMode() {
  const next = currentMode === 'mongol'
    ? 'latin'
    : currentMode === 'latin'
      ? 'system'
      : 'mongol';
  setImeMode(next);
}

export function onImeModeChange(fn) {
  modeListeners.add(fn);
  return () => modeListeners.delete(fn);
}

/** True only while a built-in IME holds an active phonetic composition buffer. */
export function isImeComposing() {
  const a = document.activeElement;
  for (const ime of instances) {
    const target = ime.targetEl;
    if (target && a && !(target === a || target.contains?.(a))) continue;
    const state = ime.getState?.();
    if (!state || !state.enabled) continue;
    if (state.composition || state.composing) return true;
  }
  return false;
}

/** Close any open candidate/next-word popup without mutating editor text. */
export function dismissActiveComposition() {
  instances.forEach((ime) => {
    if (typeof ime.core?.dismissComposition === 'function') {
      ime.core.dismissComposition();
    } else {
      ime.core?.setState?.({
        candidateVisible: false,
        candidates: [],
        composition: '',
        composing: false,
      });
    }
    ime.hideCandidates?.();
    if (ime.candidatesEl) ime.candidatesEl.visible = false;
  });
  refreshKeyboardMetrics();
}

function register(ime) {
  instances.add(ime);
  applyModeToInstance(ime, currentMode);
  ime.on('mgl-ime-mode-change', (detail) => {
    if (currentMode === 'system') return;
    const mode = detail && detail.mode;
    if (mode && mode !== currentMode) setImeMode(mode);
  });
}

// ---------------------------------------------------------------------------
// System keyboard suppression / one virtual keyboard at a time
// ---------------------------------------------------------------------------

function isEditable(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') return true;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(el.type);
  }
  return false;
}

export function suppressSystemKeyboard(root) {
  if (!root || currentMode === 'system') return;
  const apply = (el) => {
    if (!isEditable(el)) return;
    // Keep native keyboard enabled inside horizontal code blocks
    if (el.closest?.('.mgl-code-block')) return;
    el.setAttribute('inputmode', 'none');
    el.setAttribute('virtualkeyboardpolicy', 'manual');
  };
  apply(root);
  root.querySelectorAll?.('[contenteditable], input, textarea').forEach(apply);
  navigator.virtualKeyboard?.hide?.();
}

export function restoreNativeKeyboard(root) {
  if (!root) return;
  const restore = (el) => {
    if (!isEditable(el)) return;
    if (el.getAttribute('inputmode') === 'none') el.removeAttribute('inputmode');
    if (el.getAttribute('virtualkeyboardpolicy') === 'manual') {
      el.removeAttribute('virtualkeyboardpolicy');
    }
  };
  restore(root);
  root.querySelectorAll?.('[contenteditable], input, textarea').forEach(restore);
}

let owner = null;
const CLAIM_GRACE_MS = 500;
const GHOST_MOUSE_MS = 800;
let lastTouchAt = 0;

function inNode(event, node) {
  if (!node) return false;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  return path.includes(node) || node === event.target || node.contains?.(event.target);
}

let refreshKeyboardMetrics = () => {};

function dismissVirtualIme(ime) {
  ime.core?.setState?.({ keyboardVisible: false, candidateVisible: false, candidates: [], composition: '' });
  ime.hideCandidates?.();
  ime.hideKeyboard?.();
  if (ime.candidatesEl) ime.candidatesEl.visible = false;
  // Ensure --app-ime-kb, --app-ime-cand, and body.mgl-ime-mobile-open reset immediately
  refreshKeyboardMetrics();
}

export function dismissOwnedIme() {
  if (owner) {
    dismissVirtualIme(owner);
    owner = null;
  }
}

const TAP_SLOP_PX = 10;
const TAP_MAX_MS = 450;
const DRAG_COOLDOWN_MS = 350;
const NON_TYPING_SEL = [
  'button',
  'a',
  'input[type="checkbox"]',
  'input[type="radio"]',
  '.toggle-arrow',
  '.list-marker',
  '.callout-icon',
  '.mgl-image',
  '.mgl-bookmark',
  '.resize-handle',
  '.mgl-table-bar',
  '.mgl-table-col-resizer',
  '.mgl-table-row-resizer',
  '.mgl-flashcard__rail',
  '.wiki-link',
  '.wiki-tag',
  '.wiki-block-ref',
  '[data-mgl-control]',
].join(', ');

/**
 * Show this instance's keyboard only on an intentional tap (never on scroll/drag
 * or long-press selection) or programmatic focus.
 */
function attachVirtualKeyboard(ime, { keepSelector = '' } = {}) {
  const target = ime.targetEl;
  const mobile = preferVirtualIme();
  if (ime.keyboardMode === 'virtual') ime.hideKeyboard();

  let claimedAt = 0;
  let lastDragAt = 0;
  let gesture = null;

  const isDragSuppressed = () => Boolean(gesture) || (performance.now() - lastDragAt) < DRAG_COOLDOWN_MS;

  const hasRangeSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !target) return false;
    return target.contains(sel.anchorNode) || target.contains(sel.focusNode);
  };

  const claim = (focusEl = document.activeElement) => {
    const el = focusEl instanceof HTMLElement ? focusEl : document.activeElement;
    if (isReadOnlyContext(target, el)) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      return;
    }
    if (el?.closest?.('.mgl-code-block')) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      restoreNativeKeyboard(el);
      return;
    }
    if (currentMode === 'system' || !ime.core?.state?.enabled) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      restoreNativeKeyboard(target);
      return;
    }
    if (ime.keyboardMode !== 'virtual') return;
    suppressSystemKeyboard(target);
    instances.forEach((other) => {
      if (other === ime) return;
      other.hideCandidates?.();
      if (owner === other) other.hideKeyboard();
    });
    owner = ime;
    claimedAt = performance.now();
    ime.showKeyboard();
  };

  const release = () => {
    if (owner !== ime) return;
    dismissVirtualIme(ime);
    owner = null;
  };

  const onTargetFocusIn = (e) => {
    const focusEl = e?.target instanceof HTMLElement ? e.target : document.activeElement;
    if (isReadOnlyContext(target, focusEl)) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      return;
    }
    if (focusEl?.closest?.('.mgl-code-block')) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      restoreNativeKeyboard(focusEl);
      return;
    }
    // Mobile touch/pen: defer keyboard opening to pointerup so drags never trigger it.
    if (mobile && isDragSuppressed()) {
      if (owner !== ime) dismissVirtualIme(ime);
      return;
    }
    claim(focusEl);
  };

  const onTargetPointerDown = (e) => {
    if (!mobile || ime.keyboardMode !== 'virtual') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const hitEl = e.target instanceof HTMLElement ? e.target : target;
    if (isReadOnlyContext(target, hitEl)) return;
    if (hitEl?.closest?.('.mgl-code-block')) {
      dismissVirtualIme(ime);
      if (owner === ime) owner = null;
      restoreNativeKeyboard(hitEl);
      return;
    }
    if (hitEl?.closest?.(NON_TYPING_SEL)) return;

    // Multi-touch (e.g. pinch) cancels any pending tap gesture.
    if (gesture && gesture.id !== e.pointerId) {
      gesture = null;
      lastDragAt = performance.now();
      return;
    }

    const scroller = target?.closest?.('.editor-content, .mn-surface') || target;
    gesture = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      downAt: performance.now(),
      scrollLeft: scroller?.scrollLeft || 0,
      scrollTop: scroller?.scrollTop || 0,
      scroller,
      hitEl,
      moved: false,
    };
  };

  const onWinPointerMove = (e) => {
    if (!gesture || e.pointerId !== gesture.id) return;
    const dist = Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y);
    const dxScroll = Math.abs((gesture.scroller?.scrollLeft || 0) - gesture.scrollLeft);
    const dyScroll = Math.abs((gesture.scroller?.scrollTop || 0) - gesture.scrollTop);
    if (dist > TAP_SLOP_PX || dxScroll > 4 || dyScroll > 4) {
      gesture.moved = true;
      lastDragAt = performance.now();
    }
  };

  const onWinPointerUp = (e) => {
    if (!gesture || e.pointerId !== gesture.id) return;
    const g = gesture;
    gesture = null;

    const dxScroll = Math.abs((g.scroller?.scrollLeft || 0) - g.scrollLeft);
    const dyScroll = Math.abs((g.scroller?.scrollTop || 0) - g.scrollTop);
    const elapsed = performance.now() - g.downAt;

    if (g.moved || dxScroll > 4 || dyScroll > 4) {
      lastDragAt = performance.now();
      return;
    }
    if (elapsed >= TAP_MAX_MS || hasRangeSelection()) return;

    claim(g.hitEl);
  };

  const onWinPointerCancel = (e) => {
    if (!gesture || e.pointerId !== gesture.id) return;
    gesture = null;
    lastDragAt = performance.now();
    if (owner !== ime) dismissVirtualIme(ime);
  };

  const onTargetScroll = () => {
    if (!gesture) return;
    gesture.moved = true;
    lastDragAt = performance.now();
  };

  // Guard against MglIME internally opening the virtual keyboard during scroll/read-only.
  const onKbShowGuard = () => {
    if (isReadOnlyContext(target) || (mobile && owner !== ime && isDragSuppressed())) {
      dismissVirtualIme(ime);
    }
  };

  const onKeyPointer = (e) => e.preventDefault();
  const onDocPointer = (e) => {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') lastTouchAt = performance.now();
    else if (e.pointerType === 'mouse' && lastTouchAt && performance.now() - lastTouchAt < GHOST_MOUSE_MS) return;
    if (owner !== ime) return;
    if (performance.now() - claimedAt < CLAIM_GRACE_MS) return;
    if (inNode(e, target) || inNode(e, ime.keyboardEl) || inNode(e, ime.candidatesEl)) return;
    if (e.target?.closest?.('mgl-candidates, mgl-keyboard, mgl-emoji-picker')) return;
    if (keepSelector && e.target?.closest?.(keepSelector)) return;
    if (e.target?.closest?.('.ime-dev, [data-ime-dev]')) return;
    release();
  };

  target?.addEventListener('focusin', onTargetFocusIn);
  if (mobile) {
    target?.addEventListener('pointerdown', onTargetPointerDown, { passive: true });
    target?.addEventListener('scroll', onTargetScroll, { passive: true, capture: true });
    window.addEventListener('pointermove', onWinPointerMove, { passive: true });
    window.addEventListener('pointerup', onWinPointerUp, { passive: true });
    window.addEventListener('pointercancel', onWinPointerCancel, { passive: true });
    ime.keyboardEl?.addEventListener('mgl-ime-keyboard-show', onKbShowGuard);
    ime.keyboardEl?.addEventListener('pointerdown', onKeyPointer);
    ime.keyboardEl?.addEventListener('mousedown', onKeyPointer);
    document.addEventListener('pointerdown', onDocPointer, true);
  }

  if (isTargetFocused(target) && !isReadOnlyContext(target)) claim(document.activeElement);

  return () => {
    gesture = null;
    target?.removeEventListener('focusin', onTargetFocusIn);
    if (mobile) {
      target?.removeEventListener('pointerdown', onTargetPointerDown);
      target?.removeEventListener('scroll', onTargetScroll, true);
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerCancel);
      ime.keyboardEl?.removeEventListener('mgl-ime-keyboard-show', onKbShowGuard);
      ime.keyboardEl?.removeEventListener('pointerdown', onKeyPointer);
      ime.keyboardEl?.removeEventListener('mousedown', onKeyPointer);
      document.removeEventListener('pointerdown', onDocPointer, true);
    }
    if (owner === ime) {
      dismissVirtualIme(ime);
      owner = null;
    }
  };
}

function measureOverlayHeight(el) {
  if (!el) return 0;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return 0;
  let height = Math.max(el.getBoundingClientRect?.().height || 0, el.offsetHeight || 0);
  if (height === 0 && el.shadowRoot) {
    for (const child of el.shadowRoot.children) {
      if (child.tagName === 'STYLE') continue;
      const cs = getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const ch = Math.max(child.getBoundingClientRect?.().height || 0, child.offsetHeight || 0);
      if (ch > height) height = ch;
    }
  }
  return Math.ceil(height);
}

function measureCandidatesAllowance(virtualKbH) {
  if (!preferVirtualIme() || virtualKbH <= 0) return 0;
  const fullH = window.innerHeight || 0;
  let maxAllowance = 0;
  document.querySelectorAll('mgl-candidates').forEach((el) => {
    if (!el.visible && !el.hasAttribute('visible')) return;
    const rect = el.getBoundingClientRect?.();
    const h = measureOverlayHeight(el);
    if (h <= 0) return;
    // Measure actual clearance above the virtual keyboard (includes the 8px gap)
    const allowance = (rect && rect.height > 0 && fullH > 0)
      ? Math.max(h, Math.ceil(fullH - rect.top - virtualKbH))
      : h + 8;
    if (allowance > maxAllowance) maxAllowance = allowance;
  });
  return maxAllowance;
}

/** Keep every mobile instance's candidate bar above the virtual keyboard. */
export function syncMobileCandidateBars() {
  instances.forEach((ime) => {
    if (ime.profile === 'mobile' && typeof ime.syncMobileChrome === 'function') {
      ime.syncMobileChrome();
    }
  });
  refreshKeyboardMetrics();
}

/**
 * Track built-in virtual keyboard, mobile candidate bar, and native OS keyboard
 * heights in `--app-ime-kb` and `--app-ime-cand` so the shell and editor toolbar
 * shrink cleanly into the visible viewport above the keyboard.
 */
export function trackImeKeyboard() {
  if (preferVirtualIme() && navigator.virtualKeyboard && 'overlaysContent' in navigator.virtualKeyboard) {
    try { navigator.virtualKeyboard.overlaysContent = true; } catch { /* ignore */ }
  }
  const root = document.documentElement;
  let observer = null;
  let watched = null;
  let rafId = 0;

  const computeAndApply = () => {
    const kbEl = (watched && (watched.hasAttribute('visible') || watched.visible))
      ? watched
      : document.querySelector('mgl-keyboard[visible]');
    const virtualKbH = kbEl ? measureOverlayHeight(kbEl) : 0;
    const candH = measureCandidatesAllowance(virtualKbH);

    // Detect native OS keyboard on mobile (e.g. when IME mode is 'system')
    const fullH = window.innerHeight || 0;
    const vvH = window.visualViewport?.height || fullH;
    const vkApiH = navigator.virtualKeyboard?.boundingRect?.height || 0;
    const visibleH = vkApiH > 0 ? Math.min(vvH, fullH - vkApiH) : vvH;
    const mnVhRaw = parseFloat(getComputedStyle(root).getPropertyValue('--mn-vh'));
    const appVh = Number.isFinite(mnVhRaw) && mnVhRaw > 0 ? mnVhRaw : fullH;

    // Only subtract the portion of OS keyboard not already subtracted from --mn-vh
    const osKbOpen = preferVirtualIme() && (fullH - visibleH) > 120 && isEditable(document.activeElement);
    const osOverlap = osKbOpen ? Math.max(0, Math.round(appVh - visibleH)) : 0;

    const effectiveKbH = virtualKbH > 0 ? virtualKbH : osOverlap;
    const isMobileOpen = virtualKbH > 0 || osKbOpen;

    root.style.setProperty('--app-ime-kb', `${effectiveKbH}px`);
    root.style.setProperty('--app-ime-cand', `${candH}px`);
    document.body.classList.toggle('mgl-ime-mobile-open', isMobileOpen);
  };

  const scheduleApply = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      computeAndApply();
    });
  };

  refreshKeyboardMetrics = scheduleApply;

  const watch = (el) => {
    observer?.disconnect();
    watched = el || null;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleApply);
      observer.observe(el);
      // Also observe inner fixed panel inside shadowRoot when host height is 0
      if (el.shadowRoot) {
        for (const child of el.shadowRoot.children) {
          if (child.tagName !== 'STYLE') observer.observe(child);
        }
      }
    }
    computeAndApply();
    scheduleApply();
  };

  document.addEventListener('mgl-ime-keyboard-show', (e) => {
    if (currentMode === 'system') {
      instances.forEach((ime) => dismissVirtualIme(ime));
      owner = null;
      watch(null);
      return;
    }
    watch(e.target);
    syncMobileCandidateBars();
  });

  document.addEventListener('mgl-ime-keyboard-hide', (e) => {
    const visible = document.querySelector('mgl-keyboard[visible]');
    if (visible && visible !== e.target) watch(visible);
    else if (watched === e.target || !visible) watch(null);
  });

  window.visualViewport?.addEventListener('resize', scheduleApply);
  navigator.virtualKeyboard?.addEventListener?.('geometrychange', scheduleApply);
  document.addEventListener('focusin', scheduleApply);
  document.addEventListener('focusout', scheduleApply);
}

/** Re-measure keyboard metrics whenever a mobile candidate bar shows/hides/resizes. */
function observeCandidatesBar(ime) {
  const el = ime.candidatesEl;
  if (!el || !preferVirtualIme()) return () => {};
  const mo = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(() => refreshKeyboardMetrics())
    : null;
  mo?.observe(el, { attributes: true, attributeFilter: ['visible', 'style', 'class'] });

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => refreshKeyboardMetrics())
    : null;
  ro?.observe(el);
  if (el.shadowRoot) {
    for (const child of el.shadowRoot.children) {
      if (child.tagName !== 'STYLE') ro?.observe(child);
    }
  }
  return () => {
    mo?.disconnect();
    ro?.disconnect();
  };
}

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

function createIme(options, { keepSelector } = {}) {
  const virtual = preferVirtualIme();
  const builtInKb = currentMode !== 'system';
  const initialEngineMode = currentMode === 'latin' ? 'latin' : 'mongol';
  const ime = new MglIME({
    profile: virtual ? 'mobile' : 'auto',
    keyboard: virtual ? (builtInKb ? 'virtual' : 'system') : 'auto',
    mode: initialEngineMode,
    provider: imeProvider(),
    mount: document.body,
    ...options,
  });
  if (currentMode === 'system') ime.disable();
  if (ime.keyboardMode === 'virtual' && builtInKb) {
    suppressSystemKeyboard(ime.targetEl);
  }
  const detachKeyboard = attachVirtualKeyboard(ime, { keepSelector });
  const unobserveCand = observeCandidatesBar(ime);
  register(ime);
  return {
    ime,
    refresh() {
      applyModeToInstance(ime, currentMode);
    },
    destroy() {
      unobserveCand();
      detachKeyboard();
      instances.delete(ime);
      ime.destroy();
    },
  };
}

/** IME for a plain <input> / <textarea> (document title, search, command palette). */
export function attachFieldIme(el, { keepSelector } = {}) {
  return createIme({ target: el }, { keepSelector });
}

/**
 * IME for the block editor. Each block is its own contenteditable, so the
 * adapter always targets the one holding the caret. Enter / Backspace from
 * the IME route through the editor's split / merge so they behave like keys.
 */
export function attachEditorIme(host, editor, { keepSelector } = {}) {
  const root = () => host.querySelector('.editor-content') || host;
  const adapter = buildEditorAdapter(root, editor);
  const mergedKeep = keepSelector ? `${keepSelector}, .toolbar` : '.toolbar';
  const handle = createIme(
    {
      target: root(),
      adapter,
      shouldHandle: (ev, activeEl) => {
        if (isReadOnlyContext(root(), activeEl)) return false;
        if (activeEl?.closest?.('.mgl-code-block')) return false;
        // Let wiki autocomplete handle navigation/accept keys when no phonetic composition is active
        if (ev?.type === 'keydown' && document.querySelector('.wiki-ac') && !isImeComposing()) {
          if (['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) {
            return false;
          }
        }
        return true;
      },
    },
    { keepSelector: mergedKeep },
  );
  const { ime } = handle;

  const syncKbAttr = (target) => {
    if (currentMode === 'system') restoreNativeKeyboard(target);
    else if (ime.keyboardMode === 'virtual') suppressSystemKeyboard(target);
  };

  const onFocusIn = (e) => {
    if (isReadOnlyContext(root(), e.target)) return;
    if (e.target?.closest?.('.mgl-code-block')) {
      restoreNativeKeyboard(e.target);
      return;
    }
    syncKbAttr(e.target);
  };
  root().addEventListener('focusin', onFocusIn);

  let scrollRaf = 0;
  const onScroll = () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (ime.keyboardMode === 'virtual') return;
      if (!ime.candidatesEl?.visible) return;
      const rect = adapter.getCaretRect?.();
      if (rect) ime.candidatesEl.positionNear(rect);
    });
  };
  const content = root();
  content.addEventListener('scroll', onScroll, { passive: true });

  return {
    ime,
    /** Re-apply read-only state and inputmode=none after toggling mode or rebuilding blocks. */
    refresh() {
      applyModeToInstance(ime, currentMode);
      if (!isReadOnlyContext(root())) syncKbAttr(root());
    },
    destroy() {
      root().removeEventListener('focusin', onFocusIn);
      content.removeEventListener('scroll', onScroll);
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      handle.destroy();
    },
  };
}

export async function commitPending(ime) {
  const state = ime?.getState?.();
  if (!state || !state.enabled) return;
  if (state.composition || (state.candidates?.length ?? 0) > 0) {
    await ime.core?.commitCurrent?.({ addSpaceAfter: false });
  }
}

// ---------------------------------------------------------------------------
// Adapter (contenteditable text ↔ offsets), from xamt message-composer.js
// ---------------------------------------------------------------------------

const EDITABLE_PART = '.mgl-cell, .toggle-title, .block-content[contenteditable="true"]';
const SKIP = '.list-marker, .callout-icon, .toggle-arrow, input';

let lastEditable = null;

function activeEditable(root) {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const node = sel.anchorNode;
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    const part = el?.closest?.(EDITABLE_PART);
    if (part && root.contains(part)) {
      lastEditable = part;
      return part;
    }
  }
  if (lastEditable && root.contains(lastEditable)) return lastEditable;
  return root.querySelector(EDITABLE_PART);
}

function skipped(node) {
  return node.nodeType === 1 && node.matches?.(SKIP);
}

function serializedLength(node) {
  if (!node) return 0;
  if (node.nodeType === 3) return node.data.length;
  if (node.nodeName === 'BR') return 1;
  if (skipped(node)) return 0;
  let length = 0;
  for (const child of node.childNodes) length += serializedLength(child);
  return length;
}

function serializeText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.data;
  if (node.nodeName === 'BR') return '\n';
  if (skipped(node)) return '';
  let text = '';
  for (const child of node.childNodes) text += serializeText(child);
  return text;
}

function caretIndex(root, container, offset) {
  const range = document.createRange();
  try {
    range.setStart(root, 0);
    range.setEnd(container, offset);
  } catch {
    return serializedLength(root);
  }
  return serializedLength(range.cloneContents());
}

function pointFromIndex(root, index) {
  let left = Math.max(0, index);
  const visit = (node) => {
    if (node.nodeType === 3) {
      if (left <= node.data.length) return { node, offset: left };
      left -= node.data.length;
      return null;
    }
    if (node.nodeName === 'BR') {
      if (left <= 0) {
        const parent = node.parentNode;
        return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, node) };
      }
      left -= 1;
      return null;
    }
    if (skipped(node)) return null;
    if (node.nodeType === 1) {
      for (const child of node.childNodes) {
        const hit = visit(child);
        if (hit) return hit;
      }
    }
    return null;
  };
  const hit = visit(root);
  if (hit) return hit;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let last = null;
  while (walker.nextNode()) last = walker.currentNode;
  if (last) return { node: last, offset: last.data.length };
  return { node: root, offset: root.childNodes.length };
}

function placeRange(el, start, end) {
  const from = pointFromIndex(el, start);
  const to = pointFromIndex(el, end);
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function focusPart(el) {
  if (!el) return;
  const host = el.closest('[contenteditable="true"]') || el;
  if (document.activeElement !== host) host.focus({ preventScroll: true });
}

function buildEditorAdapter(getRoot, editor) {
  return createCustomAdapter({
    getElement: () => activeEditable(getRoot()),
    focus: () => focusPart(activeEditable(getRoot())),
    blur: () => {
      const el = activeEditable(getRoot());
      (el?.closest('[contenteditable="true"]') || el)?.blur?.();
    },
    getText: () => serializeText(activeEditable(getRoot())),
    getSelection: () => {
      const el = activeEditable(getRoot());
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0) {
        const len = serializedLength(el);
        return { start: len, end: len };
      }
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer) && el !== range.commonAncestorContainer) {
        const len = serializedLength(el);
        return { start: len, end: len };
      }
      const start = caretIndex(el, range.startContainer, range.startOffset);
      const end = range.collapsed ? start : caretIndex(el, range.endContainer, range.endOffset);
      return { start, end };
    },
    setSelection: ({ start, end }) => {
      const el = activeEditable(getRoot());
      if (el) placeRange(el, start, end ?? start);
    },
    insertText: (text) => {
      const el = activeEditable(getRoot());
      focusPart(el);
      if (text === '\n' || text === '\r\n') {
        if (!el?.closest('.mgl-cell') && editor.insertBreak()) return;
        document.execCommand('insertLineBreak');
        return;
      }
      document.execCommand('insertText', false, text);
    },
    deleteBackward: () => {
      const el = activeEditable(getRoot());
      focusPart(el);
      if (!el?.closest('.mgl-cell') && editor.deleteAtBoundary()) return;
      document.execCommand('delete');
    },
    deleteForward: () => {
      focusPart(activeEditable(getRoot()));
      document.execCommand('forwardDelete');
    },
    replaceSelection: (text) => {
      focusPart(activeEditable(getRoot()));
      if (!text) {
        document.execCommand('delete');
        return;
      }
      document.execCommand('insertText', false, text);
    },
    getCaretRect: () => {
      const el = activeEditable(getRoot());
      const sel = window.getSelection();
      const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
      const inside = range && el && (el === range.commonAncestorContainer || el.contains(range.commonAncestorContainer));
      if (!inside) return measureCaretRect(null, el);
      const caret = range.cloneRange();
      caret.collapse(true);
      return measureCaretRect(caret, el);
    },
  });
}
