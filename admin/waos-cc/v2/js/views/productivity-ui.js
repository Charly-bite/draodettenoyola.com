/**
 * views/productivity-ui.js — dialogs and inline UI for the productivity features:
 *  - Programar mensaje (fixed time or "cuando lo vaya a leer") + list of scheduled per chat
 *  - Recordatorio de seguimiento (only if they don't reply / always)
 *  - Resumen del chat con IA
 *  - Etiquetas + nota privada (dialog + drawer card)
 *  - Franja bajo el encabezado del chat (seguimiento vencido, programados, etiquetas, nota)
 *  - Respuestas rápidas con "/" en el compositor
 *  - Búsqueda global de mensajes dentro de la lista de chats
 *
 * Every DOM node is built with el() (no innerHTML) and every handler via addEventListener (CSP).
 */

import { fetchChatHistory } from '../api.js';
import { el, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';
import {
  createFollowup,
  createScheduled,
  deleteLabel,
  dueFollowupForChat,
  fetchChatNote,
  fetchSmartTime,
  labelsForChat,
  loadLabels,
  markQuickReplyUsed,
  openFollowupForChat,
  prod,
  saveChatNote,
  saveLabel,
  saveQuickReply,
  deleteQuickReply,
  scheduledForChat,
  searchGlobal,
  setChatLabels,
  summarizeChat,
  updateFollowup,
  updateScheduled
} from '../productivity.js';
import { jumpToMessage } from './chat.js';
import { closeActiveModal, openCustomModal } from './modals.js';

let toastFn = () => {};
let openChatFn = () => {};

export function configureProductivityUi({ onToast, onOpenChat } = {}) {
  if (typeof onToast === 'function') toastFn = onToast;
  if (typeof onOpenChat === 'function') openChatFn = onOpenChat;
}

/* ==========================================================================
   Time helpers
   ========================================================================== */
const DAY = 24 * 60 * 60 * 1000;
const pad = (n) => String(n).padStart(2, '0');

export function toLocalInputValue(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseLocalInputValue(v) {
  const t = new Date(String(v || '')).getTime();
  return Number.isFinite(t) ? t : null;
}

export function formatWhen(ts, now = Date.now()) {
  const d = new Date(ts);
  const today = new Date(now);
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (ts >= startToday && ts < startToday + DAY) return `hoy ${hm}`;
  if (ts >= startToday + DAY && ts < startToday + 2 * DAY) return `mañana ${hm}`;
  if (ts >= startToday - DAY && ts < startToday) return `ayer ${hm}`;
  return `${d.toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`;
}

function atHour(daysAhead, hour, now = Date.now()) {
  const d = new Date(now);
  d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

function chatDisplayName(chatId) {
  const chat = store.state.chats.get(chatId);
  return (chat && chat.name) || String(chatId || '').split('@')[0];
}

function firstName(chatId) {
  const n = chatDisplayName(chatId);
  return /^\+?\d[\d\s-]*$/.test(n) ? '' : n.split(/\s+/)[0];
}

function btn(label, { cls = 'wa-btn-secondary', icon = null, title = null, disabled = false } = {}) {
  return el('button', { type: 'button', class: cls, title, disabled }, icon ? svgIcon(icon, 16) : null, el('span', { text: label }));
}

/* ==========================================================================
   Programar mensaje
   ========================================================================== */
export function openScheduleDialog(chatId, { text = '', item = null, onScheduled = null } = {}) {
  if (!chatId) return;
  const editing = Boolean(item);
  let mode = editing && item.mode === 'smart' ? 'smart' : 'at';
  let smart = null;
  let busy = false;

  const textarea = el('textarea', { class: 'waos-input waos-sched-text', rows: '4', maxlength: '4000', placeholder: 'Escribe el mensaje…' });
  textarea.value = editing ? item.body : text;

  const dtInput = el('input', { type: 'datetime-local', class: 'waos-input' });
  dtInput.value = toLocalInputValue(editing ? item.sendAt : Date.now() + 60 * 60 * 1000 - (Date.now() % (5 * 60 * 1000)));
  dtInput.min = toLocalInputValue(Date.now());

  const quick = el('div', { class: 'waos-chip-row' },
    ...[
      ['En 1 hora', () => Date.now() + 60 * 60 * 1000],
      ['Hoy 20:00', () => atHour(0, 20)],
      ['Mañana 9:00', () => atHour(1, 9)],
      ['Mañana 18:00', () => atHour(1, 18)]
    ].filter(([, fn]) => fn() > Date.now() + 60 * 1000).map(([label, fn]) => {
      const b = el('button', { type: 'button', class: 'wa-chip', text: label });
      b.addEventListener('click', () => { dtInput.value = toLocalInputValue(fn()); setMode('at'); });
      return b;
    })
  );

  const smartNote = el('div', { class: 'waos-muted-note', text: 'Calculando a qué hora suele leer…' });
  const optAt = el('label', { class: 'waos-radio-card' },
    el('input', { type: 'radio', name: 'waosSchedMode', value: 'at' }),
    el('div', null, el('strong', { text: 'A una hora fija' }), dtInput, quick)
  );
  const optSmart = el('label', { class: 'waos-radio-card' },
    el('input', { type: 'radio', name: 'waosSchedMode', value: 'smart' }),
    el('div', null, el('strong', { text: 'Cuando lo vaya a leer' }), smartNote)
  );
  const radios = [optAt.querySelector('input'), optSmart.querySelector('input')];
  function setMode(m) {
    mode = m;
    radios[0].checked = m === 'at';
    radios[1].checked = m === 'smart';
    optAt.classList.toggle('is-active', m === 'at');
    optSmart.classList.toggle('is-active', m === 'smart');
  }
  radios.forEach((r) => r.addEventListener('change', () => setMode(r.value)));
  dtInput.addEventListener('focus', () => setMode('at'));
  setMode(mode);

  fetchSmartTime(chatId).then((data) => {
    smart = data && data.available ? data.suggestion : null;
    if (smart) {
      smartNote.textContent = `Suele leer alrededor de las ${pad(smart.hour)}:00 (${Math.round(smart.share * 100)}% de ${smart.samples} lecturas). Se enviaría ${formatWhen(smart.sendAt)}.`;
    } else {
      smartNote.textContent = `Aún no hay suficientes lecturas de este contacto (${data ? data.samples : 0} de 5 necesarias). Usa una hora fija.`;
      radios[1].disabled = true;
      optSmart.classList.add('is-disabled');
      if (mode === 'smart') setMode('at');
    }
  }).catch(() => {
    smartNote.textContent = 'No se pudo calcular la mejor hora.';
    radios[1].disabled = true;
    optSmart.classList.add('is-disabled');
  });

  const cancelBtn = btn('Cancelar');
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const okBtn = btn(editing ? 'Guardar' : 'Programar', { cls: 'wa-btn-primary', icon: 'schedule-send' });
  okBtn.addEventListener('click', async () => {
    if (busy) return;
    const body = textarea.value.trim();
    if (!body) { toastFn('Escribe el mensaje a programar', true); return; }
    let sendAt = null;
    if (mode === 'at') {
      sendAt = parseLocalInputValue(dtInput.value);
      if (!sendAt || sendAt < Date.now() + 30 * 1000) { toastFn('Elige una hora futura', true); return; }
    }
    busy = true;
    okBtn.disabled = true;
    try {
      let saved;
      if (editing) {
        saved = await updateScheduled(item.id, mode === 'at' ? { body, sendAt } : { body, sendAt: smart ? smart.sendAt : item.sendAt });
      } else {
        saved = await createScheduled({ chatId, body, sendAt, smart: mode === 'smart' });
      }
      closeActiveModal();
      toastFn(`Mensaje programado para ${formatWhen(saved.sendAt)}`);
      if (typeof onScheduled === 'function') onScheduled(saved);
    } catch (err) {
      busy = false;
      okBtn.disabled = false;
      toastFn(err.message || 'No se pudo programar', true);
    }
  });

  openCustomModal({
    title: editing ? 'Editar mensaje programado' : `Programar mensaje para ${chatDisplayName(chatId)}`,
    body: el('div', { class: 'waos-form' },
      textarea,
      optAt,
      optSmart,
      el('p', { class: 'waos-muted-note', text: 'Se envía desde este servidor aunque cierres WAOS. Si WhatsApp está desconectado espera a que vuelva; si pasan más de 6 h, se marca como vencido y no se envía.' })
    ),
    footer: [cancelBtn, okBtn]
  });
  setTimeout(() => textarea.focus(), 40);
}

const SCHED_STATUS = {
  pending: 'Pendiente',
  sending: 'Enviando…',
  failed: 'Falló',
  expired: 'Vencido',
  sent: 'Enviado',
  canceled: 'Cancelado'
};

export function openScheduledListDialog(chatId) {
  const listEl = el('div', { class: 'waos-sched-list' });
  const render = () => {
    const items = chatId ? scheduledForChat(chatId) : prod.scheduled;
    if (!items.length) {
      setChildren(listEl, el('div', { class: 'wa-empty-list' }, svgIcon('schedule-send', 26), el('span', { text: 'No hay mensajes programados' })));
      return;
    }
    setChildren(listEl, items.map((it) => {
      const send = btn('Enviar ahora', { cls: 'wa-btn-text' });
      send.addEventListener('click', async () => {
        try { await updateScheduled(it.id, { action: 'send-now' }); toastFn('Se enviará en unos segundos'); render(); } catch (err) { toastFn(err.message, true); }
      });
      const edit = btn('Editar', { cls: 'wa-btn-text' });
      edit.addEventListener('click', () => openScheduleDialog(it.chatId, { item: it }));
      const cancel = btn('Cancelar', { cls: 'wa-btn-text is-danger' });
      cancel.addEventListener('click', async () => {
        try { await updateScheduled(it.id, { action: 'cancel' }); toastFn('Mensaje programado cancelado'); render(); } catch (err) { toastFn(err.message, true); }
      });
      const canAct = it.status === 'pending' || it.status === 'failed' || it.status === 'expired';
      return el('div', { class: 'waos-sched-item', dataset: { status: it.status } },
        el('div', { class: 'waos-sched-meta' },
          el('span', { class: 'waos-sched-when', text: formatWhen(it.sendAt) }),
          chatId ? null : el('span', { class: 'waos-sub-meta', text: it.chatName || chatDisplayName(it.chatId) }),
          el('span', { class: 'waos-pill', dataset: { status: it.status }, text: SCHED_STATUS[it.status] || it.status }),
          it.mode === 'smart' ? el('span', { class: 'waos-pill', text: 'Hora inteligente', title: it.reason || '' }) : null
        ),
        el('div', { class: 'waos-sched-body', text: it.body }),
        it.lastError && it.status !== 'pending' ? el('div', { class: 'waos-muted-note', text: it.lastError }) : null,
        canAct ? el('div', { class: 'waos-sched-actions' }, send, edit, cancel) : null
      );
    }));
  };
  render();
  const unsub = store.subscribe('prod', (_, d) => { if (d && d.kind === 'scheduled') render(); });
  const closeBtn = btn('Cerrar');
  closeBtn.addEventListener('click', () => closeActiveModal());
  openCustomModal({
    title: chatId ? `Programados · ${chatDisplayName(chatId)}` : 'Mensajes programados',
    body: listEl,
    footer: [closeBtn],
    onClose: unsub
  });
}

/* ==========================================================================
   Recordatorio de seguimiento
   ========================================================================== */
export function openFollowupDialog(chatId) {
  if (!chatId) return;
  const existing = openFollowupForChat(chatId);
  let dueTs = existing ? existing.dueTs : atHour(1, 10);
  const dtInput = el('input', { type: 'datetime-local', class: 'waos-input' });
  dtInput.value = toLocalInputValue(dueTs);
  dtInput.min = toLocalInputValue(Date.now());
  const presets = el('div', { class: 'waos-chip-row' },
    ...[
      ['En 3 horas', () => Date.now() + 3 * 60 * 60 * 1000],
      ['Mañana', () => atHour(1, 10)],
      ['En 3 días', () => atHour(3, 10)],
      ['En 1 semana', () => atHour(7, 10)]
    ].map(([label, fn]) => {
      const b = el('button', { type: 'button', class: 'wa-chip', text: label });
      b.addEventListener('click', () => { dtInput.value = toLocalInputValue(fn()); });
      return b;
    })
  );
  const onlyIfNoReply = el('input', { type: 'checkbox', checked: existing ? existing.condition === 'no_reply' : true });
  const noteInput = el('input', { type: 'text', class: 'waos-input', maxlength: '300', placeholder: 'Nota opcional (ej. "confirmar pago")' });
  noteInput.value = existing ? existing.note || '' : '';

  const footer = [];
  if (existing) {
    const remove = btn('Quitar recordatorio', { cls: 'wa-btn-text is-danger' });
    remove.addEventListener('click', async () => {
      try { await updateFollowup(existing.id, 'cancel'); closeActiveModal(); toastFn('Recordatorio quitado'); } catch (err) { toastFn(err.message, true); }
    });
    footer.push(remove);
  }
  const cancelBtn = btn('Cancelar');
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const okBtn = btn('Guardar', { cls: 'wa-btn-primary', icon: 'bell' });
  okBtn.addEventListener('click', async () => {
    dueTs = parseLocalInputValue(dtInput.value);
    if (!dueTs || dueTs < Date.now() + 30 * 1000) { toastFn('Elige una fecha futura', true); return; }
    okBtn.disabled = true;
    try {
      await createFollowup(chatId, { dueTs, condition: onlyIfNoReply.checked ? 'no_reply' : 'always', note: noteInput.value.trim() });
      closeActiveModal();
      toastFn(`Te recordaré ${formatWhen(dueTs)}`);
    } catch (err) {
      okBtn.disabled = false;
      toastFn(err.message, true);
    }
  });
  footer.push(cancelBtn, okBtn);

  openCustomModal({
    title: `Recordatorio · ${chatDisplayName(chatId)}`,
    body: el('div', { class: 'waos-form' },
      el('strong', { text: '¿Cuándo?' }),
      presets,
      dtInput,
      el('label', { class: 'waos-check-row' }, onlyIfNoReply, el('span', { text: 'Solo si no me contesta antes (se quita solo si responde)' })),
      noteInput,
      el('p', { class: 'waos-muted-note', text: 'Cuando se cumpla, el chat sube arriba con una campana, aparece un aviso aquí y te llega una alerta al teléfono (ntfy).' })
    ),
    footer
  });
}

/* ==========================================================================
   Resumen con IA
   ========================================================================== */
function renderSummaryText(text) {
  const blocks = [];
  for (const raw of String(text || '').split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(RESUMEN|PENDIENTES|TONO)\s*:\s*(.*)$/i);
    if (m) {
      blocks.push(el('div', { class: 'waos-summary-head', text: m[1].charAt(0) + m[1].slice(1).toLowerCase() }));
      if (m[2]) blocks.push(el('p', { text: m[2] }));
    } else if (/^[-•*]\s+/.test(line)) {
      blocks.push(el('div', { class: 'waos-summary-bullet', text: line.replace(/^[-•*]\s+/, '') }));
    } else {
      blocks.push(el('p', { text: line }));
    }
  }
  return blocks;
}

export function openSummaryDialog(chatId) {
  if (!chatId) return;
  const bodyEl = el('div', { class: 'waos-summary' }, el('div', { class: 'waos-muted-note', text: 'Leyendo la conversación y generando el resumen…' }));
  const metaEl = el('div', { class: 'waos-sub-meta' });
  const regen = btn('Regenerar', { icon: 'refresh' });
  const closeBtn = btn('Cerrar', { cls: 'wa-btn-primary' });
  closeBtn.addEventListener('click', () => closeActiveModal());
  let alive = true;
  const run = async (refresh) => {
    regen.disabled = true;
    if (refresh) setChildren(bodyEl, el('div', { class: 'waos-muted-note', text: 'Generando de nuevo…' }));
    try {
      const data = await summarizeChat(chatId, { refresh });
      if (!alive) return;
      setChildren(bodyEl, renderSummaryText(data.summary));
      metaEl.textContent = `${data.messages} mensajes · ${formatWhen(data.fromTs)} → ${formatWhen(data.toTs)} · ${data.model}${data.cached ? ' · (en caché)' : ''}`;
    } catch (err) {
      if (!alive) return;
      setChildren(bodyEl, el('div', { class: 'waos-muted-note is-error', text: err.message || 'No se pudo generar el resumen' }));
    }
    regen.disabled = false;
  };
  regen.addEventListener('click', () => run(true));
  openCustomModal({
    title: `Resumen · ${chatDisplayName(chatId)}`,
    body: el('div', null, bodyEl, metaEl),
    footer: [regen, closeBtn],
    onClose: () => { alive = false; }
  });
  run(false);
}

/* ==========================================================================
   Etiquetas
   ========================================================================== */
const LABEL_SWATCHES = ['#25d366', '#53bdeb', '#ffbc38', '#ff6b6b', '#a78bfa', '#f472b6', '#2dd4bf', '#94a3b8'];

export function labelChip(label, { small = false } = {}) {
  return el('span', {
    class: small ? 'waos-label-chip is-small' : 'waos-label-chip',
    style: { '--label-color': label.color },
    title: label.name
  }, el('span', { class: 'waos-label-dot' }), small ? null : el('span', { text: label.name }));
}

export function openLabelsDialog(chatId) {
  if (!chatId) return;
  const selected = new Set((prod.assignments[chatId] || []).map(Number));
  const listEl = el('div', { class: 'waos-label-pick' });
  let newColor = LABEL_SWATCHES[prod.labels.length % LABEL_SWATCHES.length];
  const nameInput = el('input', { type: 'text', class: 'waos-input', maxlength: '40', placeholder: 'Nueva etiqueta (ej. Cliente)' });
  const swatches = el('div', { class: 'waos-swatches' });
  const renderSwatches = () => setChildren(swatches, LABEL_SWATCHES.map((c) => {
    const s = el('button', { type: 'button', class: c === newColor ? 'waos-swatch is-active' : 'waos-swatch', style: { '--label-color': c }, 'aria-label': `Color ${c}` });
    s.addEventListener('click', () => { newColor = c; renderSwatches(); });
    return s;
  }));
  renderSwatches();

  const render = () => {
    if (!prod.labels.length) {
      setChildren(listEl, el('div', { class: 'waos-muted-note', text: 'Aún no tienes etiquetas. Crea la primera abajo.' }));
      return;
    }
    setChildren(listEl, prod.labels.map((l) => {
      const cb = el('input', { type: 'checkbox', checked: selected.has(l.id) });
      cb.addEventListener('change', () => { if (cb.checked) selected.add(l.id); else selected.delete(l.id); });
      const del = el('button', { type: 'button', class: 'wa-icon-btn', title: `Borrar etiqueta "${l.name}" de todos los chats`, 'aria-label': `Borrar etiqueta ${l.name}` }, svgIcon('trash', 15));
      del.addEventListener('click', async (ev) => {
        ev.preventDefault();
        if (!del.dataset.armed) { del.dataset.armed = '1'; del.classList.add('is-armed'); del.title = 'Pulsa otra vez para borrar'; return; }
        try { await deleteLabel(l.id); selected.delete(l.id); render(); } catch (err) { toastFn(err.message, true); }
      });
      return el('label', { class: 'waos-label-row' }, cb, labelChip(l), el('span', { class: 'waos-sub-meta', text: `${l.chats} chat${l.chats === 1 ? '' : 's'}` }), del);
    }));
  };
  render();

  const addBtn = btn('Crear', { icon: 'plus' });
  const add = async () => {
    const name = nameInput.value.trim();
    if (!name) return;
    try {
      const l = await saveLabel({ name, color: newColor });
      selected.add(l.id);
      nameInput.value = '';
      newColor = LABEL_SWATCHES[prod.labels.length % LABEL_SWATCHES.length];
      renderSwatches();
      render();
    } catch (err) { toastFn(err.message, true); }
  };
  addBtn.addEventListener('click', add);
  nameInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); add(); } });

  const cancelBtn = btn('Cancelar');
  cancelBtn.addEventListener('click', () => closeActiveModal());
  const okBtn = btn('Guardar', { cls: 'wa-btn-primary' });
  okBtn.addEventListener('click', async () => {
    okBtn.disabled = true;
    try { await setChatLabels(chatId, Array.from(selected)); closeActiveModal(); } catch (err) { okBtn.disabled = false; toastFn(err.message, true); }
  });

  openCustomModal({
    title: `Etiquetas · ${chatDisplayName(chatId)}`,
    body: el('div', { class: 'waos-form' },
      listEl,
      el('div', { class: 'waos-label-new' }, nameInput, addBtn),
      swatches,
      el('p', { class: 'waos-muted-note', text: 'Las etiquetas son privadas: solo existen en WAOS, el contacto no las ve.' })
    ),
    footer: [cancelBtn, okBtn]
  });
  if (!prod.loaded.labels) loadLabels().then(render).catch(() => {});
}

