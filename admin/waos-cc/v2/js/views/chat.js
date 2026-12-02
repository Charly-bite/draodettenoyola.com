/**
 * views/chat.js — Main 1:1 / Group WhatsApp Chat Pane (WDS 2026).
 *
 * - W5: Signature-skip renderHeader() (zero avatar <img> churn on unrelated updates!)
 * - X4: Capture-phase image load + ResizeObserver bottom pin
 * - X8: Rich media gallery items (sender + formatted time + caption) for Lightbox
 * - X9: Icon-only WAOS sparkle pill when manual (shows label only when AI/Worker/Breaker active)
 * - Y4: Semantic <button> for header contact info
 * - Sec 5 Parity: "N mensajes no leídos" divider + WP-3 before= older-messages loader
 * - WDS 2026: album grouping, @mention names (groupInfoCache), quick-react bar, message context
 *   menu, reaction chips/details, non-destructive delete + vault reveal, multi-select + bulk bar.
 *
 * Strict CSP: zero inline handlers. Message interactions are data-action attributes that app.js
 * forwards to handleChatAction(action, target, ev); right-click goes through
 * handleMessageContextMenu(ev). Modal-level UI (forward / delete / info / emoji picker) is injected
 * via configureChatActions() so this module never hard-depends on modals.js.
 */

import {
  createAvatarNode,
  el,
  formatAuthorDisplay,
  formatChatListTime,
  formatDatePill,
  formatTime,
  getDateKey,
  patchList,
  setChildren,
  splitMediaTokens,
  svgIcon
} from '../dom.js';
import { fetchGroupInfo, reactToMessage, starMessage, deleteMessage } from '../api.js';
import { store } from '../store.js';
import {
  canEditMessage,
  createAlbumRow,
  createBubbleRow,
  createDatePillRow,
  createReactBar,
  createUnreadDividerRow,
  getMessageMedia,
  getOwnReaction,
  groupReactions,
  isAlbumCandidate,
  patchBubbleAckOnly,
  updateAlbumRow,
  updateBubbleRow
} from './bubble.js';
import { attachFileToComposer, enterEditMode, focusComposer, mountComposer } from './composer.js';
import { mountChatStrip } from './productivity-ui.js';

let paneEl = null;
let headerEl = null;
let messagesScrollEl = null;
let scrollBottomBtn = null;
let scrollBottomBadge = null;
let dropOverlayEl = null;
let composerHostEl = null;
let blockedBarEl = null;
let multiSelectBarEl = null;

let renderedChatId = null;
let lastHeaderSig = '';
let isNearBottom = true;
let unseenCount = 0;
let lastRenderedMsgCount = 0;
let scrollResizeObserver = null;
let openReactBarEl = null;

/** Injected UI hooks (Task 5 modals / Task 4 emoji picker / app toast). All optional. */
const hooks = {
  onToast: null,
  openForwardModal: null, // (msgOrMsgs) => void
  openDeleteDialog: null, // (msgOrMsgs) => void
  openMessageInfoModal: null, // (msg) => void
  openEmojiPicker: null, // ({ anchorEl, onPick(emoji) }) => void
  openViewOnce: null // (msg, { url, kind }) => void
};

const EXTRA_REACTIONS = ['🔥', '🎉', '👏', '😍', '🤣', '😅', '😡', '😱', '🤔', '🙌', '💯', '✅', '❌', '👀', '🥲', '😎', '🤝', '💪'];

export function configureChatActions(nextHooks = {}) {
  for (const k of Object.keys(hooks)) {
    if (typeof nextHooks[k] === 'function') hooks[k] = nextHooks[k];
  }
}

function toast(message, isError = false) {
  if (hooks.onToast) hooks.onToast(message, isError);
}

function describeActionError(err) {
  if (err?.status === 409) return 'El mensaje ya no está disponible en WhatsApp Web';
  if (err?.status === 403) return 'Solo puedes editar tus propios mensajes';
  return err?.message || 'No se pudo completar la acción';
}

export function initChatPane() {
  paneEl = document.getElementById('waChatPane');
  if (!paneEl) return;

  store.subscribe('activeChat', () => {
    onActiveChatChanged();
    renderBlockedBar();
  });
  store.subscribe('messages', (_, detail) => {
    if (detail?.chatId === store.state.activeChatId) renderMessagesIncremental();
  });
  store.subscribe('message:ack', (_, detail) => {
    if (!detail || detail.chatId !== store.state.activeChatId || !messagesScrollEl) return;
    const targetRow = messagesScrollEl.querySelector(`.wa-msg-row[data-key="${CSS.escape(detail.key)}"]`);
    if (targetRow) {
      const msg = store.getMessageByKey(detail.chatId, detail.key);
      patchBubbleAckOnly(targetRow, detail.ack, detail.key, msg?.errorText || '');
    } else {
      renderMessagesIncremental(); // ack of the last photo inside an album row
    }
  });
  store.subscribe('presence', (_, detail) => {
    if (detail?.chatId === store.state.activeChatId) renderHeader();
  });
  store.subscribe('chats', (_, detail) => {
    if (!detail?.chatId || detail.chatId === store.state.activeChatId) {
      renderHeader();
      renderBlockedBar();
    }
  });
  store.subscribe('drawer', () => renderHeader());
  store.subscribe('nav', () => {
    if (paneEl) {
      paneEl.hidden = store.state.navTab === 'ops' || store.state.navTab === 'qr' || store.state.navTab === 'admin';
    }
  });
  store.subscribe('selection', () => {
    renderMultiSelectBar();
    renderMessagesIncremental();
  });
  store.subscribe('groupInfo', (_, detail) => {
    if (detail?.chatId === store.state.activeChatId) {
      renderHeader();
      renderMessagesIncremental();
    }
  });

  // Close the floating quick-react bar on any outside click; Esc cancels selection / menus
  document.addEventListener('click', (ev) => {
    if (openReactBarEl && !(ev.target instanceof Element && ev.target.closest('.wa-react-bar, .wa-quick-react'))) {
      closeReactBar();
    }
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Delete') {
      handleDeleteKey(ev);
      return;
    }
    if (ev.key !== 'Escape') return;
    if (openReactBarEl) {
      closeReactBar();
      return;
    }
    if (store.isSelecting()) store.clearSelection();
  });

  renderWelcomeScreen();
}

