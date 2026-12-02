/**
 * views/admin/batch.js — Difusión / Batch Broadcast (WDS 2026 Control Center view #3).
 *
 * Parity with v1 public/js/tabs/batch.js plus a live status report:
 * - Paginated, searchable recipient selector (page size persisted), select page / select all filtered / clear
 * - Message template composer with {name} personalization (server-side), char counter & preview
 * - Explicit inline confirm before sending (no window.confirm)
 * - Sends through /api/batch-message in sequential chunks so the UI gets real progress and no
 *   single request exceeds the client timeout (server paces 1 msg/s); "Detener" stops after the
 *   current chunk. A chunk that errors/times out is reported as UNKNOWN and is never retried
 *   automatically (avoids duplicate messages).
 *
 * Strict CSP: DOM builders only (dom.js), no raw HTML strings, no inline event attributes.
 */

import { fetchContacts, sendBatchMessage } from '../../api.js';
import { el, setChildren, svgIcon, createAvatarNode, normalizeSearchStr } from '../../dom.js';
import {
  readPref,
  writePref,
  formatPhoneDisplay,
  contactDisplayName,
  matchesContactQuery,
  buildPager
} from './contacts.js';

const PAGE_SIZE_KEY = 'waos_batch_page_size';
const PAGE_SIZES = ['15', '25', '50', '100', 'all'];
const MAX_RECIPIENTS = 500; // server limit per batch
const MAX_MESSAGE_LEN = 2000; // server limit
const CHUNK_SIZE = 50; // ~50s per request at the server's 1 msg/s pacing (client timeout 180s)
const EST_MS_PER_MSG = 1150;
const LOG_LIMIT = 60;

/* ==========================================================================
   State (module-level so an in-flight broadcast survives tab switches)
   ========================================================================== */
const S = {
  contacts: [],
  loaded: false,
  loading: false,
  error: '',
  query: '',
  page: 1,
  pageSize: PAGE_SIZES.includes(readPref(PAGE_SIZE_KEY, '15')) ? readPref(PAGE_SIZE_KEY, '15') : '15',
  selected: new Set(),
  message: '',
  confirming: false,
  run: null, // { total, processed, sent, failed, unknown, chunkIdx, chunks, startedAt, chunkStartedAt, chunkSize, cancelRequested, done, cancelled }
  log: [] // { ts, text, kind }
};

let ui = null;
let opts = { onToast: () => {} };
let unsubs = [];
let ticker = null;

function toast(msg, isError = false) {
  try { opts.onToast(msg, isError); } catch (_) { /* ignore */ }
}

function nounRecipients(n) {
  return n === 1 ? '1 destinatario' : `${n} destinatarios`;
}

function addLog(text, kind = 'info') {
  S.log.push({ ts: Date.now(), text, kind });
  if (S.log.length > LOG_LIMIT) S.log.splice(0, S.log.length - LOG_LIMIT);
}

function isSending() {
  return Boolean(S.run && !S.run.done);
}

/* ==========================================================================
   Mount / refresh / unmount
   ========================================================================== */
export function mountBatchView(container, { onToast } = {}) {
  if (!container) return;
  unmountBatchView();
  opts = { onToast: typeof onToast === 'function' ? onToast : () => {} };
  ui = buildSkeleton(container);

  const onKey = (ev) => {
    if (!ui || !ui.root.isConnected) return;
    if (ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      ev.preventDefault();
      goToPage(S.page + (ev.key === 'ArrowLeft' ? -1 : 1));
    } else if (ev.key === 'Escape' && S.confirming) {
      ev.preventDefault();
      S.confirming = false;
      render();
    }
  };
  document.addEventListener('keydown', onKey);
  unsubs.push(() => document.removeEventListener('keydown', onKey));

  if (isSending()) startTicker();
  render();
  if (!S.loaded || S.contacts.length === 0) refreshBatchView();
}

