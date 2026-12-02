/**
 * views/admin/lab.js — Telemetry Lab (full v1 parity, WDS 2026, pure SVG, strict CSP).
 *
 * Sections:
 *  - KPIs: WhatsApp telemetry ON/OFF, ACKs tracked (avg delivery/read), completed runs, risk.
 *  - Simulation: profiles (from /api/lab/profiles), events/client, interval, seed,
 *    run / pause / resume / cancel, live progress, live mitigations.
 *  - Lab config editor: profile latency distributions, limits, mitigation params (PUT /api/lab/config).
 *  - Live RTT scatter (SVG): probe / WA delivery / WA read / simulation streams, window,
 *    X-axis mode, Y max, EMA trend, summary stats.
 *  - Silent reaction probe: target contact, interval, max, label, sessions + per-session stop,
 *    RTT diagnosis (profile match breakdown). Starting a probe needs an inline confirm.
 *  - Wake alerts (lab_contact_wake_alert) → toast + recent alerts list.
 *  - Real ACK & silent-reaction telemetry: histogram (SVG), stats, recent ACKs / reactions.
 *  - Analysis: run history, report (markdown + risk), export JSON/CSV, compare runs.
 *  - QA benchmark matrix (23 cases): run (inline confirm), live console, filter, table.
 *
 * WS: handleLabWsEvent(type, data) for lab_* and benchmark_* events.
 */

import {
  fetchLabContactsResponsiveness,
  fetchLabConfig,
  saveLabConfig,
  fetchLabProfiles,
  fetchLabRuns,
  fetchLabRun,
  startLabRun,
  controlLabRun,
  getLabRunExportUrl,
  fetchLabCompare,
  fetchLabTelemetry,
  toggleLabTelemetry,
  fetchLabProbes,
  fetchLabProbeMeasurements,
  controlLabProbe,
  fetchLabBenchmarkLatest,
  runLabBenchmark,
  fetchContacts
} from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';
import { renderSvgMultiBarChart, renderSvgScatterChart } from './charts.js';

const DEFAULT_PROFILES = ['activo_red_estable', 'inactivo', 'activo_red_variable', 'multi_cliente', 'red_congestionada'];
const DEFAULT_SELECTED = new Set(['activo_red_estable', 'inactivo']);
const STREAMS = [
  { key: 'probe', label: 'Sonda', series: 1 },
  { key: 'wa_delivery', label: 'WA entregado', series: 0 },
  { key: 'wa_read', label: 'WA leído', series: 2 },
  { key: 'sim', label: 'Simulación', series: 3 }
];
const ACK_NAMES = { 0: 'ERROR', 1: 'SERVER', 2: 'DELIVERED', 3: 'READ', 4: 'PLAYED' };
const MAX_SCATTER = 800;
const MAX_FEED = 20;
const MAX_QA_LOG = 400;

let rootEl = null;
let toast = () => {};
let mountSeq = 0;
const timers = { telemetry: null, scatter: null, scatterLive: null, run: null, confirm: null, probeRefresh: null };
const slots = {};

const state = {
  config: null,
  profiles: [],
  profileMeta: {},
  selectedProfiles: new Set(DEFAULT_SELECTED),
  runs: [],
  currentRun: null,       // { runId, status, totalEvents }
  selectedRun: '',
  compareRun: '',
  compareResult: null,
  report: null,           // { runId, text, risk }
  risk: null,
  mitigations: {},        // name → enabled (for the active run)
  telemetry: { stats: null, history: [], reactions: [] },
  ackFeed: [],            // live entries { ts, text }
  reactionFeed: [],
  probeSessions: [],
  probeStats: null,
  probeTarget: '',
  probePulse: new Map(),  // chatId → text
  contacts: [],
  contactNames: new Map(),
  wakeAlerts: [],
  scatter: [],
  scatterWindow: 'auto',
  scatterXMode: 'sequence',
  scatterYMax: 'auto',
  scatterEma: true,
  streams: new Set(STREAMS.map((s) => s.key)),
  qaReport: [],
  qaFilter: 'all',
  qaRunning: false,
  qaLog: [],
  pendingConfirm: null,
  form: {}                // data-adm-input key → last typed value (survives re-renders)
};

/* ==========================================================================
   Generic helpers
   ========================================================================== */
const isMounted = () => rootEl !== null;

function errToast(prefix, err) {
  if (err && err.status === 401) return;
  toast(`${prefix}: ${err && err.message ? err.message : err}`, true);
}

function btn(action, label, { variant = 'wa-btn-secondary', icon = null, disabled = false, data = {} } = {}) {
  return el('button', { type: 'button', class: variant, disabled, dataset: { admAction: action, ...data } },
    icon ? svgIcon(icon, 15) : null,
    el('span', { text: label })
  );
}

function numInput(key, value, { min = null, max = null, step = null, label = '' } = {}) {
  const v = Object.prototype.hasOwnProperty.call(state.form, key) ? state.form[key] : value;
  return el('label', { class: 'adm-label' },
    label,
    el('input', { class: 'adm-input', type: 'number', min, max, step, value: String(v ?? ''), dataset: { admInput: key } })
  );
}

function card(title, sub, ...children) {
  return el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: title })),
    sub ? el('div', { class: 'adm-card-sub', text: sub }) : null,
    ...children
  );
}

function kpi(label, valueNode, sub, extraClass = '') {
  return el('div', { class: extraClass ? `adm-kpi ${extraClass}` : 'adm-kpi' },
    el('span', { class: 'adm-kpi-label', text: label }),
    valueNode,
    sub ? el('span', { class: 'adm-kpi-delta', text: sub }) : null
  );
}

