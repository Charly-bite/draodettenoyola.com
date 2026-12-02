/**
 * views/statuses.js — 100% Stealth Status / Stories Viewer (WDS 2026).
 *
 * STEALTH INVARIANT (Global Constraint):
 *   This module NEVER triggers a WhatsApp view receipt. It only reads media already
 *   persisted by WAOS (`/media/...`, inline thumbnails), optionally asks the server to
 *   persist an HD copy (`downloadStatusMedia`), and replies to the author's 1:1 chat.
 *   "Seen" state lives strictly in localStorage['waos_v2_seen_statuses'] via the local
 *   store method (with a local-storage-only fallback below). No chat-state/read sync,
 *   no receipt endpoints are ever called from here.
 *
 * UX: fullscreen #0A0A0A overlay, segmented progress bars, auto-advance, hold-to-pause,
 * prev/next story + contact navigation, colored text slides, HD download, 1:1 reply.
 */

import { downloadStatusMedia, sendTextMessage } from '../api.js';
import { createAvatarNode, el, formatChatListTime, sanitizeUrl, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';

const SEEN_STORAGE_KEY = 'waos_v2_seen_statuses';
const IMAGE_DURATION_MS = 5500;
const TEXT_DURATION_MS = 6500;
const MAX_VIDEO_DURATION_MS = 60000;

// Official-ish WhatsApp text-status background palette (deterministic per story)
const TEXT_STATUS_COLORS = [
  '#1DAA61', '#54656F', '#7E57C2', '#C2185B', '#EF6C00',
  '#00897B', '#5C6BC0', '#AD1457', '#6D4C41', '#0277BD'
];

let hostEl = null;
let toastFn = () => {};
let openChatFn = null;
let fallbackSeen = null; // Set<string> used only when store.seenStatusIds is unavailable

const viewer = {
  open: false,
  userIdx: 0,
  storyIdx: 0,
  paused: false,
  holdPaused: false,
  inputFocused: false,
  durationMs: IMAGE_DURATION_MS,
  elapsedMs: 0,
  lastTick: 0,
  rafId: 0,
  refs: null,
  restoreFocusEl: null
};

/* ==========================================================================
   Local-only seen tracking (localStorage) — zero network
   ========================================================================== */
function loadFallbackSeen() {
  if (fallbackSeen) return fallbackSeen;
  fallbackSeen = new Set();
  try {
    const raw = localStorage.getItem(SEEN_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) for (const id of arr) if (id) fallbackSeen.add(String(id));
  } catch {
    // ignore malformed storage
  }
  return fallbackSeen;
}

function getSeenSet() {
  const s = store.state.seenStatusIds;
  if (s && typeof s.has === 'function') return s;
  return loadFallbackSeen();
}

export function getStoryId(item) {
  if (!item) return '';
  return String(item.hexId || item.id || item.serializedId || '').trim();
}

export function isStorySeen(item) {
  const id = getStoryId(item);
  return Boolean(id) && getSeenSet().has(id);
}

/** Records a story as seen — LOCAL ONLY (store/localStorage), never a WhatsApp receipt. */
function recordStorySeenLocally(item) {
  const id = getStoryId(item);
  if (!id || getSeenSet().has(id)) return;
  if (typeof store.markStatusSeen === 'function') {
    store.markStatusSeen(id); // emits 'statuses' (local only)
    return;
  }
  const set = loadFallbackSeen();
  set.add(id);
  try {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(Array.from(set).slice(-2000)));
  } catch {
    // ignore quota errors
  }
  store.emit('statusesSeen', { storyId: id });
}

function getGroupItems(group) {
  return Array.isArray(group?.items) ? group.items : [];
}

/** { total, unseen, firstUnseenIndex, allSeen } for one contact's status group */
export function getStatusGroupSeenState(group) {
  const items = getGroupItems(group);
  let unseen = 0;
  let firstUnseenIndex = -1;
  items.forEach((it, idx) => {
    if (!isStorySeen(it)) {
      unseen++;
      if (firstUnseenIndex === -1) firstUnseenIndex = idx;
    }
  });
  return { total: items.length, unseen, firstUnseenIndex, allSeen: items.length > 0 && unseen === 0 };
}