/* ==========================================================================
   Drawer card: Organizar (etiquetas, nota, recordatorio, programados, resumen)
   ========================================================================== */
export function buildOrganizeCard(chat) {
  const chatId = chat.chatId;
  const labelsEl = el('div', { class: 'waos-label-list' });
  const followEl = el('div', { class: 'waos-organize-line' });
  const schedEl = el('div', { class: 'waos-organize-line' });
  const noteArea = el('textarea', { class: 'waos-input waos-note-area', rows: '3', maxlength: '5000', placeholder: 'Nota privada sobre este contacto (solo la ves tú)…' });
  const noteMeta = el('div', { class: 'waos-sub-meta' });
  let noteLoaded = '';

  const renderLabels = () => {
    const ls = labelsForChat(chatId);
    const edit = el('button', { type: 'button', class: 'wa-btn-text', text: ls.length ? 'Editar' : 'Añadir etiqueta' });
    edit.addEventListener('click', () => openLabelsDialog(chatId));
    setChildren(labelsEl, ls.map((l) => labelChip(l)), edit);
  };
  const renderFollow = () => {
    const f = openFollowupForChat(chatId);
    const b = el('button', { type: 'button', class: 'wa-btn-text', text: f ? 'Cambiar' : 'Recordarme…' });
    b.addEventListener('click', () => openFollowupDialog(chatId));
    setChildren(followEl, svgIcon('bell', 16),
      el('span', { text: f ? `${f.status === 'due' ? 'Vencido' : 'Recordatorio'} ${formatWhen(f.dueTs)}${f.condition === 'no_reply' ? ' (si no contesta)' : ''}` : 'Sin recordatorio' }),
      b);
  };
  const renderSched = () => {
    const items = scheduledForChat(chatId);
    const b = el('button', { type: 'button', class: 'wa-btn-text', text: items.length ? 'Ver' : 'Programar…' });
    b.addEventListener('click', () => (items.length ? openScheduledListDialog(chatId) : openScheduleDialog(chatId)));
    setChildren(schedEl, svgIcon('schedule-send', 16),
      el('span', { text: items.length ? `${items.length} programado${items.length === 1 ? '' : 's'} · próximo ${formatWhen(items[0].sendAt)}` : 'Sin mensajes programados' }),
      b);
  };
  renderLabels();
  renderFollow();
  renderSched();

  fetchChatNote(chatId).then((n) => {
    noteLoaded = n ? n.note : '';
    if (document.activeElement !== noteArea) noteArea.value = noteLoaded;
    noteMeta.textContent = n ? `Guardada ${formatWhen(n.updatedTs)}` : '';
  }).catch(() => {});
  const saveNote = async () => {
    const v = noteArea.value.trim();
    if (v === noteLoaded) return;
    try {
      const n = await saveChatNote(chatId, v);
      noteLoaded = n.note;
      noteMeta.textContent = v ? 'Guardada' : 'Nota borrada';
    } catch (err) { toastFn(err.message, true); }
  };
  noteArea.addEventListener('blur', saveNote);

  const summaryBtn = btn('Resumir chat con IA', { icon: 'summary' });
  summaryBtn.addEventListener('click', () => openSummaryDialog(chatId));

  const card = el('div', { class: 'waos-card waos-organize' },
    el('span', { class: 'waos-card-label', text: 'Organizar' }),
    labelsEl,
    followEl,
    schedEl,
    noteArea,
    noteMeta,
    summaryBtn
  );
  const unsub = store.subscribe('prod', (_, d) => {
    if (!card.isConnected) { unsub(); return; }
    if (!d || d.kind === 'labels') renderLabels();
    if (!d || d.kind === 'followups') renderFollow();
    if (!d || d.kind === 'scheduled') renderSched();
  });
  return card;
}

