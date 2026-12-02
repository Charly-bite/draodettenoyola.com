/**
 * views/modals.js — WDS 2026 Modals & Popovers (New Chat, Forward, Delete, Message Info, Profile).
 *
 * - Single active modal + single active popover; Esc / backdrop click / closeActiveModal() close them.
 * - Pure DOM builders (dom.js `el`) — zero innerHTML, zero inline handlers (strict CSP).
 * - Forward: max 5 target chats (backend limit). Delete: "Para mí" / "Para todos" (non-destructive:
 *   the original body is kept in the WAOS vault). Profile popover: Master Auto-Reply,
 *   Passive/Active IA, APK download, /classic fallback, Logout (dashboard session only —
 *   never touches the WhatsApp session).
 */

import {
  clearChatMessages,
  deleteChatEverywhere,
  deleteMessage,
  forwardMessage,
  setChatBlocked,
  logoutSession,
  resolvePhoneChat,
  setIaMode,
  setMasterAutoReply
} from '../api.js';
import {
  createAvatarNode,
  createTickNode,
  el,
  formatChatListTime,
  normalizeSearchStr,
  setChildren,
  svgIcon
} from '../dom.js';
import { store } from '../store.js';

const FORWARD_MAX = 5;

let hostEl = null;
let toastFn = () => {};
let openChatFn = null;

let activeModal = null; // { backdrop, onClose, restoreFocusEl }
let activePopover = null; // { node, anchor, onClose }

/* ==========================================================================
   Init & Host
   ========================================================================== */
export function initModals({ onToast, onOpenChat } = {}) {
  if (onToast) toastFn = onToast;
  if (onOpenChat) openChatFn = onOpenChat;
  ensureHost();

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (activePopover) {
      ev.preventDefault();
      closePopoverInternal();
      return;
    }
    if (activeModal) {
      ev.preventDefault();
      ev.stopPropagation();
      closeActiveModal();
    }
  }, true);

  document.addEventListener('pointerdown', (ev) => {
    if (!activePopover) return;
    const t = ev.target;
    if (!(t instanceof Node)) return;
    if (activePopover.node.contains(t)) return;
    if (activePopover.anchor && activePopover.anchor.contains(t)) return;
    closePopoverInternal();
  }, true);

  window.addEventListener('resize', () => closePopoverInternal());
}

function ensureHost() {
  if (hostEl && hostEl.isConnected) return hostEl;
  hostEl = document.getElementById('waModalHost');
  if (!hostEl) {
    hostEl = el('div', { id: 'waModalHost' });
    document.body.appendChild(hostEl);
  }
  return hostEl;
}

function openChat(chatId) {
  if (!chatId) return;
  if (openChatFn) openChatFn(chatId);
  else store.setActiveChat(chatId);
}

/* ==========================================================================
   Generic Modal Shell
   ========================================================================== */
function openModalShell({ title, wide = false, body, footer = null, onClose = null, labelledBy = 'waModalTitle' }) {
  closeActiveModal();
  closePopoverInternal();
  ensureHost();

  const closeBtn = el('button', {
    type: 'button',
    class: 'wa-icon-btn',
    'aria-label': 'Cerrar'
  }, svgIcon('close', 20));
  closeBtn.addEventListener('click', () => closeActiveModal());

  const modal = el('div', {
    class: wide ? 'wa-modal wa-modal--wide' : 'wa-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': labelledBy
  },
    el('div', { class: 'wa-modal-header' },
      el('h2', { class: 'wa-modal-title', id: labelledBy, text: title }),
      closeBtn
    ),
    el('div', { class: 'wa-modal-body' }, body),
    footer ? el('div', { class: 'wa-modal-footer' }, footer) : null
  );

  const backdrop = el('div', { class: 'wa-modal-backdrop' }, modal);
  backdrop.addEventListener('pointerdown', (ev) => {
    if (ev.target === backdrop) backdrop.dataset.downOnBackdrop = '1';
  });
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop && backdrop.dataset.downOnBackdrop === '1') closeActiveModal();
    delete backdrop.dataset.downOnBackdrop;
  });
  // Keep clicks inside modals away from the global delegated dispatcher's side effects
  modal.addEventListener('click', (ev) => ev.stopPropagation());

  // Simple focus trap
  modal.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    const focusables = Array.from(modal.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea, select, a[href], [tabindex="0"]'))
      .filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  });

  hostEl.appendChild(backdrop);
  activeModal = {
    backdrop,
    onClose,
    restoreFocusEl: document.activeElement instanceof HTMLElement ? document.activeElement : null
  };
  return { modal, backdrop, closeBtn };
}

/** Generic modal (title/body/footer) for feature modules that build their own content. */
export function openCustomModal({ title, body, footer = null, wide = false, onClose = null }) {
  return openModalShell({ title, body, footer, wide, onClose });
}

