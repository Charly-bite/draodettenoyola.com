/**
 * views/ops.js — WAOS Ops & Telemetría (WDS 2026 Control Center view #1).
 *
 * - 6-KPI strip (Master Switch, AI Mode, Contacts, Session Msgs, Est. Tokens, DB Archive) — v1 parity
 * - Gateway / WebSocket health card
 * - Passive delivery ACK RTT bar (pure CSS segments, zero CDN, NO active reaction probe!)
 * - home Worker Mux table (live via WS `mux:telemetry`, stale >90s indicator, breaker reasons)
 *
 * Two entry points share one renderer:
 * - Legacy pane: initOpsView() binds #waOpsPane and follows store.state.navTab === 'ops'.
 * - Admin router (Task 8): mountOpsView(container, { onToast, onOpenChat }) / refreshOpsView() / unmountOpsView().
 */

import { fetchOpsTelemetry, setMasterAutoReply, setIaMode } from '../api.js';
import { el, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';

const AUTO_REFRESH_MS = 15000;
const MUX_STALE_SEC = 90;

let paneEl = null; // legacy #waOpsPane
let mountEl = null; // admin router container
let mountOpts = { onToast: () => {}, onOpenChat: null };
let mountUnsubs = [];
let refreshTimer = null;
let renderQueued = false;
const busy = { master: false, iaMode: false, refresh: false };

/* ==========================================================================
   Legacy pane entry point (kept for app.js compatibility)
   ========================================================================== */
export function initOpsView() {
  paneEl = document.getElementById('waOpsPane');
  if (!paneEl) return;

  store.subscribe('ops', () => { if (store.state.navTab === 'ops') renderOps(); });
  store.subscribe('gateway', () => { if (store.state.navTab === 'ops') renderOps(); });
  store.subscribe('ws', () => { if (store.state.navTab === 'ops') renderOps(); });
  store.subscribe('nav', () => {
    const show = store.state.navTab === 'ops';
    paneEl.hidden = !show;
    if (show) {
      renderOps();
      fetchOpsTelemetry().catch(() => {});
    }
  });
}

/* ==========================================================================
   Admin router entry points
   ========================================================================== */
export function mountOpsView(container, { onToast, onOpenChat } = {}) {
  if (!container) return;
  unmountOpsView();
  mountEl = container;
  mountOpts = {
    onToast: typeof onToast === 'function' ? onToast : () => {},
    onOpenChat: typeof onOpenChat === 'function' ? onOpenChat : null
  };
  const rerender = () => scheduleRender();
  mountUnsubs = [
    store.subscribe('ops', rerender),
    store.subscribe('gateway', rerender),
    store.subscribe('ws', rerender)
  ];
  renderOps();
  refreshOpsView();
  refreshTimer = setInterval(() => {
    if (!mountEl || !mountEl.isConnected) return;
    fetchOpsTelemetry().catch(() => {});
    renderOps(); // also ticks the mux stale counter
  }, AUTO_REFRESH_MS);
}

export async function refreshOpsView() {
  if (busy.refresh) return;
  busy.refresh = true;
  scheduleRender();
  try {
    await fetchOpsTelemetry();
  } catch (err) {
    toast(`Error de telemetría: ${err.message}`, true);
  } finally {
    busy.refresh = false;
    scheduleRender();
  }
}

export function unmountOpsView() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  for (const off of mountUnsubs) {
    try { off(); } catch (_) { /* ignore */ }
  }
  mountUnsubs = [];
  if (mountEl) mountEl.replaceChildren();
  mountEl = null;
}

function toast(msg, isError = false) {
  try { mountOpts.onToast(msg, isError); } catch (_) { /* ignore */ }
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  Promise.resolve().then(() => {
    renderQueued = false;
    renderOps();
  });
}

/* ==========================================================================
   Formatting helpers
   ========================================================================== */
function formatUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function formatCompact(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v > 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}

function formatInt(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  try { return v.toLocaleString('es-MX'); } catch (_) { return String(v); }
}

/* ==========================================================================
   Render
   ========================================================================== */
export function renderOps() {
  if (paneEl) setChildren(paneEl, ...buildOpsTree({ legacy: true }));
  if (mountEl) setChildren(mountEl, ...buildOpsTree({ legacy: false }));
}

