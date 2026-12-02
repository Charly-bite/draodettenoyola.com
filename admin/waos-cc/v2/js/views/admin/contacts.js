/**
 * views/admin/contacts.js — Contactos (WDS 2026 Control Center view #2).
 *
 * Full functional parity with v1 public/js/tabs/contacts.js:
 * - Searchable, filterable (Todos / IA ON / IA OFF), paginated directory (page size persisted)
 * - Per-contact Auto-Reply switch, bulk Auto-Reply on selection, global toggle-all (inline confirm)
 * - Single & bulk delete with inline confirm (+ optional DB history purge) and Undo → restore
 * - Proactive AI opening draft (/api/proactive-start) → edit → send (/api/reply)
 * - Live WS sync: contacts_deleted / contacts_restored / ai_toggle_all + per-chat botEnabled changes
 * - Keyboard: "/" or Ctrl/Cmd+K focus search, Esc clears/cancels, Alt+←/→ pages
 *
 * Strict CSP: DOM builders only (dom.js), no raw HTML strings, no inline event attributes.
 */

import {
  fetchContacts,
  toggleContactAutoReply,
  toggleAllContacts,
  deleteContacts,
  restoreContacts,
  sendProactiveStart,
  sendTextMessage
} from '../../api.js';
import { el, setChildren, svgIcon, createAvatarNode, normalizeSearchStr } from '../../dom.js';
import { store } from '../../store.js';
import { socket } from '../../socket.js';

const PAGE_SIZE_KEY = 'waos_contacts_page_size';
const PAGE_SIZES = ['10', '25', '50', '100', 'all'];
const UNDO_WINDOW_MS = 12000;

/* ==========================================================================
   Shared helpers (also used by admin/batch.js)
   ========================================================================== */
export function readPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null || v === undefined || v === '' ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

export function writePref(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (_) { /* ignore */ }
}

export function formatPhoneDisplay(rawNum, fallbackId = '') {
  const clean = String(rawNum || String(fallbackId || '').split('@')[0] || '').replace(/\D/g, '');
  if (!clean) return 'ID desconocido';
  if (clean.length === 12 && clean.startsWith('52')) return `+52 ${clean.slice(2, 5)} ${clean.slice(5, 8)} ${clean.slice(8)}`;
  if (clean.length === 13 && clean.startsWith('521')) return `+52 ${clean.slice(3, 6)} ${clean.slice(6, 9)} ${clean.slice(9)}`;
  if (clean.length === 11 && clean.startsWith('1')) return `+1 (${clean.slice(1, 4)}) ${clean.slice(4, 7)}-${clean.slice(7)}`;
  return `+${clean}`;
}

export function contactDisplayName(c) {
  return String(c?.name || '').trim() || formatPhoneDisplay(c?.number, c?.id);
}

export function matchesContactQuery(c, normalizedQuery) {
  if (!normalizedQuery) return true;
  return normalizeSearchStr(c?.name).includes(normalizedQuery) ||
    String(c?.number || '').toLowerCase().includes(normalizedQuery) ||
    String(c?.id || '').toLowerCase().includes(normalizedQuery);
}

/** Page window with ellipsis: [1, '…', 4, 5, 6, '…', 12] */
export function pageWindow(cur, totalPages) {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const pages = [1];
  if (cur > 3) pages.push('…');
  for (let i = Math.max(2, cur - 1); i <= Math.min(totalPages - 1, cur + 1); i++) pages.push(i);
  if (cur < totalPages - 2) pages.push('…');
  pages.push(totalPages);
  return pages;
}

/**
 * Builds an .adm-pager: range text, page-size select, «  ‹  1 … 4 5 6 … 12  ›  ».
 * { page, totalPages, rangeText, pageSize, pageSizes, onGo(page), onPageSize(size) }
 */
