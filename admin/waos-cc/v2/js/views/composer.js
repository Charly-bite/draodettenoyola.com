/**
 * views/composer.js — WDS 2026 floating pill Composer (M2 Hardened + Task 4).
 *
 * - W4: Optimistic bubbles for text, media & stickers + failed ack:-1 + 1-click idempotent retry!
 * - W5: Debounced setDraft() eliminates per-keystroke localStorage/sidebar churn!
 * - X5: Author-colored reply strip with clean media icon/label (never raw "Me")
 * - X10: Enter respects ev.isComposing and inserts newline on touch (pointer: coarse)!
 * - Y2: Sends idempotencyKey === optId so server clientMsgId echo reconciles 1:1!
 * - T4: Categorized searchable emoji picker (+ recents), multi-file fullscreen media preview,
 *   edit-message strip bound to store.editingMessage, and real group @mention autocomplete that
 *   inserts `@<phone>` tokens and sends real JIDs via sendTextMessage({ mentions }).
 */

import * as api from '../api.js';
import {
  blobToDataUrl,
  fetchStickerManifest,
  makeIdempotencyKey,
  sendMediaMessage,
  sendTextMessage,
  sendTypingIndicator,
  sendVaultSticker
} from '../api.js';
import {
  createAvatarNode,
  describeMediaPreview,
  el,
  formatAuthorDisplay,
  hashColor,
  normalizeSearchStr,
  setChildren,
  svgIcon
} from '../dom.js';
import { PttRecorderController } from '../media/ptt-recorder.js';
import { store } from '../store.js';
import { EMOJI_CATEGORIES, getRecentEmojis, recordRecentEmoji, searchEmojis } from './emoji-data.js';
import {
  addFilesToMediaPreview,
  closeMediaPreviewModal,
  isMediaPreviewOpen,
  openMediaPreviewModal
} from './media-preview.js';
import { attachQuickReplies } from './productivity-ui.js';

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const GROUP_INFO_TTL_MS = 5 * 60 * 1000;
const GROUP_INFO_RETRY_MS = 30 * 1000;
const MENTION_MAX_OPTIONS = 8;

let hostEl = null;
let replyStripEl = null;
let editStripEl = null;
let attachStripEl = null;
let mentionPopoverEl = null;
let barHostEl = null;
let textareaEl = null;
let sendBtnEl = null;
let popoverEl = null;
let fileInputImageEl = null;
let fileInputDocEl = null;
let openPopover = null; // null | 'picker' | 'attach'
let pickerTab = 'emoji'; // 'emoji' | 'stickers'
let stickerFilter = '';
let emojiFilter = '';
let recorder = null;
let draftTimer = null;
let pendingDraftChatId = null;
let pendingDraftText = '';
let toastFn = () => {};
let configured = false;

// Edit mode: { chatId, hexId, body, savedDraft } while the composer edits an own message.
let editSession = null;

// @mentions: token ('@5213312345678') -> { token, jid, displayName } for the active chat.
const mentionsMap = new Map();
let mentionState = null; // { chatId, start, query, options, activeIdx, reqId }
let mentionReqSeq = 0;
const localGroupCache = new Map(); // chatId -> { info, fetchedAt }
const groupFetches = new Map(); // chatId -> Promise<participants[]>
const groupFetchFailedAt = new Map(); // chatId -> ts

function flushPendingDraft() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (pendingDraftChatId) {
    store.setDraft(pendingDraftChatId, pendingDraftText);
    pendingDraftChatId = null;
  }
}

function isGroupChatId(chatId) {
  return typeof chatId === 'string' && chatId.endsWith('@g.us');
}

export function configureComposer({ onToast } = {}) {
  if (onToast) toastFn = onToast;
  if (configured) return;
  configured = true;
  store.subscribe('composer', () => renderStrips());
  // Task 3 may emit editing changes on a dedicated slice; listening to unknown slices is harmless.
  store.subscribe('editing', () => renderStrips());
  store.subscribe('editingMessage', () => renderStrips());
  store.subscribe('activeChat', () => {
    flushPendingDraft();
    if (recorder && (recorder.active || recorder.starting)) recorder.cancel();
    closePopover();
    closeMentionPopover();
    mentionsMap.clear();
    if (isMediaPreviewOpen()) closeMediaPreviewModal();
    const editing = getEditingTarget();
    if (editing && editing.chatId !== store.state.activeChatId) setEditingTarget(null);
    editSession = null;
    restoreDraftIntoTextarea();
    renderStrips();
  });
}

export function mountComposer(container) {
  hostEl = container;
  openPopover = null;
  editSession = null;
  mentionState = null;

  replyStripEl = el('div', { class: 'wa-reply-banner', hidden: true });
  editStripEl = el('div', { class: 'wa-reply-banner wa-edit-banner', hidden: true });
  attachStripEl = el('div', { class: 'wa-attach-preview', hidden: true });
  popoverEl = el('div', { class: 'wa-popover', hidden: true });
  mentionPopoverEl = el('div', {
    class: 'wa-mention-popover',
    role: 'listbox',
    'aria-label': 'Mencionar participante',
    hidden: true
  });
  barHostEl = el('div');

  fileInputImageEl = el('input', {
    type: 'file',
    accept: 'image/*,video/*',
    multiple: true,
    hidden: true
  });
  fileInputDocEl = el('input', {
    type: 'file',
    multiple: true,
    hidden: true
  });

  fileInputImageEl.addEventListener('change', () => {
    const files = Array.from(fileInputImageEl.files || []);
    fileInputImageEl.value = '';
    if (files.length) attachFileToComposer(files);
  });
  fileInputDocEl.addEventListener('change', () => {
    const files = Array.from(fileInputDocEl.files || []);
    fileInputDocEl.value = '';
    if (files.length) attachFileToComposer(files);
  });

  recorder = new PttRecorderController({
    onDone: () => renderComposerBar(),
    onError: (msg) => toastFn(msg, true),
    onToast: (msg) => toastFn(msg, false)
  });

  setChildren(
    hostEl,
    popoverEl,
    mentionPopoverEl,
    replyStripEl,
    editStripEl,
    attachStripEl,
    barHostEl,
    fileInputImageEl,
    fileInputDocEl
  );
  renderComposerBar();
  renderStrips();
}