/** Number of contacts that still have at least one locally-unseen story. */
export function getUnseenStatusCount() {
  const groups = Array.isArray(store.state.statuses) ? store.state.statuses : [];
  let count = 0;
  for (const g of groups) {
    if (getStatusGroupSeenState(g).unseen > 0) count++;
  }
  return count;
}

/* ==========================================================================
   Init / Open / Close
   ========================================================================== */
export function initStatusViewer({ onToast, onOpenChat } = {}) {
  if (onToast) toastFn = onToast;
  if (onOpenChat) openChatFn = onOpenChat;
  ensureHost();

  store.subscribe('statuses', () => {
    if (!viewer.open) return;
    const groups = getGroups();
    if (viewer.userIdx >= groups.length) closeStatusViewer();
  });

  document.addEventListener('keydown', (ev) => {
    if (!viewer.open) return;
    if (viewer.inputFocused) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        viewer.refs?.replyInput?.blur();
      }
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeStatusViewer();
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      step(1);
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      step(-1);
    } else if (ev.key === ' ') {
      ev.preventDefault();
      togglePause();
    }
  }, true);

  document.addEventListener('visibilitychange', () => {
    if (viewer.open && document.hidden && !viewer.paused) togglePause(true);
  });
}

function ensureHost() {
  if (hostEl && hostEl.isConnected) return hostEl;
  hostEl = document.getElementById('waStatusViewer');
  if (!hostEl) {
    hostEl = el('div', { id: 'waStatusViewer' });
    document.body.appendChild(hostEl);
  }
  hostEl.classList.add('wa-status-viewer');
  hostEl.setAttribute('role', 'dialog');
  hostEl.setAttribute('aria-modal', 'true');
  hostEl.setAttribute('aria-label', 'Visor de estados');
  if (!viewer.open) hostEl.hidden = true;
  return hostEl;
}

function getGroups() {
  return (Array.isArray(store.state.statuses) ? store.state.statuses : []).filter((g) => getGroupItems(g).length > 0);
}

function getGroupId(g) {
  return String(g?.id || g?.userId || '');
}

export function openStatusViewer(userId, startIndex = 0) {
  const groups = getGroups();
  const userIdx = groups.findIndex((g) => getGroupId(g) === String(userId || ''));
  if (userIdx < 0) {
    toastFn('Este contacto no tiene estados disponibles', true);
    return false;
  }
  ensureHost();
  const items = getGroupItems(groups[userIdx]);
  viewer.open = true;
  viewer.userIdx = userIdx;
  viewer.storyIdx = Math.max(0, Math.min(items.length - 1, Number(startIndex) || 0));
  viewer.paused = false;
  viewer.holdPaused = false;
  viewer.inputFocused = false;
  viewer.restoreFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  hostEl.hidden = false;
  buildShell();
  showCurrentStory();
  return true;
}

export function closeStatusViewer() {
  if (!viewer.open) return;
  viewer.open = false;
  stopTimer();
  const video = viewer.refs?.stage?.querySelector('video');
  if (video) {
    try { video.pause(); } catch {}
    video.removeAttribute('src');
  }
  viewer.refs = null;
  if (hostEl) {
    hostEl.replaceChildren();
    hostEl.hidden = true;
  }
  const back = viewer.restoreFocusEl;
  viewer.restoreFocusEl = null;
  if (back && back.isConnected) {
    try { back.focus(); } catch {}
  }
}

export function isStatusViewerOpen() {
  return viewer.open;
}

/* ==========================================================================
   Shell + Story Rendering
   ========================================================================== */
function iconBtn(icon, label, onClick, extraClass = '') {
  const b = el('button', {
    type: 'button',
    class: extraClass ? `wa-icon-btn ${extraClass}` : 'wa-icon-btn',
    'aria-label': label,
    title: label
  }, svgIcon(icon, 20));
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick(ev);
  });
  return b;
}