export function buildPager({ page, totalPages, rangeText, pageSize, pageSizes = PAGE_SIZES, onGo, onPageSize }) {
  const navBtn = (label, target, disabled, title) => {
    const b = el('button', { type: 'button', class: 'wa-btn-text', disabled, title, 'aria-label': title, text: label });
    b.addEventListener('click', () => onGo(target));
    return b;
  };
  const sizeSel = el('select', { class: 'adm-select', 'aria-label': 'Elementos por página', style: { width: 'auto', height: '36px' } },
    pageSizes.map((sz) => el('option', { value: sz, text: sz === 'all' ? 'Todos' : `${sz} / pág.` }))
  );
  sizeSel.value = String(pageSize);
  sizeSel.addEventListener('change', () => onPageSize(sizeSel.value));

  const nav = [];
  if (totalPages > 1) {
    nav.push(navBtn('«', 1, page <= 1, 'Primera página'));
    nav.push(navBtn('‹', page - 1, page <= 1, 'Página anterior (Alt+←)'));
    for (const p of pageWindow(page, totalPages)) {
      if (p === '…') {
        nav.push(el('span', { class: 'adm-cell-sub', text: '…' }));
      } else {
        const b = el('button', {
          type: 'button',
          class: p === page ? 'wa-chip is-active' : 'wa-chip',
          'aria-current': p === page ? 'page' : null,
          'aria-label': `Página ${p}`,
          text: String(p)
        });
        b.addEventListener('click', () => onGo(p));
        nav.push(b);
      }
    }
    nav.push(navBtn('›', page + 1, page >= totalPages, 'Página siguiente (Alt+→)'));
    nav.push(navBtn('»', totalPages, page >= totalPages, 'Última página'));
  } else {
    nav.push(el('span', { class: 'adm-cell-sub', text: 'Página 1 de 1' }));
  }

  return el('nav', { class: 'adm-pager', 'aria-label': 'Paginación' },
    el('span', { class: 'adm-cell-sub', text: rangeText }),
    el('span', { class: 'adm-toolbar-spacer' }),
    sizeSel,
    nav
  );
}

function nounContacts(n) {
  return n === 1 ? '1 contacto' : `${n} contactos`;
}

function isTypingTarget(node) {
  const tag = node && node.tagName ? node.tagName : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(node && node.isContentEditable);
}

/* ==========================================================================
   State
   ========================================================================== */
const S = {
  contacts: [],
  loaded: false,
  loading: false,
  error: '',
  query: '',
  filter: 'all', // 'all' | 'active' | 'inactive'
  page: 1,
  pageSize: PAGE_SIZES.includes(readPref(PAGE_SIZE_KEY, '25')) ? readPref(PAGE_SIZE_KEY, '25') : '25',
  selected: new Set(),
  drafts: new Map(), // id -> { open, text, source, loading, sending }
  toggling: new Set(),
  pendingDelete: null, // { ids, label, purge, busy }
  pendingToggleAll: null, // true | false | null
  toggleAllBusy: false,
  bulkBusy: false,
  undo: null // { ids, backup, label, purged, busy }
};

let ui = null; // mounted element refs
let opts = { onToast: () => {}, onOpenChat: null };
let unsubs = [];
let undoTimer = null;
let renderQueued = false;
const lastSeenBot = new Map();

function toast(msg, isError = false) {
  try { opts.onToast(msg, isError); } catch (_) { /* ignore */ }
}

/* ==========================================================================
   Mount / refresh / unmount
   ========================================================================== */
export function mountContactsView(container, { onToast, onOpenChat } = {}) {
  if (!container) return;
  unmountContactsView();
  opts = {
    onToast: typeof onToast === 'function' ? onToast : () => {},
    onOpenChat: typeof onOpenChat === 'function' ? onOpenChat : null
  };
  ui = buildSkeleton(container);

  const onKey = (ev) => handleKeydown(ev);
  document.addEventListener('keydown', onKey);
  unsubs.push(() => document.removeEventListener('keydown', onKey));
  unsubs.push(socket.onAdminEvent(handleAdminEvent));
  unsubs.push(store.subscribe('chats', handleChatsEvent));

  render();
  if (!S.loaded || S.contacts.length === 0) refreshContactsView();
}

export async function refreshContactsView({ force = true } = {}) {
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
    for (const id of Array.from(S.selected)) if (!valid.has(id)) S.selected.delete(id);
    for (const id of Array.from(S.drafts.keys())) if (!valid.has(id)) S.drafts.delete(id);
  } catch (err) {
    S.error = err.message || 'Error al cargar contactos';
    toast(`Error al cargar contactos: ${S.error}`, true);
  } finally {
    S.loading = false;
    render();
  }
}

export function unmountContactsView() {
  for (const off of unsubs) {
    try { off(); } catch (_) { /* ignore */ }
  }
  unsubs = [];
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = null;
  S.undo = null;
  S.pendingDelete = null;
  S.pendingToggleAll = null;
  if (ui) ui.root.replaceChildren();
  ui = null;
}

/* ==========================================================================
   Derived data
   ========================================================================== */
function getFiltered() {
  const q = normalizeSearchStr(S.query.trim());
  return S.contacts.filter((c) => {
    if (!matchesContactQuery(c, q)) return false;
    if (S.filter === 'active') return c.autoReply === true;
    if (S.filter === 'inactive') return c.autoReply !== true;
    return true;
  });
}

function pageInfo(filtered) {
  const total = filtered.length;
  if (S.pageSize === 'all') {
    S.page = 1;
    return { items: filtered, start: 0, end: total, total, totalPages: 1 };
  }
  const size = Math.max(1, parseInt(S.pageSize, 10) || 25);
  const totalPages = Math.max(1, Math.ceil(total / size));
  S.page = Math.max(1, Math.min(totalPages, S.page));
  const start = (S.page - 1) * size;
  const end = Math.min(start + size, total);
  return { items: filtered.slice(start, end), start, end, total, totalPages };
}

