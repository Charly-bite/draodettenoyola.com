/**
 * views/chatlist.js — WDS 2026 380px Left Column (Chats · Estados · Grupos · WAOS Control Center).
 *
 * CRITICAL GUARANTEES:
 * - #chatSearchInput is NEVER re-rendered or replaced (focus & caret 100% preserved!)
 * - Chat rows are keyed STRICTLY by canonical chatId via patchList() (NO homonym merging!)
 * - W5: Signature-skip per row & filter chips + single-row draft patch (zero per-keystroke storm!)
 * - Y4: Roving tabindex with ArrowUp/ArrowDown/Home/End keyboard navigation
 *
 * WDS 2026:
 * - Header: official `WhatsApp` wordmark + `WAOS` pill, RTT `Scan (10)` + global traffic-light dot,
 *   `Nuevo chat` (+) and `⋮` overflow menu.
 * - Pill filters: Todos · No leídos · Favoritos · Grupos · IA. Inset rounded rows (CSS), RTT badges.
 * - `Grupos` mode: per-group Auto-Reply switch (absorbs v1 tabs/groups.js).
 * - `Estados` mode: unseen/seen rings from LOCAL stealth state → statuses.openStatusViewer().
 * - `admin` mode: WAOS Control Center 10-module navigation (store.setActiveAdminTab).
 *
 * Self-handled controls use `data-local-action` (never `data-action`) so the global
 * delegated dispatcher in app.js does not double-handle them.
 */

import {
  fetchRttStatuses,
  fetchRttTrafficLight,
  fetchStatuses,
  toggleContactAutoReply,
  triggerRttScan
} from '../api.js';
import {
  createAvatarNode,
  createTickNode,
  describeMediaPreview,
  el,
  formatChatListTime,
  normalizeSearchStr,
  patchList,
  setChildren,
  svgIcon
} from '../dom.js';
import { store } from '../store.js';
import { openAnchoredMenu, openNewChatModal, openProfileSettingsPopover } from './modals.js';
import { getStatusGroupSeenState, openStatusViewer } from './statuses.js';
import { dueFollowupForChat, labelsForChat, openFollowupForChat, prod } from '../productivity.js';
import { createGlobalSearchNode, labelChip, updateGlobalSearchNode } from './productivity-ui.js';

/** WAOS Control Center modules (ids shared with Task 8 admin router / store.activeAdminTab) */
export const ADMIN_MODULES = Object.freeze([
  { id: 'ops', icon: 'ops', label: 'Ops y Telemetría', sub: 'Gateway, KPIs, RTT y workers' },
  { id: 'qr', icon: 'qr', label: 'WhatsApp y Cuentas', sub: 'QR, reconexión y multi-cuenta' },
  { id: 'contacts', icon: 'new-chat', label: 'Contactos', sub: 'Directorio y auto-respuesta' },
  { id: 'batch', icon: 'forward', label: 'Difusión', sub: 'Envío masivo con plantilla' },
  { id: 'personality', icon: 'sparkle', label: 'Personalidad IA', sub: 'Persona, presets y simulador' },
  { id: 'memory', icon: 'lock', label: 'Bóveda de Memoria', sub: 'Conversaciones cifradas ENCv1' },
  { id: 'lab', icon: 'clock', label: 'Telemetry Lab', sub: 'Simulaciones, sondas RTT y ACK' },
  { id: 'analytics', icon: 'media', label: 'Analíticas', sub: 'Volumen diario y tendencias' },
  { id: 'productivity', icon: 'bell', label: 'Productividad y alertas', sub: 'Programados, recordatorios, etiquetas, ntfy' },
  { id: 'benchmarks', icon: 'zoomIn', label: 'Benchmarks LLM', sub: 'Latencia y calidad de modelos' },
  { id: 'logs', icon: 'file', label: 'Logs del Sistema', sub: 'Visor de registros en vivo' }
]);

const RTT_SCAN_MAX = 10;

let headerEl = null;
let searchBarEl = null;
let searchInputEl = null;
let searchClearEl = null;
let chipsEl = null;
let bannerEl = null;
let listEl = null;

let toastFn = () => {};

let lastChipsSig = '';
let lastHeaderSig = '';
let lastBannerSig = '';

const rtt = {
  available: true,
  scanning: false,
  globalLight: '', // 'green' | 'yellow' | 'red' | ''
  localBadges: new Map() // fallback cache when store.rttStatuses is unavailable
};

const groupToggleBusy = new Set();