function progressBar(pct) {
  const fill = el('div', { class: 'adm-progress-fill' });
  fill.style.setProperty('--progress', `${Math.max(0, Math.min(100, Number(pct) || 0))}%`);
  return el('div', { class: 'adm-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(Number(pct) || 0)) }, fill);
}

function timeStr(ts) {
  const d = ts ? new Date(ts) : new Date();
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('es-MX', { hour12: false });
}

function rttState(ms) {
  const v = Number(ms) || 0;
  if (v < 1000) return { text: 'Activo', cls: 'adm-pill is-ok' };
  if (v <= 2000) return { text: 'Transición', cls: 'adm-pill is-warn' };
  return { text: 'Sleep', cls: 'adm-pill is-error' };
}

function contactLabel(rawId = '') {
  const clean = String(rawId || '').split('@')[0].trim();
  if (!clean) return 'Contacto';
  if (state.contactNames.has(rawId)) return state.contactNames.get(rawId);
  if (state.contactNames.has(clean)) return state.contactNames.get(clean);
  const last10 = clean.replace(/[^0-9]/g, '').slice(-10);
  if (last10 && state.contactNames.has(last10)) return state.contactNames.get(last10);
  return clean.length > 12 ? `+${clean.slice(0, 6)}…${clean.slice(-4)}` : clean;
}

function profileDisplay(key) {
  const meta = state.profileMeta[key];
  return (meta && meta.label) || key;
}

/* ==========================================================================
   Inline confirm card (no native blocking dialogs)
   ========================================================================== */
function askConfirm(message, run, confirmLabel = 'Confirmar') {
  state.pendingConfirm = { message, run, confirmLabel };
  if (timers.confirm) clearTimeout(timers.confirm);
  timers.confirm = setTimeout(() => { state.pendingConfirm = null; renderConfirm(); }, 20000);
  renderConfirm();
  if (slots.confirm && typeof slots.confirm.scrollIntoView === 'function') slots.confirm.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function resolveConfirm(accepted) {
  const p = state.pendingConfirm;
  state.pendingConfirm = null;
  if (timers.confirm) { clearTimeout(timers.confirm); timers.confirm = null; }
  renderConfirm();
  if (accepted && p && typeof p.run === 'function') p.run();
}

function renderConfirm() {
  if (!slots.confirm) return;
  const p = state.pendingConfirm;
  if (!p) { slots.confirm.hidden = true; slots.confirm.replaceChildren(); return; }
  slots.confirm.hidden = false;
  setChildren(slots.confirm,
    el('div', { class: 'adm-card-head' }, svgIcon('alert', 18), el('strong', { class: 'adm-card-title', text: 'Confirmar acción' })),
    el('div', { class: 'adm-card-sub', text: p.message }),
    el('div', { class: 'adm-card-foot' },
      btn('lab-confirm-no', 'Cancelar'),
      btn('lab-confirm-yes', p.confirmLabel, { variant: 'wa-btn-primary' })
    )
  );
}

/* ==========================================================================
   KPIs
   ========================================================================== */
function renderKpis() {
  if (!slots.kpis) return;
  const s = state.telemetry.stats || {};
  const enabled = Boolean(s.enabled);
  const completed = state.runs.filter((r) => r.status === 'completed').length;
  const risk = state.risk;
  const riskCls = risk ? (risk.level === 'high' ? 'adm-pill is-error' : risk.level === 'medium' ? 'adm-pill is-warn' : 'adm-pill is-ok') : 'adm-pill';
  setChildren(slots.kpis,
    kpi('Telemetría WhatsApp',
      el('span', { class: 'adm-kpi-value' },
        el('button', {
          type: 'button', class: 'wa-switch', role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': 'Activar telemetría de ACKs y reacciones',
          dataset: { admAction: 'lab-telemetry-toggle' }
        }),
        ` ${enabled ? 'ON' : 'OFF'}`
      ), 'ACKs y reacciones reales', enabled ? 'is-on' : 'is-off'),
    kpi('ACKs rastreados', el('span', { class: 'adm-kpi-value', text: String(s.totalTracked || 0) }),
      `Entrega ${s.avgDeliveryLatency || 0} ms · Lectura ${s.avgReadLatency || 0} ms`),
    kpi('Corridas completadas', el('span', { class: 'adm-kpi-value', text: String(completed) }),
      state.currentRun ? `Activa: ${state.currentRun.runId}` : 'Sin corrida activa'),
    kpi('Nivel de riesgo', el('span', { class: 'adm-kpi-value' }, el('span', { class: riskCls, text: risk ? risk.level.toUpperCase() : '—' })),
      risk ? `Score ${risk.score}/100 · ${risk.runId}` : 'Genera un reporte para evaluar')
  );
}

/* ==========================================================================
   Simulation
   ========================================================================== */
function renderSim() {
  if (!slots.sim) return;
  const profiles = state.profiles.length ? state.profiles : DEFAULT_PROFILES;
  const run = state.currentRun;
  const running = run && (run.status === 'running' || run.status === 'paused');
  const mitigationNames = Object.keys((state.config && state.config.MITIGATIONS) || { jitter: 1, ackGrouping: 1, rateLimiting: 1, delayNonCritical: 1 });
  const minInterval = (state.config && state.config.MIN_INTERVAL_MS) || 200;
  const maxEvents = (state.config && state.config.MAX_EVENTS_PER_RUN) || 1000;

  slots.simStatus = el('div', { class: 'adm-form', 'aria-live': 'polite' });
  state.simStatusKey = run ? run.status : 'idle';

  setChildren(slots.sim,
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Simulación de red' })),
    el('div', { class: 'adm-card-sub', text: 'Clientes simulados (no toca contactos reales). Genera mediciones RTT por perfil para entrenar y evaluar el clasificador.' }),
    el('div', { class: 'adm-form' },
      el('div', { class: 'adm-label' }, 'Perfiles',
        ...profiles.map((p) => el('label', { class: 'adm-switch-row' },
          el('input', { type: 'checkbox', checked: state.selectedProfiles.has(p), disabled: running, dataset: { admInput: 'lab-profile', profile: p } }),
          el('span', { class: 'adm-switch-text' },
            el('span', { text: profileDisplay(p) }),
            state.profileMeta[p] && state.profileMeta[p].description ? el('span', { class: 'adm-cell-sub', text: state.profileMeta[p].description }) : null
          )
        ))
      ),
      el('div', { class: 'adm-form-row' },
        numInput('lab-epc', 50, { min: 1, max: maxEvents, label: 'Eventos / cliente' }),
        numInput('lab-interval', 500, { min: minInterval, max: 5000, label: 'Intervalo (ms)' }),
        numInput('lab-seed', 42, { label: 'Semilla' })
      ),
      el('div', { class: 'adm-toolbar' },
        btn('lab-run-start', 'Iniciar', { variant: 'wa-btn-primary', icon: 'play', disabled: Boolean(running) }),
        btn('lab-run-pause', 'Pausar', { icon: 'pause', disabled: !run || run.status !== 'running' }),
        btn('lab-run-resume', 'Reanudar', { icon: 'play', disabled: !run || run.status !== 'paused' }),
        btn('lab-run-cancel', 'Cancelar', { variant: 'wa-btn-danger', icon: 'close', disabled: !running })
      ),
      slots.simStatus,
      el('div', { class: 'adm-label' }, 'Mitigaciones (se aplican en vivo a la corrida activa)',
        ...mitigationNames.map((name) => {
          const params = (state.config && state.config.MITIGATIONS && state.config.MITIGATIONS[name]) || {};
          const desc = Object.entries(params).filter(([k]) => k !== 'enabled').map(([k, v]) => `${k}=${v}`).join(', ');
          return el('label', { class: 'adm-switch-row' },
            el('input', { type: 'checkbox', checked: Boolean(state.mitigations[name]), disabled: !running, dataset: { admInput: 'lab-mitigation', name } }),
            el('span', { class: 'adm-switch-text' }, el('span', { text: name }), desc ? el('span', { class: 'adm-cell-sub', text: desc }) : null)
          );
        })
      )
    )
  );
  renderSimStatus();
}

/** Status line + progress only (polled every 2 s without rebuilding the form). */
function renderSimStatus() {
  if (!slots.simStatus) return;
  const run = state.currentRun;
  if ((run ? run.status : 'idle') !== state.simStatusKey) { renderSim(); return; }
  let pct = 0;
  let statusText = state.lastRunStatus || 'Inactivo';
  if (run) {
    const generated = run.eventsGenerated || run.count || 0;
    const total = run.totalPlanned || run.totalEvents || 0;
    pct = total > 0 ? (generated / total) * 100 : 0;
    statusText = `${run.status === 'paused' ? 'En pausa' : run.status === 'running' ? 'Corriendo' : run.status} · ${generated}/${total || '?'} eventos · ${run.runId}`;
  }
  setChildren(slots.simStatus,
    el('div', { class: 'adm-toolbar' }, el('strong', { text: 'Estado:' }), el('span', { class: 'adm-subtitle', text: statusText })),
    progressBar(pct)
  );
}

function readSimInputs() {
  const q = (k) => rootEl && rootEl.querySelector(`[data-adm-input="${k}"]`);
  const epc = parseInt(q('lab-epc')?.value, 10);
  const interval = parseInt(q('lab-interval')?.value, 10);
  const seedRaw = q('lab-seed')?.value;
  const seed = seedRaw === '' || seedRaw === undefined ? null : parseInt(seedRaw, 10);
  return {
    profiles: [...state.selectedProfiles],
    eventsPerClient: Number.isFinite(epc) && epc > 0 ? epc : 50,
    intervalMs: Number.isFinite(interval) && interval > 0 ? interval : 500,
    seed: Number.isFinite(seed) ? seed : null
  };
}

async function doStartRun(body) {
  try {
    const res = await startLabRun(body);
    if (!isMounted()) return;
    state.currentRun = { runId: res.runId, status: 'running', totalEvents: res.totalEvents || 0, eventsGenerated: 0 };
    state.mitigations = {};
    state.scatter = state.scatter.filter((m) => m.source !== 'sim');
    toast(`Corrida ${res.runId} iniciada`);
    startRunPolling();
    renderSim();
    renderKpis();
    scheduleScatter();
  } catch (err) {
    errToast('Error al iniciar la corrida', err);
  }
}

function startRun() {
  const body = readSimInputs();
  if (body.profiles.length === 0) { toast('Selecciona al menos un perfil', true); return; }
  const total = body.profiles.length * body.eventsPerClient;
  askConfirm(`Se iniciará una simulación con ${body.profiles.length} perfiles × ${body.eventsPerClient} eventos (${total} eventos @ ${body.intervalMs} ms).`, () => doStartRun(body), 'Iniciar simulación');
}

async function runControl(action) {
  const run = state.currentRun;
  if (!run) return;
  try {
    await controlLabRun(run.runId, action);
    if (!isMounted()) return;
    if (action === 'pause') run.status = 'paused';
    else if (action === 'resume') run.status = 'running';
    else if (action === 'cancel') {
      state.currentRun = null;
      state.lastRunStatus = 'Cancelada';
      stopRunPolling();
    }
    renderSim();
    renderKpis();
  } catch (err) {
    errToast(`Error (${action})`, err);
    if (err.status === 404 && action !== 'report') {
      state.currentRun = null;
      stopRunPolling();
      renderSim();
    }
  }
}

async function applyMitigation(name, enabled) {
  const run = state.currentRun;
  if (!run) return;
  const params = (state.config && state.config.MITIGATIONS && state.config.MITIGATIONS[name]) || {};
  try {
    await controlLabRun(run.runId, 'mitigations', { [name]: { ...params, enabled: Boolean(enabled) } });
    state.mitigations[name] = Boolean(enabled);
    toast(`${name} ${enabled ? 'activada' : 'desactivada'}`);
  } catch (err) {
    errToast('Error aplicando mitigación', err);
    renderSim();
  }
}

function stopRunPolling() {
  if (timers.run) clearInterval(timers.run);
  timers.run = null;
}

function startRunPolling() {
  stopRunPolling();
  timers.run = setInterval(async () => {
    const run = state.currentRun;
    if (!run || !isMounted()) { stopRunPolling(); return; }
    try {
      const info = await fetchLabRun(run.runId);
      if (!isMounted() || state.currentRun !== run) return;
      if (info && info.runStatus) {
        run.eventsGenerated = info.runStatus.eventsGenerated || 0;
        run.totalPlanned = info.runStatus.totalPlanned || run.totalEvents;
        if (info.runStatus.state === 'paused' || info.runStatus.state === 'running') run.status = info.runStatus.state;
      } else if (info && info.status === 'completed') {
        finishRun(run.runId);
        return;
      }
      renderSimStatus();
    } catch (err) {
      if (err.status === 404) {
        state.currentRun = null;
        stopRunPolling();
        renderSim();
      }
    }
  }, 2000);
}

function finishRun(runId) {
  if (state.currentRun && (!runId || state.currentRun.runId === runId)) {
    state.currentRun = null;
    state.lastRunStatus = `Completada (${runId || ''})`;
  }
  stopRunPolling();
  renderSim();
  loadRuns();
}

/* ==========================================================================
   Config editor
   ========================================================================== */
function renderConfig() {
  if (!slots.config) return;
  const cfg = state.config;
  if (!cfg) {
    setChildren(slots.config, el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Configuración del laboratorio' })), el('div', { class: 'adm-empty', text: 'Cargando configuración…' }));
    return;
  }
  const profiles = cfg.PROFILES || {};
  const mitig = cfg.MITIGATIONS || {};
  setChildren(slots.config,
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Configuración del laboratorio' }),
      btn('lab-config-save', 'Guardar', { variant: 'wa-btn-primary' })
    ),
    el('div', { class: 'adm-form-row' },
      numInput('cfg-top:MAX_EVENTS_PER_RUN', cfg.MAX_EVENTS_PER_RUN, { min: 1, label: 'Máx. eventos por corrida' }),
      numInput('cfg-top:MIN_INTERVAL_MS', cfg.MIN_INTERVAL_MS, { min: 50, label: 'Intervalo mínimo (ms)' })
    ),
    el('div', { class: 'adm-table-wrap' },
      el('table', { class: 'adm-table' },
        el('thead', null, el('tr', null,
          el('th', { text: 'Perfil' }), el('th', { text: 'Latencia media (ms)' }), el('th', { text: 'Desv. estándar (ms)' }), el('th', { text: 'Tasa de pérdida (0-1)' })
        )),
        el('tbody', null, ...Object.entries(profiles).map(([name, p]) => el('tr', null,
          el('td', null, el('div', { class: 'adm-cell-name', text: profileDisplay(name) }), el('div', { class: 'adm-cell-sub', text: name })),
          el('td', null, el('input', { class: 'adm-input', type: 'number', min: 0, value: String(p.latencyMean ?? ''), dataset: { admInput: `cfg-prof:${name}:latencyMean` } })),
          el('td', null, el('input', { class: 'adm-input', type: 'number', min: 0, value: String(p.latencyStd ?? ''), dataset: { admInput: `cfg-prof:${name}:latencyStd` } })),
          el('td', null, el('input', { class: 'adm-input', type: 'number', min: 0, max: 1, step: 0.01, value: String(p.dropRate ?? ''), dataset: { admInput: `cfg-prof:${name}:dropRate` } }))
        )))
      )
    ),
    el('div', { class: 'adm-form-row' },
      ...Object.entries(mitig).flatMap(([name, params]) => Object.entries(params || {})
        .filter(([k, v]) => k !== 'enabled' && typeof v === 'number')
        .map(([k, v]) => numInput(`cfg-mit:${name}:${k}`, v, { min: 0, label: `${name} · ${k}` })))
    )
  );
}

async function saveConfig() {
  if (!rootEl || !state.config) return;
  const updates = { PROFILES: {}, MITIGATIONS: {} };
  for (const input of rootEl.querySelectorAll('[data-adm-input^="cfg-"]')) {
    const key = input.dataset.admInput;
    const n = Number(input.value);
    if (input.value === '' || !Number.isFinite(n)) continue;
    const parts = key.split(':');
    if (parts[0] === 'cfg-top') updates[parts[1]] = n;
    else if (parts[0] === 'cfg-prof') {
      updates.PROFILES[parts[1]] = updates.PROFILES[parts[1]] || {};
      updates.PROFILES[parts[1]][parts[2]] = n;
    } else if (parts[0] === 'cfg-mit') {
      updates.MITIGATIONS[parts[1]] = updates.MITIGATIONS[parts[1]] || {};
      updates.MITIGATIONS[parts[1]][parts[2]] = n;
    }
  }
  try {
    const res = await saveLabConfig(updates);
    if (!isMounted()) return;
    if (res && res.config) state.config = res.config;
    for (const key of Object.keys(state.form)) if (key.startsWith('cfg-')) delete state.form[key];
    toast('Configuración del laboratorio guardada');
    renderConfig();
    renderSim();
  } catch (err) {
    errToast('Error guardando configuración', err);
  }
}

/* ==========================================================================
   RTT scatter
   ========================================================================== */
function sourceOf(m) {
  if (m.source) return m.source;
  const id = String(m.client_id || '');
  if (id.includes('Probe')) return 'probe';
  if (id.includes('Read')) return 'wa_read';
  if (id.includes('Delivered')) return 'wa_delivery';
  return 'sim';
}

function addScatter(points) {
  if (!Array.isArray(points) || points.length === 0) return;
  const seen = new Map();
  for (const m of [...state.scatter, ...points]) {
    const rtt = Number(m && m.rtt_ms);
    if (!Number.isFinite(rtt)) continue;
    const ts = Number(m.ts) || Date.now();
    const src = sourceOf(m);
    const key = `${src}_${Math.round(ts / 50)}_${Math.round(rtt)}_${m.client_id || ''}`;
    seen.set(key, { client_id: String(m.client_id || ''), rtt_ms: rtt, ts, source: src, synthetic: Boolean(m.synthetic) });
  }
  state.scatter = [...seen.values()].sort((a, b) => a.ts - b.ts).slice(-MAX_SCATTER);
  scheduleScatter();
}

function scheduleScatter() {
  if (timers.scatter || !isMounted()) return;
  timers.scatter = setTimeout(() => {
    timers.scatter = null;
    renderScatter();
  }, 250);
}

function visibleScatter() {
  const now = Date.now();
  return state.scatter.filter((m) => {
    if (state.scatterWindow !== 'auto' && now - m.ts > Number(state.scatterWindow)) return false;
    return state.streams.has(m.source);
  });
}

function scatterStats(points) {
  if (points.length === 0) return null;
  const rtts = points.map((p) => p.rtt_ms).sort((a, b) => a - b);
  const n = rtts.length;
  const mean = Math.round(rtts.reduce((a, b) => a + b, 0) / n);
  const p50 = Math.round(rtts[Math.floor(n * 0.5)]);
  const p95 = Math.round(rtts[Math.min(n - 1, Math.floor(n * 0.95))]);
  const jitter = Math.round(Math.sqrt(rtts.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n));
  let act = 0, trans = 0, sleep = 0;
  for (const v of rtts) { if (v < 1000) act++; else if (v <= 2000) trans++; else sleep++; }
  return { n, mean, p50, p95, jitter, act, trans, sleep };
}

function renderScatter() {
  if (!slots.scatterChart) return;
  const pts = visibleScatter();
  const stats = scatterStats(pts);
  const streamIndex = Object.fromEntries(STREAMS.map((s) => [s.key, s.series]));
  const streamLabel = Object.fromEntries(STREAMS.map((s) => [s.key, s.label]));
  const chartPoints = pts.map((m, i) => ({
    x: state.scatterXMode === 'time' ? m.ts : i,
    y: m.rtt_ms,
    seriesIndex: streamIndex[m.source] ?? 3,
    tip: `${m.client_id || streamLabel[m.source]} · ${Math.round(m.rtt_ms)} ms · ${rttState(m.rtt_ms).text} · ${timeStr(m.ts)}${m.synthetic ? ' · demo' : ''}`
  }));
  setChildren(slots.scatterChart, renderSvgScatterChart({
    points: chartPoints,
    height: 280,
    yMax: state.scatterYMax === 'auto' ? null : Number(state.scatterYMax),
    thresholds: [{ value: 1000, label: '1 s · Activo' }, { value: 2000, label: '2 s · Sleep' }],
    showTrend: state.scatterEma,
    xFormatter: state.scatterXMode === 'time' ? (v) => timeStr(v) : (v) => `#${Math.round(v) + 1}`,
    title: 'Dispersión RTT por stream'
  }));

  if (slots.scatterStats) {
    const pct = (k) => (stats ? `${Math.round((stats[k] / stats.n) * 100)}% (${stats[k]})` : '0%');
    setChildren(slots.scatterStats,
      el('dt', { text: 'Muestras' }), el('dd', { text: stats ? String(stats.n) : '0' }),
      el('dt', { text: 'Mediana (P50)' }), el('dd', { text: stats ? `${stats.p50} ms` : '—' }),
      el('dt', { text: 'Promedio' }), el('dd', { text: stats ? `${stats.mean} ms` : '—' }),
      el('dt', { text: 'P95' }), el('dd', { text: stats ? `${stats.p95} ms` : '—' }),
      el('dt', { text: 'Jitter (σ)' }), el('dd', { text: stats ? `±${stats.jitter} ms` : '—' }),
      el('dt', { text: 'Activo (<1 s)' }), el('dd', { text: pct('act') }),
      el('dt', { text: 'Transición (1-2 s)' }), el('dd', { text: pct('trans') }),
      el('dt', { text: 'Sleep (>2 s)' }), el('dd', { text: pct('sleep') })
    );
  }
  if (slots.scatterBadge) {
    const latest = state.scatter[state.scatter.length - 1];
    if (latest) {
      const st = rttState(latest.rtt_ms);
      slots.scatterBadge.className = st.cls;
      slots.scatterBadge.textContent = `Último: ${streamLabel[latest.source] || latest.source} ${Math.round(latest.rtt_ms)} ms · ${st.text}`;
    } else {
      slots.scatterBadge.className = 'adm-pill';
      slots.scatterBadge.textContent = 'Esperando datos…';
    }
  }
}

function syncScatterLiveTimer() {
  if (timers.scatterLive) clearInterval(timers.scatterLive);
  timers.scatterLive = null;
  if (state.scatterWindow !== 'auto' && isMounted()) {
    timers.scatterLive = setInterval(() => renderScatter(), 5000);
  }
}

function seedDemoScatter() {
  const now = Date.now();
  const profiles = [
    { source: 'wa_delivery', label: 'Demo · WA entregado', base: 460, spread: 340 },
    { source: 'probe', label: 'Demo · Sonda', base: 720, spread: 480 },
    { source: 'wa_read', label: 'Demo · WA leído', base: 1280, spread: 560 },
    { source: 'sim', label: 'Demo · Transición/Doze', base: 2350, spread: 950 }
  ];
  const pts = [];
  const total = 44;
  for (let i = 0; i < total; i++) {
    const p = profiles[i % profiles.length];
    const wave = Math.sin(i * 0.65) * (p.spread * 0.55) + Math.cos(i * 1.37) * (p.spread * 0.35);
    const spike = i % 11 === 0 ? 950 : 0;
    pts.push({ client_id: p.label, rtt_ms: Math.max(140, Math.round(p.base + wave + spike)), ts: now - (total - i) * 1250, source: p.source, synthetic: true });
  }
  state.scatterWindow = 'auto';
  addScatter(pts);
  toast('Muestras demo (sintéticas) añadidas al scatter');
}

async function loadHistoricalMeasurements() {
  const seq = mountSeq;
  const [probe, acks] = await Promise.all([
    fetchLabProbeMeasurements({ limit: 250 }).catch(() => []),
    fetchLabTelemetry({ limit: 250 }).then((t) => t.history).catch(() => [])
  ]);
  if (seq !== mountSeq) return;
  const pts = [];
  for (const m of Array.isArray(probe) ? probe : []) {
    pts.push({ client_id: m.client_id || `Probe: ${m.label || contactLabel(m.chatId)}`, rtt_ms: Number(m.rtt_ms), ts: m.timestamp || Date.now(), source: 'probe' });
  }
  for (const a of Array.isArray(acks) ? acks : []) {
    const label = contactLabel(a.chatId);
    if (a.deliveryLatencyMs > 0 && a.deliveryLatencyMs < 60000) pts.push({ client_id: `WA Delivered: ${label}`, rtt_ms: Number(a.deliveryLatencyMs), ts: a.timestamp || Date.now(), source: 'wa_delivery' });
    if (a.readLatencyMs > 0 && a.readLatencyMs < 60000) pts.push({ client_id: `WA Read: ${label}`, rtt_ms: Number(a.readLatencyMs), ts: a.timestamp || Date.now(), source: 'wa_read' });
  }
  addScatter(pts);
  renderScatter();
}

function buildScatterCard() {
  slots.scatterBadge = el('span', { class: 'adm-pill', text: 'Esperando datos…' });
  slots.scatterChart = el('div');
  slots.scatterStats = el('dl', { class: 'adm-kv' });
  const sel = (key, value, options, label) => {
    const s = el('select', { class: 'adm-select', dataset: { admInput: key }, 'aria-label': label },
      ...options.map(([v, t]) => el('option', { value: v, text: t })));
    s.value = String(value);
    return s;
  };
  return el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Dispersión RTT en vivo' }), slots.scatterBadge),
    el('div', { class: 'adm-toolbar' },
      sel('lab-scatter-window', state.scatterWindow, [['auto', 'Todo el historial'], ['60000', 'Último 1 min'], ['300000', 'Últimos 5 min'], ['900000', 'Últimos 15 min'], ['3600000', 'Última hora']], 'Ventana'),
      sel('lab-scatter-x', state.scatterXMode, [['sequence', 'Eje X: # muestra'], ['time', 'Eje X: tiempo']], 'Eje X'),
      sel('lab-scatter-y', state.scatterYMax, [['auto', 'Escala Y: auto'], ['2500', 'Máx 2.5 s'], ['4000', 'Máx 4 s'], ['8000', 'Máx 8 s']], 'Escala Y')
    ),
    el('div', { class: 'adm-toolbar' },
      ...STREAMS.map((s) => el('label', { class: `adm-legend-item adm-series-${s.series}` },
        el('input', { type: 'checkbox', checked: state.streams.has(s.key), dataset: { admInput: 'lab-stream', stream: s.key } }),
        el('span', { class: 'adm-legend-swatch' }),
        s.label
      )),
      el('label', { class: 'adm-legend-item' },
        el('input', { type: 'checkbox', checked: state.scatterEma, dataset: { admInput: 'lab-scatter-ema' } }), 'Curva EMA'),
      el('span', { class: 'adm-toolbar-spacer' }),
      btn('lab-scatter-demo', 'Demo', { variant: 'wa-btn-text' }),
      btn('lab-scatter-reload', 'Recargar', { variant: 'wa-btn-text', icon: 'refresh' }),
      btn('lab-scatter-clear', 'Limpiar', { variant: 'wa-btn-text' })
    ),
    slots.scatterChart,
    el('div', { class: 'adm-legend' },
      el('span', { class: 'adm-pill is-ok', text: '< 1 s: Activo' }),
      el('span', { class: 'adm-pill is-warn', text: '1-2 s: Transición' }),
      el('span', { class: 'adm-pill is-error', text: '> 2 s: Sleep' })
    ),
    slots.scatterStats
  );
}

/* ==========================================================================
   Silent reaction probe
   ========================================================================== */
function renderProbeForm() {
  if (!slots.probeForm) return;
  const options = state.contacts.map((c) => el('option', { value: c.id, text: `${c.name} (${c.number})` }));
  const select = el('select', { class: 'adm-select', dataset: { admInput: 'lab-probe-target' }, 'aria-label': 'Contacto objetivo' },
    el('option', { value: '', text: state.contacts.length ? 'Selecciona un contacto…' : 'Sin contactos (usa ID personalizado)' }),
    ...options,
    el('option', { value: '__custom__', text: '+ Teléfono / Chat ID personalizado…' })
  );
  select.value = state.probeTarget || '';
  setChildren(slots.probeForm,
    el('label', { class: 'adm-label' }, 'Contacto objetivo', select),
    el('label', { class: 'adm-label', hidden: state.probeTarget !== '__custom__' },
      'Teléfono o Chat ID',
      el('input', { class: 'adm-input', type: 'text', placeholder: 'p. ej. 5213312345678 o 12345@c.us', value: state.form['lab-probe-custom'] || '', dataset: { admInput: 'lab-probe-custom' } })
    ),
    el('div', { class: 'adm-form-row' },
      numInput('lab-probe-interval', 5000, { min: 2000, max: 60000, label: 'Intervalo (ms)' }),
      numInput('lab-probe-max', 50, { min: 1, max: 500, label: 'Máx. sondas' })
    ),
    el('label', { class: 'adm-label' }, 'Etiqueta (opcional)',
      el('input', { class: 'adm-input', type: 'text', placeholder: 'p. ej. Prueba-WiFi', value: state.form['lab-probe-label'] ?? state.probeLabel ?? '', dataset: { admInput: 'lab-probe-label' } })
    ),
    el('div', { class: 'adm-toolbar' },
      btn('lab-probe-start', 'Iniciar sonda', { variant: 'wa-btn-primary', icon: 'play' }),
      btn('lab-probe-stop-all', 'Detener todas', { variant: 'wa-btn-danger', icon: 'close' }),
      btn('lab-probe-refresh', 'Actualizar', { icon: 'refresh' }),
      btn('lab-probe-contacts', 'Recargar contactos', { variant: 'wa-btn-text' })
    )
  );
}

function renderProbeSessions() {
  if (!slots.probeSessions) return;
  const sessions = state.probeSessions;
  const items = sessions.length === 0
    ? [el('div', { class: 'adm-empty', text: 'Sin sondas activas' })]
    : sessions.map((s) => {
      const elapsed = Math.max(0, Math.round((Date.now() - (s.startedAt || Date.now())) / 1000));
      const ps = s.profileStatus;
      return el('div', { class: 'adm-switch-row' },
        el('span', { class: 'adm-switch-text' },
          el('strong', { text: s.label || contactLabel(s.chatId) }),
          el('span', { class: 'adm-cell-sub', text: `${s.probesSent}/${s.maxProbes} sondas · ${s.ackCount} ACKs · ${elapsed}s${state.probePulse.get(s.chatId) ? ` · ${state.probePulse.get(s.chatId)}` : ''}` })
        ),
        ps && ps.confidence > 0 ? el('span', { class: 'adm-pill is-ai', text: `${ps.label} (${ps.confidence}%)` }) : null,
        btn('lab-probe-stop', 'Detener', { variant: 'wa-btn-text', data: { chatId: s.chatId } })
      );
    });
  setChildren(slots.probeSessions, el('strong', { text: 'Sesiones activas' }), ...items, renderProbeDiagnosis());
}

function renderProbeDiagnosis() {
  const stats = state.probeStats;
  if (!stats || !stats.profileStatus || !stats.count) return null;
  const ps = stats.profileStatus;
  const breakdown = ps.breakdown || {};
  const keys = Object.keys(breakdown).length ? Object.keys(breakdown) : DEFAULT_PROFILES;
  let target = '';
  if (state.probeTarget && state.probeTarget !== '__custom__') target = contactLabel(state.probeTarget);
  else if (state.probeSessions.length === 1) target = state.probeSessions[0].label;
  return el('div', { class: 'adm-card adm-card--elevated' },
    el('div', { class: 'adm-card-head' },
      el('strong', { class: 'adm-card-title', text: `${target ? `${target} → ` : ''}Estado: ${ps.label || '—'}` }),
      el('span', { class: 'adm-pill is-ai', text: `${ps.confidence || 0}% coincidencia` })
    ),
    ps.stateSummary ? el('div', { class: 'adm-cell-sub', text: ps.stateSummary }) : null,
    ps.description ? el('div', { class: 'adm-card-sub', text: ps.description }) : null,
    el('div', { class: 'adm-label' }, 'Coincidencia por perfil de simulación',
      ...keys.map((k) => el('div', { class: 'adm-form-row' },
        el('span', { class: 'adm-cell-sub', text: profileDisplay(k) }),
        progressBar(breakdown[k] || 0),
        el('span', { class: 'adm-cell-sub', text: `${breakdown[k] || 0}%` })
      ))
    ),
    el('dl', { class: 'adm-kv' },
      el('dt', { text: 'Muestras' }), el('dd', { text: String(stats.count) }),
      el('dt', { text: 'Mediana RTT' }), el('dd', { text: `${stats.median} ms` }),
      el('dt', { text: 'Media' }), el('dd', { text: `${stats.mean} ms` }),
      el('dt', { text: 'P95' }), el('dd', { text: `${stats.p95} ms` }),
      el('dt', { text: 'σ (jitter)' }), el('dd', { text: `${stats.stdDev} ms` }),
      el('dt', { text: 'Pérdida / timeout' }), el('dd', { text: `${Math.round((stats.lossRate || 0) * 100)}%` })
    )
  );
}

async function loadContacts() {
  try {
    const list = await fetchContacts();
    if (!isMounted()) return;
    const contacts = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || !c.id) continue;
      const id = typeof c.id === 'string' ? c.id : c.id._serialized;
      if (typeof id !== 'string') continue;
      const num = c.number || id.split('@')[0];
      const name = c.name || c.pushname || num || 'Contacto';
      contacts.push({ id, number: num, name });
      state.contactNames.set(id, name);
      if (num) state.contactNames.set(num, name);
    }
    state.contacts = contacts;
  } catch (err) {
    state.contacts = [];
  }
  renderProbeForm();
}