export async function refreshBatchView({ force = false } = {}) {
  if (S.loading) return;
  S.loading = true;
  S.error = '';
  render();
  try {
    const list = await fetchContacts({ force });
    S.contacts = (Array.isArray(list) ? list : [])
      .filter((c) => c && c.id)
      .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
    S.loaded = true;
    const valid = new Set(S.contacts.map((c) => c.id));
    if (!isSending()) {
      for (const id of Array.from(S.selected)) if (!valid.has(id)) S.selected.delete(id);
    }
  } catch (err) {
    S.error = err.message || 'Error al cargar destinatarios';
    toast(`Error al cargar destinatarios: ${S.error}`, true);
  } finally {
    S.loading = false;
    render();
  }
}

export function unmountBatchView() {
  for (const off of unsubs) {
    try { off(); } catch (_) { /* ignore */ }
  }
  unsubs = [];
  stopTicker();
  S.confirming = false;
  if (ui) ui.root.replaceChildren();
  ui = null;
  // NOTE: an in-flight broadcast keeps running (the operator confirmed it); remounting shows its status.
}

function startTicker() {
  stopTicker();
  ticker = setInterval(() => {
    if (!ui || !isSending()) { stopTicker(); return; }
    renderStatus();
  }, 1000);
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

/* ==========================================================================
   Derived data
   ========================================================================== */
function getFiltered() {
  const q = normalizeSearchStr(S.query.trim());
  return S.contacts.filter((c) => matchesContactQuery(c, q));
}

function pageInfo(filtered) {
  const total = filtered.length;
  if (S.pageSize === 'all') {
    S.page = 1;
    return { items: filtered, start: 0, end: total, total, totalPages: 1 };
  }
  const size = Math.max(1, parseInt(S.pageSize, 10) || 15);
  const totalPages = Math.max(1, Math.ceil(total / size));
  S.page = Math.max(1, Math.min(totalPages, S.page));
  const start = (S.page - 1) * size;
  const end = Math.min(start + size, total);
  return { items: filtered.slice(start, end), start, end, total, totalPages };
}

function goToPage(p) {
  const { totalPages } = pageInfo(getFiltered());
  const target = Math.max(1, Math.min(totalPages, parseInt(p, 10) || 1));
  if (target === S.page) return;
  S.page = target;
  renderRecipients();
}

/* ==========================================================================
   Skeleton
   ========================================================================== */
function buildSkeleton(root) {
  const subtitle = el('span', { class: 'adm-subtitle' });
  const reloadBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Recargar contactos' },
    svgIcon('refresh', 15), el('span', { text: 'Recargar' }));
  reloadBtn.addEventListener('click', () => refreshBatchView({ force: true }));

  /* --- Recipients card --- */
  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Filtrar destinatarios',
    'aria-label': 'Filtrar destinatarios',
    autocomplete: 'off',
    spellcheck: 'false'
  });
  searchInput.value = S.query;
  const clearBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', 'aria-label': 'Limpiar filtro', hidden: !S.query },
    svgIcon('close', 16));
  const applyQuery = (v) => {
    S.query = v;
    S.page = 1;
    clearBtn.hidden = !S.query;
    renderRecipients();
  };
  searchInput.addEventListener('input', () => applyQuery(searchInput.value));
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      searchInput.value = '';
      applyQuery('');
    }
  });
  clearBtn.addEventListener('click', () => { searchInput.value = ''; applyQuery(''); searchInput.focus(); });

  const selectPageBtn = el('button', { type: 'button', class: 'wa-btn-secondary' });
  const selectAllBtn = el('button', { type: 'button', class: 'wa-btn-secondary' });
  const clearSelBtn = el('button', { type: 'button', class: 'wa-btn-text', text: 'Limpiar selección' });
  selectPageBtn.addEventListener('click', () => {
    if (isSending()) return;
    const { items } = pageInfo(getFiltered());
    if (items.length === 0) return;
    const all = items.every((c) => S.selected.has(c.id));
    for (const c of items) { if (all) S.selected.delete(c.id); else S.selected.add(c.id); }
    S.confirming = false;
    render();
  });
  selectAllBtn.addEventListener('click', () => {
    if (isSending()) return;
    const filtered = getFiltered();
    if (filtered.length === 0) return;
    const all = filtered.every((c) => S.selected.has(c.id));
    for (const c of filtered) { if (all) S.selected.delete(c.id); else S.selected.add(c.id); }
    S.confirming = false;
    render();
  });
  clearSelBtn.addEventListener('click', () => {
    if (isSending()) return;
    S.selected.clear();
    S.confirming = false;
    render();
  });

  const selCount = el('span', { class: 'adm-pill' });
  const listHolder = el('div');
  const pagerHolder = el('div');

  const recipientsCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Destinatarios' }),
      selCount
    ),
    el('div', { class: 'adm-toolbar' },
      el('label', { class: 'adm-search' }, svgIcon('search', 18), searchInput, clearBtn)
    ),
    el('div', { class: 'adm-toolbar' }, selectPageBtn, selectAllBtn, clearSelBtn),
    listHolder,
    pagerHolder
  );

  /* --- Composer card --- */
  const textarea = el('textarea', {
    class: 'adm-textarea',
    rows: '7',
    maxlength: String(MAX_MESSAGE_LEN),
    placeholder: 'Hola {name}, …',
    'aria-label': 'Plantilla del mensaje'
  });
  textarea.value = S.message;
  const charCount = el('span', { class: 'adm-cell-sub' });
  const previewBox = el('div', { class: 'adm-sim-chat', style: { 'min-height': '0' } });
  textarea.addEventListener('input', () => {
    S.message = textarea.value;
    if (S.confirming) S.confirming = false;
    renderComposerMeta();
    renderActions();
  });
  const insertNameBtn = el('button', { type: 'button', class: 'wa-chip', title: 'Insertar el nombre de cada contacto' },
    el('span', { text: '+ {name}' }));
  insertNameBtn.addEventListener('click', () => {
    const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    const next = `${textarea.value.slice(0, start)}{name}${textarea.value.slice(end)}`;
    if (next.length > MAX_MESSAGE_LEN) return;
    textarea.value = next;
    S.message = next;
    textarea.focus();
    try { textarea.setSelectionRange(start + 6, start + 6); } catch (_) { /* ignore */ }
    renderComposerMeta();
    renderActions();
  });

  const actionsHolder = el('div', { class: 'adm-form' });
  const statusHolder = el('div', { class: 'adm-form' });

  const composerCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Mensaje' }),
      insertNameBtn
    ),
    el('p', { class: 'adm-card-sub', text: '{name} se reemplaza en el servidor por el nombre de WhatsApp de cada contacto (vacío si no lo tiene). Envío pausado: 1 mensaje por segundo.' }),
    textarea,
    el('div', { class: 'adm-toolbar' }, el('span', { class: 'adm-toolbar-spacer' }), charCount),
    el('span', { class: 'adm-label', text: 'Vista previa' }),
    previewBox,
    actionsHolder
  );

  const statusCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Estado del envío' })),
    statusHolder
  );

  const header = el('header', { class: 'adm-header' },
    el('span', { class: 'adm-header-icon' }, svgIcon('send', 20)),
    el('div', { style: { flex: '1', 'min-width': '0', display: 'flex', 'flex-direction': 'column' } },
      el('h2', { class: 'adm-title', text: 'Difusión (Batch)' }),
      subtitle
    ),
    el('div', { class: 'adm-header-actions' }, reloadBtn)
  );

  setChildren(root, header,
    el('div', { class: 'adm-body' },
      el('div', { class: 'adm-split' },
        recipientsCard,
        el('div', { class: 'adm-form' }, composerCard, statusCard)
      )
    )
  );

  return {
    root, subtitle, reloadBtn, searchInput, clearBtn, selectPageBtn, selectAllBtn, clearSelBtn,
    selCount, listHolder, pagerHolder, textarea, charCount, previewBox, actionsHolder, statusHolder
  };
}