export function initChatList({ onToast } = {}) {
  if (onToast) toastFn = onToast;
  headerEl = document.getElementById('waSidebarHeader');
  searchBarEl = document.getElementById('waSearchBar');
  searchInputEl = document.getElementById('chatSearchInput');
  searchClearEl = document.getElementById('chatSearchClear');
  chipsEl = document.getElementById('waFilterChips');
  bannerEl = document.getElementById('waConnectionBanner');
  listEl = document.getElementById('waChatList');

  const searchIconEl = document.getElementById('waSearchIcon');
  if (searchIconEl) searchIconEl.replaceChildren(svgIcon('search', 16));
  if (searchClearEl) searchClearEl.replaceChildren(svgIcon('close', 15));

  if (searchInputEl) {
    searchInputEl.addEventListener('input', () => {
      const val = searchInputEl.value;
      if (searchClearEl) searchClearEl.hidden = !val;
      store.setSearchQuery(val);
    });
  }

  if (headerEl) headerEl.addEventListener('click', handleHeaderClick);

  if (listEl) {
    // Y4: Roving tabindex keyboard navigation across list rows (all sidebar modes)
    listEl.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target instanceof Element) {
        const localRow = ev.target.closest('[data-local-action]');
        if (localRow && localRow === ev.target) {
          ev.preventDefault();
          runLocalAction(localRow);
          return;
        }
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) return;
      const rows = Array.from(listEl.querySelectorAll('.wa-chat-row'));
      if (rows.length === 0) return;
      const idx = rows.indexOf(document.activeElement);
      if (idx === -1) return;
      ev.preventDefault();
      let next = idx;
      if (ev.key === 'ArrowDown') next = Math.min(rows.length - 1, idx + 1);
      else if (ev.key === 'ArrowUp') next = Math.max(0, idx - 1);
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = rows.length - 1;
      rows.forEach((r, i) => { r.tabIndex = i === next ? 0 : -1; });
      rows[next].focus();
    });

    listEl.addEventListener('click', (ev) => {
      const node = ev.target instanceof Element ? ev.target.closest('[data-local-action]') : null;
      if (!node || !listEl.contains(node)) return;
      if (node.dataset.localAction === 'toggle-group-ai') ev.stopPropagation();
      runLocalAction(node);
    });
  }

  store.subscribe('chats', () => renderActiveSidebarList());
  // W5: Draft changes patch ONLY the single affected chat row!
  store.subscribe('draft', (_, detail) => {
    if (detail?.chatId) patchSingleChatRowById(detail.chatId);
  });
  store.subscribe('nav', renderSidebarChromeAndList);
  store.subscribe('theme', renderSidebarHeader);
  const rerenderStatuses = () => {
    if (store.state.navTab === 'statuses') renderStatusesList();
  };
  store.subscribe('statuses', rerenderStatuses);
  store.subscribe('statusesSeen', rerenderStatuses);
  store.subscribe('groups', () => {
    if (store.state.navTab === 'groups') renderGroupsList();
  });
  store.subscribe('adminTab', () => {
    if (store.state.navTab === 'admin') renderAdminList();
  });
  const rerenderRtt = () => {
    if (isChatsMode()) renderChatList();
  };
  store.subscribe('rtt', rerenderRtt);
  store.subscribe('prod', (_, d) => {
    if (!d || ['labels', 'labelFilter', 'followups'].includes(d.kind)) {
      lastChipsSig = '';
      if (isChatsMode()) renderChatList();
    }
  });
  store.subscribe('rttStatuses', rerenderRtt);
  store.subscribe('ws', renderConnectionBanner);
  store.subscribe('gateway', renderConnectionBanner);

  renderSidebarChromeAndList();
  renderConnectionBanner();

  // Passive RTT badges (read-only GETs; the active Scan (10) is user-triggered only)
  refreshRttBadges();
  // Prefetch statuses so the rail's stealth unseen badge is populated (no view receipts)
  setTimeout(() => {
    if (!Array.isArray(store.state.statuses) || store.state.statuses.length === 0) {
      fetchStatuses().catch(() => {});
    }
  }, 2500);
}

export function clearChatSearchInput() {
  if (searchInputEl) {
    searchInputEl.value = '';
    searchInputEl.focus();
  }
  if (searchClearEl) searchClearEl.hidden = true;
  store.setSearchQuery('');
}

function isChatsMode() {
  const tab = store.state.navTab;
  return tab !== 'statuses' && tab !== 'groups' && tab !== 'admin';
}

function renderActiveSidebarList() {
  const tab = store.state.navTab;
  if (tab === 'groups') renderGroupsList();
  else if (tab === 'statuses') renderStatusesList();
  else if (tab === 'admin') renderAdminList();
  else renderChatList();
}

/* ==========================================================================
   Local (self-handled) actions
   ========================================================================== */
function runLocalAction(node) {
  const action = node.dataset.localAction;
  switch (action) {
    case 'open-status': {
      const uid = node.dataset.statusUser;
      const startIdx = Number(node.dataset.startIndex || 0) || 0;
      if (uid) openStatusViewer(uid, startIdx);
      break;
    }
    case 'admin-tab': {
      const tab = node.dataset.adminTab;
      if (!tab) break;
      if (typeof store.setActiveAdminTab === 'function') store.setActiveAdminTab(tab);
      else {
        store.state.activeAdminTab = tab;
        store.emit('adminTab', { tab });
      }
      if (store.state.navTab !== 'admin') store.setNavTab('admin');
      // Mobile drill-down: show the module pane
      if (typeof store.setMobileView === 'function') store.setMobileView('chat');
      break;
    }
    case 'toggle-group-ai':
      toggleGroupAutoReply(node.dataset.groupId);
      break;
    case 'new-chat':
      openNewChatModal();
      break;
    case 'overflow-menu':
      openOverflowMenu(node);
      break;
    case 'rtt-scan':
      runRttScan();
      break;
    case 'profile':
      openProfileSettingsPopover(node);
      break;
    default:
      break;
  }
}

function handleHeaderClick(ev) {
  const node = ev.target instanceof Element ? ev.target.closest('[data-local-action]') : null;
  if (!node || !headerEl.contains(node)) return;
  ev.stopPropagation();
  runLocalAction(node);
}

function openOverflowMenu(anchor) {
  const item = (icon, label, attrs = {}) =>
    el('button', { type: 'button', class: 'wa-menu-item', role: 'menuitem', ...attrs }, svgIcon(icon, 18), el('span', { text: label }));

  const newChat = item('new-chat', 'Nuevo chat');
  newChat.addEventListener('click', () => openNewChatModal());

  const scan = rtt.available
    ? item('clock', rtt.scanning ? 'Escaneando actividad…' : `Escanear actividad (${RTT_SCAN_MAX})`, { disabled: rtt.scanning })
    : null;
  if (scan) scan.addEventListener('click', () => runRttScan());

  const profile = item('settings', 'Perfil y ajustes');
  profile.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openProfileSettingsPopover(anchor);
  });

  openAnchoredMenu(anchor, [
    newChat,
    item('archive', store.state.showArchived ? 'Volver a Chats' : 'Archivados', { dataset: { action: 'toggle-archived-view' } }),
    item('refresh', 'Actualizar lista', { dataset: { action: 'refresh-sidebar' } }),
    el('div', { class: 'wa-menu-sep', role: 'separator' }),
    scan,
    item('theme', 'Cambiar tema', { dataset: { action: 'cycle-theme' } }),
    item('qr', 'Conexión QR', { dataset: { action: 'nav-tab', tab: 'qr' } }),
    profile
  ], { label: 'Más opciones' });
}