/** Supr: delete the selection, else the message under the pointer (never while typing). */
function handleDeleteKey(ev) {
  const t = ev.target;
  if (t instanceof Element && t.closest('input, textarea, select, [contenteditable="true"], .wa-modal, [role="dialog"]')) return;
  if (!store.state.activeChatId || typeof hooks.openDeleteDialog !== 'function') return;
  if (store.isSelecting()) {
    const selected = store.getSelectedMessages();
    if (selected.length > 0) {
      ev.preventDefault();
      hooks.openDeleteDialog(selected);
    }
    return;
  }
  const row = messagesScrollEl ? messagesScrollEl.querySelector('.wa-msg-row[data-key]:hover') : null;
  if (!row) return;
  const keys = String(row.dataset.msgKeys || row.dataset.key).split(',');
  const msg = store.getMessageByKey(store.state.activeChatId, keys[keys.length - 1]);
  if (msg && msg.deletedScope !== 'everyone') {
    ev.preventDefault();
    hooks.openDeleteDialog(msg);
  }
}

function disconnectObservers() {
  if (scrollResizeObserver) {
    try { scrollResizeObserver.disconnect(); } catch {}
    scrollResizeObserver = null;
  }
}

function renderWelcomeScreen() {
  disconnectObservers();
  renderedChatId = null;
  lastHeaderSig = '';
  headerEl = null;
  messagesScrollEl = null;
  scrollBottomBtn = null;
  composerHostEl = null;
  multiSelectBarEl = null;
  openReactBarEl = null;

  setChildren(
    paneEl,
    el('div', { class: 'wa-welcome' },
      el('div', { class: 'wa-welcome-badge' }, svgIcon('chats', 36)),
      el('h2', { class: 'wa-welcome-title', text: 'WhatsApp Web · WAOS' }),
      el('p', {
        class: 'wa-welcome-sub',
        text: 'Selecciona una conversación a la izquierda para chatear, revisar sugerencias del Co-Pilot IA o supervisar los workers en tiempo real.'
      }),
      el('div', { class: 'wa-welcome-foot' },
        svgIcon('lock', 14),
        el('span', { text: 'Sesión local cifrada · Cero CDNs externos · WAOS v2' })
      )
    )
  );
}

function onActiveChatChanged() {
  const chatId = store.state.activeChatId;
  if (!chatId) {
    renderWelcomeScreen();
    return;
  }

  if (renderedChatId !== chatId) {
    renderedChatId = chatId;
    lastHeaderSig = '';
    isNearBottom = true;
    unseenCount = 0;
    lastRenderedMsgCount = 0;
    buildChatShell();
    const chat = store.state.chats.get(chatId);
    if (chat?.isGroup || chatId.endsWith('@g.us')) {
      fetchGroupInfo(chatId).catch(() => {});
    }
  }
  renderHeader();
  renderMessagesIncremental({ forceBottom: true });
  renderMultiSelectBar();
}

function buildChatShell() {
  disconnectObservers();
  openReactBarEl = null;

  headerEl = el('header', { class: 'wa-chat-header' });
  messagesScrollEl = el('div', { class: 'wa-messages-scroll', role: 'log', 'aria-live': 'polite' });
  scrollBottomBadge = el('span', { class: 'wa-scroll-bottom-badge', hidden: true });
  scrollBottomBtn = el('button', {
    type: 'button',
    class: 'wa-scroll-bottom-btn',
    dataset: { action: 'scroll-bottom' },
    title: 'Ir al último mensaje',
    'aria-label': 'Ir al último mensaje',
    hidden: true
  }, svgIcon('chevronDown', 20), scrollBottomBadge);

  dropOverlayEl = el('div', { class: 'wa-drop-overlay', hidden: true },
    svgIcon('paperclip', 32),
    el('span', { text: 'Suelta aquí para adjuntar al chat' })
  );

  const canvasWrap = el('div', { class: 'wa-messages-wrap' },
    messagesScrollEl,
    scrollBottomBtn,
    dropOverlayEl
  );

  composerHostEl = el('div', { class: 'wa-composer-wrap' });
  blockedBarEl = el('div', { class: 'wa-blocked-bar', role: 'status', hidden: true });
  multiSelectBarEl = el('div', { class: 'wa-multiselect-bar', role: 'toolbar', 'aria-label': 'Mensajes seleccionados', hidden: true });

  messagesScrollEl.addEventListener('scroll', () => {
    const gap = messagesScrollEl.scrollHeight - messagesScrollEl.scrollTop - messagesScrollEl.clientHeight;
    isNearBottom = gap < 90;
    if (isNearBottom) {
      unseenCount = 0;
      scrollBottomBtn.hidden = true;
      scrollBottomBadge.hidden = true;
    } else {
      scrollBottomBtn.hidden = false;
    }
  });

  // Multi-select: while selecting, a click anywhere on a row toggles it (capture phase so the
  // row's inner actions — lightbox, quote jump, links — never fire in selection mode).
  messagesScrollEl.addEventListener('click', (ev) => {
    if (!store.isSelecting() || !(ev.target instanceof Element)) return;
    const row = ev.target.closest('.wa-msg-row[data-msg-keys]');
    if (!row) return;
    ev.preventDefault();
    ev.stopPropagation();
    toggleRowSelection(row);
  }, true);

  // X4: Keep bottom pinned when async images/media finish loading or pane resizes
  messagesScrollEl.addEventListener('load', () => {
    if (isNearBottom && messagesScrollEl) {
      messagesScrollEl.scrollTop = messagesScrollEl.scrollHeight;
    }
  }, true);

  if (typeof ResizeObserver !== 'undefined') {
    scrollResizeObserver = new ResizeObserver(() => {
      if (isNearBottom && messagesScrollEl) {
        messagesScrollEl.scrollTop = messagesScrollEl.scrollHeight;
      }
    });
    scrollResizeObserver.observe(messagesScrollEl);
  }

  // Drag & Drop media attachment (multi-file → composer media preview)
  let dragDepth = 0;
  canvasWrap.addEventListener('dragenter', (ev) => {
    if (!ev.dataTransfer || !Array.from(ev.dataTransfer.types).includes('Files')) return;
    ev.preventDefault();
    dragDepth++;
    dropOverlayEl.hidden = false;
  });
  canvasWrap.addEventListener('dragover', (ev) => {
    if (dropOverlayEl.hidden) return;
    ev.preventDefault();
  });
  canvasWrap.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlayEl.hidden = true;
  });
  canvasWrap.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    dropOverlayEl.hidden = true;
    const files = ev.dataTransfer?.files;
    if (files && files.length > 0) attachFileToComposer(files);
  });

  const prodStripEl = el('div', { class: 'waos-chat-strip', role: 'status', hidden: true });
  setChildren(paneEl, headerEl, prodStripEl, canvasWrap, composerHostEl, blockedBarEl, multiSelectBarEl);
  mountComposer(composerHostEl);
  mountChatStrip(prodStripEl);
  renderBlockedBar();
}

