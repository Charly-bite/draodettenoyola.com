/**
 * views/drawer.js — Collapsible Right WAOS Drawer (WDS 2026: WAOS IA · Buscar · Contacto).
 *
 * - Y3: Signature-skip prevents focus loss in hint textarea, selects, and search input!
 * - Y3: Personality keys aligned 1:1 with gateway & APK (auto, default, professional, casual, sarcastic, romantic, cleo_odette).
 * - WP-3: Integrates GET /api/chat/:chatId/control & GET /api/llm/models.
 * - 100% v1 Co-Pilot parity: Manual / Co-Pilot / Worker owner control, Circuit Breaker banner,
 *   `Tono: Auto` selector, `ES / EN` toggle, model picker, custom hint, `Regenerar`, and suggestion
 *   cards with matched [STICKER:tag] preview + `Solo Sticker` / `Edit` / `Send + Sticker`.
 * - Contacto tab: Pin / Mute / Favorite / Archive switches, group participants (fetchGroupInfo),
 *   3-tab Multimedia / Enlaces / Docs browser (fetchChatMedia + loaded-message links) and
 *   Mensajes destacados (fetchStarredMessages).
 */

import {
  fetchAiSuggestions,
  fetchChatControl,
  fetchChatHistory,
  fetchChatMedia,
  fetchGroupInfo,
  fetchLinkPreview,
  fetchLlmModels,
  fetchStarredMessages,
  fetchStickerManifest,
  sendTextMessage,
  setChatControl,
  setChatLanguage,
  setContactPersonality,
  setIaMode,
  setMasterAutoReply,
  starMessage,
  syncChatStateFlag
} from '../api.js';
import {
  createAvatarNode,
  el,
  extractFirstUrl,
  formatChatListTime,
  formatTime,
  normalizeSearchStr,
  setChildren,
  svgIcon
} from '../dom.js';
import { store } from '../store.js';
import { fileExtOf, filePreviewKind, openConfirmDialog, openFilePreview } from './modals.js';
import { attachHoverCard } from './hovercard.js';
import { getActiveChatMediaItems, jumpToMessage } from './chat.js';
import { handleSendStickerFile, insertTextIntoComposer } from './composer.js';
import { openLightbox } from './lightbox.js';
import { renderInlineSearchPanel } from './search.js';
import { buildOrganizeCard } from './productivity-ui.js';

// Y3: Exact gateway & APK personality keys (src/autoReply/personality.js)
const PERSONALITY_OPTIONS = [
  { value: 'auto', label: 'Auto (según contexto)' },
  { value: 'default', label: 'Natural / Carlos (Work & Uni)' },
  { value: 'professional', label: 'Profesional / Ejecutivo' },
  { value: 'casual', label: 'Casual / Uni & Compas' },
  { value: 'sarcastic', label: 'Sarcástico / Ingenioso' },
  { value: 'romantic', label: 'Romántico / Cariñoso' },
  { value: 'cleo_odette', label: 'Cleo (Asistente Ejecutiva)' }
];
const PERSONALITY_KEYS = new Set(PERSONALITY_OPTIONS.map((o) => o.value));

const PARTICIPANTS_PREVIEW = 12;

let shellEl = null;
let drawerEl = null;
let lastDrawerSig = '';
let customHint = '';
let aiGlobalsOpen = false;
let toastFn = () => {};
let openChatFn = null;

/** Async Contacto-tab state (per active chat) */
const info = {
  chatId: null,
  mediaTab: 'media', // 'media' | 'links' | 'docs'
  media: { status: 'idle', items: [], error: '' },
  docs: { status: 'idle', items: [], error: '' },
  starred: { status: 'idle', items: [], error: '' },
  group: { status: 'idle', error: '' },
  showAllParticipants: false,
  version: 0
};

export function initDrawer({ onToast, onOpenChat } = {}) {
  shellEl = document.getElementById('app');
  drawerEl = document.getElementById('waDrawer');
  if (onToast) toastFn = onToast;
  if (onOpenChat) openChatFn = onOpenChat;

  store.subscribe('drawer', () => renderDrawer(false));
  store.subscribe('activeChat', () => {
    lastDrawerSig = '';
    renderDrawer(true);
  });
  store.subscribe('gateway', () => {
    if (store.state.drawerOpen && store.state.drawerTab === 'ai') renderDrawer(false);
  });
  // Chat-level changes (owner, breaker, personality, favorite, pin…) re-sign the drawer
  store.subscribe('chats', (_, detail) => {
    if (!store.state.drawerOpen) return;
    if (detail?.chatId && detail.chatId !== store.state.activeChatId) return;
    renderDrawer(false);
  });
  store.subscribe('groupInfo', (_, detail) => {
    if (!store.state.drawerOpen || store.state.drawerTab !== 'info') return;
    if (detail?.chatId && detail.chatId !== store.state.activeChatId) return;
    info.version++;
    renderDrawer(false);
  });
}