/* ==========================================================================
   RTT traffic-light badges (passive GETs) + user-triggered Scan (10)
   ========================================================================== */
function getRttBadge(chat) {
  if (!chat || chat.isGroup) return null;
  const fromStore = store.state.rttStatuses && typeof store.state.rttStatuses.get === 'function'
    ? store.state.rttStatuses.get(chat.chatId)
    : null;
  const badge = chat.rttBadge || fromStore || rtt.localBadges.get(chat.chatId) || null;
  if (!badge || typeof badge !== 'object') return null;
  if (badge.profile === 'desconocido' && !badge.score && !badge.median) return null;
  const score = Number(badge.score);
  const median = Number(badge.median || badge.rttMs || 0);
  const LIGHT_LEVEL = { green: 'good', yellow: 'mid', red: 'bad' };
  let level = badge.level || '';
  if (!level) {
    if (Number.isFinite(score) && badge.score !== undefined) level = score >= 75 ? 'good' : (score >= 45 ? 'mid' : 'bad');
    else if (LIGHT_LEVEL[String(badge.light || '').toLowerCase()]) level = LIGHT_LEVEL[String(badge.light).toLowerCase()];
    else if (median > 0) level = median < 1000 ? 'good' : (median <= 2200 ? 'mid' : 'bad');
  }
  if (!level) return null;
  const text = Number.isFinite(score) && badge.score !== undefined ? `${Math.round(score)}%` : (median ? `${Math.round(median)} ms` : '');
  const title = Array.isArray(badge.details) ? badge.details.join(' • ') : (badge.label || badge.description || '');
  return { level, text, title };
}

/** Stores RTT badges in store.rttStatuses (setRttStatuses) or the local fallback cache. */
function ingestRttMap(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  if (typeof store.setRttStatuses === 'function') {
    store.setRttStatuses(data);
    return;
  }
  for (const [cid, v] of Object.entries(data)) {
    if (v && typeof v === 'object') rtt.localBadges.set(store.resolveChatId(cid), v);
  }
}

const RTT_UNAVAILABLE_STATUSES = new Set([403, 404, 410, 501]);

async function refreshRttBadges() {
  // api.fetchRttStatuses / fetchRttTrafficLight already push badges into store.setRttStatuses
  const [statusesRes, lightRes] = await Promise.allSettled([fetchRttStatuses(), fetchRttTrafficLight()]);
  if (statusesRes.status === 'rejected' && RTT_UNAVAILABLE_STATUSES.has(statusesRes.reason?.status)) {
    rtt.available = false;
  }
  if (lightRes.status === 'fulfilled') {
    const v = lightRes.value || {};
    rtt.globalLight = String(v.summary?.overallLight || v.globalLight || v.light || '').toLowerCase();
  }
  lastHeaderSig = '';
  renderSidebarHeader();
  if (isChatsMode()) renderChatList();
}

async function runRttScan() {
  if (rtt.scanning || !rtt.available) return;
  const chatIds = Array.from(store.state.chats.values())
    .filter((c) => c && !c.isGroup && !c.archived && c.chatId.endsWith('@c.us') && !c.chatId.startsWith('0@'))
    .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0))
    .slice(0, 40)
    .map((c) => c.chatId);
  if (chatIds.length === 0) {
    toastFn('No hay chats individuales para escanear');
    return;
  }
  rtt.scanning = true;
  lastHeaderSig = '';
  renderSidebarHeader();
  try {
    const res = await triggerRttScan(chatIds, { maxProbes: RTT_SCAN_MAX });
    if (res && res.results) {
      const badges = {};
      for (const [cid, r] of Object.entries(res.results)) {
        if (r && r.profileStatus && typeof r.profileStatus === 'object') badges[cid] = { ...r.profileStatus, source: 'profile' };
      }
      ingestRttMap(badges);
    }
    toastFn(`Escaneo de actividad completado${res?.completed !== undefined ? ` (${res.completed}/${res.total ?? chatIds.length})` : ''}`);
  } catch (err) {
    if (RTT_UNAVAILABLE_STATUSES.has(err.status)) rtt.available = false;
    toastFn(`Escaneo RTT no disponible: ${err.message}`, true);
  } finally {
    rtt.scanning = false;
    await refreshRttBadges().catch(() => {});
  }
}

/* ==========================================================================
   Header (per sidebar mode)
   ========================================================================== */
function headerBtn({ icon, label, local = null, action = null, tab = null, extraClass = '', disabled = false, text = null }) {
  return el('button', {
    type: 'button',
    class: extraClass ? `wa-icon-btn ${extraClass}` : 'wa-icon-btn',
    dataset: local ? { localAction: local } : (action ? { action, tab } : null),
    title: label,
    'aria-label': label,
    disabled
  }, svgIcon(icon, 20), text ? el('span', { text }) : null);
}