function renderComposerBar() {
  if (!barHostEl) return;

  const attachBtn = el('button', {
    type: 'button',
    class: 'wa-icon-btn',
    title: 'Adjuntar',
    'aria-label': 'Adjuntar archivo'
  }, svgIcon('attach', 22));

  const emojiBtn = el('button', {
    type: 'button',
    class: 'wa-icon-btn',
    title: 'Emojis y Stickers',
    'aria-label': 'Emojis y Stickers'
  }, svgIcon('emoji', 22));

  textareaEl = el('textarea', {
    id: 'waComposerInput',
    class: 'wa-composer-textarea',
    rows: '1',
    placeholder: 'Escribe un mensaje',
    'aria-label': 'Escribe un mensaje'
  });
  // "/atajo" quick replies (popup + keys live on hostEl; textarea is re-bound on each render)
  attachQuickReplies(textareaEl, hostEl, { setText: (t) => insertTextIntoComposer(t, { replace: true }) });

  sendBtnEl = el('button', {
    type: 'button',
    class: 'wa-send-btn',
    title: 'Grabar nota de voz',
    'aria-label': 'Enviar o grabar nota de voz'
  }, svgIcon('mic', 21));

  emojiBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    togglePopover('picker');
  });

  attachBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    togglePopover('attach');
  });

  // W5: Debounce draft persistence & sidebar preview update (250ms). Edit text is never a draft.
  textareaEl.addEventListener('input', () => {
    autoGrowTextarea();
    updateSendButtonState();
    detectMentionQuery();
    if (editSession) return;
    const cid = store.state.activeChatId;
    if (cid) {
      pendingDraftChatId = cid;
      pendingDraftText = textareaEl.value;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => flushPendingDraft(), 250);
      if (textareaEl.value.trim()) sendTypingIndicator(cid, 'typing');
    }
  });

  textareaEl.addEventListener('keydown', (ev) => {
    // @mention popover keyboard navigation takes precedence.
    if (isMentionPopoverOpen()) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        moveMentionSelection(ev.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if ((ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) || ev.key === 'Tab') {
        const opt = mentionState.options[mentionState.activeIdx];
        if (opt) {
          ev.preventDefault();
          insertMention(opt);
          return;
        }
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeMentionPopover();
        return;
      }
    }

    // X10: Respect IME composition & coarse touch pointer (mobile Enter inserts newline!)
    if (ev.key === 'Enter' && !ev.shiftKey) {
      if (ev.isComposing || ev.keyCode === 229) return;
      const isCoarseTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      if (isCoarseTouch) return;
      ev.preventDefault();
      handleSubmit();
    } else if (ev.key === 'Escape') {
      if (editSession) {
        ev.preventDefault();
        cancelEditMode();
      } else {
        closePopover();
      }
    }
  });

  textareaEl.addEventListener('keyup', (ev) => {
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'Home' || ev.key === 'End') {
      detectMentionQuery();
    }
  });
  textareaEl.addEventListener('click', () => detectMentionQuery());
  textareaEl.addEventListener('blur', () => {
    setTimeout(() => {
      if (textareaEl && document.activeElement !== textareaEl) closeMentionPopover();
    }, 150);
  });

  textareaEl.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const it of items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      ev.preventDefault();
      attachFileToComposer(files);
    }
  });

  sendBtnEl.addEventListener('click', () => {
    const hasContent = Boolean((textareaEl?.value || '').trim() || store.state.pendingAttachment);
    if (hasContent || editSession) {
      handleSubmit();
    } else if (store.state.activeChatId && recorder) {
      closePopover();
      closeMentionPopover();
      const rt = store.state.replyTarget;
      recorder.start(store.state.activeChatId, barHostEl, {
        quotedMessageId: rt?.id || null,
        quotedMsg: rt ? { author: formatAuthorDisplay(rt.author, rt.fromMe), body: rt.body, fromMe: rt.fromMe } : null
      });
    }
  });

  setChildren(
    barHostEl,
    el('div', { class: 'wa-composer-bar' },
      attachBtn,
      emojiBtn,
      el('div', { class: 'wa-composer-input-wrap' }, textareaEl),
      sendBtnEl
    )
  );

  restoreDraftIntoTextarea();
  if (editSession) {
    textareaEl.value = editSession.body;
    autoGrowTextarea();
    updateSendButtonState();
  }
}

function restoreDraftIntoTextarea() {
  if (!textareaEl) return;
  const cid = store.state.activeChatId;
  textareaEl.value = cid ? (store.state.drafts[cid] || '') : '';
  autoGrowTextarea();
  updateSendButtonState();
}

function autoGrowTextarea() {
  if (!textareaEl) return;
  textareaEl.style.height = 'auto';
  textareaEl.style.height = `${Math.min(132, Math.max(22, textareaEl.scrollHeight))}px`;
}

function updateSendButtonState() {
  if (!sendBtnEl) return;
  const hasText = Boolean((textareaEl?.value || '').trim());
  const ready = Boolean(hasText || store.state.pendingAttachment || editSession);
  sendBtnEl.classList.toggle('is-ready', ready);
  sendBtnEl.title = editSession ? 'Guardar edición' : (ready ? 'Enviar mensaje' : 'Grabar nota de voz');
  sendBtnEl.setAttribute('aria-label', sendBtnEl.title);
  sendBtnEl.replaceChildren(svgIcon(ready ? 'send' : 'mic', ready ? 19 : 21));
}

export function insertTextIntoComposer(text, { replace = false } = {}) {
  if (!textareaEl) return;
  if (replace) {
    textareaEl.value = String(text || '');
  } else {
    const start = textareaEl.selectionStart ?? textareaEl.value.length;
    const end = textareaEl.selectionEnd ?? textareaEl.value.length;
    textareaEl.value = textareaEl.value.slice(0, start) + text + textareaEl.value.slice(end);
    const caret = start + text.length;
    textareaEl.setSelectionRange(caret, caret);
  }
  textareaEl.focus();
  autoGrowTextarea();
  updateSendButtonState();
  if (!editSession && store.state.activeChatId) store.setDraft(store.state.activeChatId, textareaEl.value);
}