/* ==========================================================================
   Skeleton (persistent search input; dynamic regions re-rendered)
   ========================================================================== */
function buildSkeleton(root) {
  const subtitle = el('span', { class: 'adm-subtitle' });
  const refreshBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Sincronizar con WhatsApp' },
    svgIcon('refresh', 15), el('span', { text: 'Sincronizar' }));
  refreshBtn.addEventListener('click', () => refreshContactsView({ force: true }));

  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Buscar por nombre, número o JID  ( / )',
    'aria-label': 'Buscar contactos',
    autocomplete: 'off',
    spellcheck: 'false'
  });
  searchInput.value = S.query;
  const clearBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', title: 'Limpiar búsqueda', 'aria-label': 'Limpiar búsqueda', hidden: !S.query },
    svgIcon('close', 16));
  searchInput.addEventListener('input', () => {
    S.query = searchInput.value;
    S.page = 1;
    clearBtn.hidden = !S.query;
    render();
  });
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      clearSearch();
      searchInput.blur();
    }
  });
  clearBtn.addEventListener('click', () => { clearSearch(); searchInput.focus(); });

  const chipsHolder = el('div', { class: 'adm-toolbar', role: 'group', 'aria-label': 'Filtro de IA' });

  const allOnBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Activar auto-respuesta IA para todos los contactos' },
    svgIcon('sparkle', 15), el('span', { text: 'IA ON a todos' }));
  const allOffBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Desactivar auto-respuesta IA para todos los contactos' },
    el('span', { text: 'IA OFF a todos' }));
  allOnBtn.addEventListener('click', () => { S.pendingToggleAll = true; render(); });
  allOffBtn.addEventListener('click', () => { S.pendingToggleAll = false; render(); });

  const header = el('header', { class: 'adm-header' },
    el('span', { class: 'adm-header-icon' }, svgIcon('groups', 20)),
    el('div', { style: { flex: '1', 'min-width': '0', display: 'flex', 'flex-direction': 'column' } },
      el('h2', { class: 'adm-title', text: 'Contactos' }),
      subtitle
    ),
    el('div', { class: 'adm-header-actions' }, refreshBtn)
  );

  const toolbar = el('div', { class: 'adm-toolbar' },
    el('label', { class: 'adm-search' }, svgIcon('search', 18), searchInput, clearBtn),
    chipsHolder,
    el('span', { class: 'adm-toolbar-spacer' }),
    allOnBtn,
    allOffBtn
  );

  const bannerHolder = el('div', { class: 'adm-form' }); // inline confirms + undo
  const bulkHolder = el('div');
  const tableHolder = el('div');
  const pagerHolder = el('div');

  setChildren(root, header,
    el('div', { class: 'adm-body' }, toolbar, bannerHolder, bulkHolder, tableHolder, pagerHolder)
  );

  return { root, subtitle, refreshBtn, searchInput, clearBtn, chipsHolder, allOnBtn, allOffBtn, bannerHolder, bulkHolder, tableHolder, pagerHolder };
}

function clearSearch() {
  S.query = '';
  S.page = 1;
  if (ui) {
    ui.searchInput.value = '';
    ui.clearBtn.hidden = true;
  }
  render();
}

/* ==========================================================================
   Render
   ========================================================================== */
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  Promise.resolve().then(() => {
    renderQueued = false;
    render();
  });
}

