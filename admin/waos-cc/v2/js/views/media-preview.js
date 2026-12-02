/**
 * views/media-preview.js — WDS 2026 fullscreen multi-file media send preview.
 *
 * - Main stage (image / video / document card), bottom filmstrip with `+` add and `×` remove.
 * - Per-file caption, "Enviar como sticker" toggle for images, Esc closes, ←/→ switch file.
 * - Green Send FAB hands the batch to `onSendBatch(items, { onProgress })` (sent sequentially by
 *   the caller) and shows "Enviando n/N" progress.
 * - Every preview object URL is revoked on remove and on close. DOM built via el() only (CSP-safe).
 */

import { el, setChildren, svgIcon } from '../dom.js';

const DEFAULT_MAX_BYTES = 40 * 1024 * 1024;

let modal = null; // active modal state or null
let seq = 0;

function kindOf(file) {
  const t = String(file?.type || '');
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  return 'doc';
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(v / 1024))} KB`;
}

function makeItem(file) {
  const kind = kindOf(file);
  return {
    id: `mp_${Date.now().toString(36)}_${(seq++).toString(36)}`,
    file,
    kind,
    filename: file.name || `archivo_${Date.now()}`,
    mimetype: file.type || 'application/octet-stream',
    size: file.size || 0,
    objectUrl: (kind === 'image' || kind === 'video') ? URL.createObjectURL(file) : null,
    caption: '',
    sendAsSticker: false
  };
}

function revokeItem(item) {
  if (item && item.objectUrl) {
    try { URL.revokeObjectURL(item.objectUrl); } catch {}
    item.objectUrl = null;
  }
}

function acceptFiles(files) {
  const list = Array.from(files || []).filter(Boolean);
  const max = modal?.maxBytes || DEFAULT_MAX_BYTES;
  const ok = [];
  for (const f of list) {
    if (f.size > max) {
      modal?.onError?.(`"${f.name || 'archivo'}" es demasiado grande (máximo ${Math.round(max / (1024 * 1024))} MB)`);
      continue;
    }
    ok.push(f);
  }
  return ok;
}

export function isMediaPreviewOpen() {
  return Boolean(modal);
}

/**
 * openMediaPreviewModal(files, { chatId, onSendBatch, onClose, onError, maxBytes, title })
 * If a modal is already open for the same chat, files are appended instead.
 * Returns true when the modal is (or stays) open.
 */
export function openMediaPreviewModal(files, {
  chatId = null,
  onSendBatch = null,
  onClose = null,
  onError = null,
  maxBytes = DEFAULT_MAX_BYTES,
  title = ''
} = {}) {
  if (modal && modal.chatId === chatId) {
    addFilesToMediaPreview(files);
    return true;
  }
  if (modal) closeMediaPreviewModal();

  modal = {
    chatId,
    onSendBatch,
    onClose,
    onError,
    maxBytes,
    title,
    items: [],
    activeIndex: 0,
    sending: false,
    root: null,
    stageEl: null,
    titleEl: null,
    captionEl: null,
    stickerToggleEl: null,
    stickerCheckboxEl: null,
    thumbsEl: null,
    sendBtnEl: null,
    progressEl: null,
    fileInputEl: null,
    keyHandler: null,
    prevFocus: typeof document !== 'undefined' ? document.activeElement : null
  };

  const accepted = acceptFiles(files);
  if (accepted.length === 0) {
    modal = null;
    return false;
  }
  modal.items = accepted.map(makeItem);
  buildModal();
  renderAll();
  return true;
}

/** addFilesToMediaPreview(files) — append files to the open modal (no-op when closed). */
export function addFilesToMediaPreview(files) {
  if (!modal || modal.sending) return false;
  const accepted = acceptFiles(files);
  if (accepted.length === 0) return false;
  modal.items.push(...accepted.map(makeItem));
  modal.activeIndex = modal.items.length - 1;
  renderAll();
  return true;
}

/** closeMediaPreviewModal() — tears down the modal and revokes every preview object URL. */
export function closeMediaPreviewModal() {
  if (!modal) return;
  const m = modal;
  modal = null;
  for (const item of m.items) revokeItem(item);
  m.items = [];
  if (m.keyHandler) document.removeEventListener('keydown', m.keyHandler, true);
  if (m.root) {
    // Stop any playing preview video before detaching.
    for (const v of m.root.querySelectorAll('video')) {
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
    }
    m.root.remove();
  }
  try { m.prevFocus?.focus?.(); } catch {}
  try { m.onClose?.(); } catch (err) { console.error('[media-preview] onClose', err); }
}

function activeItem() {
  if (!modal) return null;
  return modal.items[modal.activeIndex] || null;
}

function saveCaption() {
  const item = activeItem();
  if (item && modal.captionEl) item.caption = modal.captionEl.value;
}

function selectIndex(idx) {
  if (!modal || modal.items.length === 0) return;
  saveCaption();
  modal.activeIndex = Math.max(0, Math.min(modal.items.length - 1, idx));
  renderAll();
}

function removeIndex(idx) {
  if (!modal || modal.sending) return;
  saveCaption();
  const [removed] = modal.items.splice(idx, 1);
  revokeItem(removed);
  if (modal.items.length === 0) {
    closeMediaPreviewModal();
    return;
  }
  if (modal.activeIndex >= modal.items.length) modal.activeIndex = modal.items.length - 1;
  else if (idx < modal.activeIndex) modal.activeIndex -= 1;
  renderAll();
}

function buildModal() {
  const closeBtn = el('button', {
    type: 'button',
    class: 'wa-icon-btn',
    title: 'Cerrar',
    'aria-label': 'Cerrar vista previa'
  }, svgIcon('close', 22));
  closeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!modal?.sending) closeMediaPreviewModal();
  });

  modal.titleEl = el('div', { class: 'wa-media-preview-title' });
  modal.progressEl = el('div', { class: 'wa-media-preview-progress', role: 'status', 'aria-live': 'polite', hidden: true });

  modal.stickerCheckboxEl = el('input', { type: 'checkbox' });
  modal.stickerCheckboxEl.addEventListener('change', () => {
    const item = activeItem();
    if (!item) return;
    item.sendAsSticker = modal.stickerCheckboxEl.checked;
    if (modal.captionEl) {
      modal.captionEl.disabled = item.sendAsSticker;
      modal.captionEl.placeholder = item.sendAsSticker ? 'Los stickers no llevan comentario' : 'Añade un comentario';
    }
  });
  modal.stickerToggleEl = el('label', { class: 'wa-media-preview-sticker-toggle' },
    modal.stickerCheckboxEl,
    el('span', { text: 'Enviar como sticker' })
  );

  modal.stageEl = el('div', { class: 'wa-media-preview-stage' });

  modal.captionEl = el('input', {
    type: 'text',
    class: 'wa-composer-textarea',
    placeholder: 'Añade un comentario',
    maxlength: '4096',
    'aria-label': 'Comentario'
  });
  modal.captionEl.addEventListener('input', () => saveCaption());
  modal.captionEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendBatch();
    }
  });

  modal.sendBtnEl = el('button', {
    type: 'button',
    class: 'wa-media-preview-send',
    title: 'Enviar',
    'aria-label': 'Enviar archivos'
  }, svgIcon('send', 24));
  modal.sendBtnEl.addEventListener('click', (ev) => {
    ev.stopPropagation();
    sendBatch();
  });

  modal.thumbsEl = el('div', { class: 'wa-media-preview-thumbs', role: 'listbox', 'aria-label': 'Archivos' });

  modal.fileInputEl = el('input', { type: 'file', multiple: true, hidden: true });
  modal.fileInputEl.addEventListener('change', () => {
    const files = Array.from(modal?.fileInputEl?.files || []);
    if (modal?.fileInputEl) modal.fileInputEl.value = '';
    if (files.length) addFilesToMediaPreview(files);
  });

  modal.root = el('div', {
    class: 'wa-media-preview',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Vista previa de archivos'
  },
    el('div', { class: 'wa-media-preview-top' },
      closeBtn,
      modal.titleEl,
      modal.progressEl,
      modal.stickerToggleEl
    ),
    modal.stageEl,
    el('div', { class: 'wa-media-preview-caption' },
      el('div', { class: 'wa-composer-bar' },
        el('div', { class: 'wa-composer-input-wrap' }, modal.captionEl)
      )
    ),
    el('div', { class: 'wa-media-preview-caption' },
      modal.thumbsEl,
      modal.sendBtnEl
    ),
    modal.fileInputEl
  );

  // Keep clicks inside the modal from reaching global "close popover / context menu" handlers.
  modal.root.addEventListener('click', (ev) => ev.stopPropagation());

  modal.keyHandler = (ev) => {
    if (!modal) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!modal.sending) closeMediaPreviewModal();
      return;
    }
    const inCaption = ev.target === modal.captionEl;
    if (!inCaption && ev.key === 'ArrowRight') selectIndex(modal.activeIndex + 1);
    else if (!inCaption && ev.key === 'ArrowLeft') selectIndex(modal.activeIndex - 1);
  };
  document.addEventListener('keydown', modal.keyHandler, true);

  document.body.appendChild(modal.root);
  setTimeout(() => modal?.captionEl?.focus(), 0);
}

function renderStage(item) {
  if (item.kind === 'image' && item.objectUrl) {
    return el('img', { src: item.objectUrl, alt: item.filename });
  }
  if (item.kind === 'video' && item.objectUrl) {
    return el('video', { src: item.objectUrl, controls: true, playsinline: true, preload: 'metadata' });
  }
  return el('div', { class: 'wa-media-preview-doc' },
    svgIcon(item.kind === 'audio' ? 'mic' : 'file', 72),
    el('div', { class: 'wa-media-preview-doc-name', text: item.filename }),
    el('div', { class: 'wa-attach-meta', text: `${formatBytes(item.size)} · ${item.mimetype}` })
  );
}

function renderThumb(item, idx) {
  const isActive = idx === modal.activeIndex;
  const preview = item.kind === 'image' && item.objectUrl
    ? el('img', { src: item.objectUrl, alt: '' })
    : svgIcon(item.kind === 'video' ? 'video' : item.kind === 'audio' ? 'mic' : 'file', 24);

  const thumb = el('div', {
    class: isActive ? 'wa-media-preview-thumb is-active' : 'wa-media-preview-thumb',
    role: 'option',
    tabindex: '0',
    'aria-selected': isActive ? 'true' : 'false',
    title: item.filename,
    style: { position: 'relative' }
  }, preview);

  const removeBtn = el('button', {
    type: 'button',
    class: 'wa-media-preview-thumb-remove',
    title: 'Quitar',
    'aria-label': `Quitar ${item.filename}`
  }, svgIcon('close', 12));
  removeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    removeIndex(modal.items.indexOf(item));
  });
  thumb.appendChild(removeBtn);

  thumb.addEventListener('click', () => selectIndex(modal.items.indexOf(item)));
  thumb.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      selectIndex(modal.items.indexOf(item));
    } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      removeIndex(modal.items.indexOf(item));
    }
  });
  return thumb;
}

function renderAll() {
  if (!modal || !modal.root) return;
  const item = activeItem();
  if (!item) return;

  const total = modal.items.length;
  modal.titleEl.textContent = modal.title || (total > 1 ? `${item.filename} (${modal.activeIndex + 1}/${total})` : item.filename);

  modal.stickerToggleEl.hidden = item.kind !== 'image';
  modal.stickerCheckboxEl.checked = Boolean(item.sendAsSticker);
  modal.stickerCheckboxEl.disabled = modal.sending;

  modal.captionEl.value = item.caption || '';
  modal.captionEl.disabled = modal.sending || Boolean(item.sendAsSticker);
  modal.captionEl.placeholder = item.sendAsSticker ? 'Los stickers no llevan comentario' : 'Añade un comentario';

  const prevVideo = modal.stageEl.querySelector('video');
  if (prevVideo) { try { prevVideo.pause(); } catch {} }
  setChildren(modal.stageEl, renderStage(item));

  const addBtn = el('button', {
    type: 'button',
    class: 'wa-media-preview-thumb wa-media-preview-add',
    title: 'Añadir archivo',
    'aria-label': 'Añadir archivo',
    disabled: modal.sending
  }, svgIcon('plus', 22));
  addBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    modal?.fileInputEl?.click();
  });

  setChildren(modal.thumbsEl, modal.items.map((it, i) => renderThumb(it, i)), addBtn);

  modal.sendBtnEl.disabled = modal.sending;
}

function setProgress(done, total) {
  if (!modal || !modal.progressEl) return;
  modal.progressEl.hidden = false;
  modal.progressEl.textContent = `Enviando ${Math.min(done + 1, total)}/${total}`;
}

async function sendBatch() {
  if (!modal || modal.sending) return;
  saveCaption();
  const m = modal;
  if (typeof m.onSendBatch !== 'function') {
    closeMediaPreviewModal();
    return;
  }

  // Snapshot what the caller needs; File objects stay valid after preview URLs are revoked.
  const batch = m.items.map((it) => ({
    file: it.file,
    kind: it.kind,
    filename: it.filename,
    mimetype: it.mimetype,
    size: it.size,
    caption: it.sendAsSticker ? '' : String(it.caption || '').trim(),
    sendAsSticker: it.kind === 'image' && Boolean(it.sendAsSticker)
  }));

  m.sending = true;
  m.root.classList.add('is-sending');
  m.root.setAttribute('aria-busy', 'true');
  renderAll();
  setProgress(0, batch.length);

  try {
    await m.onSendBatch(batch, {
      chatId: m.chatId,
      onProgress: (done, total = batch.length) => {
        if (modal === m) setProgress(done, total);
      }
    });
    if (modal === m) closeMediaPreviewModal();
  } catch (err) {
    if (modal !== m) return;
    m.sending = false;
    m.root.classList.remove('is-sending');
    m.root.removeAttribute('aria-busy');
    m.progressEl.hidden = true;
    renderAll();
    m.onError?.(`Error enviando archivos: ${err?.message || err}`);
  }
}
