/**
 * api.js — Dual-Mode REST Client for WAOS v2 (M2 WP-3 Full Wire-Up).
 *
 * - AbortSignal.timeout on every fetch (Y5: prevents hung socket/API calls)
 * - Auto-upgrades transparently to WP-3 v1 contract:
 *   /api/ws-ticket, /api/sync, /api/search, /api/chat/:id/{messages,control,state},
 *   /api/send-sticker, /api/llm/models, /api/reply (idempotencyKey/replayed/409 inProgress)
 * - Clean M1 compatibility fallback while WP-3 deploys
 * - ZERO hardcoded credentials. Passive RTT telemetry only (zero active reaction probes).
 */

import { normalizeMessage, store } from './store.js';

const caps = {
  sync: true,
  wsTicket: true,
  v1Messages: true,
  v1Search: true,
  v1Control: true,
  v1ChatState: true,
  v1SendSticker: true,
  v1Models: true
};

export function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `opt_${crypto.randomUUID()}`;
  }
  return `opt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function makeTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  if (typeof AbortController !== 'undefined') {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), timeoutMs);
    return ctrl.signal;
  }
  return undefined;
}

async function req(url, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const { timeoutMs: _unused, ...restOptions } = options;
  const opts = {
    credentials: 'same-origin',
    signal: restOptions.signal || makeTimeoutSignal(timeoutMs),
    ...restOptions,
    headers: {
      Accept: 'application/json',
      ...(restOptions.body ? { 'Content-Type': 'application/json' } : {}),
      ...(restOptions.headers || {})
    }
  };
  const res = await fetch(url, opts);
  if (res.status === 401) {
    store.state.authRequired = true;
    store.emit('auth');
    const err = new Error('Sesión expirada o no autenticada');
    err.status = 401;
    throw err;
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ==========================================================================
   Bootstrap & Delta Sync (WP-3 /api/sync with pagination & M1 fallback)
   ========================================================================== */
export async function syncDelta(since = 0) {
  if (!caps.sync) return null;
  let cursor = Number(since) || 0;
  let allChats = [];
  let allEvents = [];
  let pages = 0;

  while (pages < 5) {
    pages++;
    try {
      const data = await req(`/api/sync?since=${encodeURIComponent(cursor)}&limit=500`, { timeoutMs: 12000 });
      if (!data || typeof data !== 'object' || (!('events' in data) && !('chats' in data))) {
        return null;
      }
      if (Array.isArray(data.chats)) allChats = allChats.concat(data.chats);
      if (Array.isArray(data.events)) allEvents = allEvents.concat(data.events);
      if (typeof data.seq === 'number' && data.seq > cursor) cursor = data.seq;
      if (!data.more) {
        return { mode: 'v1', seq: cursor, chats: allChats, events: allEvents };
      }
    } catch (err) {
      if (err.status === 404) {
        caps.sync = false;
        return null;
      }
      throw err;
    }
  }
  return { mode: 'v1', seq: cursor, chats: allChats, events: allEvents };
}

export async function fetchInitialChatsM1() {
  const [recentRes, inboxRes, statusRes, persRes, langRes] = await Promise.allSettled([
    req('/api/live-recent', { timeoutMs: 15000 }),
    req('/api/inbox', { timeoutMs: 12000 }),
    req('/api/status', { timeoutMs: 10000 }),
    req('/api/contact-personality', { timeoutMs: 10000 }),
    req('/api/auto-reply/language', { timeoutMs: 10000 })
  ]);

  if (statusRes.status === 'fulfilled' && statusRes.value) {
    store.setGateway(statusRes.value);
  }
  if (persRes.status === 'fulfilled' && persRes.value?.all) {
    store.state.contactPersonalities = persRes.value.all;
  }
  if (langRes.status === 'fulfilled' && langRes.value) {
    store.state.globalLanguage = langRes.value.globalLanguage || 'es';
    store.state.chatLanguages = langRes.value.chatLanguages || {};
  }

  const normalized = [];

  if (recentRes.status === 'fulfilled' && Array.isArray(recentRes.value)) {
    for (const item of recentRes.value) {
      const chatId = item.chatId || item.id;
      if (!chatId) continue;
      const msgs = Array.isArray(item.messages) ? item.messages : [];
      const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      normalized.push({
        chatId,
        name: item.name || item.contactName || chatId.split('@')[0],
        avatarUrl: item.avatarUrl || null,
        isGroup: Boolean(item.isGroup || String(chatId).endsWith('@g.us')),
        unread: item.unreadCount ?? item.unread ?? 0,
        lastMessage: last ? (last.message || last.body || '') : (item.lastMessage || ''),
        lastTimestamp: last ? (last.timestamp || last.ts) : (item.lastTimestamp || item.timestamp || 0),
        lastFromMe: last ? Boolean(last.fromMe) : Boolean(item.lastMessageFromMe),
        lastAck: last ? last.ack : undefined,
        botEnabled: Boolean(item.aiEnabled ?? item.botEnabled),
        personality: item.pinnedPersonality,
        aliases: item.aliases,
        lid: item.lid,
        messages: msgs
      });
    }
  }

  if (inboxRes.status === 'fulfilled' && inboxRes.value) {
    const mergedInbox = [
      ...(Array.isArray(inboxRes.value.unread) ? inboxRes.value.unread : []),
      ...(Array.isArray(inboxRes.value.unanswered) ? inboxRes.value.unanswered : [])
    ];
    for (const item of mergedInbox) {
      const chatId = item.id || item.chatId;
      if (!chatId) continue;
      normalized.push({
        chatId,
        name: item.name,
        isGroup: Boolean(item.isGroup),
        unread: item.unreadCount ?? 0,
        lastMessage: item.lastMessage || '',
        lastTimestamp: item.lastMessageTime || 0,
        lastFromMe: Boolean(item.lastMessageFromMe),
        botEnabled: Boolean(item.botEnabled)
      });
    }
  }

  store.ingestChatsBatch(normalized);
}

/* ==========================================================================
   Chat Messages (WP-3 /api/chat/:chatId/messages with before=/around= -> M1 fallback)
   ========================================================================== */
export async function fetchChatHistory(chatId, { limit = 60, before = '', around = '' } = {}) {
  const enc = encodeURIComponent(chatId);

  if (caps.v1Messages) {
    try {
      const qs = new URLSearchParams({ limit: String(limit), lite: '1' });
      if (before) qs.set('before', String(before));
      if (around) qs.set('around', String(around));
      const data = await req(`/api/chat/${enc}/messages?${qs.toString()}`, { timeoutMs: 12000 });
      if (data && Array.isArray(data.messages)) {
        store.mergeMessages(chatId, data.messages);
        const hasMore = data.hasMore !== undefined ? Boolean(data.hasMore) : data.messages.length >= limit;
        if (!around) store.state.hasOlderByChat.set(chatId, hasMore);
        return { messages: data.messages, hasMore };
      }
    } catch (err) {
      if (err.status === 404) caps.v1Messages = false;
      else if (err.status === 401) throw err;
    }
  }

  try {
    const full = await req(`/api/chat-history-full/${enc}?limit=${encodeURIComponent(limit)}`, { timeoutMs: 15000 });
    if (full && Array.isArray(full.messages)) {
      store.upsertChat({
        chatId,
        avatarUrl: full.avatarUrl || undefined,
        aiEnabled: full.aiEnabled,
        pinnedPersonality: full.pinnedPersonality
      });
      store.mergeMessages(chatId, full.messages);
      store.state.hasOlderByChat.set(chatId, false);
      return { messages: full.messages, hasMore: false };
    }
  } catch (err) {
    if (err.status === 401) throw err;
  }

  const mem = await req(`/api/memory/chat/${enc}?limit=${encodeURIComponent(limit)}`, { timeoutMs: 12000 });
  if (Array.isArray(mem)) {
    store.mergeMessages(chatId, mem);
    store.state.hasOlderByChat.set(chatId, false);
    return { messages: mem, hasMore: false };
  }
  return { messages: [], hasMore: false };
}

/* ==========================================================================
   Sending Text, Media, Stickers, Typing (with WP-3 idempotencyKey & 409 handling)
   ========================================================================== */
export async function sendTextMessage(chatId, message, { quotedMessageId = null, quotedMsg = null, mentions = null, idempotencyKey = makeIdempotencyKey() } = {}) {
  // Real protocol @mentions: JIDs (521...@c.us / ...@lid), deduped; omitted when empty
  const mentionJids = Array.isArray(mentions)
    ? Array.from(new Set(mentions.map((m) => String((m && typeof m === 'object' ? (m.jid || m.id) : m) || '').trim()).filter(Boolean)))
    : [];
  return req('/api/reply', {
    method: 'POST',
    timeoutMs: 25000,
    body: JSON.stringify({
      chatId,
      message,
      idempotencyKey,
      source: 'manual:web',
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(quotedMsg ? { quotedMsg } : {}),
      ...(mentionJids.length > 0 ? { mentions: mentionJids } : {})
    })
  });
}

export async function sendMediaMessage({
  chatId,
  mediaData,
  filename,
  mimetype,
  caption = '',
  sendAsSticker = false,
  sendAsVoice = false,
  quotedMessageId = null,
  quotedMsg = null,
  idempotencyKey = makeIdempotencyKey()
}) {
  return req('/api/send-media', {
    method: 'POST',
    timeoutMs: 45000,
    body: JSON.stringify({
      chatId,
      mediaData,
      filename,
      mimetype,
      caption,
      sendAsSticker,
      sendAsVoice,
      idempotencyKey,
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(quotedMsg ? { quotedMsg } : {})
    })
  });
}

export async function sendVaultSticker(chatId, filename, idempotencyKey = makeIdempotencyKey()) {
  if (caps.v1SendSticker) {
    try {
      return await req('/api/send-sticker', {
        method: 'POST',
        timeoutMs: 25000,
        body: JSON.stringify({ chatId, name: filename, idempotencyKey })
      });
    } catch (err) {
      if (err.status === 404) caps.v1SendSticker = false;
      else throw err;
    }
  }
  const blobRes = await fetch(`/stickers/${encodeURIComponent(filename)}`, {
    credentials: 'same-origin',
    signal: makeTimeoutSignal(12000)
  });
  if (!blobRes.ok) throw new Error('No se pudo cargar el sticker');
  const blob = await blobRes.blob();
  const base64 = await blobToDataUrl(blob);
  return sendMediaMessage({
    chatId,
    mediaData: base64,
    filename,
    mimetype: blob.type || 'image/webp',
    sendAsSticker: true,
    idempotencyKey
  });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result || '')), { once: true });
    reader.addEventListener('error', () => reject(new Error('Error leyendo archivo')), { once: true });
    reader.readAsDataURL(blob);
  });
}

let lastTypingSentAt = 0;
export function sendTypingIndicator(chatId, state = 'typing') {
  const now = Date.now();
  if (state === 'typing' && now - lastTypingSentAt < 3500) return;
  lastTypingSentAt = now;
  req('/api/typing', {
    method: 'POST',
    timeoutMs: 6000,
    body: JSON.stringify({ chatId, state, durationMs: state === 'paused' ? 0 : 4000 })
  }).catch(() => {});
}

/* ==========================================================================
   Inline Search (WP-3 FTS5 /api/search -> M1 local fallback)
   ========================================================================== */
export async function searchChatMessages(chatId, query, limit = 50) {
  const q = String(query || '').trim();
  if (!q) return { mode: 'local', hits: [] };

  if (caps.v1Search) {
    try {
      const qs = new URLSearchParams({ q, limit: String(limit) });
      if (chatId) qs.set('chatId', chatId);
      const data = await req(`/api/search?${qs.toString()}`, { timeoutMs: 10000 });
      if (data && Array.isArray(data.results || data.hits || data)) {
        const list = Array.isArray(data) ? data : (data.results || data.hits);
        return { mode: 'fts5', hits: list };
      }
    } catch (err) {
      if (err.status === 404) caps.v1Search = false;
      else if (err.status === 401) throw err;
    }
  }
  return { mode: 'local', hits: null };
}

/* ==========================================================================
   Single-Owner AI Control Plane, Co-Pilot, Models, Personality & Language
   ========================================================================== */
export async function fetchChatControl(chatId) {
  if (!caps.v1Control || !chatId) return null;
  try {
    const data = await req(`/api/chat/${encodeURIComponent(chatId)}/control`, { timeoutMs: 8000 });
    if (data && data.owner) {
      store.upsertChat({
        chatId,
        owner: data.owner,
        worker: data.worker || null,
        breaker: Boolean(data.breaker || (data.owner === 'manual' && data.reason)),
        breakerReason: data.reason || ''
      });
      store.emit('chats', { chatId });
      store.emit('drawer');
      return data;
    }
  } catch (err) {
    if (err.status === 404) caps.v1Control = false;
  }
  return null;
}

export async function setChatControl(chatId, owner) {
  if (caps.v1Control) {
    try {
      const res = await req(`/api/chat/${encodeURIComponent(chatId)}/control`, {
        method: 'POST',
        timeoutMs: 10000,
        body: JSON.stringify({ owner })
      });
      store.upsertChat({ chatId, owner, breaker: false, breakerReason: '' });
      store.emit('chats', { chatId });
      store.emit('drawer');
      return res;
    } catch (err) {
      if (err.status === 404) caps.v1Control = false;
      else throw err;
    }
  }

  const enabled = owner === 'engine';
  const res = await req('/api/auto-reply/toggle', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ contactId: chatId, enabled })
  });
  store.upsertChat({ chatId, owner: enabled ? 'engine' : 'manual', botEnabled: enabled });
  store.emit('chats', { chatId });
  store.emit('drawer');
  return res;
}

export async function fetchLlmModels() {
  if (!caps.v1Models) return store.state.llmModels;
  if (store.state.llmModels.length > 0) return store.state.llmModels;
  try {
    const data = await req('/api/llm/models', { timeoutMs: 8000 });
    const list = Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []);
    if (list.length > 0) {
      store.state.llmModels = list;
      store.emit('drawer');
    }
    return list;
  } catch (err) {
    if (err.status === 404) caps.v1Models = false;
    return [];
  }
}

export async function setMasterAutoReply(enabled) {
  const res = await req('/api/auto-reply/master', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ enabled: Boolean(enabled) })
  });
  store.setGateway({ autoReplyEnabled: Boolean(res?.autoReplyEnabled ?? enabled) });
  return res;
}

export async function setIaMode(mode, chatId = null) {
  const res = await req('/api/auto-reply/ia-mode', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ mode, ...(chatId ? { chatId } : {}) })
  });
  store.setGateway({ iaMode: res?.iaMode || mode });
  return res;
}

export async function setContactPersonality(chatId, personality) {
  const res = await req('/api/contact-personality', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ chatId, personality })
  });
  store.state.contactPersonalities[chatId] = res?.personality || personality;
  store.upsertChat({ chatId, personality: res?.personality || personality });
  store.emit('drawer');
  return res;
}

export async function setChatLanguage(chatId, language) {
  const res = await req('/api/auto-reply/language', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ chatId, language })
  });
  store.state.chatLanguages[chatId] = res?.language || language;
  store.upsertChat({ chatId, language: res?.language || language });
  store.emit('drawer');
  return res;
}

export async function fetchAiSuggestions(chatId, customInstruction = '', model = 'auto') {
  const recent = store.getMessages(chatId).slice(-16).map((m) => ({
    fromMe: m.fromMe,
    sender: m.fromMe ? 'Me' : (m.author || 'Contact'),
    message: m.body,
    timestamp: m.ts
  }));
  return req('/api/ai-suggestions', {
    method: 'POST',
    timeoutMs: 35000,
    body: JSON.stringify({
      chatId,
      customInstruction,
      recentMessages: recent,
      model: model || 'auto'
    })
  });
}

/* ==========================================================================
   Chat State (Pin / Archive / Mute / Read — WP-3 synced, M1 local)
   ========================================================================== */
/**
 * Translates UI flag patches to the server contract of POST /api/chat/:id/state
 * ({ pinned, archived, mutedUntil, unread, favorite }). `read` deliberately maps to
 * `unread: 0` and NOT `markRead`, which would send WhatsApp read receipts (sendSeen).
 */
export function toServerChatStatePatch(patch = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  if (has('pinned')) out.pinned = Boolean(patch.pinned);
  if (has('archived')) out.archived = Boolean(patch.archived);
  if (has('favorite')) out.favorite = Boolean(patch.favorite);
  if (has('isFavorite')) out.favorite = Boolean(patch.isFavorite);
  if (has('mutedUntil')) out.mutedUntil = Number(patch.mutedUntil) || 0;
  else if (has('muted')) out.mutedUntil = patch.muted ? Date.UTC(2100, 0, 1) : 0;
  if (has('unread')) out.unread = typeof patch.unread === 'number' ? Math.max(0, patch.unread) : (patch.unread ? 1 : 0);
  if (has('read') && patch.read) out.unread = 0;
  return out;
}

export async function syncChatStateFlag(chatId, patch) {
  if (!caps.v1ChatState) return null;
  const body = toServerChatStatePatch(patch);
  if (Object.keys(body).length === 0) return null;
  try {
    return await req(`/api/chat/${encodeURIComponent(chatId)}/state`, {
      method: 'POST',
      timeoutMs: 8000,
      body: JSON.stringify(body)
    });
  } catch (err) {
    if (err.status === 404) caps.v1ChatState = false;
    return null;
  }
}

/* ==========================================================================
   PTT Voice Transcription, Stickers, Statuses, Groups, Ops, QR, WS Tickets
   ========================================================================== */
export async function fetchVoiceTranscriptions() {
  try {
    const res = await req('/api/voice-transcriptions', { timeoutMs: 10000 });
    if (res && res.transcriptions && typeof res.transcriptions === 'object') {
      for (const [k, v] of Object.entries(res.transcriptions)) {
        store.state.voiceTranscripts.set(k, v);
      }
    }
  } catch {
    // non-fatal
  }
}

export async function transcribeVoiceNote(filename, chatId) {
  const res = await req('/api/transcribe-voice', {
    method: 'POST',
    timeoutMs: 40000,
    body: JSON.stringify({ filename, chatId })
  });
  if (res && res.text) {
    store.state.voiceTranscripts.set(filename, res);
  }
  return res;
}

export async function fetchStickerManifest() {
  if (store.state.stickers.length > 0) return store.state.stickers;
  try {
    const data = await req('/stickers/manifest.json', { timeoutMs: 10000 });
    if (Array.isArray(data)) {
      store.state.stickers = data;
      return data;
    }
  } catch {
    // ignore
  }
  return [];
}

export async function fetchStatuses() {
  const res = await req('/api/statuses?thumbs=last', { timeoutMs: 15000 });
  const list = Array.isArray(res?.statuses) ? res.statuses : [];
  store.state.statuses = list;
  store.emit('statuses');
  return list;
}

export async function fetchGroups() {
  const res = await req('/api/groups', { timeoutMs: 15000 });
  const list = Array.isArray(res) ? res : [];
  store.state.groups = list;
  for (const g of list) {
    store.upsertChat({
      chatId: g.id,
      name: g.name,
      isGroup: true,
      participants: g.participants || 0,
      autoReply: g.autoReply
    });
  }
  store.emit('groups');
  store.emit('chats');
  return list;
}

export async function fetchGatewayStatus() {
  const data = await req('/api/status', { timeoutMs: 10000 });
  if (data) store.setGateway(data);
  return data;
}

export async function fetchOpsTelemetry() {
  const [statusRes, rttRes, acctRes] = await Promise.allSettled([
    req('/api/status', { timeoutMs: 10000 }),
    req('/api/rtt-traffic-light', { timeoutMs: 12000 }),
    req('/api/accounts', { timeoutMs: 10000 })
  ]);
  if (statusRes.status === 'fulfilled' && statusRes.value) {
    store.setGateway(statusRes.value);
  }
  const opsPatch = {};
  if (rttRes.status === 'fulfilled' && rttRes.value) {
    opsPatch.rttSummary = rttRes.value.summary || null;
    opsPatch.rttByChat = rttRes.value.contacts || {};
  }
  if (acctRes.status === 'fulfilled' && acctRes.value) {
    opsPatch.accounts = Array.isArray(acctRes.value.accounts) ? acctRes.value.accounts : (Array.isArray(acctRes.value) ? acctRes.value : []);
  }
  store.setOps(opsPatch);
}

export async function fetchQrStatus() {
  const data = await req('/api/qr', { timeoutMs: 12000 });
  if (data) store.setGateway({
    connected: Boolean(data.connected || data.status === 'ready'),
    connectionStatus: data.status || 'initializing',
    account: data.account || store.state.gateway.account,
    qr: data.qr || null,
    loadingProgress: data.loadingProgress || null,
    lastError: data.lastError || null
  });
  return data;
}

export async function requestQrRefresh() {
  return req('/api/qr/refresh', { method: 'POST', timeoutMs: 15000, body: JSON.stringify({}) });
}

/** Session-safe by default: wipeAuth is ALWAYS false unless explicitly confirmed! */
export async function requestSessionReset({ wipeAuth = false, confirm = '' } = {}) {
  return req('/api/qr/reset', {
    method: 'POST',
    timeoutMs: 20000,
    body: JSON.stringify(wipeAuth ? { wipeAuth: true, confirm } : { wipeAuth: false })
  });
}

export async function acquireWsCredentials() {
  if (caps.wsTicket) {
    try {
      const data = await req('/api/ws-ticket', { method: 'POST', timeoutMs: 10000, body: JSON.stringify({}) });
      if (data && data.ticket) {
        return { protocol: 'v1', ticket: data.ticket };
      }
    } catch (err) {
      if (err.status === 404) caps.wsTicket = false;
      else if (err.status === 401) throw err;
    }
  }
  const legacy = await req('/api/ws-token', { timeoutMs: 10000 });
  return { protocol: 'legacy', token: legacy?.token || '' };
}

/* ==========================================================================
   WDS 2026 Message Interactions (react / edit / delete / star / forward)
   Server contract: /api/chat/:chatId/messages/:hexId/{react,edit,delete,star,forward}
   409 = message evicted from WhatsApp Web (err.status === 409, err.data has details).
   ========================================================================== */
function messageActionUrl(chatId, hexId, action) {
  return `/api/chat/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(hexId)}/${action}`;
}

/** emoji "" removes your reaction. Resolves { ok, reactions } and applies them to the store. */
export async function reactToMessage(chatId, hexId, emoji) {
  const res = await req(messageActionUrl(chatId, hexId, 'react'), {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({ emoji: String(emoji ?? '') })
  });
  if (res && Array.isArray(res.reactions)) store.applyMessageReaction(chatId, hexId, res.reactions);
  return res;
}

/** Own text messages only (403 otherwise). Resolves { ok, body, editedTs }. */
export async function editMessage(chatId, hexId, body) {
  const res = await req(messageActionUrl(chatId, hexId, 'edit'), {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({ body: String(body ?? '') })
  });
  if (res && res.ok !== false) {
    store.applyMessageUpdate(chatId, hexId, { body: res.body ?? String(body ?? ''), editedTs: res.editedTs || Date.now() });
  }
  return res;
}

/**
 * Non-destructive delete. everyone=false → hidden locally ("Para mí"); everyone=true → revoke
 * for all (original body is kept server-side for the vault). Resolves { ok, deletedScope, deletedTs, localOnly? }.
 */
export async function deleteMessage(chatId, hexId, everyone = false) {
  const res = await req(messageActionUrl(chatId, hexId, 'delete'), {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({ everyone: everyone === true })
  });
  if (res && res.ok !== false) {
    store.applyMessageUpdate(chatId, hexId, {
      deletedScope: res.deletedScope || (everyone ? 'everyone' : 'me'),
      deletedTs: res.deletedTs || Date.now(),
      isDeleted: true
    });
  }
  return res;
}

/** Resolves { ok, starred, localOnly? }. */
export async function starMessage(chatId, hexId, starred = true) {
  const res = await req(messageActionUrl(chatId, hexId, 'star'), {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({ starred: Boolean(starred) })
  });
  if (res && res.ok !== false) store.applyMessageUpdate(chatId, hexId, { starred: Boolean(res.starred ?? starred) });
  return res;
}

/** targetChatIds: 1-5 chat ids. Resolves { ok, forwarded: string[], failed: [{ chatId, error }] }. */
export async function forwardMessage(chatId, hexId, targetChatIds) {
  const list = Array.isArray(targetChatIds) ? targetChatIds : [targetChatIds];
  const targets = Array.from(new Set(list.map((t) => String(t || '').trim()).filter(Boolean)));
  return req(messageActionUrl(chatId, hexId, 'forward'), {
    method: 'POST',
    timeoutMs: 30000,
    body: JSON.stringify({ targetChatIds: targets })
  });
}

/** Starred messages (normalized), optionally for one chat. */
export async function fetchStarredMessages(chatId = '', limit = 100) {
  const qs = new URLSearchParams();
  if (chatId) qs.set('chatId', chatId);
  qs.set('limit', String(limit));
  const res = await req(`/api/messages/starred?${qs.toString()}`, { timeoutMs: 12000 });
  const list = Array.isArray(res?.messages) ? res.messages : [];
  return list.map((m) => normalizeMessage(m, chatId));
}

/**
 * Group metadata { chatId, subject, description, participants:[{ id, phone, name, isAdmin, isSuperAdmin }], stale? }.
 * Cached in store.state.groupInfoCache (5 min TTL) unless { force: true }; concurrent calls share one request.
 */
const GROUP_INFO_TTL_MS = 5 * 60 * 1000;
const groupInfoInflight = new Map();
export async function fetchGroupInfo(chatId, { force = false } = {}) {
  const id = store.resolveChatId(chatId);
  if (!id || !id.endsWith('@g.us')) return null;
  const cached = store.state.groupInfoCache.get(id);
  if (!force && cached && Date.now() - (cached.fetchedAt || 0) < GROUP_INFO_TTL_MS) return cached;
  if (groupInfoInflight.has(id)) return groupInfoInflight.get(id);
  const p = req(`/api/chat/${encodeURIComponent(id)}/group-info`, { timeoutMs: 15000 })
    .then((data) => (data ? store.setGroupInfo(id, data) : (cached || null)))
    .catch((err) => {
      if (cached) return cached;
      throw err;
    })
    .finally(() => groupInfoInflight.delete(id));
  groupInfoInflight.set(id, p);
  return p;
}

/** Chat media browser { chatId, items:[...] } (kinds e.g. 'image,video' | 'document' | 'link'; server max limit 200). */
export async function fetchChatMedia(chatId, { limit = 60, kinds = '' } = {}) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (kinds) qs.set('kinds', Array.isArray(kinds) ? kinds.join(',') : String(kinds));
  return req(`/api/chat/${encodeURIComponent(chatId)}/media?${qs.toString()}`, { timeoutMs: 15000 });
}

/** Raw phone → { chatId|null, exists, normalized, offlineFallback? } (New Chat modal). */
export async function resolvePhoneChat(phone) {
  return req('/api/chat/resolve', {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({ phone: String(phone || '') })
  });
}

/** Explicit chat-state patch { pinned?, archived?, mutedUntil?, markRead?, favorite? }. Throws on error. */
export async function updateChatState(chatId, patch) {
  const res = await req(`/api/chat/${encodeURIComponent(chatId)}/state`, {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify(patch || {})
  });
  if (res && typeof res === 'object' && res.isFavorite !== undefined) {
    store.upsertChat({ chatId, isFavorite: res.isFavorite });
    store.emit('chats', { chatId });
  }
  return res;
}

/* ==========================================================================
   View-once, Status HD download (stealth), RTT traffic light
   ========================================================================== */
export async function fetchViewOnceMedia() {
  return req('/api/view-once', { timeoutMs: 25000 });
}

/** storyId = serialized status msg id. Resolves { ok, mediaUrl? }. Never sends a view receipt. */
export async function downloadStatusMedia(storyId) {
  return req('/api/statuses/download', {
    method: 'POST',
    timeoutMs: 45000,
    body: JSON.stringify({ msgId: String(storyId || '') })
  });
}

/** Per-contact activity profiles (map chatId -> { profile, label, color, score, median, ... }). */
export async function fetchRttStatuses() {
  const data = await req('/api/lab/probe/statuses', { timeoutMs: 20000 });
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const badges = {};
    for (const [cid, s] of Object.entries(data)) {
      if (s && typeof s === 'object') badges[cid] = { ...s, source: 'profile' };
    }
    store.setRttStatuses(badges);
  }
  return data;
}

/** Silent batch scan (10 probes each) over chatIds (null/empty = server picks active chats). */
export async function triggerRttScan(chatIds = null, { maxProbes = 10, intervalMs = 600, chatMetadata = null } = {}) {
  return req('/api/lab/probe/scan-active', {
    method: 'POST',
    timeoutMs: 120000,
    body: JSON.stringify({
      chatIds: Array.isArray(chatIds) && chatIds.length > 0 ? chatIds : null,
      chatMetadata,
      maxProbes,
      intervalMs
    })
  });
}

/** Passive ACK traffic light { ok, summary, contacts: { chatId: { light, rttMs, label, ... } } }. */
export async function fetchRttTrafficLight() {
  const data = await req('/api/rtt-traffic-light', { timeoutMs: 12000 });
  if (data && typeof data === 'object') {
    store.setOps({ rttSummary: data.summary || null, rttByChat: data.contacts || {} });
    if (data.contacts && typeof data.contacts === 'object') {
      const badges = {};
      for (const [cid, c] of Object.entries(data.contacts)) {
        if (cid.includes('@') && c && typeof c === 'object') badges[cid] = { ...c, source: 'ack' };
      }
      store.setRttStatuses(badges);
    }
  }
  return data;
}

export async function triggerRttQuickProbe(chatId) {
  return req('/api/rtt-probe-quick', { method: 'POST', timeoutMs: 30000, body: JSON.stringify({ chatId }) });
}

/* ==========================================================================
   Admin API client helpers (Wave 3 Control Center views)
   ========================================================================== */
// Contacts
export async function fetchContacts({ force = false } = {}) {
  const data = await req(`/api/contacts${force ? '?force=1' : ''}`, { timeoutMs: 20000 });
  return Array.isArray(data) ? data : (Array.isArray(data?.contacts) ? data.contacts : []);
}

export async function toggleContactAutoReply(contactId, enabled) {
  const res = await req('/api/auto-reply/toggle', {
    method: 'POST',
    timeoutMs: 10000,
    body: JSON.stringify({ contactId, enabled: Boolean(enabled) })
  });
  if (store.state.chats.has(store.resolveChatId(contactId))) {
    store.upsertChat({ chatId: contactId, botEnabled: Boolean(enabled) });
    store.emit('chats', { chatId: contactId });
  }
  return res;
}

export async function toggleAllContacts(enabled) {
  return req('/api/contacts/toggle-all', { method: 'POST', timeoutMs: 20000, body: JSON.stringify({ enabled: Boolean(enabled) }) });
}

export async function deleteContacts(contactIds, { purgeHistory = false } = {}) {
  return req('/api/contacts/delete', {
    method: 'POST',
    timeoutMs: 20000,
    body: JSON.stringify({ contactIds: Array.isArray(contactIds) ? contactIds : [contactIds], purgeHistory: Boolean(purgeHistory) })
  });
}

export async function restoreContacts(contactIds) {
  return req('/api/contacts/restore', {
    method: 'POST',
    timeoutMs: 20000,
    body: JSON.stringify({ contactIds: Array.isArray(contactIds) ? contactIds : [contactIds] })
  });
}

/** AI-drafted conversation starter. Resolves { success, message, ... } (draft only; send it with sendTextMessage). */
export async function sendProactiveStart(contactId) {
  return req('/api/proactive-start', { method: 'POST', timeoutMs: 60000, body: JSON.stringify({ contactId }) });
}

/** Resolves { sent, failed, ... }. */
export async function sendBatchMessage(contactIds, message) {
  return req('/api/batch-message', {
    method: 'POST',
    timeoutMs: 180000,
    body: JSON.stringify({ contactIds: Array.isArray(contactIds) ? contactIds : [contactIds], message: String(message || '') })
  });
}

// Personality
export async function fetchPersonality() {
  return req('/api/personality', { timeoutMs: 10000 });
}

export async function savePersonality(prompt) {
  return req('/api/personality', { method: 'POST', timeoutMs: 10000, body: JSON.stringify({ prompt: String(prompt || '') }) });
}

// Memory vault (server-side verification; no password fallback is ever embedded client-side)
export async function verifyMemoryVault(password) {
  return req('/api/memory/vault-verify', { method: 'POST', timeoutMs: 10000, body: JSON.stringify({ password: String(password || '') }) });
}

export async function fetchMemoryConversations(limit = 250) {
  const data = await req(`/api/memory/conversations?limit=${encodeURIComponent(limit)}`, { timeoutMs: 20000 });
  return Array.isArray(data) ? data : [];
}

export async function fetchMemoryChat(chatId, { limit = 100, lid = '' } = {}) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (lid) qs.set('lid', lid);
  const data = await req(`/api/memory/chat/${encodeURIComponent(chatId)}?${qs.toString()}`, { timeoutMs: 20000 });
  return Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
}

// Lab
export async function fetchLabConfig() {
  return req('/api/lab/config', { timeoutMs: 10000 });
}

export async function saveLabConfig(updates) {
  return req('/api/lab/config', { method: 'PUT', timeoutMs: 10000, body: JSON.stringify(updates || {}) });
}

export async function fetchLabProfiles() {
  return req('/api/lab/profiles', { timeoutMs: 10000 });
}

export async function fetchLabRuns() {
  return req('/api/lab/runs', { timeoutMs: 10000 });
}

export async function fetchLabRun(runId) {
  return req(`/api/lab/run/${encodeURIComponent(runId)}`, { timeoutMs: 10000 });
}

export async function startLabRun(body) {
  return req('/api/lab/run', { method: 'POST', timeoutMs: 20000, body: JSON.stringify(body || {}) });
}

/**
 * action: 'pause' | 'resume' | 'cancel' | 'mitigations' (POST; payload = mitigations map)
 *       | 'report' (GET JSON report).
 */
export async function controlLabRun(runId, action, payload = null) {
  const id = encodeURIComponent(runId);
  if (action === 'report') return req(`/api/lab/run/${id}/report`, { timeoutMs: 20000 });
  if (!['pause', 'resume', 'cancel', 'mitigations'].includes(action)) {
    throw new Error(`Acción de laboratorio no válida: ${action}`);
  }
  return req(`/api/lab/run/${id}/${action}`, {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify(action === 'mitigations' ? (payload || {}) : {})
  });
}

/** Same-origin download URL for a run export (format 'json' | 'csv'). */
export function getLabRunExportUrl(runId, format = 'json') {
  return `/api/lab/run/${encodeURIComponent(runId)}/export?format=${format === 'csv' ? 'csv' : 'json'}`;
}

export async function fetchLabCompare(baseId, mitigatedId) {
  return req(`/api/lab/compare/${encodeURIComponent(baseId)}/${encodeURIComponent(mitigatedId)}`, { timeoutMs: 20000 });
}

/** { stats, history, reactions } from /api/lab/telemetry/*. */
export async function fetchLabTelemetry({ limit = 20 } = {}) {
  const [stats, history, reactions] = await Promise.all([
    req('/api/lab/telemetry/stats', { timeoutMs: 10000 }),
    req(`/api/lab/telemetry/history?limit=${encodeURIComponent(limit)}`, { timeoutMs: 10000 }),
    req(`/api/lab/telemetry/reactions?limit=${encodeURIComponent(limit)}`, { timeoutMs: 10000 })
  ]);
  return { stats, history, reactions };
}

export async function toggleLabTelemetry(enabled) {
  return req('/api/lab/telemetry/toggle', { method: 'POST', timeoutMs: 10000, body: JSON.stringify({ enabled: Boolean(enabled) }) });
}

/** { sessions, stats } — RTT probe sessions + stats (optionally for one chat). */
export async function fetchLabProbes({ chatId = '' } = {}) {
  const [sessions, stats] = await Promise.all([
    req('/api/lab/probe/sessions', { timeoutMs: 10000 }),
    req(`/api/lab/probe/stats${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ''}`, { timeoutMs: 10000 })
  ]);
  return { sessions, stats };
}

export async function fetchLabProbeMeasurements({ chatId = '', limit = 250 } = {}) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (chatId) qs.set('chatId', chatId);
  return req(`/api/lab/probe/measurements?${qs.toString()}`, { timeoutMs: 15000 });
}

/**
 * action: 'start' (payload { chatId, intervalMs, maxProbes, label })
 *       | 'stop'  (payload { chatId } — chatId 'all' stops every probe).
 */
export async function controlLabProbe(action, payload = {}) {
  if (action !== 'start' && action !== 'stop') throw new Error(`Acción de sonda no válida: ${action}`);
  return req(`/api/lab/probe/${action}`, { method: 'POST', timeoutMs: 20000, body: JSON.stringify(payload || {}) });
}

export async function fetchLabBenchmarkLatest() {
  return req('/api/lab/benchmark/latest', { timeoutMs: 15000 });
}

export async function runLabBenchmark() {
  return req('/api/lab/benchmark/run', { method: 'POST', timeoutMs: 15000, body: JSON.stringify({}) });
}

// Analytics / Benchmarks / Logs
export async function fetchDailyStats() {
  const data = await req('/api/stats/daily', { timeoutMs: 15000 });
  return Array.isArray(data) ? data : (data || []);
}

export async function fetchBenchmarks() {
  return req('/api/benchmarks', { timeoutMs: 15000 });
}

/** models: string[] | null (null = full suite). */
export async function runBenchmarks(models = null) {
  return req('/api/benchmarks/run', {
    method: 'POST',
    timeoutMs: 30000,
    body: JSON.stringify({ models: Array.isArray(models) && models.length > 0 ? models : null })
  });
}

export async function fetchSystemLogs() {
  const data = await req('/api/logs', { timeoutMs: 10000 });
  return Array.isArray(data) ? data : (Array.isArray(data?.logs) ? data.logs : []);
}

// Multi-account & session
export async function fetchAccounts() {
  const data = await req('/api/accounts', { timeoutMs: 10000 });
  const accounts = Array.isArray(data?.accounts) ? data.accounts : (Array.isArray(data) ? data : []);
  store.setOps({ accounts });
  return { activeAccountId: data?.activeAccountId || 'primary', accounts };
}

/** { name, phone?, serverUrl?, startQrSession? } */
export async function addAccount({ name = '', phone = '', serverUrl = '', startQrSession = false } = {}) {
  return req('/api/accounts/add', {
    method: 'POST',
    timeoutMs: 30000,
    body: JSON.stringify({ name, phone, serverUrl, startQrSession: Boolean(startQrSession) })
  });
}

export async function switchAccount(accountId) {
  return req('/api/accounts/switch', { method: 'POST', timeoutMs: 15000, body: JSON.stringify({ accountId }) });
}

export async function deleteAccount(accountId) {
  return req(`/api/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE', timeoutMs: 20000 });
}