function renderSidebarHeader() {
  if (!headerEl) return;
  const tab = store.state.navTab;
  const theme = store.state.themeMode;
  const sig = `${tab}|${theme}|${rtt.available ? 1 : 0}|${rtt.scanning ? 1 : 0}|${rtt.globalLight}`;
  if (sig === lastHeaderSig) return;
  lastHeaderSig = sig;

  if (tab === 'statuses' || tab === 'groups' || tab === 'admin') {
    const titles = { statuses: 'Estados', groups: 'Grupos', admin: 'WAOS Control Center' };
    setChildren(
      headerEl,
      el('h1', { class: 'wa-sidebar-title', text: titles[tab] }),
      el('div', { class: 'wa-sidebar-actions' },
        tab !== 'admin'
          ? headerBtn({ icon: 'refresh', label: 'Actualizar lista', action: 'refresh-sidebar' })
          : null,
        headerBtn({ icon: 'settings', label: 'Perfil y ajustes', local: 'profile', extraClass: 'wa-mobile-only' })
      )
    );
    return;
  }

  const lightState = rtt.globalLight === 'green' ? 'ok' : (rtt.globalLight === 'yellow' ? 'warn' : (rtt.globalLight === 'red' ? 'error' : ''));
  const scanBtn = rtt.available
    ? el('button', {
        type: 'button',
        class: 'waos-rtt-badge',
        dataset: { localAction: 'rtt-scan', level: lightState === 'ok' ? 'good' : (lightState === 'warn' ? 'mid' : (lightState === 'error' ? 'bad' : null)) },
        disabled: rtt.scanning,
        title: `Escanear actividad de ${RTT_SCAN_MAX} contactos (eventos silenciosos)`,
        'aria-label': `Escanear actividad de ${RTT_SCAN_MAX} contactos`,
        text: rtt.scanning ? `Escaneando (${RTT_SCAN_MAX})…` : `Scan (${RTT_SCAN_MAX})`
      })
    : null;

  setChildren(
    headerEl,
    el('h1', { class: 'wa-sidebar-title', 'aria-label': 'WhatsApp · WAOS' },
      el('span', { class: 'wa-sidebar-wordmark', 'aria-hidden': 'true' }, svgIcon('wa-wordmark', 22)),
      el('span', { class: 'waos-row-chip', dataset: { kind: 'engine' }, text: 'WAOS' })
    ),
    el('div', { class: 'wa-sidebar-actions' },
      scanBtn,
      headerBtn({ icon: 'new-chat', label: 'Nuevo chat', local: 'new-chat' }),
      headerBtn({ icon: 'menu', label: 'Más opciones', local: 'overflow-menu' })
    )
  );
}

function renderSidebarChromeAndList() {
  renderSidebarHeader();
  const tab = store.state.navTab;
  const isStatusView = tab === 'statuses';
  const isGroupsView = tab === 'groups';
  const isAdminView = tab === 'admin';

  if (searchBarEl) searchBarEl.hidden = isStatusView || isAdminView;
  if (chipsEl) chipsEl.hidden = isStatusView || isGroupsView || isAdminView;
  if (searchInputEl) {
    searchInputEl.placeholder = isGroupsView ? 'Buscar un grupo' : 'Buscar un chat o iniciar uno nuevo';
  }

  renderActiveSidebarList();
}

function renderConnectionBanner() {
  if (!bannerEl) return;
  const ws = store.state.ws;
  const gw = store.state.gateway;
  const sig = `${ws.status}|${gw.connected ? 1 : 0}|${gw.connectionStatus || ''}`;
  if (sig === lastBannerSig) return;
  lastBannerSig = sig;

  if (ws.status === 'offline') {
    bannerEl.hidden = false;
    bannerEl.className = 'wa-conn-banner is-error';
    setChildren(
      bannerEl,
      svgIcon('alert', 16),
      el('span', { text: 'Sin conexión en tiempo real' }),
      el('button', {
        type: 'button',
        class: 'wa-conn-banner-btn',
        dataset: { action: 'ws-reconnect' },
        text: 'Reconectar'
      })
    );
  } else if (ws.status === 'reconnecting') {
    bannerEl.hidden = false;
    bannerEl.className = 'wa-conn-banner';
    setChildren(
      bannerEl,
      svgIcon('refresh', 15),
      el('span', { text: 'Reconectando WebSocket...' })
    );
  } else if (!gw.connected && gw.connectionStatus && gw.connectionStatus !== 'initializing') {
    bannerEl.hidden = false;
    bannerEl.className = 'wa-conn-banner';
    setChildren(
      bannerEl,
      svgIcon('qr', 15),
      el('span', { text: `WhatsApp: ${gw.connectionStatus}` }),
      el('button', {
        type: 'button',
        class: 'wa-conn-banner-btn',
        dataset: { action: 'nav-tab', tab: 'qr' },
        text: 'Ver QR'
      })
    );
  } else {
    bannerEl.hidden = true;
    bannerEl.replaceChildren();
  }
}

function getWaosChatBadge(chat) {
  if (chat.breaker) return { kind: 'breaker', label: 'Breaker' };
  if (chat.aiOwner === 'worker') return { kind: 'worker', label: 'Worker' };
  if (chat.aiOwner === 'engine') return { kind: 'engine', label: 'Co-Pilot' };
  return null;
}

/* ==========================================================================
   Filter chips (Todos · No leídos · Favoritos · Grupos · IA)
   ========================================================================== */
