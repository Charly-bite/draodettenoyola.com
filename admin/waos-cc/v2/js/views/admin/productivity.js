/**
 * admin/productivity.js — "Productividad y alertas" module of the Control Center.
 *
 * - Alertas al teléfono (ntfy): on/off, server/topic, privacy (names), per-event toggles, test, history
 * - Mensajes programados and seguimientos abiertos across all chats
 * - Respuestas rápidas and etiquetas management
 * - Modelo por defecto para sugerencias/resúmenes (same setting as Benchmarks → "Usar para sugerencias")
 */

import { fetchLlmModels } from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';
import { store } from '../../store.js';
import {
  deleteLabel,
  fetchNotifySettings,
  fetchSuggestionsModel,
  loadFollowups,
  loadLabels,
  loadScheduled,
  prod,
  saveLabel,
  saveNotifySettings,
  saveSuggestionsModel,
  testNotify,
  updateFollowup,
  updateScheduled
} from '../../productivity.js';
import { formatWhen, labelChip, openQuickRepliesManager, openScheduleDialog } from '../productivity-ui.js';

let rootEl = null;
let toast = () => {};
let openChat = () => {};
let unsub = null;
const slots = {};
const EVENT_LABELS = {
  whatsapp: 'WhatsApp desconectado o pide QR',
  followups: 'Seguimientos vencidos',
  scheduled: 'Mensajes programados que fallan o vencen',
  lab: 'Cambios de comportamiento (Telemetry Lab)'
};

function card(title, ...children) {
  return el('section', { class: 'adm-card' }, el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: title })), ...children);
}

/* ------------------------------------------------------------------ ntfy */
async function renderNotify() {
  let data;
  try { data = await fetchNotifySettings(); } catch (err) {
    setChildren(slots.notify, el('p', { class: 'waos-muted-note', text: `No se pudo cargar: ${err.message}` }));
    return;
  }
  if (!rootEl) return;
  const cfg = data.config;
  const enabled = el('input', { type: 'checkbox', checked: cfg.enabled });
  const names = el('input', { type: 'checkbox', checked: cfg.includeNames });
  const server = el('input', { type: 'url', class: 'waos-input', value: cfg.server });
  const topic = el('input', { type: 'text', class: 'waos-input', value: cfg.topic, maxlength: '64' });
  const click = el('input', { type: 'url', class: 'waos-input', value: cfg.clickUrl || '', placeholder: 'Opcional: URL de WAOS al tocar la alerta' });
  const evBoxes = Object.keys(EVENT_LABELS).map((k) => [k, el('input', { type: 'checkbox', checked: cfg.events[k] !== false })]);
  const save = el('button', { type: 'button', class: 'wa-btn-primary', text: 'Guardar' });
  const test = el('button', { type: 'button', class: 'wa-btn-secondary' }, svgIcon('bell', 15), el('span', { text: 'Enviar prueba' }));
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await saveNotifySettings({
        enabled: enabled.checked,
        includeNames: names.checked,
        server: server.value.trim(),
        topic: topic.value.trim(),
        clickUrl: click.value.trim(),
        events: Object.fromEntries(evBoxes.map(([k, b]) => [k, b.checked]))
      });
      toast('Alertas guardadas');
      renderNotify();
    } catch (err) { toast(err.message, true); }
    save.disabled = false;
  });
  test.addEventListener('click', async () => {
    test.disabled = true;
    try {
      const r = await testNotify();
      toast(r.ok ? 'Alerta de prueba enviada: revisa tu teléfono' : `No se envió: ${r.entry?.error || 'error'}`, !r.ok);
    } catch (err) { toast(err.message, true); }
    test.disabled = false;
    renderNotify();
  });
  const hist = (data.history || []).slice(0, 12);
  setChildren(slots.notify,
    el('label', { class: 'waos-check-row' }, enabled, el('span', { text: 'Enviar alertas a mi teléfono (app ntfy)' })),
    el('div', { class: 'waos-form-grid' },
      el('label', null, el('span', { class: 'waos-sub-meta', text: 'Servidor' }), server),
      el('label', null, el('span', { class: 'waos-sub-meta', text: 'Tema (topic)' }), topic),
      el('label', null, el('span', { class: 'waos-sub-meta', text: 'Al tocar, abrir' }), click)
    ),
    el('div', { class: 'waos-check-list' }, evBoxes.map(([k, b]) => el('label', { class: 'waos-check-row' }, b, el('span', { text: EVENT_LABELS[k] })))),
    el('label', { class: 'waos-check-row' }, names, el('span', { text: 'Incluir nombres de contactos y notas en las alertas' })),
    el('p', { class: 'waos-muted-note', text: 'Por defecto usa el mismo tema que Merlin. En ntfy.sh cualquiera que conozca el nombre del tema puede leer las alertas; por eso los nombres van ocultos salvo que actives la casilla.' }),
    el('div', { class: 'adm-toolbar' }, test, el('span', { class: 'adm-toolbar-spacer' }), save),
    hist.length
      ? el('div', { class: 'waos-notify-hist' },
          el('div', { class: 'waos-sub-meta', text: 'Últimas alertas' }),
          hist.map((h) => el('div', { class: 'waos-notify-row' },
            el('span', { class: h.sent ? 'adm-pill is-ok' : 'adm-pill is-warn', text: h.sent ? 'enviada' : (h.error || 'no enviada') }),
            el('span', { text: h.title || '' }),
            el('span', { class: 'waos-sub-meta', text: formatWhen(h.ts) }))))
      : el('p', { class: 'waos-muted-note', text: 'Aún no se ha enviado ninguna alerta desde el último reinicio.' })
  );
}