/** Ends the dashboard login session only (never logs WhatsApp out, never wipes auth). */
export async function logoutSession() {
  return req('/api/auth/logout', { method: 'POST', timeoutMs: 10000, body: JSON.stringify({}) });
}

/* ==========================================================================
   Profile pictures (/api/contact-info-bulk — same endpoint v1 uses)
   The server answers from its disk cache (public/media/avatars) and, for misses,
   downloads up to 10 avatars per call in the background. Callers therefore poll a
   few rounds for the chats that are still missing a picture.
   ========================================================================== */
const AVATAR_CHUNK = 40;
const AVATAR_ROUNDS = 6;
const AVATAR_ROUND_DELAY_MS = 12000;
const avatarAttempts = new Map(); // chatId -> rounds asked without a picture
let avatarLoopTimer = null;

async function requestContactInfo(chatIds) {
  const updates = [];
  for (let i = 0; i < chatIds.length; i += AVATAR_CHUNK) {
    const chunk = chatIds.slice(i, i + AVATAR_CHUNK);
    const data = await req('/api/contact-info-bulk', {
      method: 'POST',
      body: JSON.stringify({ chatIds: chunk }),
      timeoutMs: 15000
    });
    for (const id of chunk) {
      const info = data && data[id];
      if (info && info.avatarUrl) {
        updates.push({ chatId: id, avatarUrl: info.avatarUrl, name: info.name || undefined });
        avatarAttempts.delete(id);
      } else {
        avatarAttempts.set(id, (avatarAttempts.get(id) || 0) + 1);
      }
    }
  }
  if (updates.length > 0) store.ingestChatsBatch(updates);
  return updates.length;
}