/* ==========================================================================
   Render
   ========================================================================== */
function render() {
  if (!ui) return;
  ui.subtitle.textContent = S.loading && !S.loaded
    ? 'Cargando contactos…'
    : `${S.contacts.length} contactos disponibles · máx. ${MAX_RECIPIENTS} por envío`;
  ui.reloadBtn.disabled = S.loading;
  if (document.activeElement !== ui.textarea && ui.textarea.value !== S.message) ui.textarea.value = S.message;
  ui.textarea.disabled = isSending();
  renderRecipients();
  renderComposerMeta();
  renderActions();
  renderStatus();
}

function renderRecipients() {
  if (!ui) return;
  const filtered = getFiltered();
  const info = pageInfo(filtered);
  const sending = isSending();
  const n = S.selected.size;

  ui.selCount.className = n > MAX_RECIPIENTS ? 'adm-pill is-error' : n > 0 ? 'adm-pill is-ai' : 'adm-pill';
  ui.selCount.textContent = `${n} seleccionado${n === 1 ? '' : 's'}`;

  const allPage = info.items.length > 0 && info.items.every((c) => S.selected.has(c.id));
  ui.selectPageBtn.textContent = allPage ? 'Quitar página' : `Seleccionar página (${info.items.length})`;
  ui.selectPageBtn.disabled = sending || info.items.length === 0;
  const allFiltered = filtered.length > 0 && filtered.every((c) => S.selected.has(c.id));
  ui.selectAllBtn.textContent = allFiltered ? `Quitar todos (${filtered.length})` : `Seleccionar todos (${filtered.length})`;
  ui.selectAllBtn.disabled = sending || filtered.length === 0;
  ui.clearSelBtn.hidden = n === 0;
  ui.clearSelBtn.disabled = sending;

  if (S.loading && !S.loaded) {
    setChildren(ui.listHolder, el('div', { class: 'adm-empty' }, svgIcon('refresh', 28), el('span', { text: 'Cargando contactos…' })));
    setChildren(ui.pagerHolder);
    return;
  }
  if (info.total === 0) {
    let reset = null;
    if (S.query) {
      reset = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Restablecer filtro' });
      reset.addEventListener('click', () => {
        S.query = '';
        ui.searchInput.value = '';
        ui.clearBtn.hidden = true;
        S.page = 1;
        renderRecipients();
      });
    }
    setChildren(ui.listHolder, el('div', { class: 'adm-empty' },
      svgIcon('groups', 28),
      el('span', { text: S.error ? `Error: ${S.error}` : S.query ? `Ningún destinatario coincide con "${S.query}".` : 'Sin contactos disponibles.' }),
      reset
    ));
    setChildren(ui.pagerHolder);
    return;
  }

  const rows = info.items.map((c) => {
    const isSel = S.selected.has(c.id);
    const name = contactDisplayName(c);
    const toggle = () => {
      if (isSending()) return;
      if (S.selected.has(c.id)) S.selected.delete(c.id);
      else S.selected.add(c.id);
      S.confirming = false;
      renderRecipients();
      renderComposerMeta();
      renderActions();
    };
    const cb = el('input', { type: 'checkbox', checked: isSel, disabled: sending, 'aria-label': `Seleccionar ${name}` });
    cb.addEventListener('click', (ev) => ev.stopPropagation());
    cb.addEventListener('change', toggle);
    const tr = el('tr', { class: isSel ? 'is-selected' : null, style: { cursor: sending ? 'default' : 'pointer' } },
      el('td', { style: { width: '36px' } }, cb),
      el('td', {},
        el('div', { class: 'adm-cell-user' },
          createAvatarNode({ chatId: c.id, name, avatarUrl: c.avatarUrl || c.profilePicUrl || null, size: 'sm' }),
          el('div', { style: { 'min-width': '0' } },
            el('div', { class: 'adm-cell-name', text: name }),
            el('div', { class: 'adm-cell-sub is-mono', text: formatPhoneDisplay(c.number, c.id) })
          )
        )
      ),
      el('td', { class: 'is-num' }, isSel ? el('span', { class: 'adm-pill is-ai', text: 'EN COLA' }) : null)
    );
    tr.addEventListener('click', toggle);
    return tr;
  });

  setChildren(ui.listHolder, el('div', { class: 'adm-table-wrap' },
    el('table', { class: 'adm-table' }, el('tbody', {}, rows))
  ));
  setChildren(ui.pagerHolder, buildPager({
    page: S.page,
    totalPages: info.totalPages,
    rangeText: info.total === 1 ? 'Mostrando 1 de 1 destinatario' : `Mostrando ${info.start + 1}–${info.end} de ${nounRecipients(info.total)}`,
    pageSize: S.pageSize,
    pageSizes: PAGE_SIZES,
    onGo: goToPage,
    onPageSize: (sz) => {
      S.pageSize = PAGE_SIZES.includes(sz) ? sz : '15';
      writePref(PAGE_SIZE_KEY, S.pageSize);
      S.page = 1;
      renderRecipients();
    }
  }));
}