function render() {
  if (!ui) return;
  const total = S.contacts.length;
  const activeCount = S.contacts.filter((c) => c.autoReply === true).length;

  ui.subtitle.textContent = S.loading && !S.loaded
    ? 'Cargando directorio…'
    : `${nounContacts(total)} · ${activeCount} IA ON`;
  ui.refreshBtn.disabled = S.loading;
  ui.allOnBtn.disabled = S.toggleAllBusy || total === 0;
  ui.allOffBtn.disabled = S.toggleAllBusy || total === 0;

  // Filter chips
  const chip = (key, label, count) => {
    const b = el('button', {
      type: 'button',
      class: S.filter === key ? 'wa-chip is-active' : 'wa-chip',
      'aria-pressed': S.filter === key ? 'true' : 'false'
    }, el('span', { text: label }), el('span', { class: 'wa-chip-count', text: String(count) }));
    b.addEventListener('click', () => { S.filter = key; S.page = 1; render(); });
    return b;
  };
  setChildren(ui.chipsHolder,
    chip('all', 'Todos', total),
    chip('active', 'IA ON', activeCount),
    chip('inactive', 'IA OFF', total - activeCount)
  );

  const filtered = getFiltered();
  const info = pageInfo(filtered);

  setChildren(ui.bannerHolder, buildToggleAllConfirm(), buildDeleteConfirm(), buildUndoBar());
  setChildren(ui.bulkHolder, buildBulkBar());

  // Preserve focus/caret inside a proactive draft input across re-renders
  const active = document.activeElement;
  const focusDraftId = active && active.dataset ? active.dataset.draftFor : null;
  const caret = focusDraftId && typeof active.selectionStart === 'number' ? active.selectionStart : null;

  setChildren(ui.tableHolder, buildTable(info));

  if (focusDraftId) {
    const next = ui.tableHolder.querySelector('input[data-draft-for]');
    const inputs = next ? ui.tableHolder.querySelectorAll('input[data-draft-for]') : [];
    for (const inp of inputs) {
      if (inp.dataset.draftFor === focusDraftId) {
        inp.focus();
        if (caret !== null) {
          try { inp.setSelectionRange(caret, caret); } catch (_) { /* ignore */ }
        }
        break;
      }
    }
  }

  setChildren(ui.pagerHolder, info.total > 0
    ? buildPager({
        page: S.page,
        totalPages: info.totalPages,
        rangeText: info.total === 1 ? 'Mostrando 1 de 1 contacto' : `Mostrando ${info.start + 1}–${info.end} de ${nounContacts(info.total)}`,
        pageSize: S.pageSize,
        onGo: goToPage,
        onPageSize: (sz) => {
          S.pageSize = PAGE_SIZES.includes(sz) ? sz : '25';
          writePref(PAGE_SIZE_KEY, S.pageSize);
          S.page = 1;
          render();
        }
      })
    : null);
}

function goToPage(p) {
  const { totalPages } = pageInfo(getFiltered());
  const target = Math.max(1, Math.min(totalPages, parseInt(p, 10) || 1));
  if (target === S.page) return;
  S.page = target;
  render();
  if (ui) ui.tableHolder.scrollIntoView?.({ block: 'nearest' });
}

function buildTable(info) {
  if (S.loading && !S.loaded) {
    return el('div', { class: 'adm-empty' }, svgIcon('refresh', 28), el('span', { text: 'Cargando contactos…' }));
  }
  if (info.total === 0) {
    const filteredOut = Boolean(S.query.trim()) || S.filter !== 'all';
    let resetBtn = null;
    if (filteredOut) {
      resetBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Restablecer filtros' });
      resetBtn.addEventListener('click', () => { S.filter = 'all'; clearSearch(); });
    }
    return el('div', { class: 'adm-empty' },
      svgIcon('groups', 28),
      el('strong', { text: 'No se encontraron contactos' }),
      el('span', {
        class: 'adm-cell-sub',
        text: S.error
          ? `Error: ${S.error}`
          : filteredOut ? 'Ningún contacto coincide con la búsqueda o el filtro activo.' : 'El directorio de WhatsApp está vacío.'
      }),
      resetBtn
    );
  }

  const pageItems = info.items;
  const selectedOnPage = pageItems.filter((c) => S.selected.has(c.id)).length;
  const master = el('input', {
    type: 'checkbox',
    'aria-label': 'Seleccionar página',
    checked: pageItems.length > 0 && selectedOnPage === pageItems.length
  });
  master.indeterminate = selectedOnPage > 0 && selectedOnPage < pageItems.length;
  master.addEventListener('change', () => {
    for (const c of pageItems) {
      if (master.checked) S.selected.add(c.id);
      else S.selected.delete(c.id);
    }
    render();
  });

  const rows = [];
  for (const c of pageItems) {
    rows.push(buildRow(c));
    const d = S.drafts.get(c.id);
    if (d && d.open) rows.push(buildDraftRow(c, d));
  }

  return el('div', { class: 'adm-table-wrap' },
    el('table', { class: 'adm-table' },
      el('thead', {}, el('tr', {},
        el('th', { style: { width: '36px' } }, master),
        el('th', { text: 'Contacto' }),
        el('th', { text: 'Teléfono' }),
        el('th', { text: 'Auto-respuesta IA' }),
        el('th', { class: 'is-num', text: 'Acciones' })
      )),
      el('tbody', {}, rows)
    )
  );
}