function chatsMissingAvatar(limit) {
  const out = [];
  const chats = Array.from(store.state.chats.values())
    .filter((c) => c && !c.avatarUrl && c.chatId && !String(c.chatId).endsWith('@broadcast'))
    .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
  for (const c of chats) {
    if ((avatarAttempts.get(c.chatId) || 0) >= AVATAR_ROUNDS) continue;
    out.push(c.chatId);
    if (out.length >= limit) break;
  }
  return out;
}

/** Fetches avatars for the most recent chats, then retries misses for a few rounds. */
export function hydrateAvatars({ limit = 200 } = {}) {
  if (avatarLoopTimer) clearTimeout(avatarLoopTimer);
  const run = async (round) => {
    avatarLoopTimer = null;
    const ids = chatsMissingAvatar(limit);
    if (ids.length === 0) return;
    try {
      await requestContactInfo(ids);
    } catch (err) {
      if (err?.status === 401) return;
    }
    if (round + 1 < AVATAR_ROUNDS) {
      avatarLoopTimer = setTimeout(() => run(round + 1), AVATAR_ROUND_DELAY_MS);
    }
  };
  return run(0);
}

/** Single-chat avatar request (chat opened / drawer shown). */
export async function hydrateChatAvatar(chatId) {
  const chat = chatId ? store.state.chats.get(chatId) : null;
  if (!chat || chat.avatarUrl) return;
  try { await requestContactInfo([chatId]); } catch (_) {}
}