function firstSelectedContact() {
  for (const id of S.selected) {
    const c = S.contacts.find((x) => x.id === id);
    if (c) return c;
  }
  return null;
}

function renderComposerMeta() {
  if (!ui) return;
  const len = S.message.length;
  ui.charCount.textContent = `${len} / ${MAX_MESSAGE_LEN}`;
  const msg = S.message.trim();
  if (!msg) {
    setChildren(ui.previewBox, el('span', { class: 'adm-cell-sub', text: 'Escribe una plantilla para ver la vista previa.' }));
    return;
  }
  const sample = firstSelectedContact();
  const sampleName = sample ? String(sample.name || '').trim() : 'Ana';
  const rendered = S.message.replace(/{name}/g, sampleName);
  setChildren(ui.previewBox,
    el('span', { class: 'adm-cell-sub', text: sample ? `Para: ${contactDisplayName(sample)}` : 'Ejemplo (sin destinatarios seleccionados)' }),
    el('div', { class: 'adm-vault-msg is-out', style: { 'white-space': 'pre-wrap' }, text: rendered })
  );
}

function validationError() {
  const n = S.selected.size;
  if (!S.message.trim()) return 'Escribe un mensaje.';
  if (S.message.length > MAX_MESSAGE_LEN) return `El mensaje excede ${MAX_MESSAGE_LEN} caracteres.`;
  if (n === 0) return 'Selecciona al menos un destinatario.';
  if (n > MAX_RECIPIENTS) return `Máximo ${MAX_RECIPIENTS} destinatarios por envío (tienes ${n}).`;
  return '';
}