function buildRow(c) {
  const name = contactDisplayName(c);
  const phone = formatPhoneDisplay(c.number, c.id);
  const server = String(c.id).includes('@') ? String(c.id).split('@')[1] : 'c.us';
  const isSel = S.selected.has(c.id);
  const isOn = c.autoReply === true;
  const toggling = S.toggling.has(c.id);
  const draft = S.drafts.get(c.id);

  const cb = el('input', { type: 'checkbox', checked: isSel, 'aria-label': `Seleccionar ${name}` });
  cb.addEventListener('change', () => {
    if (cb.checked) S.selected.add(c.id);
    else S.selected.delete(c.id);
    render();
  });

  const openChat = () => {
    if (opts.onOpenChat) opts.onOpenChat(c.id);
    else toast('Abrir chat no está disponible en esta vista', true);
  };
  const userCell = el('div', {
    class: 'adm-cell-user',
    role: 'button',
    tabindex: '0',
    title: `Abrir chat con ${name}`,
    style: { cursor: 'pointer' }
  },
    createAvatarNode({ chatId: c.id, name, avatarUrl: c.avatarUrl || c.profilePicUrl || null, size: 'sm' }),
    el('div', { style: { 'min-width': '0' } },
      el('div', { class: 'adm-cell-name', text: name }),
      el('div', { class: 'adm-cell-sub', text: `@${server}` })
    )
  );
  userCell.addEventListener('click', openChat);
  userCell.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openChat(); }
  });

  const sw = el('button', {
    type: 'button',
    class: isOn ? 'wa-switch is-on' : 'wa-switch',
    role: 'switch',
    'aria-checked': isOn ? 'true' : 'false',
    'aria-label': `Auto-respuesta IA para ${name}`,
    title: isOn ? 'Auto-respuesta activa (clic para desactivar)' : 'Activar auto-respuesta IA',
    disabled: toggling
  });
  sw.addEventListener('click', () => toggleOne(c.id, !isOn));

  const openBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', title: 'Abrir en el chat', 'aria-label': `Abrir chat con ${name}` },
    svgIcon('chats', 18));
  openBtn.addEventListener('click', openChat);

  const draftLabel = draft?.loading ? 'Redactando…' : draft?.open ? 'Regenerar' : 'Iniciar chat';
  const proBtn = el('button', {
    type: 'button',
    class: 'wa-btn-secondary',
    disabled: Boolean(draft?.loading),
    title: 'Generar mensaje de apertura proactivo con IA'
  }, svgIcon('sparkle', 15), el('span', { text: draftLabel }));
  proBtn.addEventListener('click', () => startProactive(c.id));

  const delBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', title: 'Eliminar contacto', 'aria-label': `Eliminar ${name}` },
    svgIcon('trash', 18));
  delBtn.addEventListener('click', () => {
    S.pendingDelete = { ids: [c.id], label: name, purge: false, busy: false };
    S.pendingToggleAll = null;
    render();
    focusBanner();
  });

  return el('tr', { class: isSel ? 'is-selected' : null, dataset: { contactId: c.id } },
    el('td', {}, cb),
    el('td', {}, userCell),
    el('td', { class: 'is-mono', text: phone }),
    el('td', {},
      el('div', { class: 'adm-toolbar' },
        sw,
        el('span', { class: isOn ? 'adm-pill is-ai' : 'adm-pill', text: isOn ? 'IA ON' : 'IA OFF' })
      )
    ),
    el('td', { class: 'is-num' },
      el('div', { class: 'adm-toolbar', style: { 'justify-content': 'flex-end', 'flex-wrap': 'nowrap' } }, openBtn, proBtn, delBtn)
    )
  );
}

function buildDraftRow(c, d) {
  const input = el('input', {
    type: 'text',
    class: 'adm-input',
    placeholder: 'Edita el mensaje de apertura…',
    maxlength: '4000',
    'aria-label': `Borrador de apertura para ${contactDisplayName(c)}`,
    dataset: { draftFor: c.id },
    disabled: Boolean(d.sending)
  });
  input.value = d.text || '';
  input.addEventListener('input', () => { d.text = input.value; });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); sendDraft(c.id); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeDraft(c.id); }
  });

  const sendBtn = el('button', { type: 'button', class: 'wa-btn-primary', disabled: Boolean(d.sending || d.loading) },
    svgIcon('send', 15), el('span', { text: d.sending ? 'Enviando…' : 'Enviar' }));
  sendBtn.addEventListener('click', () => sendDraft(c.id));
  const cancelBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', title: 'Cancelar (Esc)', 'aria-label': 'Cancelar borrador' },
    svgIcon('close', 16));
  cancelBtn.addEventListener('click', () => closeDraft(c.id));

  return el('tr', { class: 'is-selected' },
    el('td', {}),
    el('td', { colspan: '4' },
      el('div', { class: 'adm-form', style: { gap: '8px' } },
        el('div', { class: 'adm-toolbar' },
          svgIcon('sparkle', 15),
          el('strong', { text: d.source ? `Borrador IA · ${d.source}` : 'Borrador de apertura IA' }),
          el('span', { class: 'adm-toolbar-spacer' }),
          el('span', { class: 'adm-cell-sub', text: 'Enter para enviar · Esc para cancelar' })
        ),
        el('div', { class: 'adm-toolbar', style: { 'flex-wrap': 'nowrap' } }, input, sendBtn, cancelBtn)
      )
    )
  );
}

