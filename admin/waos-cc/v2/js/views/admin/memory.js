/**
 * views/admin/memory.js — Bóveda de Memoria (password-gated `ENCv1:` conversation vault).
 *
 * Security rules (Review Focus #4):
 * - The vault password is NEVER persisted (no Web Storage, cookies or window globals)
 *   and there is NO hardcoded fallback password. Only derived keys live in the vault session.
 * - unmountMemoryView() (called by the admin router on every tab switch) locks the session,
 *   zeroes the keys, drops every decrypted string and wipes the rendered DOM immediately.
 * - Server plaintext (`message` field of /api/memory/conversations) is discarded on arrival;
 *   only `encrypted_message` is kept and decrypted client-side after unlock.
 * - Idle auto-lock after 5 minutes without interaction while unlocked.
 *
 * Endpoints: POST /api/memory/vault-verify (rate-limited), GET /api/memory/conversations,
 *            GET /api/memory/chat/:chatId.
 */

import { verifyMemoryVault, fetchMemoryConversations, fetchMemoryChat } from '../../api.js';
import { el, setChildren, svgIcon, createAvatarNode } from '../../dom.js';
import { createVaultSession, isEncryptedVaultMessage } from './vault-crypto.js';

const IDLE_LOCK_MS = 5 * 60 * 1000;
const LIST_LIMIT = 250;

const vaultSession = createVaultSession();

let rootEl = null;
let toast = () => {};
let openChat = null;
let idleTimer = null;
let offLock = null;
let busy = false;
let mountSeq = 0;

const view = {
  rows: [],              // sanitized rows: no plaintext `message`
  decrypted: new Map(),  // row key → plaintext (cleared on lock)
  history: new Map(),    // chatId → full history rows (plaintext, cleared on lock)
  selectedChat: null,
  query: '',
  rawMode: false
};

/* --------------------------------------------------------------------------
   Data helpers
   -------------------------------------------------------------------------- */
function sanitizeRow(r, idx) {
  // Keep ciphertext + metadata only; drop server plaintext.
  return {
    key: `c${r && r.id !== undefined ? r.id : idx}`,
    chatId: String((r && r.chat_id) || ''),
    senderName: String((r && r.sender_name) || ''),
    cipher: typeof r?.encrypted_message === 'string' ? r.encrypted_message : '',
    fromMe: Boolean(r && r.is_from_me),
    autoReply: Boolean(r && r.is_auto_reply),
    tokens: Number(r && r.tokens_used) || 0,
    createdAt: r && r.created_at ? r.created_at : null
  };
}

function plainFor(row) {
  if (!vaultSession.isUnlocked()) return null;
  if (view.decrypted.has(row.key)) return view.decrypted.get(row.key);
  const plain = vaultSession.decrypt(row.cipher);
  view.decrypted.set(row.key, plain);
  return plain;
}

function chatLabel(chatId) {
  for (const r of view.rows) {
    if (r.chatId === chatId && !r.fromMe && r.senderName && r.senderName !== 'Me' && r.senderName !== 'You' && !/^\d+$/.test(r.senderName)) {
      return r.senderName;
    }
  }
  return String(chatId || 'Desconocido').split('@')[0];
}

function groupedChats() {
  const map = new Map();
  for (const r of view.rows) {
    if (!r.chatId) continue;
    if (!map.has(r.chatId)) map.set(r.chatId, []);
    map.get(r.chatId).push(r);
  }
  const out = [];
  for (const [chatId, rows] of map) {
    rows.sort((a, b) => (new Date(a.createdAt).getTime() || 0) - (new Date(b.createdAt).getTime() || 0));
    out.push({ chatId, rows, last: rows[rows.length - 1], name: chatLabel(chatId) });
  }
  out.sort((a, b) => (new Date(b.last.createdAt).getTime() || 0) - (new Date(a.last.createdAt).getTime() || 0));
  return out;
}