/* ==========================================================================
   Franja bajo el encabezado del chat
   ========================================================================== */
let stripEl = null;

export function mountChatStrip(node) {
  stripEl = node;
  renderChatStrip();
}

export function renderChatStrip() {
  if (!stripEl || !stripEl.isConnected) return;
  const chatId = store.state.activeChatId;
  if (!chatId) { stripEl.hidden = true; stripEl.replaceChildren(); return; }
  const parts = [];
  const due = dueFollowupForChat(chatId);
  if (due) {
    const done = el('button', { type: 'button', class: 'wa-btn-text', text: 'Hecho' });
    done.addEventListener('click', () => updateFollowup(due.id, 'done').catch((e) => toastFn(e.message, true)));
    const snooze = el('button', { type: 'button', class: 'wa-btn-text', text: 'Mañana' });
    snooze.addEventListener('click', () => updateFollowup(due.id, 'snooze', atHour(1, 10)).then(() => toastFn('Pospuesto para mañana')).catch((e) => toastFn(e.message, true)));
    parts.push(el('div', { class: 'waos-strip-item is-alert' }, svgIcon('bell', 15),
      el('span', { text: due.condition === 'no_reply' ? 'Seguimiento: aún no contesta' : 'Recordatorio: escríbele' }),
      due.note ? el('span', { class: 'waos-sub-meta', text: `· ${due.note}` }) : null,
      done, snooze));
  } else {
    const f = openFollowupForChat(chatId);
    if (f) {
      const b = el('button', { type: 'button', class: 'waos-strip-item', title: 'Cambiar recordatorio' }, svgIcon('bell', 14), el('span', { text: formatWhen(f.dueTs) }));
      b.addEventListener('click', () => openFollowupDialog(chatId));
      parts.push(b);
    }
  }
  const sched = scheduledForChat(chatId);
  if (sched.length) {
    const bad = sched.some((s) => s.status === 'failed' || s.status === 'expired');
    const b = el('button', { type: 'button', class: bad ? 'waos-strip-item is-alert' : 'waos-strip-item', title: 'Ver mensajes programados' },
      svgIcon('schedule-send', 14),
      el('span', { text: bad ? 'Programado con error' : `${sched.length} programado${sched.length === 1 ? '' : 's'} · ${formatWhen(sched[0].sendAt)}` }));
    b.addEventListener('click', () => openScheduledListDialog(chatId));
    parts.push(b);
  }
  const ls = labelsForChat(chatId);
  if (ls.length) {
    const b = el('button', { type: 'button', class: 'waos-strip-item is-labels', title: 'Editar etiquetas' }, ls.map((l) => labelChip(l)));
    b.addEventListener('click', () => openLabelsDialog(chatId));
    parts.push(b);
  }
  stripEl.hidden = parts.length === 0;
  setChildren(stripEl, parts);
}