export function focusComposer() {
  if (textareaEl) textareaEl.focus();
}

function toFileArray(fileOrFiles) {
  if (!fileOrFiles) return [];
  if (Array.isArray(fileOrFiles)) return fileOrFiles.filter(Boolean);
  if (typeof fileOrFiles.length === 'number' && typeof fileOrFiles.item === 'function') {
    return Array.from(fileOrFiles).filter(Boolean); // FileList
  }
  return [fileOrFiles];
}

/**
 * attachFileToComposer(fileOrFiles) — accepts a File, File[] or FileList and stages it in the
 * fullscreen media preview (appending when the preview is already open).
 */
export async function attachFileToComposer(fileOrFiles) {
  const files = toFileArray(fileOrFiles);
  if (files.length === 0) return;
  const chatId = store.state.activeChatId;
  if (!chatId) {
    toastFn('Abre un chat para adjuntar archivos', true);
    return;
  }
  closePopover();
  closeMentionPopover();
  if (isMediaPreviewOpen()) {
    addFilesToMediaPreview(files);
    return;
  }
  openMediaPreviewModal(files, {
    chatId,
    maxBytes: MAX_FILE_BYTES,
    onSendBatch: (batch, opts) => sendMediaBatch(chatId, batch, opts),
    onError: (msg) => toastFn(msg, true),
    onClose: () => focusComposer()
  });
}

function renderStrips() {
  syncEditMode();

  if (replyStripEl) {
    const rt = store.state.replyTarget;
    if (rt && rt.chatId === store.state.activeChatId && !editSession) {
      replyStripEl.hidden = false;
      const authorLabel = formatAuthorDisplay(rt.author, rt.fromMe);
      const qDesc = describeMediaPreview(rt.body);
      const accent = hashColor(authorLabel === 'Tú' ? 'me' : authorLabel);

      setChildren(
        replyStripEl,
        el('div', { class: 'wa-reply-banner-body', style: { '--quote-accent': accent } },
          el('div', { class: 'wa-quote-author', text: authorLabel }),
          el('div', { class: 'wa-quote-text' },
            qDesc.icon ? svgIcon(qDesc.icon, 13) : null,
            el('span', { class: 'wa-quote-text-body', text: qDesc.label || 'Mensaje' })
          )
        ),
        el('button', {
          type: 'button',
          class: 'wa-icon-btn wa-icon-btn--sm',
          dataset: { action: 'clear-reply' },
          'aria-label': 'Cancelar respuesta'
        }, svgIcon('close', 16))
      );
    } else {
      replyStripEl.hidden = true;
      replyStripEl.replaceChildren();
    }
  }

  renderEditStrip();

  if (attachStripEl) {
    const att = store.state.pendingAttachment;
    if (att) {
      attachStripEl.hidden = false;
      const isImg = att.mimetype.startsWith('image/');
      setChildren(
        attachStripEl,
        isImg ? el('img', { class: 'wa-attach-thumb', src: att.dataUrl, alt: '' }) : svgIcon('file', 24),
        el('div', { class: 'wa-media-doc-meta' },
          el('div', { class: 'wa-media-doc-name', text: att.filename }),
          el('div', { class: 'wa-attach-meta', text: `${att.mimetype} · ${(att.size / 1024).toFixed(1)} KB` })
        ),
        el('button', {
          type: 'button',
          class: 'wa-icon-btn wa-icon-btn--sm',
          dataset: { action: 'clear-attachment' },
          'aria-label': 'Quitar adjunto'
        }, svgIcon('close', 16))
      );
    } else {
      attachStripEl.hidden = true;
      attachStripEl.replaceChildren();
    }
  }
  updateSendButtonState();
}

/* ==========================================================================
   Edit Message mode (bound to store.editingMessage)
   ========================================================================== */
function getEditingTarget() {
  const t = store.editingMessage ?? store.state?.editingMessage ?? null;
  return t && t.chatId && t.hexId ? t : null;
}

function setEditingTarget(target) {
  if (typeof store.setEditingMessage === 'function') {
    store.setEditingMessage(target);
  } else {
    store.editingMessage = target;
  }
  renderStrips();
}

function syncEditMode() {
  if (!textareaEl) return;
  const target = getEditingTarget();
  const usable = target && target.chatId === store.state.activeChatId ? target : null;

  if (usable && (!editSession || editSession.hexId !== usable.hexId || editSession.chatId !== usable.chatId)) {
    flushPendingDraft();
    const savedDraft = editSession ? editSession.savedDraft : textareaEl.value;
    editSession = {
      chatId: usable.chatId,
      hexId: usable.hexId,
      body: String(usable.body || ''),
      savedDraft
    };
    closePopover();
    closeMentionPopover();
    textareaEl.value = editSession.body;
    autoGrowTextarea();
    try {
      textareaEl.focus();
      const end = textareaEl.value.length;
      textareaEl.setSelectionRange(end, end);
    } catch {}
    if (store.state.replyTarget) store.setReplyTarget(null);
  } else if (!usable && editSession) {
    const restore = editSession.savedDraft || '';
    editSession = null;
    textareaEl.value = restore;
    autoGrowTextarea();
  }
}

function renderEditStrip() {
  if (!editStripEl) return;
  if (!editSession) {
    editStripEl.hidden = true;
    editStripEl.replaceChildren();
    return;
  }
  const closeBtn = el('button', {
    type: 'button',
    class: 'wa-icon-btn wa-icon-btn--sm',
    title: 'Cancelar edición',
    'aria-label': 'Cancelar edición'
  }, svgIcon('close', 16));
  closeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    cancelEditMode();
  });

  editStripEl.hidden = false;
  setChildren(
    editStripEl,
    el('div', { class: 'wa-reply-banner-body', style: { '--quote-accent': 'var(--wa-accent)' } },
      el('div', { class: 'wa-quote-author' }, svgIcon('edit', 13), ' Editar mensaje'),
      el('div', { class: 'wa-quote-text' },
        el('span', { class: 'wa-quote-text-body', text: editSession.body || 'Mensaje' })
      )
    ),
    closeBtn
  );
}

