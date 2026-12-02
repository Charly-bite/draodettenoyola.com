/**
 * views/rail.js — WDS 2026 64px Navigation Rail (Desktop) & 4-Tab Bottom Bar (Mobile).
 *
 * Top group:    Chats (unread badge) · Estados (stealth unseen badge) · Grupos · ─ · WAOS Control Center
 * Bottom group: Tema · Conexión QR (live dot) · Perfil / Ajustes (popover trigger)
 *
 * - W5: Signature-skipped so unrelated chat/WS events never rebuild rail DOM.
 * - Tooltips use a single fixed `.wa-tooltip` node (no title-attr flicker, zero inline handlers).
 * - The profile button is self-handled (opens modals.openProfileSettingsPopover); every other
 *   button uses the existing delegated `data-action` contract (`nav-tab`, `cycle-theme`).
 * - Mobile (<=768px): CSS hides the divider + bottom group, leaving Chats / Estados / Grupos / WAOS.
 */

import { createAvatarNode, el, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';
import { openProfileSettingsPopover } from './modals.js';
import { getUnseenStatusCount } from './statuses.js';

let railEl = null;
let tooltipEl = null;
let lastRailSig = '';

/** navTab values that light up the WAOS Control Center button */
const ADMIN_NAV_TABS = new Set(['admin', 'ops']);

export function initRail() {
  railEl = document.getElementById('waRail');
  if (!railEl) return;

  const rerender = () => renderRail();
  for (const slice of ['nav', 'chats', 'theme', 'gateway', 'ws', 'ops', 'statuses', 'statusesSeen', 'adminTab']) {
    store.subscribe(slice, rerender);
  }

  railEl.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-rail-local="profile"]') : null;
    if (!btn) return;
    ev.stopPropagation();
    hideTooltip();
    openProfileSettingsPopover(btn);
  });

  // Fixed tooltips (desktop hover / keyboard focus only)
  railEl.addEventListener('mouseover', (ev) => showTooltipFor(ev.target));
  railEl.addEventListener('focusin', (ev) => showTooltipFor(ev.target));
  railEl.addEventListener('mouseout', (ev) => {
    const from = ev.target instanceof Element ? ev.target.closest('[data-tooltip]') : null;
    const to = ev.relatedTarget instanceof Element ? ev.relatedTarget.closest('[data-tooltip]') : null;
    if (from && from !== to) hideTooltip();
  });
  railEl.addEventListener('focusout', hideTooltip);
  window.addEventListener('scroll', hideTooltip, true);

  renderRail();
}

function isDesktopPointer() {
  if (!window.matchMedia) return true;
  return !window.matchMedia('(max-width: 768px)').matches && window.matchMedia('(hover: hover)').matches;
}

function showTooltipFor(target) {
  const btn = target instanceof Element ? target.closest('[data-tooltip]') : null;
  if (!btn || !railEl || !railEl.contains(btn) || !isDesktopPointer()) return;
  if (!tooltipEl) {
    tooltipEl = el('div', { class: 'wa-tooltip', role: 'tooltip', hidden: true });
    document.body.appendChild(tooltipEl);
  }
  tooltipEl.textContent = btn.dataset.tooltip || '';
  tooltipEl.hidden = false;
  const r = btn.getBoundingClientRect();
  const tipH = tooltipEl.offsetHeight || 28;
  tooltipEl.style.left = `${Math.round(r.right + 10)}px`;
  tooltipEl.style.top = `${Math.round(r.top + (r.height - tipH) / 2)}px`;
}

function hideTooltip() {
  if (tooltipEl) tooltipEl.hidden = true;
}

function getAdminDotClass(state) {
  const mux = state.ops.muxTelemetry;
  if (mux && Array.isArray(mux.workers) && mux.workers.some((w) => w.breaker)) {
    return 'wa-rail-dot is-warn';
  }
  if (state.ws.status === 'offline') return 'wa-rail-dot is-error';
  if (state.ws.status === 'reconnecting') return 'wa-rail-dot is-warn';
  return null; // healthy: no dot noise on the Control Center button
}

function getQrDotClass(state) {
  if (state.gateway.connected) return 'wa-rail-dot';
  if (['initializing', 'authenticated', 'refreshing', 'restarting'].includes(state.gateway.connectionStatus)) {
    return 'wa-rail-dot is-warn';
  }
  return 'wa-rail-dot is-error';
}