/** WhatsApp-style footer for blocked contacts: replaces the composer until unblocked. */
function renderBlockedBar() {
  if (!blockedBarEl || !composerHostEl) return;
  const chat = store.state.activeChatId ? store.state.chats.get(store.state.activeChatId) : null;
  const blocked = Boolean(chat && chat.isBlocked && !chat.isGroup);
  const selecting = store.isSelecting();
  blockedBarEl.hidden = !blocked || selecting;
  composerHostEl.hidden = blocked || selecting;
  if (!blocked) {
    blockedBarEl.replaceChildren();
    delete blockedBarEl.dataset.chatId;
    return;
  }
  if (blockedBarEl.dataset.chatId === chat.chatId) return;
  blockedBarEl.dataset.chatId = chat.chatId;
  setChildren(blockedBarEl,
    el('span', { text: `Bloqueaste a ${chat.name || chat.chatId.split('@')[0]}.` }),
    el('button', {
      type: 'button',
      class: 'wa-blocked-unblock',
      dataset: { action: 'ctx-unblock', chatId: chat.chatId }
    }, el('span', { text: 'Toca para desbloquear' }))
  );
}

function renderHeader() {
  if (!headerEl || !store.state.activeChatId) return;
  const chat = store.state.chats.get(store.state.activeChatId);
  if (!chat) return;

  const groupInfo = chat.isGroup ? store.state.groupInfoCache.get(chat.chatId) : null;
  let subtitle = chat.isGroup
    ? (groupInfo && groupInfo.participants.length > 0
        ? groupInfo.participants.slice(0, 6).map((p) => p.name || p.phone || String(p.id || '').split('@')[0]).join(', ') +
          (groupInfo.participants.length > 6 ? `, +${groupInfo.participants.length - 6}` : '')
        : (chat.participants ? `${chat.participants} participantes` : 'Grupo de WhatsApp'))
    : chat.chatId.replace(/@(c\.us|lid)$/, '');
  let isPresence = false;

  if (chat.presence === 'typing') {
    subtitle = 'escribiendo...';
    isPresence = true;
  } else if (chat.presence === 'recording') {
    subtitle = 'grabando audio...';
    isPresence = true;
  } else if (chat.presence === 'online') {
    subtitle = 'en línea';
    isPresence = true;
  }

  // X9: Icon-only WAOS sparkle pill when manual; show label ONLY when AI/Worker/Breaker active
  const isManualClean = chat.aiOwner === 'manual' && !chat.breaker;
  const pillLabel = chat.breaker
    ? 'Breaker'
    : chat.aiOwner === 'worker'
      ? 'Worker'
      : chat.aiOwner === 'engine'
        ? 'Co-Pilot'
        : '';

  const searchActive = store.state.drawerOpen && store.state.drawerTab === 'search';

  // W5: Skip rebuild when nothing visible in header changed!
  const sig = `${chat.chatId}|${chat.name}|${chat.avatarUrl || ''}|${subtitle}|${isPresence ? 1 : 0}|${chat.aiOwner}|${chat.breaker ? 1 : 0}|${searchActive ? 1 : 0}`;
  if (sig === lastHeaderSig) return;
  lastHeaderSig = sig;

  setChildren(
    headerEl,
    el('button', {
      type: 'button',
      class: 'wa-icon-btn wa-mobile-back',
      dataset: { action: 'mobile-back' },
      'aria-label': 'Volver a chats'
    }, svgIcon('chevronLeft', 22)),
    createAvatarNode({
      chatId: chat.chatId,
      name: chat.name,
      avatarUrl: chat.avatarUrl,
      size: 'sm'
    }),
    // Y4: Semantic <button> for header contact info
    el('button', {
      type: 'button',
      class: 'wa-chat-header-info',
      dataset: { action: 'open-drawer-tab', tab: 'info' },
      title: 'Ver información del contacto'
    },
      el('span', { class: 'wa-chat-header-name', text: chat.name || chat.chatId }),
      el('span', {
        class: isPresence ? 'wa-chat-header-sub is-presence' : 'wa-chat-header-sub',
        text: subtitle
      })
    ),
    el('div', { class: 'wa-chat-header-actions' },
      el('button', {
        type: 'button',
        class: searchActive ? 'wa-icon-btn is-active' : 'wa-icon-btn',
        dataset: { action: 'toggle-drawer-tab', tab: 'search' },
        title: 'Buscar en la conversación',
        'aria-label': 'Buscar en la conversación'
      }, svgIcon('search', 19)),
      el('button', {
        type: 'button',
        class: 'wa-icon-btn',
        dataset: { action: 'chat-tools', chatId: chat.chatId },
        title: 'Programar, recordatorio, resumen, etiquetas',
        'aria-label': 'Herramientas del chat',
        'aria-haspopup': 'menu'
      }, svgIcon('menu', 19)),
      el('button', {
        type: 'button',
        class: isManualClean ? 'waos-sparkle-pill is-icon-only' : 'waos-sparkle-pill',
        dataset: {
          action: 'toggle-drawer-tab',
          tab: 'ai',
          owner: chat.aiOwner,
          breaker: chat.breaker ? 'true' : 'false'
        },
        title: 'Abrir panel WAOS IA / Worker / Control',
        'aria-label': pillLabel ? `WAOS ${pillLabel}` : 'Abrir panel WAOS'
      },
        svgIcon('sparkle', 15),
        pillLabel ? el('span', { text: pillLabel }) : null
      )
    )
  );
}