/** enterEditMode(msg) — msg: { chatId?, hexId|id, body }. Prefills the composer for editing. */
export function enterEditMode(msg) {
  if (!msg) return false;
  const chatId = msg.chatId || store.state.activeChatId;
  const hexId = msg.hexId || msg.id;
  if (!chatId || !hexId) return false;
  setEditingTarget({ chatId, hexId, body: String(msg.body || '') });
  return Boolean(editSession);
}

/** cancelEditMode() — leaves edit mode and restores the previous draft. */
export function cancelEditMode() {
  if (!getEditingTarget() && !editSession) return;
  setEditingTarget(null);
  // Defensive: if the store did not clear (or emitted on another slice) still restore locally.
  if (editSession) {
    const restore = editSession.savedDraft || '';
    editSession = null;
    if (textareaEl) {
      textareaEl.value = restore;
      autoGrowTextarea();
    }
    renderEditStrip();
    updateSendButtonState();
  }
}

async function submitEdit() {
  const session = editSession;
  if (!session) return;
  const newBody = (textareaEl?.value || '').trim();
  if (!newBody) {
    toastFn('El mensaje no puede estar vacío', true);
    return;
  }
  if (newBody === session.body.trim()) {
    cancelEditMode();
    return;
  }
  if (typeof api.editMessage !== 'function') {
    toastFn('Editar mensajes no está disponible', true);
    return;
  }

  const { chatId, hexId, body: prevBody } = session;
  cancelEditMode();

  // Optimistic edit; remember the previous editedTs so a failure fully reverts the bubble.
  const canPatch = typeof store.applyMessageUpdate === 'function';
  let msgRef = null;
  let prevEditedTs = null;
  if (canPatch) {
    msgRef = store.applyMessageUpdate(chatId, hexId, {}, { emit: false });
    prevEditedTs = msgRef ? (msgRef.editedTs ?? null) : null;
    store.applyMessageUpdate(chatId, hexId, { body: newBody, editedTs: Date.now() });
  }

  try {
    await api.editMessage(chatId, hexId, newBody);
  } catch (err) {
    if (canPatch) {
      if (msgRef && typeof msgRef === 'object') msgRef.editedTs = prevEditedTs;
      store.applyMessageUpdate(chatId, hexId, { body: prevBody });
    }
    toastFn(`No se pudo editar: ${err?.message || err}`, true);
  }
}

/* ==========================================================================
   Real @mention autocomplete (groups only)
   ========================================================================== */
function sharedGroupInfoCache() {
  const cache = store.groupInfoCache ?? store.state?.groupInfoCache;
  return cache instanceof Map ? cache : null;
}

function readCachedGroupInfo(chatId) {
  try {
    const shared = sharedGroupInfoCache()?.get(chatId);
    const fresh = !shared?.fetchedAt || Date.now() - shared.fetchedAt < GROUP_INFO_TTL_MS;
    if (shared && Array.isArray(shared.participants) && shared.participants.length > 0 && fresh) return shared;
  } catch {}
  const local = localGroupCache.get(chatId);
  if (local && Date.now() - local.fetchedAt < GROUP_INFO_TTL_MS) return local.info;
  return null;
}

function getGroupParticipants(chatId) {
  const cached = readCachedGroupInfo(chatId);
  if (cached) return Promise.resolve(cached.participants || []);
  if (typeof api.fetchGroupInfo !== 'function') return Promise.resolve([]);
  const failedAt = groupFetchFailedAt.get(chatId) || 0;
  if (Date.now() - failedAt < GROUP_INFO_RETRY_MS) return Promise.resolve([]);

  if (!groupFetches.has(chatId)) {
    const p = Promise.resolve()
      .then(() => api.fetchGroupInfo(chatId))
      .then((info) => {
        if (!info || !Array.isArray(info.participants)) throw new Error('Sin participantes');
        localGroupCache.set(chatId, { info, fetchedAt: Date.now() });
        try {
          const shared = sharedGroupInfoCache();
          if (shared && shared.get(chatId) !== info) {
            if (typeof store.setGroupInfo === 'function') store.setGroupInfo(chatId, info);
            else shared.set(chatId, info);
          }
        } catch {}
        return info.participants;
      })
      .catch(() => {
        groupFetchFailedAt.set(chatId, Date.now());
        return [];
      })
      .finally(() => groupFetches.delete(chatId));
    groupFetches.set(chatId, p);
  }
  return groupFetches.get(chatId);
}

function participantPhone(p) {
  const raw = String(p?.phone || String(p?.id || p?.jid || '').split('@')[0] || '');
  return raw.replace(/\D/g, '');
}

function participantJid(p) {
  const id = String(p?.id || p?.jid || '');
  if (id.includes('@')) return id;
  const phone = participantPhone(p);
  return phone ? `${phone}@c.us` : '';
}

function ownDigits() {
  const acc = store.state.gateway?.account;
  if (!acc) return '';
  const raw = typeof acc === 'string' ? acc : (acc.wid || acc.phone || acc.number || acc.id || '');
  return String(raw).split('@')[0].replace(/\D/g, '');
}

function filterParticipants(participants, query) {
  const q = normalizeSearchStr(query || '');
  const qDigits = String(query || '').replace(/\D/g, '');
  const me = ownDigits();
  const out = [];
  for (const p of participants || []) {
    const phone = participantPhone(p);
    if (!phone || (me && phone === me)) continue;
    const name = String(p.name || '');
    const match = !q
      || (name && normalizeSearchStr(name).includes(q))
      || (qDigits && phone.includes(qDigits));
    if (match) out.push(p);
  }
  out.sort((a, b) => {
    const an = a.name ? 0 : 1;
    const bn = b.name ? 0 : 1;
    if (an !== bn) return an - bn;
    return String(a.name || participantPhone(a)).localeCompare(String(b.name || participantPhone(b)), 'es');
  });
  return out.slice(0, MENTION_MAX_OPTIONS);
}