function tsOf(v) {
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

function formatStamp(v) {
  const t = tsOf(v);
  if (!t) return '';
  return new Date(t).toLocaleString('es-MX', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/* --------------------------------------------------------------------------
   Lock / wipe
   -------------------------------------------------------------------------- */
function wipeSecrets() {
  view.decrypted.clear();
  view.history.clear();
  view.selectedChat = null;
  view.query = '';
}

function clearIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function armIdle() {
  clearIdle();
  if (!vaultSession.isUnlocked() || !rootEl) return;
  idleTimer = setTimeout(() => {
    if (vaultSession.isUnlocked()) {
      vaultSession.lock();
      toast('Bóveda bloqueada por inactividad');
    }
  }, IDLE_LOCK_MS);
}

function handleLocked() {
  clearIdle();
  wipeSecrets();
  if (rootEl) render();
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */
function header() {
  const unlocked = vaultSession.isUnlocked();
  return el('header', { class: 'adm-header' },
    el('span', { class: 'adm-header-icon' }, svgIcon('lock', 20)),
    el('h2', { class: 'adm-title', text: 'Bóveda de Memoria' }),
    el('div', { class: 'adm-header-actions' },
      el('span', { class: unlocked ? 'adm-pill is-warn' : 'adm-pill', text: unlocked ? 'Desbloqueada' : 'Bloqueada · ENCv1 256-bit' }),
      el('button', {
        type: 'button',
        class: 'wa-btn-secondary',
        dataset: { admAction: 'memory-raw' },
        'aria-pressed': view.rawMode ? 'true' : 'false'
      }, svgIcon('file', 15), el('span', { text: view.rawMode ? 'Vista descifrada' : 'Ver SQL cifrado' })),
      unlocked ? el('button', { type: 'button', class: 'wa-btn-primary', dataset: { admAction: 'memory-lock' } }, svgIcon('lock', 15), el('span', { text: 'Bloquear' })) : null
    )
  );
}

function lockScreen() {
  const input = el('input', {
    class: 'adm-input',
    type: 'password',
    name: 'waos-vault-key',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'Contraseña de la bóveda',
    'aria-label': 'Contraseña de la bóveda',
    dataset: { admInput: 'memory-password' }
  });
  return el('div', { class: 'adm-vault-lock' },
    el('div', { class: 'adm-vault-lock-icon' }, svgIcon('lock', 40)),
    el('h3', { class: 'adm-vault-lock-title', text: 'Conversaciones cifradas' }),
    el('p', {
      class: 'adm-vault-lock-sub',
      text: 'Ingresa la contraseña exclusiva de la bóveda (CONVERSATIONS_PASSWORD). El descifrado ENCv1 ocurre sólo en este navegador y se bloquea automáticamente al salir de esta pestaña.'
    }),
    el('form', { class: 'adm-vault-form', dataset: { admForm: 'memory-unlock' }, autocomplete: 'off' },
      input,
      el('button', { type: 'submit', class: 'wa-btn-primary', disabled: busy, text: busy ? 'Verificando…' : 'Desbloquear' })
    ),
    el('div', { class: 'adm-vault-error', role: 'alert', dataset: { admSlot: 'memory-error' } }),
    el('div', { class: 'adm-subtitle', hidden: true, dataset: { admSlot: 'memory-caps' }, text: 'Bloq Mayús está activado' })
  );
}

function rawList() {
  const q = view.query.trim().toLowerCase();
  const rows = view.rows.filter((r) => !q || r.cipher.toLowerCase().includes(q) || r.chatId.toLowerCase().includes(q) || r.senderName.toLowerCase().includes(q));
  return el('div', { class: 'adm-body' },
    el('div', { class: 'adm-toolbar' },
      searchBox('Filtrar registros cifrados por contacto o hash…'),
      el('span', { class: 'adm-toolbar-spacer' }),
      el('span', { class: 'adm-pill', text: `${rows.length} registros ENCv1` })
    ),
    rows.length === 0
      ? el('div', { class: 'adm-empty', text: view.rows.length ? 'Ningún registro coincide.' : 'Sin registros archivados.' })
      : el('div', { class: 'adm-table-wrap' },
        el('table', { class: 'adm-table' },
          el('thead', null, el('tr', null,
            el('th', { text: 'Contacto' }),
            el('th', { text: 'Dirección' }),
            el('th', { text: 'Fecha' }),
            el('th', { text: 'Ciphertext (SQL)' })
          )),
          el('tbody', null, ...rows.slice(0, 150).map((r) => el('tr', null,
            el('td', { text: r.chatId.split('@')[0] }),
            el('td', { text: r.autoReply ? 'IA' : (r.fromMe ? 'Saliente' : 'Entrante') }),
            el('td', { class: 'is-mono', text: formatStamp(r.createdAt) }),
            el('td', { class: 'is-mono', text: r.cipher || '(vacío)' })
          )))
        )
      )
  );
}

function searchBox(placeholder) {
  const input = el('input', {
    type: 'search',
    placeholder,
    autocomplete: 'off',
    'aria-label': placeholder,
    dataset: { admInput: 'memory-search' }
  });
  input.value = view.query;
  return el('label', { class: 'adm-search' }, svgIcon('search', 18), input);
}

function conversationList() {
  const q = view.query.trim().toLowerCase();
  const chats = groupedChats().filter((c) => {
    if (!q) return true;
    if (c.name.toLowerCase().includes(q) || c.chatId.toLowerCase().includes(q)) return true;
    return c.rows.some((r) => {
      const p = plainFor(r);
      return typeof p === 'string' && p.toLowerCase().includes(q);
    });
  });

  const items = chats.map((c) => {
    const preview = plainFor(c.last);
    const selected = c.chatId === view.selectedChat;
    return el('button', {
      type: 'button',
      class: selected ? 'adm-nav-item is-active' : 'adm-nav-item',
      'aria-current': selected ? 'true' : null,
      dataset: { admAction: 'memory-select', chatId: c.chatId }
    },
      createAvatarNode({ chatId: c.chatId, name: c.name, size: 'sm' }),
      el('span', { class: 'adm-nav-text' },
        el('span', { class: 'adm-nav-label', text: c.name }),
        el('span', { class: 'adm-nav-desc', text: preview === null ? 'No se pudo descifrar' : (preview || '(sin texto)') })
      ),
      el('span', { class: 'adm-nav-badge', text: String(c.rows.length) })
    );
  });

  return el('div', { class: 'adm-vault-list', role: 'list' },
    el('div', { class: 'adm-toolbar' }, searchBox('Buscar contacto o texto descifrado…')),
    items.length ? items : el('div', { class: 'adm-empty', text: view.rows.length ? 'Sin coincidencias.' : 'Sin conversaciones archivadas.' })
  );
}

function messageNode(m) {
  const plain = m.plain;
  const cls = ['adm-vault-msg'];
  if (m.fromMe) cls.push('is-out');
  if (plain === null) cls.push('is-undecryptable');
  const meta = [formatStamp(m.createdAt)];
  if (m.autoReply) meta.push('IA');
  if (m.tokens) meta.push(`${m.tokens} tkns`);
  return el('div', { class: cls.join(' ') },
    el('div', { text: plain === null ? 'No se pudo descifrar este registro (clave distinta o datos dañados).' : (plain || '(sin texto)') }),
    el('div', { class: 'adm-cell-sub', text: meta.filter(Boolean).join(' · ') })
  );
}

function threadPane() {
  const chatId = view.selectedChat;
  if (!chatId) {
    return el('div', { class: 'adm-vault-thread' },
      el('div', { class: 'adm-empty' }, svgIcon('lock', 36), el('div', { text: 'Selecciona una conversación para ver los mensajes descifrados.' }))
    );
  }
  const full = view.history.get(chatId);
  let msgs;
  if (full) {
    msgs = full.map((r) => ({
      plain: vaultSession.decrypt(typeof r.message === 'string' ? r.message : ''),
      fromMe: Boolean(r.is_from_me),
      autoReply: Boolean(r.is_auto_reply),
      tokens: 0,
      createdAt: r.created_at || (r.ts ? new Date(Number(r.ts)).toISOString() : null)
    }));
  } else {
    msgs = view.rows.filter((r) => r.chatId === chatId)
      .sort((a, b) => tsOf(a.createdAt) - tsOf(b.createdAt))
      .map((r) => ({ plain: plainFor(r), fromMe: r.fromMe, autoReply: r.autoReply, tokens: r.tokens, createdAt: r.createdAt }));
  }

  const name = chatLabel(chatId);
  return el('div', { class: 'adm-vault-thread' },
    el('div', { class: 'adm-toolbar' },
      el('strong', { text: name }),
      el('span', { class: 'adm-pill', text: full ? `${msgs.length} mensajes (historial)` : `${msgs.length} archivados` }),
      el('span', { class: 'adm-toolbar-spacer' }),
      full ? null : el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'memory-history', chatId }, disabled: busy, text: 'Cargar historial' }),
      openChat ? el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'memory-open-chat', chatId }, text: 'Abrir chat' }) : null
    ),
    ...msgs.map(messageNode)
  );
}

