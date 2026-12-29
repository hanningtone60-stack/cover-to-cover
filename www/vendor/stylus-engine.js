/* Cover to Cover — High-Performance Continuous Stylus & Annotation Engine
 * Layered HTML5 <canvas> rendering with:
 *  - Pointer Events + setPointerCapture + getCoalescedEvents()
 *  - Real pressure sensitivity (pen/stylus pressure -> variable width)
 *  - Quadratic Bezier smoothing (no jagged polyline segments)
 *  - Incremental active-stroke rendering (NO full-page redraw on every pointermove!)
 *  - Palm rejection & strict stylus-only mode (prevents accidental touch scrolling/marks)
 *  - Pen tools: ballpoint, fountain, brush, highlighter, eraser
 *  - Persistent preferences (thickness, color, tool, opacity, touch mode, palm rejection)
 *  - Undo & Redo stack helpers
 *  - Full backward compatibility with existing {id, type:'pen'|'hl'|'hlrect', color, w, pts:[[nx,ny],...]} annotations
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtcStylusEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PREFS_KEY = 'reading-tracker.pen-prefs.v1';

  const PEN_COLORS = [
    { hex: '#111827', name: 'Ink Black' },
    { hex: '#1d4ed8', name: 'Cobalt Blue' },
    { hex: '#dc2626', name: 'Crimson Red' },
    { hex: '#15803d', name: 'Forest Green' },
    { hex: '#7c3aed', name: 'Royal Purple' },
    { hex: '#ea580c', name: 'Burnt Orange' },
    { hex: '#fde047', name: 'Sun Yellow' },
    { hex: '#86efac', name: 'Mint' },
    { hex: '#f9a8d4', name: 'Rose' },
    { hex: '#60a5fa', name: 'Sky Blue' }
  ];

  const DEFAULT_PREFS = {
    penWidth: 2.8,          // 0.5 .. 24 (in 1000-unit normalized page width)
    hlWidth: 22,            // 8 .. 60
    eraserRadius: 0.025,    // normalized radius
    penColor: '#1d4ed8',
    hlColor: '#fde047',
    penTool: 'fountain',    // 'ballpoint' | 'fountain' | 'brush' | 'marker'
    penOpacity: 1.0,        // 0.2 .. 1.0
    hlOpacity: 0.36,        // 0.15 .. 0.7
    penOnly: false,         // stylus-only drawing (finger scrolls)
    touchMode: 'scroll',    // when penOnly=true: 'scroll' | 'disabled'
    palmRejection: true     // reject wide/multi-touch contacts during drawing
  };

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function loadPrefs() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null;
      if (!raw) return Object.assign({}, DEFAULT_PREFS);
      const p = JSON.parse(raw);
      return normalizePrefs(p);
    } catch (_) {
      return Object.assign({}, DEFAULT_PREFS);
    }
  }

  function normalizePrefs(p) {
    p = p || {};
    const tools = ['ballpoint', 'fountain', 'brush', 'marker'];
    return {
      penWidth: clamp(Number(p.penWidth) || DEFAULT_PREFS.penWidth, 0.5, 24),
      hlWidth: clamp(Number(p.hlWidth) || DEFAULT_PREFS.hlWidth, 8, 60),
      eraserRadius: clamp(Number(p.eraserRadius) || DEFAULT_PREFS.eraserRadius, 0.008, 0.09),
      penColor: typeof p.penColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(p.penColor) ? p.penColor : DEFAULT_PREFS.penColor,
      hlColor: typeof p.hlColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(p.hlColor) ? p.hlColor : DEFAULT_PREFS.hlColor,
      penTool: tools.includes(p.penTool) ? p.penTool : DEFAULT_PREFS.penTool,
      penOpacity: clamp(p.penOpacity != null ? Number(p.penOpacity) : DEFAULT_PREFS.penOpacity, 0.2, 1.0),
      hlOpacity: clamp(p.hlOpacity != null ? Number(p.hlOpacity) : DEFAULT_PREFS.hlOpacity, 0.15, 0.7),
      penOnly: !!p.penOnly,
      touchMode: p.touchMode === 'disabled' ? 'disabled' : 'scroll',
      palmRejection: p.palmRejection !== false
    };
  }

  function savePrefs(p) {
    const clean = normalizePrefs(p);
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(PREFS_KEY, JSON.stringify(clean));
    } catch (_) {}
    return clean;
  }

  /**
   * Compute effective stroke width multiplier for a given pressure & pen tool.
   */
  function widthForPressure(baseWidth, pressure, tool, scale) {
    const s = scale || 1;
    const pr = (pressure != null && pressure > 0) ? clamp(pressure, 0.08, 1.0) : 0.5;
    let mult = 1;
    if (tool === 'fountain') mult = 0.45 + pr * 0.95;
    else if (tool === 'brush') mult = 0.25 + pr * 1.45;
    else if (tool === 'marker') mult = 1.65;
    else mult = 0.85 + pr * 0.30; // ballpoint
    return Math.max(0.4, baseWidth * mult * s);
  }

  /**
   * Smooth an array of normalized points [[nx,ny],...] into quadratic Bezier SVG path string
   * (used for pdf-lib export and fallback vector rendering).
   */
  function smoothSvgPath(pts, vbW, vbH) {
    if (!pts || !pts.length) return '';
    const W = vbW || 1000, H = vbH || 1414;
    if (pts.length === 1) {
      const x = +(pts[0][0] * W).toFixed(2), y = +(pts[0][1] * H).toFixed(2);
      return `M${x},${y}L${(x + 0.1).toFixed(2)},${y}`;
    }
    let d = `M${(pts[0][0] * W).toFixed(2)},${(pts[0][1] * H).toFixed(2)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = ((pts[i][0] + pts[i + 1][0]) * 0.5 * W).toFixed(2);
      const yc = ((pts[i][1] + pts[i + 1][1]) * 0.5 * H).toFixed(2);
      d += `Q${(pts[i][0] * W).toFixed(2)},${(pts[i][1] * H).toFixed(2)},${xc},${yc}`;
    }
    const last = pts[pts.length - 1];
    d += `L${(last[0] * W).toFixed(2)},${(last[1] * H).toFixed(2)}`;
    return d;
  }

  /**
   * Sample a smoothed stroke into dense polyline points for high-fidelity PDF export.
   */
  function sampleSmoothPoints(pts, stepsPerSeg) {
    if (!pts || pts.length < 3) return (pts || []).slice();
    const steps = Math.max(2, Math.min(8, stepsPerSeg || 4));
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const p0 = i === 1 ? pts[0] : [(pts[i - 1][0] + pts[i][0]) * 0.5, (pts[i - 1][1] + pts[i][1]) * 0.5];
      const p1 = pts[i];
      const p2 = [(pts[i][0] + pts[i + 1][0]) * 0.5, (pts[i][1] + pts[i + 1][1]) * 0.5];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps, mt = 1 - t;
        out.push([
          mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
          mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]
        ]);
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /**
   * Draw a single annotation item onto a 2D canvas context.
   * Coordinates are normalized (0..1) relative to canvas logical width wCss × hCss.
   */
  function drawItem(ctx, item, wCss, hCss) {
    if (!item || !ctx) return;
    const scale = wCss / 1000;
    ctx.save();
    if (item.type === 'hlrect') {
      ctx.globalAlpha = clamp(item.opacity != null ? item.opacity : 0.36, 0.08, 0.85);
      ctx.fillStyle = item.color || '#fde047';
      const rects = item.rects || [];
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        ctx.fillRect(r[0] * wCss, r[1] * hCss, r[2] * wCss, r[3] * hCss);
      }
      ctx.restore();
      return;
    }

    if (item.type === 'text') {
      const size = Math.max(10, (Number(item.fontSize) || 22) * scale);
      ctx.globalAlpha = clamp(item.opacity != null ? item.opacity : 1, 0.1, 1);
      ctx.fillStyle = item.color || '#111827';
      ctx.font = `600 ${size.toFixed(1)}px system-ui, -apple-system, sans-serif`;
      ctx.textBaseline = 'top';
      const lines = String(item.text || '').split('\n');
      const x = (item.x || 0) * wCss;
      let y = (item.y || 0) * hCss;
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], x, y);
        y += size * 1.25;
      }
      ctx.restore();
      return;
    }

    const pts = item.pts;
    if (!pts || !pts.length) { ctx.restore(); return; }

    const isHl = item.type === 'hl';
    const baseW = Number(item.w) || (isHl ? 22 : 3.0);
    const tool = item.tool || (isHl ? 'highlighter' : 'ballpoint');
    const pressures = Array.isArray(item.pressures) && item.pressures.length === pts.length ? item.pressures : null;

    ctx.lineCap = isHl ? 'butt' : 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = item.color || (isHl ? '#fde047' : '#111827');
    ctx.fillStyle = ctx.strokeStyle;
    ctx.globalAlpha = clamp(item.opacity != null ? item.opacity : (isHl ? 0.36 : 1.0), 0.08, 1.0);
    if (isHl) {
      try { ctx.globalCompositeOperation = 'multiply'; } catch (_) {}
    }

    if (pts.length === 1) {
      const r = Math.max(0.5, widthForPressure(baseW, pressures ? pressures[0] : 0.5, isHl ? 'marker' : tool, scale) * 0.5);
      ctx.beginPath();
      ctx.arc(pts[0][0] * wCss, pts[0][1] * hCss, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    // Variable-width pressure strokes for pen (not highlighter) when pressures exist
    if (!isHl && pressures && (tool === 'fountain' || tool === 'brush')) {
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i], p1 = pts[i + 1];
        const prev = i > 0 ? pts[i - 1] : p0;
        const next = i + 2 < pts.length ? pts[i + 2] : p1;
        const mx0 = i === 0 ? p0[0] : (prev[0] + p0[0]) * 0.5;
        const my0 = i === 0 ? p0[1] : (prev[1] + p0[1]) * 0.5;
        const mx1 = i === pts.length - 2 ? p1[0] : (p0[0] + p1[0]) * 0.5;
        const my1 = i === pts.length - 2 ? p1[1] : (p0[1] + p1[1]) * 0.5;
        const avgPr = (pressures[i] + pressures[i + 1]) * 0.5;
        ctx.lineWidth = widthForPressure(baseW, avgPr, tool, scale);
        ctx.beginPath();
        ctx.moveTo(mx0 * wCss, my0 * hCss);
        ctx.quadraticCurveTo(p0[0] * wCss, p0[1] * hCss, mx1 * wCss, my1 * hCss);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    // Smooth single-path quadratic Bezier (fast & crisp for uniform width strokes and highlighters)
    ctx.lineWidth = isHl ? Math.max(2, baseW * scale) : widthForPressure(baseW, pressures ? pressures[0] : 0.5, tool, scale);
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * wCss, pts[0][1] * hCss);
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = (pts[i][0] + pts[i + 1][0]) * 0.5 * wCss;
      const yc = (pts[i][1] + pts[i + 1][1]) * 0.5 * hCss;
      ctx.quadraticCurveTo(pts[i][0] * wCss, pts[i][1] * hCss, xc, yc);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0] * wCss, last[1] * hCss);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Render all committed items onto a base canvas layer (DPI-aware, memory-capped).
   */
  function renderLayer(canvas, items, wCss, hCss, maxDim) {
    if (!canvas) return;
    const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2.0);
    const cap = maxDim || 4096;
    const effW = Math.max(1, Math.min(cap, Math.round(wCss * dpr)));
    const effH = Math.max(1, Math.min(cap, Math.round(hCss * dpr)));
    if (canvas.width !== effW || canvas.height !== effH) {
      canvas.width = effW;
      canvas.height = effH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, effW, effH);
    if (!items || !items.length) return;
    ctx.setTransform(effW / wCss, 0, 0, effH / hCss, 0, 0);
    for (let i = 0; i < items.length; i++) drawItem(ctx, items[i], wCss, hCss);
  }

  /**
   * Create a dual-canvas ink surface (committed layer + ultra-fast live active stroke layer).
   * Drawing updates ONLY the lightweight live canvas via requestAnimationFrame,
   * never clearing/redrawing committed page strokes on pointermove!
   */
  function createStrokeSurface(container) {
    const base = document.createElement('canvas');
    base.className = 'ctc-ink-base';
    const live = document.createElement('canvas');
    live.className = 'ctc-ink-live';
    base.style.cssText = live.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:block;';
    container.appendChild(base);
    container.appendChild(live);

    let rafId = 0;
    let activeStroke = null;
    let logicalW = 1, logicalH = 1;
    let committed = [];
    let lastDrawnIdx = 0;
    let baseCssW = 0, baseCssH = 0;

    function syncSize(wCss, hCss) {
      logicalW = Math.max(1, wCss);
      logicalH = Math.max(1, hCss);
      const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2.0);
      const cap = 4096;
      const effW = Math.max(1, Math.min(cap, Math.round(logicalW * dpr)));
      const effH = Math.max(1, Math.min(cap, Math.round(logicalH * dpr)));
      if (live.width !== effW || live.height !== effH) {
        live.width = effW;
        live.height = effH;
      }
      // Only repaint committed ink when the surface actually changed size. pointerdown calls
      // syncSize before every stroke; redrawing the whole page there added pen-down latency.
      if (baseCssW !== logicalW || baseCssH !== logicalH || base.width !== effW || base.height !== effH) {
        renderLayer(base, committed, logicalW, logicalH, cap);
        baseCssW = logicalW;
        baseCssH = logicalH;
      }
    }

    function setCommitted(items, wCss, hCss) {
      committed = Array.isArray(items) ? items : [];
      if (wCss && hCss) {
        logicalW = Math.max(1, wCss);
        logicalH = Math.max(1, hCss);
      }
      renderLayer(base, committed, logicalW, logicalH, 4096);
      baseCssW = logicalW;
      baseCssH = logicalH;
    }

    function flushLive() {
      rafId = 0;
      const ctx = live.getContext('2d');
      if (!ctx) return;
      const dprX = live.width / logicalW;
      const dprY = live.height / logicalH;
      if (!activeStroke) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, live.width, live.height);
        return;
      }
      // For highlighter or variable-width pen, clear live layer ONLY (super cheap — 1 stroke!)
      // and draw smoothly; committed strokes on `base` are untouched.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, live.width, live.height);
      ctx.setTransform(dprX, 0, 0, dprY, 0, 0);
      drawItem(ctx, activeStroke, logicalW, logicalH);
      lastDrawnIdx = activeStroke.pts.length;
    }

    function scheduleLive() {
      if (rafId) return;
      if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(flushLive);
      else flushLive();
    }

    function beginStroke(stroke, wCss, hCss) {
      if (wCss && hCss) {
        logicalW = Math.max(1, wCss);
        logicalH = Math.max(1, hCss);
        const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2.0);
        const effW = Math.max(1, Math.min(4096, Math.round(logicalW * dpr)));
        const effH = Math.max(1, Math.min(4096, Math.round(logicalH * dpr)));
        if (live.width !== effW || live.height !== effH) { live.width = effW; live.height = effH; }
      }
      activeStroke = stroke;
      lastDrawnIdx = 0;
      scheduleLive();
    }

    function pushPoint(nx, ny, pressure) {
      if (!activeStroke) return false;
      const pts = activeStroke.pts;
      const last = pts[pts.length - 1];
      // Tight epsilon so handwriting curves & loops stay silky smooth
      if (last && Math.hypot(nx - last[0], ny - last[1]) < 0.0006) return false;
      pts.push([+nx.toFixed(5), +ny.toFixed(5)]);
      if (Array.isArray(activeStroke.pressures)) {
        const pr = (pressure != null && pressure > 0) ? +clamp(pressure, 0.05, 1.0).toFixed(3) : 0.5;
        activeStroke.pressures.push(pr);
      }
      scheduleLive();
      return true;
    }

    function endStroke() {
      if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0; }
      const done = activeStroke;
      activeStroke = null;
      lastDrawnIdx = 0;
      const ctx = live.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, live.width, live.height);
      }
      // Incrementally paint just the newly finished stroke onto base (O(1) per stroke!)
      if (done && done.pts && done.pts.length) {
        const bCtx = base.getContext('2d');
        if (bCtx) {
          bCtx.setTransform(base.width / logicalW, 0, 0, base.height / logicalH, 0, 0);
          drawItem(bCtx, done, logicalW, logicalH);
        }
      }
      return done;
    }

    function cancelStroke() {
      if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0; }
      activeStroke = null;
      lastDrawnIdx = 0;
      const ctx = live.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, live.width, live.height);
      }
    }

    function destroy() {
      cancelStroke();
      // Release GPU/RAM backing stores explicitly to prevent leaks on large PDFs
      base.width = 0; base.height = 0;
      live.width = 0; live.height = 0;
      base.remove();
      live.remove();
    }

    return { base, live, syncSize, setCommitted, beginStroke, pushPoint, endStroke, cancelStroke, destroy };
  }

  /**
   * Decide whether a PointerEvent should be treated as a drawing input or rejected (palm / touch-scroll).
   */
  function shouldDrawPointer(e, prefs, activePointerId, annMode) {
    if (!e) return false;
    if (annMode === 'read') return false;
    // If a stroke is already active, only accept events from that same pointer (prevents touch interrupting pen!)
    if (activePointerId != null && e.pointerId !== activePointerId) return false;
    const isPen = e.pointerType === 'pen';
    const isMouse = e.pointerType === 'mouse';
    const isTouch = e.pointerType === 'touch';

    if (isMouse) {
      const btn = typeof e.button === 'number' ? e.button : 0;
      const btns = typeof e.buttons === 'number' ? e.buttons : 0;
      if (btn > 0) return false; // right/middle mouse buttons never ink
      if (btns > 0 && (btns & 1) === 0) return false; // only primary button held
    }
    if (isPen) return true;
    if (!isMouse) {
      // Touch (and unknown non-mouse pointers) are rejected in stylus-only mode so fingers scroll.
      if (prefs && prefs.penOnly) return false;
      if (prefs && prefs.palmRejection) {
        // A secondary contact during an active gesture is another finger or a resting palm.
        if (e.isPrimary === false) return false;
        // Palm rejection must not reject normal finger contacts. Contact geometry varies a
        // lot between touchscreens (many phones report 30-45 CSS px for a fingertip), so only
        // reject contacts that are broad in BOTH axes and clearly palm-sized.
        const w = Number(e.width) || 0;
        const h = Number(e.height) || 0;
        if (w > 40 && h > 40) return false;
      }
    }
    return true;
  }

  /**
   * Hit-test eraser against normalized point (nx, ny).
   */
  function hitTestItem(item, nx, ny, radius) {
    const r = radius || 0.025;
    if (!item) return false;
    if (item.type === 'hlrect') {
      return (item.rects || []).some(rc => nx >= rc[0] - r && nx <= rc[0] + rc[2] + r && ny >= rc[1] - r && ny <= rc[1] + rc[3] + r);
    }
    if (item.type === 'text') {
      const x = item.x || 0, y = item.y || 0;
      return nx >= x - r && nx <= x + 0.25 && ny >= y - r && ny <= y + 0.06;
    }
    const pts = item.pts || [];
    for (let i = 0; i < pts.length; i++) {
      if (Math.hypot(pts[i][0] - nx, pts[i][1] - ny) <= r) return true;
      if (i + 1 < pts.length) {
        // Segment distance check for fast strokes with sparse points
        const ax = pts[i][0], ay = pts[i][1], bx = pts[i + 1][0], by = pts[i + 1][1];
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
        if (len2 > 0) {
          const t = clamp(((nx - ax) * dx + (ny - ay) * dy) / len2, 0, 1);
          if (Math.hypot(nx - (ax + t * dx), ny - (ay + t * dy)) <= r) return true;
        }
      }
    }
    return false;
  }

  /**
   * Undo / Redo history manager.
   */
  function createHistory(limit) {
    const max = Math.max(20, limit || 120);
    const undoStack = [];
    const redoStack = [];
    return {
      push(entry) {
        undoStack.push(entry);
        if (undoStack.length > max) undoStack.shift();
        redoStack.length = 0;
      },
      undo() {
        if (!undoStack.length) return null;
        const entry = undoStack.pop();
        redoStack.push(entry);
        return entry;
      },
      redo() {
        if (!redoStack.length) return null;
        const entry = redoStack.pop();
        undoStack.push(entry);
        return entry;
      },
      canUndo() { return undoStack.length > 0; },
      canRedo() { return redoStack.length > 0; },
      clear() { undoStack.length = 0; redoStack.length = 0; },
      counts() { return { undo: undoStack.length, redo: redoStack.length }; }
    };
  }

  return {
    PREFS_KEY,
    PEN_COLORS,
    DEFAULT_PREFS,
    loadPrefs,
    normalizePrefs,
    savePrefs,
    widthForPressure,
    smoothSvgPath,
    sampleSmoothPoints,
    drawItem,
    renderLayer,
    createStrokeSurface,
    shouldDrawPointer,
    hitTestItem,
    createHistory
  };
});