/* --------------------------------------------------------- scheduled list */
const SCHED_STATUS = { pending: 'Pendiente', sending: 'Enviando…', failed: 'Falló', expired: 'Vencido' };

function renderScheduled() {
  if (!slots.scheduled) return;
  const items = prod.scheduled;
  if (!items.length) {
    setChildren(slots.scheduled, el('p', { class: 'waos-muted-note', text: 'No hay mensajes programados. Prográmalos desde el menú ⋯ de un chat.' }));
    return;
  }
  setChildren(slots.scheduled, items.map((it) => {
    const actions = [];
    if (['pending', 'failed', 'expired'].includes(it.status)) {
      const edit = el('button', { type: 'button', class: 'wa-btn-text', text: 'Editar' });
      edit.addEventListener('click', () => openScheduleDialog(it.chatId, { item: it }));
      const cancel = el('button', { type: 'button', class: 'wa-btn-text is-danger', text: 'Cancelar' });
      cancel.addEventListener('click', () => updateScheduled(it.id, { action: 'cancel' }).catch((e) => toast(e.message, true)));
      actions.push(edit, cancel);
    }
    const open = el('button', { type: 'button', class: 'wa-btn-text', text: 'Abrir chat' });
    open.addEventListener('click', () => openChat(it.chatId));
    return el('div', { class: 'waos-sched-item', dataset: { status: it.status } },
      el('div', { class: 'waos-sched-meta' },
        el('span', { class: 'waos-sched-when', text: formatWhen(it.sendAt) }),
        el('strong', { text: it.chatName || it.chatId.split('@')[0] }),
        el('span', { class: 'waos-pill', dataset: { status: it.status }, text: SCHED_STATUS[it.status] || it.status }),
        it.mode === 'smart' ? el('span', { class: 'waos-pill', title: it.reason || '', text: 'Hora inteligente' }) : null),
      el('div', { class: 'waos-sched-body', text: it.body }),
      it.lastError && it.status !== 'pending' ? el('div', { class: 'waos-muted-note', text: it.lastError }) : null,
      el('div', { class: 'waos-sched-actions' }, open, ...actions));
  }));
}

/* ------------------------------------------------------------- follow-ups */
function renderFollowups() {
  if (!slots.followups) return;
  const items = prod.followups;
  if (!items.length) {
    setChildren(slots.followups, el('p', { class: 'waos-muted-note', text: 'No hay recordatorios abiertos. Créalos con "Recordarme…" en un chat.' }));
    return;
  }
  setChildren(slots.followups, items.map((f) => {
    const open = el('button', { type: 'button', class: 'wa-btn-text', text: 'Abrir chat' });
    open.addEventListener('click', () => openChat(f.chatId));
    const done = el('button', { type: 'button', class: 'wa-btn-text', text: 'Hecho' });
    done.addEventListener('click', () => updateFollowup(f.id, 'done').catch((e) => toast(e.message, true)));
    const cancel = el('button', { type: 'button', class: 'wa-btn-text is-danger', text: 'Quitar' });
    cancel.addEventListener('click', () => updateFollowup(f.id, 'cancel').catch((e) => toast(e.message, true)));
    const chat = store.state.chats.get(f.chatId);
    return el('div', { class: f.status === 'due' ? 'waos-sched-item is-due' : 'waos-sched-item' },
      el('div', { class: 'waos-sched-meta' },
        svgIcon('bell', 15),
        el('span', { class: 'waos-sched-when', text: formatWhen(f.dueTs) }),
        el('strong', { text: (chat && chat.name) || f.chatName || f.chatId.split('@')[0] }),
        el('span', { class: 'waos-pill', text: f.status === 'due' ? 'Vencido' : (f.condition === 'no_reply' ? 'Si no contesta' : 'Siempre') })),
      f.note ? el('div', { class: 'waos-sched-body', text: f.note }) : null,
      el('div', { class: 'waos-sched-actions' }, open, done, cancel));
  }));
}

