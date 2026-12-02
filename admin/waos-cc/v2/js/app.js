/**
 * app.js — WAOS v2 Entrypoint, Theme Engine, Mobile Viewport/History & Event Dispatcher (M2).
 *
 * - 100% delegated data-action event handling (zero inline event attributes)
 * - W4: retry-msg action resends failed messages with original idempotencyKey
 * - W6: visualViewport height sync (--app-h) prevents iOS/Android keyboard covering composer
 * - W7: history.pushState/popstate + store.setActiveChat(null) on mobile-back
 * - X10: @media (hover:none) tap-to-reply bubble action reveal
 * - Y4: Enter/Space keyboard support on both chat rows and status rows
 */

import {
  fetchChatBlockStatus,
  fetchChatHistory,
  fetchGroups,
  fetchInitialChatsM1,
  fetchStatuses,
  fetchVoiceTranscriptions,
  hydrateAvatars,
  hydrateChatAvatar,
  syncChatStateFlag,
  syncDelta
} from './api.js';
import { el, setChildren, svgIcon } from './dom.js';
import { configurePttPlayer } from './media/ptt-player.js';
import { socket } from './socket.js';
import { store } from './store.js';
import {
  configureChatActions,
  getActiveChatMediaItems,
  handleChatAction,
  handleMessageContextMenu,
  initChatPane,
  jumpToMessage,
  scrollToBottom
} from './views/chat.js';
import { clearChatSearchInput, initChatList } from './views/chatlist.js';
import { initAdminRouter } from './views/admin/index.js';
import { initModals, openAnchoredMenu, openChatActionDialog, openDeleteDialog, openForwardModal, openMessageInfoModal } from './views/modals.js';
import { initStatusViewer } from './views/statuses.js';
import {
  closePopover,
  configureComposer,
  focusComposer,
  handleSendStickerFile,
  insertTextIntoComposer,
  retryFailedMessage,
  triggerAttachPicker
} from './views/composer.js';
import { initDrawer } from './views/drawer.js';
import { adjustLightboxZoom, closeLightbox, initLightbox, openLightbox, stepLightbox } from './views/lightbox.js';
import { initRail } from './views/rail.js';
import { initProductivity, scheduledForChat, setLabelFilter } from './productivity.js';
import {
  configureProductivityUi,
  openFollowupDialog,
  openLabelsDialog,
  openQuickRepliesManager,
  openScheduleDialog,
  openScheduledListDialog,
  openSummaryDialog,
  renderChatStrip
} from './views/productivity-ui.js';

const toastHost = document.getElementById('waToastHost');
const contextMenuEl = document.getElementById('waContextMenu');
const authOverlayEl = document.getElementById('waAuthOverlay');

let pushedMobileChatState = false;
let lastTappedBubble = null;

export function showToast(message, isError = false) {
  if (!toastHost || !message) return;
  const node = el('div', {
    class: isError ? 'wa-toast is-error' : 'wa-toast',
    text: String(message)
  });
  toastHost.appendChild(node);
  setTimeout(() => node.remove(), 3200);
}

function hideContextMenu() {
  if (contextMenuEl) {
    contextMenuEl.hidden = true;
    contextMenuEl.replaceChildren();
  }
}

function clearTappedBubble() {
  if (lastTappedBubble) {
    lastTappedBubble.classList.remove('is-tapped');
    lastTappedBubble = null;
  }
}