function renderActions() {
  if (!ui) return;
  const n = S.selected.size;
  const err = validationError();

  if (isSending()) {
    const stopBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: S.run.cancelRequested },
      svgIcon('pause', 15), el('span', { text: S.run.cancelRequested ? 'Deteniendo tras el lote actual…' : 'Detener' }));
    stopBtn.addEventListener('click', () => {
      if (!S.run || S.run.done) return;
      S.run.cancelRequested = true;
      addLog('Detención solicitada: se detendrá al terminar el lote en curso.', 'warn');
      renderActions();
      renderStatus();
    });
    setChildren(ui.actionsHolder, el('div', { class: 'adm-card-foot' }, stopBtn));
    return;
  }

  if (S.confirming && !err) {
    const minutes = Math.max(1, Math.ceil((n * EST_MS_PER_MSG) / 60000));
    const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar (Esc)' });
    cancelBtn.addEventListener('click', () => { S.confirming = false; renderActions(); });
    const goBtn = el('button', { type: 'button', class: 'waos-btn-danger' }, svgIcon('send', 15), el('span', { text: `Sí, enviar a ${n}` }));
    goBtn.addEventListener('click', () => executeBatch());
    setChildren(ui.actionsHolder,
      el('div', { class: 'waos-danger-details', role: 'alertdialog', 'aria-label': 'Confirmar difusión' },
        el('div', { class: 'waos-danger-body' },
          el('strong', { text: `¿Enviar este mensaje a ${nounRecipients(n)}?` }),
          el('span', { text: `Se enviará un mensaje real de WhatsApp a cada destinatario (≈ ${minutes} min). Esta acción no se puede deshacer.` }),
          el('div', { class: 'adm-toolbar' }, cancelBtn, goBtn)
        )
      )
    );
    Promise.resolve().then(() => goBtn.focus());
    return;
  }

  const sendBtn = el('button', { type: 'button', class: 'wa-btn-primary', disabled: Boolean(err) },
    svgIcon('send', 15), el('span', { text: n > 0 ? `Enviar difusión (${n})` : 'Enviar difusión' }));
  sendBtn.addEventListener('click', () => {
    if (validationError()) return;
    S.confirming = true;
    renderActions();
  });
  setChildren(ui.actionsHolder,
    el('div', { class: 'adm-card-foot' },
      err ? el('span', { class: 'adm-cell-sub', text: err }) : null,
      sendBtn
    )
  );
}

function formatElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function renderStatus() {
  if (!ui) return;
  const r = S.run;
  const parts = [];

  if (!r) {
    parts.push(el('p', { class: 'adm-card-sub', text: 'Sin envíos en esta sesión.' }));
  } else {
    const now = Date.now();
    // Interpolate progress inside the current chunk using the server's pacing (estimate only)
    let estProcessed = r.processed;
    if (!r.done && r.chunkStartedAt) {
      const inChunk = Math.min(r.chunkSize - 1, Math.floor((now - r.chunkStartedAt) / EST_MS_PER_MSG));
      estProcessed = Math.min(r.total, r.processed + Math.max(0, inChunk));
    }
    const pct = r.total > 0 ? Math.round((estProcessed / r.total) * 100) : 0;
    const remaining = Math.max(0, r.total - estProcessed);
    const pillCls = !r.done ? 'adm-pill is-ai' : (r.failed > 0 || r.unknown > 0) ? 'adm-pill is-warn' : r.cancelled ? 'adm-pill is-warn' : 'adm-pill is-ok';
    const pillText = !r.done ? 'Enviando…' : r.cancelled ? 'Detenido' : (r.failed > 0 || r.unknown > 0) ? 'Completado con incidencias' : 'Completado';

    parts.push(el('div', { class: 'adm-toolbar' },
      el('span', { class: pillCls, text: pillText }),
      el('span', { class: 'adm-toolbar-spacer' }),
      el('span', { class: 'adm-cell-sub', text: `${formatElapsed((r.done ? r.finishedAt : now) - r.startedAt)}${!r.done ? ` · ≈ ${formatElapsed(remaining * EST_MS_PER_MSG)} restantes` : ''}` })
    ));
    parts.push(el('div', { class: 'adm-progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' },
      el('div', { class: 'adm-progress-fill', style: { '--progress': `${pct}%` } })));
    parts.push(el('div', { class: 'adm-kpis' },
      kpi('Total', r.total),
      kpi('Enviados', r.sent, 'is-on'),
      kpi('Fallidos', r.failed, r.failed > 0 ? 'is-off' : ''),
      kpi('Lote', `${Math.min(r.chunkIdx + (r.done ? 0 : 1), r.chunks)} / ${r.chunks}`),
      r.unknown > 0 ? kpi('Desconocidos', r.unknown, 'is-off') : null
    ));
  }

  if (S.log.length > 0) {
    parts.push(el('pre', { class: 'adm-console', style: { 'min-height': '0', 'max-height': '220px' }, 'aria-live': 'polite' },
      S.log.slice().reverse().map((entry) => el('span', { class: `adm-log-line is-${entry.kind}` },
        el('span', { class: 'adm-log-ts', text: new Date(entry.ts).toLocaleTimeString() }),
        el('span', { class: 'adm-log-level', text: entry.kind.toUpperCase() }),
        ` ${entry.text}`
      ))
    ));
  }
  setChildren(ui.statusHolder, parts);
}