function resolveStickerFromTag(tag) {
  if (!tag || !Array.isArray(store.state.stickers) || store.state.stickers.length === 0) return null;
  const tokens = normalizeSearchStr(tag).split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const s of store.state.stickers) {
    const hay = normalizeSearchStr(`${s.file || ''} ${s.label || ''} ${s.tags || ''}`);
    let score = 0;
    for (const tok of tokens) if (hay.includes(tok)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return bestScore > 0 ? best : null;
}

function openChat(chatId) {
  if (!chatId) return;
  if (openChatFn) openChatFn(chatId);
  else store.setActiveChat(chatId);
}

export function renderDrawer(force = false) {
  if (!drawerEl || !shellEl) return;
  const open = Boolean(store.state.drawerOpen && store.state.activeChatId);
  shellEl.dataset.drawerOpen = open ? 'true' : 'false';
  drawerEl.hidden = !open;
  if (!open) {
    if (lastDrawerSig) {
      drawerEl.replaceChildren();
      lastDrawerSig = '';
    }
    return;
  }

  const chatId = store.state.activeChatId;
  const chat = store.state.chats.get(chatId);
  if (!chat) return;

  const tab = store.state.drawerTab || 'ai';
  const gw = store.state.gateway;
  const sugg = store.state.aiSuggestions;
  const suggSig = sugg.chatId === chatId
    ? `${sugg.loading ? 1 : 0}|${sugg.items.length}|${sugg.provider}|${sugg.error}`
    : 'none';
  const isMuted = Boolean(chat.mutedUntil && chat.mutedUntil > Date.now());

  if (tab === 'info' && info.chatId !== chatId) resetInfoState(chatId);

  // Y3: Signature-skip prevents rebuilding focused inputs/selects/search on unrelated events!
  const sig = tab === 'search'
    ? `search|${chatId}`
    : tab === 'info'
      ? [
          'info', chatId, chat.name, chat.pinned ? 1 : 0, isMuted ? 1 : 0, chat.archived ? 1 : 0,
          chat.isFavorite ? 1 : 0, chat.isBlocked ? 1 : 0, chat.avatarUrl || '', info.mediaTab, info.version,
          info.showAllParticipants ? 1 : 0
        ].join('|')
      : [
          'ai',
          chatId,
          chat.aiOwner,
          chat.workerName || '',
          chat.breaker ? 1 : 0,
          chat.breakerReason || '',
          chat.isBlocked ? 1 : 0,
          chat.personality || 'auto',
          chat.language || store.state.globalLanguage || 'es',
          gw.autoReplyEnabled ? 1 : 0,
          gw.iaMode || 'passive',
          store.state.llmModels.length,
          store.state.selectedModel,
          store.state.stickers.length,
          suggSig
        ].join('|');

  if (!force && sig === lastDrawerSig) return;
  const sameTabAndChat = Boolean(lastDrawerSig) && lastDrawerSig.startsWith(`${tab}|${chatId}`);
  lastDrawerSig = sig;

  if (tab === 'ai' && !sameTabAndChat) {
    fetchChatControl(chatId).catch(() => {});
    fetchLlmModels().then(() => renderDrawer(false)).catch(() => {});
    fetchStickerManifest().then(() => renderDrawer(false)).catch(() => {});
  }
  if (tab === 'info') kickInfoLoads(chat);

  const prevBody = drawerEl.querySelector('.waos-drawer-body');
  const prevScroll = sameTabAndChat && prevBody ? prevBody.scrollTop : 0;

  const header = el('div', { class: 'waos-drawer-header' },
    el('button', {
      type: 'button',
      class: 'wa-icon-btn wa-icon-btn--sm',
      dataset: { action: 'close-drawer' },
      'aria-label': 'Cerrar panel'
    }, svgIcon('close', 18)),
    el('span', {
      class: 'waos-drawer-title',
      text: tab === 'search'
        ? 'Buscar mensajes'
        : tab === 'info'
          ? (chat.isGroup ? 'Info. del grupo' : 'Info. del contacto')
          : 'Control WAOS IA'
    })
  );

  const tabs = el('div', { class: 'waos-drawer-tabs', role: 'tablist' },
    ['ai', 'search', 'info'].map((id) => {
      const labels = { ai: 'WAOS IA', search: 'Buscar', info: chat.isGroup ? 'Grupo' : 'Contacto' };
      return el('button', {
        type: 'button',
        role: 'tab',
        class: tab === id ? 'waos-drawer-tab is-active' : 'waos-drawer-tab',
        dataset: { action: 'open-drawer-tab', tab: id },
        'aria-selected': tab === id ? 'true' : 'false',
        text: labels[id]
      });
    })
  );

  const body = el('div', { class: 'waos-drawer-body' });

  if (tab === 'search') {
    renderInlineSearchPanel(body, chatId);
  } else if (tab === 'info') {
    renderContactInfoTab(body, chat);
  } else {
    renderWaosAiTab(body, chat);
  }

  setChildren(drawerEl, header, tabs, body);
  if (prevScroll) body.scrollTop = prevScroll;
}

/* ==========================================================================
   WAOS IA tab — Control plane + Co-Pilot (v1 parity)
   ========================================================================== */
/* ==========================================================================
   WAOS IA tab — Estado del chat · ¿Quién responde? · Perfil · Sugerencias · Ajustes globales
   Per-chat controls first; global engine switches live in a collapsed section and always confirm.
   ========================================================================== */
const OWNER_OPTIONS = [
  { mode: 'manual', label: 'Tú', hint: 'Solo tú respondes. La IA no contesta en este chat (puedes pedir sugerencias abajo).' },
  { mode: 'engine', label: 'IA automática', hint: 'La IA de WAOS contesta sola en este chat con el tono e idioma del perfil.' },
  { mode: 'worker', label: 'Worker', hint: 'Un worker de home atiende este chat; WAOS no responde por su cuenta.' }
];

function personalityLabel(key) {
  const opt = PERSONALITY_OPTIONS.find((o) => o.value === key) || PERSONALITY_OPTIONS[0];
  return opt.value === 'auto' ? 'Tono automático' : `Tono ${opt.label.split('/')[0].trim()}`;
}

/** Effective behaviour of this chat, combining the per-chat owner with the global engine state. */
function describeChatAiStatus(chat, gw) {
  const lang = (chat.language || store.state.globalLanguage || 'es') === 'en' ? 'Inglés' : 'Español';
  const meta = `${personalityLabel(chat.personality)} · ${lang}`;
  if (chat.isBlocked) {
    return { tone: 'muted', icon: 'block', title: 'Contacto bloqueado', text: 'La IA no responde a contactos bloqueados.', meta };
  }
  if (chat.breaker) {
    return {
      tone: 'danger', icon: 'alert', title: 'IA pausada por seguridad',
      text: chat.breakerReason || 'El circuit breaker pasó este chat a manual.', meta
    };
  }
  if (chat.aiOwner === 'worker') {
    return {
      tone: 'info', icon: 'admin', title: chat.workerName ? `Worker ${chat.workerName} responde` : 'Un worker responde',
      text: 'WAOS no contesta por su cuenta mientras el worker sea dueño del chat.', meta
    };
  }
  if (chat.aiOwner === 'engine') {
    if (!gw.autoReplyEnabled) {
      return {
        tone: 'warn', icon: 'alert', title: 'IA asignada, pero no responderá',
        text: 'El motor global de auto-respuesta está apagado.', meta, fix: 'master-on'
      };
    }
    return {
      tone: 'ok', icon: 'sparkle', title: 'IA respondiendo automáticamente',
      text: gw.iaMode === 'active'
        ? 'Modo activo: también puede escribir primero si hay mensajes sin responder.'
        : 'Modo pasivo: solo responde cuando te escriben.',
      meta
    };
  }
  return { tone: 'muted', icon: 'edit', title: 'Respondes tú', text: 'La IA no contesta en este chat.', meta };
}

function confirmMasterSwitch(next) {
  openConfirmDialog({
    title: next ? '¿Encender el motor de auto-respuesta?' : '¿Apagar el motor de auto-respuesta?',
    text: next
      ? 'La IA volverá a contestar en TODOS los chats que tengan "IA automática".'
      : 'La IA dejará de contestar en TODOS los chats, aunque tengan "IA automática". Los workers no se ven afectados.',
    confirmLabel: next ? 'Encender' : 'Apagar',
    danger: !next,
    onConfirm: async () => {
      await setMasterAutoReply(next);
      toastFn(next ? 'Motor de auto-respuesta encendido' : 'Motor de auto-respuesta apagado');
    }
  });
}

function confirmIaMode(next) {
  openConfirmDialog({
    title: next === 'active' ? '¿Cambiar a modo activo?' : '¿Cambiar a modo pasivo?',
    text: next === 'active'
      ? 'En TODOS los chats con "IA automática", la IA podrá escribir primero cuando haya mensajes sin responder. Al confirmar revisa esos chats de inmediato.'
      : 'La IA solo contestará cuando te escriban; deja de iniciar conversaciones.',
    confirmLabel: next === 'active' ? 'Activar' : 'Pasar a pasivo',
    danger: next === 'active',
    onConfirm: async () => {
      // No chatId: the old per-chat button triggered a proactive send to the open chat
      await setIaMode(next);
      toastFn(next === 'active' ? 'Modo IA: activo' : 'Modo IA: pasivo');
    }
  });
}

function buildStatusCard(chat, gw) {
  const st = describeChatAiStatus(chat, gw);
  let fixBtn = null;
  if (st.fix === 'master-on') {
    fixBtn = el('button', { type: 'button', class: 'waos-ai-fix-btn' }, el('span', { text: 'Encender motor' }));
    fixBtn.addEventListener('click', () => confirmMasterSwitch(true));
  }
  return el('div', { class: 'waos-card waos-ai-status', dataset: { tone: st.tone } },
    el('div', { class: 'waos-ai-status-icon' }, svgIcon(st.icon, 18)),
    el('div', { class: 'waos-ai-status-body' },
      el('div', { class: 'waos-ai-status-title', text: st.title }),
      el('div', { class: 'waos-ai-status-text', text: st.text }),
      el('div', { class: 'waos-ai-status-meta', text: st.meta }),
      fixBtn
    )
  );
}

function buildOwnerCard(chat) {
  const hasWorker = Boolean(chat.workerName || chat.aiOwner === 'worker');
  const current = OWNER_OPTIONS.find((o) => o.mode === chat.aiOwner) || OWNER_OPTIONS[0];
  const buttons = OWNER_OPTIONS.map((opt) => {
    const disabled = Boolean(chat.isBlocked && opt.mode !== 'manual')
      || (opt.mode === 'engine' && chat.aiOwner === 'worker')
      || (opt.mode === 'worker' && !hasWorker);
    const btn = el('button', {
      type: 'button',
      class: chat.aiOwner === opt.mode ? 'waos-seg-btn is-active' : 'waos-seg-btn',
      disabled,
      'aria-pressed': chat.aiOwner === opt.mode ? 'true' : 'false',
      title: chat.isBlocked && opt.mode !== 'manual'
        ? 'Desbloquea el contacto para asignar la IA'
        : opt.mode === 'engine' && disabled
          ? 'El chat pertenece a un worker: pásalo primero a "Tú"'
          : (opt.mode === 'worker' && disabled ? 'Sin worker de home registrado para este chat' : opt.hint),
      text: opt.label
    });
    btn.addEventListener('click', async () => {
      if (btn.disabled || chat.aiOwner === opt.mode) return;
      try {
        await setChatControl(chat.chatId, opt.mode);
        toastFn(`Ahora responde: ${opt.label}`);
      } catch (err) {
        toastFn(`No se pudo cambiar: ${err.message}`, true);
      }
    });
    return btn;
  });
  return el('div', { class: 'waos-card' },
    el('div', { class: 'waos-card-head' },
      el('span', { class: 'waos-card-label', text: '¿Quién responde?' }),
      chat.workerName ? el('span', { class: 'waos-row-chip', dataset: { kind: 'worker' }, text: chat.workerName }) : null
    ),
    el('div', { class: 'waos-segmented', role: 'group', 'aria-label': 'Quién responde en este chat' }, buttons),
    el('p', { class: 'waos-ai-hint', text: current.hint })
  );
}

function buildProfileCard(chat) {
  const activeLang = chat.language || store.state.globalLanguage || 'es';
  const persSelect = el('select', { class: 'waos-select', 'aria-label': 'Tono de las respuestas' },
    PERSONALITY_OPTIONS.map((o) => el('option', { value: o.value, text: o.label }))
  );
  persSelect.value = PERSONALITY_KEYS.has(chat.personality) ? chat.personality : 'auto';
  persSelect.addEventListener('change', async () => {
    try {
      await setContactPersonality(chat.chatId, persSelect.value);
      toastFn(`Tono: ${persSelect.options[persSelect.selectedIndex]?.text || persSelect.value}`);
    } catch (err) {
      toastFn(err.message, true);
    }
  });
  const langSeg = el('div', { class: 'waos-segmented waos-segmented--2', role: 'group', 'aria-label': 'Idioma de las respuestas' },
    [['es', 'Español'], ['en', 'English']].map(([lang, label]) => {
      const b = el('button', {
        type: 'button',
        class: activeLang === lang ? 'waos-seg-btn is-active' : 'waos-seg-btn',
        'aria-pressed': activeLang === lang ? 'true' : 'false',
        text: label
      });
      b.addEventListener('click', async () => {
        if (activeLang === lang) return;
        try {
          await setChatLanguage(chat.chatId, lang);
          toastFn(`Idioma: ${label}`);
        } catch (err) {
          toastFn(err.message, true);
        }
      });
      return b;
    })
  );
  return el('div', { class: 'waos-card' },
    el('div', { class: 'waos-card-head' },
      el('span', { class: 'waos-card-label', text: 'Perfil de respuesta' }),
      el('span', { class: 'waos-sub-meta', text: 'IA y sugerencias' })
    ),
    el('label', { class: 'waos-field-group' }, el('span', { text: 'Tono' }), persSelect),
    el('div', { class: 'waos-field-group' }, el('span', { text: 'Idioma' }), langSeg)
  );
}

function buildGlobalSettings(gw) {
  const masterSw = el('button', {
    type: 'button',
    class: gw.autoReplyEnabled ? 'wa-switch is-on' : 'wa-switch',
    role: 'switch',
    'aria-checked': gw.autoReplyEnabled ? 'true' : 'false',
    'aria-label': 'Motor de auto-respuesta (todos los chats)'
  });
  masterSw.addEventListener('click', () => confirmMasterSwitch(!gw.autoReplyEnabled));
  const isActive = gw.iaMode === 'active';
  const modeSeg = el('div', { class: 'waos-segmented waos-segmented--2', role: 'group', 'aria-label': 'Modo de la IA (todos los chats)' },
    [['passive', 'Pasivo'], ['active', 'Activo']].map(([mode, label]) => {
      const on = (mode === 'active') === isActive;
      const b = el('button', { type: 'button', class: on ? 'waos-seg-btn is-active' : 'waos-seg-btn', 'aria-pressed': on ? 'true' : 'false', text: label });
      b.addEventListener('click', () => { if (!on) confirmIaMode(mode); });
      return b;
    })
  );
  const details = el('details', { class: 'waos-card waos-ai-globals' },
    el('summary', null,
      svgIcon('settings', 16),
      el('span', { text: 'Ajustes globales' }),
      el('span', { class: 'waos-sub-meta', text: 'afectan a todos los chats' })
    ),
    el('div', { class: 'waos-field-row' },
      el('div', { class: 'waos-ai-global-label' },
        el('strong', { text: 'Motor de auto-respuesta' }),
        el('span', { class: 'waos-sub-meta', text: gw.autoReplyEnabled ? 'Encendido: la IA contesta donde está asignada' : 'Apagado: ningún chat recibe respuestas de la IA' })
      ),
      masterSw
    ),
    el('div', { class: 'waos-field-group' },
      el('span', { text: 'Modo de la IA' }),
      modeSeg,
      el('span', { class: 'waos-sub-meta', text: isActive ? 'Activo: puede escribir primero en chats sin respuesta' : 'Pasivo: solo responde cuando te escriben' })
    )
  );
  if (aiGlobalsOpen) details.open = true;
  details.addEventListener('toggle', () => { aiGlobalsOpen = details.open; });
  return details;
}

function renderWaosAiTab(container, chat) {
  const gw = store.state.gateway;
  setChildren(container,
    buildStatusCard(chat, gw),
    buildOwnerCard(chat),
    buildProfileCard(chat),
    buildCopilotCard(chat),
    buildGlobalSettings(gw)
  );
}

function buildCopilotCard(chat) {
  const activeLang = chat.language || store.state.globalLanguage || 'es';

  // WP-3 LLM model picker
  let modelPickerRow = null;
  if (store.state.llmModels.length > 0) {
    const modelSelect = el('select', { class: 'waos-select', 'aria-label': 'Modelo LLM' }, [
      el('option', { value: 'auto', text: 'Modelo automático' }),
      ...store.state.llmModels.map((m) => {
        const key = typeof m === 'string' ? m : (m.id || m.key || m.name);
        const lbl = typeof m === 'string' ? m : (m.label || m.name || m.id || m.key);
        return el('option', { value: key, text: lbl });
      })
    ]);
    modelSelect.value = store.state.selectedModel || 'auto';
    modelSelect.addEventListener('change', () => {
      store.state.selectedModel = modelSelect.value;
    });
    modelPickerRow = el('label', { class: 'waos-field-group' }, el('span', { text: 'Modelo IA' }), modelSelect);
  }

  const hintInput = el('textarea', {
    class: 'waos-textarea',
    placeholder: 'Instrucción opcional (ej. "confirma la cita a las 5pm")',
    'aria-label': 'Instrucción personalizada para Co-Pilot',
    value: customHint
  });
  hintInput.addEventListener('input', () => { customHint = hintInput.value; });

  const suggState = store.state.aiSuggestions;
  const isThisChat = suggState.chatId === chat.chatId;
  const hasItems = isThisChat && suggState.items.length > 0;
  const genBtn = el('button', {
    type: 'button',
    class: 'wa-btn-primary',
    disabled: Boolean(isThisChat && suggState.loading)
  },
    svgIcon(hasItems ? 'refresh' : 'sparkle', 15),
    el('span', { text: isThisChat && suggState.loading ? 'Generando...' : (hasItems || (isThisChat && suggState.error) ? 'Regenerar' : 'Generar sugerencias') })
  );
  genBtn.addEventListener('click', () => generateSuggestions(chat.chatId));

  const cards = [];
  if (isThisChat && suggState.error) {
    cards.push(el('div', { class: 'waos-alert-banner', role: 'alert' }, svgIcon('alert', 16), el('span', { text: suggState.error })));
  } else if (hasItems) {
    for (const item of suggState.items) cards.push(buildSuggestionCard(chat, item, activeLang));
  } else if (isThisChat && !suggState.loading && suggState.provider) {
    cards.push(el('div', { class: 'waos-muted-note', text: 'Sin sugerencias disponibles.' }));
  }

  return el('div', { class: 'waos-card' },
    el('div', { class: 'waos-card-head' },
      el('span', { class: 'waos-card-label', text: 'Sugerencias · Co-Pilot' }),
      isThisChat && suggState.provider
        ? el('span', { class: 'waos-sub-meta', text: `${suggState.provider} · ${activeLang.toUpperCase()}` })
        : null
    ),
    el('p', { class: 'waos-ai-hint', text: 'Borradores para que tú los revises y envíes. No se manda nada sin tu clic.' }),
    modelPickerRow,
    hintInput,
    genBtn,
    cards.length > 0 ? el('div', { class: 'waos-copilot-list' }, cards) : null
  );
}

async function generateSuggestions(chatId) {
  store.state.aiSuggestions = { chatId, loading: true, items: [], provider: '', error: '' };
  renderDrawer(true);
  try {
    const res = await fetchAiSuggestions(chatId, customHint, store.state.selectedModel);
    const list = Array.isArray(res?.suggestions) ? res.suggestions : [];
    store.state.aiSuggestions = { chatId, loading: false, items: list, provider: res?.provider || 'WAOS IA', error: '' };
  } catch (err) {
    store.state.aiSuggestions = { chatId, loading: false, items: [], provider: '', error: err.message };
  }
  if (store.state.activeChatId === chatId) renderDrawer(true);
}

function buildSuggestionCard(chat, item, activeLang) {
  const rawText = typeof item === 'string' ? item : String(item.text || '');
  const stkMatch = rawText.match(/\[STICKER:\s*([^\]]+)\]/i);
  const stickerTag = stkMatch ? stkMatch[1].trim() : null;
  const matchedSticker = stickerTag ? resolveStickerFromTag(stickerTag) : null;
  const cleanText = rawText.replace(/\[STICKER:\s*[^\]]+\]/gi, '').replace(/\s{2,}/g, ' ').trim();
  const tone = typeof item === 'object' && item.tone ? String(item.tone) : 'Sugerencia';
  const toneKeyRaw = typeof item === 'object' ? String(item.toneKey || item.personality || '').trim() : '';
  const toneKey = PERSONALITY_KEYS.has(toneKeyRaw) && toneKeyRaw !== 'auto' ? toneKeyRaw : '';
  const isPinnedTone = Boolean(toneKey) && chat.personality === toneKey;

  let pinBtn = null;
  if (toneKey) {
    pinBtn = el('button', {
      type: 'button',
      class: isPinnedTone ? 'waos-mini-btn waos-mini-btn--accent' : 'waos-mini-btn',
      title: isPinnedTone ? 'Tono fijado para este contacto (clic para volver a Auto)' : 'Fijar este tono para el contacto',
      text: isPinnedTone ? 'Fijado' : 'Fijar'
    }, svgIcon('pin', 12));
    pinBtn.addEventListener('click', async () => {
      const next = isPinnedTone ? 'auto' : toneKey;
      try {
        await setContactPersonality(chat.chatId, next);
        toastFn(next === 'auto' ? 'Tono en Auto' : `Tono fijado: ${tone}`);
      } catch (err) {
        toastFn(err.message, true);
      }
    });
  }

  const actions = [];
  // The suggested sticker itself is the "send only the sticker" control (no truncated pill)
  let stickerNode = null;
  if (matchedSticker && matchedSticker.file) {
    stickerNode = el('button', {
      type: 'button',
      class: 'waos-copilot-sticker-btn',
      title: `Enviar solo el sticker (${stickerTag})`
    },
      el('img', { src: `/stickers/${encodeURIComponent(matchedSticker.file)}`, alt: stickerTag || 'Sticker', loading: 'lazy' }),
      el('span', { class: 'waos-copilot-sticker-label' }, svgIcon('send', 13), el('span', { text: 'Enviar solo el sticker' }))
    );
    stickerNode.addEventListener('click', async () => {
      stickerNode.disabled = true;
      try {
        await handleSendStickerFile(matchedSticker.file);
        toastFn('Sticker enviado');
      } catch (err) {
        toastFn(`Error enviando sticker: ${err.message}`, true);
      } finally {
        stickerNode.disabled = false;
      }
    });
  }

  const editBtn = el('button', { type: 'button', class: 'waos-action-btn waos-action-btn--edit', title: 'Pasar al compositor para editar' },
    svgIcon('edit', 14), el('span', { text: 'Editar' }));
  editBtn.addEventListener('click', () => {
    insertTextIntoComposer(cleanText || rawText, { replace: true });
  });
  actions.push(editBtn);

  const sendBtn = el('button', { type: 'button', class: 'waos-action-btn waos-action-btn--send' },
    svgIcon('send', 14), el('span', { text: matchedSticker && cleanText ? 'Enviar + sticker' : 'Enviar' }));
  sendBtn.disabled = !cleanText && !matchedSticker;
  sendBtn.addEventListener('click', async () => {
    sendBtn.disabled = true;
    try {
      if (cleanText) await sendTextMessage(chat.chatId, cleanText);
      if (matchedSticker && matchedSticker.file) await handleSendStickerFile(matchedSticker.file);
      toastFn(matchedSticker ? 'Sugerencia + sticker enviados' : 'Sugerencia enviada');
    } catch (err) {
      toastFn(`Error enviando: ${err.message}`, true);
    } finally {
      sendBtn.disabled = false;
    }
  });
  actions.push(sendBtn);

  return el('div', { class: isPinnedTone ? 'waos-copilot-card is-selected' : 'waos-copilot-card' },
    el('div', { class: 'waos-copilot-head' },
      svgIcon('sparkle', 13),
      el('span', { text: tone, style: { flex: '1', 'min-width': '0' } }),
      pinBtn,
      el('span', { class: 'waos-sub-meta', text: activeLang.toUpperCase() })
    ),
    el('div', { class: 'waos-copilot-body' },
      cleanText ? el('div', { class: 'waos-copilot-text', text: cleanText }) : null,
      stickerNode
    ),
    stickerTag && !matchedSticker ? el('div', { class: 'waos-sub-meta', text: `Sticker sugerido (no encontrado en bóveda): ${stickerTag}` }) : null,
    el('div', { class: 'waos-copilot-actions waos-copilot-actions--2' }, actions)
  );
}