function renderFilterChips(allChats) {
  if (!chipsEl) return;
  const active = store.state.chatFilter;
  const showArchived = store.state.showArchived;
  const visible = allChats.filter((c) => !c.archived);
  const unreadCount = visible.filter((c) => c.unread > 0).length;
  const favCount = visible.filter((c) => c.isFavorite).length;
  const groupCount = visible.filter((c) => c.isGroup).length;
  const aiCount = visible.filter((c) => c.aiOwner !== 'manual' || c.breaker).length;
  const followCount = visible.filter((c) => openFollowupForChat(c.chatId)).length;
  const dueCount = visible.filter((c) => dueFollowupForChat(c.chatId)).length;
  const labelSig = prod.labels.map((l) => `${l.id}:${l.name}:${l.color}`).join(',');

  // W5: Skip chips DOM rebuild if counts & active filter haven't changed!
  const sig = `${active}|${showArchived ? 1 : 0}|${unreadCount}|${favCount}|${groupCount}|${aiCount}|${followCount}|${dueCount}|${labelSig}|${prod.labelFilter || ''}`;
  if (sig === lastChipsSig) return;
  lastChipsSig = sig;

  const defs = [
    { id: 'all', label: 'Todos', count: 0 },
    { id: 'unread', label: 'No leídos', count: unreadCount },
    { id: 'favorites', label: 'Favoritos', count: 0 },
    { id: 'groups', label: 'Grupos', count: 0 },
    { id: 'ai', label: 'IA', count: aiCount },
    followCount > 0 ? { id: 'followups', label: 'Seguimiento', count: dueCount, alert: dueCount > 0 } : null
  ].filter(Boolean);

  setChildren(
    chipsEl,
    defs.map((d) => {
      const isActive = active === d.id && !showArchived;
      return el('button', {
        type: 'button',
        role: 'tab',
        class: isActive ? 'wa-chip is-active' : 'wa-chip',
        dataset: { action: 'set-filter', filter: d.id },
        'aria-selected': isActive ? 'true' : 'false'
      },
        el('span', { text: d.label }),
        d.count > 0 ? el('span', { class: d.alert ? 'wa-chip-count is-alert' : 'wa-chip-count', text: d.count > 99 ? '99+' : String(d.count) }) : null
      );
    }),
    // Private WAOS labels: one chip each (toggle)
    prod.labels.map((l) => {
      const isActive = prod.labelFilter === l.id;
      return el('button', {
        type: 'button',
        class: isActive ? 'wa-chip waos-label-filter is-active' : 'wa-chip waos-label-filter',
        dataset: { action: 'set-label-filter', labelId: isActive ? '' : String(l.id) },
        'aria-pressed': isActive ? 'true' : 'false',
        title: `Filtrar por etiqueta "${l.name}"`
      }, labelChip(l, { small: true }), el('span', { text: l.name }));
    })
  );
}

/* ==========================================================================
   Chats list
   ========================================================================== */
