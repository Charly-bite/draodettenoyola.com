/**
 * store.js — Canonical Reactive Store for WAOS v2 (M2 Hardened).
 *
 * CRITICAL INVARIANTS (Blueprint v1.1 + Fable 5.2 Mid-Flight Review):
 * 1. Chats are keyed STRICTLY by canonical chatId (NEVER merge homonyms by lowercase name!).
 * 2. Messages are keyed STRICTLY by hexId / clientMsgId / deterministic hash (NEVER collapse
 *    photo bursts or repeated "ok", NEVER use Math.random() keys).
 * 3. Stable Render Key (C4/Y2 Parity): once rendered, a message's DOM key NEVER re-keys on echo!
 * 4. Supports ack: -1 (failed) + retryPayload for 1-click idempotent retry (W4).
 * 5. Silent WS seq/lastEventTs updates prevent per-event chrome churn (W5).
 */

const PREFS_KEY = 'waos_v2_prefs_v1';

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

const persisted = loadPrefs();

export const SEEN_STATUSES_KEY = 'waos_v2_seen_statuses';
const SEEN_STATUSES_MAX = 2000;

function loadSeenStatuses() {
  try {
    const raw = localStorage.getItem(SEEN_STATUSES_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.map(String).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

function saveSeenStatuses(set) {
  try {
    localStorage.setItem(SEEN_STATUSES_KEY, JSON.stringify(Array.from(set).slice(-SEEN_STATUSES_MAX)));
  } catch {
    // ignore storage quota errors
  }
}

/** Deterministic FNV-1a 32-bit hex hash (Y2: zero Math.random() fallback keys!) */
export function deterministicHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Extract canonical WhatsApp hex ID from full serialized ID (e.g. true_521...@c.us_3EB0ABC -> 3EB0ABC) */
export function extractHexId(rawId) {
  if (!rawId) return '';
  const s = String(rawId).trim();
  if (!s) return '';
  if (s.startsWith('opt_') || s.startsWith('db_') || s.startsWith('h_')) return s;
  const parts = s.split('_');
  if (parts.length >= 3) return parts[2];
  return s;
}

export function normalizeTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

/** Normalize a reactions array to [{ senderId, emoji, ts }] (empty emoji = removed). */
export function normalizeReactions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const emoji = String(r.emoji ?? r.reaction ?? '').trim();
    if (!emoji) continue;
    out.push({
      senderId: String(r.senderId ?? r.sender_id ?? r.sender ?? '').trim() || 'unknown',
      emoji,
      ts: Number(r.ts ?? r.timestamp ?? 0) || 0
    });
  }
  return out;
}

function parseMentions(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    const jid = String((m && typeof m === 'object' ? (m._serialized || m.id || m.jid) : m) || '').trim();
    if (jid && !out.includes(jid)) out.push(jid);
  }
  return out;
}

function normalizeDeletedScope(raw) {
  return raw === 'me' || raw === 'everyone' ? raw : null;
}

function optionalTs(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 0) return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const parsed = Date.parse(String(raw));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Interaction fields that must survive a server echo / snapshot merge that omits them
 * (raw key aliases checked to decide whether the incoming payload actually carries the field).
 */
const INTERACTION_FIELDS = [
  ['reactions', ['reactions']],
  ['editedTs', ['editedTs', 'edited_ts']],
  ['deletedScope', ['deletedScope', 'deleted_scope']],
  ['deletedTs', ['deletedTs', 'deleted_ts']],
  ['starred', ['starred']],
  ['isForwarded', ['isForwarded', 'is_forwarded']],
  ['isViewOnce', ['isViewOnce', 'is_view_once']],
  ['mentions', ['mentions', 'mentions_json']]
];

function rawHas(raw, aliases) {
  return aliases.some((k) => raw[k] !== undefined && raw[k] !== null);
}

/** WhatsApp system rows that carry no user content ("[E2E_NOTIFICATION]", album containers…). */
export const HIDDEN_SYSTEM_TYPES = new Set([
  'e2e_notification', 'protocol', 'notification_template', 'message_history_notice',
  'gp2', 'notification', 'call_log', 'ciphertext', 'album'
]);

/** Server-side placeholder ids written when WhatsApp did not hand back the real message id. */
const SHADOW_HEX_RE = /^(out|mem)_\d/;
const SHADOW_WINDOW_MS = 15000;

/**
 * Hides outgoing "shadow" rows (hexId out_<ts>_N / mem_<ts>_*) that duplicate a real WhatsApp
 * row with the same body sent within 15 s. The server stores both when sendMessage() returns
 * no id; nothing is deleted, the duplicate is only not rendered. Input must be ts-sorted.
 */
export function collapseShadowDuplicates(sorted) {
  if (!Array.isArray(sorted) || sorted.length < 2) return sorted;
  let hasShadow = false;
  for (const m of sorted) {
    if (m.fromMe && SHADOW_HEX_RE.test(m.hexId || '')) { hasShadow = true; break; }
  }
  if (!hasShadow) return sorted;
  const realByBody = new Map();
  for (const m of sorted) {
    if (!m.fromMe || !m.body || SHADOW_HEX_RE.test(m.hexId || '') || String(m.hexId || '').startsWith('opt_')) continue;
    const list = realByBody.get(m.body);
    if (list) list.push(m.ts); else realByBody.set(m.body, [m.ts]);
  }
  return sorted.filter((m) => {
    if (!m.fromMe || !SHADOW_HEX_RE.test(m.hexId || '')) return true;
    const ts = realByBody.get(m.body);
    return !(ts && ts.some((t) => Math.abs(t - m.ts) <= SHADOW_WINDOW_MS));
  });
}

