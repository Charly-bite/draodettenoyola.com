/**
 * views/bubble.js — WDS 2026 WhatsApp Message Bubble Renderer & Incremental Patcher.
 *
 * - X1: Inline floated time+ticks after text via CSS ::after spacer
 * - X2: Exact WhatsApp curved fill tail flush at y=0
 * - X5: Author-tinted quote bar, hides raw "Me", media icon/thumb quote preview
 * - X6: 3px media padding, native video controls (no extra bar), right-aligned outgoing sticker time
 * - X7: PTT avatar+mic + inline bubble meta inside duration subrow
 * - W4: Failed ack:-1 red alert tick + clickable retry button (data-action="retry-msg")
 * - Y1: Rebuilds bubble cleanly when body / delete / reveal / edit state changes
 * - WDS 2026: hover quick-react + chevron menu, reaction chips, non-destructive delete tombstone
 *   with "Ver original" vault toggle (text-node only), @mention names, view-once / forwarded /
 *   edited / starred markers, link preview card, large emoji, group mini-avatars, albums,
 *   multi-select checkboxes.
 *
 * Strict CSP: DOM nodes + textContent only, no inline handlers. All interactions are exposed as
 * data-action attributes (see chat.js handleChatAction for the dispatcher).
 */

import {
  createAvatarNode,
  createBubbleTailSvg,
  createTickNode,
  describeMediaPreview,
  el,
  extractFirstUrl,
  formatAuthorDisplay,
  formatTime,
  hashColor,
  isLargeEmojiOnly,
  renderWhatsAppText,
  splitMediaTokens,
  svgIcon
} from '../dom.js';
import { createPttPlayerCard, pauseActivePtt } from '../media/ptt-player.js';

const PLACEHOLDER_RE = /^\[(MEDIA_OMITTED|image|photo|sticker|audio|ptt|voice note|video|document)\]$/i;

/** Hover quick-react emojis (WhatsApp Web default set). */
export const QUICK_REACTIONS = Object.freeze(['👍', '❤️', '😂', '😮', '😢', '🙏']);

/** Own text messages are editable for 15 minutes (WhatsApp rule). */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

function isStickerMedia(mediaItem, msgType) {
  return Boolean(
    msgType === 'sticker' ||
    mediaItem.sendAsSticker ||
    mediaItem.mime.includes('webp') ||
    String(mediaItem.filename || '').toLowerCase().endsWith('.webp')
  );
}

/** Default MIME/extension per WhatsApp media type (used when SQLite only kept a placeholder body). */
const MEDIA_TYPE_DEFAULTS = Object.freeze({
  image: { mime: 'image/jpeg', ext: 'jpg' },
  sticker: { mime: 'image/webp', ext: 'webp' },
  video: { mime: 'video/mp4', ext: 'mp4' },
  gif: { mime: 'video/mp4', ext: 'mp4' },
  ptt: { mime: 'audio/ogg; codecs=opus', ext: 'ogg' },
  audio: { mime: 'audio/ogg', ext: 'ogg' },
  document: { mime: 'application/octet-stream', ext: 'bin' }
});

const MIME_EXT = Object.freeze({
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'application/pdf': 'pdf', 'application/zip': 'zip'
});

const BARE_PLACEHOLDER_RE = /^\[(MEDIA_OMITTED|image|photo|sticker|audio|ptt|voice note|video|gif|document)\]$/i;
const AUDIO_TRANSCRIPT_RE = /^\[AUDIO[^\]:]*:\s*"([\s\S]*)"\]$/i;
const SAFE_FILE_RE = /^[A-Za-z0-9_.-]+$/;

/** true for bodies that are a raw base64 thumbnail (wwebjs stores the JPEG thumb as body). */
export function looksLikeBase64Thumb(text) {
  const s = String(text || '').trim();
  return s.length >= 120 && !/\s/.test(s) && /^[A-Za-z0-9+/=]+$/.test(s);
}

/**
 * Turns a SQLite placeholder body into { text, transcript, docName } for media types.
 * Non-media types are returned untouched.
 */
export function cleanMediaBody(body, type) {
  const s = String(body || '').trim();
  const out = { text: s, transcript: null, docName: null, thumb: null };
  if (!MEDIA_TYPE_DEFAULTS[type]) return out;
  if (BARE_PLACEHOLDER_RE.test(s)) { out.text = ''; return out; }
  const tr = s.match(AUDIO_TRANSCRIPT_RE);
  if (tr) { out.text = ''; out.transcript = tr[1].trim() || null; return out; }
  if (looksLikeBase64Thumb(s)) {
    out.text = '';
    // JPEG thumbnail (wwebjs keeps it as body): instant blurred preview while the full file loads
    if (s.startsWith('/9j/') && s.length <= 16000) out.thumb = `data:image/jpeg;base64,${s}`;
    return out;
  }
  if (type === 'document' && s && !/[\r\n]/.test(s) &&/\.[A-Za-z0-9]{1,6}$/.test(s)) {
    out.docName = s;
    out.text = '';
  }
  return out;
}