function detectMentionQuery() {
  if (!textareaEl || editSession) {
    closeMentionPopover();
    return;
  }
  const chatId = store.state.activeChatId;
  if (!isGroupChatId(chatId)) {
    closeMentionPopover();
    return;
  }
  const caret = textareaEl.selectionStart;
  if (caret === null || caret !== textareaEl.selectionEnd) {
    closeMentionPopover();
    return;
  }
  const before = textareaEl.value.slice(0, caret);
  const m = /(^|[\s([{"'¿¡])@([^\s@]{0,40})$/u.exec(before);
  if (!m) {
    closeMentionPopover();
    return;
  }
  const query = m[2];
  const reqId = ++mentionReqSeq;
  mentionState = {
    chatId,
    start: caret - query.length - 1,
    query,
    options: mentionState?.options || [],
    activeIdx: 0,
    reqId
  };

  getGroupParticipants(chatId).then((participants) => {
    if (!mentionState || mentionState.reqId !== reqId || store.state.activeChatId !== chatId) return;
    mentionState.options = filterParticipants(participants, query);
    mentionState.activeIdx = 0;
    renderMentionPopover();
  });
}

function isMentionPopoverOpen() {
  return Boolean(mentionState && mentionPopoverEl && !mentionPopoverEl.hidden && mentionState.options.length > 0);
}

function closeMentionPopover() {
  mentionState = null;
  if (mentionPopoverEl) {
    mentionPopoverEl.hidden = true;
    mentionPopoverEl.replaceChildren();
  }
}

function moveMentionSelection(delta) {
  if (!mentionState || mentionState.options.length === 0) return;
  const n = mentionState.options.length;
  mentionState.activeIdx = (mentionState.activeIdx + delta + n) % n;
  renderMentionPopover();
}

function renderMentionPopover() {
  if (!mentionPopoverEl) return;
  if (!mentionState || mentionState.options.length === 0) {
    mentionPopoverEl.hidden = true;
    mentionPopoverEl.replaceChildren();
    return;
  }
  const chatId = mentionState.chatId;
  const options = mentionState.options.map((p, idx) => {
    const phone = participantPhone(p);
    const name = p.name || `+${phone}`;
    const isActive = idx === mentionState.activeIdx;
    const btn = el('button', {
      type: 'button',
      class: isActive ? 'wa-mention-option is-active' : 'wa-mention-option',
      role: 'option',
      'aria-selected': isActive ? 'true' : 'false',
      tabindex: '-1'
    },
      createAvatarNode({ chatId: participantJid(p) || `${chatId}:${phone}`, name, size: 'sm' }),
      el('div', { style: { 'min-width': '0' } },
        el('div', { class: 'wa-mention-option-name', text: name }),
        el('div', {
          class: 'wa-mention-option-sub',
          text: p.isSuperAdmin ? `+${phone} · Admin del grupo` : p.isAdmin ? `+${phone} · Admin` : `+${phone}`
        })
      )
    );
    // Keep textarea focus/caret while picking.
    btn.addEventListener('mousedown', (ev) => ev.preventDefault());
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      insertMention(p);
    });
    return btn;
  });
  mentionPopoverEl.hidden = false;
  setChildren(mentionPopoverEl, options);
  const activeNode = mentionPopoverEl.children[mentionState.activeIdx];
  try { activeNode?.scrollIntoView?.({ block: 'nearest' }); } catch {}
}

/**
 * insertMention(participant) — participant: { id|jid, phone?, name? } from fetchGroupInfo().
 * Replaces the `@query` at the caret (or inserts at the caret) with `@<phone> ` and records
 * the real JID so the next send passes it in `mentions`.
 */
export function insertMention(participant) {
  if (!textareaEl || !participant) return false;
  const phone = participantPhone(participant);
  const jid = participantJid(participant);
  if (!phone || !jid) return false;

  const token = `@${phone}`;
  const displayName = participant.name || participant.displayName || `+${phone}`;
  const value = textareaEl.value;
  let start = textareaEl.selectionStart ?? value.length;
  let end = textareaEl.selectionEnd ?? value.length;
  if (mentionState && mentionState.chatId === store.state.activeChatId
      && value.slice(mentionState.start, mentionState.start + 1) === '@') {
    start = mentionState.start;
    end = Math.max(end, mentionState.start + 1 + mentionState.query.length);
  }
  const insert = `${token} `;
  textareaEl.value = value.slice(0, start) + insert + value.slice(end);
  const caret = start + insert.length;
  try { textareaEl.setSelectionRange(caret, caret); } catch {}

  mentionsMap.set(token, { token, jid, displayName });
  closeMentionPopover();
  textareaEl.focus();
  autoGrowTextarea();
  updateSendButtonState();

  const cid = store.state.activeChatId;
  if (cid && !editSession) {
    pendingDraftChatId = cid;
    pendingDraftText = textareaEl.value;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => flushPendingDraft(), 250);
  }
  return true;
}

/** Resolve every `@<digits>` token in text to a real JID (map first, then cached participants). */
function collectMentions(chatId, text) {
  if (!isGroupChatId(chatId)) return [];
  const jids = [];
  const seen = new Set();
  const participants = readCachedGroupInfo(chatId)?.participants || [];
  const re = /(^|[^\w@])@(\d{5,20})(?!\d)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const token = `@${m[2]}`;
    let jid = mentionsMap.get(token)?.jid || '';
    if (!jid) {
      const p = participants.find((x) => participantPhone(x) === m[2]);
      if (p) jid = participantJid(p);
    }
    if (jid && !seen.has(jid)) {
      seen.add(jid);
      jids.push(jid);
    }
  }
  return jids;
}

/* ==========================================================================
   Sending
   ========================================================================== */
async function dispatchPayload(chatId, optId, retryPayload) {
  try {
    let res = null;
    if (retryPayload.kind === 'text') {
      const opts = {
        quotedMessageId: retryPayload.quotedMessageId,
        quotedMsg: retryPayload.quotedMsg,
        idempotencyKey: optId
      };
      if (Array.isArray(retryPayload.mentions) && retryPayload.mentions.length > 0) {
        opts.mentions = retryPayload.mentions;
      }
      res = await sendTextMessage(chatId, retryPayload.text, opts);
    } else if (retryPayload.kind === 'sticker') {
      res = await sendVaultSticker(chatId, retryPayload.filename, optId);
    } else {
      res = await sendMediaMessage({
        chatId,
        mediaData: retryPayload.mediaData,
        filename: retryPayload.filename,
        mimetype: retryPayload.mimetype,
        caption: retryPayload.caption || '',
        sendAsSticker: Boolean(retryPayload.sendAsSticker),
        sendAsVoice: Boolean(retryPayload.sendAsVoice),
        quotedMessageId: retryPayload.quotedMessageId,
        quotedMsg: retryPayload.quotedMsg,
        idempotencyKey: optId
      });
    }

    if (res && Array.isArray(res.messages) && res.messages.length > 0) {
      store.mergeMessages(chatId, res.messages.map((m) => ({
        id: m.id,
        hexId: m.hexId,
        clientMsgId: m.clientMsgId || optId,
        chatId,
        fromMe: true,
        body: retryPayload.kind === 'text' ? retryPayload.text : (m.body || retryPayload.caption || ''),
        ts: m.timestamp || Date.now(),
        ack: 1,
        quotedMsg: retryPayload.quotedMsg,
        ...(Array.isArray(retryPayload.mentions) && retryPayload.mentions.length ? { mentions: retryPayload.mentions } : {}),
        source: 'manual:web'
      })));
    } else {
      store.updateMessageAck(chatId, optId, 1);
    }
  } catch (err) {
    // WP-3: 409 { inProgress: true } means duplicate idempotency key is still sending -> keep pending!
    if (err && err.status === 409 && err.data && err.data.inProgress) {
      return;
    }
    store.markMessageFailed(chatId, optId, err.message);
    toastFn(`Error enviando: ${err.message}`, true);
  }
}

/** W4: Retry any failed message (ack: -1) with its original idempotencyKey! */
export async function retryFailedMessage(chatId, msgKey) {
  const msg = store.getMessageByKey(chatId, msgKey);
  if (!msg || !msg.retryPayload) return;
  store.markMessagePending(chatId, msg.key);
  await dispatchPayload(chatId, msg.clientMsgId || msg.key, msg.retryPayload);
}

function currentQuote(chatId) {
  const rt = store.state.replyTarget;
  if (!rt || (rt.chatId && rt.chatId !== chatId)) return { quotedMessageId: null, quotedMsg: null };
  return {
    quotedMessageId: rt.id || null,
    quotedMsg: { author: formatAuthorDisplay(rt.author, rt.fromMe), body: rt.body, hexId: rt.hexId, fromMe: rt.fromMe }
  };
}

function optimisticTypeFor(mimetype, sendAsSticker) {
  if (sendAsSticker) return 'sticker';
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('video/')) return 'video';
  if (mimetype.startsWith('audio/')) return 'audio';
  return 'document';
}