export function normalizeMessage(raw, fallbackChatId = '') {
  const chatId = String(raw.chatId || raw.chat_id || fallbackChatId || '').trim();
  const id = String(raw.id || raw.wa_id || '').trim();
  const hexId = String(raw.hexId || raw.hex_id || extractHexId(id) || '').trim();
  const clientMsgId = String(raw.clientMsgId || raw.client_msg_id || '').trim();
  const fromMe = Boolean(raw.fromMe ?? raw.from_me ?? raw.is_from_me);
  const ts = normalizeTimestampMs(raw.ts ?? raw.timestamp ?? raw.created_at);
  const body = String(raw.body ?? raw.message ?? '');
  const source = String(raw.source || (raw.is_auto_reply || raw.isAutoReply ? 'engine' : 'wa'));
  const isAutoReply = Boolean(
    raw.isAutoReply ??
    raw.is_auto_reply ??
    (source === 'engine' || source.startsWith('worker:'))
  );
  const ack = typeof raw.ack === 'number' ? raw.ack : (fromMe ? 1 : undefined);
  // author = display name; authorId = sender JID when the payload carries one (group participants)
  const rawAuthor = String(raw.author || '').trim();
  const authorIsJid = rawAuthor.includes('@');
  const author = String(
    (authorIsJid ? '' : rawAuthor) || raw.sender_name || raw.senderName || raw.name || rawAuthor || ''
  ).trim();
  const authorId = String(raw.authorId || raw.participant || (authorIsJid ? rawAuthor : '') || '').trim();
  const deletedScope = normalizeDeletedScope(raw.deletedScope ?? raw.deleted_scope);

  // Y2: Strictly deterministic key — never uses Math.random()!
  const key = hexId || clientMsgId || id || `h_${ts}_${fromMe ? 1 : 0}_${deterministicHash(`${ts}|${fromMe ? 1 : 0}|${body}`)}`;

  return {
    key,
    id: id || hexId || clientMsgId || key,
    hexId,
    clientMsgId,
    chatId,
    fromMe,
    isAutoReply,
    source,
    author,
    authorId,
    ts,
    type: String(raw.type || 'chat'),
    body,
    ack,
    quotedMsg: raw.quotedMsg || raw.quoted || null,
    quotedHex: String(raw.quotedHex || raw.quoted_hex || raw.quotedMsg?.hexId || '').trim(),
    mediaInfo: raw.mediaInfo || raw.media || null,
    waveform: Array.isArray(raw.waveform) ? raw.waveform : (Array.isArray(raw.media?.waveform) ? raw.media.waveform : null),
    transcript: raw.transcript || raw.media?.transcript || null,
    isViewOnce: Boolean(raw.isViewOnce ?? raw.is_view_once),
    revoked: Boolean(raw.revoked) || String(raw.type || '') === 'revoked',
    // WDS 2026 interactions (additive; body is NEVER erased on delete)
    reactions: normalizeReactions(raw.reactions),
    editedTs: optionalTs(raw.editedTs ?? raw.edited_ts),
    deletedScope,
    deletedTs: optionalTs(raw.deletedTs ?? raw.deleted_ts),
    isDeleted: deletedScope !== null,
    starred: Boolean(raw.starred),
    isForwarded: Boolean(raw.isForwarded ?? raw.is_forwarded),
    mentions: parseMentions(raw.mentions ?? raw.mentions_json),
    linkPreview: raw.linkPreview && typeof raw.linkPreview === 'object' ? raw.linkPreview : null,
    retryPayload: raw.retryPayload || null,
    errorText: raw.errorText || ''
  };
}

class WaosStore {
  constructor() {
    this.listeners = new Map();
    this.presenceTimers = new Map();
    // Per-chat secondary indexes so render keys NEVER churn on echo (C4 / Y2)
    this.msgLookupByChat = new Map(); // chatId -> Map<hexId|clientMsgId|id, stableRenderKey>

    this.state = {
      themeMode: persisted.themeMode || 'system', // 'system' | 'dark' | 'light'
      resolvedTheme: 'dark',
      navTab: 'chats', // 'chats' | 'statuses' | 'groups' | 'ops' | 'qr'
      chatFilter: 'all', // 'all' | 'unread' | 'ai' | 'groups'
      showArchived: false,
      searchQuery: '',
      activeChatId: null,
      mobileView: 'list', // 'list' | 'chat'
      drawerOpen: false,
      drawerTab: 'ai', // 'ai' | 'search' | 'info'

      // Canonical maps (strictly keyed by canonical chatId)
      chats: new Map(),
      aliasToCanonical: new Map(),
      messagesByChat: new Map(),
      hasOlderByChat: new Map(),
      loadingChatId: null,
      unreadDivider: null, // { chatId, count, anchorKey }

      // Composer / Interaction
      replyTarget: null,
      pendingAttachment: null,
      drafts: { ...(persisted.drafts || {}) },
      localPinned: new Set(Array.isArray(persisted.pinned) ? persisted.pinned : []),
      localMuted: new Set(Array.isArray(persisted.muted) ? persisted.muted : []),
      localArchived: new Set(Array.isArray(persisted.archived) ? persisted.archived : []),

      // WAOS Views Data
      statuses: [],
      groups: [],
      stickers: [],
      llmModels: [],
      selectedModel: 'auto',
      voiceTranscripts: new Map(),
      aiSuggestions: { chatId: null, loading: false, items: [], provider: '', error: '' },
      contactPersonalities: {},
      chatLanguages: {},
      globalLanguage: 'es',

      // Gateway / Realtime / Ops Telemetry
      gateway: {
        connected: false,
        connectionStatus: 'initializing',
        account: null,
        qr: null,
        loadingProgress: null,
        lastError: null,
        autoReplyEnabled: false,
        iaMode: 'passive',
        uptimeSeconds: 0,
        messagesSentToday: 0,
        todayMessages: 0,
        totalTokensUsed: 0,
        memory: {}
      },
      ws: {
        status: 'connecting', // 'connecting' | 'open' | 'reconnecting' | 'offline'
        protocol: 'legacy', // 'v1' | 'legacy'
        seq: 0,
        lastEventTs: 0
      },
      ops: {
        rttSummary: null,
        rttByChat: {},
        muxTelemetry: null,
        muxReceivedAt: 0,
        accounts: []
      },

      // UI Overlays
      lightbox: { open: false, items: [], index: 0, zoom: 1 },
      authRequired: false,

      // WDS 2026 UI state
      activeAdminTab: 'ops',
      editingMessage: null, // { chatId, hexId, body } | null
      selectedMsgKeys: new Set(),
      groupInfoCache: new Map(), // chatId -> { chatId, subject, description, participants[], stale?, fetchedAt }
      revealedDeletedKeys: new Set(),
      seenStatusIds: loadSeenStatuses(), // 100% stealth: localStorage only, never a WA view receipt
      rttStatuses: new Map() // chatId -> RTT badge { light, label, rttMs, color, ... }
    };
  }