function renderChatList() {
  if (!listEl) return;
  if (!isChatsMode()) return;

  const allChats = Array.from(store.state.chats.values());
  renderFilterChips(allChats);

  const q = normalizeSearchStr(store.state.searchQuery.trim());
  const filter = store.state.chatFilter;
  const showArchived = store.state.showArchived;
  const archivedCount = allChats.filter((c) => c.archived && !store.isChatDeleted(c)).length;

  const filtered = allChats.filter((c) => {
    if (store.isChatDeleted(c)) return false;
    if (showArchived ? !c.archived : c.archived) return false;
    if (filter === 'unread' && c.unread <= 0) return false;
    if (filter === 'favorites' && !c.isFavorite) return false;
    if (filter === 'ai' && c.aiOwner === 'manual' && !c.breaker) return false;
    if (filter === 'groups' && !c.isGroup) return false;
    if (filter === 'followups' && !openFollowupForChat(c.chatId)) return false;
    if (prod.labelFilter && !(prod.assignments[c.chatId] || []).includes(prod.labelFilter)) return false;
    if (q) {
      const hay = normalizeSearchStr(`${c.name} ${c.chatId} ${c.lastMessage} ${c.workerName || ''}`);
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    // Due follow-ups ("Recordarme si no contesta") rise to the top, right under pinned chats
    const da = dueFollowupForChat(a.chatId) ? 1 : 0;
    const db = dueFollowupForChat(b.chatId) ? 1 : 0;
    if (da !== db) return db - da;
    return (b.lastTimestamp || 0) - (a.lastTimestamp || 0);
  });

  const activeId = store.state.activeChatId;
  const hasActiveInList = filtered.some((c) => c.chatId === activeId);

  const items = [];
  if (archivedCount > 0 && !q) {
    items.push({ _kind: 'archived-bar', count: archivedCount, open: showArchived });
  }
  filtered.forEach((chat, idx) => {
    const isTabStop = hasActiveInList ? chat.chatId === activeId : idx === 0;
    items.push({ _kind: 'chat', chat, isTabStop });
  });
  if (filtered.length === 0) {
    const emptyText = q
      ? 'No se encontraron chats'
      : (filter === 'favorites'
          ? 'Aún no tienes chats favoritos. Márcalos desde la info del contacto.'
          : 'No hay conversaciones en esta vista');
    items.push({ _kind: 'empty', text: emptyText });
  }
  // Global message search (all chats) under the matching chats
  if (q.length >= 2 && !showArchived) items.push({ _kind: 'global-search', q: store.state.searchQuery.trim() });

  patchList(
    listEl,
    items,
    (item) => (item._kind === 'chat' ? item.chat.chatId : `__${item._kind}`),
    (item) => createListItemNode(item),
    (node, item) => updateListItemNode(node, item)
  );
}

function patchSingleChatRowById(chatId) {
  if (!listEl || !isChatsMode()) return;
  const chat = store.state.chats.get(chatId);
  if (!chat) return;
  const row = listEl.querySelector(`.wa-chat-row[data-key="${CSS.escape(chatId)}"]`);
  if (row) patchChatRowNode(row, chat, row.tabIndex === 0);
}

function createListItemNode(item) {
  if (item._kind === 'archived-bar') {
    return el('button', {
      type: 'button',
      class: 'wa-archived-bar',
      dataset: { action: 'toggle-archived-view' }
    },
      svgIcon(item.open ? 'chevronLeft' : 'archive', 18),
      el('span', { text: item.open ? 'Volver a Chats' : 'Archivados' }),
      el('span', { class: 'wa-archived-count', text: String(item.count) })
    );
  }
  if (item._kind === 'global-search') {
    const node = createGlobalSearchNode();
    updateGlobalSearchNode(node, item.q);
    return node;
  }
  if (item._kind === 'empty') {
    return el('div', { class: 'wa-empty-list' },
      svgIcon('chats', 28),
      el('span', { text: item.text })
    );
  }
  return buildChatRowNode(item.chat, item.isTabStop);
}

function updateListItemNode(node, item) {
  if (item._kind === 'archived-bar') {
    const label = node.querySelector('span');
    const count = node.querySelector('.wa-archived-count');
    const icon = node.querySelector('svg');
    if (label) label.textContent = item.open ? 'Volver a Chats' : 'Archivados';
    if (count) count.textContent = String(item.count);
    if (icon) icon.replaceWith(svgIcon(item.open ? 'chevronLeft' : 'archive', 18));
    return;
  }
  if (item._kind === 'global-search') {
    updateGlobalSearchNode(node, item.q);
    return;
  }
  if (item._kind === 'empty') {
    const sp = node.querySelector('span');
    if (sp) sp.textContent = item.text;
    return;
  }
  patchChatRowNode(node, item.chat, item.isTabStop);
}

function buildChatRowNode(chat, isTabStop = false) {
  const row = el('div', {
    class: 'wa-chat-row',
    role: 'listitem',
    tabindex: isTabStop ? '0' : '-1',
    dataset: {
      action: 'select-chat',
      chatId: chat.chatId
    }
  });

  const avatarSlot = el('div', { class: 'wa-chat-avatar-slot' });
  const nameEl = el('span', { class: 'wa-chat-name' });
  const timeEl = el('span', { class: 'wa-chat-time' });
  const previewEl = el('div', { class: 'wa-chat-preview' });
  const metaEl = el('div', { class: 'wa-chat-row-meta' });

  const body = el('div', { class: 'wa-chat-row-body' },
    el('div', { class: 'wa-chat-row-top' }, nameEl, timeEl),
    el('div', { class: 'wa-chat-row-bottom' }, previewEl, metaEl)
  );

  row.append(avatarSlot, body);
  row._refs = { avatarSlot, nameEl, timeEl, previewEl, metaEl, avatarSig: '', rowSig: '' };

  patchChatRowNode(row, chat, isTabStop);
  return row;
}

function patchChatRowNode(row, chat, isTabStop = false) {
  const refs = row._refs;
  if (!refs) return;

  row.tabIndex = isTabStop ? 0 : -1;

  const isActive = store.state.activeChatId === chat.chatId;
  const hasUnread = chat.unread > 0;
  const draft = store.state.drafts[chat.chatId] || '';
  const isMuted = Boolean(chat.mutedUntil && chat.mutedUntil > Date.now());
  const badge = getWaosChatBadge(chat);
  const rttBadge = getRttBadge(chat);
  const timeStr = formatChatListTime(chat.lastTimestamp);

  // W5: Signature-skip entire row if nothing visible changed!
  const rowSig = [
    isActive ? 1 : 0,
    chat.unread,
    chat.name,
    timeStr,
    chat.presence || '',
    draft,
    chat.lastMessage,
    chat.lastFromMe ? 1 : 0,
    chat.lastAck ?? '',
    chat.pinned ? 1 : 0,
    isMuted ? 1 : 0,
    chat.isFavorite ? 1 : 0,
    badge ? badge.kind : '',
    rttBadge ? `${rttBadge.level}:${rttBadge.text}` : '',
    chat.avatarUrl || '',
    (prod.assignments[chat.chatId] || []).join(','),
    prod.labels.length,
    (() => { const f = openFollowupForChat(chat.chatId); return f ? `${f.status}:${f.dueTs}` : ''; })()
  ].join('|');

  if (refs.rowSig === rowSig) return;
  refs.rowSig = rowSig;

  row.classList.toggle('is-active', isActive);
  row.classList.toggle('has-unread', hasUnread);
  if (isActive) row.setAttribute('aria-current', 'true');
  else row.removeAttribute('aria-current');

  const avatarSig = `${chat.avatarUrl || ''}|${chat.name}|${badge ? badge.kind : ''}`;
  if (refs.avatarSig !== avatarSig) {
    refs.avatarSig = avatarSig;
    refs.avatarSlot.replaceChildren(
      createAvatarNode({
        chatId: chat.chatId,
        name: chat.name,
        avatarUrl: chat.avatarUrl,
        waosKind: badge ? badge.kind : null
      })
    );
  }

  refs.nameEl.textContent = chat.name || chat.chatId;
  refs.timeEl.textContent = timeStr;

  refs.previewEl.classList.toggle('is-typing', Boolean(chat.presence === 'typing' || chat.presence === 'recording'));

  if (chat.presence === 'typing') {
    setChildren(refs.previewEl, el('span', { class: 'wa-chat-preview-text', text: 'escribiendo...' }));
  } else if (chat.presence === 'recording') {
    setChildren(refs.previewEl, el('span', { class: 'wa-chat-preview-text', text: 'grabando audio...' }));
  } else if (draft) {
    setChildren(
      refs.previewEl,
      el('span', { class: 'wa-chat-draft-tag', text: 'Borrador:' }),
      el('span', { class: 'wa-chat-preview-text', text: draft })
    );
  } else {
    const desc = describeMediaPreview(chat.lastMessage);
    setChildren(
      refs.previewEl,
      chat.lastFromMe ? createTickNode(chat.lastAck) : null,
      desc.icon ? svgIcon(desc.icon, 13) : null,
      el('span', { class: 'wa-chat-preview-text', text: desc.label || 'Sin mensajes recientes' })
    );
  }

  // Y4: chevron uses tabindex="-1" so keyboard users stay on roving row focus
  setChildren(
    refs.metaEl,
    rttBadge
      ? el('span', {
          class: 'waos-rtt-badge',
          dataset: { level: rttBadge.level },
          title: rttBadge.title || 'Actividad RTT',
          text: rttBadge.text
        })
      : null,
    badge ? el('span', { class: 'waos-row-chip', dataset: { kind: badge.kind }, text: badge.label }) : null,
    (() => {
      const f = openFollowupForChat(chat.chatId);
      if (!f) return null;
      return el('span', {
        class: f.status === 'due' ? 'wa-meta-icon waos-follow-icon is-due' : 'wa-meta-icon waos-follow-icon',
        title: f.status === 'due' ? 'Seguimiento vencido' : 'Recordatorio programado'
      }, svgIcon('bell', 14));
    })(),
    (() => {
      const ls = labelsForChat(chat.chatId);
      return ls.length ? el('span', { class: 'waos-row-labels', title: ls.map((l) => l.name).join(', ') }, ls.slice(0, 4).map((l) => labelChip(l, { small: true }))) : null;
    })(),
    chat.isFavorite ? el('span', { class: 'wa-meta-icon', title: 'Favorito' }, svgIcon('star-filled', 14)) : null,
    isMuted ? el('span', { class: 'wa-meta-icon', title: 'Silenciado' }, svgIcon('mute', 14)) : null,
    chat.pinned ? el('span', { class: 'wa-meta-icon', title: 'Fijado' }, svgIcon('pin', 14)) : null,
    hasUnread ? el('span', { class: 'wa-unread-badge', text: chat.unread > 99 ? '99+' : String(chat.unread) }) : null,
    el('button', {
      type: 'button',
      class: 'wa-chat-chevron',
      tabindex: '-1',
      dataset: { action: 'chat-context', chatId: chat.chatId },
      title: 'Opciones del chat',
      'aria-label': 'Opciones del chat'
    }, svgIcon('chevronDown', 15))
  );
}

/* ==========================================================================
   Estados (stealth: local seen rings only)
   ========================================================================== */
function statusThumb(group) {
  if (group.avatarUrl) return group.avatarUrl;
  const items = Array.isArray(group.items) ? group.items : [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.thumbBase64) return it.thumbBase64;
    if (it && it.mediaUrl && String(it.type) === 'image') return it.mediaUrl;
  }
  return null;
}