const ALBUM_GAP_MS = 2 * 60 * 1000;

function buildRenderEntries(chatId, messages) {
  const entries = [];
  if (store.state.hasOlderByChat.get(chatId) && messages.length > 0) {
    entries.push({ _kind: 'load-older', key: '__load_older__', beforeTs: messages[0].ts });
  }

  const unreadDiv = store.state.unreadDivider && store.state.unreadDivider.chatId === chatId
    ? store.state.unreadDivider
    : null;

  let prevDate = '';
  let prevSenderKey = '';
  let prevTs = 0;

  for (const msg of messages) {
    const dk = getDateKey(msg.ts);
    if (dk !== prevDate) {
      entries.push({ _kind: 'date', key: `date:${dk}`, dateKey: dk, label: formatDatePill(msg.ts) });
      prevDate = dk;
      prevSenderKey = '';
    }
    if (unreadDiv && unreadDiv.count > 0 && unreadDiv.anchorKey === msg.key) {
      entries.push({ _kind: 'unread', key: '__unread_divider__', count: unreadDiv.count });
      prevSenderKey = '';
    }
    const senderKey = msg.fromMe ? '__me__' : (msg.authorId || msg.author || '__them__');
    const isFirstInGroup = senderKey !== prevSenderKey || (msg.ts - prevTs > 5 * 60 * 1000);

    // Album grouping: consecutive captionless photos/videos from the same sender
    const last = entries[entries.length - 1];
    if (
      !isFirstInGroup &&
      isAlbumCandidate(msg) &&
      last &&
      (last._kind === 'album' || (last._kind === 'msg' && isAlbumCandidate(last.msg))) &&
      msg.ts - prevTs <= ALBUM_GAP_MS
    ) {
      if (last._kind === 'msg') {
        entries[entries.length - 1] = {
          _kind: 'album',
          key: `album:${last.msg.key}`,
          msgs: [last.msg, msg],
          isFirstInGroup: last.isFirstInGroup
        };
      } else {
        last.msgs.push(msg);
      }
    } else {
      entries.push({ _kind: 'msg', key: msg.key, msg, isFirstInGroup });
    }
    prevSenderKey = senderKey;
    prevTs = msg.ts;
  }
  return entries;
}

/** Own sender ids used to flag "my" reactions. */
export function getSelfIds() {
  const acc = store.state.gateway.account || {};
  const ids = ['me'];
  if (acc.wid) ids.push(String(acc.wid));
  if (acc.number) ids.push(`${acc.number}@c.us`);
  return ids;
}

function buildBubbleOpts(chatId) {
  const chat = store.state.chats.get(chatId);
  const isGroupChat = Boolean(chat?.isGroup || chatId.endsWith('@g.us'));
  const info = isGroupChat ? store.state.groupInfoCache.get(chatId) : null;
  return {
    isGroupChat,
    chatId,
    chatAvatarUrl: chat?.avatarUrl || null,
    selfIds: getSelfIds(),
    mentionResolver: (digits) => store.resolveMentionName(digits, chatId),
    mentionSig: `${info?.fetchedAt || 0}`,
    selecting: store.isSelecting()
  };
}

export function renderMessagesIncremental({ forceBottom = false } = {}) {
  if (!messagesScrollEl || !store.state.activeChatId) return;
  const chatId = store.state.activeChatId;
  const messages = store.getMessages(chatId);

  const prevCount = lastRenderedMsgCount;
  const wasNearBottom = isNearBottom || forceBottom;
  const entries = buildRenderEntries(chatId, messages);

  if (entries.length === 0) {
    lastRenderedMsgCount = 0;
    setChildren(messagesScrollEl, el('div', { class: 'wa-empty-list' },
      el('span', { text: store.state.loadingChatId === chatId ? 'Cargando mensajes...' : 'Sin mensajes todavía' })
    ));
    return;
  }

  const bubbleOpts = buildBubbleOpts(chatId);
  const selectedKeys = store.state.selectedMsgKeys;
  const revealed = store.state.revealedDeletedKeys;
  messagesScrollEl.classList.toggle('is-selecting', bubbleOpts.selecting);

  const msgOpts = (entry) => ({
    ...bubbleOpts,
    isFirstInGroup: entry.isFirstInGroup,
    revealed: revealed.has(entry.msg.key),
    selected: selectedKeys.has(entry.msg.key)
  });
  const albumOpts = (entry) => ({ ...bubbleOpts, isFirstInGroup: entry.isFirstInGroup, selectedKeys });

  patchList(
    messagesScrollEl,
    entries,
    (entry) => entry.key,
    (entry) => {
      if (entry._kind === 'load-older') {
        return el('div', { class: 'wa-load-older-row', dataset: { key: '__load_older__' } },
          el('button', {
            type: 'button',
            class: 'wa-load-older-btn',
            dataset: { action: 'load-older', beforeTs: String(entry.beforeTs) },
            text: 'Cargar mensajes anteriores'
          })
        );
      }
      if (entry._kind === 'date') return createDatePillRow(entry.dateKey, entry.label);
      if (entry._kind === 'unread') return createUnreadDividerRow(entry.count);
      if (entry._kind === 'album') return createAlbumRow(entry.msgs, albumOpts(entry));
      return createBubbleRow(entry.msg, msgOpts(entry));
    },
    (node, entry) => {
      if (entry._kind === 'load-older') {
        const btn = node.querySelector('button');
        if (btn) btn.dataset.beforeTs = String(entry.beforeTs);
        return node;
      }
      if (entry._kind === 'album') return updateAlbumRow(node, entry.msgs, albumOpts(entry));
      if (entry._kind === 'msg') return updateBubbleRow(node, entry.msg, msgOpts(entry));
      return node;
    }
  );

  lastRenderedMsgCount = messages.length;
  if (wasNearBottom) {
    scrollToBottom(false);
  } else if (messages.length > prevCount && prevCount > 0) {
    unseenCount += (messages.length - prevCount);
    scrollBottomBtn.hidden = false;
    scrollBottomBadge.hidden = false;
    scrollBottomBadge.textContent = String(unseenCount);
  }
}