/** Sequentially sends the media-preview batch (one optimistic bubble per file). */
async function sendMediaBatch(chatId, batch, { onProgress } = {}) {
  const items = Array.isArray(batch) ? batch : [];
  if (!chatId || items.length === 0) return;

  let { quotedMessageId, quotedMsg } = currentQuote(chatId);
  if (quotedMessageId) store.setReplyTarget(null);
  store.clearUnreadDivider(chatId);

  for (let i = 0; i < items.length; i += 1) {
    onProgress?.(i, items.length);
    const item = items[i];
    const mimetype = item.mimetype || item.file?.type || 'application/octet-stream';
    const filename = item.filename || item.file?.name || `archivo_${Date.now()}`;

    let dataUrl = '';
    try {
      dataUrl = await blobToDataUrl(item.file);
    } catch (err) {
      toastFn(`No se pudo leer "${filename}": ${err.message}`, true);
      continue;
    }

    const optId = makeIdempotencyKey();
    const sendAsSticker = Boolean(item.sendAsSticker) && mimetype.startsWith('image/');
    const caption = sendAsSticker ? '' : String(item.caption || '');
    const retryPayload = {
      kind: 'media',
      mediaData: dataUrl,
      filename,
      mimetype,
      caption,
      sendAsSticker,
      sendAsVoice: false,
      quotedMessageId,
      quotedMsg
    };

    const objectUrl = item.file ? URL.createObjectURL(item.file) : dataUrl;
    store.mergeMessages(chatId, [{
      id: optId,
      hexId: optId,
      clientMsgId: optId,
      chatId,
      fromMe: true,
      type: optimisticTypeFor(mimetype, sendAsSticker),
      body: caption,
      ts: Date.now(),
      ack: 0,
      quotedMsg,
      mediaInfo: { filename, mimetype, objectUrl, sendAsSticker },
      source: 'manual:web',
      retryPayload
    }]);

    await dispatchPayload(chatId, optId, retryPayload);
    // Only the first file of a batch carries the quote (WhatsApp behavior).
    quotedMessageId = null;
    quotedMsg = null;
  }
  onProgress?.(items.length, items.length);
}

