/**
 * socket.js — Resilient WebSocket Client (M2 Hardened: W1, W2, W3, W5, Y5).
 *
 * - W1: Guard this.ws?.readyState <= 1 and ignore events when this.ws !== ws (zero duplicate sockets!)
 * - W2: Increment unread ONLY when mergeMessages inserts a genuinely brand-new key (zero unread inflation!)
 * - W3: chat:state/chat:meta NEVER emit activeChat (never hijacks open chat scroll/recording/caret!)
 * - W5: Silent seq/lastEventTs updates; batched catchUp() emits once!
 * - Y5: Watchdog recycles silent dead sockets (>75s without ping/event while visible).
 */

import { acquireWsCredentials, fetchGatewayStatus, fetchInitialChatsM1, syncDelta } from './api.js';
import { store } from './store.js';

/** WS event types forwarded to admin views (Lab / Benchmarks / Contacts / Import ...). */
const ADMIN_EVENT_PREFIXES = ['lab_', 'benchmark_', 'import_', 'beta_'];
const ADMIN_EVENT_TYPES = new Set([
  'scheduled_update',
  'followup_update',
  'labels_update',
  'quick_replies_update',
  'suggestions_model_update',
  'contacts_deleted',
  'contacts_restored',
  'ai_toggle_all',
  'story_downloaded',
  'chat_status_updated',
  'lead_handover',
  'mux:telemetry'
]);

export function isAdminEventType(type) {
  const t = String(type || '');
  return ADMIN_EVENT_TYPES.has(t) || ADMIN_EVENT_PREFIXES.some((p) => t.startsWith(p));
}

export class WaosSocketClient {
  constructor() {
    this.ws = null;
    this.reconnectTimer = null;
    this.fallbackTimer = null;
    this.watchdogTimer = null;
    this.attempt = 0;
    this.stopped = false;
    this.connecting = false;
    this.adminListeners = new Set();
  }