function buildBulkBar() {
  const n = S.selected.size;
  if (n === 0) return null;
  const onBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: S.bulkBusy }, svgIcon('sparkle', 15), el('span', { text: 'Activar IA' }));
  const offBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: S.bulkBusy, text: 'Desactivar IA' });
  const delBtn = el('button', { type: 'button', class: 'waos-btn-danger', disabled: S.bulkBusy }, svgIcon('trash', 15), el('span', { text: 'Eliminar seleccionados' }));
  const clearBtn = el('button', { type: 'button', class: 'wa-btn-text', text: 'Limpiar selección' });
  onBtn.addEventListener('click', () => bulkToggle(true));
  offBtn.addEventListener('click', () => bulkToggle(false));
  delBtn.addEventListener('click', () => {
    const ids = Array.from(S.selected);
    S.pendingDelete = { ids, label: nounContacts(ids.length), purge: false, busy: false };
    S.pendingToggleAll = null;
    render();
    focusBanner();
  });
  clearBtn.addEventListener('click', () => { S.selected.clear(); render(); });

  return el('div', { class: 'adm-card adm-card--elevated', style: { padding: '10px 14px' } },
    el('div', { class: 'adm-toolbar' },
      el('span', { class: 'adm-pill is-ai', text: `${nounContacts(n)} seleccionado${n === 1 ? '' : 's'}` }),
      S.bulkBusy ? el('span', { class: 'adm-cell-sub', text: 'Aplicando…' }) : null,
      el('span', { class: 'adm-toolbar-spacer' }),
      onBtn, offBtn, delBtn, clearBtn
    )
  );
}

function confirmBox({ title, text, extra = null, confirmLabel, danger = true, busy = false, onCancel, onConfirm }) {
  const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: busy, text: 'Cancelar (Esc)' });
  const okBtn = el('button', {
    type: 'button',
    class: danger ? 'waos-btn-danger' : 'wa-btn-primary',
    disabled: busy,
    dataset: { confirmPrimary: '1' }
  }, danger ? svgIcon('trash', 15) : null, el('span', { text: busy ? 'Procesando…' : confirmLabel }));
  cancelBtn.addEventListener('click', onCancel);
  okBtn.addEventListener('click', onConfirm);
  return el('div', { class: 'waos-danger-details', role: 'alertdialog', 'aria-label': title },
    el('div', { class: 'waos-danger-body' },
      el('strong', { text: title }),
      el('span', { text }),
      extra,
      el('div', { class: 'adm-toolbar' }, cancelBtn, okBtn)
    )
  );
}

function focusBanner() {
  Promise.resolve().then(() => {
    const btn = ui?.bannerHolder.querySelector('[data-confirm-primary]');
    if (btn) {
      btn.focus();
      btn.scrollIntoView?.({ block: 'nearest' });
    }
  });
}

function buildDeleteConfirm() {
  const pd = S.pendingDelete;
  if (!pd) return null;
  const purge = el('input', { type: 'checkbox', checked: pd.purge, disabled: pd.busy });
  purge.addEventListener('change', () => { pd.purge = purge.checked; });
  const isBulk = pd.ids.length > 1;
  return confirmBox({
    title: isBulk ? `¿Eliminar ${nounContacts(pd.ids.length)}?` : `¿Eliminar "${pd.label}"?`,
    text: isBulk
      ? `Estos ${nounContacts(pd.ids.length)} se quitarán de WA-OS y quedarán excluidos de la auto-respuesta IA. Podrás deshacerlo.`
      : 'El contacto se quitará de WA-OS y quedará excluido de la auto-respuesta IA. Podrás deshacerlo.',
    extra: el('label', { class: 'adm-toolbar' }, purge,
      el('span', { text: 'También borrar el historial de conversación en la BD (no se puede deshacer)' })),
    confirmLabel: isBulk ? `Eliminar (${pd.ids.length})` : 'Eliminar',
    busy: pd.busy,
    onCancel: () => { S.pendingDelete = null; render(); },
    onConfirm: () => executeDelete(pd)
  });
}

function buildToggleAllConfirm() {
  if (S.pendingToggleAll === null) return null;
  const enable = S.pendingToggleAll === true;
  return confirmBox({
    title: enable ? '¿Activar auto-respuesta IA para TODOS?' : '¿Desactivar auto-respuesta IA para TODOS?',
    text: `Se aplicará a ${nounContacts(S.contacts.length)} del directorio (no solo a la página o al filtro actual).`,
    confirmLabel: enable ? 'Activar a todos' : 'Desactivar a todos',
    danger: false,
    busy: S.toggleAllBusy,
    onCancel: () => { S.pendingToggleAll = null; render(); },
    onConfirm: () => executeToggleAll(enable)
  });
}