/* ==========================================================================
   Respuestas rápidas en el compositor ("/atajo")
   ========================================================================== */
function greeting(now = new Date()) {
  const h = now.getHours();
  return h < 12 ? 'Buenos días' : (h < 19 ? 'Buenas tardes' : 'Buenas noches');
}

export function expandQuickReply(body, chatId) {
  const name = firstName(chatId);
  return String(body || '')
    .replace(/\{nombre\}/gi, name)
    .replace(/\{saludo\}/gi, greeting())
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/ {2,}/g, ' ');
}

export function matchQuickReplies(query, items = prod.quickReplies) {
  const q = String(query || '').toLowerCase();
  const list = items.filter((r) => !q || r.shortcut.toLowerCase().includes(q) || r.body.toLowerCase().includes(q));
  list.sort((a, b) => (Number(b.shortcut.toLowerCase().startsWith(q)) - Number(a.shortcut.toLowerCase().startsWith(q))) || (b.uses - a.uses));
  return list.slice(0, 8);
}

/**
 * Wires "/" quick replies into the composer. The composer re-creates its textarea on every bar
 * render, so popup + keyboard state live on `host` (created once) and each new textarea is
 * re-bound. Keydown is captured on `host` so Enter picks a reply instead of sending.
 */
export function attachQuickReplies(textarea, host, { setText } = {}) {
  if (!textarea || !host) return;
  if (!host._qr) {
    const st = { pop: el('div', { class: 'waos-qr-pop', role: 'listbox', 'aria-label': 'Respuestas rápidas', hidden: true }), matches: [], idx: 0, textarea: null, setText: null };
    host._qr = st;
    host.appendChild(st.pop);
    host.addEventListener('keydown', (ev) => {
      if (st.pop.hidden || ev.target !== st.textarea) return;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); qrClose(st); return; }
      if (!st.matches.length) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        ev.stopPropagation();
        st.idx = (st.idx + (ev.key === 'ArrowDown' ? 1 : st.matches.length - 1)) % st.matches.length;
        qrRender(st);
      } else if ((ev.key === 'Enter' && !ev.shiftKey) || ev.key === 'Tab') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        qrPick(st, st.matches[st.idx]);
      }
    }, true);
  }
  const st = host._qr;
  st.textarea = textarea;
  st.setText = setText || null;
  if (textarea.dataset.quickReplies) return;
  textarea.dataset.quickReplies = '1';
  textarea.addEventListener('input', () => {
    if (st.textarea !== textarea) return;
    const m = /^\/([^\s/]*)$/.exec(textarea.value);
    if (!m) { qrClose(st); return; }
    st.matches = matchQuickReplies(m[1]);
    st.idx = 0;
    st.pop.hidden = false;
    qrRender(st);
  });
  textarea.addEventListener('blur', () => setTimeout(() => qrClose(st), 150));
}