function buildShell() {
  const progress = el('div', { class: 'wa-status-progress', 'aria-hidden': 'true' });
  const avatarSlot = el('div', { class: 'wa-status-avatar-slot' });
  const nameEl = el('span', { class: 'wa-status-author-name' });
  const timeEl = el('span', { class: 'wa-status-author-time' });

  const pauseBtn = iconBtn('pause', 'Pausar', () => togglePause());
  const downloadBtn = iconBtn('download', 'Descargar en HD', () => downloadCurrent());
  const openChatBtn = iconBtn('chats', 'Abrir chat', () => openAuthorChat());
  const closeBtn = iconBtn('close', 'Cerrar', () => closeStatusViewer());

  const top = el('div', { class: 'wa-status-top' },
    iconBtn('chevronLeft', 'Volver', () => closeStatusViewer()),
    avatarSlot,
    el('div', { class: 'wa-status-author' }, nameEl, timeEl),
    el('span', { class: 'wa-status-stealth-badge', title: 'WAOS no envía confirmaciones de vista a WhatsApp' },
      svgIcon('eye', 14),
      el('span', { text: 'Modo incógnito' })
    ),
    pauseBtn,
    downloadBtn,
    openChatBtn,
    closeBtn
  );

  // Layout fallbacks inline (CSSOM, CSP-safe) until chat.css ships .wa-status-media-slot/.wa-status-reply
  const mediaSlot = el('div', {
    class: 'wa-status-media-slot',
    style: { display: 'flex', 'align-items': 'center', 'justify-content': 'center', width: '100%', height: '100%', 'min-height': '0' }
  });
  const prevBtn = el('button', { type: 'button', class: 'wa-status-nav wa-status-nav--prev', 'aria-label': 'Estado anterior' }, svgIcon('chevronLeft', 24));
  const nextBtn = el('button', { type: 'button', class: 'wa-status-nav wa-status-nav--next', 'aria-label': 'Estado siguiente' }, svgIcon('chevronRight', 24));
  prevBtn.addEventListener('click', (ev) => { ev.stopPropagation(); step(-1); });
  nextBtn.addEventListener('click', (ev) => { ev.stopPropagation(); step(1); });

  const stage = el('div', { class: 'wa-status-stage' }, prevBtn, mediaSlot, nextBtn);

  // Hold-to-pause (pointer) — releases resume; quick taps on left/right thirds navigate
  let downAt = 0;
  stage.addEventListener('pointerdown', (ev) => {
    if (ev.target instanceof Element && ev.target.closest('button, video[controls]')) return;
    downAt = Date.now();
    viewer.holdPaused = true;
    syncPausedState();
  });
  const release = (ev) => {
    if (!viewer.holdPaused) return;
    viewer.holdPaused = false;
    syncPausedState();
    const held = Date.now() - downAt;
    if (ev && ev.type === 'pointerup' && held < 220 && !(ev.target instanceof Element && ev.target.closest('button'))) {
      const r = stage.getBoundingClientRect();
      const x = ev.clientX - r.left;
      if (x < r.width * 0.3) step(-1);
      else if (x > r.width * 0.7) step(1);
    }
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointerleave', () => release(null));
  stage.addEventListener('pointercancel', () => release(null));

  const caption = el('div', { class: 'wa-status-caption', 'aria-live': 'polite' });

  const replyInput = el('input', {
    type: 'text',
    class: 'wa-text-input wa-status-reply-input',
    placeholder: 'Responder…',
    autocomplete: 'off',
    maxlength: '4096',
    'aria-label': 'Responder al estado'
  });
  const replyBtn = el('button', { type: 'button', class: 'wa-send-btn', 'aria-label': 'Enviar respuesta' }, svgIcon('send', 20));
  replyInput.addEventListener('focus', () => {
    viewer.inputFocused = true;
    syncPausedState();
  });
  replyInput.addEventListener('blur', () => {
    viewer.inputFocused = false;
    syncPausedState();
  });
  replyInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      sendReply();
    }
  });
  replyBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    sendReply();
  });
  const replyBar = el('div', {
    class: 'wa-status-reply',
    style: { display: 'flex', 'align-items': 'center', gap: '8px', width: 'min(620px, 100%)', margin: '0 auto', padding: '8px 16px calc(16px + env(safe-area-inset-bottom, 0px))' }
  }, replyInput, replyBtn);
  replyInput.style.setProperty('flex', '1');

  setChildren(hostEl, progress, top, stage, caption, replyBar);
  viewer.refs = {
    progress, avatarSlot, nameEl, timeEl, pauseBtn, downloadBtn, openChatBtn,
    stage, mediaSlot, prevBtn, nextBtn, caption, replyInput, replyBtn, fills: []
  };
}