function buildUndoBar() {
  const u = S.undo;
  if (!u) return null;
  const undoBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: u.busy, text: u.busy ? 'Restaurando…' : 'Deshacer' });
  undoBtn.addEventListener('click', () => undoDelete());
  const closeBtn = el('button', { type: 'button', class: 'wa-icon-btn wa-icon-btn--sm', 'aria-label': 'Cerrar aviso' }, svgIcon('close', 16));
  closeBtn.addEventListener('click', () => clearUndo());
  return el('div', { class: 'adm-card', role: 'status', style: { padding: '10px 14px' } },
    el('div', { class: 'adm-toolbar' },
      svgIcon('trash', 16),
      el('span', { text: u.ids.length === 1 ? `Eliminado "${u.label}"` : `Eliminados ${nounContacts(u.ids.length)}` }),
      u.purged ? el('span', { class: 'adm-pill is-warn', text: 'historial purgado' }) : null,
      el('span', { class: 'adm-toolbar-spacer' }),
      undoBtn,
      closeBtn
    )
  );
}

/* ==========================================================================
   Actions
   ========================================================================== */
async function toggleOne(id, enabled) {
  const c = S.contacts.find((x) => x.id === id);
  if (!c || S.toggling.has(id)) return;
  const prev = c.autoReply === true;
  c.autoReply = Boolean(enabled);
  S.toggling.add(id);
  render();
  try {
    await toggleContactAutoReply(id, enabled);
  } catch (err) {
    c.autoReply = prev;
    toast(`No se pudo cambiar la IA: ${err.message}`, true);
  } finally {
    S.toggling.delete(id);
    render();
  }
}

async function bulkToggle(enabled) {
  if (S.bulkBusy) return;
  const ids = Array.from(S.selected).filter((id) => S.contacts.some((c) => c.id === id));
  if (ids.length === 0) return;
  S.bulkBusy = true;
  render();
  let ok = 0;
  let failed = 0;
  const CONCURRENCY = 4;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const chunk = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(chunk.map((id) => toggleContactAutoReply(id, enabled)));
    results.forEach((r, idx) => {
      const c = S.contacts.find((x) => x.id === chunk[idx]);
      if (r.status === 'fulfilled') {
        ok++;
        if (c) c.autoReply = Boolean(enabled);
      } else {
        failed++;
      }
    });
    if (!ui) break;
    render();
  }
  S.bulkBusy = false;
  render();
  toast(`IA ${enabled ? 'ON' : 'OFF'} para ${nounContacts(ok)}${failed ? ` · ${failed} con error` : ''}`, failed > 0);
}

async function executeToggleAll(enabled) {
  if (S.toggleAllBusy) return;
  S.toggleAllBusy = true;
  render();
  try {
    const res = await toggleAllContacts(enabled);
    for (const c of S.contacts) c.autoReply = Boolean(enabled);
    S.pendingToggleAll = null;
    toast(`Auto-respuesta IA ${enabled ? 'ON' : 'OFF'} para ${nounContacts(Number(res?.count) || S.contacts.length)}`);
  } catch (err) {
    toast(`Error al aplicar a todos: ${err.message}`, true);
  } finally {
    S.toggleAllBusy = false;
    render();
  }
}

async function executeDelete(pd) {
  if (!pd || pd.busy || pd.ids.length === 0) return;
  pd.busy = true;
  render();
  const delSet = new Set(pd.ids);
  const backup = S.contacts.filter((c) => delSet.has(c.id));
  try {
    const res = await deleteContacts(pd.ids, { purgeHistory: pd.purge });
    if (res && res.success === false) throw new Error(res.error || 'Eliminación rechazada');
    S.contacts = S.contacts.filter((c) => !delSet.has(c.id));
    for (const id of pd.ids) {
      S.selected.delete(id);
      S.drafts.delete(id);
    }
    S.pendingDelete = null;
    setUndo({ ids: pd.ids.slice(), backup, label: pd.label, purged: pd.purge, busy: false });
    toast(pd.ids.length === 1 ? `Eliminado "${pd.label}"` : `Eliminados ${nounContacts(pd.ids.length)}`);
  } catch (err) {
    pd.busy = false;
    toast(`No se pudo eliminar: ${err.message}`, true);
  } finally {
    render();
  }
}

function setUndo(u) {
  if (undoTimer) clearTimeout(undoTimer);
  S.undo = u;
  undoTimer = setTimeout(() => { undoTimer = null; S.undo = null; render(); }, UNDO_WINDOW_MS);
}

function clearUndo() {
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = null;
  S.undo = null;
  render();
}