function qrClose(st) {
  st.pop.hidden = true;
  st.matches = [];
}

function qrPick(st, r) {
  if (!r) return;
  const text = expandQuickReply(r.body, store.state.activeChatId);
  if (typeof st.setText === 'function') st.setText(text);
  else if (st.textarea) {
    st.textarea.value = text;
    st.textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
  markQuickReplyUsed(r.id);
  qrClose(st);
  if (st.textarea) st.textarea.focus();
}

function qrRender(st) {
  if (!st.matches.length) {
    const manage = el('button', { type: 'button', class: 'waos-qr-item is-manage', text: prod.quickReplies.length ? 'Sin coincidencias · Gestionar respuestas rápidas' : 'Aún no hay respuestas rápidas · Crear la primera' });
    manage.addEventListener('mousedown', (ev) => { ev.preventDefault(); qrClose(st); openQuickRepliesManager(); });
    setChildren(st.pop, manage);
    return;
  }
  setChildren(st.pop, st.matches.map((r, i) => {
    const item = el('button', { type: 'button', class: i === st.idx ? 'waos-qr-item is-active' : 'waos-qr-item', role: 'option', 'aria-selected': i === st.idx ? 'true' : 'false' },
      el('span', { class: 'waos-qr-key', text: `/${r.shortcut}` }),
      el('span', { class: 'waos-qr-body', text: r.body }));
    item.addEventListener('mousedown', (ev) => { ev.preventDefault(); qrPick(st, r); });
    return item;
  }), (() => {
    const manage = el('button', { type: 'button', class: 'waos-qr-item is-manage', text: 'Gestionar respuestas rápidas…' });
    manage.addEventListener('mousedown', (ev) => { ev.preventDefault(); qrClose(st); openQuickRepliesManager(); });
    return manage;
  })());
}

export function openQuickRepliesManager() {
  const listEl = el('div', { class: 'waos-qr-manage' });
  let editingId = null;
  const keyInput = el('input', { type: 'text', class: 'waos-input', maxlength: '32', placeholder: 'atajo (ej. gracias)' });
  const bodyInput = el('textarea', { class: 'waos-input', rows: '3', maxlength: '4000', placeholder: 'Texto. Variables: {nombre}, {saludo}' });
  const saveBtn = btn('Añadir', { cls: 'wa-btn-primary', icon: 'plus' });
  const resetForm = () => { editingId = null; keyInput.value = ''; bodyInput.value = ''; saveBtn.querySelector('span').textContent = 'Añadir'; };
  const render = () => {
    if (!prod.quickReplies.length) {
      setChildren(listEl, el('div', { class: 'waos-muted-note', text: 'Aún no hay respuestas rápidas. Escribe "/" en el chat para usarlas.' }));
      return;
    }
    setChildren(listEl, prod.quickReplies.map((r) => {
      const edit = el('button', { type: 'button', class: 'wa-btn-text', text: 'Editar' });
      edit.addEventListener('click', () => { editingId = r.id; keyInput.value = r.shortcut; bodyInput.value = r.body; saveBtn.querySelector('span').textContent = 'Guardar'; keyInput.focus(); });
      const del = el('button', { type: 'button', class: 'wa-btn-text is-danger', text: 'Borrar' });
      del.addEventListener('click', async () => {
        if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = '¿Seguro?'; return; }
        try { await deleteQuickReply(r.id); render(); } catch (err) { toastFn(err.message, true); }
      });
      return el('div', { class: 'waos-qr-row' },
        el('span', { class: 'waos-qr-key', text: `/${r.shortcut}` }),
        el('span', { class: 'waos-qr-body', text: r.body }),
        el('span', { class: 'waos-sub-meta', text: r.uses ? `${r.uses} usos` : '' }),
        edit, del);
    }));
  };
  saveBtn.addEventListener('click', async () => {
    try {
      await saveQuickReply({ id: editingId, shortcut: keyInput.value, body: bodyInput.value });
      resetForm();
      render();
    } catch (err) { toastFn(err.message, true); }
  });
  render();
  const unsub = store.subscribe('prod', (_, d) => { if (d && d.kind === 'quick') render(); });
  const closeBtn = btn('Cerrar');
  closeBtn.addEventListener('click', () => closeActiveModal());
  openCustomModal({
    title: 'Respuestas rápidas',
    wide: true,
    body: el('div', { class: 'waos-form' }, listEl, el('div', { class: 'waos-qr-form' }, keyInput, bodyInput, saveBtn)),
    footer: [closeBtn],
    onClose: unsub
  });
}