async function handleSubmit() {
  if (editSession) {
    await submitEdit();
    return;
  }

  const chatId = store.state.activeChatId;
  if (!chatId) return;

  const text = (textareaEl?.value || '').trim();
  const att = store.state.pendingAttachment;
  if (!text && !att) return;

  closePopover();
  closeMentionPopover();
  clearTimeout(draftTimer);
  pendingDraftChatId = null;

  const { quotedMessageId, quotedMsg } = currentQuote(chatId);
  const mentions = collectMentions(chatId, text);

  if (textareaEl) {
    textareaEl.value = '';
    autoGrowTextarea();
  }
  store.setDraft(chatId, '');
  store.setReplyTarget(null);
  store.setPendingAttachment(null);
  store.clearUnreadDivider(chatId);
  mentionsMap.clear();
  updateSendButtonState();

  // Y2: optId === idempotencyKey === clientMsgId for exact 1:1 echo match!
  const optId = makeIdempotencyKey();

  // Legacy single pending attachment (kept for compatibility with store.pendingAttachment).
  if (att) {
    const objectUrl = att.file ? URL.createObjectURL(att.file) : att.dataUrl;
    const retryPayload = {
      kind: 'media',
      mediaData: att.dataUrl,
      filename: att.filename,
      mimetype: att.mimetype,
      caption: text,
      sendAsSticker: false,
      sendAsVoice: false,
      quotedMessageId,
      quotedMsg
    };

    store.mergeMessages(chatId, [{
      id: optId,
      hexId: optId,
      clientMsgId: optId,
      chatId,
      fromMe: true,
      type: optimisticTypeFor(att.mimetype, false),
      body: text,
      ts: Date.now(),
      ack: 0,
      quotedMsg,
      mediaInfo: { filename: att.filename, mimetype: att.mimetype, objectUrl },
      source: 'manual:web',
      retryPayload
    }]);

    await dispatchPayload(chatId, optId, retryPayload);
    return;
  }

  const retryPayload = {
    kind: 'text',
    text,
    quotedMessageId,
    quotedMsg,
    ...(mentions.length ? { mentions } : {})
  };

  store.mergeMessages(chatId, [{
    id: optId,
    hexId: optId,
    clientMsgId: optId,
    chatId,
    fromMe: true,
    body: text,
    ts: Date.now(),
    ack: 0,
    quotedMsg,
    ...(mentions.length ? { mentions } : {}),
    source: 'manual:web',
    retryPayload
  }]);

  await dispatchPayload(chatId, optId, retryPayload);
}

/* ==========================================================================
   Anchored Popovers: Attach Menu & Emoji / Sticker Picker
   ========================================================================== */
export function closePopover() {
  openPopover = null;
  if (popoverEl) {
    popoverEl.hidden = true;
    popoverEl.replaceChildren();
  }
}

function togglePopover(kind) {
  if (openPopover === kind) {
    closePopover();
    return;
  }
  closeMentionPopover();
  openPopover = kind;
  renderPopover();
}

function onEmojiChosen(emoji) {
  if (!emoji) return;
  insertTextIntoComposer(emoji);
  recordRecentEmoji(emoji);
}

function buildEmojiButton(emoji, title = '') {
  return el('button', {
    type: 'button',
    class: 'wa-emoji-btn',
    dataset: { emoji },
    title: title || null,
    'aria-label': emoji,
    text: emoji
  });
}

function renderEmojiPane(subHeaderEl, body) {
  const searchInp = el('input', {
    type: 'search',
    class: 'wa-sticker-search',
    placeholder: 'Buscar emoji',
    'aria-label': 'Buscar emoji',
    value: emojiFilter
  });
  const grid = el('div', { class: 'wa-emoji-grid' });
  const catTabs = el('div', { class: 'wa-emoji-cat-tabs', role: 'tablist', 'aria-label': 'Categorías de emoji' });
  const titleByCat = new Map();
  const tabByCat = new Map();
  let activeCat = null;

  const setActiveTab = (id) => {
    if (activeCat === id) return;
    activeCat = id;
    for (const [cid, tab] of tabByCat) {
      tab.classList.toggle('is-active', cid === id);
      tab.setAttribute('aria-selected', cid === id ? 'true' : 'false');
    }
  };

  const paintGrid = () => {
    titleByCat.clear();
    const q = emojiFilter.trim();
    if (q) {
      const hits = searchEmojis(q);
      setChildren(
        grid,
        el('div', { class: 'wa-emoji-cat-title', text: 'Resultados' }),
        hits.length
          ? hits.map((e) => buildEmojiButton(e))
          : el('div', { class: 'wa-sticker-empty', text: 'No se encontraron emojis' })
      );
      setActiveTab(null);
      return;
    }
    const recents = getRecentEmojis();
    const sections = [];
    for (const cat of EMOJI_CATEGORIES) {
      const list = cat.id === 'recent'
        ? recents.map((e) => ({ emoji: e, keywords: '' }))
        : cat.emojis;
      if (list.length === 0) continue;
      const title = el('div', { class: 'wa-emoji-cat-title', dataset: { cat: cat.id }, text: cat.label });
      titleByCat.set(cat.id, title);
      sections.push(title, list.map((x) => buildEmojiButton(x.emoji, x.keywords.split(' ').slice(0, 3).join(' '))));
    }
    setChildren(grid, sections);
    setActiveTab(titleByCat.keys().next().value || null);
  };

  for (const cat of EMOJI_CATEGORIES) {
    const tab = el('button', {
      type: 'button',
      class: 'wa-emoji-cat-tab',
      role: 'tab',
      title: cat.label,
      'aria-label': cat.label,
      'aria-selected': 'false',
      text: cat.icon
    });
    tab.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (emojiFilter) {
        emojiFilter = '';
        searchInp.value = '';
        paintGrid();
      }
      const title = titleByCat.get(cat.id);
      if (!title) {
        if (cat.id === 'recent') toastFn('Aún no tienes emojis recientes', false);
        return;
      }
      const delta = title.getBoundingClientRect().top - body.getBoundingClientRect().top;
      body.scrollTop += delta - 4;
      setActiveTab(cat.id);
    });
    tabByCat.set(cat.id, tab);
    catTabs.appendChild(tab);
  }

  let spyFrame = 0;
  body.addEventListener('scroll', () => {
    if (spyFrame || emojiFilter) return;
    spyFrame = requestAnimationFrame(() => {
      spyFrame = 0;
      const top = body.getBoundingClientRect().top + 12;
      let current = null;
      for (const [cid, title] of titleByCat) {
        if (title.getBoundingClientRect().top <= top) current = cid;
        else break;
      }
      setActiveTab(current || titleByCat.keys().next().value || null);
    });
  });

  grid.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('button[data-emoji]') : null;
    if (!btn || !grid.contains(btn)) return;
    onEmojiChosen(btn.dataset.emoji);
  });

  searchInp.addEventListener('input', () => {
    emojiFilter = searchInp.value;
    body.scrollTop = 0;
    paintGrid();
  });
  searchInp.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closePopover();
      focusComposer();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const first = grid.querySelector('button[data-emoji]');
      if (first) onEmojiChosen(first.dataset.emoji);
    }
  });

  subHeaderEl.hidden = false;
  setChildren(subHeaderEl, catTabs);
  setChildren(body, searchInp, grid);
  paintGrid();
}