function unlockedWorkspace() {
  return el('div', { class: 'adm-body adm-body--flush' },
    el('div', { class: 'adm-vault-unlocked-bar' },
      svgIcon('alert', 16),
      el('span', { text: `Bóveda desbloqueada · ${view.rows.length} registros · se bloquea al salir de esta pestaña o tras 5 min sin actividad.` })
    ),
    el('div', { class: 'adm-vault-split' }, conversationList(), threadPane())
  );
}

function render() {
  if (!rootEl) return;
  const focusedInput = rootEl.querySelector('[data-adm-input="memory-search"]') === document.activeElement;
  let body;
  if (view.rawMode) body = rawList();
  else if (vaultSession.isUnlocked()) body = unlockedWorkspace();
  else body = el('div', { class: 'adm-body' }, lockScreen());
  setChildren(rootEl, header(), body);
  if (focusedInput) {
    const input = rootEl.querySelector('[data-adm-input="memory-search"]');
    if (input) {
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
    }
  } else if (!vaultSession.isUnlocked() && !view.rawMode) {
    const pw = rootEl.querySelector('[data-adm-input="memory-password"]');
    if (pw && !busy) pw.focus();
  }
}

function showError(message) {
  const slot = rootEl && rootEl.querySelector('[data-adm-slot="memory-error"]');
  if (slot) slot.textContent = message || '';
}