/* ==========================================================================
   Búsqueda global (sección "Mensajes" en la lista de chats)
   ========================================================================== */
const SEARCH_TYPES = [
  ['', 'Todo'], ['text', 'Texto'], ['media', 'Fotos y videos'], ['document', 'Documentos'], ['link', 'Enlaces'], ['audio', 'Audios']
];
const SEARCH_FROM = [['', 'Cualquiera'], ['me', 'Yo'], ['them', 'Ellos']];
const SEARCH_RANGE = [['', 'Siempre'], ['7', '7 días'], ['30', '30 días'], ['365', '1 año']];
const searchState = { type: '', from: '', range: '', q: '', seq: 0 };

function highlight(text, q) {
  const s = String(text || '');
  const words = String(q || '').trim().split(/\s+/).filter((w) => w.length >= 2).map((w) => w.toLowerCase());
  if (!words.length) return [document.createTextNode(s)];
  const lower = s.toLowerCase();
  let first = -1;
  for (const w of words) { const i = lower.indexOf(w); if (i !== -1 && (first === -1 || i < first)) first = i; }
  const start = first > 40 ? first - 30 : 0;
  const slice = (start ? '…' : '') + s.slice(start, start + 160);
  const out = [];
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig');
  let last = 0;
  slice.replace(re, (m, _g, off) => {
    if (off > last) out.push(document.createTextNode(slice.slice(last, off)));
    out.push(el('mark', { text: m }));
    last = off + m.length;
    return m;
  });
  if (last < slice.length) out.push(document.createTextNode(slice.slice(last)));
  return out;
}