/* ==========================================================================
   Contacto / Grupo tab
   ========================================================================== */
function resetInfoState(chatId) {
  info.chatId = chatId;
  info.mediaTab = 'media';
  info.media = { status: 'idle', items: [], error: '' };
  info.docs = { status: 'idle', items: [], error: '' };
  info.starred = { status: 'idle', items: [], error: '' };
  info.group = { status: 'idle', error: '' };
  info.showAllParticipants = false;
  info.version++;
}

function bumpInfo(chatId) {
  if (info.chatId !== chatId) return;
  info.version++;
  if (store.state.drawerOpen && store.state.drawerTab === 'info' && store.state.activeChatId === chatId) {
    renderDrawer(false);
  }
}

function mediaItemsOf(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.items)) return res.items;
  return [];
}

function loadMediaKind(chatId, slot, kinds) {
  if (info[slot].status !== 'idle') return;
  info[slot] = { status: 'loading', items: [], error: '' };
  fetchChatMedia(chatId, { limit: 60, kinds })
    .then((res) => {
      if (info.chatId !== chatId) return;
      info[slot] = { status: 'ready', items: mediaItemsOf(res), error: '' };
    })
    .catch((err) => {
      if (info.chatId !== chatId) return;
      info[slot] = { status: 'error', items: [], error: err.message };
    })
    .finally(() => bumpInfo(chatId));
}