export function closeActiveModal() {
  closePopoverInternal();
  if (!activeModal) return;
  const { backdrop, onClose, restoreFocusEl } = activeModal;
  activeModal = null;
  backdrop.remove();
  if (typeof onClose === 'function') {
    try { onClose(); } catch {}
  }
  if (restoreFocusEl && restoreFocusEl.isConnected) {
    try { restoreFocusEl.focus(); } catch {}
  }
}

export function isModalOpen() {
  return Boolean(activeModal || activePopover);
}

function focusSoon(node) {
  requestAnimationFrame(() => {
    try { node.focus(); } catch {}
  });
}

/* ==========================================================================
   Shared helpers
   ========================================================================== */
function toMsgArray(msgOrMsgs) {
  const arr = Array.isArray(msgOrMsgs) ? msgOrMsgs : (msgOrMsgs ? [msgOrMsgs] : []);
  return arr.filter((m) => m && (m.hexId || m.id));
}

function msgChatId(msg) {
  return store.resolveChatId(msg.chatId || store.state.activeChatId || '');
}

function msgHexId(msg) {
  return String(msg.hexId || msg.id || '');
}

function sortedChats({ includeGroups = true, includeArchived = false } = {}) {
  return Array.from(store.state.chats.values())
    .filter((c) => c && c.chatId && (includeGroups || !c.isGroup) && (includeArchived || !c.archived))
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.lastTimestamp || 0) - (a.lastTimestamp || 0);
    });
}

function chatMatches(chat, q) {
  if (!q) return true;
  return normalizeSearchStr(`${chat.name || ''} ${chat.chatId || ''}`).includes(q);
}

function searchField(placeholder, ariaLabel) {
  const input = el('input', {
    type: 'search',
    class: 'wa-search-input',
    placeholder,
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': ariaLabel
  });
  const box = el('div', { class: 'wa-search-bar' },
    el('div', { class: 'wa-search-box' },
      el('span', { class: 'wa-search-icon', 'aria-hidden': 'true' }, svgIcon('search', 16)),
      input
    )
  );
  return { box, input };
}

function chatPickRow(chat, { selected = false, checkbox = false, subtitle = '' } = {}) {
  const row = el('div', {
    class: selected ? 'wa-chat-row is-selected' : 'wa-chat-row',
    role: checkbox ? 'option' : 'button',
    tabindex: '0',
    'aria-selected': checkbox ? (selected ? 'true' : 'false') : null,
    dataset: { pickChatId: chat.chatId }
  },
    el('div', { class: 'wa-chat-avatar-slot' },
      createAvatarNode({ chatId: chat.chatId, name: chat.name, avatarUrl: chat.avatarUrl })
    ),
    el('div', { class: 'wa-chat-row-body' },
      el('div', { class: 'wa-chat-row-top' },
        el('span', { class: 'wa-chat-name', text: chat.name || chat.chatId.split('@')[0] })
      ),
      el('div', { class: 'wa-chat-row-bottom' },
        el('span', {
          class: 'wa-chat-preview-text',
          text: subtitle || (chat.isGroup ? 'Grupo' : `+${chat.chatId.split('@')[0]}`)
        }),
        checkbox
          ? el('span', { class: 'wa-chat-row-meta' },
              el('span', {
                class: 'wa-select-check',
                'aria-hidden': 'true'
              }, selected ? svgIcon('check-box', 18) : null)
            )
          : null
      )
    )
  );
  return row;
}

function onActivate(node, fn) {
  node.addEventListener('click', (ev) => {
    ev.stopPropagation();
    fn(ev);
  });
  node.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      if (ev.target !== node) return;
      ev.preventDefault();
      fn(ev);
    }
  });
}

/* ==========================================================================
   1. New Chat Modal (contacts search + raw phone → resolvePhoneChat)
   ========================================================================== */