function describeLastStatus(group) {
  const items = Array.isArray(group.items) ? group.items : [];
  const last = items[items.length - 1];
  const count = items.length;
  const kind = String(last?.type || '').toLowerCase();
  const label = kind === 'video' ? 'Video' : (kind === 'image' ? 'Foto' : (kind === 'chat' || !kind ? 'Texto' : 'Estado'));
  const caption = String(last?.text || last?.caption || '').trim();
  return `${count} ${count === 1 ? 'estado' : 'estados'} · ${label}${caption ? `: ${caption}` : ''}`;
}

function statusLastTs(group) {
  const raw = Number(group.lastTimestamp || group.timestamp || 0);
  return raw && raw < 1e11 ? raw * 1000 : raw;
}

function buildStatusRow(group, seen, tabStop) {
  const uid = String(group.id || group.userId || '');
  const name = group.name || group.contactName || uid.split('@')[0];
  return el('div', {
    class: 'wa-chat-row',
    role: 'listitem',
    tabindex: tabStop ? '0' : '-1',
    'aria-label': `${name}: ${seen.unseen > 0 ? `${seen.unseen} sin ver` : 'visto'}`,
    dataset: {
      localAction: 'open-status',
      statusUser: uid,
      startIndex: seen.firstUnseenIndex >= 0 ? seen.firstUnseenIndex : 0
    }
  },
    el('div', { class: seen.unseen > 0 ? 'wa-status-ring is-unseen' : 'wa-status-ring is-seen' },
      createAvatarNode({ chatId: uid, name, avatarUrl: statusThumb(group), size: 'sm' })
    ),
    el('div', { class: 'wa-chat-row-body' },
      el('div', { class: 'wa-chat-row-top' },
        el('span', { class: 'wa-chat-name', text: name }),
        el('span', { class: 'wa-chat-time', text: formatChatListTime(statusLastTs(group)) })
      ),
      el('div', { class: 'wa-chat-row-bottom' },
        el('span', { class: 'wa-chat-preview-text', text: describeLastStatus(group) })
      )
    )
  );
}

function renderStatusesList() {
  if (!listEl) return;
  const statuses = (store.state.statuses || []).filter((g) => Array.isArray(g.items) && g.items.length > 0);
  if (statuses.length === 0) {
    setChildren(listEl, el('div', { class: 'wa-empty-list' },
      svgIcon('statuses', 30),
      el('span', { text: 'No hay estados recientes disponibles' }),
      el('span', { class: 'waos-muted-note', text: 'Los estados se ven en modo incógnito: WhatsApp no recibe confirmación de vista.' })
    ));
    return;
  }

  const withSeen = statuses.map((g) => ({ g, seen: getStatusGroupSeenState(g) }));
  const recent = withSeen.filter((x) => x.seen.unseen > 0);
  const viewed = withSeen.filter((x) => x.seen.unseen === 0);

  const nodes = [];
  let tabStopUsed = false;
  const pushRows = (arr) => {
    for (const x of arr) {
      nodes.push(buildStatusRow(x.g, x.seen, !tabStopUsed));
      tabStopUsed = true;
    }
  };
  if (recent.length > 0) {
    nodes.push(el('div', { class: 'wa-section-title', text: 'Recientes' }));
    pushRows(recent);
  }
  if (viewed.length > 0) {
    nodes.push(el('div', { class: 'wa-section-title', text: 'Vistos' }));
    pushRows(viewed);
  }
  nodes.push(el('div', { class: 'waos-muted-note wa-status-stealth-note' },
    svgIcon('eye', 13),
    el('span', { text: ' Modo incógnito: los estados vistos aquí no envían confirmación a WhatsApp.' })
  ));

  setChildren(listEl, nodes);
}

/* ==========================================================================
   Grupos (+ per-group Auto-Reply toggle, absorbs v1 tabs/groups.js)
   ========================================================================== */