function kickInfoLoads(chat) {
  const chatId = chat.chatId;
  if (chat.isGroup && info.group.status === 'idle') {
    info.group = { status: 'loading', error: '' };
    fetchGroupInfo(chatId)
      .then(() => { if (info.chatId === chatId) info.group = { status: 'ready', error: '' }; })
      .catch((err) => { if (info.chatId === chatId) info.group = { status: 'error', error: err.message }; })
      .finally(() => bumpInfo(chatId));
  }
  if (info.mediaTab === 'media') loadMediaKind(chatId, 'media', 'image,video');
  if (info.mediaTab === 'docs') loadMediaKind(chatId, 'docs', 'document');
  if (info.starred.status === 'idle') {
    info.starred = { status: 'loading', items: [], error: '' };
    fetchStarredMessages(chatId, 50)
      .then((list) => {
        if (info.chatId !== chatId) return;
        info.starred = { status: 'ready', items: Array.isArray(list) ? list : [], error: '' };
      })
      .catch((err) => {
        if (info.chatId !== chatId) return;
        info.starred = { status: 'error', items: [], error: err.message };
      })
      .finally(() => bumpInfo(chatId));
  }
}

function switchRow(label, on, onToggle, icon = null) {
  const sw = el('button', {
    type: 'button',
    class: on ? 'wa-switch is-on' : 'wa-switch',
    role: 'switch',
    'aria-checked': on ? 'true' : 'false',
    'aria-label': label
  });
  sw.addEventListener('click', onToggle);
  return el('div', { class: 'waos-field-row' },
    el('span', { class: 'waos-field-label' }, icon ? svgIcon(icon, 16) : null, el('span', { text: label })),
    sw
  );
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

function stateNote(slot, emptyText) {
  if (slot.status === 'loading' || slot.status === 'idle') return el('div', { class: 'waos-muted-note', text: 'Cargando…' });
  if (slot.status === 'error') return el('div', { class: 'waos-muted-note', text: `No disponible: ${slot.error}` });
  return el('div', { class: 'waos-muted-note', text: emptyText });
}

function renderContactInfoTab(container, chat) {
  const isMuted = Boolean(chat.mutedUntil && chat.mutedUntil > Date.now());
  const groupInfo = chat.isGroup ? store.state.groupInfoCache?.get(chat.chatId) || null : null;
  const phone = !chat.isGroup && chat.chatId.endsWith('@c.us') ? `+${chat.chatId.split('@')[0]}` : '';

  // 1. Profile card
  const profileCard = el('div', { class: 'waos-card waos-card--centered' },
    chat.avatarUrl
      ? el('button', {
          type: 'button',
          class: 'waos-profile-avatar-btn',
          dataset: {
            action: 'open-lightbox',
            url: chat.avatarUrl,
            kind: 'image',
            title: `${String(chat.name || chat.chatId).replace(/[^\w.-]+/g, '_')}.jpg`
          },
          title: 'Ver foto de perfil',
          'aria-label': 'Ver foto de perfil'
        }, createAvatarNode({ chatId: chat.chatId, name: chat.name, avatarUrl: chat.avatarUrl, size: 'lg' }))
      : createAvatarNode({ chatId: chat.chatId, name: chat.name, avatarUrl: chat.avatarUrl, size: 'lg' }),
    el('div', { class: 'waos-profile-name', text: groupInfo?.subject || chat.name || chat.chatId }),
    phone ? el('div', { class: 'waos-sub-meta', text: phone }) : null,
    chat.isGroup
      ? el('div', {
          class: 'waos-sub-meta',
          text: `Grupo · ${groupInfo?.participants?.length || chat.participants || 0} participantes`
        })
      : null,
    el('div', { class: 'waos-mono-id', text: chat.chatId }),
    groupInfo?.description ? el('div', { class: 'waos-muted-note', text: groupInfo.description }) : null,
    chat.aliases && chat.aliases.length > 0
      ? el('div', { class: 'waos-sub-meta', text: `Aliases: ${chat.aliases.join(', ')}` })
      : null
  );

  // 2. Chat state switches (Pin / Mute / Favorite / Archive)
  const flagToggle = (field, payloadKey = field) => () => {
    const next = store.toggleLocalChatFlag(chat.chatId, field);
    syncChatStateFlag(chat.chatId, { [payloadKey]: next });
    renderDrawer(true);
  };
  const actionsCard = el('div', { class: 'waos-card' },
    el('span', { class: 'waos-card-label', text: 'Estado del chat' }),
    switchRow('Fijar chat', chat.pinned, flagToggle('pinned'), 'pin'),
    switchRow('Silenciar notificaciones', isMuted, flagToggle('muted'), 'mute'),
    switchRow('Añadir a Favoritos', Boolean(chat.isFavorite), flagToggle('favorite', 'favorite'), 'star'),
    switchRow('Archivar chat', chat.archived, flagToggle('archived'), 'archive')
  );

  const cards = [profileCard, actionsCard, buildOrganizeCard(chat)];

  // 3. Group participants
  if (chat.isGroup) cards.push(buildParticipantsCard(chat, groupInfo));

  // 4. Media / Enlaces / Docs browser
  cards.push(buildMediaBrowserCard(chat));

  // 5. Mensajes destacados
  cards.push(buildStarredCard(chat));

  // 6. Danger zone (WhatsApp contact-info footer): Vaciar / Eliminar / Bloquear
  const dangerBtn = (action, icon, label) => el('button', {
    type: 'button',
    class: 'waos-danger-row',
    dataset: { action, chatId: chat.chatId }
  }, svgIcon(icon, 18), el('span', { text: label }));
  cards.push(el('div', { class: 'waos-card waos-card--danger' },
    dangerBtn('ctx-clear', 'clear-chat', 'Vaciar chat'),
    dangerBtn('ctx-delete', 'trash', 'Eliminar chat'),
    chat.isGroup
      ? null
      : (chat.isBlocked
          ? el('button', { type: 'button', class: 'waos-danger-row is-safe', dataset: { action: 'ctx-unblock', chatId: chat.chatId } },
              svgIcon('block', 18), el('span', { text: `Desbloquear a ${chat.name || chat.chatId.split('@')[0]}` }))
          : dangerBtn('ctx-block', 'block', `Bloquear a ${chat.name || chat.chatId.split('@')[0]}`))
  ));

  setChildren(container, cards);
}

function buildParticipantsCard(chat, groupInfo) {
  const participants = Array.isArray(groupInfo?.participants) ? groupInfo.participants.slice() : [];
  participants.sort((a, b) => {
    const ra = a.isSuperAdmin ? 0 : (a.isAdmin ? 1 : 2);
    const rb = b.isSuperAdmin ? 0 : (b.isAdmin ? 1 : 2);
    if (ra !== rb) return ra - rb;
    return String(a.name || a.phone || '').localeCompare(String(b.name || b.phone || ''));
  });

  let content;
  if (participants.length === 0) {
    content = info.group.status === 'error'
      ? el('div', { class: 'waos-muted-note', text: `No se pudo cargar: ${info.group.error}` })
      : el('div', { class: 'waos-muted-note', text: info.group.status === 'ready' ? 'Sin participantes visibles' : 'Cargando participantes…' });
  } else {
    const shown = info.showAllParticipants ? participants : participants.slice(0, PARTICIPANTS_PREVIEW);
    const rows = shown.map((p) => {
      const pid = String(p.id || '');
      const digits = String(p.phone || pid.split('@')[0]).replace(/\D/g, '');
      const displayName = p.name || (digits ? `+${digits}` : pid);
      const row = el('div', {
        class: 'wa-chat-row',
        role: 'button',
        tabindex: '0',
        title: digits ? `Abrir chat con +${digits}` : displayName
      },
        el('div', { class: 'wa-chat-avatar-slot' }, createAvatarNode({ chatId: pid || digits, name: displayName, size: 'sm' })),
        el('div', { class: 'wa-chat-row-body' },
          el('div', { class: 'wa-chat-row-top' },
            el('span', { class: 'wa-chat-name', text: displayName }),
            p.isSuperAdmin || p.isAdmin
              ? el('span', { class: 'waos-row-chip', dataset: { kind: 'engine' }, text: p.isSuperAdmin ? 'Creador' : 'Admin' })
              : null
          ),
          p.name && digits ? el('div', { class: 'wa-chat-row-bottom' }, el('span', { class: 'wa-chat-preview-text', text: `+${digits}` })) : null
        )
      );
      const target = pid.endsWith('@c.us') ? pid : (digits ? `${digits}@c.us` : '');
      const go = () => { if (target) openChat(target); };
      row.addEventListener('click', go);
      row.addEventListener('keydown', (ev) => {
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === row) {
          ev.preventDefault();
          go();
        }
      });
      return row;
    });
    let moreBtn = null;
    if (participants.length > PARTICIPANTS_PREVIEW) {
      moreBtn = el('button', {
        type: 'button',
        class: 'wa-btn-text',
        text: info.showAllParticipants ? 'Ver menos' : `Ver todos (${participants.length})`
      });
      moreBtn.addEventListener('click', () => {
        info.showAllParticipants = !info.showAllParticipants;
        renderDrawer(false);
      });
    }
    content = el('div', null, el('div', { class: 'wa-chat-list waos-participants-list' }, rows), moreBtn);
  }

  return el('div', { class: 'waos-card' },
    el('div', { class: 'waos-card-head' },
      el('span', { class: 'waos-card-label', text: `Participantes${participants.length ? ` (${participants.length})` : ''}` }),
      groupInfo?.stale ? el('span', { class: 'waos-sub-meta', text: 'caché' }) : null
    ),
    content
  );
}