function buildOpsTree({ legacy }) {
  const s = store.state;
  const gw = s.gateway || {};
  const mem = gw.memory || {};

  const refreshBtn = el('button', {
    type: 'button',
    class: 'wa-btn-secondary',
    disabled: busy.refresh,
    title: 'Actualizar telemetría'
  }, svgIcon('refresh', 15), el('span', { text: busy.refresh ? 'Actualizando…' : 'Actualizar' }));
  refreshBtn.addEventListener('click', () => {
    if (legacy && !mountEl) {
      fetchOpsTelemetry().catch(() => {});
    } else {
      refreshOpsView();
    }
  });

  const header = el('header', { class: 'adm-header' },
    legacy
      ? el('button', {
          type: 'button',
          class: 'wa-icon-btn wa-mobile-back',
          dataset: { action: 'nav-tab', tab: 'chats' },
          'aria-label': 'Volver a chats'
        }, svgIcon('chevronLeft', 22))
      : null,
    el('span', { class: 'adm-header-icon' }, svgIcon('ops', 20)),
    el('h2', { class: 'adm-title', text: 'Ops & Telemetría' }),
    el('div', { class: 'adm-header-actions' },
      el('span', {
        class: gw.connected ? 'adm-pill is-ok' : 'adm-pill is-warn',
        text: gw.connected ? 'Gateway conectado' : (gw.connectionStatus || 'Sin sesión')
      }),
      refreshBtn
    )
  );

  const body = el('div', { class: 'adm-body' },
    buildKpiStrip(gw, mem),
    el('div', { class: 'adm-grid' },
      buildGatewayCard(gw, s.ws || {}),
      buildRttCard(s.ops?.rttSummary || null)
    ),
    buildMuxCard()
  );

  return [header, body];
}

function buildKpi({ label, value, sub = '', state = null, control = null, title = '' }) {
  const cls = state === 'on' ? 'adm-kpi is-on' : state === 'off' ? 'adm-kpi is-off' : 'adm-kpi';
  return el('div', { class: cls, title: title || null },
    el('div', { class: 'adm-card-head' },
      el('span', { class: 'adm-kpi-label', text: label }),
      control
    ),
    el('div', { class: 'adm-kpi-value', text: value }),
    sub ? el('div', { class: 'adm-kpi-delta', text: sub }) : null
  );
}

function buildSwitch({ on, label, disabled, onToggle }) {
  const sw = el('button', {
    type: 'button',
    class: on ? 'wa-switch is-on' : 'wa-switch',
    role: 'switch',
    'aria-checked': on ? 'true' : 'false',
    'aria-label': label,
    title: label,
    disabled: Boolean(disabled)
  });
  sw.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onToggle();
  });
  return sw;
}

function buildKpiStrip(gw, mem) {
  const masterOn = Boolean(gw.autoReplyEnabled);
  const isActive = String(gw.iaMode || 'passive').toLowerCase() === 'active';
  const tokens = mem.totalTokens || gw.totalTokensUsed || 0;

  const masterSwitch = buildSwitch({
    on: masterOn,
    label: masterOn ? 'Desactivar auto-respuesta global' : 'Activar auto-respuesta global',
    disabled: busy.master,
    onToggle: async () => {
      if (busy.master) return;
      busy.master = true;
      scheduleRender();
      try {
        await setMasterAutoReply(!masterOn);
        toast(`Motor IA Master ${!masterOn ? 'ON' : 'OFF'}`);
      } catch (err) {
        toast(`Error: ${err.message}`, true);
      } finally {
        busy.master = false;
        scheduleRender();
      }
    }
  });

  const iaSwitch = buildSwitch({
    on: isActive,
    label: isActive ? 'Cambiar a IA Pasiva' : 'Cambiar a IA Activa',
    disabled: busy.iaMode,
    onToggle: async () => {
      if (busy.iaMode) return;
      busy.iaMode = true;
      scheduleRender();
      try {
        const next = isActive ? 'passive' : 'active';
        await setIaMode(next);
        toast(`Modo IA: ${next === 'active' ? 'Activa' : 'Pasiva'}`);
      } catch (err) {
        toast(`Error: ${err.message}`, true);
      } finally {
        busy.iaMode = false;
        scheduleRender();
      }
    }
  });

  return el('div', { class: 'adm-kpis', role: 'list', 'aria-label': 'Indicadores clave' },
    buildKpi({
      label: 'Master Switch',
      value: masterOn ? 'ON' : 'OFF',
      sub: 'Auto-respuesta global',
      state: masterOn ? 'on' : 'off',
      control: masterSwitch
    }),
    buildKpi({
      label: 'AI Mode',
      value: isActive ? 'Active IA' : 'Passive IA',
      sub: isActive ? 'Responde automáticamente' : 'Solo sugerencias',
      state: isActive ? 'on' : null,
      control: iaSwitch
    }),
    buildKpi({ label: 'Contacts', value: formatInt(mem.activeChats || 0), sub: 'Chats activos en memoria' }),
    buildKpi({ label: 'Session Msgs', value: formatInt(gw.messagesSentToday || mem.todaySent || 0), sub: 'Enviados hoy' }),
    buildKpi({ label: 'Est. Tokens', value: formatCompact(tokens), sub: 'Uso acumulado del LLM', title: `${formatInt(tokens)} tokens` }),
    buildKpi({ label: 'DB Archive', value: formatInt(mem.totalMessages || 0), sub: 'Mensajes en SQLite' })
  );
}