async function refreshProbes(chatId = null) {
  const target = chatId || (state.probeTarget && state.probeTarget !== '__custom__' ? state.probeTarget : '');
  try {
    const { sessions, stats } = await fetchLabProbes({ chatId: target });
    if (!isMounted()) return;
    state.probeSessions = Array.isArray(sessions) ? sessions : [];
    state.probeStats = stats || null;
    renderProbeSessions();
  } catch (err) {
    errToast('Error actualizando sondas', err);
  }
}

function throttledProbeRefresh() {
  if (timers.probeRefresh) return;
  timers.probeRefresh = setTimeout(() => {
    timers.probeRefresh = null;
    if (isMounted()) refreshProbes();
  }, 1500);
}

function startProbe() {
  if (!rootEl) return;
  const q = (k) => rootEl.querySelector(`[data-adm-input="${k}"]`);
  let chatId = state.probeTarget;
  if (!chatId || chatId === '__custom__') chatId = String(q('lab-probe-custom')?.value || '').trim();
  if (!chatId) { toast('Selecciona un contacto o escribe un teléfono / Chat ID', true); return; }
  if (!chatId.includes('@')) {
    const digits = chatId.replace(/[^0-9]/g, '');
    if (digits.length < 8) { toast('Número inválido', true); return; }
    chatId = `${digits}@c.us`;
  }
  const intervalMs = Math.max(2000, parseInt(q('lab-probe-interval')?.value, 10) || 5000);
  const maxProbes = Math.min(500, Math.max(1, parseInt(q('lab-probe-max')?.value, 10) || 50));
  let label = String(q('lab-probe-label')?.value || '').trim();
  if (!label) label = contactLabel(chatId);
  const minutes = Math.ceil((intervalMs * maxProbes) / 60000);
  askConfirm(
    `Se enviarán hasta ${maxProbes} reacciones silenciosas al chat REAL de "${label}" (${chatId}) cada ${intervalMs} ms (~${minutes} min). El contacto puede notarlo si abre el chat durante la prueba.`,
    async () => {
      try {
        await controlLabProbe('start', { chatId, intervalMs, maxProbes, label });
        if (!isMounted()) return;
        toast(`Sonda iniciada en ${label}`);
        state.probeLabel = '';
        delete state.form['lab-probe-label'];
        delete state.form['lab-probe-custom'];
        renderProbeForm();
        refreshProbes(chatId);
      } catch (err) {
        errToast('Error iniciando sonda', err);
      }
    },
    'Iniciar sonda'
  );
}