function openChatContextMenu(chatId, x, y) {
  if (!contextMenuEl) return;
  const chat = store.state.chats.get(chatId);
  if (!chat) return;

  const isMuted = Boolean(chat.mutedUntil && chat.mutedUntil > Date.now());
  const items = [
    { action: 'ctx-pin', icon: 'pin', label: chat.pinned ? 'Desfijar chat' : 'Fijar chat' },
    { action: 'ctx-mute', icon: 'mute', label: isMuted ? 'Activar notificaciones' : 'Silenciar notificaciones' },
    { action: 'ctx-unread', icon: 'chats', label: chat.unread > 0 ? 'Marcar como leído' : 'Marcar como no leído' },
    { action: 'ctx-favorite', icon: chat.isFavorite ? 'star-filled' : 'star', label: chat.isFavorite ? 'Quitar de favoritos' : 'Añadir a favoritos' },
    { action: 'ctx-archive', icon: 'archive', label: chat.archived ? 'Desarchivar chat' : 'Archivar chat' },
    { separator: true },
    { action: 'ctx-labels', icon: 'tag', label: 'Etiquetas…' },
    { action: 'ctx-followup', icon: 'bell', label: 'Recordarme…' },
    { action: 'ctx-schedule', icon: 'schedule-send', label: 'Programar mensaje…' },
    { separator: true },
    { action: 'ctx-clear', icon: 'clear-chat', label: 'Vaciar chat', danger: true },
    { action: 'ctx-delete', icon: 'trash', label: 'Eliminar chat', danger: true },
    chat.isGroup ? null : (chat.isBlocked
      ? { action: 'ctx-unblock', icon: 'block', label: 'Desbloquear' }
      : { action: 'ctx-block', icon: 'block', label: 'Bloquear', danger: true })
  ].filter(Boolean);

  setChildren(
    contextMenuEl,
    items.map((it) => (it.separator
      ? el('div', { class: 'wa-context-sep', role: 'separator' })
      : el('button', {
        type: 'button',
        role: 'menuitem',
        class: it.danger ? 'wa-context-item is-danger' : 'wa-context-item',
        dataset: { action: it.action, chatId }
      }, svgIcon(it.icon, 16), el('span', { text: it.label }))))
  );

  contextMenuEl.hidden = false;
  const maxX = window.innerWidth - 210;
  const maxY = window.innerHeight - 380;
  contextMenuEl.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  contextMenuEl.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
}

/** Chat header "⋯" menu: productivity tools for the open chat. */
function openChatToolsMenu(anchor, chatId) {
  const item = (icon, label, fn) => {
    const b = el('button', { type: 'button', class: 'wa-menu-item', role: 'menuitem' }, svgIcon(icon, 18), el('span', { text: label }));
    b.addEventListener('click', () => fn());
    return b;
  };
  const draft = String(store.state.drafts[chatId] || '').trim();
  const pending = scheduledForChat(chatId).length;
  openAnchoredMenu(anchor, [
    item('schedule-send', draft ? 'Programar este mensaje…' : 'Programar mensaje…', () => openScheduleDialog(chatId, {
      text: draft,
      onScheduled: () => { if (draft && store.state.activeChatId === chatId) insertTextIntoComposer('', { replace: true }); }
    })),
    pending ? item('clock', `Programados (${pending})`, () => openScheduledListDialog(chatId)) : null,
    item('bell', 'Recordarme…', () => openFollowupDialog(chatId)),
    item('summary', 'Resumir chat con IA', () => openSummaryDialog(chatId)),
    el('div', { class: 'wa-menu-sep', role: 'separator' }),
    item('tag', 'Etiquetas…', () => openLabelsDialog(chatId)),
    item('note', 'Nota y etiquetas del contacto', () => store.setDrawer(true, 'info')),
    item('bolt', 'Respuestas rápidas…', () => openQuickRepliesManager())
  ].filter(Boolean), { label: 'Herramientas del chat' });
}

function renderAuthOverlay() {
  if (!authOverlayEl) return;
  const show = Boolean(store.state.authRequired);
  authOverlayEl.hidden = !show;
  if (!show) {
    authOverlayEl.replaceChildren();
    return;
  }

  setChildren(
    authOverlayEl,
    el('div', { class: 'wa-auth-card' },
      svgIcon('lock', 34),
      el('h2', { class: 'waos-profile-name', text: 'Autenticación requerida' }),
      el('p', {
        class: 'waos-muted-note',
        text: 'Tu sesión de WAOS expiró o no has iniciado sesión. Inicia sesión para continuar.'
      }),
      el('a', { href: '/login', class: 'wa-btn-primary', text: 'Ir a Iniciar Sesión' })
    )
  );
}