function kpi(label, value, cls = '') {
  return el('div', { class: cls ? `adm-kpi ${cls}` : 'adm-kpi' },
    el('span', { class: 'adm-kpi-label', text: label }),
    el('span', { class: 'adm-kpi-value', text: String(value) })
  );
}

/* ==========================================================================
   Send
   ========================================================================== */
async function executeBatch() {
  if (isSending()) return;
  const err = validationError();
  if (err) {
    toast(err, true);
    S.confirming = false;
    renderActions();
    return;
  }
  const ids = Array.from(S.selected);
  const message = S.message;
  const chunks = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) chunks.push(ids.slice(i, i + CHUNK_SIZE));

  S.confirming = false;
  S.run = {
    total: ids.length,
    processed: 0,
    sent: 0,
    failed: 0,
    unknown: 0,
    chunkIdx: 0,
    chunks: chunks.length,
    chunkSize: chunks[0].length,
    startedAt: Date.now(),
    chunkStartedAt: Date.now(),
    finishedAt: 0,
    cancelRequested: false,
    cancelled: false,
    done: false
  };
  addLog(`Iniciando difusión a ${nounRecipients(ids.length)} en ${chunks.length} lote${chunks.length === 1 ? '' : 's'}.`, 'info');
  startTicker();
  render();

  const run = S.run;
  for (let i = 0; i < chunks.length; i++) {
    if (run.cancelRequested) {
      run.cancelled = true;
      addLog(`Difusión detenida: ${run.total - run.processed} destinatarios sin enviar.`, 'warn');
      break;
    }
    const chunk = chunks[i];
    run.chunkIdx = i;
    run.chunkSize = chunk.length;
    run.chunkStartedAt = Date.now();
    renderStatus();
    try {
      const res = await sendBatchMessage(chunk, message);
      const sent = Math.max(0, Number(res?.sent) || 0);
      const failed = Math.max(0, Number(res?.failed) || 0);
      run.sent += sent;
      run.failed += failed;
      run.processed += chunk.length;
      addLog(`Lote ${i + 1}/${chunks.length}: ${sent} enviados, ${failed} fallidos.`, failed > 0 ? 'warn' : 'success');
    } catch (e) {
      run.unknown += chunk.length;
      run.processed += chunk.length;
      addLog(`Lote ${i + 1}/${chunks.length}: ${e.message || 'error'} — estado DESCONOCIDO (el servidor pudo haber enviado parte del lote). No se reintenta.`, 'error');
      run.cancelled = i < chunks.length - 1;
      if (run.cancelled) addLog('Difusión detenida por seguridad para evitar duplicados.', 'warn');
      break;
    }
    if (ui) { renderStatus(); }
  }

  run.done = true;
  run.finishedAt = Date.now();
  stopTicker();
  addLog(`Resultado: ${run.sent} enviados · ${run.failed} fallidos${run.unknown ? ` · ${run.unknown} desconocidos` : ''}.`, run.failed || run.unknown ? 'warn' : 'success');
  toast(`Difusión ${run.cancelled ? 'detenida' : 'completa'}: ${run.sent} enviados, ${run.failed} fallidos${run.unknown ? `, ${run.unknown} desconocidos` : ''}`, Boolean(run.failed || run.unknown));

  if (!run.cancelled && run.unknown === 0) {
    // v1 parity: clear selection and template after a completed broadcast
    S.selected.clear();
    S.message = '';
    if (ui) ui.textarea.value = '';
  }
  render();
}