export function scrollToBottom(smooth = true) {
  if (!messagesScrollEl) return;
  messagesScrollEl.scrollTo({
    top: messagesScrollEl.scrollHeight,
    behavior: smooth ? 'smooth' : 'auto'
  });
  isNearBottom = true;
  unseenCount = 0;
  if (scrollBottomBtn) scrollBottomBtn.hidden = true;
  if (scrollBottomBadge) scrollBottomBadge.hidden = true;
}

/** Smooth jump-to-message with full-row tint flash (X5) */
export function jumpToMessage({ key = '', hex = '', bodySnippet = '' } = {}) {
  if (!messagesScrollEl) return false;
  let target = null;

  if (key) {
    target = messagesScrollEl.querySelector(`.wa-msg-row[data-key="${CSS.escape(key)}"]`);
  }
  if (!target && hex) {
    target = messagesScrollEl.querySelector(`.wa-msg-row[data-hex="${CSS.escape(hex)}"]`);
  }
  if (!target && key) {
    for (const row of messagesScrollEl.querySelectorAll('.wa-msg-row[data-album]')) {
      if (String(row.dataset.msgKeys || '').split(',').includes(key)) {
        target = row;
        break;
      }
    }
  }
  if (!target && bodySnippet) {
    const needle = bodySnippet.trim().toLowerCase().slice(0, 48);
    if (needle) {
      for (const row of messagesScrollEl.querySelectorAll('.wa-msg-row')) {
        const textNode = row.querySelector('.wa-bubble-text');
        if (textNode && textNode.textContent.toLowerCase().includes(needle)) {
          target = row;
          break;
        }
      }
    }
  }

  if (!target) return false;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('is-flash');
  void target.offsetWidth;
  target.classList.add('is-flash');
  return true;
}

/** X8: Collect rich media items (sender, timestamp, caption) for Lightbox carousel */
export function getActiveChatMediaItems() {
  const chatId = store.state.activeChatId;
  if (!chatId) return [];
  const chat = store.state.chats.get(chatId);
  const items = [];
  for (const msg of store.getMessages(chatId)) {
    if (msg.isDeleted || msg.isViewOnce) continue;
    const { media, text } = getMessageMedia(msg);
    const allMedia = [...media];
    for (const m of allMedia) {
      if (m.mime.startsWith('image/') || m.mime.startsWith('video/') || m.filename.endsWith('.webp')) {
        items.push({
          url: m.url,
          kind: m.mime.startsWith('video/') ? 'video' : 'image',
          title: m.filename,
          sender: formatAuthorDisplay(msg.author || chat?.name, msg.fromMe),
          timeLabel: `${formatChatListTime(msg.ts)} ${formatTime(msg.ts)}`.trim(),
          caption: text || ''
        });
      }
    }
  }
  return items;
}

/* ==========================================================================
   WDS 2026 message interactions
   ========================================================================== */
function getMsgFromTarget(target) {
  const chatId = store.state.activeChatId;
  const key = target?.dataset?.msgKey || target?.closest?.('.wa-msg-row')?.dataset?.key || '';
  if (!chatId || !key) return null;
  return store.getMessageByKey(chatId, key);
}

function getContextMenuEl() {
  return document.getElementById('waContextMenu');
}

export function closeMessageContextMenu() {
  const menu = getContextMenuEl();
  if (menu && menu.dataset.owner === 'msg') {
    menu.hidden = true;
    menu.replaceChildren();
    delete menu.dataset.owner;
  }
}

function showMenuAt(items, anchorRect) {
  const menu = getContextMenuEl();
  if (!menu) return null;
  setChildren(menu, items);
  menu.dataset.owner = 'msg';
  menu.hidden = false;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const x = Number(anchorRect?.left ?? anchorRect?.x ?? 0);
  const y = Number(anchorRect?.bottom ?? anchorRect?.y ?? 0);
  const estH = Math.min(items.length * 42 + 20, vh - 16);
  menu.style.left = `${Math.max(8, Math.min(x, vw - 228))}px`;
  menu.style.top = `${Math.max(8, Math.min(y + 4, vh - estH - 8))}px`;
  return menu;
}

function menuItem(action, icon, label, dataset = {}, danger = false) {
  return el('button', {
    type: 'button',
    role: 'menuitem',
    class: danger ? 'wa-context-item is-danger' : 'wa-context-item',
    dataset: { action, ...dataset }
  }, icon ? svgIcon(icon, 16) : null, el('span', { text: label }));
}

/**
 * Message context menu (chevron ⌄ / right-click): Responder, Reaccionar, Reenviar, Destacar,
 * Copiar, Editar (own text < 15 min), Eliminar, Info, Seleccionar. Rendered into #waContextMenu.
 */