async function stopProbe(chatId) {
  try {
    await controlLabProbe('stop', { chatId });
    if (!isMounted()) return;
    toast(chatId === 'all' ? 'Todas las sondas detenidas' : 'Sonda detenida');
    refreshProbes();
  } catch (err) {
    errToast('Error deteniendo sonda', err);
  }
}

/* ==========================================================================
   Wake alerts
   ========================================================================== */
function renderWake() {
  if (!slots.wake) return;
  if (state.wakeAlerts.length === 0) {
    slots.wake.hidden = true;
    slots.wake.replaceChildren();
    return;
  }
  slots.wake.hidden = false;
  setChildren(slots.wake,
    el('div', { class: 'adm-card-head' },
      svgIcon('alert', 18),
      el('h3', { class: 'adm-card-title', text: 'Alertas de despertar' }),
      btn('lab-wake-clear', 'Limpiar', { variant: 'wa-btn-text' })
    ),
    ...state.wakeAlerts.map((a) => el('div', { class: 'adm-switch-row' },
      el('span', { class: 'adm-pill is-ok', text: timeStr(a.timestamp) }),
      el('span', { class: 'adm-switch-text' },
        el('strong', { text: a.label || contactLabel(a.chatId) }),
        el('span', { class: 'adm-cell-sub', text: `${a.previousProfile || 'inactivo'} → ${a.newProfile || 'activo'}${a.confidence ? ` (${a.confidence}%)` : ''}${a.rttMs ? ` · ${a.rttMs} ms` : ''}` })
      )
    ))
  );
}