function kvRow(label, value) {
  return [el('dt', { text: label }), el('dd', { text: value })];
}

function buildGatewayCard(gw, ws) {
  const acct = gw.account;
  const cdp = gw.cdpQueue || null;
  const wsLabel = ws.status === 'open'
    ? `${String(ws.protocol || 'legacy').toUpperCase()} · seq ${ws.seq || 0}`
    : String(ws.status || 'connecting');

  return el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Gateway & WebSocket' }),
      el('span', {
        class: ws.status === 'open' ? 'adm-pill is-ok' : 'adm-pill is-warn',
        text: ws.status === 'open' ? 'WS en vivo' : 'WS reconectando'
      })
    ),
    el('dl', { class: 'adm-kv' },
      kvRow('Estado WhatsApp', gw.connected ? 'Conectado' : (gw.connectionStatus || 'initializing')),
      kvRow('Cuenta activa', acct ? `${acct.name || 'WA'} (+${acct.number || ''})` : '—'),
      kvRow('Uptime', formatUptime(gw.uptimeSeconds)),
      kvRow('WebSocket', wsLabel),
      kvRow('Mensajes hoy', formatInt(gw.todayMessages || gw.memory?.todayMessages || 0)),
      kvRow('Borradores pendientes', formatInt(gw.pendingDraftsCount || 0)),
      cdp ? kvRow('Cola CDP', `${formatInt(cdp.depth ?? 0)} en cola · ${cdp.running ? 'ejecutando' : 'inactiva'}${cdp.degraded ? ' · DEGRADADA' : ''}${cdp.lastPingMs != null ? ` · ping ${formatInt(cdp.lastPingMs)} ms` : ''}`) : null,
      gw.lastError ? kvRow('Último aviso', String(gw.lastError)) : null
    )
  );
}

function buildRttCard(rtt) {
  const head = el('div', { class: 'adm-card-head' },
    el('h3', { class: 'adm-card-title', text: 'Latencia pasiva de entrega (ACK)' }),
    rtt
      ? el('span', {
          class: rtt.overallLight === 'red' ? 'adm-pill is-error' : rtt.overallLight === 'yellow' ? 'adm-pill is-warn' : 'adm-pill is-ok',
          text: `${formatInt(rtt.globalMedianMs)} ms`
        })
      : null
  );
  if (!rtt) {
    return el('section', { class: 'adm-card' }, head,
      el('p', { class: 'adm-card-sub', text: 'Sin muestras pasivas recientes. Se calculan solo con ACKs de mensajes reales (cero sondas activas).' })
    );
  }
  const g = Number(rtt.greenCount) || 0;
  const y = Number(rtt.yellowCount) || 0;
  const r = Number(rtt.redCount) || 0;
  const total = Math.max(1, g + y + r);
  const gPct = Math.round((g / total) * 100);
  const yPct = Math.round((y / total) * 100);
  const rPct = g + y + r === 0 ? 0 : Math.max(0, 100 - gPct - yPct);

  return el('section', { class: 'adm-card' }, head,
    el('div', {
      class: 'waos-bar-track',
      role: 'img',
      'aria-label': `Óptimo ${gPct}%, medio ${yPct}%, alto ${rPct}%`
    },
      el('div', { class: 'waos-bar-seg--green', style: { width: `${gPct}%` } }),
      el('div', { class: 'waos-bar-seg--yellow', style: { width: `${yPct}%` } }),
      el('div', { class: 'waos-bar-seg--red', style: { width: `${rPct}%` } })
    ),
    el('div', { class: 'adm-legend' },
      el('span', { class: 'adm-legend-item' },
        el('span', { class: 'adm-legend-swatch', style: { '--chart-color': 'var(--wa-accent)' } }), `Óptimo ${g}`),
      el('span', { class: 'adm-legend-item' },
        el('span', { class: 'adm-legend-swatch', style: { '--chart-color': 'var(--waos-warn)' } }), `Medio ${y}`),
      el('span', { class: 'adm-legend-item' },
        el('span', { class: 'adm-legend-swatch', style: { '--chart-color': 'var(--waos-error)' } }), `Alto ${r}`)
    ),
    el('p', {
      class: 'adm-card-sub',
      text: `${formatInt(rtt.totalMeasured || g + y + r)} contactos medidos${rtt.overallLabel ? ` · ${rtt.overallLabel}` : ''}`
    })
  );
}