function extractPhoneDigits(q) {
  const raw = String(q || '').trim();
  if (!/^[+\d\s().-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : '';
}

export function openNewChatModal() {
  const { box, input } = searchField('Buscar un nombre o número', 'Buscar contacto o número');
  const list = el('div', { class: 'wa-chat-list', role: 'list' });
  const body = el('div', null, box, list);
  let resolving = false;

  const resolveAndOpen = async (digits) => {
    if (resolving) return;
    resolving = true;
    render();
    try {
      const res = await resolvePhoneChat(digits);
      if (res && res.exists === false) {
        toastFn(`El número +${res.normalized || digits} no está en WhatsApp`, true);
        return;
      }
      const chatId = res?.chatId || (res?.normalized ? `${res.normalized}@c.us` : `${digits}@c.us`);
      if (!store.state.chats.has(store.resolveChatId(chatId))) {
        store.upsertChat({ chatId, name: res?.normalized ? `+${res.normalized}` : `+${digits}`, isGroup: false });
        store.emit('chats');
      }
      if (res?.offlineFallback) toastFn('WhatsApp sin conexión: borrador abierto sin verificar el número');
      closeActiveModal();
      openChat(chatId);
    } catch (err) {
      toastFn(`No se pudo resolver el número: ${err.message}`, true);
    } finally {
      resolving = false;
      if (activeModal) render();
    }
  };

  const render = () => {
    const raw = input.value;
    const q = normalizeSearchStr(raw.trim());
    const digits = extractPhoneDigits(raw);
    const nodes = [];

    if (digits) {
      const phoneRow = el('div', {
        class: 'wa-chat-row',
        role: 'button',
        tabindex: '0'
      },
        el('div', { class: 'wa-chat-avatar-slot' },
          el('div', { class: 'wa-avatar' }, el('div', { class: 'wa-avatar-inner' }, svgIcon('new-chat', 22)))
        ),
        el('div', { class: 'wa-chat-row-body' },
          el('div', { class: 'wa-chat-row-top' },
            el('span', { class: 'wa-chat-name', text: resolving ? 'Verificando número…' : `Chatear con +${digits}` })
          ),
          el('div', { class: 'wa-chat-row-bottom' },
            el('span', { class: 'wa-chat-preview-text', text: 'Número de teléfono (se verificará en WhatsApp)' })
          )
        )
      );
      onActivate(phoneRow, () => resolveAndOpen(digits));
      nodes.push(phoneRow);
    }

    const matches = sortedChats({ includeGroups: true, includeArchived: true })
      .filter((c) => chatMatches(c, q) || (digits && c.chatId.replace(/\D/g, '').includes(digits.slice(-10))))
      .slice(0, 80);

    const contacts = matches.filter((c) => !c.isGroup);
    const groups = matches.filter((c) => c.isGroup);

    if (contacts.length > 0) {
      nodes.push(el('div', { class: 'wa-section-title', text: 'Contactos' }));
      for (const c of contacts) {
        const row = chatPickRow(c);
        onActivate(row, () => {
          closeActiveModal();
          openChat(c.chatId);
        });
        nodes.push(row);
      }
    }
    if (groups.length > 0) {
      nodes.push(el('div', { class: 'wa-section-title', text: 'Grupos' }));
      for (const c of groups) {
        const row = chatPickRow(c);
        onActivate(row, () => {
          closeActiveModal();
          openChat(c.chatId);
        });
        nodes.push(row);
      }
    }
    if (nodes.length === 0) {
      nodes.push(el('div', { class: 'wa-empty-list' },
        svgIcon('search', 26),
        el('span', { text: q ? 'Sin resultados. Escribe un número con lada (ej. 52 33 1234 5678).' : 'No hay contactos cargados' })
      ));
    }
    setChildren(list, nodes);
  };

  input.addEventListener('input', render);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const digits = extractPhoneDigits(input.value);
      if (digits) resolveAndOpen(digits);
      else list.querySelector('.wa-chat-row')?.click();
    }
  });

  openModalShell({ title: 'Nuevo chat', body });
  render();
  focusSoon(input);
}

/* ==========================================================================
   2. Forward Modal (multi-select up to 5 chats)
   ========================================================================== */
export function openForwardModal(msgOrMsgs) {
  const msgs = toMsgArray(msgOrMsgs);
  if (msgs.length === 0) {
    toastFn('No hay mensajes para reenviar', true);
    return;
  }
  const selected = new Set();
  let sending = false;

  const { box, input } = searchField('Buscar chat', 'Buscar chat para reenviar');
  const counter = el('div', { class: 'waos-sub-meta' });
  const list = el('div', { class: 'wa-chat-list', role: 'listbox', 'aria-multiselectable': 'true' });
  const body = el('div', null, box, counter, list);

  const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar' });
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const sendBtn = el('button', { type: 'button', class: 'wa-btn-primary' });

  const renderFooter = () => {
    sendBtn.disabled = sending || selected.size === 0;
    setChildren(sendBtn, svgIcon('send', 16), el('span', {
      text: sending ? 'Reenviando…' : `Reenviar${selected.size ? ` (${selected.size})` : ''}`
    }));
    counter.textContent = `${msgs.length} ${msgs.length === 1 ? 'mensaje' : 'mensajes'} · ${selected.size}/${FORWARD_MAX} chats seleccionados`;
  };

  const render = () => {
    const q = normalizeSearchStr(input.value.trim());
    const sourceIds = new Set(msgs.map(msgChatId));
    const chats = sortedChats({ includeGroups: true, includeArchived: false })
      .filter((c) => chatMatches(c, q))
      .sort((a, b) => Number(selected.has(b.chatId)) - Number(selected.has(a.chatId)))
      .slice(0, 120);

    if (chats.length === 0) {
      setChildren(list, el('div', { class: 'wa-empty-list' }, el('span', { text: 'Sin chats que coincidan' })));
    } else {
      setChildren(list, chats.map((c) => {
        const isSel = selected.has(c.chatId);
        const row = chatPickRow(c, {
          selected: isSel,
          checkbox: true,
          subtitle: sourceIds.has(c.chatId) ? 'Chat actual' : ''
        });
        onActivate(row, () => {
          if (sending) return;
          if (selected.has(c.chatId)) {
            selected.delete(c.chatId);
          } else {
            if (selected.size >= FORWARD_MAX) {
              toastFn(`Puedes reenviar a un máximo de ${FORWARD_MAX} chats`, true);
              return;
            }
            selected.add(c.chatId);
          }
          render();
          renderFooter();
        });
        return row;
      }));
    }
  };

  sendBtn.addEventListener('click', async () => {
    if (sending || selected.size === 0) return;
    sending = true;
    renderFooter();
    const targets = Array.from(selected).slice(0, FORWARD_MAX);
    let ok = 0;
    let failed = 0;
    let lastErr = '';
    // Forward in chronological order so the target chats keep the original sequence
    const ordered = msgs.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const m of ordered) {
      try {
        const res = await forwardMessage(msgChatId(m), msgHexId(m), targets);
        const f = Array.isArray(res?.failed) ? res.failed.length : Number(res?.failed || 0);
        const done = Array.isArray(res?.forwarded) ? res.forwarded.length : (res?.ok === false ? 0 : targets.length - f);
        ok += done;
        failed += f;
      } catch (err) {
        failed += targets.length;
        lastErr = err.status === 409 ? 'Mensaje ya no disponible en la sesión de WhatsApp' : err.message;
      }
    }
    sending = false;
    if (failed === 0) {
      toastFn(`Reenviado a ${targets.length} ${targets.length === 1 ? 'chat' : 'chats'}`);
      if (typeof store.clearSelection === 'function') store.clearSelection();
      closeActiveModal();
    } else {
      toastFn(`Reenvío parcial: ${ok} OK, ${failed} fallidos${lastErr ? ` (${lastErr})` : ''}`, true);
      renderFooter();
    }
  });

  input.addEventListener('input', render);
  openModalShell({
    title: msgs.length > 1 ? `Reenviar ${msgs.length} mensajes` : 'Reenviar mensaje',
    body,
    footer: [cancelBtn, sendBtn]
  });
  render();
  renderFooter();
  focusSoon(input);
}