function getThemeInfo(state) {
  const resolved = state.resolvedTheme || (state.themeMode === 'light' ? 'light' : 'dark');
  const modeLabel = state.themeMode === 'system' ? 'Sistema' : (state.themeMode === 'light' ? 'Claro' : 'Oscuro');
  return {
    icon: resolved === 'light' ? 'sun' : 'moon',
    title: `Tema: ${modeLabel} (clic para cambiar)`
  };
}

function getAccountInfo(state) {
  const acc = state.gateway.account;
  if (!acc) return { id: 'me', name: 'Mi cuenta', avatarUrl: null };
  if (typeof acc === 'string') return { id: acc, name: acc.split('@')[0], avatarUrl: null };
  const id = String(acc.wid?._serialized || acc.wid || acc.id || acc.phone || acc.number || 'me');
  const name = String(acc.pushname || acc.name || acc.label || id.split('@')[0] || 'Mi cuenta');
  return { id, name, avatarUrl: acc.avatarUrl || acc.profilePicUrl || null };
}

function formatBadge(n) {
  if (!n || n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}

export function renderRail() {
  if (!railEl) return;
  const s = store.state;
  const unreadText = formatBadge(store.getTotalUnread());
  let unseenStatuses = 0;
  try {
    unseenStatuses = getUnseenStatusCount();
  } catch {
    unseenStatuses = 0;
  }
  const unseenText = formatBadge(unseenStatuses);
  const adminDot = getAdminDotClass(s);
  const qrDot = getQrDotClass(s);
  const themeInfo = getThemeInfo(s);
  const account = getAccountInfo(s);
  const adminActive = ADMIN_NAV_TABS.has(s.navTab);
  const qrActive = s.navTab === 'qr';

  // W5: Skip rebuild completely if visible rail state is unchanged!
  const sig = [
    s.navTab, unreadText, unseenText, s.themeMode, s.resolvedTheme, adminDot || '', qrDot,
    s.gateway.connected ? 1 : 0, account.id, account.name, account.avatarUrl || ''
  ].join('|');
  if (sig === lastRailSig) return;
  lastRailSig = sig;

  const navBtn = ({ tab, icon, activeIcon = null, label, active, badge = null, dotClass = null }) =>
    el('button', {
      type: 'button',
      class: active ? 'wa-rail-btn is-active' : 'wa-rail-btn',
      dataset: { action: 'nav-tab', tab, tooltip: label },
      'aria-label': badge ? `${label} (${badge})` : label,
      'aria-current': active ? 'page' : null
    },
      svgIcon(active && activeIcon ? activeIcon : icon, 22),
      badge ? el('span', { class: 'wa-rail-badge', text: badge }) : null,
      dotClass ? el('span', { class: dotClass }) : null
    );

  const topGroup = el('div', { class: 'wa-rail-group' },
    navBtn({
      tab: 'chats',
      icon: 'chats',
      activeIcon: 'chats-filled',
      label: 'Chats',
      active: s.navTab === 'chats',
      badge: unreadText || null
    }),
    navBtn({
      tab: 'statuses',
      icon: 'statuses',
      label: 'Estados',
      active: s.navTab === 'statuses',
      badge: unseenText || null
    }),
    navBtn({
      tab: 'groups',
      icon: 'groups',
      label: 'Grupos',
      active: s.navTab === 'groups'
    }),
    el('div', { class: 'wa-rail-divider', role: 'separator' }),
    navBtn({
      tab: 'admin',
      icon: 'admin',
      label: 'WAOS Control Center',
      active: adminActive,
      dotClass: adminDot
    })
  );

  const bottomGroup = el('div', { class: 'wa-rail-group wa-rail-group--bottom' },
    el('button', {
      type: 'button',
      class: 'wa-rail-btn',
      dataset: { action: 'cycle-theme', tooltip: themeInfo.title },
      'aria-label': themeInfo.title
    }, svgIcon(themeInfo.icon, 20)),
    navBtn({
      tab: 'qr',
      icon: 'qr',
      label: s.gateway.connected ? 'Conexión QR · WhatsApp conectado' : 'Conexión QR · Vincular WhatsApp',
      active: qrActive,
      dotClass: qrDot
    }),
    el('button', {
      type: 'button',
      class: 'wa-rail-btn',
      dataset: { railLocal: 'profile', tooltip: 'Perfil y ajustes' },
      'aria-label': 'Perfil y ajustes',
      'aria-haspopup': 'menu'
    },
      el('span', { class: 'wa-rail-self' },
        createAvatarNode({ chatId: account.id, name: account.name, avatarUrl: account.avatarUrl, size: 'sm' })
      )
    )
  );

  setChildren(railEl, topGroup, bottomGroup);
}
