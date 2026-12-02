/**
 * views/admin/charts.js — Pure inline SVG charts for the WAOS Control Center (zero CDN).
 *
 * Every node is built with createElementNS / textContent (strict CSP, no HTML-string injection).
 * Colors come from admin.css: `.adm-chart-*` classes + `.adm-series-N` palette, which set
 * `--chart-color` from WDS tokens so charts follow Light/Dark automatically.
 *
 * Exports:
 *   renderSvgBarChart({ labels, values, unit, colorVar, height, title, valueFormatter })
 *   renderSvgMultiBarChart({ labels, series, height, unit, orientation, max, title, valueFormatter })
 *   renderSvgScatterChart({ points, seriesNames, height, yMax, thresholds, showTrend, xFormatter, unit })
 * Each returns a `div.adm-chart` element (tooltip included) ready to append.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';
const SERIES_COUNT = 6;
const VIEW_W = 640;

function svgEl(tag, attrs = null, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      node.setAttribute(k, String(v));
    }
  }
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function htmlEl(tag, className, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Round a max value up to a "nice" axis ceiling (1/2/2.5/5 × 10^n). */
export function niceCeil(value) {
  const v = Math.max(0, toNum(value));
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (v <= m * base) return m * base;
  }
  return 10 * base;
}

export function formatCompact(v) {
  const n = toNum(v);
  const abs = Math.abs(n);
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(1);
}