function collectLinks(chatId) {
  const out = [];
  const seen = new Set();
  const msgs = store.getMessages(chatId);
  for (let i = msgs.length - 1; i >= 0 && out.length < 60; i--) {
    const m = msgs[i];
    if (m.deletedScope) continue;
    const url = extractFirstUrl(m.body);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, msg: m });
  }
  return out;
}

/* ==========================================================================
   Links & docs: hover cards + native preview helpers
   ========================================================================== */
const DOC_MIME_EXT = Object.freeze({
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/x-yaml': 'yml',
  'text/yaml': 'yml',
  'application/vnd.android.package-archive': 'apk'
});
const DOC_KIND_BY_EXT = Object.freeze({
  pdf: 'pdf', doc: 'word', docx: 'word', xls: 'sheet', xlsx: 'sheet', csv: 'sheet', ppt: 'slides', pptx: 'slides',
  zip: 'archive', rar: 'archive', '7z': 'archive', apk: 'archive'
});

/** Normalises an /api/chat/:id/media document row into { name, ext, kind, url, mime, meta, thumb, ts }. */
function describeDocItem(d) {
  if (!d) return null;
  const caption = String(d.caption || '').trim();
  const isB64 = caption.length >= 120 && !/\s/.test(caption) && /^[A-Za-z0-9+/=]+$/.test(caption);
  const thumb = isB64 && caption.startsWith('/9j/') ? `data:image/jpeg;base64,${caption}` : null;
  const captionName = !isB64 && caption && caption.length < 160 && !/^\[[A-Z_]+\]$/.test(caption) && !/[\r\n]/.test(caption) ? caption : '';
  const mime = String(d.mime || '').split(';')[0].trim().toLowerCase();
  const ext = fileExtOf(captionName) || fileExtOf(d.file) || DOC_MIME_EXT[mime] || 'bin';
  const name = captionName || d.file || `Documento.${ext}`;
  const url = d.url
    || (d.file ? `/media/${encodeURIComponent(d.file)}` : (/^[A-Za-z0-9]+$/.test(String(d.hexId || '')) ? `/media/${d.hexId}.${ext}` : null));
  const sizeLabel = formatBytes(d.size);
  const meta = [ext.toUpperCase(), sizeLabel && sizeLabel !== '0 B' ? sizeLabel : '', d.fromMe ? 'Enviado por ti' : (d.senderName || '')]
    .filter(Boolean).join(' · ');
  return { name, ext, kind: DOC_KIND_BY_EXT[ext] || filePreviewKind(name, mime), url, mime, meta, thumb, ts: d.ts };
}