export function openMessageContextMenu(msg, anchorRect) {
  if (!msg) return;
  closeReactBar();
  const k = { msgKey: msg.key };
  const { text, media } = getMessageMedia(msg);
  const items = [];
  if (msg.deletedScope === 'everyone') {
    const revealed = store.state.revealedDeletedKeys.has(msg.key);
    items.push(menuItem('toggle-vault-reveal', revealed ? 'lock' : 'eye', revealed ? 'Ocultar original' : 'Ver original', k));
    items.push(menuItem('msg-info', 'info', 'Info', k));
    items.push(menuItem('msg-select', 'check-box', 'Seleccionar', k));
    items.push(menuItem('msg-delete', 'trash', 'Eliminar', k, true));
  } else {
    items.push(menuItem('msg-menu-reply', 'reply', 'Responder', k));
    items.push(menuItem('msg-quick-react', 'react', 'Reaccionar', k));
    items.push(menuItem('msg-forward', 'forward', 'Reenviar', k));
    items.push(menuItem('msg-star', 'star', msg.starred ? 'Quitar destacado' : 'Destacar', k));
    if (text) items.push(menuItem('msg-menu-copy', 'copy', 'Copiar', k));
    if (media.length > 0 && !msg.isViewOnce) items.push(menuItem('msg-download', 'download', 'Descargar', k));
    if (canEditMessage(msg)) items.push(menuItem('msg-edit', 'edit', 'Editar', k));
    items.push(menuItem('msg-info', 'info', 'Info', k));
    items.push(menuItem('msg-select', 'check-box', 'Seleccionar', k));
    items.push(menuItem('msg-delete', 'trash', 'Eliminar', k, true));
  }
  showMenuAt(items, anchorRect);
}

/** contextmenu (right-click) handler for message rows. Returns true when handled. */
export function handleMessageContextMenu(ev) {
  if (!(ev.target instanceof Element) || store.isSelecting()) return false;
  const row = ev.target.closest('.wa-messages-scroll .wa-msg-row[data-key]');
  if (!row) return false;
  // Let the native menu work on links / media / selected text
  if (ev.target.closest('a, video') || String(window.getSelection?.() || '')) return false;
  const keys = String(row.dataset.msgKeys || row.dataset.key).split(',');
  const msg = store.getMessageByKey(store.state.activeChatId, keys[keys.length - 1]);
  if (!msg) return false;
  ev.preventDefault();
  openMessageContextMenu(msg, { left: ev.clientX, bottom: ev.clientY });
  return true;
}

function closeReactBar() {
  if (openReactBarEl) {
    openReactBarEl.remove();
    openReactBarEl = null;
  }
}

/** Show the 👍 ❤️ 😂 😮 😢 🙏 + bar over the bubble of msg. */
export function openQuickReactBar(msg) {
  closeReactBar();
  if (!messagesScrollEl || !msg || msg.isDeleted) return;
  let row = messagesScrollEl.querySelector(`.wa-msg-row[data-key="${CSS.escape(msg.key)}"]`);
  if (!row) {
    for (const r of messagesScrollEl.querySelectorAll('.wa-msg-row[data-album]')) {
      if (String(r.dataset.msgKeys || '').split(',').includes(msg.key)) { row = r; break; }
    }
  }
  const bubble = row?.querySelector('.wa-bubble');
  if (!bubble) return;
  openReactBarEl = createReactBar(msg, getSelfIds());
  bubble.appendChild(openReactBarEl);
}

async function sendReaction(msg, emoji) {
  closeReactBar();
  closeMessageContextMenu();
  if (!msg?.hexId || msg.hexId.startsWith('opt_')) {
    toast('Espera a que el mensaje se envíe para reaccionar', true);
    return;
  }
  const own = getOwnReaction(msg, getSelfIds());
  const next = own === emoji ? '' : emoji; // same emoji toggles it off
  try {
    await reactToMessage(store.state.activeChatId, msg.hexId, next);
  } catch (err) {
    toast(describeActionError(err), true);
  }
}

function openMoreReactions(msg, anchorEl) {
  closeReactBar();
  if (hooks.openEmojiPicker) {
    hooks.openEmojiPicker({ anchorEl, onPick: (emoji) => sendReaction(msg, emoji) });
    return;
  }
  const rect = anchorEl?.getBoundingClientRect?.() || { left: 0, bottom: 0 };
  showMenuAt([
    el('div', { class: 'wa-menu-label', text: 'Reaccionar' }),
    el('div', { class: 'wa-react-grid', style: { display: 'grid', 'grid-template-columns': 'repeat(6, 1fr)', gap: '2px' } },
      EXTRA_REACTIONS.map((emoji) => el('button', {
        type: 'button',
        class: 'wa-react-bar-btn',
        dataset: { action: 'msg-react', msgKey: msg.key, emoji },
        text: emoji
      }))
    )
  ], rect);
}

/** Reactor list for one emoji (own entry clickable to remove). */
function openReactionDetails(msg, emoji, anchorEl) {
  const selfIds = getSelfIds();
  const group = groupReactions(msg.reactions, selfIds).find((g) => g.emoji === emoji);
  if (!group) return;
  const rect = anchorEl?.getBoundingClientRect?.() || { left: 0, bottom: 0 };
  const items = [el('div', { class: 'wa-menu-label', text: `${emoji} ${group.count}` })];
  for (const senderId of group.senders) {
    const mine = selfIds.includes(String(senderId));
    const name = mine ? 'Tú' : (store.resolveMentionName(senderId) || String(senderId).split('@')[0]);
    items.push(mine
      ? menuItem('msg-react', null, `${name} · clic para quitar`, { msgKey: msg.key, emoji })
      : el('div', { class: 'wa-context-item', role: 'menuitem' }, el('span', { text: emoji }), el('span', { text: name })));
  }
  showMenuAt(items, rect);
}