function isMobileViewport() {
  return Boolean(window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
}

async function selectChat(chatId) {
  if (!chatId) return;
  const wasActive = Boolean(store.state.activeChatId);

  // W7: Push history state on mobile so browser/PWA back button returns to chat list instead of exiting!
  if (isMobileViewport() && !wasActive) {
    try {
      history.pushState({ waosChat: chatId }, '');
      pushedMobileChatState = true;
    } catch {}
  }

  store.setActiveChat(chatId);
  syncChatStateFlag(chatId, { read: true });
  hydrateChatAvatar(chatId);
  if (!String(chatId).endsWith('@g.us')) fetchChatBlockStatus(chatId).catch(() => {});

  store.state.loadingChatId = chatId;
  try {
    await fetchChatHistory(chatId, { limit: 60 });
  } catch (err) {
    if (err.status !== 401) showToast(`Error cargando historial: ${err.message}`, true);
  } finally {
    if (store.state.loadingChatId === chatId) store.state.loadingChatId = null;
  }
}

/** View-once media opens in the lightbox (single item, never added to the chat gallery). */
function openViewOnceMedia(msg, { url, kind } = {}) {
  if (!url) {
    showToast('Medio de una sola vista no disponible', true);
    return;
  }
  openLightbox([{ url, kind: kind || 'image', title: 'Ver una vez', sender: msg?.senderName || '' }], 0);
}

async function handleDelegatedClick(ev) {
  const target = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;

  if (!ev.target.closest?.('#waContextMenu')) hideContextMenu();
  if (!ev.target.closest?.('.wa-popover') && !ev.target.closest?.('.wa-composer-bar')) closePopover();

  // X10: Tap-to-reply / copy reveal on touch devices (@media (hover:none))
  if (!target && ev.target instanceof Element) {
    const isTouchOnly = window.matchMedia && window.matchMedia('(hover: none)').matches;
    const bubble = ev.target.closest('.wa-bubble');
    if (isTouchOnly && bubble) {
      if (lastTappedBubble && lastTappedBubble !== bubble) {
        lastTappedBubble.classList.remove('is-tapped');
      }
      const next = !bubble.classList.contains('is-tapped');
      bubble.classList.toggle('is-tapped', next);
      lastTappedBubble = next ? bubble : null;
      return;
    }
    clearTappedBubble();
    return;
  }

  if (!target) return;
  const action = target.dataset.action;

  // Message interactions (react/menu/forward/star/edit/delete/info/select/vault/bulk) live in chat.js
  if (handleChatAction(action, target, ev)) return;

  switch (action) {
    case 'nav-tab': {
      const tab = target.dataset.tab;
      if (!tab) break;
      store.setNavTab(tab);
      if (tab === 'statuses') fetchStatuses().catch(() => {});
      if (tab === 'groups') fetchGroups().catch(() => {});
      break;
    }

    case 'cycle-theme': {
      const order = ['dark', 'light', 'system'];
      const next = order[(order.indexOf(store.state.themeMode) + 1) % order.length];
      store.setThemeMode(next);
      const names = { dark: 'Tema Oscuro', light: 'Tema Claro', system: 'Tema del Sistema' };
      showToast(names[next]);
      break;
    }

    case 'set-filter':
      store.setChatFilter(target.dataset.filter || 'all');
      break;

    case 'toggle-archived-view':
      store.setShowArchived(!store.state.showArchived);
      break;

    case 'clear-chat-search':
      clearChatSearchInput();
      break;

    case 'refresh-sidebar':
      if (store.state.navTab === 'statuses') {
        fetchStatuses().then(() => showToast('Estados actualizados')).catch((e) => showToast(e.message, true));
      } else if (store.state.navTab === 'groups') {
        fetchGroups().then(() => showToast('Grupos actualizados')).catch((e) => showToast(e.message, true));
      } else {
        bootstrapData().then(() => showToast('Chats sincronizados')).catch((e) => showToast(e.message, true));
      }
      break;

    case 'select-chat': {
      const chatId = target.dataset.chatId;
      if (chatId) selectChat(chatId);
      break;
    }

    case 'chat-context': {
      ev.stopPropagation();
      const chatId = target.dataset.chatId;
      const rect = target.getBoundingClientRect();
      if (chatId) openChatContextMenu(chatId, rect.left - 160, rect.bottom + 4);
      break;
    }

    case 'ctx-pin':
    case 'ctx-mute':
    case 'ctx-unread':
    case 'ctx-favorite':
    case 'ctx-archive': {
      const chatId = target.dataset.chatId;
      const map = { 'ctx-pin': 'pinned', 'ctx-mute': 'muted', 'ctx-unread': 'unread', 'ctx-archive': 'archived', 'ctx-favorite': 'favorite' };
      const field = map[action];
      if (chatId && field) {
        const nextVal = store.toggleLocalChatFlag(chatId, field);
        syncChatStateFlag(chatId, { [field]: nextVal });
      }
      hideContextMenu();
      break;
    }

    case 'ctx-block':
    case 'ctx-unblock':
    case 'ctx-clear':
    case 'ctx-delete': {
      const chatId = target.dataset.chatId || store.state.activeChatId;
      hideContextMenu();
      if (chatId) openChatActionDialog(action.slice(4), chatId);
      break;
    }

    case 'ctx-labels':
    case 'ctx-followup':
    case 'ctx-schedule': {
      const chatId = target.dataset.chatId || store.state.activeChatId;
      hideContextMenu();
      if (!chatId) break;
      if (action === 'ctx-labels') openLabelsDialog(chatId);
      else if (action === 'ctx-followup') openFollowupDialog(chatId);
      else openScheduleDialog(chatId);
      break;
    }

    case 'set-label-filter':
      setLabelFilter(target.dataset.labelId || null);
      break;

    case 'chat-tools': {
      ev.stopPropagation();
      const chatId = target.dataset.chatId || store.state.activeChatId;
      if (chatId) openChatToolsMenu(target, chatId);
      break;
    }

    case 'mobile-back': {
      // W7: Clear activeChatId so incoming messages increment unread properly!
      store.setActiveChat(null);
      if (pushedMobileChatState) {
        pushedMobileChatState = false;
        try { history.back(); } catch {}
      }
      break;
    }

    case 'toggle-drawer-tab': {
      const tab = target.dataset.tab || 'ai';
      if (store.state.drawerOpen && store.state.drawerTab === tab) {
        store.setDrawer(false);
      } else {
        store.setDrawer(true, tab);
      }
      break;
    }

    case 'open-drawer-tab':
      store.setDrawer(true, target.dataset.tab || 'ai');
      break;

    case 'close-drawer':
      store.setDrawer(false);
      break;

    case 'scroll-bottom':
      scrollToBottom(true);
      break;

    case 'load-older': {
      const chatId = store.state.activeChatId;
      const beforeTs = target.dataset.beforeTs;
      if (chatId && beforeTs) {
        target.disabled = true;
        fetchChatHistory(chatId, { before: beforeTs, limit: 50 })
          .catch((e) => showToast(`Error cargando mensajes: ${e.message}`, true))
          .finally(() => { target.disabled = false; });
      }
      break;
    }

    case 'retry-msg': {
      ev.stopPropagation();
      const chatId = store.state.activeChatId;
      const msgKey = target.dataset.msgKey;
      if (chatId && msgKey) {
        retryFailedMessage(chatId, msgKey);
      }
      break;
    }

    case 'reply-msg': {
      ev.stopPropagation();
      clearTappedBubble();
      const chatId = store.state.activeChatId;
      const key = target.dataset.msgKey;
      const msg = store.getMessageByKey(chatId, key);
      if (msg) {
        store.setReplyTarget({
          chatId,
          id: msg.id,
          hexId: msg.hexId,
          author: msg.author,
          body: msg.body,
          fromMe: msg.fromMe
        });
        focusComposer();
      }
      break;
    }

    case 'copy-msg': {
      ev.stopPropagation();
      clearTappedBubble();
      const chatId = store.state.activeChatId;
      const key = target.dataset.msgKey;
      const msg = store.getMessageByKey(chatId, key);
      if (msg && navigator.clipboard) {
        navigator.clipboard.writeText(msg.body || '').then(() => showToast('Texto copiado')).catch(() => {});
      }
      break;
    }

    case 'jump-quote': {
      ev.stopPropagation();
      const chatId = store.state.activeChatId;
      const hex = target.dataset.quoteHex || '';
      const snippet = target.dataset.quoteBody || '';
      const ok = jumpToMessage({ hex, bodySnippet: snippet });
      if (!ok && hex && chatId) {
        await fetchChatHistory(chatId, { around: hex, limit: 50 }).catch(() => {});
        const okAfter = jumpToMessage({ hex, bodySnippet: snippet });
        if (!okAfter) showToast('Mensaje citado fuera del rango cargado');
      } else if (!ok) {
        showToast('Mensaje citado fuera del rango cargado');
      }
      break;
    }

    case 'clear-reply':
      store.setReplyTarget(null);
      break;

    case 'clear-attachment':
      store.setPendingAttachment(null);
      break;

    case 'pick-media':
      triggerAttachPicker('media');
      break;

    case 'pick-doc':
      triggerAttachPicker('doc');
      break;

    case 'open-sticker-tab':
      triggerAttachPicker('sticker');
      break;

    case 'insert-emoji':
      insertTextIntoComposer(target.dataset.emoji || '');
      break;

    case 'send-sticker':
      handleSendStickerFile(target.dataset.file || '');
      break;

    case 'open-lightbox': {
      ev.stopPropagation();
      const url = target.dataset.url;
      const kind = target.dataset.kind || 'image';
      const title = target.dataset.title || '';
      const gallery = getActiveChatMediaItems();
      const idx = gallery.findIndex((it) => it.url === url);
      if (idx >= 0) openLightbox(gallery, idx);
      else if (url) openLightbox([{ url, kind, title, sender: title }], 0);
      break;
    }

    case 'lightbox-close':
      closeLightbox();
      break;

    case 'lightbox-backdrop':
      if (ev.target === target) closeLightbox();
      break;

    case 'lightbox-prev':
      stepLightbox(-1);
      break;

    case 'lightbox-next':
      stepLightbox(1);
      break;

    case 'lightbox-zoom-in':
      adjustLightboxZoom(0.25);
      break;

    case 'lightbox-zoom-out':
      adjustLightboxZoom(-0.25);
      break;

    case 'ws-reconnect':
      socket.connect();
      break;

    default:
      break;
  }
}

async function bootstrapData() {
  const v1 = await syncDelta(0).catch((err) => {
    if (err.status === 401) throw err;
    return null;
  });

  if (v1 && v1.mode === 'v1') {
    if (Array.isArray(v1.chats)) store.ingestChatsBatch(v1.chats);
    if (typeof v1.seq === 'number') store.setWs({ seq: v1.seq, protocol: 'v1' });
  } else {
    await fetchInitialChatsM1();
  }
  fetchVoiceTranscriptions().catch(() => {});
  hydrateAvatars().catch(() => {});
}

function initTheme() {
  store.setThemeMode(store.state.themeMode);
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', () => {
      if (store.state.themeMode === 'system') store.setThemeMode('system');
    });
  }
}

