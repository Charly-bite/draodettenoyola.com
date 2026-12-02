/**
 * views/admin/analytics.js — Analíticas (daily message volume & AI share) for the WAOS
 * Control Center. Pure inline SVG via charts.js (zero Chart.js / CDN).
 *
 * Data: GET /api/stats/daily → [{ date: 'YYYY-MM-DD', messages, ai_replies, tokens }] (7 days).
 */

import { fetchDailyStats } from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';
import { renderSvgBarChart, renderSvgMultiBarChart, formatCompact } from './charts.js';

let rootEl = null;
let bodyEl = null;
let toast = () => {};
let loadSeq = 0;

function formatDay(dateStr) {
  const s = String(dateStr || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' });
}

function kpi(label, value, sub = '') {
  return el('div', { class: 'adm-kpi' },
    el('span', { class: 'adm-kpi-label', text: label }),
    el('span', { class: 'adm-kpi-value', text: value }),
    sub ? el('span', { class: 'adm-kpi-delta', text: sub }) : null
  );
}

function render(rows) {
  if (!bodyEl) return;
  const data = (Array.isArray(rows) ? rows : []).map((r) => ({
    date: r.date,
    messages: Number(r.messages) || 0,
    ai: Number(r.ai_replies) || 0,
    tokens: Number(r.tokens) || 0
  }));

  if (data.length === 0) {
    setChildren(bodyEl, el('div', { class: 'adm-empty' },
      svgIcon('ops', 40),
      el('div', { text: 'Sin actividad registrada en los últimos 7 días.' })
    ));
    return;
  }

  const totalMsgs = data.reduce((a, r) => a + r.messages, 0);
  const totalAi = data.reduce((a, r) => a + r.ai, 0);
  const totalTokens = data.reduce((a, r) => a + r.tokens, 0);
  const aiShare = totalMsgs > 0 ? Math.round((totalAi / totalMsgs) * 100) : 0;
  const last = data[data.length - 1];
  const prev = data.length > 1 ? data[data.length - 2] : null;
  let trend = '';
  let trendClass = 'adm-kpi-delta';
  if (prev && prev.messages > 0) {
    const pct = Math.round(((last.messages - prev.messages) / prev.messages) * 100);
    trend = `${pct >= 0 ? '+' : ''}${pct}% vs. día anterior`;
    trendClass = pct >= 0 ? 'adm-kpi-delta is-up' : 'adm-kpi-delta is-down';
  }

  const labels = data.map((r) => formatDay(r.date));
  const kpis = el('div', { class: 'adm-kpis' },
    kpi('Mensajes (7 días)', formatCompact(totalMsgs), `${Math.round(totalMsgs / data.length)} / día promedio`),
    el('div', { class: 'adm-kpi' },
      el('span', { class: 'adm-kpi-label', text: 'Hoy' }),
      el('span', { class: 'adm-kpi-value', text: formatCompact(last.messages) }),
      trend ? el('span', { class: trendClass, text: trend }) : null
    ),
    kpi('Respuestas IA', formatCompact(totalAi), `${aiShare}% del volumen`),
    kpi('Tokens', formatCompact(totalTokens))
  );

  const volumeCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Volumen diario de mensajes' })
    ),
    renderSvgBarChart({
      labels,
      values: data.map((r) => r.messages),
      unit: 'msgs',
      colorVar: 0,
      height: 240,
      title: 'Mensajes por día'
    })
  );

  const splitCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Total vs. respuestas automáticas IA' })
    ),
    renderSvgMultiBarChart({
      labels,
      series: [
        { name: 'Mensajes totales', values: data.map((r) => r.messages), seriesIndex: 1 },
        { name: 'Respuestas IA', values: data.map((r) => r.ai), seriesIndex: 0 }
      ],
      height: 240,
      title: 'Mensajes totales y respuestas IA por día'
    })
  );

  const table = el('div', { class: 'adm-table-wrap' },
    el('table', { class: 'adm-table' },
      el('thead', null, el('tr', null,
        el('th', { text: 'Día' }),
        el('th', { class: 'is-num', text: 'Mensajes' }),
        el('th', { class: 'is-num', text: 'Respuestas IA' }),
        el('th', { class: 'is-num', text: '% IA' }),
        el('th', { class: 'is-num', text: 'Tokens' })
      )),
      el('tbody', null, ...data.slice().reverse().map((r) => el('tr', null,
        el('td', { text: formatDay(r.date) }),
        el('td', { class: 'is-num', text: String(r.messages) }),
        el('td', { class: 'is-num', text: String(r.ai) }),
        el('td', { class: 'is-num', text: r.messages ? `${Math.round((r.ai / r.messages) * 100)}%` : '—' }),
        el('td', { class: 'is-num', text: formatCompact(r.tokens) })
      )))
    )
  );

  setChildren(bodyEl, kpis, el('div', { class: 'adm-grid adm-grid--2' }, volumeCard, splitCard), table);
}

async function load() {
  const seq = ++loadSeq;
  try {
    const rows = await fetchDailyStats();
    if (seq !== loadSeq || !bodyEl) return;
    render(rows);
  } catch (err) {
    if (seq !== loadSeq || !bodyEl) return;
    if (err.status !== 401) toast(`Error cargando analíticas: ${err.message}`, true);
    setChildren(bodyEl, el('div', { class: 'adm-empty', text: 'No se pudieron cargar las estadísticas.' }));
  }
}

function onClick(ev) {
  const btn = ev.target.closest ? ev.target.closest('[data-adm-action]') : null;
  if (!btn || !rootEl || !rootEl.contains(btn)) return;
  if (btn.dataset.admAction === 'analytics-refresh') load();
}

export function mountAnalyticsView(container, { onToast } = {}) {
  unmountAnalyticsView();
  if (!container) return;
  toast = typeof onToast === 'function' ? onToast : () => {};
  rootEl = container;
  bodyEl = el('div', { class: 'adm-body' }, el('div', { class: 'adm-empty', text: 'Cargando analíticas…' }));
  setChildren(container,
    el('header', { class: 'adm-header' },
      el('span', { class: 'adm-header-icon' }, svgIcon('ops', 20)),
      el('h2', { class: 'adm-title', text: 'Analíticas' }),
      el('div', { class: 'adm-header-actions' },
        el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'analytics-refresh' } },
          svgIcon('refresh', 15), el('span', { text: 'Actualizar' }))
      )
    ),
    bodyEl
  );
  container.addEventListener('click', onClick);
  load();
}

export function unmountAnalyticsView() {
  loadSeq++;
  if (rootEl) {
    rootEl.removeEventListener('click', onClick);
    rootEl.replaceChildren();
  }
  rootEl = null;
  bodyEl = null;
}