function currentGroup() {
  return getGroups()[viewer.userIdx] || null;
}

function currentStory() {
  const g = currentGroup();
  return g ? getGroupItems(g)[viewer.storyIdx] || null : null;
}

function normalizeTs(ts) {
  const n = Number(ts) || 0;
  if (!n) return 0;
  return n < 1e11 ? n * 1000 : n;
}

function storyKind(item) {
  const t = String(item?.type || '').toLowerCase();
  const mime = String(item?.mimetype || '').toLowerCase();
  if (t === 'video' || mime.startsWith('video/')) return 'video';
  if (t === 'image' || mime.startsWith('image/')) return 'image';
  if (t === 'audio' || t === 'ptt' || mime.startsWith('audio/')) return 'audio';
  return 'text';
}

function pickTextColor(item) {
  if (item?.backgroundColor && /^#[0-9a-f]{6}$/i.test(item.backgroundColor)) return item.backgroundColor;
  const seed = getStoryId(item) || String(item?.timestamp || '');
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return TEXT_STATUS_COLORS[h % TEXT_STATUS_COLORS.length];
}

function storyText(item) {
  return String(item?.text || item?.caption || item?.body || '').trim();
}

function showCurrentStory() {
  if (!viewer.open || !viewer.refs) return;
  const group = currentGroup();
  const item = currentStory();
  if (!group || !item) {
    closeStatusViewer();
    return;
  }
  stopTimer();
  const r = viewer.refs;
  const items = getGroupItems(group);
  const gid = getGroupId(group);
  const name = group.name || group.contactName || gid.split('@')[0];

  // Segmented progress bars
  r.fills = [];
  setChildren(r.progress, items.map((_, idx) => {
    const fill = el('div', { class: 'wa-status-progress-fill' });
    r.fills.push(fill);
    return el('div', { class: idx < viewer.storyIdx ? 'wa-status-progress-seg is-done' : 'wa-status-progress-seg' }, fill);
  }));

  r.avatarSlot.replaceChildren(createAvatarNode({ chatId: gid, name, avatarUrl: group.avatarUrl, size: 'sm' }));
  r.nameEl.textContent = name;
  const ts = normalizeTs(item.timestamp);
  r.timeEl.textContent = `${ts ? formatChatListTime(ts) : ''}${ts ? ' · ' : ''}${viewer.storyIdx + 1} de ${items.length}`;
  r.replyInput.placeholder = `Responder a ${name}…`;

  const kind = storyKind(item);
  const text = storyText(item);
  r.downloadBtn.hidden = kind === 'text';
  r.prevBtn.hidden = viewer.userIdx === 0 && viewer.storyIdx === 0;
  r.nextBtn.hidden = false;

  // Release any previous video before swapping
  const oldVideo = r.mediaSlot.querySelector('video');
  if (oldVideo) {
    try { oldVideo.pause(); } catch {}
    oldVideo.removeAttribute('src');
  }

  const mediaSrc = sanitizeUrl(item.mediaUrl || (item.filename ? `/media/${encodeURIComponent(item.filename)}` : ''), 'src');
  const thumbSrc = sanitizeUrl(item.thumbBase64 || '', 'src');
  viewer.elapsedMs = 0;
  viewer.durationMs = kind === 'text' ? TEXT_DURATION_MS : IMAGE_DURATION_MS;

  if (kind === 'video' && mediaSrc) {
    const video = el('video', {
      class: 'wa-status-media',
      src: mediaSrc,
      playsinline: '',
      preload: 'auto',
      'aria-label': 'Estado de video'
    });
    if (thumbSrc) video.setAttribute('poster', thumbSrc);
    video.muted = false;
    video.addEventListener('loadedmetadata', () => {
      const d = Number(video.duration);
      if (Number.isFinite(d) && d > 0) viewer.durationMs = Math.min(MAX_VIDEO_DURATION_MS, Math.round(d * 1000));
    });
    video.addEventListener('ended', () => {
      if (viewer.open) step(1);
    });
    video.addEventListener('error', () => {
      if (thumbSrc && viewer.open && video.isConnected) {
        video.replaceWith(el('img', { class: 'wa-status-media', src: thumbSrc, alt: 'Estado' }));
      }
    }, { once: true });
    r.mediaSlot.replaceChildren(video);
    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        // Autoplay with sound blocked → retry muted
        video.muted = true;
        video.play().catch(() => {});
      });
    }
  } else if ((kind === 'image' || kind === 'video') && (mediaSrc || thumbSrc)) {
    const img = el('img', { class: 'wa-status-media', src: mediaSrc || thumbSrc, alt: text || 'Estado', decoding: 'async' });
    if (mediaSrc && thumbSrc) {
      img.addEventListener('error', () => img.setAttribute('src', thumbSrc), { once: true });
    }
    r.mediaSlot.replaceChildren(img);
  } else if (kind === 'audio' && mediaSrc) {
    const audio = el('audio', { class: 'wa-status-media', src: mediaSrc, controls: '', preload: 'auto' });
    r.mediaSlot.replaceChildren(el('div', { class: 'wa-status-text-card', style: { '--status-bg': pickTextColor(item) } }, audio));
  } else {
    r.mediaSlot.replaceChildren(
      el('div', {
        class: 'wa-status-text-card',
        style: { '--status-bg': pickTextColor(item) },
        text: text || 'Estado sin contenido disponible'
      })
    );
  }

  const showCaption = kind !== 'text' && Boolean(text);
  r.caption.textContent = showCaption ? text : '';
  r.caption.hidden = !showCaption;

  // LOCAL-ONLY seen tracking (stealth): never a WhatsApp receipt
  recordStorySeenLocally(item);

  startTimer();
}