/* ==========================================================================
   Real ACK & reaction telemetry
   ========================================================================== */
function renderTelemetry() {
  if (!slots.telemetry) return;
  const s = state.telemetry.stats || {};
  const hist = s.histogram || {
    labels: ['<250ms', '250-500ms', '500-750ms', '750-1000ms', '1-1.5s', '1.5-2s', '2-3s', '>3s'],
    delivery: [0, 0, 0, 0, 0, 0, 0, 0],
    read: [0, 0, 0, 0, 0, 0, 0, 0]
  };
  const d = s.deliveryStats || { count: 0, median: 0, mean: 0, p95: 0, min: 0, max: 0, stddev: 0 };
  const r = s.readStats || { count: 0, median: 0, mean: 0 };

  const ackRows = [
    ...state.ackFeed.map((a) => ({ text: a.text })),
    ...(Array.isArray(state.telemetry.history) ? state.telemetry.history : []).map((evt) => ({
      text: `[${timeStr(evt.timestamp)}] ${ACK_NAMES[evt.ackState] || evt.ackState} — ${evt.deliveryLatencyMs || evt.readLatencyMs || '—'} ms — ${contactLabel(evt.chatId)}`
    }))
  ].slice(0, MAX_FEED);
  const rxRows = [
    ...state.reactionFeed.map((x) => ({ text: x.text })),
    ...(Array.isArray(state.telemetry.reactions) ? state.telemetry.reactions : []).map((evt) => ({
      text: `[${timeStr(evt.timestamp)}] ${reactionKind(evt.emoji)} — ${evt.reactionLatencyMs !== null && evt.reactionLatencyMs !== undefined ? `${evt.reactionLatencyMs} ms` : 'sonda/propia'}`
    }))
  ].slice(0, MAX_FEED);

  setChildren(slots.telemetry,
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Telemetría real: ACKs y reacciones silenciosas' }),
      el('span', { class: 'adm-pill', text: `${(d.count || 0) + (r.count || 0)} ACKs reales` }),
      btn('lab-telemetry-refresh', 'Actualizar', { variant: 'wa-btn-text', icon: 'refresh' })
    ),
    renderSvgMultiBarChart({
      labels: hist.labels,
      series: [
        { name: 'Entregado', values: hist.delivery, seriesIndex: 0 },
        { name: 'Leído', values: hist.read, seriesIndex: 2 }
      ],
      height: 220,
      title: 'Histograma de latencia de ACKs reales'
    }),
    el('dl', { class: 'adm-kv' },
      el('dt', { text: 'Muestras de entrega' }), el('dd', { text: String(d.count || 0) }),
      el('dt', { text: 'Entrega mediana / media' }), el('dd', { text: `${d.median || 0} ms / ${d.mean || 0} ms` }),
      el('dt', { text: 'Entrega P95' }), el('dd', { text: `${d.p95 || 0} ms` }),
      el('dt', { text: 'Mín / Máx' }), el('dd', { text: `${d.min || 0} ms / ${d.max || 0} ms` }),
      el('dt', { text: 'σ' }), el('dd', { text: `${d.stddev || 0} ms` }),
      el('dt', { text: 'Lectura mediana (n)' }), el('dd', { text: `${r.median || 0} ms (${r.count || 0})` })
    ),
    el('div', { class: 'adm-grid adm-grid--2' },
      el('div', null,
        el('strong', { text: 'ACKs recientes' }),
        el('pre', { class: 'adm-console' }, ...(ackRows.length
          ? ackRows.map((x) => el('span', { class: 'adm-log-line', text: x.text }))
          : [el('span', { class: 'adm-log-line is-debug', text: 'Sin eventos ACK — envía o recibe mensajes para empezar.' })]))
      ),
      el('div', null,
        el('strong', { text: 'Reacciones recientes' }),
        el('pre', { class: 'adm-console' }, ...(rxRows.length
          ? rxRows.map((x) => el('span', { class: 'adm-log-line', text: x.text }))
          : [el('span', { class: 'adm-log-line is-debug', text: s.enabled ? 'Sin reacciones todavía.' : 'Activa la telemetría para rastrear reacciones.' })]))
      )
    )
  );
}

function reactionKind(emoji) {
  if (!emoji || emoji === '(removed)') return 'reacción eliminada';
  const str = String(emoji);
  if (str.includes('❤') || str.includes('♥')) return `reacción ${str}`;
  return `probe-ack ${str}`;
}

async function refreshTelemetry() {
  try {
    const t = await fetchLabTelemetry({ limit: 20 });
    if (!isMounted()) return;
    state.telemetry = { stats: t.stats || null, history: t.history || [], reactions: t.reactions || [] };
    state.ackFeed = [];
    state.reactionFeed = [];
    renderTelemetry();
    renderKpis();
  } catch (err) {
    errToast('Error cargando telemetría', err);
  }
}

function throttledTelemetryRefresh() {
  if (timers.telemetry) return;
  timers.telemetry = setTimeout(() => {
    timers.telemetry = null;
    if (isMounted()) refreshTelemetry();
  }, 2000);
}

async function toggleTelemetry() {
  const enabled = !(state.telemetry.stats && state.telemetry.stats.enabled);
  try {
    const res = await toggleLabTelemetry(enabled);
    if (!isMounted()) return;
    state.telemetry.stats = { ...(state.telemetry.stats || {}), enabled: Boolean(res && res.enabled) };
    renderKpis();
    renderTelemetry();
  } catch (err) {
    errToast('Error cambiando telemetría', err);
  }
}

/* ==========================================================================
   Analysis: history, report, export, compare
   ========================================================================== */
function completedRuns() {
  return state.runs.filter((r) => r.status === 'completed');
}

function runOption(r) {
  const date = r.completedAt ? new Date(r.completedAt).toLocaleString('es-MX') : 'desconocida';
  return el('option', { value: r.runId, text: `${r.runId} (${date})` });
}

function renderAnalysis() {
  if (!slots.analysis) return;
  const runs = completedRuns();
  const histSel = el('select', { class: 'adm-select', dataset: { admInput: 'lab-run-select' }, 'aria-label': 'Historial de corridas' },
    el('option', { value: '', text: runs.length ? 'Selecciona una corrida…' : 'Sin corridas completadas' }), ...runs.map(runOption));
  histSel.value = state.selectedRun;
  const cmpSel = el('select', { class: 'adm-select', dataset: { admInput: 'lab-compare-select' }, 'aria-label': 'Corrida mitigada a comparar' },
    el('option', { value: '', text: 'Corrida a comparar…' }), ...runs.filter((r) => r.runId !== state.selectedRun).map(runOption));
  cmpSel.value = state.compareRun;
  const id = state.selectedRun;

  const exportLink = (format) => id
    ? el('a', { class: 'wa-btn-secondary', href: getLabRunExportUrl(id, format), download: `${id}.${format}`, rel: 'noopener' }, svgIcon('download', 15), el('span', { text: format.toUpperCase() }))
    : el('button', { type: 'button', class: 'wa-btn-secondary', disabled: true }, svgIcon('download', 15), el('span', { text: format.toUpperCase() }));

  const cmp = state.compareResult;
  let cmpNode = null;
  if (cmp) {
    const fc = cmp.functionalCost || {};
    cmpNode = el('dl', { class: 'adm-kv' },
      el('dt', { text: 'Caída de precisión' }), el('dd', { text: `${((Number(cmp.accuracyDrop) || 0) * 100).toFixed(2)}%` }),
      el('dt', { text: 'Reducción de inferencia' }), el('dd', { text: `${(Number(cmp.inferenceReductionPercentage) || 0).toFixed(2)}%` }),
      el('dt', { text: 'Incremento de latencia' }), el('dd', { text: `${(Number(fc.meanLatencyIncrease) || 0).toFixed(0)} ms` }),
      ...Object.entries(cmp.statsDiff || {}).flatMap(([p, dlt]) => [
        el('dt', { text: profileDisplay(p) }),
        el('dd', { text: `ΔRTT ${(Number(dlt.meanRttDelta) || 0).toFixed(0)} ms · Δσ ${(Number(dlt.stdDelta) || 0).toFixed(0)} · Δpérdida ${((Number(dlt.lossRateDelta) || 0) * 100).toFixed(1)}%` })
      ])
    );
  }

  setChildren(slots.analysis,
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Análisis y reportes' })),
    el('div', { class: 'adm-toolbar' },
      histSel,
      btn('lab-report', 'Reporte', { icon: 'file', disabled: !id }),
      exportLink('json'),
      exportLink('csv')
    ),
    state.report && state.report.runId === id
      ? el('pre', { class: 'adm-console', text: state.report.text })
      : null,
    el('div', { class: 'adm-toolbar' },
      el('strong', { text: 'Comparar (base = seleccionada):' }),
      cmpSel,
      btn('lab-compare', 'Comparar', { disabled: !id || !state.compareRun })
    ),
    cmpNode
  );
}

