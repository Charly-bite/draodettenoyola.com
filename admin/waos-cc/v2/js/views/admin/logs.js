/**
 * views/admin/logs.js — Logs del Sistema: searchable / filterable monospace tail viewer with
 * copy-to-clipboard and an auto-refresh toggle (timer cleared on unmount).
 *
 * Data: GET /api/logs → [{ timestamp: ISO, type, message }] newest first (server keeps 200).
 */

import { fetchSystemLogs } from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';

const AUTO_REFRESH_MS = 5000;

let rootEl = null;
let consoleEl = null;
let countEl = null;
let typeSelectEl = null;
let autoSwitchEl = null;
let toast = () => {};
let timer = null;
let loadSeq = 0;
let inFlight = false;

const state = {
  logs: [],
  query: '',
  type: 'all',
  newestFirst: true,
  autoRefresh: true
};

function levelClass(type) {
  const t = String(type || '').toLowerCase();
  if (t.includes('error') || t === 'fatal') return 'is-error';
  if (t.includes('warn')) return 'is-warn';
  if (t === 'auto-reply' || t === 'ai' || t === 'success' || t === 'sent') return 'is-success';
  if (t === 'system' || t === 'config' || t === 'info' || t === 'lab') return 'is-info';
  if (t === 'debug') return 'is-debug';
  return '';
}

function formatTs(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts || '');
  return d.toLocaleString('es-MX', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function filtered() {
  const q = state.query.trim().toLowerCase();
  let rows = state.logs.filter((l) => {
    if (state.type !== 'all' && String(l.type || '') !== state.type) return false;
    if (!q) return true;
    return String(l.message || '').toLowerCase().includes(q) || String(l.type || '').toLowerCase().includes(q);
  });
  rows = rows.slice().sort((a, b) => {
    const ta = new Date(a.timestamp).getTime() || 0;
    const tb = new Date(b.timestamp).getTime() || 0;
    return state.newestFirst ? tb - ta : ta - tb;
  });
  return rows;
}

/** Message text with case-insensitive query hits wrapped in <mark> (text nodes only). */
function highlighted(text, query) {
  const s = String(text ?? '');
  const q = query.trim();
  if (!q) return [s];
  const out = [];
  const lower = s.toLowerCase();
  const ql = q.toLowerCase();
  let idx = 0;
  let hit = lower.indexOf(ql, idx);
  while (hit !== -1 && out.length < 200) {
    if (hit > idx) out.push(s.slice(idx, hit));
    out.push(el('mark', { text: s.slice(hit, hit + q.length) }));
    idx = hit + q.length;
    hit = lower.indexOf(ql, idx);
  }
  if (idx < s.length) out.push(s.slice(idx));
  return out;
}

function renderTypeOptions() {
  if (!typeSelectEl) return;
  const types = [...new Set(state.logs.map((l) => String(l.type || '')).filter(Boolean))].sort();
  if (state.type !== 'all' && !types.includes(state.type)) types.push(state.type);
  setChildren(typeSelectEl,
    el('option', { value: 'all', text: 'Todos los tipos' }),
    ...types.map((t) => el('option', { value: t, text: t.toUpperCase() }))
  );
  typeSelectEl.value = state.type;
}

function renderLines() {
  if (!consoleEl) return;
  const rows = filtered();
  if (countEl) countEl.textContent = `${rows.length} / ${state.logs.length} líneas`;
  if (rows.length === 0) {
    setChildren(consoleEl, el('span', { class: 'adm-log-line is-debug', text: state.logs.length ? 'Ningún registro coincide con el filtro.' : 'Sin actividad registrada todavía…' }));
    return;
  }
  const keepBottom = !state.newestFirst && consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight < 24;
  setChildren(consoleEl, ...rows.map((l) => {
    const cls = levelClass(l.type);
    return el('span', { class: cls ? `adm-log-line ${cls}` : 'adm-log-line' },
      el('span', { class: 'adm-log-ts', text: `[${formatTs(l.timestamp)}]` }),
      el('strong', { class: 'adm-log-level', text: `[${String(l.type || 'log').toUpperCase()}] ` }),
      ...highlighted(l.message, state.query)
    );
  }));
  if (keepBottom) consoleEl.scrollTop = consoleEl.scrollHeight;
}

async function load({ silent = false } = {}) {
  if (inFlight) return;
  inFlight = true;
  const seq = ++loadSeq;
  try {
    const logs = await fetchSystemLogs();
    if (seq !== loadSeq || !rootEl) return;
    state.logs = Array.isArray(logs) ? logs : [];
    renderTypeOptions();
    renderLines();
  } catch (err) {
    if (seq !== loadSeq || !rootEl) return;
    if (!silent && err.status !== 401) toast(`Error cargando logs: ${err.message}`, true);
  } finally {
    inFlight = false;
  }
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

function syncTimer() {
  stopTimer();
  if (state.autoRefresh && rootEl) {
    timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      load({ silent: true });
    }, AUTO_REFRESH_MS);
  }
  if (autoSwitchEl) {
    autoSwitchEl.setAttribute('aria-checked', state.autoRefresh ? 'true' : 'false');
    autoSwitchEl.classList.toggle('is-on', state.autoRefresh);
  }
}