function renderStickerPane(subHeaderEl, body) {
  subHeaderEl.hidden = true;
  subHeaderEl.replaceChildren();

  const searchInp = el('input', {
    type: 'search',
    class: 'wa-sticker-search',
    placeholder: 'Filtrar stickers...',
    'aria-label': 'Filtrar stickers',
    value: stickerFilter
  });
  const grid = el('div', { class: 'wa-sticker-grid' });

  const paintGrid = () => {
    const q = normalizeSearchStr(stickerFilter);
    const list = store.state.stickers.filter((s) => {
      if (!q) return true;
      return normalizeSearchStr(`${s.file || ''} ${s.label || ''} ${s.tags || ''}`).includes(q);
    }).slice(0, 48);

    if (list.length === 0) {
      setChildren(grid, el('div', {
        class: 'wa-sticker-empty',
        text: store.state.stickers.length === 0 ? 'Cargando stickers...' : 'Sin resultados'
      }));
      return;
    }
    setChildren(
      grid,
      list.map((s) =>
        el('button', {
          type: 'button',
          class: 'wa-sticker-btn',
          dataset: { action: 'send-sticker', file: s.file },
          title: s.tags || s.label || s.file
        },
          el('img', {
            src: `/stickers/${encodeURIComponent(s.file)}`,
            alt: s.label || 'Sticker',
            loading: 'lazy',
            decoding: 'async'
          })
        )
      )
    );
  };

  searchInp.addEventListener('input', () => {
    stickerFilter = searchInp.value;
    paintGrid();
  });

  setChildren(body, searchInp, grid);
  paintGrid();

  if (store.state.stickers.length === 0) {
    fetchStickerManifest().then(() => paintGrid()).catch(() => paintGrid());
  }
}

function renderPopover() {
  if (!popoverEl || !openPopover) return;
  popoverEl.hidden = false;

  if (openPopover === 'attach') {
    setChildren(
      popoverEl,
      el('div', { class: 'wa-attach-menu' },
        el('button', {
          type: 'button',
          class: 'wa-attach-item',
          dataset: { action: 'pick-media' }
        }, svgIcon('image', 18), el('span', { text: 'Fotos y videos' })),
        el('button', {
          type: 'button',
          class: 'wa-attach-item',
          dataset: { action: 'pick-doc' }
        }, svgIcon('file', 18), el('span', { text: 'Documento' })),
        el('button', {
          type: 'button',
          class: 'wa-attach-item',
          dataset: { action: 'open-sticker-tab' }
        }, svgIcon('sticker', 18), el('span', { text: 'Sticker del vault' }))
      )
    );
    return;
  }

  const subHeaderEl = el('div', { hidden: true });
  const body = el('div', { class: 'wa-picker-body' });

  const renderPickerBody = () => {
    body.scrollTop = 0;
    if (pickerTab === 'emoji') renderEmojiPane(subHeaderEl, body);
    else renderStickerPane(subHeaderEl, body);
  };

  const tabEmoji = el('button', {
    type: 'button',
    class: pickerTab === 'emoji' ? 'wa-picker-tab is-active' : 'wa-picker-tab',
    text: 'Emojis'
  });
  const tabStickers = el('button', {
    type: 'button',
    class: pickerTab === 'stickers' ? 'wa-picker-tab is-active' : 'wa-picker-tab',
    text: 'Stickers del vault'
  });

  tabEmoji.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (pickerTab === 'emoji') return;
    pickerTab = 'emoji';
    tabEmoji.classList.add('is-active');
    tabStickers.classList.remove('is-active');
    renderPickerBody();
  });
  tabStickers.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (pickerTab === 'stickers') return;
    pickerTab = 'stickers';
    tabStickers.classList.add('is-active');
    tabEmoji.classList.remove('is-active');
    renderPickerBody();
  });

  setChildren(
    popoverEl,
    el('div', { class: 'wa-picker-popover' },
      el('div', { class: 'wa-picker-tabs' }, tabEmoji, tabStickers),
      subHeaderEl,
      body
    )
  );
  renderPickerBody();
}

export function triggerAttachPicker(kind) {
  closePopover();
  if (kind === 'media' && fileInputImageEl) fileInputImageEl.click();
  else if (kind === 'doc' && fileInputDocEl) fileInputDocEl.click();
  else if (kind === 'sticker') {
    pickerTab = 'stickers';
    openPopover = 'picker';
    renderPopover();
  }
}

/** W4: Optimistic sticker bubble + failed retry support */
export async function handleSendStickerFile(filename) {
  const chatId = store.state.activeChatId;
  if (!chatId || !filename) return;
  closePopover();
  store.clearUnreadDivider(chatId);

  const optId = makeIdempotencyKey();
  const retryPayload = { kind: 'sticker', filename };

  store.mergeMessages(chatId, [{
    id: optId,
    hexId: optId,
    clientMsgId: optId,
    chatId,
    fromMe: true,
    type: 'sticker',
    body: '',
    ts: Date.now(),
    ack: 0,
    mediaInfo: {
      filename,
      mimetype: 'image/webp',
      url: `/stickers/${encodeURIComponent(filename)}`,
      sendAsSticker: true
    },
    source: 'manual:web',
    retryPayload
  }]);

  await dispatchPayload(chatId, optId, retryPayload);
}