function parseRisk(markdown, runId) {
  const level = /\*\*Level:\*\*\s*([A-Za-z]+)/.exec(markdown);
  const score = /\*\*Score:\*\*\s*(\d+)/.exec(markdown);
  if (!level) return null;
  return { level: level[1].toLowerCase(), score: score ? Number(score[1]) : 0, runId };
}

async function viewReport() {
  const id = state.selectedRun || (state.currentRun && state.currentRun.runId);
  if (!id) return;
  try {
    const data = await controlLabRun(id, 'report');
    if (!isMounted()) return;
    const text = typeof data?.report === 'string' ? data.report : JSON.stringify(data, null, 2);
    state.report = { runId: id, text };
    const risk = parseRisk(text, id);
    if (risk) state.risk = risk;
    renderAnalysis();
    renderKpis();
  } catch (err) {
    errToast('Error generando reporte', err);
  }
}

async function compareRuns() {
  if (!state.selectedRun || !state.compareRun) { toast('Selecciona ambas corridas', true); return; }
  try {
    const data = await fetchLabCompare(state.selectedRun, state.compareRun);
    if (!isMounted()) return;
    state.compareResult = data || null;
    renderAnalysis();
  } catch (err) {
    errToast('Error comparando corridas', err);
  }
}

async function loadRuns() {
  try {
    const runs = await fetchLabRuns();
    if (!isMounted()) return;
    state.runs = Array.isArray(runs) ? runs : [];
    const active = state.runs.find((r) => r.status === 'running' || r.status === 'paused');
    if (active && !state.currentRun) {
      state.currentRun = { runId: active.runId, status: active.status, count: active.stats ? active.stats.count : 0 };
      startRunPolling();
    }
    renderAnalysis();
    renderKpis();
    renderSim();
  } catch (err) {
    errToast('Error cargando corridas', err);
  }
}

/* ==========================================================================
   QA benchmark matrix (23 cases)
   ========================================================================== */
function appendQaLog(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.length > 0);
  state.qaLog.push(...lines);
  if (state.qaLog.length > MAX_QA_LOG) state.qaLog.splice(0, state.qaLog.length - MAX_QA_LOG);
  renderQaLog();
}

function renderQaLog() {
  if (!slots.qaLog) return;
  slots.qaLog.hidden = state.qaLog.length === 0;
  const nearBottom = slots.qaLog.scrollHeight - slots.qaLog.scrollTop - slots.qaLog.clientHeight < 32;
  setChildren(slots.qaLog, ...state.qaLog.map((l) => el('span', { class: /\bERR|FAIL|✗/.test(l) ? 'adm-log-line is-error' : 'adm-log-line', text: l })));
  if (nearBottom) slots.qaLog.scrollTop = slots.qaLog.scrollHeight;
}

function renderQa() {
  if (!slots.qa) return;
  const data = Array.isArray(state.qaReport) ? state.qaReport : [];
  const total = data.length;
  const passed = data.filter((c) => c.passed).length;
  const lat = data.map((c) => Number(c.durationMs) || 0).filter((v) => v > 0);
  const avg = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0;
  const rows = state.qaFilter === 'all' ? data : data.filter((c) => c.category === state.qaFilter);
  const chip = (value, label) => el('button', {
    type: 'button',
    class: state.qaFilter === value ? 'wa-chip is-active' : 'wa-chip',
    'aria-pressed': state.qaFilter === value ? 'true' : 'false',
    dataset: { admAction: 'lab-qa-filter', filter: value },
    text: label
  });
  setChildren(slots.qa,
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Benchmark QA (15 perfiles + 8 escenarios de estrés)' }),
      btn('lab-qa-reload', 'Recargar', { variant: 'wa-btn-text', icon: 'refresh' }),
      btn('lab-qa-run', state.qaRunning ? 'Ejecutando…' : 'Ejecutar (23 casos)', { variant: 'wa-btn-primary', icon: 'play', disabled: state.qaRunning })
    ),
    el('div', { class: 'adm-kpis' },
      kpi('Casos evaluados', el('span', { class: 'adm-kpi-value', text: total ? String(total) : '—' })),
      kpi('Aprobados', el('span', { class: 'adm-kpi-value', text: total ? String(passed) : '—' })),
      kpi('Tasa de aprobación', el('span', { class: 'adm-kpi-value', text: total ? `${Math.round((passed / total) * 100)}%` : '—' })),
      kpi('Latencia promedio', el('span', { class: 'adm-kpi-value', text: avg ? `${avg} ms` : '—' }))
    ),
    slots.qaLog,
    el('div', { class: 'adm-toolbar' }, chip('all', 'Todos'), chip('Perfil', 'Perfiles'), chip('Estrés', 'Estrés')),
    total === 0
      ? el('div', { class: 'adm-empty', text: 'No hay reportes de benchmark aún.' })
      : el('div', { class: 'adm-table-wrap' },
        el('table', { class: 'adm-table' },
          el('thead', null, el('tr', null,
            el('th', { text: '#' }), el('th', { text: 'Escenario / perfil' }), el('th', { text: 'Entrada' }),
            el('th', { text: 'Respuesta del bot' }), el('th', { class: 'is-num', text: 'Latencia' }), el('th', { text: 'Estado' })
          )),
          el('tbody', null, ...rows.map((c) => el('tr', null,
            el('td', { class: 'is-mono', text: String(c.id ?? '') }),
            el('td', null, el('div', { class: 'adm-cell-name', text: c.title || '' }), el('span', { class: c.category === 'Perfil' ? 'adm-pill' : 'adm-pill is-ai', text: c.category || '' })),
            el('td', { class: 'adm-cell-sub', title: c.input || '', text: c.input || '' }),
            el('td', null, el('div', { class: 'adm-vault-msg', text: c.reply || '' })),
            el('td', { class: 'is-num is-mono', text: c.durationMs ? `${c.durationMs} ms` : '—' }),
            el('td', null, el('span', { class: c.passed ? 'adm-pill is-ok' : 'adm-pill is-error', text: c.passed ? 'Aprobado' : 'Fallido' }))
          )))
        )
      )
  );
}

async function loadQa() {
  try {
    const res = await fetchLabBenchmarkLatest();
    if (!isMounted()) return;
    if (res && Array.isArray(res.report)) state.qaReport = res.report;
    if (res && typeof res.running === 'boolean') state.qaRunning = res.running;
    renderQa();
  } catch (err) {
    errToast('Error cargando benchmark QA', err);
  }
}

function runQa() {
  askConfirm('Se ejecutará la matriz QA de 23 casos contra el motor de IA (consume cuota del proveedor; no envía mensajes a contactos).', async () => {
    state.qaRunning = true;
    state.qaLog = ['[INIT] Iniciando benchmark QA de 23 casos…'];
    renderQa();
    renderQaLog();
    try {
      const res = await runLabBenchmark();
      if (!isMounted()) return;
      if (res && res.success === false) {
        appendQaLog(`[WARN] ${res.message || 'El benchmark ya está en ejecución.'}`);
      }
    } catch (err) {
      state.qaRunning = false;
      appendQaLog(`[ERR] ${err.message}`);
      renderQa();
      errToast('Error iniciando benchmark QA', err);
    }
  }, 'Ejecutar benchmark');
}

/* ==========================================================================
   WS events
   ========================================================================== */