const TYPE_LABEL = { image: 'Foto', video: 'Video', document: 'Documento', ptt: 'Audio', audio: 'Audio', sticker: 'Sticker' };

async function openSearchHit(hit) {
  openChatFn(hit.chatId);
  await new Promise((r) => setTimeout(r, 60));
  if (jumpToMessage({ hex: hit.hexId, bodySnippet: hit.body })) return;
  await fetchChatHistory(hit.chatId, { around: hit.hexId, limit: 60 }).catch(() => {});
  if (!jumpToMessage({ hex: hit.hexId, bodySnippet: hit.body })) toastFn('Abrí el chat, pero ese mensaje ya no está cargado', true);
}

export function createGlobalSearchNode() {
  const node = el('div', { class: 'waos-gsearch' });
  const filtersEl = el('div', { class: 'waos-gsearch-filters' });
  const metaEl = el('div', { class: 'wa-section-title', text: 'Mensajes' });
  const resultsEl = el('div', { class: 'waos-gsearch-results' });
  node.append(metaEl, filtersEl, resultsEl);
  node._refs = { filtersEl, metaEl, resultsEl, timer: null };
  renderSearchFilters(node);
  return node;
}

function renderSearchFilters(node) {
  const { filtersEl } = node._refs;
  const group = (defs, key) => el('div', { class: 'waos-chip-row' }, defs.map(([v, label]) => {
    const b = el('button', { type: 'button', class: searchState[key] === v ? 'wa-chip is-active' : 'wa-chip', text: label });
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      searchState[key] = v;
      renderSearchFilters(node);
      runGlobalSearch(node, true);
    });
    return b;
  }));
  setChildren(filtersEl, group(SEARCH_TYPES, 'type'), group(SEARCH_FROM, 'from'), group(SEARCH_RANGE, 'range'));
}