function selectMessageKeys(keys, forceState = null) {
  const set = store.state.selectedMsgKeys;
  const allSelected = keys.every((k) => set.has(k));
  const want = forceState === null ? !allSelected : forceState;
  for (const k of keys) {
    if (set.has(k) !== want) store.toggleSelectMessage(k);
  }
}

function toggleRowSelection(row) {
  const keys = String(row.dataset.msgKeys || row.dataset.key || '').split(',').filter(Boolean);
  if (keys.length) selectMessageKeys(keys);
}

function openDeleteFallback(msgs, anchorRect) {
  const list = Array.isArray(msgs) ? msgs : [msgs];
  const canEveryone = list.length > 0 && list.every((m) => m.fromMe && !m.isDeleted && m.hexId && !m.hexId.startsWith('opt_'));
  const label = list.length === 1 ? '¿Eliminar mensaje?' : `¿Eliminar ${list.length} mensajes?`;
  showMenuAt([
    el('div', { class: 'wa-menu-label', text: label }),
    menuItem('msg-delete-confirm', 'trash', 'Eliminar para mí', { scope: 'me' }, true),
    canEveryone ? menuItem('msg-delete-confirm', 'trash', 'Eliminar para todos', { scope: 'everyone' }, true) : null,
    el('div', { class: 'wa-menu-label', text: 'WAOS conserva el original en el vault local.' }),
    menuItem('msg-menu-close', 'close', 'Cancelar')
  ].filter(Boolean), anchorRect);
  pendingDelete = list;
}

let pendingDelete = null;

/** Delete messages sequentially (non-destructive server-side). Exported for modals.js. */
export async function performDeleteMessages(msgs, everyone = false) {
  const chatId = store.state.activeChatId;
  const list = (Array.isArray(msgs) ? msgs : [msgs]).filter((m) => m && m.hexId && !m.hexId.startsWith('opt_'));
  let failed = 0;
  for (const m of list) {
    try {
      await deleteMessage(m.chatId || chatId, m.hexId, everyone);
    } catch (err) {
      failed++;
      if (list.length === 1) toast(describeActionError(err), true);
    }
  }
  if (failed && list.length > 1) toast(`${failed} de ${list.length} mensajes no se pudieron eliminar`, true);
  else if (!failed && list.length > 0) toast(list.length === 1 ? 'Mensaje eliminado' : `${list.length} mensajes eliminados`);
  return { total: list.length, failed };
}

async function toggleStar(msgs) {
  const chatId = store.state.activeChatId;
  const list = (Array.isArray(msgs) ? msgs : [msgs]).filter((m) => m && m.hexId && !m.hexId.startsWith('opt_') && !m.isDeleted);
  if (list.length === 0) return;
  const target = !list.every((m) => m.starred);
  let localOnly = false;
  for (const m of list) {
    try {
      const res = await starMessage(m.chatId || chatId, m.hexId, target);
      if (res?.localOnly) localOnly = true;
    } catch (err) {
      toast(describeActionError(err), true);
      return;
    }
  }
  toast(`${target ? 'Destacado' : 'Destacado eliminado'}${localOnly ? ' (solo en WAOS)' : ''}`);
}

function describeMessageInfo(msg) {
  const ackLabel = msg.ack >= 3 ? 'Leído' : msg.ack === 2 ? 'Entregado' : msg.ack === 1 ? 'Enviado' : msg.ack === -1 ? 'Error' : 'Pendiente';
  const parts = [`${formatChatListTime(msg.ts)} ${formatTime(msg.ts)}`.trim()];
  if (msg.fromMe) parts.push(ackLabel);
  if (msg.editedTs) parts.push(`editado ${formatTime(msg.editedTs)}`);
  if (msg.deletedScope) parts.push(`eliminado (${msg.deletedScope === 'me' ? 'para mí' : 'para todos'})`);
  return parts.join(' · ');
}

/**
 * Multi-select bottom bar (Reenviar / Destacar / Eliminar / Cancelar). Shown instead of the
 * composer while store.selectedMsgKeys is non-empty. Returns the bar element (or null).
 */
export function renderMultiSelectBar() {
  if (!multiSelectBarEl) return null;
  const count = store.state.activeChatId ? store.getSelectedMessages().length : 0;
  const selecting = store.isSelecting();
  multiSelectBarEl.hidden = !selecting;
  renderBlockedBar();
  if (messagesScrollEl) messagesScrollEl.classList.toggle('is-selecting', selecting);
  if (!selecting) {
    multiSelectBarEl.replaceChildren();
    return multiSelectBarEl;
  }
  const selected = store.getSelectedMessages();
  const allStarred = selected.length > 0 && selected.every((m) => m.starred);
  const btn = (action, icon, label, danger = false) => el('button', {
    type: 'button',
    class: danger ? 'wa-icon-btn is-danger' : 'wa-icon-btn',
    dataset: { action },
    title: label,
    'aria-label': label,
    disabled: count === 0 && action !== 'msg-bulk-cancel'
  }, svgIcon(icon, 20));
  setChildren(
    multiSelectBarEl,
    btn('msg-bulk-cancel', 'close', 'Cancelar selección'),
    el('span', { class: 'wa-multiselect-count', text: count === 1 ? '1 seleccionado' : `${count} seleccionados` }),
    btn('msg-bulk-star', 'star', allStarred ? 'Quitar destacado' : 'Destacar'),
    btn('msg-bulk-forward', 'forward', 'Reenviar'),
    btn('msg-bulk-delete', 'trash', 'Eliminar', true)
  );
  return multiSelectBarEl;
}

/** data-action names handled by handleChatAction (for app.js wiring). */
export const CHAT_ACTIONS = Object.freeze([
  'msg-menu', 'msg-menu-reply', 'msg-menu-copy', 'msg-menu-close',
  'msg-quick-react', 'msg-react', 'msg-react-more', 'reaction-chip',
  'msg-forward', 'msg-star', 'msg-edit', 'msg-delete', 'msg-delete-confirm', 'msg-info', 'msg-select',
  'toggle-vault-reveal', 'open-view-once',
  'msg-bulk-cancel', 'msg-bulk-star', 'msg-bulk-forward', 'msg-bulk-delete'
]);

