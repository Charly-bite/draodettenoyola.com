/**
 * productivity.js — client state + API for scheduled sends, quick replies, labels, notes,
 * follow-ups, global search, chat summaries, ntfy alerts and the default suggestions model.
 *
 * State lives here (not in store.js) and changes are announced with store.emit('prod', {kind}).
 * Server pushes (scheduled_update, followup_update, labels_update, quick_replies_update)
 * arrive through socket.onAdminEvent and refresh the matching slice.
 */

import { socket } from './socket.js';
import { store } from './store.js';

export const prod = {
  labels: [],
  assignments: {},        // chatId -> [labelId]
  quickReplies: [],
  followups: [],          // open (pending + due)
  scheduled: [],          // pending/sending/failed/expired
  labelFilter: null,      // active label id filter in the chat list
  loaded: { labels: false, quick: false, followups: false, scheduled: false }
};

function makeTimeoutSignal(ms) {
  try { return AbortSignal.timeout(ms); } catch { return undefined; }
}

async function call(url, { method = 'GET', body = null, timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    signal: makeTimeoutSignal(timeoutMs),
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 401) {
    store.state.authRequired = true;
    store.emit('auth');
    throw Object.assign(new Error('Sesión expirada o no autenticada'), { status: 401 });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || (data && data.ok === false)) {
    throw Object.assign(new Error((data && data.error) || `HTTP ${res.status}`), { status: res.status, data });
  }
  return data;
}

const enc = encodeURIComponent;
const emit = (kind) => store.emit('prod', { kind });

/* ------------------------------------------------------------------ helpers */
export function canonicalChatKey(chatId) {
  return String(chatId || '');
}

export function labelsForChat(chatId) {
  const ids = prod.assignments[chatId] || [];
  return ids.map((id) => prod.labels.find((l) => l.id === id)).filter(Boolean);
}

export function openFollowupForChat(chatId) {
  return prod.followups.find((f) => f.chatId === chatId && (f.status === 'pending' || f.status === 'due')) || null;
}

export function dueFollowupForChat(chatId) {
  return prod.followups.find((f) => f.chatId === chatId && f.status === 'due') || null;
}

export function scheduledForChat(chatId) {
  return prod.scheduled.filter((s) => s.chatId === chatId && s.status !== 'sent' && s.status !== 'canceled');
}

/* ------------------------------------------------------------------- loaders */
export async function loadLabels() {
  const data = await call('/api/labels');
  prod.labels = Array.isArray(data.labels) ? data.labels : [];
  prod.assignments = data.assignments && typeof data.assignments === 'object' ? data.assignments : {};
  if (prod.labelFilter && !prod.labels.some((l) => l.id === prod.labelFilter)) prod.labelFilter = null;
  prod.loaded.labels = true;
  emit('labels');
  return prod;
}

export async function loadQuickReplies() {
  const data = await call('/api/quick-replies');
  prod.quickReplies = Array.isArray(data.items) ? data.items : [];
  prod.loaded.quick = true;
  emit('quick');
  return prod.quickReplies;
}

export async function loadFollowups() {
  const data = await call('/api/followups?status=pending,due');
  prod.followups = Array.isArray(data.items) ? data.items : [];
  prod.loaded.followups = true;
  emit('followups');
  return prod.followups;
}

export async function loadScheduled() {
  const data = await call('/api/scheduled?status=pending,sending,failed,expired');
  prod.scheduled = Array.isArray(data.items) ? data.items : [];
  prod.loaded.scheduled = true;
  emit('scheduled');
  return prod.scheduled;
}

export function loadAll() {
  return Promise.allSettled([loadLabels(), loadQuickReplies(), loadFollowups(), loadScheduled()]);
}

/* ------------------------------------------------------------------ scheduled */
export async function fetchSmartTime(chatId) {
  return call(`/api/chat/${enc(chatId)}/smart-time`, { timeoutMs: 10000 });
}

export async function createScheduled({ chatId, body, sendAt = null, smart = false }) {
  const data = await call('/api/scheduled', { method: 'POST', body: { chatId, body, sendAt, smart } });
  await loadScheduled().catch(() => {});
  return data.item;
}

export async function updateScheduled(id, payload) {
  const data = await call(`/api/scheduled/${enc(id)}`, { method: 'POST', body: payload });
  await loadScheduled().catch(() => {});
  return data.item;
}

/* -------------------------------------------------------------- quick replies */
export async function saveQuickReply({ id = null, shortcut, body }) {
  const data = await call('/api/quick-replies', { method: 'POST', body: { id, shortcut, body } });
  await loadQuickReplies().catch(() => {});
  return data.item;
}

export async function deleteQuickReply(id) {
  await call(`/api/quick-replies/${enc(id)}/delete`, { method: 'POST', body: {} });
  await loadQuickReplies().catch(() => {});
}

export function markQuickReplyUsed(id) {
  call(`/api/quick-replies/${enc(id)}/use`, { method: 'POST', body: {} }).catch(() => {});
}