function hoverCardShell(media, ...lines) {
  return el('div', { class: 'waos-hovercard-inner' }, media, el('div', { class: 'waos-hovercard-text' }, ...lines));
}

async function buildLinkHoverCard(url, host) {
  const p = await fetchLinkPreview(url);
  if (!p || !p.ok) {
    const why = p && p.reason === 'private'
      ? 'Dirección de red privada: sin vista previa.'
      : 'No se pudo obtener la vista previa.';
    return hoverCardShell(null,
      el('strong', { class: 'waos-hovercard-title', text: host }),
      el('span', { class: 'waos-hovercard-desc', text: why }),
      el('span', { class: 'waos-hovercard-host', text: url })
    );
  }
  return hoverCardShell(
    p.image ? el('img', { class: 'waos-hovercard-img', src: p.image, alt: '' }) : null,
    el('strong', { class: 'waos-hovercard-title', text: p.title || host }),
    p.description ? el('span', { class: 'waos-hovercard-desc', text: p.description }) : null,
    el('span', { class: 'waos-hovercard-host', text: p.siteName ? `${p.siteName} · ${p.host || host}` : (p.host || host) })
  );
}

function buildDocHoverCard(d) {
  const media = d.thumb
    ? el('img', { class: 'waos-hovercard-img waos-hovercard-img--doc', src: d.thumb, alt: '' })
    : (d.kind === 'image'
        ? el('img', { class: 'waos-hovercard-img', src: d.url, alt: '' })
        : el('div', { class: 'waos-hovercard-doc-icon', dataset: { kind: d.kind } }, svgIcon('file', 34), el('span', { text: d.ext.toUpperCase() })));
  const hint = filePreviewKind(d.name, d.mime) === 'other' ? 'Clic para ver detalles y descargar' : 'Clic para vista previa';
  return hoverCardShell(media,
    el('strong', { class: 'waos-hovercard-title', text: d.name }),
    el('span', { class: 'waos-hovercard-desc', text: d.meta }),
    el('span', { class: 'waos-hovercard-host', text: hint })
  );
}