/**
 * Delegated dispatcher for message interactions. app.js calls this from its click delegation:
 *   if (handleChatAction(action, target, ev)) return;
 * Returns true when the action belongs to the chat pane (work continues asynchronously).
 */
export function handleChatAction(action, target, ev = null) {
  if (!CHAT_ACTIONS.includes(action)) return false;
  ev?.stopPropagation?.();
  const chatId = store.state.activeChatId;
  const msg = getMsgFromTarget(target);
  const rect = target?.getBoundingClientRect?.() || null;

  switch (action) {
    case 'msg-menu':
      if (msg) openMessageContextMenu(msg, rect);
      break;

    case 'msg-menu-close':
      closeMessageContextMenu();
      pendingDelete = null;
      break;

    case 'msg-menu-reply':
      closeMessageContextMenu();
      if (msg && !msg.isDeleted) {
        store.setReplyTarget({ chatId, id: msg.id, hexId: msg.hexId, author: msg.author, body: msg.body, fromMe: msg.fromMe });
        focusComposer();
      }
      break;

    case 'msg-download': {
      closeMessageContextMenu();
      const items = msg ? getMessageMedia(msg).media : [];
      for (const item of items) {
        const a = el('a', { href: item.url, download: item.filename || 'media' });
        a.hidden = true;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      if (items.length > 0) toast(items.length > 1 ? `Descargando ${items.length} archivos` : 'Descargando…');
      break;
    }

    case 'msg-menu-copy': {
      closeMessageContextMenu();
      const text = msg ? getMessageMedia(msg).text : '';
      if (text && navigator.clipboard) {
        navigator.clipboard.writeText(text).then(() => toast('Texto copiado')).catch(() => {});
      }
      break;
    }

    case 'msg-quick-react':
      closeMessageContextMenu();
      if (msg) {
        if (openReactBarEl && openReactBarEl.parentNode?.closest?.('.wa-msg-row')?.contains(target)) closeReactBar();
        else openQuickReactBar(msg);
      }
      break;

    case 'msg-react':
      if (msg && target.dataset.emoji) sendReaction(msg, target.dataset.emoji);
      break;

    case 'msg-react-more':
      if (msg) openMoreReactions(msg, target);
      break;

    case 'reaction-chip':
      if (!msg) break;
      if (target.dataset.mine === '1' && groupReactions(msg.reactions, getSelfIds()).find((g) => g.emoji === target.dataset.emoji)?.count === 1) {
        sendReaction(msg, target.dataset.emoji); // only my reaction → toggle off
      } else {
        openReactionDetails(msg, target.dataset.emoji, target);
      }
      break;

    case 'msg-forward':
      closeMessageContextMenu();
      if (!msg) break;
      if (hooks.openForwardModal) hooks.openForwardModal(msg);
      else toast('Reenviar: módulo de reenvío no disponible', true);
      break;

    case 'msg-star':
      closeMessageContextMenu();
      if (msg) toggleStar(msg);
      break;

    case 'msg-edit':
      closeMessageContextMenu();
      if (msg && canEditMessage(msg)) {
        store.setEditingMessage({ chatId, hexId: msg.hexId, body: getMessageMedia(msg).text });
        try { enterEditMode({ chatId, hexId: msg.hexId, body: getMessageMedia(msg).text }); } catch {}
      } else if (msg) {
        toast('Solo puedes editar tus mensajes de texto durante 15 minutos', true);
      }
      break;

    case 'msg-delete':
      closeMessageContextMenu();
      if (!msg) break;
      if (hooks.openDeleteDialog) hooks.openDeleteDialog(msg);
      else openDeleteFallback(msg, rect);
      break;

    case 'msg-delete-confirm': {
      const list = pendingDelete;
      pendingDelete = null;
      closeMessageContextMenu();
      if (list && list.length > 0) {
        performDeleteMessages(list, target.dataset.scope === 'everyone').then(() => {
          if (store.isSelecting()) store.clearSelection();
        });
      }
      break;
    }

    case 'msg-info':
      closeMessageContextMenu();
      if (!msg) break;
      if (hooks.openMessageInfoModal) hooks.openMessageInfoModal(msg);
      else toast(describeMessageInfo(msg));
      break;

    case 'msg-select':
      closeMessageContextMenu();
      closeReactBar();
      if (msg) {
        const row = target.closest?.('.wa-msg-row[data-msg-keys]');
        const keys = row ? String(row.dataset.msgKeys).split(',') : [msg.key];
        selectMessageKeys(keys, true);
      }
      break;

    case 'toggle-vault-reveal':
      closeMessageContextMenu();
      if (msg && msg.deletedScope === 'everyone') store.toggleRevealDeleted(msg.key);
      break;

    case 'open-view-once':
      if (!msg) break;
      if (hooks.openViewOnce) hooks.openViewOnce(msg, { url: target.dataset.url, kind: target.dataset.kind });
      break; // without a hook app.js may treat it like open-lightbox (dataset has url + kind)

    case 'msg-bulk-cancel':
      store.clearSelection();
      break;

    case 'msg-bulk-star':
      toggleStar(store.getSelectedMessages()).then(() => store.clearSelection());
      break;

    case 'msg-bulk-forward': {
      const list = store.getSelectedMessages().filter((m) => !m.isDeleted);
      if (list.length === 0) break;
      if (hooks.openForwardModal) hooks.openForwardModal(list);
      else toast('Reenviar: módulo de reenvío no disponible', true);
      break;
    }

    case 'msg-bulk-delete': {
      const list = store.getSelectedMessages();
      if (list.length === 0) break;
      if (hooks.openDeleteDialog) hooks.openDeleteDialog(list);
      else openDeleteFallback(list, rect);
      break;
    }

    default:
      return false;
  }
  return true;
}