/* --------------------------------------------------------------------- labels */
export async function saveLabel({ id = null, name, color = null }) {
  const data = await call('/api/labels', { method: 'POST', body: { id, name, color } });
  await loadLabels().catch(() => {});
  return data.label;
}

export async function deleteLabel(id) {
  await call(`/api/labels/${enc(id)}/delete`, { method: 'POST', body: {} });
  await loadLabels().catch(() => {});
}

export async function setChatLabels(chatId, labelIds) {
  const data = await call(`/api/chat/${enc(chatId)}/labels`, { method: 'POST', body: { labelIds } });
  // Server stores under the canonical id; keep both keys in sync locally until reload.
  prod.assignments[chatId] = data.labelIds;
  if (data.chatId && data.chatId !== chatId) prod.assignments[data.chatId] = data.labelIds;
  emit('labels');
  loadLabels().catch(() => {});
  return data;
}

export function setLabelFilter(labelId) {
  prod.labelFilter = labelId ? Number(labelId) : null;
  emit('labelFilter');
}

/* ---------------------------------------------------------------------- notes */
export async function fetchChatNote(chatId) {
  const data = await call(`/api/chat/${enc(chatId)}/note`);
  return data.note;
}

export async function saveChatNote(chatId, note) {
  const data = await call(`/api/chat/${enc(chatId)}/note`, { method: 'POST', body: { note } });
  return data.note;
}

/* ------------------------------------------------------------------ follow-ups */
export async function createFollowup(chatId, { dueTs, condition = 'no_reply', note = '' }) {
  const data = await call(`/api/chat/${enc(chatId)}/followup`, { method: 'POST', body: { dueTs, condition, note } });
  await loadFollowups().catch(() => {});
  return data.item;
}

export async function updateFollowup(id, action, dueTs = null) {
  const data = await call(`/api/followups/${enc(id)}`, { method: 'POST', body: { action, dueTs } });
  await loadFollowups().catch(() => {});
  return data.item;
}

/* ------------------------------------------------------- search + summary + ai */
export async function searchGlobal({ q = '', type = '', from = '', since = null, until = null, limit = 60 } = {}) {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (type) qs.set('type', type);
  if (from) qs.set('from', from);
  if (since) qs.set('since', String(since));
  if (until) qs.set('until', String(until));
  qs.set('limit', String(limit));
  const data = await call(`/api/search/global?${qs.toString()}`, { timeoutMs: 12000 });
  return Array.isArray(data.items) ? data.items : [];
}

export async function summarizeChat(chatId, { refresh = false } = {}) {
  return call(`/api/chat/${enc(chatId)}/summary`, { method: 'POST', body: { refresh }, timeoutMs: 120000 });
}

export async function fetchNotifySettings() {
  return call('/api/settings/notify');
}

export async function saveNotifySettings(patch) {
  return call('/api/settings/notify', { method: 'POST', body: patch });
}

export async function testNotify() {
  return call('/api/settings/notify/test', { method: 'POST', body: {}, timeoutMs: 15000 });
}

export async function fetchSuggestionsModel() {
  const data = await call('/api/settings/suggestions-model');
  return data.model || 'auto';
}

export async function saveSuggestionsModel(model) {
  const data = await call('/api/settings/suggestions-model', { method: 'POST', body: { model } });
  return data.model || 'auto';
}

/* ----------------------------------------------------------------- live events */
let initialized = false;
let reloadTimers = {};

function debounceReload(kind, fn) {
  clearTimeout(reloadTimers[kind]);
  reloadTimers[kind] = setTimeout(() => fn().catch(() => {}), 250);
}

export function initProductivity({ onToast = () => {} } = {}) {
  if (initialized) return;
  initialized = true;
  socket.onAdminEvent((type, data) => {
    if (type === 'scheduled_update') {
      debounceReload('scheduled', loadScheduled);
      if (data && data.status === 'sent') onToast('Mensaje programado enviado');
      else if (data && (data.status === 'failed' || data.status === 'expired')) onToast('Un mensaje programado no se pudo enviar. Revísalo en el chat.', true);
    } else if (type === 'followup_update') {
      debounceReload('followups', loadFollowups);
      if (data && data.status === 'due') {
        const chat = store.state.chats.get(data.chatId);
        onToast(`Seguimiento: ${chat && chat.name ? chat.name : 'un contacto'} ${data.condition === 'no_reply' ? 'no ha contestado' : '— es hora de escribirle'}`);
      }
    } else if (type === 'labels_update') {
      debounceReload('labels', loadLabels);
    } else if (type === 'quick_replies_update') {
      debounceReload('quick', loadQuickReplies);
    }
  });
  // Re-sync after the WS reconnects (events may have been missed while offline)
  let lastWsStatus = store.state.ws ? store.state.ws.status : '';
  store.subscribe('ws', (state) => {
    const status = state.ws ? state.ws.status : '';
    if (status === 'open' && lastWsStatus && lastWsStatus !== 'open') debounceReload('all', () => loadAll());
    lastWsStatus = status;
  });
  loadAll();
}