/* --------------------------------------------------------------------------
   Actions
   -------------------------------------------------------------------------- */
async function loadRows() {
  const rows = await fetchMemoryConversations(LIST_LIMIT);
  view.rows = (Array.isArray(rows) ? rows : []).map(sanitizeRow);
}

async function unlock(pw) {
  if (busy) return;
  if (!pw) { showError('Ingresa la contraseña de la bóveda.'); return; }
  const seq = mountSeq;
  busy = true;
  render();
  let serverVerified = false;
  let serverUnavailable = false;
  try {
    try {
      const res = await verifyMemoryVault(pw);
      serverVerified = Boolean(res && res.success);
    } catch (err) {
      if (err.status === 401) {
        if (seq === mountSeq) { busy = false; render(); showError('Contraseña incorrecta.'); }
        return;
      }
      if (err.status === 429) {
        const wait = err.data && err.data.retryAfterSec ? ` Intenta de nuevo en ${err.data.retryAfterSec}s.` : '';
        if (seq === mountSeq) { busy = false; render(); showError(`Demasiados intentos fallidos.${wait}`); }
        return;
      }
      serverUnavailable = true;
    }
    await loadRows();
    if (seq !== mountSeq || !rootEl) return;

    const sample = view.rows.find((r) => isEncryptedVaultMessage(r.cipher));
    if (!serverVerified && !sample) {
      busy = false; render();
      showError(serverUnavailable ? 'No se pudo verificar la contraseña con el servidor y no hay registros cifrados para comprobarla.' : 'Contraseña incorrecta.');
      return;
    }
    const ok = vaultSession.unlock(pw, sample ? sample.cipher : null);
    busy = false;
    if (!ok) {
      render();
      showError(serverVerified
        ? 'Contraseña aceptada por el servidor, pero los registros están cifrados con otra clave (revisa CONVERSATIONS_PASSWORD).'
        : 'Contraseña incorrecta. Verificación HMAC-SHA256 rechazada.');
      return;
    }
    view.rawMode = false;
    view.decrypted.clear();
    armIdle();
    render();
  } catch (err) {
    if (seq !== mountSeq) return;
    busy = false;
    render();
    if (err.status !== 401) showError(`Error al abrir la bóveda: ${err.message}`);
  }
}

async function loadHistory(chatId) {
  if (!vaultSession.isUnlocked() || busy) return;
  const seq = mountSeq;
  busy = true;
  render();
  try {
    const rows = await fetchMemoryChat(chatId, { limit: 200 });
    if (seq !== mountSeq || !vaultSession.isUnlocked()) return;
    view.history.set(chatId, Array.isArray(rows) ? rows : []);
  } catch (err) {
    if (seq === mountSeq && err.status !== 401) toast(`Error cargando historial: ${err.message}`, true);
  } finally {
    if (seq === mountSeq) { busy = false; render(); }
  }
}