function extFromName(name) {
  const m = String(name || '').match(/\.([A-Za-z0-9]{1,6})$/);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Media items of a message: body [MEDIA:] tokens, else structured mediaInfo,
 * else (SQLite placeholder rows) an on-demand `/media/<hexId>.<ext>` URL that the
 * server resolves from disk → pure-Node decrypt (media_key) → CDP fallback.
 */
export function getMessageMedia(msg) {
  const { media, text } = splitMediaTokens(msg.body);
  if (media.length > 0) return { media, text };

  const info = msg.mediaInfo || null;
  const type = String(msg.type || '').toLowerCase();
  const typeDef = MEDIA_TYPE_DEFAULTS[type] || null;
  const cleaned = cleanMediaBody(text, type);

  if (info && (info.objectUrl || info.url || info.filename)) {
    const url = info.objectUrl || info.url || `/media/${encodeURIComponent(info.filename)}`;
    media.push({
      mime: String(info.mimetype || info.mime || typeDef?.mime || 'application/octet-stream').toLowerCase(),
      filename: String(info.filename || cleaned.docName || 'archivo'),
      url,
      sendAsSticker: Boolean(info.sendAsSticker),
      sendAsVoice: Boolean(info.sendAsVoice),
      transcript: cleaned.transcript,
      thumb: cleaned.thumb
    });
    return { media, text: cleaned.text };
  }

  const hexId = String(msg.hexId || '');
  const file = info && typeof info.file === 'string' && SAFE_FILE_RE.test(info.file) ? info.file : '';
  const canSynthesize = typeDef && (file || (hexId && !hexId.startsWith('opt_') && SAFE_FILE_RE.test(hexId)));
  if (!canSynthesize || msg.revoked) return { media, text: cleaned.text };

  const mime = String(info?.mime || typeDef.mime).toLowerCase();
  let ext = extFromName(file);
  if (!ext) {
    ext = type === 'document'
      ? (extFromName(cleaned.docName) || MIME_EXT[mime.split(';')[0].trim()] || typeDef.ext)
      : (MIME_EXT[mime.split(';')[0].trim()] || typeDef.ext);
  }
  const served = file || `${hexId}.${ext}`;
  media.push({
    mime,
    filename: cleaned.docName || served,
    url: `/media/${encodeURIComponent(served)}`,
    sendAsSticker: type === 'sticker',
    sendAsVoice: type === 'ptt',
    transcript: cleaned.transcript,
    thumb: cleaned.thumb,
    onDemand: !file
  });
  return { media, text: cleaned.text };
}

/** true when msg is a single captionless photo/video eligible for album grouping. */
export function isAlbumCandidate(msg) {
  if (!msg || msg.isDeleted || msg.revoked || msg.isViewOnce || msg.quotedMsg) return false;
  const { media, text } = getMessageMedia(msg);
  if (media.length !== 1 || text) return false;
  const m = media[0];
  return (m.mime.startsWith('image/') && !isStickerMedia(m, msg.type)) || m.mime.startsWith('video/');
}

/** Own, undeleted, text-only message younger than 15 minutes. */
export function canEditMessage(msg, now = Date.now()) {
  if (!msg || !msg.fromMe || msg.isDeleted || msg.revoked || !msg.hexId || msg.hexId.startsWith('opt_')) return false;
  const { media, text } = getMessageMedia(msg);
  if (media.length > 0 || !text) return false;
  return now - Number(msg.ts || 0) < EDIT_WINDOW_MS;
}

/**
 * Media that WhatsApp's CDN no longer serves (old/expired) answers 404/5xx: swap the
 * broken element's clickable wrapper for a neutral placeholder chip instead of a broken icon.
 */
function attachMediaErrorFallback(node, icon, label) {
  node.addEventListener('error', () => {
    const wrap = node.closest('.wa-media-sticker-btn, .wa-media-photo-btn, .wa-media-video-wrap') || node;
    const chip = el('span', { class: 'wa-media-placeholder wa-media-unavailable' }, svgIcon(icon, 14), el('span', { text: label }));
    const bubble = wrap.closest('.wa-bubble');
    if (bubble) bubble.classList.remove('is-sticker', 'is-media');
    wrap.replaceWith(chip);
  }, { once: true });
}

function buildMediaBlock(item, msg, { chatId, chatAvatarUrl, inlinePttMeta }) {
  if (isStickerMedia(item, msg.type)) {
    const img = el('img', {
      class: 'wa-media-sticker',
      src: item.url,
      alt: 'Sticker',
      loading: 'lazy',
      decoding: 'async'
    });
    attachMediaErrorFallback(img, 'sticker', 'Sticker no disponible');
    return el('button', {
      type: 'button',
      class: 'wa-media-sticker-btn',
      dataset: { action: 'open-lightbox', url: item.url, kind: 'image', title: item.filename, msgKey: msg.key },
      title: 'Ampliar sticker'
    }, img);
  }

  if (item.mime.startsWith('image/')) {
    const img = el('img', {
      class: 'wa-media-photo',
      src: item.url,
      alt: 'Imagen',
      loading: 'lazy',
      decoding: 'async'
    });
    attachMediaErrorFallback(img, 'image', 'Foto no disponible');
    if (item.thumb) {
      img.classList.add('is-loading');
      img.addEventListener('load', () => img.classList.remove('is-loading'), { once: true });
    }
    return el('button', {
      type: 'button',
      class: item.thumb ? 'wa-media-photo-btn has-thumb' : 'wa-media-photo-btn',
      style: item.thumb ? { 'background-image': `url("${item.thumb}")` } : undefined,
      dataset: { action: 'open-lightbox', url: item.url, kind: 'image', title: item.filename, msgKey: msg.key },
      title: 'Abrir imagen en visor'
    }, img);
  }

  if (item.mime.startsWith('video/')) {
    // X6: Native video controls only + subtle corner lightbox expand icon
    const video = el('video', {
      class: 'wa-media-video',
      src: item.url,
      controls: true,
      // With a poster nothing is downloaded until play; without one fetch just the metadata
      preload: item.thumb ? 'none' : 'metadata',
      poster: item.thumb || undefined,
      playsinline: true
    });
    video.addEventListener('play', () => pauseActivePtt(null));
    attachMediaErrorFallback(video, 'video', 'Video no disponible');

    return el('div', { class: 'wa-media-video-wrap' },
      video,
      el('button', {
        type: 'button',
        class: 'wa-video-expand-btn',
        dataset: { action: 'open-lightbox', url: item.url, kind: 'video', title: item.filename, msgKey: msg.key },
        title: 'Ver en visor',
        'aria-label': 'Expandir video'
      }, svgIcon('expand', 14))
    );
  }

  if (item.mime.startsWith('audio/') || item.sendAsVoice || msg.type === 'ptt') {
    return createPttPlayerCard({
      url: item.url,
      filename: item.filename,
      chatId,
      fromMe: msg.fromMe,
      senderName: msg.author,
      avatarUrl: chatAvatarUrl,
      waveform: msg.waveform,
      initialTranscript: msg.transcript || item.transcript || null,
      inlineMetaNode: inlinePttMeta
    });
  }

  // Document / generic file
  return el('div', { class: 'wa-media-doc' },
    svgIcon('file', 22),
    el('div', { class: 'wa-media-doc-meta' },
      el('div', { class: 'wa-media-doc-name', text: item.filename }),
      el('a', {
        href: item.url,
        download: item.filename,
        target: '_blank',
        rel: 'noopener noreferrer',
        class: 'wa-media-doc-link',
        text: 'Descargar'
      })
    )
  );
}

function buildPlaceholderBadge(text) {
  const lower = text.toLowerCase();
  let icon = 'image';
  let label = 'Archivo multimedia';
  if (lower.includes('sticker')) { icon = 'sticker'; label = 'Sticker'; }
  else if (lower.includes('audio') || lower.includes('ptt') || lower.includes('voice')) { icon = 'mic'; label = 'Nota de voz'; }
  else if (lower.includes('video')) { icon = 'video'; label = 'Video'; }
  else if (lower.includes('document')) { icon = 'file'; label = 'Documento'; }
  else if (lower.includes('photo') || lower.includes('image')) { icon = 'image'; label = 'Foto'; }
  return el('span', { class: 'wa-media-placeholder' }, svgIcon(icon, 14), el('span', { text: label }));
}

export function createDatePillRow(dateKey, label) {
  return el('div', {
    class: 'wa-date-row',
    dataset: { key: `date:${dateKey}` }
  }, el('span', { class: 'wa-date-pill', text: label }));
}

export function createUnreadDividerRow(count) {
  const label = count === 1 ? '1 mensaje no leído' : `${count} mensajes no leídos`;
  return el('div', {
    class: 'wa-unread-divider',
    dataset: { key: '__unread_divider__' }
  }, el('span', { class: 'wa-unread-divider-pill', text: label }));
}

function createMetaChildren(msg) {
  const children = [];
  let starSlot = null;
  if (msg.starred) {
    starSlot = el('span', { class: 'wa-meta-star', title: 'Destacado', 'aria-label': 'Destacado' }, svgIcon('star-filled', 11));
    children.push(starSlot);
  }
  if (msg.editedTs && !msg.isDeleted) {
    children.push(el('span', { class: 'wa-meta-edited', text: 'Editado', title: `Editado ${formatTime(msg.editedTs)}` }));
  }
  if (msg.isAutoReply) {
    const glyphTitle = msg.source && msg.source.startsWith('worker:')
      ? `Enviado por ${msg.source}`
      : 'Enviado por WAOS IA';
    children.push(el('span', { class: 'wa-ai-glyph', title: glyphTitle }, svgIcon('sparkle', 10)));
  }
  const timeNode = el('span', { class: 'wa-bubble-time', text: formatTime(msg.ts) });
  children.push(timeNode);

  let tickSlot = null;
  let retryBtn = null;
  if (msg.fromMe && !msg.isDeleted) {
    tickSlot = createTickNode(msg.ack);
    children.push(tickSlot);
    if (msg.ack === -1) {
      retryBtn = el('button', {
        type: 'button',
        class: 'wa-retry-btn',
        dataset: { action: 'retry-msg', msgKey: msg.key },
        title: msg.errorText || 'Reintentar envío',
        text: 'Reintentar'
      });
      children.push(retryBtn);
    }
  }
  return { children, tickSlot, retryBtn, starSlot, timeNode };
}

/* ==========================================================================
   Reactions
   ========================================================================== */
function isSelfSender(senderId, selfIds) {
  const id = String(senderId || '');
  if (!id) return false;
  if (id === 'me') return true;
  return Array.isArray(selfIds) && selfIds.some((s) => s && String(s) === id);
}

/** Group reactions by emoji → [{ emoji, count, mine, senders[] }] in first-seen order. */
export function groupReactions(reactions, selfIds = []) {
  const groups = new Map();
  for (const r of Array.isArray(reactions) ? reactions : []) {
    if (!r || !r.emoji) continue;
    let g = groups.get(r.emoji);
    if (!g) {
      g = { emoji: r.emoji, count: 0, mine: false, senders: [] };
      groups.set(r.emoji, g);
    }
    g.count++;
    g.senders.push(r.senderId);
    if (isSelfSender(r.senderId, selfIds)) g.mine = true;
  }
  return Array.from(groups.values());
}

/** The emoji the current account reacted with ('' when none). */
export function getOwnReaction(msg, selfIds = []) {
  const own = (msg?.reactions || []).find((r) => isSelfSender(r.senderId, selfIds));
  return own ? own.emoji : '';
}

function reactionsSig(msg) {
  return (msg.reactions || []).map((r) => `${r.senderId}:${r.emoji}`).join(',');
}

/** Reaction chips under the bubble (null when there are none). */
export function createReactionChips(msg, selfIds = []) {
  const groups = groupReactions(msg.reactions, selfIds);
  if (groups.length === 0) return null;
  return el('div', { class: 'wa-reactions', role: 'group', 'aria-label': 'Reacciones' },
    groups.map((g) => el('button', {
      type: 'button',
      class: g.mine ? 'wa-reaction-chip is-mine' : 'wa-reaction-chip',
      dataset: { action: 'reaction-chip', msgKey: msg.key, emoji: g.emoji, mine: g.mine ? '1' : '0' },
      title: g.mine ? 'Tu reacción — clic para quitarla' : 'Ver quién reaccionó',
      'aria-label': `${g.emoji} ${g.count}`
    },
      el('span', { text: g.emoji }),
      g.count > 1 ? el('span', { class: 'wa-reaction-count', text: String(g.count) }) : null
    ))
  );
}

/** Floating quick-react bar (👍 ❤️ 😂 😮 😢 🙏 +) anchored to a bubble. */
export function createReactBar(msg, selfIds = []) {
  const own = getOwnReaction(msg, selfIds);
  return el('div', { class: 'wa-react-bar', role: 'menu', 'aria-label': 'Reaccionar' },
    QUICK_REACTIONS.map((emoji) => el('button', {
      type: 'button',
      role: 'menuitem',
      class: emoji === own ? 'wa-react-bar-btn is-selected' : 'wa-react-bar-btn',
      dataset: { action: 'msg-react', msgKey: msg.key, emoji },
      title: emoji === own ? 'Quitar reacción' : `Reaccionar ${emoji}`,
      text: emoji
    })),
    el('button', {
      type: 'button',
      role: 'menuitem',
      class: 'wa-react-bar-more',
      dataset: { action: 'msg-react-more', msgKey: msg.key },
      title: 'Más reacciones',
      'aria-label': 'Más reacciones'
    }, svgIcon('plus', 18))
  );
}

/* ==========================================================================
   Deleted (non-destructive) tombstone + vault reveal
   ========================================================================== */
function buildDeletedBlock(msg, revealed) {
  const nodes = [
    el('div', { class: 'wa-deleted-msg' },
      svgIcon('alert', 14),
      el('span', { text: msg.fromMe ? 'Eliminaste este mensaje' : 'Se eliminó este mensaje' })
    )
  ];
  const { media, text } = getMessageMedia(msg);
  const archived = text || (media.length > 0 ? describeMediaPreview(msg.body, msg.type).label : '');
  if (!archived) return nodes;

  if (revealed) {
    // Vault reveal: plain text node only (never markdown/HTML) — Review Focus #3
    nodes.push(el('div', { class: 'wa-vault-callout' },
      el('div', { class: 'wa-vault-callout-head' }, svgIcon('unlock', 12), el('span', { text: 'Original archivado · WAOS Vault' })),
      el('div', { class: 'wa-vault-callout-body', text: archived })
    ));
  }
  nodes.push(el('button', {
    type: 'button',
    class: 'wa-vault-reveal-btn',
    dataset: { action: 'toggle-vault-reveal', msgKey: msg.key },
    'aria-pressed': revealed ? 'true' : 'false',
    title: revealed ? 'Ocultar el contenido original' : 'Ver el contenido original archivado'
  }, svgIcon(revealed ? 'lock' : 'eye', 13), el('span', { text: revealed ? 'Ocultar original' : 'Ver original' })));
  return nodes;
}

/* ==========================================================================
   Link preview card (lightweight: host + path, optional server metadata)
   ========================================================================== */
function buildLinkPreview(msg, text) {
  const href = extractFirstUrl(text);
  if (!href) return null;
  let host = '';
  let path = '';
  try {
    const u = new URL(href);
    host = u.hostname.replace(/^www\./, '');
    path = decodeURIComponent(u.pathname + u.search).replace(/\/$/, '');
  } catch {
    return null;
  }
  const meta = msg.linkPreview || {};
  const title = String(meta.title || '').trim() || (path && path !== '/' ? `${host}${path}`.slice(0, 120) : host);
  const desc = String(meta.description || '').trim();
  const thumb = meta.thumbnailUrl || meta.image || null;
  return el('a', {
    class: 'wa-link-preview',
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: href
  },
    thumb ? el('img', { class: 'wa-link-preview-img', src: thumb, alt: '', loading: 'lazy' }) : null,
    el('span', { class: 'wa-link-preview-body' },
      el('span', { class: 'wa-link-preview-title', text: title }),
      desc ? el('span', { class: 'wa-link-preview-desc', text: desc }) : null,
      el('span', { class: 'wa-link-preview-host', text: host })
    )
  );
}

/* ==========================================================================
   Shared row chrome: hover actions, quick react, sender avatar, select check
   ========================================================================== */
function buildHoverActions(msg) {
  return el('div', { class: 'wa-bubble-hover-actions' },
    msg.isDeleted
      ? null
      : el('button', {
          type: 'button',
          class: 'wa-bubble-act-btn',
          dataset: { action: 'reply-msg', msgKey: msg.key },
          title: 'Responder',
          'aria-label': 'Responder mensaje'
        }, svgIcon('reply', 14)),
    msg.deletedScope === 'everyone' || String(msg.hexId || '').startsWith('opt_')
      ? null
      : el('button', {
          type: 'button',
          class: 'wa-bubble-act-btn wa-bubble-act-btn--danger',
          dataset: { action: 'msg-delete', msgKey: msg.key },
          title: 'Eliminar (Supr)',
          'aria-label': 'Eliminar mensaje'
        }, svgIcon('trash', 14)),
    el('button', {
      type: 'button',
      class: 'wa-bubble-act-btn',
      dataset: { action: 'msg-menu', msgKey: msg.key },
      title: 'Menú del mensaje',
      'aria-label': 'Menú del mensaje',
      'aria-haspopup': 'menu'
    }, svgIcon('chevronDown', 16))
  );
}

function buildQuickReactBtn(msg) {
  if (msg.isDeleted) return null;
  return el('button', {
    type: 'button',
    class: 'wa-quick-react',
    dataset: { action: 'msg-quick-react', msgKey: msg.key },
    title: 'Reaccionar',
    'aria-label': 'Reaccionar al mensaje',
    'aria-haspopup': 'menu'
  }, svgIcon('react', 18));
}

function buildSenderAvatar(msg, show) {
  const style = { width: '28px', height: '28px', flex: '0 0 28px', 'margin-right': '6px', 'align-self': 'flex-start', 'font-size': '11px' };
  if (!show) return el('span', { class: 'wa-msg-sender-avatar is-spacer', 'aria-hidden': 'true', style });
  const node = createAvatarNode({ chatId: msg.authorId || msg.author, name: msg.author, avatarUrl: msg.authorAvatarUrl || null, size: 'sm' });
  node.classList.add('wa-msg-sender-avatar');
  for (const [k, v] of Object.entries(style)) node.style.setProperty(k, v);
  return node;
}

function buildSelectCheck() {
  return el('span', { class: 'wa-select-check', 'aria-hidden': 'true', text: '✓' });
}

/** Toggle multi-select presentation on an existing row (no rebuild). */
export function applySelectionState(row, selecting, selected) {
  if (!row || !row.classList) return;
  row.classList.toggle('is-selected', Boolean(selecting && selected));
  const existing = row._refs?.selectCheck || null;
  if (selecting && !existing) {
    const check = buildSelectCheck();
    row.insertBefore(check, row.firstChild);
    if (row._refs) row._refs.selectCheck = check;
  } else if (!selecting && existing) {
    existing.remove();
    row._refs.selectCheck = null;
  }
  row.setAttribute('aria-selected', selecting && selected ? 'true' : 'false');
}

function richSig(msg, opts) {
  return [
    msg.revoked ? 1 : 0,
    msg.body,
    msg.mediaInfo?.objectUrl || '',
    msg.mediaInfo?.filename || '',
    msg.deletedScope || '',
    opts.revealed ? 1 : 0,
    msg.editedTs || 0,
    msg.isForwarded ? 1 : 0,
    msg.isViewOnce ? 1 : 0,
    msg.isAutoReply ? 1 : 0,
    opts.mentionSig || '',
    opts.showSenderAvatar ? 1 : 0
  ].join('|');
}

function finishRow(row, bubble, { msg, selfIds, selecting, selected, extraRefs }) {
  const reactionsNode = createReactionChips(msg, selfIds);
  const col = el('div', { class: 'wa-msg-col' }, bubble, reactionsNode);
  row.appendChild(col);
  row._refs = {
    ...extraRefs,
    bubble,
    col,
    reactionsNode,
    reactionsSig: reactionsSig(msg),
    starred: Boolean(msg.starred),
    selectCheck: null
  };
  if (selecting) applySelectionState(row, true, selected);
  return row;
}

/**
 * createBubbleRow(msg, opts)
 * opts (all optional, existing callers unchanged):
 *   isFirstInGroup, isGroupChat, chatId, chatAvatarUrl,
 *   revealed (vault reveal open), selfIds (own sender JIDs for "mine" reactions),
 *   mentionResolver(digits) → name|null, mentionSig (cache-buster when names change),
 *   showSenderAvatar (group mini-avatar column), selecting, selected.
 */
export function createBubbleRow(msg, {
  isFirstInGroup = true,
  isGroupChat = false,
  chatId = '',
  chatAvatarUrl = null,
  revealed = false,
  selfIds = [],
  mentionResolver = null,
  mentionSig = '',
  showSenderAvatar = null,
  selecting = false,
  selected = false
} = {}) {
  const { media, text } = getMessageMedia(msg);
  const isDeletedEveryone = msg.deletedScope === 'everyone';
  const showMedia = !msg.revoked && !isDeletedEveryone;
  const withAvatarCol = showSenderAvatar ?? (isGroupChat && !msg.fromMe);

  const pureSticker = showMedia && media.length === 1 && !text && isStickerMedia(media[0], msg.type);
  const purePtt = showMedia && media.length === 1 && !text && (media[0].mime.startsWith('audio/') || media[0].sendAsVoice || msg.type === 'ptt');
  const hasPhotoOrVideo = showMedia && media.some((m) => (m.mime.startsWith('image/') && !isStickerMedia(m, msg.type)) || m.mime.startsWith('video/'));
  const largeEmoji = showMedia && !msg.isDeleted && media.length === 0 && !msg.quotedMsg && !msg.isForwarded && isLargeEmojiOnly(text);

  const rowClasses = [
    'wa-msg-row',
    msg.fromMe ? 'is-out' : 'is-in',
    isFirstInGroup ? 'is-group-first' : '',
    msg.isDeleted ? 'is-deleted' : ''
  ].filter(Boolean).join(' ');

  const bubbleClasses = [
    'wa-bubble',
    pureSticker ? 'is-sticker' : '',
    hasPhotoOrVideo && !pureSticker ? 'is-media' : '',
    hasPhotoOrVideo && !text && !msg.quotedMsg ? 'is-captionless' : '',
    largeEmoji ? 'is-large-emoji' : '',
    msg.isAutoReply ? 'has-ai-glyph' : ''
  ].filter(Boolean).join(' ');

  const bubbleChildren = [];

  if (isFirstInGroup && !pureSticker && !largeEmoji) {
    bubbleChildren.push(createBubbleTailSvg(msg.fromMe));
  }

  if (isGroupChat && !msg.fromMe && isFirstInGroup && msg.author) {
    bubbleChildren.push(el('div', {
      class: 'wa-bubble-sender',
      style: { color: hashColor(msg.author) },
      text: msg.author
    }));
  }

  bubbleChildren.push(buildHoverActions(msg));
  const quickReact = buildQuickReactBtn(msg);
  if (quickReact) bubbleChildren.push(quickReact);

  if (msg.isForwarded && !msg.isDeleted) {
    bubbleChildren.push(el('div', { class: 'wa-bubble-forwarded' }, svgIcon('forward', 13), el('span', { text: 'Reenviado' })));
  }

  // X5: Author-tinted quoted reply bar with media icon/thumb fallback & zero raw "Me"
  if (!isDeletedEveryone && msg.quotedMsg && (msg.quotedMsg.body || msg.quotedMsg.author || msg.quotedMsg.type)) {
    const qAuthor = formatAuthorDisplay(msg.quotedMsg.author, Boolean(msg.quotedMsg.fromMe));
    const qDesc = describeMediaPreview(msg.quotedMsg.body || '', msg.quotedMsg.type || '');
    const qAccent = hashColor(qAuthor === 'Tú' ? 'me' : qAuthor);

    bubbleChildren.push(el('button', {
      type: 'button',
      class: 'wa-quote-box',
      style: { '--quote-accent': qAccent },
      dataset: {
        action: 'jump-quote',
        quoteHex: msg.quotedHex || msg.quotedMsg.hexId || '',
        quoteBody: String(msg.quotedMsg.body || '').slice(0, 80)
      },
      title: 'Ir al mensaje citado'
    },
      el('span', { class: 'wa-quote-content' },
        el('span', { class: 'wa-quote-author', text: qAuthor }),
        el('span', { class: 'wa-quote-text' },
          qDesc.icon ? svgIcon(qDesc.icon, 13) : null,
          el('span', { class: 'wa-quote-text-body', text: qDesc.label || 'Mensaje' })
        )
      ),
      qDesc.thumbUrl
        ? el('img', { class: 'wa-quote-thumb', src: qDesc.thumbUrl, alt: '', loading: 'lazy' })
        : null
    ));
  }

  const metaParts = createMetaChildren(msg);
  let metaContainer = null;

  // View-once: never inline the media; show a badge that opens the viewer explicitly
  const viewOnceGate = msg.isViewOnce && showMedia && media.length > 0;

  const mediaCards = [];
  if (viewOnceGate) {
    bubbleChildren.push(el('button', {
      type: 'button',
      class: 'wa-media-placeholder wa-viewonce-btn',
      dataset: { action: 'open-view-once', msgKey: msg.key, url: media[0].url, kind: media[0].mime.startsWith('video/') ? 'video' : 'image' },
      title: 'Ver una vez'
    }, svgIcon('eye', 14), el('span', { text: media[0].mime.startsWith('video/') ? 'Video · Ver una vez' : 'Foto · Ver una vez' })));
  } else if (showMedia) {
    for (const m of media) {
      let inlinePttMeta = null;
      if (purePtt) {
        metaContainer = el('span', { class: 'wa-ptt-inline-meta' }, metaParts.children);
        inlinePttMeta = metaContainer;
      }
      const card = buildMediaBlock(m, msg, { chatId, chatAvatarUrl, inlinePttMeta });
      mediaCards.push(card);
      bubbleChildren.push(card);
    }
  } else if (msg.isViewOnce && !msg.isDeleted && !text) {
    bubbleChildren.push(el('span', { class: 'wa-media-placeholder' }, svgIcon('eye', 14), el('span', { text: 'Ver una vez' })));
  }

  // Message text body (100% safe DOM markdown via TextNode/Element nodes)
  if (isDeletedEveryone) {
    bubbleChildren.push(...buildDeletedBlock(msg, revealed));
  } else if (msg.revoked) {
    bubbleChildren.push(el('div', { class: 'wa-deleted-msg' }, svgIcon('alert', 14), el('span', { text: 'Se eliminó este mensaje' })));
  } else if (text) {
    if (media.length === 0 && PLACEHOLDER_RE.test(text)) {
      bubbleChildren.push(buildPlaceholderBadge(text));
    } else {
      if (media.length === 0) {
        const preview = buildLinkPreview(msg, text);
        if (preview) bubbleChildren.push(preview);
      }
      const textEl = el('div', { class: largeEmoji ? 'wa-bubble-text wa-large-emoji' : 'wa-bubble-text' });
      textEl.appendChild(renderWhatsAppText(text, { mentionResolver: typeof mentionResolver === 'function' ? mentionResolver : undefined }));
      bubbleChildren.push(textEl);
    }
  }

  if (!purePtt || viewOnceGate || isDeletedEveryone) {
    metaContainer = el('div', { class: 'wa-bubble-meta' }, metaParts.children);
    bubbleChildren.push(metaContainer);
  }

  const bubble = el('div', { class: bubbleClasses }, bubbleChildren);
  const row = el('div', {
    class: rowClasses,
    dataset: {
      key: msg.key,
      hex: msg.hexId || '',
      fromMe: msg.fromMe ? '1' : '0',
      msgKeys: msg.key
    }
  });
  if (withAvatarCol) row.appendChild(buildSenderAvatar(msg, isFirstInGroup));

  const opts = { revealed, mentionSig, showSenderAvatar: withAvatarCol };
  return finishRow(row, bubble, {
    msg,
    selfIds,
    selecting,
    selected,
    extraRefs: {
      metaContainer,
      tickSlot: metaParts.tickSlot,
      retryBtn: metaParts.retryBtn,
      starSlot: metaParts.starSlot,
      timeNode: metaParts.timeNode,
      mediaCards,
      ack: msg.ack,
      isFirstInGroup,
      transcript: msg.transcript || '',
      bodySig: richSig(msg, opts),
      isAlbum: false
    }
  });
}

/**
 * Album row for 2+ consecutive captionless photos/videos of the same sender (2×2 grid, "+N").
 * Keyed by the first message; data-msg-keys lists every grouped message (for multi-select).
 */
export function createAlbumRow(msgs, {
  isFirstInGroup = true,
  isGroupChat = false,
  selfIds = [],
  showSenderAvatar = null,
  selecting = false,
  selectedKeys = null
} = {}) {
  const first = msgs[0];
  const last = msgs[msgs.length - 1];
  const withAvatarCol = showSenderAvatar ?? (isGroupChat && !first.fromMe);
  const cells = [];
  const visible = msgs.slice(0, 4);
  visible.forEach((m, i) => {
    const item = getMessageMedia(m).media[0];
    const isVideo = item.mime.startsWith('video/');
    const mediaNode = isVideo
      ? el('video', { src: item.url, preload: 'metadata', muted: true, playsinline: true })
      : el('img', { src: item.url, alt: 'Imagen', loading: 'lazy', decoding: 'async' });
    const extra = msgs.length - 4;
    cells.push(el('button', {
      type: 'button',
      class: 'wa-album-cell',
      dataset: { action: 'open-lightbox', url: item.url, kind: isVideo ? 'video' : 'image', title: item.filename, msgKey: m.key },
      title: isVideo ? 'Ver video' : 'Abrir imagen en visor'
    },
      mediaNode,
      i === 3 && extra > 0 ? el('span', { class: 'wa-album-more', text: `+${extra}` }) : null
    ));
  });

  const metaParts = createMetaChildren(last);
  const metaContainer = el('div', { class: 'wa-bubble-meta' }, metaParts.children);
  const bubbleChildren = [];
  if (isFirstInGroup) bubbleChildren.push(createBubbleTailSvg(first.fromMe));
  if (isGroupChat && !first.fromMe && isFirstInGroup && first.author) {
    bubbleChildren.push(el('div', { class: 'wa-bubble-sender', style: { color: hashColor(first.author) }, text: first.author }));
  }
  bubbleChildren.push(buildHoverActions(last));
  const quickReact = buildQuickReactBtn(last);
  if (quickReact) bubbleChildren.push(quickReact);
  bubbleChildren.push(el('div', { class: 'wa-album' }, cells));
  bubbleChildren.push(metaContainer);

  const bubble = el('div', { class: 'wa-bubble is-media is-captionless is-album' }, bubbleChildren);
  const keys = msgs.map((m) => m.key);
  const row = el('div', {
    class: ['wa-msg-row', first.fromMe ? 'is-out' : 'is-in', isFirstInGroup ? 'is-group-first' : ''].filter(Boolean).join(' '),
    dataset: { key: `album:${first.key}`, hex: first.hexId || '', fromMe: first.fromMe ? '1' : '0', msgKeys: keys.join(','), album: '1' }
  });
  if (withAvatarCol) row.appendChild(buildSenderAvatar(first, isFirstInGroup));

  const selected = Boolean(selectedKeys && keys.every((k) => selectedKeys.has(k)));
  return finishRow(row, bubble, {
    msg: last,
    selfIds,
    selecting,
    selected,
    extraRefs: {
      metaContainer,
      tickSlot: metaParts.tickSlot,
      retryBtn: metaParts.retryBtn,
      starSlot: metaParts.starSlot,
      timeNode: metaParts.timeNode,
      mediaCards: [],
      ack: last.ack,
      isFirstInGroup,
      transcript: '',
      bodySig: `album|${keys.join(',')}|${last.ack}|${last.starred ? 1 : 0}|${withAvatarCol ? 1 : 0}`,
      isAlbum: true
    }
  });
}

/** In-place patch of the reaction chips (no media reload). */
function patchReactions(row, msg, selfIds) {
  const refs = row._refs;
  const sig = reactionsSig(msg);
  if (refs.reactionsSig === sig) return;
  refs.reactionsSig = sig;
  const next = createReactionChips(msg, selfIds);
  if (refs.reactionsNode) refs.reactionsNode.remove();
  refs.reactionsNode = next;
  if (next && refs.col) refs.col.appendChild(next);
}

function patchStar(row, msg) {
  const refs = row._refs;
  const starred = Boolean(msg.starred);
  if (refs.starred === starred || !refs.metaContainer) return;
  refs.starred = starred;
  if (starred && !refs.starSlot) {
    const star = el('span', { class: 'wa-meta-star', title: 'Destacado', 'aria-label': 'Destacado' }, svgIcon('star-filled', 11));
    refs.metaContainer.insertBefore(star, refs.metaContainer.firstChild);
    refs.starSlot = star;
  } else if (!starred && refs.starSlot) {
    refs.starSlot.remove();
    refs.starSlot = null;
  }
}

/**
 * In-place node patcher for patchList() (Y1 Hardened).
 * - Rebuilds the row when body / delete / reveal / edit / forward / view-once / mentions change
 *   (returns the replacement node).
 * - Otherwise mutates ONLY grouping tail, tick SVG, star, reaction chips, selection or transcript.
 */
export function updateBubbleRow(row, msg, opts = {}) {
  const refs = row._refs;
  if (!refs) return row;
  const {
    isFirstInGroup = true,
    isGroupChat = false,
    revealed = false,
    selfIds = [],
    mentionSig = '',
    showSenderAvatar = null,
    selecting = false,
    selected = false
  } = opts;
  const withAvatarCol = showSenderAvatar ?? (isGroupChat && !msg.fromMe);

  const nextBodySig = richSig(msg, { revealed, mentionSig, showSenderAvatar: withAvatarCol });
  if (refs.isAlbum || refs.bodySig !== nextBodySig || (withAvatarCol && refs.isFirstInGroup !== isFirstInGroup)) {
    return createBubbleRow(msg, opts);
  }

  if (msg.hexId && row.dataset.hex !== msg.hexId) {
    row.dataset.hex = msg.hexId;
  }

  if (refs.isFirstInGroup !== isFirstInGroup) {
    refs.isFirstInGroup = isFirstInGroup;
    row.classList.toggle('is-group-first', isFirstInGroup);
    const existingTail = refs.bubble.querySelector('.wa-bubble-tail');
    const tailless = refs.bubble.classList.contains('is-sticker') || refs.bubble.classList.contains('is-large-emoji');
    if (isFirstInGroup && !existingTail && !tailless) {
      refs.bubble.insertBefore(createBubbleTailSvg(msg.fromMe), refs.bubble.firstChild);
    } else if (!isFirstInGroup && existingTail) {
      existingTail.remove();
    }
  }

  if (msg.fromMe && typeof msg.ack === 'number' && refs.ack !== msg.ack) {
    patchBubbleAckOnly(row, msg.ack, msg.key, msg.errorText);
  }

  patchStar(row, msg);
  patchReactions(row, msg, selfIds);
  applySelectionState(row, selecting, selected);

  if (msg.transcript && msg.transcript !== refs.transcript) {
    refs.transcript = msg.transcript;
    for (const card of refs.mediaCards) {
      if (card && typeof card._updateTranscript === 'function') {
        card._updateTranscript(msg.transcript);
      }
    }
  }
  return row;
}

/** Album patcher: rebuilds when membership/ack/star change, else patches reactions/selection. */
export function updateAlbumRow(row, msgs, opts = {}) {
  const refs = row._refs;
  if (!refs || !refs.isAlbum) return createAlbumRow(msgs, opts);
  const last = msgs[msgs.length - 1];
  const keys = msgs.map((m) => m.key);
  const withAvatarCol = opts.showSenderAvatar ?? (opts.isGroupChat && !msgs[0].fromMe);
  const sig = `album|${keys.join(',')}|${last.ack}|${last.starred ? 1 : 0}|${withAvatarCol ? 1 : 0}`;
  if (sig !== refs.bodySig || refs.isFirstInGroup !== Boolean(opts.isFirstInGroup ?? true)) {
    return createAlbumRow(msgs, opts);
  }
  patchReactions(row, last, opts.selfIds || []);
  const selected = Boolean(opts.selectedKeys && keys.every((k) => opts.selectedKeys.has(k)));
  applySelectionState(row, Boolean(opts.selecting), selected);
  return row;
}

export function patchBubbleAckOnly(row, ack, msgKey = '', errorText = '') {
  const refs = row?._refs;
  if (!refs || !refs.tickSlot) return;
  refs.ack = ack;
  const nextTick = createTickNode(ack);
  refs.tickSlot.replaceWith(nextTick);
  refs.tickSlot = nextTick;

  // W4: Toggle retry button cleanly in-place when ack transitions to/from -1
  if (ack === -1) {
    if (!refs.retryBtn && refs.metaContainer) {
      const btn = el('button', {
        type: 'button',
        class: 'wa-retry-btn',
        dataset: { action: 'retry-msg', msgKey: msgKey || row.dataset.key || '' },
        title: errorText || 'Reintentar envío',
        text: 'Reintentar'
      });
      refs.metaContainer.appendChild(btn);
      refs.retryBtn = btn;
    }
  } else if (refs.retryBtn) {
    refs.retryBtn.remove();
    refs.retryBtn = null;
  }
}