/* ==========================================================================
   3. Delete Dialog ("Para mí" / "Para todos", non-destructive vault note)
   ========================================================================== */
export function openDeleteDialog(msgOrMsgs) {
  const msgs = toMsgArray(msgOrMsgs).filter((m) => m.deletedScope !== 'me');
  if (msgs.length === 0) {
    toastFn('No hay mensajes para eliminar', true);
    return;
  }
  const allMine = msgs.every((m) => m.fromMe);
  const anyEveryone = msgs.some((m) => m.deletedScope === 'everyone' || m.isDeleted);
  const canEveryone = allMine && !anyEveryone;
  let busy = false;

  const body = el('div', { class: 'waos-danger-body' },
    el('p', {
      text: msgs.length > 1
        ? `¿Eliminar ${msgs.length} mensajes?`
        : '¿Eliminar este mensaje?'
    }),
    el('div', { class: 'wa-vault-callout' },
      el('div', { class: 'wa-vault-callout-head' }, svgIcon('lock', 15), el('strong', { text: 'Bóveda WAOS' })),
      el('div', {
        class: 'wa-vault-callout-body',
        text: 'El texto original se conserva en la bóveda de WAOS (no se borra de la base de datos). '
          + '"Para todos" lo elimina en WhatsApp para todos los participantes; "Para mí" solo lo oculta de tu vista.'
      })
    ),
    canEveryone ? null : el('p', {
      class: 'waos-muted-note',
      text: allMine ? 'Algunos mensajes ya fueron eliminados para todos.' : '"Para todos" solo está disponible para mensajes enviados por ti.'
    })
  );

  const run = async (everyone) => {
    if (busy) return;
    busy = true;
    for (const b of [meBtn, allBtn, cancelBtn]) if (b) b.disabled = true;
    let ok = 0;
    let localOnly = 0;
    let lastErr = '';
    for (const m of msgs) {
      const chatId = msgChatId(m);
      const hexId = msgHexId(m);
      try {
        // api.deleteMessage applies { deletedScope, deletedTs, isDeleted } to the store itself
        const res = await deleteMessage(chatId, hexId, everyone);
        if (res?.localOnly) localOnly++;
        ok++;
      } catch (err) {
        lastErr = err.status === 409 ? 'el mensaje ya no está disponible en la sesión de WhatsApp' : err.message;
      }
    }
    busy = false;
    if (ok === msgs.length) {
      toastFn(everyone
        ? `Eliminado para todos (${ok}) · original en bóveda`
        : `Eliminado para ti (${ok})${localOnly ? ' · solo local' : ''}`);
      if (typeof store.clearSelection === 'function') store.clearSelection();
      closeActiveModal();
    } else {
      toastFn(`Eliminados ${ok}/${msgs.length}${lastErr ? `: ${lastErr}` : ''}`, true);
      for (const b of [meBtn, allBtn, cancelBtn]) if (b) b.disabled = false;
    }
  };

  const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar' });
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const meBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Eliminar para mí' });
  meBtn.addEventListener('click', () => run(false));
  const allBtn = canEveryone ? el('button', { type: 'button', class: 'wa-btn-danger', text: 'Eliminar para todos' }) : null;
  if (allBtn) allBtn.addEventListener('click', () => run(true));

  openModalShell({
    title: msgs.length > 1 ? 'Eliminar mensajes' : 'Eliminar mensaje',
    body,
    footer: [cancelBtn, meBtn, allBtn]
  });
  focusSoon(allBtn || meBtn);
}