  /**
   * Subscribe to admin-scope WS events (lab_*, benchmark_*, import_*, contacts_*, ...).
   * fn(type, data, envelope). Returns an unsubscribe function.
   */
  onAdminEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    this.adminListeners.add(fn);
    return () => this.adminListeners.delete(fn);
  }

  #forwardAdminEvent(type, data, ev) {
    for (const fn of this.adminListeners) {
      try {
        fn(type, data, ev);
      } catch (err) {
        console.error(`[socket:admin:${type}] listener error`, err);
      }
    }
    store.emit('admin:ws', { type, data, chatId: ev?.chatId || data?.chatId || null });
  }

  start() {
    this.stopped = false;
    document.addEventListener('visibilitychange', () => this.#onVisibilityChange());
    window.addEventListener('online', () => this.#onNetworkOnline());
    this.#startWatchdog();
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.fallbackTimer);
    clearInterval(this.watchdogTimer);
    this.fallbackTimer = null;
    this.watchdogTimer = null;
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      try { prev.close(1000, 'Client stop'); } catch {}
    }
  }

  async connect() {
    if (this.stopped || this.connecting) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    // W1: Never open a second socket while an existing socket is CONNECTING (0) or OPEN (1)
    if (this.ws && this.ws.readyState <= 1) return;

    this.connecting = true;
    clearTimeout(this.reconnectTimer);
    store.setWs({ status: this.attempt > 0 ? 'reconnecting' : 'connecting' });

    try {
      const creds = await acquireWsCredentials();
      // Re-check guards after async ticket await
      if (this.stopped || (this.ws && this.ws.readyState <= 1)) {
        this.connecting = false;
        return;
      }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = window.location.host;
      let url;
      if (creds.protocol === 'v1' && creds.ticket) {
        const since = store.state.ws.seq || 0;
        url = `${proto}//${host}/ws?ticket=${encodeURIComponent(creds.ticket)}&since=${encodeURIComponent(since)}&v=1`;
        store.setWs({ protocol: 'v1' });
      } else if (creds.token) {
        url = `${proto}//${host}/ws?token=${encodeURIComponent(creds.token)}`;
        store.setWs({ protocol: 'legacy' });
      } else {
        throw new Error('Credenciales WebSocket no disponibles');
      }

      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return; // W1 generation guard
        this.connecting = false;
        this.attempt = 0;
        store.setWs({ status: 'open', lastEventTs: Date.now() });
        this.#stopFallbackPoll();
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return; // W1 generation guard
        this.#handleMessage(ev.data);
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws !== ws) return; // W1 generation guard — stale socket NEVER touches new socket!
        this.connecting = false;
        this.ws = null;
        if (ev.code === 4001) {
          store.setWs({ status: 'offline' });
          store.state.authRequired = true;
          store.emit('auth');
          return;
        }
        store.setWs({ status: 'reconnecting' });
        this.#startFallbackPoll();
        this.#scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
      });
    } catch (err) {
      this.connecting = false;
      if (err && err.status === 401) {
        store.setWs({ status: 'offline' });
        return;
      }
      store.setWs({ status: 'reconnecting' });
      this.#startFallbackPoll();
      this.#scheduleReconnect();
    }
  }

  #scheduleReconnect() {
    if (this.stopped || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    const base = Math.min(30000, 1000 * Math.pow(2, this.attempt));
    const jitter = Math.round(base * (0.8 + Math.random() * 0.4));
    this.attempt = Math.min(this.attempt + 1, 6);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), jitter);
  }

  /** Y5: Watchdog using lastEventTs to recover silent zombie sockets in v1 protocol */
  #startWatchdog() {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      if (this.stopped || document.visibilityState === 'hidden') return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (store.state.ws.protocol !== 'v1') return;
      const idleMs = Date.now() - (store.state.ws.lastEventTs || 0);
      if (idleMs > 75000) {
        const stale = this.ws;
        this.ws = null;
        try { stale.close(4000, 'Stale heartbeat'); } catch {}
        this.attempt = 0;
        this.connect();
      }
    }, 30000);
  }

  /** Lightweight fallback ONLY while WS is disconnected AND tab is visible (30s) */
  #startFallbackPoll() {
    if (this.fallbackTimer || document.visibilityState === 'hidden') return;
    this.fallbackTimer = setInterval(() => {
      if (document.visibilityState === 'hidden' || store.state.ws.status === 'open') {
        this.#stopFallbackPoll();
        return;
      }
      this.catchUp().catch(() => {});
    }, 30000);
  }

  #stopFallbackPoll() {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  /** Y5 + W2: Batched catch-up apply (single emit at end, no double unread inflation) */
  async catchUp() {
    if (document.visibilityState === 'hidden' || store.state.authRequired) return;
    const delta = await syncDelta(store.state.ws.seq || 0);
    if (delta && delta.mode === 'v1') {
      const hasServerChats = Array.isArray(delta.chats) && delta.chats.length > 0;
      if (hasServerChats) store.ingestChatsBatch(delta.chats, { emit: false });
      if (Array.isArray(delta.events)) {
        for (const ev of delta.events) {
          this.applyEvent(ev, { emit: false, suppressUnread: hasServerChats });
        }
      }
      if (typeof delta.seq === 'number' && delta.seq > store.state.ws.seq) {
        store.setWs({ seq: delta.seq });
      }
      store.emit('chats');
      if (store.state.activeChatId) store.emit('messages', { chatId: store.state.activeChatId });
      return;
    }
    await fetchGatewayStatus().catch(() => {});
  }

  #onVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      this.#stopFallbackPoll();
      clearTimeout(this.reconnectTimer);
      return;
    }
    if (!this.ws || this.ws.readyState > 1) {
      this.attempt = 0;
      this.connect();
    }
    this.catchUp().catch(() => {});
  }

  #onNetworkOnline() {
    if (document.visibilityState !== 'hidden') {
      if (this.ws && this.ws.readyState <= 1) return; // W1: do not duplicate healthy socket
      this.attempt = 0;
      this.connect();
    }
  }

  #handleMessage(rawData) {
    let msg;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // W5: Silent seq / lastEventTs update (no 'ws' emit storm on every message!)
    const nextSeq = typeof msg.seq === 'number' && msg.seq > store.state.ws.seq ? msg.seq : store.state.ws.seq;
    store.setWs({ seq: nextSeq, lastEventTs: Date.now() });

    this.applyEvent(msg, { emit: true, suppressUnread: false });
  }

  /** Exported method for direct event ingestion & unit tests */
  applyEvent(ev, { emit = true, suppressUnread = false } = {}) {
    const type = ev.type;
    const data = ev.data ?? ev.payload ?? ev;
    const chatId = ev.chatId || data?.chatId || data?.contactId || data?.from || data?.to || '';

    if (isAdminEventType(type)) this.#forwardAdminEvent(type, data, ev);

    switch (type) {
      case 'resync':
        store.setWs({ seq: 0 });
        this.catchUp().catch(() => fetchInitialChatsM1().catch(() => {}));
        break;

      case 'message:new':
      case 'new_message': {
        const cid = chatId || data?.chat_id;
        if (!cid) break;
        const resolved = store.resolveChatId(cid);
        const existingChat = store.state.chats.get(resolved);
        const fromMe = Boolean(data.fromMe ?? data.from_me);

        // Ensure chat exists first (WITHOUT prematurely bumping unread!)
        store.upsertChat({
          chatId: resolved,
          name: data.senderName || data.name || existingChat?.name,
          isGroup: Boolean(data.isGroup || resolved.endsWith('@g.us'))
        });

        const mergeRes = store.mergeMessages(resolved, [{
          ...data,
          chatId: resolved,
          fromMe,
          body: data.body ?? data.message ?? '',
          ts: ev.ts || data.ts || data.timestamp || Date.now()
        }], { emit });

        // W2: Increment unread ONLY when message key is brand-new and not suppressed by server snapshot!
        if (!suppressUnread && !fromMe && mergeRes.inserted > 0 && store.state.activeChatId !== resolved) {
          const chat = store.state.chats.get(resolved);
          if (chat) {
            chat.unread = (chat.unread || 0) + mergeRes.inserted;
            if (emit) store.emit('chats', { chatId: resolved });
          }
        }
        break;
      }

      case 'message:ack':
      case 'lab_ack_event': {
        const ack = typeof data.ack === 'number' ? data.ack : Number(data.ack);
        const id = data.hexId || data.msgId || data.id;
        if (id && Number.isFinite(ack)) {
          store.updateMessageAck(chatId, id, ack);
        }
        break;
      }

      case 'message:reaction': {
        const id = data.hexId || data.id;
        if (chatId && id && Array.isArray(data.reactions)) {
          store.applyMessageReaction(chatId, id, data.reactions, { emit });
        }
        break;
      }

      case 'message:update': {
        const id = data.hexId || data.id;
        if (chatId && id) {
          const patch = {};
          for (const f of ['transcript', 'editedTs', 'deletedScope', 'deletedTs', 'isDeleted', 'starred', 'isForwarded', 'isViewOnce', 'mentions', 'reactions']) {
            if (data[f] !== undefined && data[f] !== null) patch[f] = data[f];
          }
          if (data.revoked !== undefined) patch.revoked = Boolean(data.revoked);
          if (typeof data.body === 'string') patch.body = data.body;
          if (Array.isArray(data.waveform)) patch.waveform = data.waveform;
          store.applyMessageUpdate(chatId, id, patch, { emit });
          if (data.file && data.transcript) {
            store.state.voiceTranscripts.set(data.file, { text: data.transcript });
          }
        }
        break;
      }

      case 'chat:state':
      case 'chat:meta': {
        if (!chatId) break;
        store.upsertChat({ chatId, ...data });
        // W3: ONLY emit 'chats' — NEVER emit 'activeChat' (which hijacked scroll, recording & caret!)
        if (emit) store.emit('chats', { chatId });
        break;
      }

      case 'chat:presence':
      case 'chat_state': {
        if (!chatId) break;
        const p = data.state || data.presence || (data.isTyping ? 'typing' : (data.isRecording ? 'recording' : null));
        store.setChatPresence(chatId, p === 'paused' || p === 'available' ? null : p);
        break;
      }

      case 'ai:mode': {
        if (!chatId) break;
        store.upsertChat({
          chatId,
          owner: data.owner,
          worker: data.worker,
          breaker: Boolean(data.breaker || (data.owner === 'manual' && data.reason)),
          breakerReason: data.reason || ''
        });
        if (emit) {
          store.emit('chats', { chatId });
          store.emit('drawer');
        }
        break;
      }

      case 'ai_toggle_update': {
        if (!chatId) break;
        store.upsertChat({
          chatId,
          botEnabled: Boolean(data.enabled),
          owner: data.enabled ? 'engine' : 'manual'
        });
        if (emit) {
          store.emit('chats', { chatId });
          store.emit('drawer');
        }
        break;
      }

      case 'ai_master_toggle':
        store.setGateway({ autoReplyEnabled: Boolean(data.enabled) });
        if (emit) store.emit('drawer');
        break;

      case 'ia_mode_toggle':
        store.setGateway({ iaMode: data.mode || 'passive' });
        if (emit) store.emit('drawer');
        break;

      case 'contact_personality_update':
        if (chatId && data.personality) {
          store.state.contactPersonalities[chatId] = data.personality;
          store.upsertChat({ chatId, personality: data.personality });
          if (emit) store.emit('drawer');
        }
        break;

      case 'mux:telemetry':
        store.setOps({ muxTelemetry: data });
        break;

      case 'qr_code':
      case 'wa_status':
        store.setGateway({
          connected: Boolean(data.connected || data.status === 'ready'),
          connectionStatus: data.status || store.state.gateway.connectionStatus,
          account: data.account || store.state.gateway.account,
          qr: data.qr !== undefined ? data.qr : store.state.gateway.qr,
          loadingProgress: data.loadingProgress || null,
          lastError: data.lastError || null
        });
        break;

      case 'ping':
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        break;

      default:
        break;
    }
  }
}

export const socket = new WaosSocketClient();
