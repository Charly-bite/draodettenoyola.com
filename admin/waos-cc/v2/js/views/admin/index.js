/**
 * admin/index.js — WAOS Control Center router (WDS 2026, Task 8).
 *
 * Mounts exactly one admin module at a time into #waAdminPane and ALWAYS unmounts the
 * previous one (timers, listeners, subscriptions). Leaving the `memory` module — or the
 * whole admin rail tab — guarantees unmountMemoryView(), which locks the vault and wipes
 * decrypted DOM.
 *
 * Legacy nav tabs `ops` / `qr` (rail QR button, older links) are folded into the admin
 * pane: they select the matching module and switch navTab to `admin`.
 */

import { el } from '../../dom.js';
import { socket } from '../../socket.js';
import { store } from '../../store.js';
import { mountOpsView, unmountOpsView } from '../ops.js';
import { mountQrView, unmountQrView } from '../qr.js';
import { mountContactsView, unmountContactsView } from './contacts.js';
import { mountBatchView, unmountBatchView } from './batch.js';
import { mountPersonalityView, unmountPersonalityView } from './personality.js';
import { mountMemoryView, unmountMemoryView } from './memory.js';
import { handleLabWsEvent, mountLabView, unmountLabView } from './lab.js';
import { mountAnalyticsView, unmountAnalyticsView } from './analytics.js';
import { handleBenchmarkWsEvent, mountBenchmarksView, unmountBenchmarksView } from './benchmarks.js';
import { mountLogsView, unmountLogsView } from './logs.js';
import { mountProductivityView, unmountProductivityView } from './productivity.js';
import { saveSuggestionsModel } from '../../productivity.js';

const VIEWS = {
  ops: { mount: mountOpsView, unmount: unmountOpsView },
  qr: { mount: mountQrView, unmount: unmountQrView },
  contacts: { mount: mountContactsView, unmount: unmountContactsView },
  batch: { mount: mountBatchView, unmount: unmountBatchView },
  personality: { mount: mountPersonalityView, unmount: unmountPersonalityView },
  memory: { mount: mountMemoryView, unmount: unmountMemoryView },
  lab: { mount: mountLabView, unmount: unmountLabView },
  analytics: { mount: mountAnalyticsView, unmount: unmountAnalyticsView },
  benchmarks: { mount: mountBenchmarksView, unmount: unmountBenchmarksView },
  productivity: { mount: mountProductivityView, unmount: unmountProductivityView },
  logs: { mount: mountLogsView, unmount: unmountLogsView }
};

export const ADMIN_TAB_IDS = Object.freeze(Object.keys(VIEWS));
const LEGACY_NAV_TABS = new Set(['ops', 'qr']);

let paneEl = null;
let ctx = { onToast: () => {}, onOpenChat: () => {} };
let activeId = null;
let initialized = false;

function isAdminNav() {
  return store.state.navTab === 'admin';
}

function normalizeTab(tabId) {
  const id = String(tabId || '');
  return Object.prototype.hasOwnProperty.call(VIEWS, id) ? id : 'ops';
}

/** Unmounts the active module (memory → vault lock + DOM wipe). Safe to call repeatedly. */
export function unmountActiveAdminTab() {
  const id = activeId;
  activeId = null;
  if (id && VIEWS[id]) {
    try {
      VIEWS[id].unmount();
    } catch (err) {
      console.error(`[admin] unmount ${id} failed`, err);
    }
  }
  // Belt and braces: the vault must never stay unlocked outside its module.
  if (id !== 'memory') {
    try { unmountMemoryView(); } catch (_) {}
  }
  if (paneEl) paneEl.replaceChildren();
}

/** Mounts `tabId` into the admin pane (unmounting whatever was there). */
export function renderAdminTab(tabId) {
  if (!paneEl) return;
  const id = normalizeTab(tabId);
  if (activeId === id) return;
  unmountActiveAdminTab();
  const host = el('div', { class: 'adm-view-host', dataset: { admView: id } });
  paneEl.replaceChildren(host);
  activeId = id;
  try {
    const res = VIEWS[id].mount(host, {
      onToast: ctx.onToast,
      onOpenChat: ctx.onOpenChat,
      onSelectModel: (key) => saveSuggestionsModel(key)
    });
    if (res && typeof res.catch === 'function') {
      res.catch((err) => ctx.onToast(`Error cargando ${id}: ${err?.message || err}`, true));
    }
  } catch (err) {
    console.error(`[admin] mount ${id} failed`, err);
    host.replaceChildren(
      el('div', { class: 'adm-card' },
        el('p', { class: 'waos-muted-note', text: `No se pudo cargar el módulo "${id}": ${err?.message || err}` })
      )
    );
  }
}

/** Routes lab_* / benchmark_* WS events to the modules that consume them. */
export function dispatchAdminWsEvent(type, data) {
  const t = String(type || '');
  try {
    if (t.startsWith('lab_') || t.startsWith('benchmark_')) handleLabWsEvent(t, data);
    if (t.startsWith('benchmark_')) handleBenchmarkWsEvent(t, data);
  } catch (err) {
    console.error(`[admin] ws event ${t} failed`, err);
  }
}

function syncPane() {
  if (!paneEl) return;
  const nav = store.state.navTab;

  // Fold legacy nav tabs into the Control Center
  if (LEGACY_NAV_TABS.has(nav)) {
    if (store.state.activeAdminTab !== nav) store.setActiveAdminTab(nav);
    store.setNavTab('admin');
    if (typeof store.setMobileView === 'function') store.setMobileView('chat');
    return; // setNavTab re-emits 'nav' → syncPane runs again
  }

  const show = isAdminNav();
  paneEl.hidden = !show;
  if (show) {
    renderAdminTab(store.state.activeAdminTab || 'ops');
  } else if (activeId) {
    unmountActiveAdminTab();
  }
}

export function initAdminRouter({ container, onToast, onOpenChat } = {}) {
  if (initialized) return;
  initialized = true;
  paneEl = container || document.getElementById('waAdminPane');
  if (typeof onToast === 'function') ctx.onToast = onToast;
  if (typeof onOpenChat === 'function') ctx.onOpenChat = onOpenChat;

  store.subscribe('nav', syncPane);
  store.subscribe('adminTab', () => {
    if (isAdminNav()) renderAdminTab(store.state.activeAdminTab);
  });
  socket.onAdminEvent(dispatchAdminWsEvent);

  // Lock the vault when the page is hidden/closed, regardless of the active module.
  window.addEventListener('pagehide', () => unmountActiveAdminTab());

  syncPane();
}