/* ==========================================================================
   Chat actions: block / unblock, "Vaciar chat", "Eliminar chat"
   The server performs them in WhatsApp first; SQLite keeps every message (vault).
   ========================================================================== */
function applyChatActionResult(res) {
  if (!res || !res.chatId) return res;
  const patch = { chatId: res.chatId };
  for (const k of ['isBlocked', 'archived', 'clearedTs', 'deletedTs', 'unread', 'pinned', 'isFavorite']) {
    if (res[k] !== undefined && res[k] !== null) patch[k] = res[k];
  }
  if (res.owner) patch.owner = res.owner;
  store.upsertChat(patch);
  store.emit('chats', { chatId: res.chatId });
  if (res.clearedTs) store.emit('messages', { chatId: res.chatId, kind: 'cleared' });
  return res;
}

export async function setChatBlocked(chatId, blocked) {
  const res = await req(`/api/chat/${encodeURIComponent(chatId)}/block`, {
    method: 'POST',
    timeoutMs: 25000,
    body: JSON.stringify({ blocked: Boolean(blocked) })
  });
  return applyChatActionResult(res);
}

export async function fetchChatBlockStatus(chatId) {
  const res = await req(`/api/chat/${encodeURIComponent(chatId)}/block`, { timeoutMs: 20000 });
  return applyChatActionResult(res);
}