function buildMuxCard() {
  const s = store.state;
  const mux = s.ops?.muxTelemetry || s.gateway?.muxTelemetry || null;
  const receivedAt = s.ops?.muxReceivedAt || Number(mux?.receivedAt) || 0;
  const ageSec = receivedAt ? Math.max(0, Math.floor((Date.now() - receivedAt) / 1000)) : null;
  const stale = Boolean(mux && ageSec !== null && ageSec > MUX_STALE_SEC);

  const head = el('div', { class: 'adm-card-head' },
    el('h3', { class: 'adm-card-title', text: 'home Worker Mux' }),
    mux
      ? el('span', {
          class: stale ? 'adm-pill is-warn' : 'adm-pill is-ok',
          text: stale ? `STALE (${ageSec}s)` : `PID ${mux.pid || '—'}${ageSec !== null ? ` · hace ${ageSec}s` : ''}`
        })
      : el('span', { class: 'adm-pill is-warn', text: 'En espera de heartbeat' })
  );

  if (!mux) {
    return el('section', { class: 'adm-card' }, head,
      el('p', {
        class: 'adm-card-sub',
        text: 'El stream mux:telemetry se activará en cuanto el worker publique /api/mux/heartbeat.'
      })
    );
  }

  const workers = Array.isArray(mux.workers) ? mux.workers : [];
  const breakerCount = workers.filter((w) => w && w.breaker).length;

  const kpis = el('div', { class: 'adm-kpis' },
    buildKpi({ label: 'En vuelo', value: formatInt(mux.inFlight ?? 0), sub: mux.oldestInFlightSec ? `más antiguo ${formatInt(mux.oldestInFlightSec)}s` : '' }),
    buildKpi({ label: 'Completados', value: formatInt(mux.completed ?? 0) }),
    buildKpi({ label: 'Workers', value: formatInt(mux.workerCount ?? workers.length), sub: mux.node ? `nodo ${mux.node}` : '' }),
    buildKpi({ label: 'Breakers', value: formatInt(breakerCount), state: breakerCount > 0 ? 'off' : null, sub: mux.leaked ? `${formatInt(mux.leaked)} fugas` : '' })
  );

  let table;
  if (workers.length === 0) {
    table = el('div', { class: 'adm-empty' }, svgIcon('ops', 28), el('span', { text: 'Sin workers registrados' }));
  } else {
    const rows = workers.slice(0, 100).map((w) => {
      const chatId = String(w?.chatId || '');
      const chat = chatId ? s.chats.get(store.resolveChatId(chatId)) : null;
      const chatName = chat?.name || chat?.title || chatId.split('@')[0] || '—';
      const stateLabel = w?.breaker ? 'Breaker' : (w?.state || w?.mode || 'activo');
      const tr = el('tr', { class: w?.breaker ? 'is-selected' : null },
        el('td', { text: String(w?.name || 'worker') }),
        el('td', {},
          el('div', { class: 'adm-cell-name', text: chatName }),
          el('div', { class: 'adm-cell-sub is-mono', text: chatId })
        ),
        el('td', {},
          el('span', { class: w?.breaker ? 'adm-pill is-error' : 'adm-pill is-ai', text: String(stateLabel) })
        ),
        el('td', { class: 'adm-cell-sub', text: w?.breaker ? String(w.reason || 'circuit_breaker') : '' })
      );
      if (chatId && mountOpts.onOpenChat && mountEl) {
        tr.setAttribute('tabindex', '0');
        tr.setAttribute('title', 'Abrir chat');
        const open = () => mountOpts.onOpenChat(chatId);
        tr.addEventListener('click', open);
        tr.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); open(); }
        });
      }
      return tr;
    });
    table = el('div', { class: 'adm-table-wrap' },
      el('table', { class: 'adm-table' },
        el('thead', {},
          el('tr', {},
            el('th', { text: 'Worker' }),
            el('th', { text: 'Chat' }),
            el('th', { text: 'Estado' }),
            el('th', { text: 'Motivo' })
          )
        ),
        el('tbody', {}, rows)
      )
    );
  }

  return el('section', { class: 'adm-card' }, head, kpis, table,
    mux.claudeLockedUntil
      ? el('p', { class: 'adm-card-sub', text: `LLM bloqueado hasta ${new Date(mux.claudeLockedUntil).toLocaleTimeString()}` })
      : null
  );
}
