/**
 * Interactive Force-Directed Knowledge Graph page (<canvas>).
 * Supports desktop pan/wheel-zoom, mobile pinch-to-zoom, node dragging,
 * neighbor highlighting, theme-aware cached palette, and vertical-lr Mongolian labels.
 */
import { buildKnowledgeGraph, openOrCreateByTitle } from '../services/links.js';
import { on } from '../events.js';
import { navigate } from '../router.js';
import { t } from '../i18n.js';
import { h } from '../util.js';

const MIN_SCALE = 0.2;
const MAX_SCALE = 3.5;

export function mountGraph(container) {
  let includeTags = true;
  let includeOrphans = true;
  let alive = true;
  let rafId = 0;

  const tagBtn = h('button', {
    type: 'button',
    class: 'chip is-active',
    onclick: () => {
      includeTags = !includeTags;
      tagBtn.classList.toggle('is-active', includeTags);
      void reloadData();
    },
  }, `# ${t('tags')}`);

  const orphanBtn = h('button', {
    type: 'button',
    class: 'chip is-active',
    onclick: () => {
      includeOrphans = !includeOrphans;
      orphanBtn.classList.toggle('is-active', includeOrphans);
      void reloadData();
    },
  }, t('all'));

  const zoomInBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost',
    'aria-label': 'Zoom in',
    onclick: () => zoomAt(width / 2, height / 2, 1.25),
  }, h('span', { class: 'btn__icon' }, '＋'));

  const zoomOutBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost',
    'aria-label': 'Zoom out',
    onclick: () => zoomAt(width / 2, height / 2, 0.8),
  }, h('span', { class: 'btn__icon' }, '−'));

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost',
    'aria-label': 'Reset view',
    onclick: () => resetCamera(),
  }, h('span', { class: 'btn__icon' }, '⌖'));

  const head = h('header', { class: 'note-view__head', dataset: { mnScrollY: '' } },
    h('h1', { class: 'page-head__title' }, t('graph')),
    h('div', { class: 'page-head__group' }, tagBtn, orphanBtn),
    h('div', { class: 'page-head__group' }, zoomInBtn, zoomOutBtn, resetBtn));

  const canvas = h('canvas', { class: 'graph-canvas' });
  const emptyEl = h('p', { class: 'doc-list__empty graph-empty', hidden: true }, t('empty'));
  const stage = h('section', { class: 'page note-view__body graph-stage' }, canvas, emptyEl);

  container.replaceChildren(h('div', { class: 'note-view' }, head, stage));

  const ctx = canvas.getContext('2d');
  let width = 800;
  let height = 600;
  let dpr = window.devicePixelRatio || 1;

  // Cached theme tokens to avoid calling getComputedStyle() on every animation frame
  let palette = {
    accent: '#256fb8',
    gold: '#1e8296',
    text: '#142233',
    muted: '#526982',
    line: 'rgba(34, 82, 134, 0.28)',
    daily: '#168092',
    fontMongol: 'serif',
    fontSize: 14,
  };

  function refreshPalette() {
    const style = getComputedStyle(document.documentElement);
    const scaleRaw = Number(style.getPropertyValue('--app-font-scale').trim());
    const fontScale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;
    palette = {
      accent: style.getPropertyValue('--app-accent').trim() || '#256fb8',
      gold: style.getPropertyValue('--app-accent-2').trim() || '#1e8296',
      text: style.getPropertyValue('--app-text').trim() || '#142233',
      muted: style.getPropertyValue('--app-muted').trim() || '#526982',
      line: style.getPropertyValue('--app-line-strong').trim() || 'rgba(34, 82, 134, 0.28)',
      daily: style.getPropertyValue('--app-daily-color').trim() || '#168092',
      fontMongol: style.getPropertyValue('--app-font-mongol').trim() || 'serif',
      fontSize: Math.round(14 * fontScale),
    };
  }

  // Physics and camera state
  let nodes = [];
  let edges = [];
  let adj = new Map();
  let cam = { x: 0, y: 0, k: 1 };
  let alpha = 1;
  let hovered = null;
  let dragged = null;
  let panning = false;
  let panStart = { x: 0, y: 0 };
  let pointerMoved = false;

  // Multi-touch pinch state
  const activePointers = new Map();
  let pinching = false;
  let pinchDist = 0;
  let pinchMid = { x: 0, y: 0 };

  function resize() {
    const rect = stage.getBoundingClientRect();
    width = Math.max(300, rect.width);
    height = Math.max(300, rect.height);
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    alpha = Math.max(alpha, 0.25);
    scheduleTick();
  }

  function resetCamera() {
    cam = { x: width / 2, y: height / 2, k: 1 };
    alpha = Math.max(alpha, 0.35);
    scheduleTick();
  }

  function zoomAt(sx, sy, factor) {
    const nextK = Math.min(MAX_SCALE, Math.max(MIN_SCALE, cam.k * factor));
    if (nextK === cam.k) return;
    cam.x = sx - ((sx - cam.x) / cam.k) * nextK;
    cam.y = sy - ((sy - cam.y) / cam.k) * nextK;
    cam.k = nextK;
    scheduleTick();
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - cam.x) / cam.k,
      y: (sy - cam.y) / cam.k,
    };
  }

  function nodeRadius(n) {
    return Math.min(18, 5.5 + Math.sqrt(n.degree || 0) * 2.4);
  }

  function hitTest(sx, sy, isTouch = false) {
    const p = screenToWorld(sx, sy);
    const slop = (isTouch ? 12 : 4) / cam.k;
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const n = nodes[i];
      const r = nodeRadius(n) + slop;
      const dx = p.x - n.x;
      const dy = p.y - n.y;
      if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
  }

  async function reloadData() {
    const prevPos = new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
    const data = await buildKnowledgeGraph({ includeTags, includeOrphans });
    if (!alive) return;

    const count = data.nodes.length;
    emptyEl.hidden = count > 0;
    nodes = data.nodes.map((n, i) => {
      const old = prevPos.get(n.id);
      const angle = (i / Math.max(1, count)) * Math.PI * 2;
      const radius = 40 + Math.sqrt(i + 1) * 28;
      return {
        ...n,
        x: old ? old.x : Math.cos(angle) * radius,
        y: old ? old.y : Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
      };
    });

    const byId = new Map(nodes.map((n) => [n.id, n]));
    edges = data.edges
      .map((e) => ({ ...e, sourceNode: byId.get(e.source), targetNode: byId.get(e.target) }))
      .filter((e) => e.sourceNode && e.targetNode);

    adj = new Map();
    edges.forEach((e) => {
      if (!adj.has(e.sourceNode.id)) adj.set(e.sourceNode.id, new Set());
      if (!adj.has(e.targetNode.id)) adj.set(e.targetNode.id, new Set());
      adj.get(e.sourceNode.id).add(e.targetNode.id);
      adj.get(e.targetNode.id).add(e.sourceNode.id);
    });

    hovered = null;
    dragged = null;
    if (cam.x === 0 && cam.y === 0) resetCamera();
    alpha = 1;
    scheduleTick();
  }

  function stepPhysics() {
    if (alpha < 0.005 && !dragged) return false;
    const N = nodes.length;
    const repulsion = 950;
    const springLen = 85;
    const springK = 0.045;
    const centerGravity = 0.012;

    // 1. Coulomb repulsion + weak center gravity
    for (let i = 0; i < N; i += 1) {
      const a = nodes[i];
      a.vx -= a.x * centerGravity * alpha;
      a.vy -= a.y * centerGravity * alpha;
      for (let j = i + 1; j < N; j += 1) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = (Math.random() - 0.5) * 2;
          dy = (Math.random() - 0.5) * 2;
          d2 = dx * dx + dy * dy;
        }
        if (d2 > 360000) continue;
        const f = (repulsion * alpha) / d2;
        const fx = dx * f;
        const fy = dy * f;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    // 2. Hooke spring attraction along edges
    for (const e of edges) {
      const a = e.sourceNode;
      const b = e.targetNode;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const targetLen = e.kind === 'child' ? springLen * 0.75 : springLen;
      const f = (dist - targetLen) * springK * alpha;
      const fx = (dx / dist) * f;
      const fy = (dy / dist) * f;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }

    // 3. Velocity damping and integration
    for (const n of nodes) {
      if (n === dragged) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x += n.vx;
      n.y += n.vy;
    }

    alpha *= 0.97;
    return true;
  }

  function draw() {
    const {
      accent: colAccent,
      gold: colGold,
      text: colText,
      muted: colMuted,
      line: colLine,
      daily: colDaily,
      fontMongol,
      fontSize,
    } = palette;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.k, cam.k);

    const focusNode = dragged || hovered;
    const neighborSet = focusNode ? (adj.get(focusNode.id) || new Set()) : null;

    // 1. Render edges
    for (const e of edges) {
      const isHi = focusNode
        && (e.sourceNode === focusNode || e.targetNode === focusNode);
      ctx.beginPath();
      if (e.kind === 'tag') ctx.setLineDash([4 / cam.k, 4 / cam.k]);
      else ctx.setLineDash([]);
      ctx.moveTo(e.sourceNode.x, e.sourceNode.y);
      ctx.lineTo(e.targetNode.x, e.targetNode.y);
      ctx.lineWidth = (isHi ? 2 : 1.1) / cam.k;
      ctx.strokeStyle = isHi ? colAccent : colLine;
      ctx.globalAlpha = focusNode ? (isHi ? 0.95 : 0.18) : 0.65;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 2. Render nodes and vertical Mongolian labels
    const regularFont = `${fontSize}px ${fontMongol}`;
    const boldFont = `600 ${fontSize}px ${fontMongol}`;

    for (const n of nodes) {
      const r = nodeRadius(n);
      const isFocus = n === focusNode;
      const isNeighbor = neighborSet ? neighborSet.has(n.id) : false;
      const dimmed = focusNode && !isFocus && !isNeighbor;

      ctx.globalAlpha = dimmed ? 0.22 : 1;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);

      if (n.kind === 'tag') {
        ctx.fillStyle = colGold;
      } else if (n.kind === 'daily') {
        ctx.fillStyle = colDaily;
      } else if (n.kind === 'ghost') {
        ctx.strokeStyle = colMuted;
        ctx.lineWidth = 1.5 / cam.k;
        ctx.stroke();
      } else {
        ctx.fillStyle = colAccent;
      }
      if (n.kind !== 'ghost') ctx.fill();

      if (isFocus) {
        ctx.lineWidth = 2.5 / cam.k;
        ctx.strokeStyle = colText;
        ctx.stroke();
      }

      // Draw traditional Mongolian label rotated 90deg clockwise (top-to-bottom)
      if (cam.k >= 0.55 || isFocus || isNeighbor) {
        const text = (n.label || t('untitled')).slice(0, 22);
        ctx.save();
        ctx.translate(n.x, n.y + r + 6 / cam.k);
        ctx.rotate(Math.PI / 2);
        ctx.font = isFocus ? boldFont : regularFont;
        ctx.fillStyle = isFocus ? colAccent : colText;
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 0, 0);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  function scheduleTick() {
    if (rafId || !alive) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (!alive) return;
      const moving = stepPhysics();
      draw();
      if (moving) scheduleTick();
    });
  }

  // -------------------------------------------------------------------------
  // Pointer, multi-touch pinch-zoom, and wheel interactions
  // -------------------------------------------------------------------------

  const getLocalXY = (e) => {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  function twoFingerMetrics() {
    const pts = [...activePointers.values()];
    const a = pts[0];
    const b = pts[1];
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    canvas.setPointerCapture?.(e.pointerId);
    const pos = getLocalXY(e);
    activePointers.set(e.pointerId, pos);

    // Transition to pinch-to-zoom when a second touch pointer lands
    if (activePointers.size >= 2) {
      dragged = null;
      panning = false;
      pointerMoved = true;
      pinching = true;
      const m = twoFingerMetrics();
      pinchDist = m.dist;
      pinchMid = m.mid;
      scheduleTick();
      return;
    }

    pointerMoved = false;
    panStart = pos;
    const hit = hitTest(pos.x, pos.y, e.pointerType === 'touch');
    if (hit) {
      dragged = hit;
      alpha = Math.max(alpha, 0.3);
      scheduleTick();
    } else {
      panning = true;
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const pos = getLocalXY(e);
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, pos);
    }

    // Two-finger pinch zoom + simultaneous pan around the finger midpoint
    if (pinching && activePointers.size >= 2) {
      const m = twoFingerMetrics();
      cam.x += m.mid.x - pinchMid.x;
      cam.y += m.mid.y - pinchMid.y;
      if (pinchDist > 1) {
        zoomAt(m.mid.x, m.mid.y, m.dist / pinchDist);
      } else {
        scheduleTick();
      }
      pinchDist = m.dist;
      pinchMid = m.mid;
      return;
    }

    if (activePointers.size === 1) {
      if (Math.hypot(pos.x - panStart.x, pos.y - panStart.y) > 4) pointerMoved = true;

      if (dragged) {
        const p = screenToWorld(pos.x, pos.y);
        dragged.x = p.x;
        dragged.y = p.y;
        alpha = Math.max(alpha, 0.25);
        scheduleTick();
        return;
      }
      if (panning) {
        cam.x += pos.x - panStart.x;
        cam.y += pos.y - panStart.y;
        panStart = pos;
        scheduleTick();
        return;
      }
    }

    if (e.pointerType !== 'touch') {
      const hit = hitTest(pos.x, pos.y, false);
      if (hit !== hovered) {
        hovered = hit;
        canvas.style.cursor = hit ? 'pointer' : 'grab';
        scheduleTick();
      }
    }
  });

  const endPointer = (e) => {
    activePointers.delete(e.pointerId);
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }

    if (pinching) {
      if (activePointers.size === 1) {
        // Hand off seamlessly to single-finger panning with the remaining pointer
        const remaining = activePointers.values().next().value;
        pinching = false;
        dragged = null;
        panning = true;
        pointerMoved = true;
        panStart = { ...remaining };
      } else if (activePointers.size === 0) {
        pinching = false;
        panning = false;
        dragged = null;
      }
      return;
    }

    if (dragged && !pointerMoved) {
      const target = dragged;
      dragged = null;
      if (target.kind === 'tag') {
        navigate(`/tags/${encodeURIComponent(target.rawTag)}`);
      } else if (target.kind === 'daily') {
        navigate(`/today/${encodeURIComponent(target.label)}`);
      } else if (target.kind === 'doc' && target.docId) {
        navigate(`/doc/${target.docId}`);
      } else if (target.kind === 'ghost' && target.label) {
        void openOrCreateByTitle(target.label);
      }
      return;
    }
    dragged = null;
    panning = false;
  };

  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x, y } = getLocalXY(e);
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    zoomAt(x, y, factor);
  }, { passive: false });

  const ro = new ResizeObserver(resize);
  ro.observe(stage);

  // Refresh cached palette immediately when dark/light mode or font scale changes
  const themeObserver = new MutationObserver(() => {
    refreshPalette();
    scheduleTick();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'style'],
  });

  const offDocs = on('documents-changed', () => { void reloadData(); });
  const offBlocks = on('blocks-changed', () => { void reloadData(); });

  refreshPalette();
  resize();
  resetCamera();
  void reloadData();

  return {
    destroy() {
      alive = false;
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      themeObserver.disconnect();
      offDocs();
      offBlocks();
    },
  };
}