export async function clearChatMessages(chatId) {
  const res = await req(`/api/chat/${encodeURIComponent(chatId)}/clear`, { method: 'POST', timeoutMs: 25000, body: '{}' });
  return applyChatActionResult(res);
}

export async function deleteChatEverywhere(chatId) {
  const res = await req(`/api/chat/${encodeURIComponent(chatId)}/delete`, { method: 'POST', timeoutMs: 25000, body: '{}' });
  return applyChatActionResult(res);
}

/* ==========================================================================
   Link previews (Open Graph via server: SSRF-guarded, image inlined as data: URI)
   ========================================================================== */
const linkPreviewCache = new Map();
export function fetchLinkPreview(url) {
  const key = String(url || '');
  if (!key) return Promise.resolve(null);
  if (linkPreviewCache.has(key)) return linkPreviewCache.get(key);
  const p = req(`/api/link-preview?url=${encodeURIComponent(key)}`, { timeoutMs: 15000 })
    .catch(() => null);
  if (linkPreviewCache.size > 200) linkPreviewCache.delete(linkPreviewCache.keys().next().value);
  linkPreviewCache.set(key, p);
  return p;
}

/** Telemetry Lab: per-contact responsiveness from real persisted ACK latencies. */
export async function fetchLabContactsResponsiveness(days = 30) {
  return req(`/api/lab/contacts?days=${encodeURIComponent(days)}`, { timeoutMs: 20000 });
}