async function toggleGroupAutoReply(groupId) {
  if (!groupId || groupToggleBusy.has(groupId)) return;
  const group = (store.state.groups || []).find((g) => g.id === groupId);
  if (!group) return;
  const next = !group.autoReply;
  groupToggleBusy.add(groupId);
  group.autoReply = next; // optimistic
  renderGroupsList();
  try {
    await toggleContactAutoReply(groupId, next);
    const chat = store.state.chats.get(store.resolveChatId(groupId));
    if (chat && chat.aiOwner !== 'worker') {
      chat.aiOwner = next ? 'engine' : 'manual';
      store.emit('chats', { chatId: chat.chatId });
    }
    toastFn(`Auto-respuesta ${next ? 'activada' : 'desactivada'} · ${group.name || 'grupo'}`);
  } catch (err) {
    group.autoReply = !next;
    toastFn(err.status === 409
      ? 'Este grupo está asignado a un worker de home; cambia el control a Manual primero'
      : `Error cambiando auto-respuesta: ${err.message}`, true);
  } finally {
    groupToggleBusy.delete(groupId);
    if (store.state.navTab === 'groups') renderGroupsList();
  }
}

function renderGroupsList() {
  if (!listEl) return;
  const q = normalizeSearchStr(store.state.searchQuery.trim());
  const groups = (store.state.groups || []).filter((g) => {
    if (!q) return true;
    return normalizeSearchStr(`${g.name || ''} ${g.id || ''}`).includes(q);
  });

  if (groups.length === 0) {
    setChildren(listEl, el('div', { class: 'wa-empty-list' },
      svgIcon('groups', 30),
      el('span', { text: q ? 'No hay grupos que coincidan' : 'No se encontraron grupos activos' })
    ));
    return;
  }

  const activeCount = groups.filter((g) => g.autoReply).length;
  const nodes = [
    el('div', { class: 'wa-section-title', text: `${groups.length} grupos · ${activeCount} con auto-respuesta` })
  ];

  const focusedGroupId = document.activeElement instanceof Element
    ? document.activeElement.closest?.('[data-group-id]')?.dataset.groupId || null
    : null;

  groups.forEach((g, idx) => {
    const busy = groupToggleBusy.has(g.id);
    const chat = store.state.chats.get(store.resolveChatId(g.id));
    const sw = el('button', {
      type: 'button',
      class: g.autoReply ? 'wa-switch is-on' : 'wa-switch',
      role: 'switch',
      'aria-checked': g.autoReply ? 'true' : 'false',
      'aria-label': `Auto-respuesta IA en ${g.name || 'grupo'}`,
      title: g.autoReply ? 'Auto-respuesta activa (clic para desactivar)' : 'Activar auto-respuesta IA',
      disabled: busy,
      dataset: { localAction: 'toggle-group-ai', groupId: g.id }
    });

    nodes.push(el('div', {
      class: store.state.activeChatId === g.id ? 'wa-chat-row is-active' : 'wa-chat-row',
      role: 'listitem',
      tabindex: idx === 0 ? '0' : '-1',
      dataset: { action: 'select-chat', chatId: g.id }
    },
      el('div', { class: 'wa-chat-avatar-slot' },
        createAvatarNode({ chatId: g.id, name: g.name, avatarUrl: chat?.avatarUrl || g.avatarUrl, waosKind: g.autoReply ? 'engine' : null })
      ),
      el('div', { class: 'wa-chat-row-body' },
        el('div', { class: 'wa-chat-row-top' },
          el('span', { class: 'wa-chat-name', text: g.name || g.id }),
          chat?.lastTimestamp ? el('span', { class: 'wa-chat-time', text: formatChatListTime(chat.lastTimestamp) }) : null
        ),
        el('div', { class: 'wa-chat-row-bottom' },
          el('span', {
            class: 'wa-chat-preview-text',
            text: g.participants ? `${g.participants} participantes` : 'Grupo de WhatsApp'
          }),
          el('div', { class: 'wa-chat-row-meta' },
            g.autoReply ? el('span', { class: 'waos-row-chip', dataset: { kind: 'engine' }, text: 'IA' }) : null,
            sw
          )
        )
      )
    ));
  });

  setChildren(listEl, nodes);
  if (focusedGroupId) {
    const again = listEl.querySelector(`[data-local-action="toggle-group-ai"][data-group-id="${CSS.escape(focusedGroupId)}"]`);
    if (again) again.focus();
  }
}

/* ==========================================================================
   WAOS Control Center (10 modules)
   ========================================================================== */
function renderAdminList() {
  if (!listEl) return;
  const active = store.state.activeAdminTab || 'ops';
  const nodes = [el('div', { class: 'wa-section-title', text: 'Módulos de control' })];
  ADMIN_MODULES.forEach((m) => {
    const isActive = m.id === active;
    nodes.push(el('div', {
      class: isActive ? 'wa-chat-row is-active' : 'wa-chat-row',
      role: 'listitem',
      tabindex: isActive ? '0' : '-1',
      'aria-current': isActive ? 'page' : null,
      dataset: { localAction: 'admin-tab', adminTab: m.id }
    },
      el('div', { class: 'wa-chat-avatar-slot' },
        el('div', { class: 'wa-avatar' },
          el('div', {
            class: 'wa-avatar-inner',
            style: { '--avatar-bg': 'var(--wa-accent-soft)', '--avatar-fg': 'var(--wa-accent)' }
          }, svgIcon(m.icon, 22))
        )
      ),
      el('div', { class: 'wa-chat-row-body' },
        el('div', { class: 'wa-chat-row-top' },
          el('span', { class: 'wa-chat-name', text: m.label })
        ),
        el('div', { class: 'wa-chat-row-bottom' },
          el('span', { class: 'wa-chat-preview-text', text: m.sub })
        )
      )
    ));
  });
  setChildren(listEl, nodes);
}