export function handleLabWsEvent(type, data) {
  if (!isMounted()) return;
  const t = String(type || '');
  const p = data || {};
  switch (t) {
    case 'lab_measurement': {
      if (p.rtt_ms === undefined || p.rtt_ms === null) return;
      const src = p.source || (String(p.client_id || '').includes('Probe') ? 'probe' : 'sim');
      addScatter([{
        client_id: p.client_id || (src === 'probe' ? `Probe: ${p.label || contactLabel(p.chatId)}` : 'Sim'),
        rtt_ms: p.rtt_ms,
        ts: p.timestamp || Date.now(),
        source: src
      }]);
      if (src === 'probe') {
        throttledProbeRefresh();
        throttledTelemetryRefresh();
      } else if (state.currentRun) {
        state.currentRun.count = (state.currentRun.count || 0) + 1;
      }
      return;
    }
    case 'lab_run_complete':
      finishRun(p.runId);
      toast(`Corrida ${p.runId || ''} completada`);
      return;
    case 'lab_contact_wake_alert': {
      state.wakeAlerts.unshift({ ...p, timestamp: p.timestamp || Date.now() });
      state.wakeAlerts = state.wakeAlerts.slice(0, 10);
      renderWake();
      toast(`${p.label || contactLabel(p.chatId)} pasó de inactivo a activo${p.rttMs ? ` (${p.rttMs} ms)` : ''}`);
      return;
    }
    case 'lab_ack_event': {
      state.ackFeed.unshift({ text: `[${timeStr()}] ${ACK_NAMES[p.ack] || p.ack} — ${p.latencyMs || '?'} ms — ${contactLabel(p.chatId)}` });
      state.ackFeed = state.ackFeed.slice(0, MAX_FEED);
      if (p.latencyMs > 0 && p.latencyMs < 30000) {
        const isRead = p.ack === 3 || p.ackType === 'read';
        const label = contactLabel(p.chatId);
        addScatter([{ client_id: isRead ? `WA Read: ${label}` : `WA Delivered: ${label}`, rtt_ms: p.latencyMs, ts: p.timestamp || Date.now(), source: isRead ? 'wa_read' : 'wa_delivery' }]);
      }
      renderTelemetry();
      throttledTelemetryRefresh();
      return;
    }
    case 'lab_reaction_event': {
      const lat = p.latencyMs !== null && p.latencyMs !== undefined ? `${p.latencyMs} ms` : 'sonda/propia';
      state.reactionFeed.unshift({ text: `[${timeStr()}] ${reactionKind(p.emoji)} — ${lat}` });
      state.reactionFeed = state.reactionFeed.slice(0, MAX_FEED);
      renderTelemetry();
      return;
    }
    case 'lab_probe_sent': {
      if (!p.chatId) return;
      state.probePulse.set(p.chatId, `#${p.probeIndex ?? '?'} enviada`);
      renderProbeSessions();
      setTimeout(() => {
        if (state.probePulse.get(p.chatId) === `#${p.probeIndex ?? '?'} enviada`) {
          state.probePulse.delete(p.chatId);
          if (isMounted()) renderProbeSessions();
        }
      }, 3000);
      return;
    }
    case 'lab_probe_stopped':
      refreshProbes();
      return;
    case 'lab_batch_scan_progress':
      return;
    case 'benchmark_started':
      state.qaRunning = true;
      state.qaLog = ['[RUN] Benchmark en progreso…'];
      renderQa();
      renderQaLog();
      return;
    case 'benchmark_log':
      if (typeof p.text === 'string') appendQaLog(p.text);
      return;
    case 'benchmark_completed':
      state.qaRunning = false;
      appendQaLog(`[DONE] Benchmark completado${p.code !== undefined ? ` (código ${p.code})` : ''}.`);
      loadQa();
      return;
    default:
  }
}

/* ==========================================================================
   Event delegation
   ========================================================================== */
function onClick(ev) {
  const b = ev.target.closest ? ev.target.closest('[data-adm-action]') : null;
  if (!b || !rootEl || !rootEl.contains(b)) return;
  const a = b.dataset.admAction;
  switch (a) {
    case 'lab-confirm-yes': resolveConfirm(true); break;
    case 'lab-confirm-no': resolveConfirm(false); break;
    case 'lab-refresh': loadAll(); break;
    case 'lab-resp-refresh': loadResponsiveness(); break;
    case 'lab-resp-open': if (openChatFn && b.dataset.chatId) openChatFn(b.dataset.chatId); break;
    case 'lab-telemetry-toggle': toggleTelemetry(); break;
    case 'lab-telemetry-refresh': refreshTelemetry(); break;
    case 'lab-run-start': startRun(); break;
    case 'lab-run-pause': runControl('pause'); break;
    case 'lab-run-resume': runControl('resume'); break;
    case 'lab-run-cancel': runControl('cancel'); break;
    case 'lab-config-save': saveConfig(); break;
    case 'lab-scatter-demo': seedDemoScatter(); break;
    case 'lab-scatter-reload': loadHistoricalMeasurements(); break;
    case 'lab-scatter-clear': state.scatter = []; renderScatter(); break;
    case 'lab-probe-start': startProbe(); break;
    case 'lab-probe-stop-all': stopProbe('all'); break;
    case 'lab-probe-stop': if (b.dataset.chatId) stopProbe(b.dataset.chatId); break;
    case 'lab-probe-refresh': refreshProbes(); break;
    case 'lab-probe-contacts': loadContacts(); break;
    case 'lab-wake-clear': state.wakeAlerts = []; renderWake(); break;
    case 'lab-report': viewReport(); break;
    case 'lab-compare': compareRuns(); break;
    case 'lab-qa-run': runQa(); break;
    case 'lab-qa-reload': loadQa(); break;
    case 'lab-qa-filter': state.qaFilter = b.dataset.filter || 'all'; renderQa(); break;
    default:
  }
}

function onChange(ev) {
  const t = ev.target;
  if (!t || !t.dataset || !t.dataset.admInput) return;
  const k = t.dataset.admInput;
  if (k === 'lab-resp-sort') { respState.sort = t.value; renderResponsiveness(); return; }
  if (k === 'lab-resp-days') { respState.days = parseInt(t.value, 10) || 30; loadResponsiveness(); return; }
  if (k === 'lab-profile') {
    if (t.checked) state.selectedProfiles.add(t.dataset.profile);
    else state.selectedProfiles.delete(t.dataset.profile);
  } else if (k === 'lab-mitigation') {
    applyMitigation(t.dataset.name, t.checked);
  } else if (k === 'lab-scatter-window') {
    state.scatterWindow = t.value === 'auto' ? 'auto' : (parseInt(t.value, 10) || 60000);
    syncScatterLiveTimer();
    renderScatter();
  } else if (k === 'lab-scatter-x') {
    state.scatterXMode = t.value === 'time' ? 'time' : 'sequence';
    renderScatter();
  } else if (k === 'lab-scatter-y') {
    state.scatterYMax = t.value === 'auto' ? 'auto' : (parseInt(t.value, 10) || 4000);
    renderScatter();
  } else if (k === 'lab-scatter-ema') {
    state.scatterEma = Boolean(t.checked);
    renderScatter();
  } else if (k === 'lab-stream') {
    if (t.checked) state.streams.add(t.dataset.stream);
    else state.streams.delete(t.dataset.stream);
    renderScatter();
  } else if (k === 'lab-probe-target') {
    state.probeTarget = String(t.value || '');
    if (state.probeTarget && state.probeTarget !== '__custom__') {
      state.probeLabel = contactLabel(state.probeTarget);
      delete state.form['lab-probe-label'];
      refreshProbes(state.probeTarget);
    }
    renderProbeForm();
  } else if (k === 'lab-run-select') {
    state.selectedRun = String(t.value || '');
    if (state.compareRun === state.selectedRun) state.compareRun = '';
    state.compareResult = null;
    renderAnalysis();
  } else if (k === 'lab-compare-select') {
    state.compareRun = String(t.value || '');
    state.compareResult = null;
    renderAnalysis();
  }
}

const REMEMBERED_INPUTS = /^(lab-epc|lab-interval|lab-seed|lab-probe-custom|lab-probe-interval|lab-probe-max|lab-probe-label|cfg-.+)$/;

function onInput(ev) {
  const t = ev.target;
  if (!t || !t.dataset || !t.dataset.admInput) return;
  if (t.dataset.admInput === 'lab-resp-query') {
    respState.query = String(t.value || '');
    clearTimeout(timers.respQuery);
    timers.respQuery = setTimeout(() => {
      const focused = document.activeElement === t;
      const pos = t.selectionStart;
      renderResponsiveness();
      if (focused) {
        const ni = slots.resp && slots.resp.querySelector('[data-adm-input="lab-resp-query"]');
        if (ni) { ni.focus(); try { ni.setSelectionRange(pos, pos); } catch (_) {} }
      }
    }, 200);
    return;
  }
  if (REMEMBERED_INPUTS.test(t.dataset.admInput)) state.form[t.dataset.admInput] = String(t.value ?? '');
}

/* ==========================================================================
   Per-contact responsiveness (REAL persisted ACK latencies — /api/lab/contacts)
   ========================================================================== */
const respState = { loading: false, error: '', data: null, days: 30, query: '', sort: 'likely', expanded: null };
let openChatFn = null;

const TIER_META = {
  activo: { text: 'Activo', cls: 'adm-pill is-ok', hint: 'Lee en menos de 1 min' },
  normal: { text: 'Normal', cls: 'adm-pill is-warn', hint: 'Lee en menos de 30 min' },
  lento: { text: 'Lento', cls: 'adm-pill is-error', hint: 'Tarda más de 30 min en leer' },
  'sin-datos': { text: 'Sin datos', cls: 'adm-pill', hint: 'Aún sin lecturas medidas' }
};

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3600000) return `${Math.round(ms / 60000)} min`;
  return `${(ms / 3600000).toFixed(1)} h`;
}

function fmtAgo(ts) {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 60000) return 'ahora';
  if (d < 3600000) return `hace ${Math.round(d / 60000)} min`;
  if (d < 86400000) return `hace ${Math.round(d / 3600000)} h`;
  return `hace ${Math.round(d / 86400000)} d`;
}

async function loadResponsiveness() {
  const seq = mountSeq;
  respState.loading = true;
  respState.error = '';
  renderResponsiveness();
  try {
    const data = await fetchLabContactsResponsiveness(respState.days);
    if (seq !== mountSeq) return;
    respState.data = data;
  } catch (err) {
    if (seq !== mountSeq) return;
    respState.error = err && err.status === 404
      ? 'El servidor aún no tiene esta función: se activa con el próximo reinicio del bot.'
      : (err && err.message) || 'Error cargando contactos';
  }
  respState.loading = false;
  renderResponsiveness();
}

function hourStrip(hours) {
  const max = Math.max(1, ...hours);
  const nowH = new Date().getHours();
  return el('div', { class: 'lab-hours', 'aria-label': 'Lecturas por hora del día' },
    hours.map((v, h) => el('span', {
      class: h === nowH ? 'lab-hour is-now' : 'lab-hour',
      title: `${String(h).padStart(2, '0')}:00 · ${v} lectura${v === 1 ? '' : 's'}`,
      style: { '--lvl': String(v === 0 ? 0 : 0.25 + 0.75 * (v / max)) }
    }))
  );
}

function sortedContacts() {
  const list = (respState.data && respState.data.contacts) || [];
  const q = respState.query.trim().toLowerCase();
  const filtered = q
    ? list.filter((c) => `${c.name || ''} ${c.chatId}`.toLowerCase().includes(q))
    : list.slice();
  const by = respState.sort;
  const val = (x, fallback) => (x === null || x === undefined ? fallback : x);
  filtered.sort((a, b) => {
    if (by === 'read') return val(a.read.p50, Infinity) - val(b.read.p50, Infinity);
    if (by === 'delivery') return val(a.delivery.p50, Infinity) - val(b.delivery.p50, Infinity);
    if (by === 'recent') return (b.lastTs || 0) - (a.lastTs || 0);
    if (by === 'alerts') return (b.alert ? 1 : 0) - (a.alert ? 1 : 0) || b.likelyNow - a.likelyNow;
    return b.likelyNow - a.likelyNow;
  });
  return filtered;
}