function buildMediaBrowserCard(chat) {
  const chatId = chat.chatId;
  const seg = el('div', { class: 'waos-segmented', role: 'tablist', 'aria-label': 'Archivos del chat' },
    [['media', 'Multimedia'], ['links', 'Enlaces'], ['docs', 'Docs']].map(([id, label]) => {
      const b = el('button', {
        type: 'button',
        role: 'tab',
        class: info.mediaTab === id ? 'waos-seg-btn is-active' : 'waos-seg-btn',
        'aria-selected': info.mediaTab === id ? 'true' : 'false',
        text: label
      });
      b.addEventListener('click', () => {
        if (info.mediaTab === id) return;
        info.mediaTab = id;
        info.version++;
        renderDrawer(false);
      });
      return b;
    })
  );

  let content;
  if (info.mediaTab === 'links') {
    const links = collectLinks(chatId);
    content = links.length === 0
      ? el('div', { class: 'waos-muted-note', text: 'Sin enlaces en los mensajes cargados' })
      : el('div', { class: 'waos-asset-list' }, links.map(({ url, msg }) => {
          let host = url;
          try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
          const row = el('a', { class: 'waos-asset-row', href: url, target: '_blank', rel: 'noopener noreferrer' },
            el('span', { class: 'waos-asset-tile', dataset: { kind: 'link' }, text: (host[0] || '?').toUpperCase() }),
            el('span', { class: 'waos-asset-body' },
              el('span', { class: 'waos-asset-title' },
                el('strong', { text: host }),
                el('span', { class: 'waos-asset-time', text: formatChatListTime(msg.ts) })
              ),
              el('span', { class: 'waos-asset-sub', text: url })
            )
          );
          attachHoverCard(row, () => buildLinkHoverCard(url, host));
          return row;
        }));
  } else if (info.mediaTab === 'docs') {
    const items = info.docs.items.map(describeDocItem).filter((d) => d && d.url);
    content = items.length === 0
      ? stateNote(info.docs, 'Sin documentos en este chat')
      : el('div', { class: 'waos-asset-list' }, items.map((d) => {
          const open = el('button', { type: 'button', class: 'waos-asset-row', title: `Vista previa de ${d.name}` },
            el('span', { class: 'waos-asset-tile', dataset: { kind: d.kind }, text: d.ext.toUpperCase().slice(0, 4) || 'DOC' }),
            el('span', { class: 'waos-asset-body' },
              el('span', { class: 'waos-asset-title' },
                el('strong', { text: d.name }),
                el('span', { class: 'waos-asset-time', text: formatChatListTime(d.ts) })
              ),
              el('span', { class: 'waos-asset-sub', text: d.meta })
            )
          );
          open.addEventListener('click', () => openFilePreview({ url: d.url, name: d.name, mime: d.mime, meta: d.meta }));
          attachHoverCard(open, () => buildDocHoverCard(d));
          const dl = el('a', { class: 'waos-asset-dl', href: d.url, download: d.name, title: `Descargar ${d.name}`, 'aria-label': `Descargar ${d.name}` }, svgIcon('download', 16));
          return el('div', { class: 'waos-asset-item' }, open, dl);
        }));
  } else {
    let items = info.media.items
      .filter((m) => m && m.url && (!m.type || m.type === 'image' || m.type === 'video'))
      .map((m) => {
        const kind = String(m.kind || m.mime || '').toLowerCase().includes('video') ? 'video' : 'image';
        return {
          url: m.url,
          kind,
          title: m.file || kind,
          sender: m.fromMe ? 'Tú' : (m.senderName || chat.name || ''),
          timeLabel: `${formatChatListTime(m.ts)} ${formatTime(m.ts)}`.trim(),
          caption: m.caption && !/^\/9j\//.test(m.caption) && !/^\[[A-Z_]+\]$/.test(m.caption) ? m.caption : ''
        };
      });
    if (items.length === 0 && info.media.status === 'error') {
      // Fallback: media from loaded messages in the active chat
      items = getActiveChatMediaItems().slice().reverse();
    }
    content = items.length === 0
      ? stateNote(info.media, 'Sin fotos ni videos en este chat')
      : el('div', { class: 'waos-media-grid' }, items.map((m, idx) => {
          const btn = el('button', { type: 'button', class: 'waos-media-thumb', title: m.caption || m.title, 'aria-label': m.kind === 'video' ? 'Abrir video' : 'Abrir imagen' },
            m.kind === 'video'
              ? el('video', { src: m.url, preload: 'metadata', muted: '', playsinline: '' })
              : el('img', { src: m.url, alt: m.caption || m.title || '', loading: 'lazy', decoding: 'async' }),
            m.kind === 'video' ? el('span', { class: 'waos-media-thumb-badge' }, svgIcon('play', 14)) : null
          );
          btn.addEventListener('click', () => openLightbox(items, idx));
          // Expired on WhatsApp's CDN: drop the tile instead of showing a broken image
          const mediaEl = btn.firstChild;
          if (mediaEl) mediaEl.addEventListener('error', () => btn.remove(), { once: true });
          return btn;
        }));
  }

  if (info.mediaTab === 'media' && info.media.status === 'idle') loadMediaKind(chatId, 'media', 'image,video');
  if (info.mediaTab === 'docs' && info.docs.status === 'idle') loadMediaKind(chatId, 'docs', 'document');

  return el('div', { class: 'waos-card' },
    el('span', { class: 'waos-card-label', text: 'Multimedia, enlaces y docs' }),
    seg,
    content
  );
}

