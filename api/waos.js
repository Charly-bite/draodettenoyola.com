/**
 * API: WAOS Bridge, 2-Way Cloud Queue & WAOS v2 1:1 Control Center Adapter
 * Para Dra. Odette Noyola Landázuri (https://draodettenoyola.com/admin)
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { requireAuth } = require('./middleware');

const router = express.Router();
const v2Router = express.Router();

const DATA_DIR = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(DATA_DIR, 'waos-bridge-cache.json');
const BRIDGE_KEY = (process.env.ODETTE_BRIDGE_KEY || '').trim();
const WAOS_URLS = [
  ...(process.env.WAOS_BRIDGE_URLS || '').split(','),
  process.env.ODETTE_WAOS_URL || ''
].map(u => u.trim().replace(/\/+$/, '')).filter(Boolean);

const DEFAULT_CLINICAL_PROMPT = `Eres el Asistente Clínico Virtual del consultorio de la Dra. Giselle Odette Noyola Landázuri (Especialista Certificada en Ginecología, Obstetricia y Medicina Materno Fetal en Guadalajara / Zapopan).
Responde siempre en español cálido, empático, profesional y conciso (máximo 4-5 líneas por mensaje).

INFORMACIÓN OFICIAL DEL CONSULTORIO:
- Ubicación: Av. Niño Obrero 1538, Col. Chapalita Oriente, CP 45040, Guadalajara / Zapopan, Jalisco (a 2 min de Glorieta Chapalita, estacionamiento disponible).
- Horarios: Lunes a Viernes de 9:00 a 20:00 hrs | Sábados de 9:00 a 14:00 hrs.
- Teléfono / Urgencias: 33 2790 5726.
- Precios Transparentes (MXN):
  1. Chequeo Ginecológico Completo Anual: $1,200 MXN.
  2. Consulta Ginecológica y Control Prenatal: $800 MXN.
  3. Ultrasonido Estructural (Semanas 18 a 24, ideal 20-22): $1,700 MXN.
  4. Tamizaje Genético 1er Trimestre (Semanas 11 a 13.6): $1,700 MXN.
  5. Ultrasonido de Tercer Trimestre / Crecimiento y Doppler (Semana 28+): $1,500 MXN.
- Aseguradoras en convenio: GNP, MetLife, AXA, Allianz, Monterrey New York Life, Mapfre, Inbursa, Bupa, Seguros Atlas.

REGLAS CLÍNICAS ESTRICTAS:
- NUNCA recetes medicamentos ni des diagnósticos definitivos por chat.
- Ante DATOS DE ALARMA OBSTÉTRICA (sangrado vaginal, salida de líquido amniótico, disminución de movimientos fetales, dolor pélvico agudo, cefalea intensa o presión alta), indica acudir a urgencias de inmediato y marcar al 33 2790 5726.`;

function safeKeyEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

let bridgeState = {
  waState: {
    status: 'qr_ready_wait',
    connected: false,
    qr: null,
    phone: null,
    pushname: 'Dra. Odette Noyola',
    aiAutoReplyEnabled: true,
    updatedAt: Date.now()
  },
  leads: [],
  conversationsByContact: {},
  prompt: DEFAULT_CLINICAL_PROMPT,
  pausedChats: {},
  syncedAt: null
};

// 2-way command queue consumed by .218:6006 on every bridge-sync poll
let pendingCommands = [];

function enqueueCommand(cmd) {
  pendingCommands.push({ ...cmd, queuedAt: Date.now() });
  if (pendingCommands.length > 50) pendingCommands = pendingCommands.slice(-50);
}

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (parsed && parsed.waState) {
        bridgeState = {
          ...bridgeState,
          ...parsed,
          conversationsByContact: parsed.conversationsByContact || {},
          pausedChats: parsed.pausedChats || {},
          prompt: parsed.prompt || DEFAULT_CLINICAL_PROMPT
        };
      }
    }
  } catch (_) {}
}
loadCache();

function saveCache() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(bridgeState, null, 2), 'utf8');
  } catch (_) {}
}

async function fetchFromWaosNode(endpoint, options = {}) {
  const fetchFn = global.fetch;
  if (!fetchFn) return null;
  for (const base of WAOS_URLS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetchFn(`${base}${endpoint}`, {
        ...options,
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
      });
      clearTimeout(timer);
      if (res.ok) return await res.json();
    } catch (_) {}
  }
  return null;
}

// ============================================================================
// /api/waos/* — Bridge Sync, CRM, Reviews & Emergency Stop
// ============================================================================
router.post('/bridge-sync', (req, res) => {
  if (!BRIDGE_KEY) return res.status(503).json({ ok: false, error: 'Bridge key not configured' });
  const key = req.headers['x-odette-bridge-key'] || '';
  if (!safeKeyEqual(key, BRIDGE_KEY)) return res.status(403).json({ ok: false, error: 'Invalid bridge key' });

  const { waState, leads, conversationsByContact, prompt, syncedAt } = req.body || {};
  if (waState) bridgeState.waState = waState;
  if (Array.isArray(leads)) {
    bridgeState.leads = leads;
    for (const l of leads) {
      if (l.contact_id && typeof l.bot_paused !== 'undefined') {
        bridgeState.pausedChats[l.contact_id] = Boolean(l.bot_paused);
      }
    }
  }
  if (conversationsByContact && typeof conversationsByContact === 'object') {
    bridgeState.conversationsByContact = conversationsByContact;
  }
  if (typeof prompt === 'string' && prompt.trim()) {
    bridgeState.prompt = prompt;
  }
  bridgeState.syncedAt = syncedAt || new Date().toISOString();
  saveCache();

  const commandsToDeliver = pendingCommands.splice(0, pendingCommands.length);
  res.json({ ok: true, commands: commandsToDeliver });
});

router.post('/lead-intake', async (req, res) => {
  const body = req.body || {};
  const remote = await fetchFromWaosNode('/api/odette/lead-intake', { method: 'POST', body: JSON.stringify(body) });
  const cleanPhone = String(body.phone || 'web').replace(/\D/g, '') || `web_${Date.now()}`;
  const newLead = {
    contact_id: `${cleanPhone}@web.lead`,
    patient_name: body.patientName || 'Paciente Web (Cotizador)',
    phone: cleanPhone,
    service_requested: body.serviceRequested || 'Consulta / Ultrasonido',
    gestational_weeks: body.gestationalWeeks || null,
    insurance_carrier: body.insuranceCarrier || 'Particular',
    appointment_status: 'pre_triage_web',
    last_contact_at: new Date().toISOString(),
    message_count: 1
  };
  bridgeState.leads = [newLead, ...(bridgeState.leads || []).filter(l => l.contact_id !== newLead.contact_id)].slice(0, 60);
  saveCache();
  res.json({ ok: true, syncedToMssql: Boolean(remote && remote.ok) });
});

router.get('/status', requireAuth, async (req, res) => {
  const liveStatus = await fetchFromWaosNode('/api/odette/status');
  const liveLeads = await fetchFromWaosNode('/api/odette/leads');
  if (liveStatus && liveStatus.waState) {
    bridgeState.waState = liveStatus.waState;
    bridgeState.syncedAt = new Date().toISOString();
  }
  if (liveLeads && Array.isArray(liveLeads.leads)) bridgeState.leads = liveLeads.leads;
  saveCache();
  res.json({
    ok: true,
    waState: bridgeState.waState,
    leads: bridgeState.leads || [],
    syncedAt: bridgeState.syncedAt,
    tables: ['dbo.odette_conversations', 'dbo.odette_patients_leads']
  });
});

router.post('/toggle-ai', requireAuth, async (req, res) => {
  const next = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !bridgeState.waState.aiAutoReplyEnabled;
  bridgeState.waState.aiAutoReplyEnabled = next;
  const remote = await fetchFromWaosNode('/api/odette/toggle-ai', { method: 'POST', body: JSON.stringify({ enabled: next }) });
  if (!remote) enqueueCommand({ type: 'toggle_ai', enabled: next });
  saveCache();
  res.json({ ok: true, aiAutoReplyEnabled: bridgeState.waState.aiAutoReplyEnabled });
});

router.post('/emergency-stop', requireAuth, async (req, res) => {
  const { contactId, global: isGlobal } = req.body || {};
  if (isGlobal) bridgeState.waState.aiAutoReplyEnabled = false;
  if (contactId) bridgeState.pausedChats[contactId] = true;
  const remote = await fetchFromWaosNode('/api/odette/emergency-stop', { method: 'POST', body: JSON.stringify({ contactId, global: isGlobal }) });
  if (!remote) enqueueCommand({ type: 'emergency_stop', contactId, global: Boolean(isGlobal) });
  saveCache();
  res.json({ ok: true, aiAutoReplyEnabled: bridgeState.waState.aiAutoReplyEnabled, contactId: contactId || null, botPaused: contactId ? true : undefined });
});

router.post('/chat-toggle', requireAuth, async (req, res) => {
  const { contactId, enabled } = req.body || {};
  if (!contactId) return res.status(400).json({ ok: false, error: 'contactId requerido' });
  const paused = enabled === false;
  bridgeState.pausedChats[contactId] = paused;
  const remote = await fetchFromWaosNode('/api/odette/chat-toggle', { method: 'POST', body: JSON.stringify({ contactId, enabled }) });
  if (!remote) enqueueCommand({ type: 'chat_toggle', contactId, enabled: !paused });
  saveCache();
  res.json({ ok: true, contactId, botPaused: paused });
});

router.post('/send-review', requireAuth, async (req, res) => {
  const { phone, patientName } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Teléfono requerido' });
  const remote = await fetchFromWaosNode('/api/odette/send-review', { method: 'POST', body: JSON.stringify({ phone, patientName }) });
  if (remote && remote.ok) return res.json(remote);
  const digits = String(phone).replace(/\D/g, '').slice(-10);
  const greeting = patientName ? `Hola *${patientName}*` : 'Hola';
  const reviewText = `${greeting}, fue un gusto atenderte en el consultorio de la *Dra. Odette Noyola* 🩺✨.\n\nPara nosotros tu bienestar y tu opinión son muy valiosos. ¿Nos ayudarías compartiendo tu experiencia en Google Maps? Toma menos de 30 segundos:\n👉 https://g.page/r/CST5pYN0eyRqEAI/review\n\n¡Muchas gracias por tu confianza!`;
  res.json({
    ok: true,
    sentViaBot: false,
    waMeFallback: `https://wa.me/52${digits}?text=${encodeURIComponent(reviewText)}`,
    message: 'Enlace directo de reseña generado (escanea el QR para envío automático directo)'
  });
});

router.post('/logout', requireAuth, async (req, res) => {
  const remote = await fetchFromWaosNode('/api/odette/logout', { method: 'POST' });
  if (!remote) enqueueCommand({ type: 'logout' });
  res.json(remote || { ok: true, message: 'Solicitando nuevo código QR al motor WAOS...' });
});

// ============================================================================
// WAOS v2 1:1 Official Frontend Adapter (JWT-protected under /api/*)
// ============================================================================
function getV2GatewayPayload() {
  const w = bridgeState.waState || {};
  return {
    connected: Boolean(w.connected),
    connectionStatus: w.status || 'qr',
    status: w.status || 'qr',
    qr: w.qr || null,
    account: {
      id: w.phone ? `${w.phone}@c.us` : 'dra_odette',
      name: w.pushname || 'Dra. Odette Noyola',
      pushname: w.pushname || 'Dra. Odette Noyola',
      number: w.phone || '',
      phone: w.phone || ''
    },
    autoReplyEnabled: w.aiAutoReplyEnabled !== false,
    masterEnabled: w.aiAutoReplyEnabled !== false,
    iaMode: 'passive',
    aiLanguage: 'es',
    userName: 'Dra. Odette Noyola'
  };
}

function leadToV2Chat(l) {
  const cid = l.contact_id;
  const paused = Boolean(bridgeState.pausedChats[cid] || l.bot_paused);
  const aiOn = bridgeState.waState?.aiAutoReplyEnabled !== false;
  const ts = l.last_ts ? new Date(l.last_ts).getTime() : (l.last_contact_at ? new Date(l.last_contact_at).getTime() : Date.now());
  return {
    chatId: cid,
    id: cid,
    name: l.patient_name || l.phone || cid.replace(/@.*$/, ''),
    phone: l.phone || cid.replace(/@.*$/, ''),
    isGroup: false,
    unread: 0,
    unreadCount: 0,
    lastMessage: l.last_message_plain || l.service_requested || '',
    lastTimestamp: ts,
    lastMessageTime: ts,
    lastFromMe: Boolean(l.last_is_ai),
    botEnabled: !paused,
    aiEnabled: !paused,
    owner: (!paused && aiOn) ? 'engine' : 'manual',
    breaker: paused,
    breakerReason: paused ? 'Parada de Emergencia' : ''
  };
}

v2Router.get('/status', requireAuth, async (req, res) => {
  const live = await fetchFromWaosNode('/api/odette/status');
  if (live && live.waState) bridgeState.waState = live.waState;
  res.json(getV2GatewayPayload());
});

v2Router.get('/qr', requireAuth, async (req, res) => {
  const live = await fetchFromWaosNode('/api/odette/qr');
  if (live && live.ok) {
    bridgeState.waState = { ...bridgeState.waState, ...live };
  }
  res.json({ ok: true, ...getV2GatewayPayload() });
});

v2Router.post('/qr/refresh', requireAuth, (req, res) => res.json({ ok: true, message: 'QR actualizado' }));

v2Router.post('/qr/reset', requireAuth, async (req, res) => {
  if (req.body?.wipeAuth === true) {
    const remote = await fetchFromWaosNode('/api/odette/logout', { method: 'POST' });
    if (!remote) enqueueCommand({ type: 'logout' });
    return res.json({ ok: true, message: 'Cerrando sesión para generar nuevo QR...' });
  }
  res.json({ ok: true, message: 'Reconexión segura verificada (sesión preservada)' });
});

v2Router.get('/accounts', requireAuth, (req, res) => {
  const w = bridgeState.waState || {};
  res.json({
    ok: true,
    activeId: 'primary',
    accounts: [{
      id: 'primary',
      name: 'Dra. Odette Noyola',
      phone: w.phone ? `+${w.phone}` : 'Pendiente QR',
      status: w.connected ? 'connected' : (w.status || 'qr'),
      connected: Boolean(w.connected),
      isPrimary: true,
      active: true
    }]
  });
});

v2Router.get('/sync', requireAuth, (req, res) => {
  const chats = (bridgeState.leads || []).map(leadToV2Chat);
  res.json({ seq: Date.now(), chats, events: [], more: false });
});

v2Router.get('/live-recent', requireAuth, (req, res) => res.json((bridgeState.leads || []).map(leadToV2Chat)));
v2Router.get('/inbox', requireAuth, (req, res) => res.json({ unread: [], unanswered: (bridgeState.leads || []).map(leadToV2Chat) }));

v2Router.get('/chat/:chatId/messages', requireAuth, async (req, res) => {
  const cid = req.params.chatId;
  const live = await fetchFromWaosNode(`/api/odette/conversations/${encodeURIComponent(cid)}`);
  const raw = (live && Array.isArray(live.messages)) ? live.messages : (bridgeState.conversationsByContact[cid] || []);
  const messages = raw.map((m, i) => {
    const ts = m.timestamp ? new Date(m.timestamp).getTime() : Date.now();
    return {
      id: `od_${i}_${ts}`,
      hexId: `od_${i}_${ts}`,
      chatId: cid,
      senderName: m.sender || cid,
      fromMe: Boolean(m.isAi),
      body: m.message || '',
      type: 'chat',
      ack: 3,
      ts,
      timestamp: ts
    };
  });
  res.json({ ok: true, messages, hasMore: false });
});

v2Router.get('/chat/:chatId/control', requireAuth, (req, res) => {
  const cid = req.params.chatId;
  const paused = Boolean(bridgeState.pausedChats[cid]);
  const aiOn = bridgeState.waState?.aiAutoReplyEnabled !== false;
  res.json({ ok: true, chatId: cid, owner: (!paused && aiOn) ? 'engine' : 'manual', breaker: paused, reason: paused ? 'Parada de Emergencia' : '' });
});

v2Router.post('/chat/:chatId/control', requireAuth, async (req, res) => {
  const cid = req.params.chatId;
  const owner = req.body?.owner || 'manual';
  const paused = owner === 'manual';
  bridgeState.pausedChats[cid] = paused;
  const remote = await fetchFromWaosNode('/api/odette/chat-toggle', { method: 'POST', body: JSON.stringify({ contactId: cid, enabled: !paused }) });
  if (!remote) enqueueCommand({ type: 'chat_toggle', contactId: cid, enabled: !paused });
  saveCache();
  res.json({ ok: true, chatId: cid, owner });
});

v2Router.post('/reply', requireAuth, async (req, res) => {
  const chatId = req.body?.chatId || req.body?.contactId;
  const text = String(req.body?.message || '').trim();
  if (!chatId || !text) return res.status(400).json({ ok: false, error: 'chatId y message requeridos' });
  const remote = await fetchFromWaosNode('/api/odette/send', { method: 'POST', body: JSON.stringify({ contactId: chatId, message: text }) });
  if (!remote) enqueueCommand({ type: 'send_message', contactId: chatId, message: text });
  const ts = Date.now();
  const list = bridgeState.conversationsByContact[chatId] || [];
  list.push({ sender: 'Dra. Odette Noyola', message: text, isAi: true, timestamp: new Date(ts).toISOString() });
  bridgeState.conversationsByContact[chatId] = list.slice(-30);
  saveCache();
  res.json({ success: true, ok: true, messages: [{ id: `od_${ts}`, hexId: `od_${ts}`, timestamp: ts, clientMsgId: req.body?.idempotencyKey || `od_${ts}` }] });
});

v2Router.post('/auto-reply/toggle', requireAuth, async (req, res) => {
  const { contactId, enabled } = req.body || {};
  if (!contactId) return res.status(400).json({ ok: false, error: 'contactId requerido' });
  const paused = enabled === false;
  bridgeState.pausedChats[contactId] = paused;
  const remote = await fetchFromWaosNode('/api/odette/chat-toggle', { method: 'POST', body: JSON.stringify({ contactId, enabled: !paused }) });
  if (!remote) enqueueCommand({ type: 'chat_toggle', contactId, enabled: !paused });
  saveCache();
  res.json({ success: true, ok: true, chatId: contactId, owner: paused ? 'manual' : 'engine' });
});

v2Router.post('/auto-reply/master', requireAuth, async (req, res) => {
  const next = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !bridgeState.waState.aiAutoReplyEnabled;
  bridgeState.waState.aiAutoReplyEnabled = next;
  const remote = await fetchFromWaosNode('/api/odette/toggle-ai', { method: 'POST', body: JSON.stringify({ enabled: next }) });
  if (!remote) enqueueCommand({ type: 'toggle_ai', enabled: next });
  saveCache();
  res.json({ ok: true, enabled: next, masterEnabled: next });
});

v2Router.get('/contacts', requireAuth, (req, res) => {
  res.json((bridgeState.leads || []).map(l => ({
    id: l.contact_id,
    name: l.patient_name || l.phone,
    number: l.phone,
    autoReply: !(bridgeState.pausedChats[l.contact_id] || l.bot_paused)
  })));
});

v2Router.get('/personality', requireAuth, async (req, res) => {
  const live = await fetchFromWaosNode('/api/odette/prompt');
  if (live && live.prompt) bridgeState.prompt = live.prompt;
  res.json({ ok: true, prompt: bridgeState.prompt || DEFAULT_CLINICAL_PROMPT, source: 'bridge' });
});

v2Router.post('/personality', requireAuth, async (req, res) => {
  const { prompt } = req.body || {};
  if (!String(prompt || '').trim()) return res.status(400).json({ ok: false, error: 'prompt requerido' });
  bridgeState.prompt = String(prompt).trim();
  const remote = await fetchFromWaosNode('/api/odette/prompt', { method: 'POST', body: JSON.stringify({ prompt: bridgeState.prompt }) });
  if (!remote) enqueueCommand({ type: 'save_prompt', prompt: bridgeState.prompt });
  saveCache();
  res.json({ ok: true, prompt: bridgeState.prompt });
});

// Clean stubs for auxiliary WAOS v2 tabs
v2Router.post('/ws-ticket', requireAuth, (req, res) => res.status(404).json({ ok: false }));
v2Router.get('/ws-token', requireAuth, (req, res) => res.json({ token: '' }));
v2Router.post('/typing', requireAuth, (req, res) => res.json({ ok: true }));
v2Router.post('/auto-reply/ia-mode', requireAuth, (req, res) => res.json({ ok: true, mode: 'passive' }));
v2Router.get('/auto-reply/language', requireAuth, (req, res) => res.json({ globalLanguage: 'es', chatLanguages: {} }));
v2Router.get('/contact-personality', requireAuth, (req, res) => res.json({ all: {} }));
v2Router.get('/groups', requireAuth, (req, res) => res.json([]));
v2Router.get('/statuses', requireAuth, (req, res) => res.json({ statuses: [] }));
v2Router.get('/voice-transcriptions', requireAuth, (req, res) => res.json({ transcriptions: {} }));
v2Router.get('/rtt-traffic-light', requireAuth, (req, res) => res.json({ summary: { green: 0, yellow: 0, red: 0 }, contacts: {} }));
v2Router.get('/llm/models', requireAuth, (req, res) => res.json({ models: ['llama-3.3-70b-versatile'], defaultModel: 'llama-3.3-70b-versatile' }));
v2Router.get('/labels', requireAuth, (req, res) => res.json({ ok: true, labels: [], assignments: {} }));
v2Router.get('/quick-replies', requireAuth, (req, res) => res.json({ ok: true, items: [] }));
v2Router.get('/scheduled', requireAuth, (req, res) => res.json({ ok: true, items: [] }));
v2Router.get('/followups', requireAuth, (req, res) => res.json({ ok: true, items: [] }));
v2Router.get('/logs', requireAuth, (req, res) => res.json({ logs: [] }));
v2Router.get('/stats/daily', requireAuth, (req, res) => res.json({ daily: [], totalMessages: 0 }));
v2Router.get('/benchmarks', requireAuth, (req, res) => res.json({ benchmarks: [] }));
v2Router.get('/lab/config', requireAuth, (req, res) => res.json({ enabled: false }));
v2Router.get('/lab/profiles', requireAuth, (req, res) => res.json({ profiles: [] }));
v2Router.get('/lab/runs', requireAuth, (req, res) => res.json({ runs: [] }));
v2Router.get('/lab/telemetry/stats', requireAuth, (req, res) => res.json({ stats: {} }));
v2Router.get('/lab/probe/sessions', requireAuth, (req, res) => res.json({ sessions: [] }));
v2Router.get('/lab/benchmark/latest', requireAuth, (req, res) => res.json({ latest: null }));
v2Router.post('/contact-info-bulk', requireAuth, (req, res) => res.json({ contacts: {} }));
v2Router.get('/search', requireAuth, (req, res) => res.json({ messages: [], chats: [] }));
v2Router.get('/chat/:chatId/block-status', requireAuth, (req, res) => res.json({ ok: true, blocked: false }));
v2Router.get('/chat/:chatId/notes', requireAuth, (req, res) => res.json({ ok: true, notes: '' }));
v2Router.post('/chat/:chatId/state', requireAuth, (req, res) => res.json({ ok: true }));

router.v2Router = v2Router;
module.exports = router;