function renderResponsiveness() {
  if (!slots.resp) return;
  const data = respState.data;
  const contacts = sortedContacts();
  const alerts = ((data && data.contacts) || []).filter((c) => c.alert);

  const toolbar = el('div', { class: 'adm-toolbar lab-resp-toolbar' },
    el('input', { class: 'adm-input', type: 'search', placeholder: 'Buscar contacto…', value: respState.query, dataset: { admInput: 'lab-resp-query' } }),
    el('select', { class: 'adm-select', dataset: { admInput: 'lab-resp-sort' }, 'aria-label': 'Ordenar' },
      [['likely', 'Probable que lea ahora'], ['read', 'Lectura más rápida'], ['delivery', 'Entrega más rápida'], ['recent', 'Actividad reciente'], ['alerts', 'Alertas primero']]
        .map(([v, t]) => el('option', { value: v, text: t, selected: respState.sort === v }))),
    el('select', { class: 'adm-select', dataset: { admInput: 'lab-resp-days' }, 'aria-label': 'Periodo' },
      [[7, '7 días'], [30, '30 días'], [90, '90 días']].map(([v, t]) => el('option', { value: String(v), text: t, selected: respState.days === v }))),
    btn('lab-resp-refresh', respState.loading ? 'Cargando…' : 'Recalcular', { icon: 'refresh', disabled: respState.loading })
  );

  let body;
  if (respState.error) {
    body = el('div', { class: 'adm-empty', text: respState.error });
  } else if (!data && respState.loading) {
    body = el('div', { class: 'adm-empty', text: 'Calculando a partir de los ACK reales…' });
  } else if (!contacts.length) {
    body = el('div', { class: 'adm-empty', text: data && data.samples
      ? 'Ningún contacto coincide con la búsqueda.'
      : 'Aún no hay latencias guardadas. Se acumulan solas con cada mensaje que envías (entrega y lectura) y ya no se pierden al reiniciar.' });
  } else {
    body = el('div', { class: 'adm-table-wrap' },
      el('table', { class: 'adm-table lab-resp-table' },
        el('thead', null, el('tr', null,
          ['Contacto', 'Nivel', 'Probable ahora', 'Entrega p50 / p95', 'Lectura p50 / p95', 'Lee', 'Horas en que lee', 'Última', '']
            .map((h) => el('th', { text: h })))),
        el('tbody', null, contacts.slice(0, 200).map((c) => {
          const tier = TIER_META[c.tier] || TIER_META['sin-datos'];
          return el('tr', { class: c.alert ? 'has-alert' : '' },
            el('td', null,
              el('div', { class: 'adm-cell-main', text: c.name || c.chatId.split('@')[0] }),
              c.alert
                ? el('div', { class: c.alert.kind === 'slower' ? 'lab-alert is-slower' : 'lab-alert is-faster', title: c.alert.text },
                    svgIcon('alert', 12),
                    el('span', { text: `${c.alert.kind === 'slower' ? 'Más lento' : 'Más rápido'}: ${fmtMs(c.alert.baseP50)} → ${fmtMs(c.alert.recentP50)}` }))
                : el('div', { class: 'adm-cell-sub', text: `${c.messages} msj. medidos` })
            ),
            el('td', null, el('span', { class: tier.cls, title: tier.hint, text: tier.text })),
            el('td', null,
              el('div', { class: 'lab-likely', title: `${c.likelyNow}/100` },
                el('span', { class: 'lab-likely-bar', style: { '--pct': `${c.likelyNow}%` } }),
                el('span', { class: 'lab-likely-num', text: String(c.likelyNow) }))),
            el('td', { text: `${fmtMs(c.delivery.p50)} / ${fmtMs(c.delivery.p95)}` }),
            el('td', { text: `${fmtMs(c.read.p50)} / ${fmtMs(c.read.p95)}` }),
            el('td', { text: `${Math.round((c.readRate || 0) * 100)}%` }),
            el('td', null, hourStrip(c.readHours || new Array(24).fill(0))),
            el('td', { text: fmtAgo(c.lastTs) }),
            el('td', { class: 'lab-resp-action' }, openChatFn
              ? el('button', {
                  type: 'button',
                  class: 'lab-open-chat',
                  title: 'Abrir chat',
                  'aria-label': `Abrir chat con ${c.name || c.chatId.split('@')[0]}`,
                  dataset: { admAction: 'lab-resp-open', chatId: c.chatId }
                }, svgIcon('chats', 16))
              : null)
          );
        }))
      )
    );
  }

  setChildren(slots.resp,
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Respuesta por contacto' }),
      data ? el('span', { class: 'adm-pill is-ok', text: `Datos reales · ${data.samples} ACK · ${data.contacts.length} contactos` }) : null
    ),
    el('div', { class: 'adm-card-sub', text: 'Calculado con las confirmaciones reales de WhatsApp (entregado / leído) de tus mensajes enviados. "Probable ahora" combina qué tan rápido lee, si suele leer a esta hora y su actividad reciente.' }),
    alerts.length
      ? el('div', { class: 'lab-alert-banner' }, svgIcon('alert', 16),
          el('span', { text: `${alerts.length} contacto${alerts.length === 1 ? '' : 's'} con un cambio fuerte de latencia en los últimos 3 días: ${alerts.slice(0, 4).map((a) => a.name || a.chatId.split('@')[0]).join(', ')}${alerts.length > 4 ? '…' : ''}` }))
      : null,
    toolbar,
    body
  );
}

/* ==========================================================================
   Lifecycle
   ========================================================================== */
async function loadAll() {
  const seq = mountSeq;
  try {
    const [cfg, prof] = await Promise.all([
      fetchLabConfig().catch(() => null),
      fetchLabProfiles().catch(() => null)
    ]);
    if (seq !== mountSeq) return;
    if (cfg) state.config = cfg;
    if (prof && prof.profiles) {
      state.profiles = Object.keys(prof.profiles);
      state.profileMeta = prof.metadata || {};
    } else if (cfg && cfg.PROFILES) {
      state.profiles = Object.keys(cfg.PROFILES);
    }
    renderSim();
    renderConfig();
  } catch (_) { /* rendered with defaults */ }
  await loadContacts();
  if (seq !== mountSeq) return;
  await Promise.all([loadResponsiveness(), loadRuns(), refreshTelemetry(), refreshProbes(), loadHistoricalMeasurements(), loadQa()]);
}

export function mountLabView(container, { onToast, onOpenChat } = {}) {
  unmountLabView();
  if (!container) return;
  mountSeq++;
  toast = typeof onToast === 'function' ? onToast : () => {};
  openChatFn = typeof onOpenChat === 'function' ? onOpenChat : null;
  rootEl = container;
  slots.resp = el('section', { class: 'adm-card lab-resp' });

  slots.confirm = el('section', { class: 'adm-card adm-card--elevated', role: 'alertdialog', 'aria-label': 'Confirmar acción', hidden: true });
  slots.kpis = el('div', { class: 'adm-kpis' });
  slots.wake = el('section', { class: 'adm-card adm-card--elevated', hidden: true, 'aria-live': 'polite' });
  slots.sim = el('section', { class: 'adm-card' });
  slots.config = el('section', { class: 'adm-card' });
  slots.probeForm = el('div', { class: 'adm-form' });
  slots.probeSessions = el('div', { class: 'adm-form' });
  slots.telemetry = el('section', { class: 'adm-card' });
  slots.analysis = el('section', { class: 'adm-card' });
  slots.qaLog = el('pre', { class: 'adm-console', role: 'log', hidden: true });
  slots.qa = el('section', { class: 'adm-card' });

  setChildren(container,
    el('header', { class: 'adm-header' },
      el('span', { class: 'adm-header-icon' }, svgIcon('sparkle', 20)),
      el('h2', { class: 'adm-title', text: 'Telemetry Lab' }),
      el('div', { class: 'adm-header-actions' },
        btn('lab-refresh', 'Actualizar', { icon: 'refresh' })
      )
    ),
    el('div', { class: 'adm-body' },
      slots.confirm,
      slots.kpis,
      slots.wake,
      slots.resp,
      el('div', { class: 'adm-grid adm-grid--2' }, slots.telemetry, buildScatterCard()),
      card('Sonda silenciosa por reacción', 'Auto-reacciones sobre tus propios mensajes enviados: miden el RTT del ACK del dispositivo del contacto. Actúa sobre chats REALES.',
        el('div', { class: 'adm-split' }, slots.probeForm, slots.probeSessions)),
      el('details', { class: 'adm-card lab-advanced' },
        el('summary', null,
          svgIcon('settings', 16),
          el('span', { text: 'Avanzado · Simulación de red' }),
          el('span', { class: 'adm-pill', text: 'Clientes ficticios: no afecta envíos reales' })
        ),
        el('div', { class: 'lab-advanced-body' },
          slots.sim,
          el('div', { class: 'adm-grid adm-grid--2' }, slots.analysis, slots.config),
          slots.qa
        )
      )
    )
  );

  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  container.addEventListener('input', onInput);
  renderConfirm();
  renderResponsiveness();
  renderKpis();
  renderSim();
  renderConfig();
  renderScatter();
  renderProbeForm();
  renderProbeSessions();
  renderWake();
  renderTelemetry();
  renderAnalysis();
  renderQa();
  syncScatterLiveTimer();
  if (state.currentRun) startRunPolling();
  loadAll();
}

export function unmountLabView() {
  mountSeq++;
  for (const k of Object.keys(timers)) {
    if (timers[k]) { clearTimeout(timers[k]); clearInterval(timers[k]); }
    timers[k] = null;
  }
  state.pendingConfirm = null;
  state.probePulse.clear();
  if (rootEl) {
    rootEl.removeEventListener('click', onClick);
    rootEl.removeEventListener('change', onChange);
    rootEl.removeEventListener('input', onInput);
    rootEl.replaceChildren();
  }
  rootEl = null;
  for (const k of Object.keys(slots)) delete slots[k];
}