  /* Convenience read-only aliases for WDS 2026 UI state (store.X === store.state.X) */
  get activeAdminTab() { return this.state.activeAdminTab; }
  get editingMessage() { return this.state.editingMessage; }
  get selectedMsgKeys() { return this.state.selectedMsgKeys; }
  get groupInfoCache() { return this.state.groupInfoCache; }
  get revealedDeletedKeys() { return this.state.revealedDeletedKeys; }
  get seenStatusIds() { return this.state.seenStatusIds; }
  get rttStatuses() { return this.state.rttStatuses; }

  subscribe(slice, fn) {
    if (!this.listeners.has(slice)) this.listeners.set(slice, new Set());
    this.listeners.get(slice).add(fn);
    return () => this.listeners.get(slice)?.delete(fn);
  }

  emit(slice, detail = null) {
    const set = this.listeners.get(slice);
    if (set) {
      for (const fn of set) {
        try {
          fn(this.state, detail);
        } catch (err) {
          console.error(`[store:${slice}] listener error`, err);
        }
      }
    }
  }

  persistPrefs() {
    savePrefs({
      themeMode: this.state.themeMode,
      drafts: this.state.drafts,
      pinned: Array.from(this.state.localPinned),
      muted: Array.from(this.state.localMuted),
      archived: Array.from(this.state.localArchived)
    });
  }

  /* ========================================================================
     Canonical Chat ID Resolution (NO homonym name merging!)
     ======================================================================== */
  registerAliases(canonicalId, aliases = []) {
    if (!canonicalId) return;
    this.state.aliasToCanonical.set(canonicalId, canonicalId);
    for (const al of aliases) {
      const clean = String(al || '').trim();
      if (clean && clean !== canonicalId) {
        this.state.aliasToCanonical.set(clean, canonicalId);
      }
    }
  }

  resolveChatId(rawId) {
    const clean = String(rawId || '').trim();
    if (!clean) return '';
    return this.state.aliasToCanonical.get(clean) || clean;
  }

  /* ========================================================================
     Chat Upsert & State Mutations
     ======================================================================== */
  upsertChat(raw) {
    const rawId = String(raw.chatId || raw.chat_id || raw.id || '').trim();
    if (!rawId || rawId === 'status@broadcast') return null;

    const chatId = this.resolveChatId(rawId);
    if (Array.isArray(raw.aliases)) this.registerAliases(chatId, raw.aliases);
    if (raw.lid) this.registerAliases(chatId, [raw.lid]);

    const prev = this.state.chats.get(chatId);
    const isGroup = Boolean(raw.isGroup ?? raw.is_group ?? chatId.endsWith('@g.us') ?? prev?.isGroup);
    const name = this.#pickBetterName(prev?.name, raw.name || raw.contactName, chatId);

    // Unified WAOS owner model ('manual' | 'engine' | 'worker')
    let aiOwner = prev?.aiOwner || 'manual';
    if (raw.owner && ['manual', 'engine', 'worker'].includes(raw.owner)) {
      aiOwner = raw.owner;
    } else if (raw.worker) {
      aiOwner = 'worker';
    } else if (typeof raw.botEnabled === 'boolean' || typeof raw.aiEnabled === 'boolean' || typeof raw.autoReply === 'boolean') {
      const enabled = Boolean(raw.botEnabled ?? raw.aiEnabled ?? raw.autoReply);
      if (aiOwner !== 'worker') aiOwner = enabled ? 'engine' : 'manual';
    }

    const lastTs = raw.lastTimestamp ?? raw.lastMessageTime ?? raw.last_ts ?? prev?.lastTimestamp ?? 0;
    const normalizedLastTs = lastTs ? normalizeTimestampMs(lastTs) : (prev?.lastTimestamp || 0);

    const chat = {
      chatId,
      name,
      isGroup,
      avatarUrl: raw.avatarUrl || raw.avatar || prev?.avatarUrl || null,
      pinned: raw.pinned !== undefined ? Boolean(raw.pinned) : (prev?.pinned ?? this.state.localPinned.has(chatId)),
      archived: raw.archived !== undefined ? Boolean(raw.archived) : (prev?.archived ?? this.state.localArchived.has(chatId)),
      mutedUntil: raw.mutedUntil ?? raw.muted_until ?? prev?.mutedUntil ?? (this.state.localMuted.has(chatId) ? Number.MAX_SAFE_INTEGER : 0),
      unread: raw.unread !== undefined ? Number(raw.unread) : (raw.unreadCount !== undefined ? Number(raw.unreadCount) : (prev?.unread || 0)),
      lastMessage: raw.lastMessage !== undefined ? String(raw.lastMessage || '') : (prev?.lastMessage || ''),
      lastTimestamp: normalizedLastTs,
      lastFromMe: raw.lastFromMe !== undefined ? Boolean(raw.lastFromMe) : (raw.lastMessageFromMe !== undefined ? Boolean(raw.lastMessageFromMe) : (prev?.lastFromMe || false)),
      lastAck: raw.lastAck !== undefined ? raw.lastAck : prev?.lastAck,
      aiOwner,
      workerName: raw.worker ?? raw.workerName ?? prev?.workerName ?? null,
      breaker: raw.breaker !== undefined ? Boolean(raw.breaker) : (prev?.breaker || false),
      breakerReason: raw.breakerReason ?? raw.reason ?? prev?.breakerReason ?? '',
      personality: raw.personality || raw.pinnedPersonality || prev?.personality || this.state.contactPersonalities[chatId] || 'auto',
      language: raw.language || prev?.language || this.state.chatLanguages[chatId] || this.state.globalLanguage || 'es',
      presence: prev?.presence || null,
      participants: raw.participants ?? prev?.participants ?? 0,
      isFavorite: raw.isFavorite !== undefined
        ? Boolean(raw.isFavorite)
        : (raw.favorite !== undefined ? Boolean(raw.favorite) : Boolean(prev?.isFavorite)),
      lastIsDeleted: raw.lastIsDeleted !== undefined ? Boolean(raw.lastIsDeleted) : Boolean(prev?.lastIsDeleted),
      isBlocked: raw.isBlocked !== undefined ? Boolean(raw.isBlocked) : Boolean(prev?.isBlocked),
      clearedTs: raw.clearedTs !== undefined ? normalizeTimestampMs(raw.clearedTs || 0) : (prev?.clearedTs || 0),
      deletedTs: raw.deletedTs !== undefined ? normalizeTimestampMs(raw.deletedTs || 0) : (prev?.deletedTs || 0),
      rttBadge: raw.rttBadge ?? this.state.rttStatuses.get(chatId) ?? prev?.rttBadge ?? null,
      aliases: Array.from(new Set([...(prev?.aliases || []), ...(Array.isArray(raw.aliases) ? raw.aliases : []), ...(raw.lid ? [raw.lid] : [])]))
    };

    // "Vaciar/Eliminar chat": nothing at or before clearedTs is shown, including the preview
    if (chat.clearedTs > 0 && chat.lastTimestamp <= chat.clearedTs) {
      chat.lastMessage = '';
      chat.lastIsDeleted = false;
    }
    this.state.chats.set(chatId, chat);
    return chat;
  }