/* ==========================================================================
   Timer / Pause / Navigation
   ========================================================================== */
function isEffectivelyPaused() {
  return viewer.paused || viewer.holdPaused || viewer.inputFocused;
}

function syncPausedState() {
  if (!viewer.refs) return;
  const paused = isEffectivelyPaused();
  const video = viewer.refs.mediaSlot.querySelector('video');
  if (video) {
    if (paused) {
      try { video.pause(); } catch {}
    } else if (video.paused && !video.ended) {
      video.play().catch(() => {});
    }
  }
  viewer.refs.pauseBtn.replaceChildren(svgIcon(viewer.paused ? 'play' : 'pause', 20));
  viewer.refs.pauseBtn.setAttribute('aria-label', viewer.paused ? 'Reanudar' : 'Pausar');
  viewer.refs.pauseBtn.title = viewer.paused ? 'Reanudar' : 'Pausar';
  viewer.lastTick = performance.now();
}

function togglePause(force = null) {
  viewer.paused = force === null ? !viewer.paused : Boolean(force);
  syncPausedState();
}

function startTimer() {
  stopTimer();
  viewer.lastTick = performance.now();
  const tick = (now) => {
    if (!viewer.open || !viewer.refs) return;
    const dt = Math.max(0, now - viewer.lastTick);
    viewer.lastTick = now;
    const video = viewer.refs.mediaSlot.querySelector('video');
    if (!isEffectivelyPaused()) {
      if (video && Number.isFinite(video.duration) && video.duration > 0) {
        viewer.elapsedMs = Math.min(viewer.durationMs, video.currentTime * 1000);
      } else {
        viewer.elapsedMs += dt;
      }
    }
    const pct = Math.max(0, Math.min(100, (viewer.elapsedMs / Math.max(1, viewer.durationMs)) * 100));
    const fill = viewer.refs.fills[viewer.storyIdx];
    if (fill) fill.style.width = `${pct}%`;
    if (viewer.elapsedMs >= viewer.durationMs && !(video && !video.ended && Number.isFinite(video.duration))) {
      step(1);
      return;
    }
    viewer.rafId = requestAnimationFrame(tick);
  };
  viewer.rafId = requestAnimationFrame(tick);
}