/* ==========================================================================
   3b. Chat actions: Bloquear / Desbloquear, Vaciar chat, Eliminar chat
   ========================================================================== */
const CHAT_ACTIONS = {
  block: {
    title: (n) => `¿Bloquear a ${n}?`,
    text: 'No podrá llamarte ni enviarte mensajes. WAOS apagará la IA de este chat (auto-respuesta y workers) y lo archivará.',
    confirm: 'Bloquear',
    done: (n) => `${n} bloqueado · IA apagada y chat archivado`
  },
  unblock: {
    title: (n) => `¿Desbloquear a ${n}?`,
    text: 'Podrá volver a llamarte y enviarte mensajes. La IA de este chat sigue apagada hasta que la actives.',
    confirm: 'Desbloquear',
    done: (n) => `${n} desbloqueado`
  },
  clear: {
    title: () => '¿Vaciar este chat?',
    text: 'Se eliminan todos los mensajes del chat en tu WhatsApp (todos tus dispositivos). El chat sigue en la lista.',
    confirm: 'Vaciar chat',
    done: () => 'Chat vaciado · mensajes conservados en la bóveda'
  },
  delete: {
    title: () => '¿Eliminar este chat?',
    text: 'Se elimina el chat y sus mensajes de tu WhatsApp (todos tus dispositivos). Volverá a aparecer si llega un mensaje nuevo.',
    confirm: 'Eliminar chat',
    done: () => 'Chat eliminado · mensajes conservados en la bóveda'
  }
};

/** Confirm dialog for chat-level actions. kind: 'block' | 'unblock' | 'clear' | 'delete'. */
export function openChatActionDialog(kind, chatId) {
  const spec = CHAT_ACTIONS[kind];
  const chat = store.state.chats.get(chatId);
  if (!spec || !chat) return;
  if ((kind === 'block' || kind === 'unblock') && chat.isGroup) {
    toastFn('Los grupos no se pueden bloquear', true);
    return;
  }
  const name = chat.name || chatId.split('@')[0];
  let busy = false;

  const body = el('div', { class: 'waos-danger-body' },
    el('p', { text: spec.text }),
    kind === 'unblock' ? null : el('div', { class: 'wa-vault-callout' },
      el('div', { class: 'wa-vault-callout-head' }, svgIcon('lock', 15), el('strong', { text: 'Bóveda WAOS' })),
      el('div', {
        class: 'wa-vault-callout-body',
        text: 'WAOS no borra nada de su base de datos: el historial queda en la bóveda (Control Center → Bóveda de Memoria).'
      })
    )
  );

  const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar' });
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const okBtn = el('button', { type: 'button', class: kind === 'unblock' ? 'wa-btn-primary' : 'wa-btn-danger', text: spec.confirm });
  okBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    okBtn.disabled = true;
    cancelBtn.disabled = true;
    okBtn.textContent = 'Procesando…';
    try {
      if (kind === 'block') await setChatBlocked(chatId, true);
      else if (kind === 'unblock') await setChatBlocked(chatId, false);
      else if (kind === 'clear') await clearChatMessages(chatId);
      else if (kind === 'delete') {
        await deleteChatEverywhere(chatId);
        if (store.state.activeChatId === chatId) store.setActiveChat(null);
      }
      closeActiveModal();
      toastFn(spec.done(name));
    } catch (err) {
      busy = false;
      okBtn.disabled = false;
      cancelBtn.disabled = false;
      okBtn.textContent = spec.confirm;
      toastFn(err?.message || 'No se pudo completar la acción', true);
    }
  });

  openModalShell({ title: spec.title(name), body, footer: [cancelBtn, okBtn] });
  focusSoon(cancelBtn);
}

/* ==========================================================================
   3c. Native file preview (PDF / image / video / audio / text) — same-origin /media only
   ========================================================================== */
const TEXT_PREVIEW_EXT = new Set(['txt', 'md', 'csv', 'tsv', 'log', 'json', 'yml', 'yaml', 'xml', 'ini', 'conf', 'env',
  'js', 'mjs', 'ts', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'ps1', 'sql', 'html', 'css']);
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

export function fileExtOf(name) {
  const m = String(name || '').toLowerCase().match(/\.([a-z0-9]{1,6})$/);
  return m ? m[1] : '';
}

/** 'pdf' | 'image' | 'video' | 'audio' | 'text' | 'other' */
export function filePreviewKind(name, mime = '') {
  const ext = fileExtOf(name);
  const m = String(mime || '').toLowerCase();
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (m.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['mp3', 'ogg', 'opus', 'm4a', 'wav', 'aac'].includes(ext)) return 'audio';
  if (m.startsWith('text/') || TEXT_PREVIEW_EXT.has(ext) || m === 'application/json') return 'text';
  return 'other';
}