  /** true while a chat deleted from WAOS has had no newer message (WhatsApp semantics). */
  isChatDeleted(chat) {
    return Boolean(chat && chat.deletedTs > 0 && (chat.lastTimestamp || 0) <= chat.deletedTs);
  }

  #pickBetterName(prevName, incomingName, chatId) {
    const cleanIn = String(incomingName || '').trim();
    const bare = chatId.split('@')[0];
    const isGeneric = (s) => !s || s === 'Unknown' || s === bare || /^\+?\d{7,}$/.test(s);
    if (cleanIn && !isGeneric(cleanIn)) return cleanIn;
    if (prevName && !isGeneric(prevName)) return prevName;
    return cleanIn || prevName || bare;
  }

  ingestChatsBatch(chatList, { emit = true } = {}) {
    if (!Array.isArray(chatList)) return;
    for (const c of chatList) {
      const chat = this.upsertChat(c);
      if (chat && Array.isArray(c.messages) && c.messages.length > 0) {
        this.mergeMessages(chat.chatId, c.messages, { emit: false, updateChatSummary: true });
      }
    }
    if (emit) this.emit('chats');
  }

  /* ========================================================================
     Messages Store (Stable Render Key + Zero-Destructive Merge + Failed State)
     ======================================================================== */
  #getLookup(chatId) {
    let idx = this.msgLookupByChat.get(chatId);
    if (!idx) {
      idx = new Map();
      this.msgLookupByChat.set(chatId, idx);
    }
    return idx;
  }

  #indexMsg(lookup, msg) {
    lookup.set(msg.key, msg.key);
    if (msg.hexId) lookup.set(msg.hexId, msg.key);
    if (msg.clientMsgId) lookup.set(msg.clientMsgId, msg.key);
    if (msg.id) lookup.set(msg.id, msg.key);
  }

  mergeMessages(rawChatId, rawMessages, { emit = true, updateChatSummary = true } = {}) {
    const chatId = this.resolveChatId(rawChatId);
    if (!chatId || !Array.isArray(rawMessages)) return { inserted: 0, updated: 0, newKeys: [] };

    let msgMap = this.state.messagesByChat.get(chatId);
    if (!msgMap) {
      msgMap = new Map();
      this.state.messagesByChat.set(chatId, msgMap);
    }
    const lookup = this.#getLookup(chatId);

    let latestMsg = null;
    let inserted = 0;
    let updated = 0;
    const newKeys = [];

    for (const raw of rawMessages) {
      const msg = normalizeMessage(raw, chatId);

      // Step 1: Resolve existing stable render key by exact id / hexId / clientMsgId (NEVER re-key!)
      let stableKey =
        (msg.clientMsgId && lookup.get(msg.clientMsgId)) ||
        (msg.hexId && lookup.get(msg.hexId)) ||
        (msg.id && lookup.get(msg.id)) ||
        lookup.get(msg.key) ||
        null;

      // Step 2 (Y2): Run 30s body heuristic ONLY if NO id matched and incoming is real server echo
      if (!stableKey && msg.fromMe && msg.hexId && !msg.hexId.startsWith('opt_')) {
        for (const [k, existing] of msgMap.entries()) {
          if (
            k.startsWith('opt_') &&
            existing.fromMe &&
            existing.ack !== -1 &&
            !existing.hexId.match(/^[0-9A-F]{10,}$/i) &&
            existing.body === msg.body &&
            Math.abs(existing.ts - msg.ts) < 30000
          ) {
            stableKey = k;
            break;
          }
        }
      }

      const existing = stableKey ? msgMap.get(stableKey) : null;
      if (existing) {
        // Keep existing.key stable so DOM row NEVER churns (C4/Y2 parity!)
        let mergedAck = existing.ack;
        if (typeof msg.ack === 'number') {
          if (msg.ack === -1) {
            mergedAck = existing.ack >= 1 ? existing.ack : -1;
          } else if (typeof existing.ack !== 'number' || existing.ack <= 0) {
            mergedAck = msg.ack;
          } else {
            mergedAck = Math.max(existing.ack, msg.ack);
          }
        }

        // Revoke temporary optimistic blob URL if replaced by real server media
        if (existing.mediaInfo?.objectUrl && msg.body !== existing.body) {
          try { URL.revokeObjectURL(existing.mediaInfo.objectUrl); } catch {}
        }

        const merged = {
          ...existing,
          ...msg,
          key: existing.key,
          ack: mergedAck,
          quotedMsg: msg.quotedMsg || existing.quotedMsg,
          quotedHex: msg.quotedHex || existing.quotedHex,
          waveform: msg.waveform || existing.waveform,
          transcript: msg.transcript || existing.transcript,
          mediaInfo: msg.mediaInfo || (msg.body.includes('[MEDIA:') ? null : existing.mediaInfo),
          retryPayload: mergedAck >= 1 ? null : (msg.retryPayload || existing.retryPayload),
          errorText: mergedAck >= 0 ? '' : (msg.errorText || existing.errorText)
        };
        // WDS 2026: keep reactions/edit/delete/star/forward/mentions when the echo omits them
        for (const [field, aliases] of INTERACTION_FIELDS) {
          if (!rawHas(raw, aliases)) merged[field] = existing[field];
        }
        if (existing.deletedScope && !merged.deletedScope) {
          // A delete is sticky: snapshots that predate it never resurrect the message
          merged.deletedScope = existing.deletedScope;
          merged.deletedTs = existing.deletedTs;
        }
        merged.isDeleted = Boolean(merged.deletedScope);
        if (!merged.body && existing.body && merged.isDeleted) merged.body = existing.body;
        msgMap.set(existing.key, merged);
        this.#indexMsg(lookup, merged);
        updated++;
        if (!latestMsg || merged.ts >= latestMsg.ts) latestMsg = merged;
      } else {
        msgMap.set(msg.key, msg);
        this.#indexMsg(lookup, msg);
        inserted++;
        newKeys.push(msg.key);
        if (!latestMsg || msg.ts >= latestMsg.ts) latestMsg = msg;
      }
    }

    if (updateChatSummary && latestMsg && latestMsg.deletedScope !== 'me') {
      const chat = this.state.chats.get(chatId) || this.upsertChat({ chatId, name: latestMsg.author });
      if (chat && latestMsg.ts >= (chat.lastTimestamp || 0)) {
        chat.lastMessage = latestMsg.body;
        chat.lastTimestamp = latestMsg.ts;
        chat.lastFromMe = latestMsg.fromMe;
        chat.lastIsDeleted = latestMsg.deletedScope === 'everyone';
        if (typeof latestMsg.ack === 'number') chat.lastAck = latestMsg.ack;
      }
    }

    // Resolve unread divider anchor if we just loaded history for a chat with unread count
    if (this.state.unreadDivider && this.state.unreadDivider.chatId === chatId && !this.state.unreadDivider.anchorKey) {
      this.#computeUnreadAnchor(chatId);
    }

    if (emit) {
      if (this.state.activeChatId === chatId) {
        this.emit('messages', { chatId });
      }
      this.emit('chats', { chatId });
    }

    return { inserted, updated, newKeys };
  }

  #computeUnreadAnchor(chatId) {
    const div = this.state.unreadDivider;
    if (!div || div.chatId !== chatId || div.count <= 0) return;
    const msgs = this.getMessages(chatId);
    const incoming = msgs.filter((m) => !m.fromMe);
    if (incoming.length === 0) return;
    const idx = Math.max(0, incoming.length - div.count);
    div.anchorKey = incoming[idx].key;
  }

  /** Visible stream for a chat (rows deleted "for me" are hidden; "everyone" tombstones stay). */
  getMessages(rawChatId) {
    const chatId = this.resolveChatId(rawChatId);
    const map = this.state.messagesByChat.get(chatId);
    if (!map) return [];
    const clearedTs = this.state.chats.get(chatId)?.clearedTs || 0;
    return collapseShadowDuplicates(Array.from(map.values())
      .filter((m) => m.deletedScope !== 'me' && !HIDDEN_SYSTEM_TYPES.has(m.type) && !(clearedTs > 0 && m.ts <= clearedTs))
      .sort((a, b) => (a.ts - b.ts) || a.key.localeCompare(b.key)));
  }

  getMessageByKey(rawChatId, key) {
    const chatId = this.resolveChatId(rawChatId);
    const map = this.state.messagesByChat.get(chatId);
    if (!map) return null;
    if (map.has(key)) return map.get(key);
    const lookup = this.msgLookupByChat.get(chatId);
    const stableKey = lookup?.get(key);
    return stableKey ? (map.get(stableKey) || null) : null;
  }

  /** W4: Mark an optimistic/pending message failed (ack = -1) with retry support */
  markMessageFailed(rawChatId, key, errorText = '') {
    const chatId = this.resolveChatId(rawChatId);
    const msg = this.getMessageByKey(chatId, key);
    if (!msg) return;
    msg.ack = -1;
    msg.errorText = String(errorText || 'No se pudo enviar');
    if (this.state.activeChatId === chatId) {
      this.emit('message:ack', { chatId, key: msg.key, ack: -1 });
    }
    this.emit('chats', { chatId });
  }

  /** W4: Reset a failed message back to pending (ack = 0) before retrying */
  markMessagePending(rawChatId, key) {
    const chatId = this.resolveChatId(rawChatId);
    const msg = this.getMessageByKey(chatId, key);
    if (!msg) return;
    msg.ack = 0;
    msg.errorText = '';
    if (this.state.activeChatId === chatId) {
      this.emit('message:ack', { chatId, key: msg.key, ack: 0 });
    }
  }

  updateMessageAck(rawChatId, rawIdOrHex, ack) {
    const chatId = this.resolveChatId(rawChatId);
    const hex = extractHexId(rawIdOrHex);
    if (typeof ack !== 'number') return;

    const searchChats = chatId && this.state.messagesByChat.has(chatId)
      ? [chatId]
      : Array.from(this.state.messagesByChat.keys());

    for (const cid of searchChats) {
      const map = this.state.messagesByChat.get(cid);
      const lookup = this.msgLookupByChat.get(cid);
      if (!map) continue;
      const stableKey = lookup?.get(hex) || lookup?.get(String(rawIdOrHex)) || hex;
      const target = map.get(stableKey) || map.get(String(rawIdOrHex));
      if (target) {
        // Allow -1 failure on pending messages, otherwise monotonic upgrade only
        if (ack === -1) {
          if (typeof target.ack === 'number' && target.ack >= 1) return;
        } else if (typeof target.ack === 'number' && target.ack >= 1 && ack <= target.ack) {
          return;
        }
        target.ack = ack;
        if (ack >= 1) {
          target.retryPayload = null;
          target.errorText = '';
        }
        const chat = this.state.chats.get(cid);
        if (chat && chat.lastFromMe && Math.abs((chat.lastTimestamp || 0) - target.ts) < 2000) {
          chat.lastAck = ack;
          this.emit('chats', { chatId: cid });
        }
        if (this.state.activeChatId === cid) {
          this.emit('message:ack', { chatId: cid, key: target.key, ack });
        }
        return;
      }
    }
  }

  /** Locate a stored message (including hidden "for me" rows) by hexId / id / clientMsgId / key. */
  #findMessage(rawChatId, rawIdOrHex) {
    const hex = extractHexId(rawIdOrHex);
    const chatId = this.resolveChatId(rawChatId);
    const candidates = chatId && this.state.messagesByChat.has(chatId)
      ? [chatId]
      : Array.from(this.state.messagesByChat.keys());
    for (const cid of candidates) {
      const map = this.state.messagesByChat.get(cid);
      const lookup = this.msgLookupByChat.get(cid);
      if (!map) continue;
      const stableKey = lookup?.get(hex) || lookup?.get(String(rawIdOrHex)) || hex;
      const target = map.get(stableKey) || map.get(String(rawIdOrHex));
      if (target) return { chatId: cid, msg: target };
    }
    return null;
  }

  /** Legacy patch entry point (kept for compatibility) — routes through applyMessageUpdate. */
  updateMessagePatch(rawChatId, rawIdOrHex, patch) {
    this.applyMessageUpdate(rawChatId, rawIdOrHex, patch || {});
  }

  /** Recompute chat preview (lastMessage/lastTimestamp/...) from the latest visible message. */
  #recomputeChatSummary(chatId) {
    const chat = this.state.chats.get(chatId);
    if (!chat) return;
    const visible = this.getMessages(chatId);
    const last = visible.length > 0 ? visible[visible.length - 1] : null;
    if (!last) {
      chat.lastMessage = '';
      chat.lastIsDeleted = false;
      return;
    }
    chat.lastMessage = last.body;
    chat.lastTimestamp = last.ts;
    chat.lastFromMe = last.fromMe;
    chat.lastIsDeleted = last.deletedScope === 'everyone';
    if (typeof last.ack === 'number') chat.lastAck = last.ack;
  }

  /**
   * WDS 2026: replace a message's reactions in place (stable render key preserved).
   * Returns the updated message or null when unknown.
   */
  applyMessageReaction(rawChatId, hexId, reactions, { emit = true } = {}) {
    const found = this.#findMessage(rawChatId, hexId);
    if (!found) return null;
    found.msg.reactions = normalizeReactions(reactions);
    if (emit) this.emit('messages', { chatId: found.chatId, key: found.msg.key, kind: 'reaction' });
    return found.msg;
  }

  /**
   * WDS 2026: apply a message:update patch (edit / non-destructive delete / star / transcript ...).
   * - deletedScope 'me'       → row hidden from getMessages(), chat preview recomputed, deselected.
   * - deletedScope 'everyone' → tombstone; original body is NEVER erased (vault reveal).
   * Returns the updated message or null when unknown.
   */
  applyMessageUpdate(rawChatId, hexId, patch = {}, { emit = true } = {}) {
    const found = this.#findMessage(rawChatId, hexId);
    if (!found || !patch || typeof patch !== 'object') return null;
    const { chatId, msg } = found;

    const scope = normalizeDeletedScope(patch.deletedScope ?? patch.deleted_scope);
    if (scope) {
      // 'me' is terminal locally (hidden); otherwise the incoming scope applies
      if (msg.deletedScope !== 'me') msg.deletedScope = scope;
      msg.deletedTs = optionalTs(patch.deletedTs ?? patch.deleted_ts) || msg.deletedTs || Date.now();
    }
    msg.isDeleted = Boolean(msg.deletedScope);

    // Body edits — never erase a body (empty/undefined bodies and delete patches are ignored)
    if (typeof patch.body === 'string' && patch.body !== '' && !scope) {
      msg.body = patch.body;
    }
    const editedTs = optionalTs(patch.editedTs ?? patch.edited_ts);
    if (editedTs) msg.editedTs = editedTs;
    if (typeof patch.starred === 'boolean') msg.starred = patch.starred;
    if (Array.isArray(patch.reactions)) msg.reactions = normalizeReactions(patch.reactions);
    if (patch.isForwarded !== undefined) msg.isForwarded = Boolean(patch.isForwarded);
    if (patch.isViewOnce !== undefined) msg.isViewOnce = Boolean(patch.isViewOnce);
    if (patch.mentions !== undefined) msg.mentions = parseMentions(patch.mentions);
    if (patch.transcript !== undefined && patch.transcript !== null) msg.transcript = patch.transcript;
    if (patch.revoked !== undefined) msg.revoked = Boolean(patch.revoked);
    if (Array.isArray(patch.waveform)) msg.waveform = patch.waveform;
    if (typeof patch.ack === 'number') msg.ack = patch.ack;
    if (patch.mediaInfo) msg.mediaInfo = patch.mediaInfo;

    if (msg.deletedScope === 'me') {
      this.state.selectedMsgKeys.delete(msg.key);
      this.state.revealedDeletedKeys.delete(msg.key);
      if (this.state.editingMessage && this.state.editingMessage.hexId === msg.hexId) this.state.editingMessage = null;
    }

    const bodyChanged = typeof patch.body === 'string' && patch.body !== '' && !scope;
    if (scope || bodyChanged) {
      const visible = this.getMessages(chatId);
      const last = visible[visible.length - 1];
      if (scope === 'me' || (last && last.key === msg.key)) this.#recomputeChatSummary(chatId);
    }

    if (emit) {
      this.emit('messages', { chatId, key: msg.key, kind: 'update' });
      if (scope || bodyChanged) this.emit('chats', { chatId });
      if (scope === 'me') this.emit('selection', { removed: msg.key });
    }
    return msg;
  }

  /* ========================================================================
     UI State Actions
     ======================================================================== */
  setThemeMode(mode) {
    const valid = ['system', 'dark', 'light'].includes(mode) ? mode : 'system';
    this.state.themeMode = valid;
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    this.state.resolvedTheme = valid === 'system' ? (prefersDark ? 'dark' : 'light') : valid;
    document.documentElement.dataset.theme = this.state.resolvedTheme;
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', this.state.resolvedTheme === 'dark' ? '#161717' : '#FFFFFF');
    // Mirror for /login (plain page, no store): it reads this key to match the app theme
    try { localStorage.setItem('waos_v2_theme', valid); } catch (_) {}
    this.persistPrefs();
    this.emit('theme');
  }

  setNavTab(tab) {
    this.state.navTab = tab;
    document.body.dataset.navTab = tab;
    if (tab === 'ops' || tab === 'qr') {
      this.state.mobileView = 'chat';
      document.body.dataset.mobileView = 'chat';
    } else if (!this.state.activeChatId) {
      this.state.mobileView = 'list';
      document.body.dataset.mobileView = 'list';
    }
    this.emit('nav');
  }

  setChatFilter(filter) {
    this.state.chatFilter = filter;
    this.state.showArchived = false;
    this.emit('chats');
  }

  setShowArchived(flag) {
    this.state.showArchived = Boolean(flag);
    this.emit('chats');
  }

  setSearchQuery(query) {
    this.state.searchQuery = String(query || '');
    this.emit('chats');
  }

  setActiveChat(rawChatId) {
    const chatId = rawChatId ? this.resolveChatId(rawChatId) : null;
    const changed = this.state.activeChatId !== chatId;
    this.state.activeChatId = chatId;
    this.state.replyTarget = null;
    this.state.pendingAttachment = null;
    this.state.unreadDivider = null;
    if (changed) {
      const hadSelection = this.state.selectedMsgKeys.size > 0;
      this.state.selectedMsgKeys.clear();
      this.state.revealedDeletedKeys.clear();
      if (this.state.editingMessage) {
        this.state.editingMessage = null;
        this.emit('editing');
      }
      if (hadSelection) this.emit('selection', { cleared: true });
    }

    if (chatId) {
      const chat = this.state.chats.get(chatId);
      if (chat && chat.unread > 0) {
        this.state.unreadDivider = { chatId, count: chat.unread, anchorKey: null };
        this.#computeUnreadAnchor(chatId);
        chat.unread = 0;
      }
      this.state.navTab = 'chats';
      document.body.dataset.navTab = 'chats';
      this.state.mobileView = 'chat';
      document.body.dataset.mobileView = 'chat';
    } else {
      this.state.mobileView = 'list';
      document.body.dataset.mobileView = 'list';
      this.state.drawerOpen = false;
    }

    if (changed || !chatId) {
      this.emit('activeChat', { chatId });
      this.emit('drawer');
    }
    this.emit('chats');
    this.emit('nav');
  }

  clearUnreadDivider(chatId) {
    if (this.state.unreadDivider && this.state.unreadDivider.chatId === chatId) {
      this.state.unreadDivider = null;
    }
  }

  setMobileView(view) {
    this.state.mobileView = view === 'chat' ? 'chat' : 'list';
    document.body.dataset.mobileView = this.state.mobileView;
    this.emit('nav');
  }

  setDrawer(open, tab = null) {
    this.state.drawerOpen = Boolean(open);
    if (tab) this.state.drawerTab = tab;
    this.emit('drawer');
  }

  setDraft(rawChatId, text, { emit = true } = {}) {
    const chatId = this.resolveChatId(rawChatId);
    if (!chatId) return;
    const clean = String(text || '');
    const prev = this.state.drafts[chatId] || '';
    if (clean === prev) return;
    if (clean) this.state.drafts[chatId] = clean;
    else delete this.state.drafts[chatId];
    this.persistPrefs();
    if (emit) this.emit('draft', { chatId });
  }

  setReplyTarget(target) {
    this.state.replyTarget = target;
    this.emit('composer');
  }

  setPendingAttachment(att) {
    this.state.pendingAttachment = att;
    this.emit('composer');
  }

  setChatPresence(rawChatId, presence) {
    const chatId = this.resolveChatId(rawChatId);
    const chat = this.state.chats.get(chatId);
    if (!chat) return;
    if (chat.presence === (presence || null)) return;
    chat.presence = presence || null;

    if (this.presenceTimers.has(chatId)) {
      clearTimeout(this.presenceTimers.get(chatId));
      this.presenceTimers.delete(chatId);
    }
    if (presence === 'typing' || presence === 'recording') {
      const t = setTimeout(() => {
        const c = this.state.chats.get(chatId);
        if (c && c.presence === presence) {
          c.presence = null;
          this.emit('presence', { chatId });
          this.emit('chats', { chatId });
        }
      }, 9000);
      this.presenceTimers.set(chatId, t);
    }
    this.emit('presence', { chatId });
    this.emit('chats', { chatId });
  }

  toggleLocalChatFlag(rawChatId, field) {
    const chatId = this.resolveChatId(rawChatId);
    const chat = this.state.chats.get(chatId);
    if (!chat) return false;
    let nextVal = false;

    if (field === 'pinned') {
      nextVal = !chat.pinned;
      chat.pinned = nextVal;
      if (nextVal) this.state.localPinned.add(chatId);
      else this.state.localPinned.delete(chatId);
    } else if (field === 'archived') {
      nextVal = !chat.archived;
      chat.archived = nextVal;
      if (nextVal) this.state.localArchived.add(chatId);
      else this.state.localArchived.delete(chatId);
    } else if (field === 'muted') {
      nextVal = !(chat.mutedUntil && chat.mutedUntil > Date.now());
      chat.mutedUntil = nextVal ? Number.MAX_SAFE_INTEGER : 0;
      if (nextVal) this.state.localMuted.add(chatId);
      else this.state.localMuted.delete(chatId);
    } else if (field === 'favorite' || field === 'isFavorite') {
      nextVal = !chat.isFavorite;
      chat.isFavorite = nextVal;
    } else if (field === 'unread') {
      nextVal = chat.unread === 0;
      chat.unread = nextVal ? 1 : 0;
    }

    this.persistPrefs();
    this.emit('chats', { chatId });
    return nextVal;
  }

  setGateway(patch) {
    Object.assign(this.state.gateway, patch || {});
    this.emit('gateway');
  }

  /** W5: Only emit 'ws' when visible connection status/protocol actually changes */
  setWs(patch) {
    if (!patch) return;
    const prevStatus = this.state.ws.status;
    const prevProto = this.state.ws.protocol;
    Object.assign(this.state.ws, patch);
    if (this.state.ws.status !== prevStatus || this.state.ws.protocol !== prevProto) {
      this.emit('ws');
    }
  }

  setOps(patch) {
    Object.assign(this.state.ops, patch || {});
    if (patch && patch.muxTelemetry && Array.isArray(patch.muxTelemetry.workers)) {
      this.state.ops.muxReceivedAt = Date.now();
      for (const w of patch.muxTelemetry.workers) {
        if (!w || !w.chatId) continue;
        const chat = this.state.chats.get(this.resolveChatId(w.chatId));
        if (chat) {
          chat.workerName = w.name || chat.workerName;
          if (w.breaker) {
            chat.breaker = true;
            chat.breakerReason = w.reason || 'Circuit breaker activo';
          } else {
            chat.breaker = false;
            chat.breakerReason = '';
            if (w.mode === 'active' || w.state === 'active') chat.aiOwner = 'worker';
          }
        }
      }
      this.emit('chats');
    }
    this.emit('ops');
  }

  setLightbox(patch) {
    Object.assign(this.state.lightbox, patch || {});
    this.emit('lightbox');
  }

  /* ========================================================================
     WDS 2026 UI actions: multi-select, edit mode, vault reveal, stealth
     statuses, admin tabs, group info / @mention names & RTT badges
     ======================================================================== */
  /** Toggle a message key in the multi-select set. Returns true when now selected. */
  toggleSelectMessage(msgKey) {
    const key = String(msgKey || '');
    if (!key) return false;
    const set = this.state.selectedMsgKeys;
    const selected = !set.has(key);
    if (selected) set.add(key);
    else set.delete(key);
    this.emit('selection', { key, selected });
    return selected;
  }

  clearSelection() {
    this.state.selectedMsgKeys.clear();
    this.emit('selection', { cleared: true });
  }

  isSelecting() {
    return this.state.selectedMsgKeys.size > 0;
  }

  /** Selected (visible) messages of a chat in stream order. */
  getSelectedMessages(rawChatId = this.state.activeChatId) {
    if (!rawChatId || this.state.selectedMsgKeys.size === 0) return [];
    return this.getMessages(rawChatId).filter((m) => this.state.selectedMsgKeys.has(m.key));
  }

  /** target: { chatId, hexId, body } | null — drives the composer edit strip (Task 4). */
  setEditingMessage(target) {
    this.state.editingMessage = target && target.hexId
      ? {
          chatId: this.resolveChatId(target.chatId || this.state.activeChatId),
          hexId: String(target.hexId),
          body: String(target.body ?? '')
        }
      : null;
    if (this.state.editingMessage) this.state.replyTarget = null;
    this.emit('editing');
    this.emit('composer');
  }

  /** Toggle the "Ver original" vault reveal for a deleted-for-everyone message. Returns new state. */
  toggleRevealDeleted(msgKey) {
    const key = String(msgKey || '');
    if (!key) return false;
    const set = this.state.revealedDeletedKeys;
    const next = !set.has(key);
    if (next) set.add(key);
    else set.delete(key);
    if (this.state.activeChatId) this.emit('messages', { chatId: this.state.activeChatId, key, kind: 'reveal' });
    return next;
  }

  /** 100% stealth: seen state is local only (never sends a WhatsApp view receipt). */
  markStatusSeen(storyId) {
    const id = String(storyId || '');
    if (!id || this.state.seenStatusIds.has(id)) return;
    this.state.seenStatusIds.add(id);
    saveSeenStatuses(this.state.seenStatusIds);
    this.emit('statuses', { seen: id });
  }

  isStatusSeen(storyId) {
    return this.state.seenStatusIds.has(String(storyId || ''));
  }

  setActiveAdminTab(tab) {
    const next = String(tab || 'ops');
    if (this.state.activeAdminTab === next) return;
    this.state.activeAdminTab = next;
    this.emit('adminTab', { tab: next });
    this.emit('nav');
  }

  /** Cache group-info ({ subject, participants[] }) for @mentions & the drawer. */
  setGroupInfo(rawChatId, info) {
    const chatId = this.resolveChatId(rawChatId);
    if (!chatId || !info || typeof info !== 'object') return null;
    const entry = {
      ...info,
      chatId,
      participants: Array.isArray(info.participants) ? info.participants : [],
      fetchedAt: Date.now()
    };
    this.state.groupInfoCache.set(chatId, entry);
    const chat = this.state.chats.get(chatId);
    if (chat && entry.participants.length > 0) chat.participants = entry.participants.length;
    this.emit('groupInfo', { chatId });
    return entry;
  }

  /**
   * Resolve an @mention (digits or JID) to a display name: group participants
   * (groupInfoCache) first, then known 1:1 chats. Returns null when unknown.
   */
  resolveMentionName(digitsOrJid, rawChatId = this.state.activeChatId) {
    const raw = String(digitsOrJid || '').trim();
    if (!raw) return null;
    const digits = raw.split('@')[0].replace(/\D/g, '');
    const info = rawChatId ? this.state.groupInfoCache.get(this.resolveChatId(rawChatId)) : null;
    if (info) {
      for (const p of info.participants) {
        const pid = String(p?.id || '');
        const pDigits = String(p?.phone || pid.split('@')[0]).replace(/\D/g, '');
        if (pid === raw || (digits && pDigits === digits)) {
          if (p.name) return String(p.name);
          break;
        }
      }
    }
    if (!digits) return null;
    for (const suffix of ['@c.us', '@lid']) {
      const chat = this.state.chats.get(this.resolveChatId(`${digits}${suffix}`));
      if (chat && chat.name && chat.name !== digits) return chat.name;
    }
    return null;
  }

  /** Merge an RTT map { chatId: badge } into rttStatuses and each chat.rttBadge. */
  setRttStatuses(map, { emit = true } = {}) {
    if (!map || typeof map !== 'object') return;
    const entries = map instanceof Map ? Array.from(map.entries()) : Object.entries(map);
    for (const [rawId, badge] of entries) {
      if (!rawId || !badge || typeof badge !== 'object') continue;
      const chatId = this.resolveChatId(rawId);
      const next = { ...(this.state.rttStatuses.get(chatId) || {}), ...badge };
      this.state.rttStatuses.set(chatId, next);
      const chat = this.state.chats.get(chatId);
      if (chat) chat.rttBadge = next;
    }
    if (emit) {
      this.emit('rtt');
      this.emit('chats');
    }
  }

  getTotalUnread() {
    let sum = 0;
    for (const c of this.state.chats.values()) {
      if (!c.archived && c.unread > 0) sum += c.unread;
    }
    return sum;
  }
}

export const store = new WaosStore();