async function undoDelete() {
  const u = S.undo;
  if (!u || u.busy) return;
  u.busy = true;
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = null;
  render();
  try {
    await restoreContacts(u.ids);
    const existing = new Set(S.contacts.map((c) => c.id));
    for (const c of u.backup) if (!existing.has(c.id)) S.contacts.push(c);
    S.contacts.sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
    // Server-side restoreDeletedContact() re-applies the pre-delete AI state (prevAiState) itself.
    S.undo = null;
    toast(`Restaurado${u.ids.length === 1 ? '' : 's'} ${nounContacts(u.ids.length)}`);
  } catch (err) {
    u.busy = false;
    toast(`No se pudo restaurar: ${err.message}`, true);
  } finally {
    render();
  }
}

async function startProactive(id) {
  const prev = S.drafts.get(id);
  if (prev && prev.loading) return;
  const d = prev || { open: false, text: '', source: '', loading: false, sending: false };
  d.loading = true;
  S.drafts.set(id, d);
  render();
  try {
    const res = await sendProactiveStart(id);
    if (!res || res.success === false) throw new Error(res?.error || 'No se pudo generar el mensaje de apertura');
    d.text = String(res.message || '');
    d.source = String(res.source || res.provider || '');
    d.open = true;
  } catch (err) {
    toast(`Error al redactar: ${err.message}`, true);
  } finally {
    d.loading = false;
    if (!ui) return;
    render();
    const input = Array.from(ui.tableHolder.querySelectorAll('input[data-draft-for]')).find((i) => i.dataset.draftFor === id);
    if (input && d.open) {
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) { /* ignore */ }
    }
  }
}

function closeDraft(id) {
  const d = S.drafts.get(id);
  if (d && (d.loading || d.sending)) return;
  S.drafts.delete(id);
  render();
}

async function sendDraft(id) {
  const d = S.drafts.get(id);
  if (!d || d.sending) return;
  const message = String(d.text || '').trim();
  if (!message) {
    toast('El borrador está vacío', true);
    return;
  }
  d.sending = true;
  render();
  try {
    await sendTextMessage(id, message);
    S.drafts.delete(id);
    toast('Mensaje de apertura enviado');
  } catch (err) {
    d.sending = false;
    toast(`No se pudo enviar: ${err.message}`, true);
  } finally {
    render();
  }
}

/* ==========================================================================
   Live sync & keyboard
   ========================================================================== */
function handleAdminEvent(type, data) {
  if (!ui) return;
  if (type === 'contacts_deleted' && Array.isArray(data?.contactIds)) {
    const del = new Set(data.contactIds);
    const before = S.contacts.length;
    S.contacts = S.contacts.filter((c) => !del.has(c.id));
    for (const id of data.contactIds) {
      S.selected.delete(id);
      S.drafts.delete(id);
    }
    if (S.contacts.length !== before) scheduleRender();
  } else if (type === 'contacts_restored') {
    refreshContactsView({ force: true });
  } else if (type === 'ai_toggle_all' && data && typeof data.enabled !== 'undefined') {
    for (const c of S.contacts) c.autoReply = Boolean(data.enabled);
    scheduleRender();
  }
}

/** Mirrors per-chat AI toggles made elsewhere (ai_toggle_update → store chat.botEnabled). Change-detection only. */
function handleChatsEvent(state, detail) {
  if (!ui || !detail || !detail.chatId) return;
  const key = store.resolveChatId(detail.chatId);
  const chat = state.chats.get(key);
  if (!chat || typeof chat.botEnabled !== 'boolean') return;
  const prev = lastSeenBot.get(key);
  lastSeenBot.set(key, chat.botEnabled);
  if (prev === undefined || prev === chat.botEnabled) return;
  const c = S.contacts.find((x) => x.id === detail.chatId || store.resolveChatId(x.id) === key);
  if (c && c.autoReply !== chat.botEnabled && !S.toggling.has(c.id)) {
    c.autoReply = chat.botEnabled;
    scheduleRender();
  }
}

function handleKeydown(ev) {
  if (!ui || !ui.root.isConnected) return;
  const typing = isTypingTarget(document.activeElement);

  if (ev.key === 'Escape') {
    if (S.pendingDelete && !S.pendingDelete.busy) {
      ev.preventDefault();
      S.pendingDelete = null;
      render();
      return;
    }
    if (S.pendingToggleAll !== null && !S.toggleAllBusy) {
      ev.preventDefault();
      S.pendingToggleAll = null;
      render();
      return;
    }
    if (!typing && S.selected.size > 0) {
      ev.preventDefault();
      S.selected.clear();
      render();
    }
    return;
  }

  if ((ev.key === '/' && !typing) || ((ev.metaKey || ev.ctrlKey) && String(ev.key).toLowerCase() === 'k')) {
    ev.preventDefault();
    ui.searchInput.focus();
    ui.searchInput.select();
    return;
  }

  if (ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
    ev.preventDefault();
    goToPage(S.page + (ev.key === 'ArrowLeft' ? -1 : 1));
  }
}