function stopTimer() {
  if (viewer.rafId) cancelAnimationFrame(viewer.rafId);
  viewer.rafId = 0;
}

function step(delta) {
  if (!viewer.open) return;
  const groups = getGroups();
  const group = groups[viewer.userIdx];
  if (!group) {
    closeStatusViewer();
    return;
  }
  const items = getGroupItems(group);
  const next = viewer.storyIdx + delta;

  if (next >= 0 && next < items.length) {
    viewer.storyIdx = next;
  } else if (next >= items.length) {
    if (viewer.userIdx + 1 >= groups.length) {
      closeStatusViewer();
      return;
    }
    viewer.userIdx += 1;
    const st = getStatusGroupSeenState(groups[viewer.userIdx]);
    viewer.storyIdx = st.firstUnseenIndex >= 0 ? st.firstUnseenIndex : 0;
  } else {
    if (viewer.userIdx === 0) {
      viewer.storyIdx = 0;
    } else {
      viewer.userIdx -= 1;
      viewer.storyIdx = Math.max(0, getGroupItems(groups[viewer.userIdx]).length - 1);
    }
  }
  viewer.paused = false;
  if (viewer.refs) viewer.refs.pauseBtn.replaceChildren(svgIcon('pause', 20));
  showCurrentStory();
}

/* ==========================================================================
   Actions: HD download, open chat, 1:1 reply
   ========================================================================== */
async function downloadCurrent() {
  const item = currentStory();
  if (!item) return;
  const kind = storyKind(item);
  if (kind === 'text') {
    toastFn('Este estado es solo de texto');
    return;
  }
  togglePause(true);
  toastFn('Descargando estado en HD…');
  let url = sanitizeUrl(item.mediaUrl || '', 'href');
  try {
    // Server-side persist from WAOS vault/live session (no view receipt involved)
    const res = await downloadStatusMedia(item.id || item.serializedId || item.hexId);
    const candidate = sanitizeUrl(res?.mediaUrl || res?.url || '', 'href');
    if (candidate) url = candidate;
  } catch (err) {
    if (!url) {
      toastFn(`No se pudo descargar: ${err.message}`, true);
      return;
    }
  }
  if (!url) {
    toastFn('Media no disponible (pudo expirar en WhatsApp)', true);
    return;
  }
  const ext = kind === 'video' ? 'mp4' : (kind === 'audio' ? 'ogg' : 'jpg');
  const a = el('a', { href: url, download: `waos_estado_${Date.now()}.${ext}`, hidden: true });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function openAuthorChat() {
  const group = currentGroup();
  if (!group) return;
  const chatId = getGroupId(group);
  closeStatusViewer();
  if (openChatFn) {
    openChatFn(chatId);
  } else {
    store.setActiveChat(chatId);
  }
}

async function sendReply() {
  const r = viewer.refs;
  const group = currentGroup();
  const item = currentStory();
  if (!r || !group || !item) return;
  const text = r.replyInput.value.trim();
  if (!text) return;
  const chatId = getGroupId(group);
  const name = group.name || group.contactName || chatId.split('@')[0];
  r.replyInput.value = '';
  r.replyBtn.disabled = true;
  const storyText_ = storyText(item);
  const kind = storyKind(item);
  try {
    await sendTextMessage(chatId, text, {
      // v1 parity (replyToWaosStatusStory): quote the status message when WA still has it
      quotedMessageId: item.id || item.serializedId || undefined,
      quotedMsg: {
        id: item.id || item.serializedId || '',
        hexId: item.hexId || '',
        body: storyText_ || (kind === 'video' ? 'Video de estado' : kind === 'image' ? 'Foto de estado' : 'Estado'),
        author: name,
        fromMe: false,
        isStatus: true
      }
    });
    toastFn(`Respuesta enviada a ${name}`);
  } catch (err) {
    r.replyInput.value = text;
    toastFn(`Error enviando respuesta: ${err.message}`, true);
  } finally {
    if (viewer.refs) viewer.refs.replyBtn.disabled = false;
  }
}