function seriesClass(index) {
  const i = Math.abs(Number(index) || 0) % SERIES_COUNT;
  return `adm-series-${i}`;
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

/** Build wrapper + tooltip; tooltip positions are percentages of the viewBox. */
function createFrame(viewH, ariaLabel) {
  const wrap = htmlEl('div', 'adm-chart');
  const svg = svgEl('svg', {
    viewBox: `0 0 ${VIEW_W} ${viewH}`,
    role: 'img',
    'aria-label': ariaLabel || 'Gráfica',
    preserveAspectRatio: 'xMidYMid meet'
  });
  const tip = htmlEl('div', 'adm-chart-tooltip');
  tip.hidden = true;
  wrap.append(svg, tip);

  const showTip = (target) => {
    const text = target.getAttribute('data-tip');
    if (!text) return;
    const cx = Number(target.getAttribute('data-tx'));
    const cy = Number(target.getAttribute('data-ty'));
    tip.textContent = text;
    tip.style.setProperty('left', `${(cx / VIEW_W) * 100}%`);
    tip.style.setProperty('top', `${(cy / viewH) * 100}%`);
    tip.hidden = false;
  };
  const hideTip = () => { tip.hidden = true; };
  const findTarget = (ev) => {
    let n = ev.target;
    while (n && n !== wrap) {
      if (n.getAttribute && n.getAttribute('data-tip')) return n;
      n = n.parentNode;
    }
    return null;
  };
  wrap.addEventListener('pointerover', (ev) => {
    const t = findTarget(ev);
    if (t) showTip(t); else hideTip();
  });
  wrap.addEventListener('pointerleave', hideTip);
  wrap.addEventListener('focusin', (ev) => { const t = findTarget(ev); if (t) showTip(t); });
  wrap.addEventListener('focusout', hideTip);
  return { wrap, svg };
}

function drawYGrid(svg, { padL, padT, plotW, plotH, max, ticks = 4, unit = '', formatter = formatCompact }) {
  const grid = svgEl('g', { class: 'adm-chart-grid' });
  const axis = svgEl('g', { class: 'adm-chart-axis' });
  for (let i = 0; i <= ticks; i++) {
    const val = (max / ticks) * i;
    const y = padT + plotH - (i / ticks) * plotH;
    grid.appendChild(svgEl('line', { x1: padL, x2: padL + plotW, y1: y, y2: y }));
    axis.appendChild(svgEl('text', { x: padL - 6, y: y + 3.5, 'text-anchor': 'end' }, `${formatter(val)}${i === ticks && unit ? ` ${unit}` : ''}`));
  }
  svg.append(grid, axis);
}

function drawXGrid(svg, { padL, padT, plotW, plotH, max, ticks = 4, unit = '', formatter = formatCompact }) {
  const grid = svgEl('g', { class: 'adm-chart-grid' });
  const axis = svgEl('g', { class: 'adm-chart-axis' });
  for (let i = 0; i <= ticks; i++) {
    const val = (max / ticks) * i;
    const x = padL + (i / ticks) * plotW;
    grid.appendChild(svgEl('line', { x1: x, x2: x, y1: padT, y2: padT + plotH }));
    axis.appendChild(svgEl('text', { x, y: padT + plotH + 14, 'text-anchor': 'middle' }, `${formatter(val)}${i === ticks && unit ? ` ${unit}` : ''}`));
  }
  svg.append(grid, axis);
}

function emptyChart(message) {
  const wrap = htmlEl('div', 'adm-chart');
  wrap.appendChild(htmlEl('div', 'adm-empty', message || 'Sin datos para graficar'));
  return wrap;
}

/**
 * Single-series vertical bar chart.
 * colorVar: CSS custom property name (e.g. '--wa-accent') or a series index (0-5).
 */
export function renderSvgBarChart({
  labels = [],
  values = [],
  unit = '',
  colorVar = null,
  height = 220,
  title = '',
  valueFormatter = formatCompact
} = {}) {
  const n = Math.min(labels.length, values.length);
  if (n === 0) return emptyChart();
  const viewH = Math.max(140, Number(height) || 220);
  const padL = 44, padR = 12, padT = 18, padB = 34;
  const plotW = VIEW_W - padL - padR;
  const plotH = viewH - padT - padB;
  const nums = values.slice(0, n).map(toNum);
  const max = niceCeil(Math.max(...nums, 0));

  const { wrap, svg } = createFrame(viewH, title || 'Gráfica de barras');
  if (typeof colorVar === 'number') {
    wrap.classList.add(seriesClass(colorVar));
  } else if (typeof colorVar === 'string' && /^--[a-zA-Z0-9-]+$/.test(colorVar)) {
    wrap.style.setProperty('--chart-color', `var(${colorVar})`);
  }

  drawYGrid(svg, { padL, padT, plotW, plotH, max, formatter: valueFormatter });

  const slot = plotW / n;
  const barW = Math.max(2, Math.min(48, slot * 0.62));
  const labelEvery = Math.max(1, Math.ceil(n / 12));
  const bars = svgEl('g');
  const values_ = svgEl('g');
  const axis = svgEl('g', { class: 'adm-chart-axis' });

  for (let i = 0; i < n; i++) {
    const v = nums[i];
    const h = (v / max) * plotH;
    const x = padL + i * slot + (slot - barW) / 2;
    const y = padT + plotH - h;
    const tipText = `${labels[i]}: ${valueFormatter(v)}${unit ? ` ${unit}` : ''}`;
    const rect = svgEl('rect', {
      class: 'adm-chart-bar',
      x: x.toFixed(2),
      y: y.toFixed(2),
      width: barW.toFixed(2),
      height: Math.max(0, h).toFixed(2),
      rx: Math.min(4, barW / 3).toFixed(2),
      tabindex: '0',
      'data-tip': tipText,
      'data-tx': (x + barW / 2).toFixed(1),
      'data-ty': y.toFixed(1)
    });
    rect.appendChild(svgEl('title', null, tipText));
    bars.appendChild(rect);
    if (n <= 16 && v > 0) {
      values_.appendChild(svgEl('text', {
        class: 'adm-chart-value',
        x: (x + barW / 2).toFixed(1),
        y: (y - 4).toFixed(1),
        'text-anchor': 'middle'
      }, valueFormatter(v)));
    }
    if (i % labelEvery === 0) {
      axis.appendChild(svgEl('text', {
        x: (padL + i * slot + slot / 2).toFixed(1),
        y: viewH - 12,
        'text-anchor': 'middle'
      }, truncate(labels[i], 12)));
    }
  }
  svg.append(bars, values_, axis);
  return wrap;
}

/**
 * Grouped multi-series bar chart.
 * series: [{ name, values: number[], seriesIndex? }]
 * orientation: 'vertical' (default, grouped columns) | 'horizontal' (rows; long model names).
 */
export function renderSvgMultiBarChart({
  labels = [],
  series = [],
  height = null,
  unit = '',
  orientation = 'vertical',
  max = null,
  title = '',
  valueFormatter = formatCompact,
  legend = true
} = {}) {
  const list = (Array.isArray(series) ? series : []).filter((s) => s && Array.isArray(s.values));
  const n = labels.length;
  if (n === 0 || list.length === 0) return emptyChart();
  const allValues = list.flatMap((s) => s.values.slice(0, n).map(toNum));
  const ceil = max !== null && Number(max) > 0 ? Number(max) : niceCeil(Math.max(...allValues, 0));
  const horizontal = orientation === 'horizontal';

  let viewH;
  if (horizontal) {
    const rowH = Math.max(18, list.length * 12 + 8);
    viewH = Math.max(140, Number(height) || (n * rowH + 40));
  } else {
    viewH = Math.max(140, Number(height) || 240);
  }

  const { wrap, svg } = createFrame(viewH, title || 'Gráfica comparativa');
  const groups = list.map((s, si) => svgEl('g', { class: seriesClass(s.seriesIndex ?? si) }));

  if (horizontal) {
    const padL = 150, padR = 40, padT = 8, padB = 26;
    const plotW = VIEW_W - padL - padR;
    const plotH = viewH - padT - padB;
    drawXGrid(svg, { padL, padT, plotW, plotH, max: ceil, unit, formatter: valueFormatter });
    const slot = plotH / n;
    const barH = Math.max(3, Math.min(14, (slot - 6) / list.length));
    const axis = svgEl('g', { class: 'adm-chart-axis' });
    const valuesG = svgEl('g');
    for (let i = 0; i < n; i++) {
      const groupTop = padT + i * slot + (slot - barH * list.length) / 2;
      axis.appendChild(svgEl('text', {
        x: padL - 8,
        y: (padT + i * slot + slot / 2 + 3.5).toFixed(1),
        'text-anchor': 'end'
      }, truncate(labels[i], 24)));
      list.forEach((s, si) => {
        const v = toNum(s.values[i]);
        const w = (Math.min(v, ceil) / ceil) * plotW;
        const y = groupTop + si * barH;
        const tipText = `${labels[i]} · ${s.name}: ${valueFormatter(v)}${unit ? ` ${unit}` : ''}`;
        const rect = svgEl('rect', {
          class: 'adm-chart-bar',
          x: padL,
          y: y.toFixed(2),
          width: Math.max(0, w).toFixed(2),
          height: Math.max(1, barH - 1).toFixed(2),
          rx: 2,
          tabindex: '0',
          'data-tip': tipText,
          'data-tx': (padL + w / 2).toFixed(1),
          'data-ty': y.toFixed(1)
        });
        rect.appendChild(svgEl('title', null, tipText));
        groups[si].appendChild(rect);
        if (v > 0 && barH >= 8) {
          valuesG.appendChild(svgEl('text', {
            class: 'adm-chart-value',
            x: (padL + w + 4).toFixed(1),
            y: (y + barH - 2).toFixed(1)
          }, valueFormatter(v)));
        }
      });
    }
    svg.append(...groups, valuesG, axis);
  } else {
    const padL = 44, padR = 12, padT = 18, padB = 34;
    const plotW = VIEW_W - padL - padR;
    const plotH = viewH - padT - padB;
    drawYGrid(svg, { padL, padT, plotW, plotH, max: ceil, unit, formatter: valueFormatter });
    const slot = plotW / n;
    const groupW = Math.max(4, slot * 0.74);
    const barW = Math.max(2, groupW / list.length - 1);
    const labelEvery = Math.max(1, Math.ceil(n / 12));
    const axis = svgEl('g', { class: 'adm-chart-axis' });
    for (let i = 0; i < n; i++) {
      const gx = padL + i * slot + (slot - groupW) / 2;
      list.forEach((s, si) => {
        const v = toNum(s.values[i]);
        const h = (Math.min(v, ceil) / ceil) * plotH;
        const x = gx + si * (barW + 1);
        const y = padT + plotH - h;
        const tipText = `${labels[i]} · ${s.name}: ${valueFormatter(v)}${unit ? ` ${unit}` : ''}`;
        const rect = svgEl('rect', {
          class: 'adm-chart-bar',
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: barW.toFixed(2),
          height: Math.max(0, h).toFixed(2),
          rx: Math.min(3, barW / 3).toFixed(2),
          tabindex: '0',
          'data-tip': tipText,
          'data-tx': (x + barW / 2).toFixed(1),
          'data-ty': y.toFixed(1)
        });
        rect.appendChild(svgEl('title', null, tipText));
        groups[si].appendChild(rect);
      });
      if (i % labelEvery === 0) {
        axis.appendChild(svgEl('text', {
          x: (padL + i * slot + slot / 2).toFixed(1),
          y: viewH - 12,
          'text-anchor': 'middle'
        }, truncate(labels[i], 12)));
      }
    }
    svg.append(...groups, axis);
  }

  if (legend) wrap.appendChild(renderLegend(list.map((s, si) => ({ name: s.name, seriesIndex: s.seriesIndex ?? si }))));
  return wrap;
}

/** Legend row: [{ name, seriesIndex }] → div.adm-legend */
export function renderLegend(items = []) {
  const legend = htmlEl('div', 'adm-legend');
  for (const item of items) {
    const it = htmlEl('span', `adm-legend-item ${seriesClass(item.seriesIndex)}`);
    it.append(htmlEl('span', 'adm-legend-swatch'), document.createTextNode(String(item.name ?? '')));
    legend.appendChild(it);
  }
  return legend;
}

/**
 * Scatter chart (Lab RTT). points: [{ x, y, seriesIndex, tip }]
 * thresholds: [{ value, label }] horizontal dashed reference lines.
 * showTrend: per-series EMA line (α = 0.38, v1 parity), left-to-right only.
 */
export function renderSvgScatterChart({
  points = [],
  height = 260,
  yMax = null,
  thresholds = [],
  showTrend = false,
  xFormatter = null,
  unit = 'ms',
  title = ''
} = {}) {
  const pts = (Array.isArray(points) ? points : []).filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)));
  if (pts.length === 0) return emptyChart('Sin muestras en la ventana seleccionada');
  const viewH = Math.max(160, Number(height) || 260);
  const padL = 48, padR = 14, padT = 14, padB = 30;
  const plotW = VIEW_W - padL - padR;
  const plotH = viewH - padT - padB;

  const ys = pts.map((p) => Number(p.y));
  const ceil = yMax && Number(yMax) > 0 ? Number(yMax) : niceCeil(Math.max(...ys, ...thresholds.map((t) => toNum(t.value)), 1) * 1.08);
  const xs = pts.map((p) => Number(p.x));
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const xSpan = xMax - xMin || 1;
  const sx = (x) => padL + ((x - xMin) / xSpan) * plotW;
  const sy = (y) => padT + plotH - (Math.min(y, ceil) / ceil) * plotH;

  const { wrap, svg } = createFrame(viewH, title || 'Dispersión RTT');
  drawYGrid(svg, { padL, padT, plotW, plotH, max: ceil, unit, formatter: formatCompact });

  const refs = svgEl('g', { class: 'adm-chart-axis' });
  for (const t of thresholds) {
    const v = toNum(t.value);
    if (v <= 0 || v > ceil) continue;
    const y = sy(v);
    refs.appendChild(svgEl('line', {
      x1: padL, x2: padL + plotW, y1: y.toFixed(1), y2: y.toFixed(1),
      stroke: 'currentColor', 'stroke-dasharray': '4 4', 'stroke-opacity': '0.55'
    }));
    if (t.label) refs.appendChild(svgEl('text', { x: padL + plotW - 4, y: (y - 4).toFixed(1), 'text-anchor': 'end' }, t.label));
  }
  svg.appendChild(refs);

  if (xFormatter) {
    const axis = svgEl('g', { class: 'adm-chart-axis' });
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const xv = xMin + (xSpan * i) / ticks;
      axis.appendChild(svgEl('text', { x: sx(xv).toFixed(1), y: viewH - 10, 'text-anchor': i === 0 ? 'start' : (i === ticks ? 'end' : 'middle') }, xFormatter(xv)));
    }
    svg.appendChild(axis);
  }

  const bySeries = new Map();
  for (const p of pts) {
    const si = Math.abs(Number(p.seriesIndex) || 0) % SERIES_COUNT;
    if (!bySeries.has(si)) bySeries.set(si, []);
    bySeries.get(si).push(p);
  }
  for (const [si, list] of bySeries) {
    const g = svgEl('g', { class: seriesClass(si) });
    if (showTrend && list.length > 1) {
      const sorted = [...list].sort((a, b) => Number(a.x) - Number(b.x));
      let ema = Number(sorted[0].y);
      const d = sorted.map((p, i) => {
        ema = i === 0 ? Number(p.y) : 0.38 * Number(p.y) + 0.62 * ema;
        return `${i === 0 ? 'M' : 'L'}${sx(Number(p.x)).toFixed(1)},${sy(ema).toFixed(1)}`;
      }).join(' ');
      g.appendChild(svgEl('path', { class: 'adm-chart-line', d, 'stroke-opacity': '0.7' }));
    }
    for (const p of list) {
      const cx = sx(Number(p.x));
      const cy = sy(Number(p.y));
      const tipText = p.tip || `${formatCompact(p.y)} ${unit}`;
      const c = svgEl('circle', {
        class: 'adm-chart-bar',
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: 3.6,
        tabindex: '0',
        'data-tip': tipText,
        'data-tx': cx.toFixed(1),
        'data-ty': cy.toFixed(1)
      });
      c.appendChild(svgEl('title', null, tipText));
      g.appendChild(c);
    }
    svg.appendChild(g);
  }
  return wrap;
}