async function jumpToStarred(chatId, msg) {
  const hex = msg.hexId || '';
  const snippet = String(msg.body || '').slice(0, 40);
  if (jumpToMessage({ hex, bodySnippet: snippet })) return;
  if (hex) {
    await fetchChatHistory(chatId, { around: hex, limit: 50 }).catch(() => {});
    if (jumpToMessage({ hex, bodySnippet: snippet })) return;
  }
  toastFn('Mensaje fuera del rango cargado');
}

function buildStarredCard(chat) {
  const chatId = chat.chatId;
  const items = info.starred.items;
  let content;
  if (items.length === 0) {
    content = stateNote(info.starred, 'Sin mensajes destacados. Destaca un mensaje desde su menú (★).');
  } else {
    content = el('div', { class: 'waos-search-list' }, items.map((m) => {
      const author = m.fromMe ? 'Tú' : (m.author || chat.name || '');
      const unstar = el('button', {
        type: 'button',
        class: 'wa-icon-btn wa-icon-btn--sm',
        title: 'Quitar de destacados',
        'aria-label': 'Quitar de destacados'
      }, svgIcon('star-filled', 14));
      unstar.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        unstar.disabled = true;
        try {
          await starMessage(m.chatId || chatId, m.hexId, false);
          info.starred.items = info.starred.items.filter((x) => x.key !== m.key);
          bumpInfo(chatId);
        } catch (err) {
          unstar.disabled = false;
          toastFn(`Error: ${err.message}`, true);
        }
      });
      const hit = el('div', { class: 'waos-search-hit', role: 'button', tabindex: '0', title: 'Ir al mensaje' },
        el('div', { class: 'waos-search-hit-meta' },
          el('strong', { text: author }),
          el('span', { text: ` · ${formatChatListTime(m.ts)} ${formatTime(m.ts)}` }),
          unstar
        ),
        el('div', { class: 'waos-search-hit-text', text: String(m.body || '').slice(0, 280) || `[${m.type || 'mensaje'}]` })
      );
      const go = () => jumpToStarred(chatId, m);
      hit.addEventListener('click', go);
      hit.addEventListener('keydown', (ev) => {
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === hit) {
          ev.preventDefault();
          go();
        }
      });
      return hit;
    }));
  }
  return el('div', { class: 'waos-card' },
    el('div', { class: 'waos-card-head' },
      el('span', { class: 'waos-card-label', text: `Mensajes destacados${items.length ? ` (${items.length})` : ''}` }),
      svgIcon('star', 14)
    ),
    content
  );
}