export function updateGlobalSearchNode(node, q) {
  if (!node || !node._refs) return;
  if (q === searchState.q && node._refs.ran) return;
  searchState.q = q;
  clearTimeout(node._refs.timer);
  node._refs.timer = setTimeout(() => runGlobalSearch(node), 300);
}

async function runGlobalSearch(node, immediate = false) {
  const { metaEl, resultsEl } = node._refs;
  node._refs.ran = true;
  const q = searchState.q.trim();
  const seq = ++searchState.seq;
  if (q.length < 2 && !searchState.type) { metaEl.textContent = 'Mensajes'; resultsEl.replaceChildren(); return; }
  if (!immediate) metaEl.textContent = 'Mensajes · buscando…';
  try {
    const since = searchState.range ? Date.now() - Number(searchState.range) * DAY : null;
    const items = await searchGlobal({ q, type: searchState.type, from: searchState.from, since, limit: 60 });
    if (seq !== searchState.seq || !node.isConnected) return;
    metaEl.textContent = `Mensajes · ${items.length}${items.length >= 60 ? '+' : ''}`;
    if (!items.length) {
      setChildren(resultsEl, el('div', { class: 'waos-muted-note', text: 'Ningún mensaje coincide.' }));
      return;
    }
    setChildren(resultsEl, items.map((h) => {
      const row = el('button', { type: 'button', class: 'waos-gsearch-hit' },
        el('div', { class: 'waos-gsearch-top' },
          el('span', { class: 'waos-gsearch-chat', text: h.chatName }),
          el('span', { class: 'waos-sub-meta', text: formatWhen(h.ts) })),
        el('div', { class: 'waos-gsearch-text' },
          h.fromMe ? el('span', { class: 'waos-sub-meta', text: 'Tú: ' }) : (h.isGroup && h.senderName ? el('span', { class: 'waos-sub-meta', text: `${h.senderName}: ` }) : null),
          TYPE_LABEL[h.type] ? el('span', { class: 'waos-pill', text: TYPE_LABEL[h.type] }) : null,
          ...highlight(/^[A-Za-z0-9+/=]{120,}$/.test(h.body) ? '' : h.body, q)));
      row.addEventListener('click', (ev) => { ev.stopPropagation(); openSearchHit(h); });
      return row;
    }));
  } catch (err) {
    if (seq === searchState.seq) metaEl.textContent = `Mensajes · error: ${err.message}`;
  }
}