function asPlainText(rows) {
  return rows.map((l) => `[${formatTs(l.timestamp)}] [${String(l.type || 'log').toUpperCase()}] ${String(l.message ?? '')}`).join('\n');
}

async function copyVisible() {
  const text = asPlainText(filtered());
  if (!text) { toast('No hay líneas para copiar', true); return; }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else {
      // Plain-HTTP LAN origin fallback (no async clipboard API)
      const ta = el('textarea', { class: 'adm-textarea', 'aria-hidden': 'true', readonly: 'readonly' });
      ta.value = text;
      ta.style.setProperty('position', 'fixed');
      ta.style.setProperty('opacity', '0');
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`${filtered().length} líneas copiadas`);
  } catch (err) {
    toast(`No se pudo copiar: ${err.message}`, true);
  }
}

function onClick(ev) {
  const btn = ev.target.closest ? ev.target.closest('[data-adm-action]') : null;
  if (!btn || !rootEl || !rootEl.contains(btn)) return;
  const action = btn.dataset.admAction;
  if (action === 'logs-refresh') load();
  else if (action === 'logs-copy') copyVisible();
  else if (action === 'logs-order') {
    state.newestFirst = !state.newestFirst;
    btn.textContent = state.newestFirst ? 'Recientes primero' : 'Antiguos primero';
    renderLines();
  } else if (action === 'logs-auto') {
    state.autoRefresh = !state.autoRefresh;
    syncTimer();
    if (state.autoRefresh) load({ silent: true });
  } else if (action === 'logs-clear-filter') {
    state.query = '';
    state.type = 'all';
    const input = rootEl.querySelector('[data-adm-input="logs-search"]');
    if (input) input.value = '';
    renderTypeOptions();
    renderLines();
  }
}

function onInput(ev) {
  const t = ev.target;
  if (!t || !t.dataset) return;
  if (t.dataset.admInput === 'logs-search') {
    state.query = String(t.value || '');
    renderLines();
  }
}

function onChange(ev) {
  const t = ev.target;
  if (t && t.dataset && t.dataset.admInput === 'logs-type') {
    state.type = String(t.value || 'all');
    renderLines();
  }
}

function onKeydown(ev) {
  const t = ev.target;
  if (ev.key === 'Escape' && t && t.dataset && t.dataset.admInput === 'logs-search') {
    t.value = '';
    state.query = '';
    renderLines();
  }
}

export function mountLogsView(container, { onToast } = {}) {
  unmountLogsView();
  if (!container) return;
  toast = typeof onToast === 'function' ? onToast : () => {};
  rootEl = container;
  state.query = '';
  state.type = 'all';

  consoleEl = el('pre', { class: 'adm-console', role: 'log', 'aria-live': 'off', tabindex: '0' });
  countEl = el('span', { class: 'adm-pill', text: '0 líneas' });
  typeSelectEl = el('select', { class: 'adm-select', dataset: { admInput: 'logs-type' }, 'aria-label': 'Filtrar por tipo' });
  autoSwitchEl = el('button', {
    type: 'button',
    class: 'wa-switch',
    role: 'switch',
    'aria-checked': state.autoRefresh ? 'true' : 'false',
    'aria-label': 'Auto-actualizar cada 5 segundos',
    dataset: { admAction: 'logs-auto' }
  });

  setChildren(container,
    el('header', { class: 'adm-header' },
      el('span', { class: 'adm-header-icon' }, svgIcon('file', 20)),
      el('h2', { class: 'adm-title', text: 'Logs del Sistema' }),
      el('div', { class: 'adm-header-actions' },
        el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'logs-copy' } }, svgIcon('copy', 15), el('span', { text: 'Copiar' })),
        el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'logs-refresh' } }, svgIcon('refresh', 15), el('span', { text: 'Actualizar' }))
      )
    ),
    el('div', { class: 'adm-body' },
      el('div', { class: 'adm-toolbar' },
        el('label', { class: 'adm-search' },
          svgIcon('search', 18),
          el('input', { type: 'search', placeholder: 'Buscar en logs…', dataset: { admInput: 'logs-search' }, 'aria-label': 'Buscar en logs', autocomplete: 'off' })
        ),
        typeSelectEl,
        el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'logs-order' }, text: 'Recientes primero' }),
        el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'logs-clear-filter' }, text: 'Limpiar filtro' }),
        el('span', { class: 'adm-toolbar-spacer' }),
        countEl,
        el('span', { class: 'adm-switch-text' }, el('span', { class: 'adm-subtitle', text: 'Auto (5 s)' })),
        autoSwitchEl
      ),
      consoleEl
    )
  );
  renderTypeOptions();
  renderLines();
  container.addEventListener('click', onClick);
  container.addEventListener('input', onInput);
  container.addEventListener('change', onChange);
  container.addEventListener('keydown', onKeydown);
  load();
  syncTimer();
}

export function unmountLogsView() {
  stopTimer();
  loadSeq++;
  inFlight = false;
  if (rootEl) {
    rootEl.removeEventListener('click', onClick);
    rootEl.removeEventListener('input', onInput);
    rootEl.removeEventListener('change', onChange);
    rootEl.removeEventListener('keydown', onKeydown);
    rootEl.replaceChildren();
  }
  rootEl = null;
  consoleEl = null;
  countEl = null;
  typeSelectEl = null;
  autoSwitchEl = null;
  state.logs = [];
}