/* ----------------------------------------------------------------- labels */
function renderLabels() {
  if (!slots.labels) return;
  const name = el('input', { type: 'text', class: 'waos-input', maxlength: '40', placeholder: 'Nueva etiqueta' });
  const add = el('button', { type: 'button', class: 'wa-btn-secondary' }, svgIcon('plus', 15), el('span', { text: 'Crear' }));
  const create = async () => {
    if (!name.value.trim()) return;
    try { await saveLabel({ name: name.value.trim() }); } catch (err) { toast(err.message, true); }
  };
  add.addEventListener('click', create);
  name.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') create(); });
  setChildren(slots.labels,
    prod.labels.length
      ? el('div', { class: 'waos-label-pick' }, prod.labels.map((l) => {
          const del = el('button', { type: 'button', class: 'wa-btn-text is-danger', text: 'Borrar' });
          del.addEventListener('click', async () => {
            if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = `¿Quitar de ${l.chats} chats?`; return; }
            try { await deleteLabel(l.id); } catch (err) { toast(err.message, true); }
          });
          return el('div', { class: 'waos-label-row' }, labelChip(l), el('span', { class: 'waos-sub-meta', text: `${l.chats} chat${l.chats === 1 ? '' : 's'}` }), del);
        }))
      : el('p', { class: 'waos-muted-note', text: 'Sin etiquetas todavía.' }),
    el('div', { class: 'waos-label-new' }, name, add),
    el('p', { class: 'waos-muted-note', text: 'Asigna etiquetas desde el menú de cada chat; aparecen como filtros arriba de la lista de chats.' })
  );
}

/* ---------------------------------------------------------- default model */
async function renderModel() {
  const [current, models] = await Promise.all([
    fetchSuggestionsModel().catch(() => 'auto'),
    fetchLlmModels().then(() => store.state.llmModels || []).catch(() => store.state.llmModels || [])
  ]);
  if (!rootEl) return;
  const sel = el('select', { class: 'adm-select', 'aria-label': 'Modelo por defecto' },
    el('option', { value: 'auto', text: 'Automático (cadena de respaldo)' }),
    models.map((m) => el('option', { value: m.key, text: `${m.name || m.key}${m.type === 'local' ? ' · local' : ''}` })));
  sel.value = models.some((m) => m.key === current) ? current : 'auto';
  sel.addEventListener('change', async () => {
    try { await saveSuggestionsModel(sel.value); toast('Modelo por defecto guardado'); } catch (err) { toast(err.message, true); }
  });
  setChildren(slots.model, sel,
    el('p', { class: 'waos-muted-note', text: 'Se usa para las sugerencias del Co-Pilot cuando el selector está en "Auto" y para "Resumir chat". También puedes elegirlo desde Benchmarks con "Usar para sugerencias".' }));
}

export function mountProductivityView(container, { onToast, onOpenChat } = {}) {
  unmountProductivityView();
  if (!container) return;
  rootEl = container;
  toast = typeof onToast === 'function' ? onToast : () => {};
  openChat = typeof onOpenChat === 'function' ? onOpenChat : () => {};
  slots.notify = el('div', { class: 'waos-form' }, el('p', { class: 'waos-muted-note', text: 'Cargando…' }));
  slots.scheduled = el('div', { class: 'waos-sched-list' });
  slots.followups = el('div', { class: 'waos-sched-list' });
  slots.labels = el('div', { class: 'waos-form' });
  slots.model = el('div', { class: 'waos-form' });
  const qrBtn = el('button', { type: 'button', class: 'wa-btn-secondary' }, svgIcon('bolt', 15), el('span', { text: 'Gestionar respuestas rápidas' }));
  qrBtn.addEventListener('click', () => openQuickRepliesManager());
  setChildren(container,
    el('header', { class: 'adm-header' },
      el('span', { class: 'adm-header-icon' }, svgIcon('bell', 20)),
      el('h2', { class: 'adm-title', text: 'Productividad y alertas' })),
    el('div', { class: 'adm-body' },
      card('Alertas al teléfono (ntfy)', slots.notify),
      el('div', { class: 'adm-grid adm-grid--2' },
        card('Mensajes programados', slots.scheduled),
        card('Recordatorios de seguimiento', slots.followups)),
      el('div', { class: 'adm-grid adm-grid--2' },
        card('Etiquetas', slots.labels),
        card('Respuestas rápidas', el('p', { class: 'waos-muted-note', text: 'Escribe "/" al inicio del mensaje en cualquier chat para insertarlas. Variables: {nombre}, {saludo}.' }), qrBtn)),
      card('Modelo para sugerencias y resúmenes', slots.model))
  );
  unsub = store.subscribe('prod', (_, d) => {
    if (!rootEl) return;
    if (!d || d.kind === 'scheduled') renderScheduled();
    if (!d || d.kind === 'followups') renderFollowups();
    if (!d || d.kind === 'labels') renderLabels();
  });
  renderNotify();
  renderModel();
  renderScheduled();
  renderFollowups();
  renderLabels();
  Promise.allSettled([loadScheduled(), loadFollowups(), loadLabels()]);
}

export function unmountProductivityView() {
  if (unsub) { unsub(); unsub = null; }
  if (rootEl) rootEl.replaceChildren();
  rootEl = null;
  for (const k of Object.keys(slots)) delete slots[k];
}