function isSameOriginMediaUrl(url) {
  try {
    const u = new URL(url, location.href);
    return u.origin === location.origin && u.pathname.startsWith('/media/');
  } catch {
    return false;
  }
}

export function openFilePreview({ url, name = 'archivo', mime = '', meta = '' }) {
  if (!url || !isSameOriginMediaUrl(url)) {
    toastFn('Vista previa no disponible para este archivo', true);
    return;
  }
  const kind = filePreviewKind(name, mime);
  const stage = el('div', { class: `waos-file-stage is-${kind}` });
  const download = el('a', { class: 'wa-btn-secondary', href: url, download: name }, svgIcon('download', 15), el('span', { text: 'Descargar' }));
  const openTab = el('a', { class: 'wa-btn-secondary', href: url, target: '_blank', rel: 'noopener' }, svgIcon('expand', 15), el('span', { text: 'Abrir en pestaña' }));

  if (kind === 'pdf') {
    stage.appendChild(el('iframe', { class: 'waos-file-frame', src: url, title: name }));
  } else if (kind === 'image') {
    stage.appendChild(el('img', { class: 'waos-file-image', src: url, alt: name }));
  } else if (kind === 'video') {
    stage.appendChild(el('video', { class: 'waos-file-video', src: url, controls: true, preload: 'metadata', playsinline: true }));
  } else if (kind === 'audio') {
    stage.appendChild(el('audio', { class: 'waos-file-audio', src: url, controls: true, preload: 'metadata' }));
  } else if (kind === 'text') {
    const pre = el('pre', { class: 'waos-file-text', text: 'Cargando…' });
    stage.appendChild(pre);
    fetch(url, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const slice = buf.byteLength > MAX_TEXT_PREVIEW_BYTES ? buf.slice(0, MAX_TEXT_PREVIEW_BYTES) : buf;
        let text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
        if (buf.byteLength > MAX_TEXT_PREVIEW_BYTES) text += `${String.fromCharCode(10, 10)}… (vista previa truncada a 512 KB)`;
        pre.textContent = text;
      })
      .catch((err) => { pre.textContent = `No se pudo cargar el archivo (${err.message}).`; });
  } else {
    stage.appendChild(el('div', { class: 'waos-file-other' },
      svgIcon('file', 48),
      el('strong', { text: name }),
      el('span', { class: 'waos-sub-meta', text: 'El navegador no puede mostrar este tipo de archivo. Descárgalo para abrirlo.' })
    ));
  }

  const closeBtn = el('button', { type: 'button', class: 'wa-btn-primary', text: 'Cerrar' });
  closeBtn.addEventListener('click', () => closeActiveModal());
  openModalShell({
    title: name,
    wide: true,
    body: el('div', { class: 'waos-file-preview' }, meta ? el('div', { class: 'waos-sub-meta', text: meta }) : null, stage),
    footer: [download, kind === 'other' ? null : openTab, closeBtn]
  });
}

/** Generic confirm dialog. onConfirm may be async; the dialog stays open (buttons disabled) until it settles. */
export function openConfirmDialog({ title, text, note = '', confirmLabel = 'Confirmar', danger = false, onConfirm }) {
  let busy = false;
  const body = el('div', { class: 'waos-danger-body' },
    el('p', { text }),
    note ? el('p', { class: 'waos-muted-note', text: note }) : null
  );
  const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar' });
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const okBtn = el('button', { type: 'button', class: danger ? 'wa-btn-danger' : 'wa-btn-primary', text: confirmLabel });
  okBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    okBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      if (typeof onConfirm === 'function') await onConfirm();
      closeActiveModal();
    } catch (err) {
      busy = false;
      okBtn.disabled = false;
      cancelBtn.disabled = false;
      toastFn(err?.message || 'No se pudo completar la acción', true);
    }
  });
  openModalShell({ title, body, footer: [cancelBtn, okBtn] });
  focusSoon(cancelBtn);
}

/* ==========================================================================
   4. Message Info Modal
   ========================================================================== */
function ackLabel(ack) {
  if (ack === -1) return 'No enviado (error)';
  if (ack >= 4) return 'Reproducido';
  if (ack >= 3) return 'Leído';
  if (ack >= 2) return 'Entregado';
  if (ack >= 1) return 'Enviado';
  return 'Pendiente';
}