async function toggleRaw() {
  view.rawMode = !view.rawMode;
  if (view.rawMode && view.rows.length === 0) {
    const seq = mountSeq;
    try {
      await loadRows();
    } catch (err) {
      if (seq === mountSeq && err.status !== 401) toast(`Error cargando registros: ${err.message}`, true);
    }
    if (seq !== mountSeq) return;
  }
  view.query = '';
  render();
}

function onClick(ev) {
  const btn = ev.target.closest ? ev.target.closest('[data-adm-action]') : null;
  if (!btn || !rootEl || !rootEl.contains(btn)) return;
  armIdle();
  const action = btn.dataset.admAction;
  if (action === 'memory-lock') {
    vaultSession.lock();
    toast('Bóveda bloqueada');
  } else if (action === 'memory-raw') {
    toggleRaw();
  } else if (action === 'memory-select') {
    if (!vaultSession.isUnlocked()) return;
    view.selectedChat = btn.dataset.chatId || null;
    render();
  } else if (action === 'memory-history') {
    loadHistory(btn.dataset.chatId);
  } else if (action === 'memory-open-chat') {
    const id = btn.dataset.chatId;
    if (id && openChat) openChat(id);
  }
}

function onSubmit(ev) {
  const form = ev.target;
  if (!form || !form.dataset || form.dataset.admForm !== 'memory-unlock') return;
  ev.preventDefault();
  const input = form.querySelector('[data-adm-input="memory-password"]');
  const pw = input ? String(input.value || '') : '';
  if (input) input.value = '';
  unlock(pw);
}

function onInput(ev) {
  const t = ev.target;
  if (t && t.dataset && t.dataset.admInput === 'memory-search') {
    view.query = String(t.value || '');
    armIdle();
    render();
  }
}

function onKey(ev) {
  const t = ev.target;
  if (!t || !t.dataset) return;
  if (t.dataset.admInput === 'memory-password') {
    if (ev.key === 'Escape') {
      t.value = '';
      showError('');
    }
    const caps = rootEl && rootEl.querySelector('[data-adm-slot="memory-caps"]');
    if (caps && typeof ev.getModifierState === 'function') caps.hidden = !ev.getModifierState('CapsLock');
  } else if (t.dataset.admInput === 'memory-search' && ev.key === 'Escape') {
    view.query = '';
    render();
  }
}

/* --------------------------------------------------------------------------
   Lifecycle
   -------------------------------------------------------------------------- */
/**
 * mountMemoryView(container, { onToast, onOpenChat })
 * onOpenChat(chatId) is optional (shows "Abrir chat" in the thread toolbar).
 */
export function mountMemoryView(container, { onToast, onOpenChat } = {}) {
  unmountMemoryView();
  if (!container) return;
  mountSeq++;
  toast = typeof onToast === 'function' ? onToast : () => {};
  openChat = typeof onOpenChat === 'function' ? onOpenChat : null;
  rootEl = container;
  busy = false;
  view.rawMode = false;
  view.rows = [];
  wipeSecrets();
  offLock = vaultSession.onLock(handleLocked);
  container.addEventListener('click', onClick);
  container.addEventListener('submit', onSubmit);
  container.addEventListener('input', onInput);
  container.addEventListener('keyup', onKey);
  render();
}

/** MUST run on every navigation away: locks the vault and wipes decrypted DOM + buffers. */
export function unmountMemoryView() {
  mountSeq++;
  clearIdle();
  if (offLock) { offLock(); offLock = null; }
  vaultSession.lock();
  wipeSecrets();
  view.rows = [];
  view.rawMode = false;
  busy = false;
  if (rootEl) {
    rootEl.removeEventListener('click', onClick);
    rootEl.removeEventListener('submit', onSubmit);
    rootEl.removeEventListener('input', onInput);
    rootEl.removeEventListener('keyup', onKey);
    const pw = rootEl.querySelector('[data-adm-input="memory-password"]');
    if (pw) pw.value = '';
    rootEl.replaceChildren();
  }
  rootEl = null;
  openChat = null;
}

/** For the router / tests: true while the vault holds keys. */
export function isMemoryVaultUnlocked() {
  return vaultSession.isUnlocked();
}