/** W6: Keep .wa-shell fitted to iOS/Android visualViewport when software keyboard opens */
function initVisualViewportSync() {
  const vv = window.visualViewport;
  if (!vv) return;
  const syncHeight = () => {
    document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
  };
  syncHeight();
  vv.addEventListener('resize', syncHeight);
  vv.addEventListener('scroll', syncHeight);
}

/** W7: Mobile browser/PWA back navigation closes Lightbox -> Drawer -> Active Chat */
function initHistoryNavigation() {
  window.addEventListener('popstate', () => {
    pushedMobileChatState = false;
    if (store.state.lightbox.open) {
      closeLightbox();
      return;
    }
    if (store.state.drawerOpen) {
      store.setDrawer(false);
      return;
    }
    if (store.state.activeChatId && isMobileViewport()) {
      store.setActiveChat(null);
    }
  });
}

function boot() {
  initTheme();
  initVisualViewportSync();
  initHistoryNavigation();

  store.subscribe('auth', renderAuthOverlay);
  configureComposer({ onToast: showToast });
  configurePttPlayer({ onToast: showToast });

  const openChat = (chatId) => {
    if (!chatId) return;
    if (store.state.navTab !== 'chats') store.setNavTab('chats');
    selectChat(chatId);
  };

  initRail();
  initChatList({ onToast: showToast });
  initChatPane();
  initDrawer({ onToast: showToast, onOpenChat: openChat });
  initLightbox();
  initModals({ onToast: showToast, onOpenChat: openChat });
  initStatusViewer({ onToast: showToast, onOpenChat: openChat });
  configureChatActions({
    onToast: showToast,
    openForwardModal,
    openDeleteDialog,
    openMessageInfoModal,
    openViewOnce: openViewOnceMedia
  });
  // Control Center: mounts one admin module at a time into #waAdminPane (folds legacy ops/qr tabs)
  configureProductivityUi({ onToast: showToast, onOpenChat: openChat });
  initProductivity({ onToast: showToast });
  store.subscribe('prod', () => renderChatStrip());
  store.subscribe('activeChat', () => renderChatStrip());
  initAdminRouter({
    container: document.getElementById('waAdminPane'),
    onToast: showToast,
    onOpenChat: openChat
  });

  document.addEventListener('click', handleDelegatedClick);

  // Y4: Enter/Space on chat rows (status rows handle their own keys in chatlist.js)
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      hideContextMenu();
      closePopover();
      clearTappedBubble();
    }
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target instanceof Element) {
      const chatRow = ev.target.closest('.wa-chat-row[data-chat-id]');
      if (chatRow && ev.target === chatRow && chatRow.dataset.action === 'select-chat') {
        ev.preventDefault();
        selectChat(chatRow.dataset.chatId);
      }
    }
  });

  document.addEventListener('contextmenu', (ev) => {
    // Message bubbles get the WhatsApp message menu; chat rows get the chat menu
    if (handleMessageContextMenu(ev)) return;
    const row = ev.target instanceof Element ? ev.target.closest('.wa-chat-row[data-chat-id]') : null;
    if (!row) return;
    ev.preventDefault();
    openChatContextMenu(row.dataset.chatId, ev.clientX, ev.clientY);
  });

  bootstrapData().catch((err) => {
    if (err.status !== 401) showToast(`Error inicial: ${err.message}`, true);
  });
  socket.start();
}

boot();