function formatFullDate(ts) {
  if (!ts) return '—';
  try {
    return new Date(Number(ts)).toLocaleString('es-MX', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch {
    return String(ts);
  }
}

function infoRow(label, valueNode) {
  return el('div', { class: 'waos-field-row' },
    el('span', { text: label }),
    typeof valueNode === 'string' ? el('span', { class: 'waos-sub-meta', text: valueNode }) : valueNode
  );
}

export function openMessageInfoModal(msg) {
  if (!msg) return;
  const chatId = msgChatId(msg);
  const chat = store.state.chats.get(chatId);
  const preview = String(msg.body || '').trim();
  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];

  const flags = [];
  if (msg.isForwarded) flags.push('Reenviado');
  if (msg.editedTs) flags.push(`Editado ${formatChatListTime(msg.editedTs)}`);
  if (msg.starred) flags.push('Destacado');
  if (msg.isViewOnce) flags.push('Ver una vez');
  if (msg.deletedScope === 'everyone') flags.push('Eliminado para todos (original en bóveda)');
  if (msg.isAutoReply) flags.push(`Respuesta IA (${msg.source || 'engine'})`);

  const body = el('div', { class: 'waos-card' },
    el('div', { class: 'waos-copilot-text', text: preview || `[${msg.type || 'mensaje'}]` }),
    infoRow('Chat', chat?.name || chatId),
    infoRow('Autor', msg.fromMe ? 'Tú' : (msg.author || chat?.name || '—')),
    infoRow(msg.fromMe ? 'Enviado' : 'Recibido', formatFullDate(msg.ts)),
    msg.fromMe
      ? infoRow('Estado', el('span', { class: 'waos-sub-meta' }, createTickNode(msg.ack), el('span', { text: ` ${ackLabel(msg.ack)}` })))
      : null,
    msg.editedTs ? infoRow('Editado', formatFullDate(msg.editedTs)) : null,
    flags.length ? infoRow('Etiquetas', flags.join(' · ')) : null,
    reactions.length
      ? infoRow('Reacciones', reactions.map((r) => {
          const emoji = typeof r === 'string' ? r : (r.emoji || r.reaction || '');
          const count = typeof r === 'object' && r ? (r.count || (Array.isArray(r.senders) ? r.senders.length : 1)) : 1;
          return `${emoji}${count > 1 ? ` ${count}` : ''}`;
        }).join('  '))
      : null,
    infoRow('ID', el('span', { class: 'waos-mono-id', text: msgHexId(msg) || '—' }))
  );

  const closeBtn = el('button', { type: 'button', class: 'wa-btn-primary', text: 'Cerrar' });
  closeBtn.addEventListener('click', () => closeActiveModal());
  openModalShell({ title: 'Info. del mensaje', body, footer: [closeBtn] });
  focusSoon(closeBtn);
}

/* ==========================================================================
   5. Profile / Settings Popover
   ========================================================================== */
function closePopoverInternal() {
  if (!activePopover) return;
  const { node, anchor, onClose } = activePopover;
  activePopover = null;
  node.remove();
  if (anchor) anchor.setAttribute('aria-expanded', 'false');
  if (typeof onClose === 'function') {
    try { onClose(); } catch {}
  }
}

function positionPopover(node, anchorEl) {
  const r = anchorEl.getBoundingClientRect();
  const w = node.offsetWidth || 300;
  const h = node.offsetHeight || 360;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left;
  let top;
  if (r.right + 8 + w <= vw && r.left < 120) {
    // Rail anchor → open to the right, bottom-aligned with the anchor
    left = r.right + 8;
    top = r.bottom - h;
  } else {
    // Header anchor → open below, right-aligned
    left = r.right - w;
    top = r.bottom + 6;
  }
  left = Math.max(8, Math.min(left, vw - w - 8));
  top = Math.max(8, Math.min(top, vh - h - 8));
  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(top)}px`;
}

/** Generic anchored `.wa-menu` popover (used by profile + chatlist overflow menu). */
export function openAnchoredMenu(anchorEl, children, { label = 'Menú' } = {}) {
  closePopoverInternal();
  const node = el('div', { class: 'wa-menu', role: 'menu', 'aria-label': label }, children);
  // Delegated data-action items (app.js) should still close the menu after acting
  node.addEventListener('click', (ev) => {
    const item = ev.target instanceof Element ? ev.target.closest('[data-action], a[href]') : null;
    if (item) setTimeout(() => closePopoverInternal(), 0);
  });
  document.body.appendChild(node);
  activePopover = { node, anchor: anchorEl || null, onClose: null };
  if (anchorEl) {
    anchorEl.setAttribute('aria-expanded', 'true');
    positionPopover(node, anchorEl);
  }
  const first = node.querySelector('button, a[href]');
  if (first) focusSoon(first);
  return node;
}

export function closeActivePopover() {
  closePopoverInternal();
}

function switchRow({ icon, label, sub = '', on, onToggle }) {
  const sw = el('span', { class: on ? 'wa-switch is-on' : 'wa-switch', 'aria-hidden': 'true' });
  const btn = el('button', {
    type: 'button',
    class: 'wa-menu-item',
    role: 'menuitemcheckbox',
    'aria-checked': on ? 'true' : 'false'
  },
    svgIcon(icon, 18),
    el('span', { class: 'wa-menu-item-text', style: { flex: '1', 'min-width': '0' } },
      el('span', { text: label }),
      sub ? el('span', { class: 'waos-sub-meta', style: { display: 'block' }, text: sub }) : null
    ),
    sw
  );
  btn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await onToggle();
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

function linkItem({ icon, label, href, download = false, external = false }) {
  return el('a', {
    class: 'wa-menu-item',
    role: 'menuitem',
    href,
    download: download ? '' : null,
    target: external ? '_blank' : null,
    rel: external ? 'noopener' : null
  }, svgIcon(icon, 18), el('span', { text: label }));
}

function getAccountSummary() {
  const gw = store.state.gateway;
  const acc = gw.account;
  let name = 'Mi cuenta';
  let id = '';
  if (acc && typeof acc === 'object') {
    id = String(acc.wid?._serialized || acc.wid || acc.id || acc.phone || acc.number || '');
    name = String(acc.pushname || acc.name || acc.label || id.split('@')[0] || name);
  } else if (typeof acc === 'string') {
    id = acc;
    name = acc.split('@')[0];
  }
  return { id, name, avatarUrl: acc && typeof acc === 'object' ? (acc.avatarUrl || acc.profilePicUrl || null) : null };
}

export function openProfileSettingsPopover(anchorEl) {
  if (activePopover && activePopover.anchor === anchorEl) {
    closePopoverInternal();
    return;
  }
  const build = () => {
    const gw = store.state.gateway;
    const acc = getAccountSummary();
    const phone = acc.id ? acc.id.split('@')[0] : '';
    const statusText = gw.connected ? 'WhatsApp conectado' : `WhatsApp: ${gw.connectionStatus || 'desconectado'}`;

    const head = el('div', { class: 'waos-card waos-card--centered' },
      createAvatarNode({ chatId: acc.id || 'me', name: acc.name, avatarUrl: acc.avatarUrl, size: 'lg' }),
      el('div', { class: 'waos-profile-name', text: acc.name }),
      phone ? el('div', { class: 'waos-mono-id', text: `+${phone}` }) : null,
      el('span', { class: gw.connected ? 'waos-status-pill' : 'waos-status-pill is-warn' },
        el('span', { class: gw.connected ? 'waos-dot is-ok' : 'waos-dot is-warn' }),
        el('span', { text: statusText })
      )
    );

    const masterRow = switchRow({
      icon: 'sparkle',
      label: 'Auto-respuesta Master',
      sub: gw.autoReplyEnabled ? 'Motor IA global encendido' : 'Motor IA global apagado',
      on: Boolean(gw.autoReplyEnabled),
      onToggle: async () => {
        const next = !store.state.gateway.autoReplyEnabled;
        try {
          await setMasterAutoReply(next);
          toastFn(`Auto-respuesta Master: ${next ? 'ON' : 'OFF'}`);
        } catch (err) {
          toastFn(err.message, true);
        }
        rebuild();
      }
    });

    const iaActive = gw.iaMode === 'active';
    const iaRow = switchRow({
      icon: 'ops',
      label: 'IA Activa (proactiva)',
      sub: iaActive ? 'Modo activo: la IA puede iniciar mensajes' : 'Modo pasivo: solo responde',
      on: iaActive,
      onToggle: async () => {
        const next = store.state.gateway.iaMode === 'active' ? 'passive' : 'active';
        try {
          await setIaMode(next);
          toastFn(`Modo IA: ${next === 'active' ? 'Activo' : 'Pasivo'}`);
        } catch (err) {
          toastFn(err.message, true);
        }
        rebuild();
      }
    });

    const logoutBtn = el('button', { type: 'button', class: 'wa-menu-item is-danger', role: 'menuitem' },
      svgIcon('lock', 18),
      el('span', { text: 'Cerrar sesión de WAOS' })
    );
    logoutBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      logoutBtn.disabled = true;
      try {
        // Dashboard cookie session only (POST /api/auth/logout) — never the WhatsApp session
        await logoutSession();
      } catch (err) {
        if (err.status !== 401) toastFn(`Error al cerrar sesión: ${err.message}`, true);
      }
      window.location.replace('/login');
    });

    return [
      head,
      el('div', { class: 'wa-menu-label', text: 'WAOS IA' }),
      masterRow,
      iaRow,
      el('div', { class: 'wa-menu-sep', role: 'separator' }),
      el('button', {
        type: 'button',
        class: 'wa-menu-item',
        role: 'menuitem',
        dataset: { action: 'nav-tab', tab: 'qr' }
      }, svgIcon('qr', 18), el('span', { text: 'Conexión QR y cuentas' })),
      linkItem({ icon: 'download', label: 'Descargar app Android (APK)', href: '/download/waos.apk', download: true }),
      linkItem({ icon: 'monitor', label: 'Abrir versión clásica (v1)', href: '/classic' }),
      el('div', { class: 'wa-menu-sep', role: 'separator' }),
      logoutBtn
    ];
  };

  const node = openAnchoredMenu(anchorEl, build(), { label: 'Perfil y ajustes' });
  node.classList.add('wa-profile-popover');
  const rebuild = () => {
    if (!activePopover || activePopover.node !== node) return;
    setChildren(node, build());
    if (anchorEl) positionPopover(node, anchorEl);
  };
  const unsub = store.subscribe('gateway', rebuild);
  activePopover.onClose = unsub;
}
