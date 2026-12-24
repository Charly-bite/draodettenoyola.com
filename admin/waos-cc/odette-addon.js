/**
 * odette-addon.js — Mounts on top of exact 1:1 WAOS v2 UI for Dra. Odette Noyola:
 *   1. Big Red Emergency Stop button inside .wa-chat-header (left of search icon)
 *   2. Global Red Emergency Stop + Tour Guiado buttons in #waRail
 *   3. Interactive 6-step Clinical Spotlight Tour illuminating real WDS 2026 buttons
 */

import { store } from '/v2/js/store.js';
import { socket } from '/v2/js/socket.js';

const TOUR_HIDE_STARTUP_KEY = 'waos_odette_v2_tour_hide_startup';
const TOUR_DISMISSED_SESSION_KEY = 'waos_odette_v2_tour_dismissed_session';

function toastMsg(text, isError = false) {
  const host = document.getElementById('waToastHost');
  if (!host) return;
  const node = document.createElement('div');
  node.className = isError ? 'wa-toast is-error' : 'wa-toast';
  node.textContent = text;
  host.appendChild(node);
  setTimeout(() => node.remove(), 3400);
}

function ensureChatEmergencyButton() {
  const chatId = store.state.activeChatId;
  const header = document.querySelector('#waChatPane .wa-chat-header');
  if (!header || !chatId) return;
  const actions = header.querySelector('.wa-chat-header-actions');
  if (!actions) return;

  const chat = store.state.chats.get(chatId);
  const isPaused = Boolean(chat?.breaker);

  let surveyBtn = document.getElementById('odetteSurveyChatBtn');
  if (!surveyBtn || !header.contains(surveyBtn)) {
    surveyBtn = document.createElement('button');
    surveyBtn.id = 'odetteSurveyChatBtn';
    surveyBtn.type = 'button';
    surveyBtn.className = 'odette-survey-btn';
    surveyBtn.textContent = '⭐ Encuesta 2h';
    surveyBtn.title = 'Programar encuesta de satisfacción post-consulta (default 120 min o 0 para enviar ahora)';
    surveyBtn.addEventListener('click', onSurveyChatClick);
    header.insertBefore(surveyBtn, actions);
  }
  if (surveyBtn.dataset.chatId !== chatId) surveyBtn.dataset.chatId = chatId;

  let btn = document.getElementById('factEmergencyChatBtn');
  if (!btn || !header.contains(btn)) {
    btn = document.createElement('button');
    btn.id = 'factEmergencyChatBtn';
    btn.type = 'button';
    btn.addEventListener('click', onEmergencyChatClick);
    header.insertBefore(btn, actions);
  }

  const nextPaused = isPaused ? '1' : '0';
  const nextClass = isPaused ? 'fact-emergency-btn is-paused' : 'fact-emergency-btn';
  const nextText = isPaused ? '🛑 BOT APAGADO (Reactivar)' : '🛑 PARADA DE EMERGENCIA';
  const nextTitle = isPaused
    ? 'El asistente clínico está pausado con esta paciente. Haz clic para reactivar.'
    : 'Apagar el asistente clínico INMEDIATAMENTE con esta paciente';

  if (btn.dataset.chatId !== chatId) btn.dataset.chatId = chatId;
  if (btn.dataset.paused !== nextPaused) btn.dataset.paused = nextPaused;
  if (btn.className !== nextClass) btn.className = nextClass;
  if (btn.textContent !== nextText) btn.textContent = nextText;
  if (btn.title !== nextTitle) btn.title = nextTitle;
}

async function onEmergencyChatClick(ev) {
  const btn = ev.currentTarget;
  const chatId = btn.dataset.chatId || store.state.activeChatId;
  if (!chatId) return;
  const currentlyPaused = btn.dataset.paused === '1';

  try {
    if (currentlyPaused) {
      await fetch('/api/waos/chat-toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: chatId, enabled: true })
      });
      store.upsertChat({ chatId, breaker: false, breakerReason: '', owner: store.state.gateway.autoReplyEnabled ? 'engine' : 'manual' });
      store.emit('chats', { chatId });
      toastMsg('Asistente clínico reactivado con esta paciente');
    } else {
      await fetch('/api/waos/emergency-stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: chatId })
      });
      store.upsertChat({ chatId, owner: 'manual', breaker: true, breakerReason: 'Parada de Emergencia' });
      store.emit('chats', { chatId });
      toastMsg('🛑 PARADA DE EMERGENCIA: Asistente apagado en este chat', true);
    }
    ensureChatEmergencyButton();
  } catch (err) {
    toastMsg('Error al actualizar estado: ' + err.message, true);
  }
}

async function onSurveyChatClick(ev) {
  const btn = ev.currentTarget;
  const chatId = btn.dataset.chatId || store.state.activeChatId;
  if (!chatId) return;
  const chat = store.state.chats.get(chatId);
  const patientName = (chat?.name || '').trim();
  const phone = (chat?.phone || chatId.replace(/@.*$/, '')).trim();
  const label = patientName || phone || chatId;

  const rawDelay = window.prompt(
    `Programar encuesta post-consulta para ${label}.\nIngresa minutos de espera (120 = 2 horas por defecto, o 0 para envío inmediato):`,
    '120'
  );
  if (rawDelay === null) return;
  const trimmed = rawDelay.trim();
  const delayMinutes = trimmed === '' ? 120 : Number(trimmed);
  if (!Number.isFinite(delayMinutes) || delayMinutes < 0 || delayMinutes > 10080) {
    toastMsg('Ingresa un número válido entre 0 y 10080 minutos', true);
    return;
  }

  btn.disabled = true;
  try {
    const res = await fetch('/api/waos/schedule-survey', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contactId: chatId,
        phone,
        patientName,
        delayMinutes: Math.round(delayMinutes)
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    toastMsg(
      data.message ||
        (Math.round(delayMinutes) === 0
          ? `⭐ Encuesta enviada/en curso para ${label}`
          : `⭐ Encuesta programada en ${Math.round(delayMinutes)} min para ${label}`)
    );
  } catch (err) {
    toastMsg('Error al programar encuesta: ' + err.message, true);
  } finally {
    btn.disabled = false;
  }
}

function ensureRailButtons() {
  const rail = document.getElementById('waRail');
  if (!rail) return;
  const bottomGroup = rail.querySelector('.wa-rail-group--bottom');
  if (!bottomGroup) return;

  if (!document.getElementById('factTourRailBtn')) {
    const tourBtn = document.createElement('button');
    tourBtn.id = 'factTourRailBtn';
    tourBtn.type = 'button';
    tourBtn.className = 'wa-rail-btn fact-rail-tour';
    tourBtn.dataset.tooltip = 'Ver Tour Guiado';
    tourBtn.setAttribute('aria-label', 'Ver Tour Guiado');
    tourBtn.textContent = '🧭';
    tourBtn.addEventListener('click', () => startTour());
    bottomGroup.insertBefore(tourBtn, bottomGroup.firstChild);
  }

  if (!document.getElementById('factGlobalStopBtn')) {
    const stopBtn = document.createElement('button');
    stopBtn.id = 'factGlobalStopBtn';
    stopBtn.type = 'button';
    stopBtn.className = 'wa-rail-btn fact-rail-stop';
    stopBtn.dataset.tooltip = 'PARADA GLOBAL: Pausar asistente en TODOS los chats';
    stopBtn.setAttribute('aria-label', 'Parada global del asistente');
    stopBtn.textContent = '🛑';
    stopBtn.addEventListener('click', onEmergencyGlobalClick);
    bottomGroup.insertBefore(stopBtn, bottomGroup.firstChild);
  }
}

async function onEmergencyGlobalClick() {
  try {
    await fetch('/api/waos/emergency-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ global: true })
    });
    store.setGateway({ autoReplyEnabled: false });
    toastMsg('🛑 PARADA GLOBAL ACTIVADA: Asistente clínico pausado en todos los chats', true);
  } catch (err) {
    toastMsg('Error en parada global: ' + err.message, true);
  }
}

const TOUR_STEPS = [
  {
    nav: 'chats',
    selector: '#waRail',
    title: '1. Bienvenida a tu WAOS Control Center Clínico',
    body: 'Dra. Odette, desde esta barra izquierda cambias entre tus Chats de pacientes, el Control Center (QR, Contactos y Personalidad IA), Tema claro/oscuro y el Tour.'
  },
  {
    nav: 'chats',
    selector: '#waSidebarHeader',
    title: '2. Bandeja de Pacientes WhatsApp',
    body: 'Aquí verás las conversaciones de tus pacientes, el buscador y filtros rápidos en una interfaz 1:1 idéntica a WhatsApp Web.'
  },
  {
    nav: 'admin',
    adminTab: 'qr',
    selector: '#waRail [data-tab="qr"]',
    fallbackSelector: '#waAdminPane',
    title: '3. Vincular WhatsApp del Consultorio (QR)',
    body: 'En WhatsApp y Cuentas escaneas el código QR con el celular del consultorio (Dispositivos vinculados → Vincular dispositivo) para activar el asistente en vivo.'
  },
  {
    nav: 'admin',
    adminTab: 'personality',
    selector: '#waAdminPane .adm-card',
    fallbackSelector: '#waAdminPane',
    title: '4. Personalidad Clínica, Precios y Reglas',
    body: 'Aquí están tus horarios, precios transparentes ($1,000 / $1,400 / $1,700 / $2,000), aseguradoras y reglas clínicas estrictas (datos de alarma obstétrica, nunca recetar). Puedes editarlos cuando gustes.'
  },
  {
    nav: 'chats',
    openDrawer: 'ai',
    selector: '#waDrawer',
    fallbackSelector: '.waos-sparkle-pill',
    title: '5. Cómo Activar los Mensajes Automáticos (Control WAOS IA)',
    body: 'Abre cualquier chat y toca el ícono ✨ arriba a la derecha para abrir "Control WAOS IA". Pulsa "Encender motor" para activar las respuestas automáticas globales y elige "IA automática" o "Tú" en "¿QUIÉN RESPONDE?" para decidir en qué pacientes contesta el asistente.'
  },
  {
    nav: 'chats',
    selector: '#factEmergencyChatBtn',
    fallbackSelector: '#waChatPane',
    red: true,
    title: '6. Botón Rojo de Parada de Emergencia (Por Paciente)',
    body: 'Al abrir cualquier chat de paciente, verás el botón rojo grande "🛑 PARADA DE EMERGENCIA" arriba a la derecha para apagar el bot SOLO con esa paciente y atenderla personalmente.'
  },
  {
    nav: 'chats',
    selector: '#factGlobalStopBtn',
    red: true,
    title: '7. Parada Global en 1 Clic',
    body: 'Este botón rojo en la barra izquierda pausa al instante todas las respuestas automáticas del consultorio. Puedes repetir este recorrido cuando quieras con 🧭.'
  }
];

let tourIdx = 0;
let tourActive = false;
let spotEl = null;
let cardEl = null;

function ensureTourNodes() {
  if (!spotEl) {
    spotEl = document.createElement('div');
    spotEl.id = 'factTourSpot';
    spotEl.className = 'fact-tour-spot';
    document.body.appendChild(spotEl);
  }
  if (!cardEl) {
    cardEl = document.createElement('div');
    cardEl.id = 'factTourCard';
    cardEl.className = 'fact-tour-card';

    const tag = document.createElement('div');
    tag.id = 'factTourTag';
    tag.className = 'fact-tour-tag';

    const title = document.createElement('h2');
    title.id = 'factTourTitle';
    title.className = 'fact-tour-title';

    const body = document.createElement('p');
    body.id = 'factTourBody';
    body.className = 'fact-tour-body';

    const actions = document.createElement('div');
    actions.className = 'fact-tour-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fact-tour-btn';
    closeBtn.textContent = 'Cerrar';
    closeBtn.addEventListener('click', closeTour);

    const navWrap = document.createElement('div');
    navWrap.style.display = 'flex';
    navWrap.style.gap = '8px';

    const prevBtn = document.createElement('button');
    prevBtn.id = 'factTourPrev';
    prevBtn.type = 'button';
    prevBtn.className = 'fact-tour-btn';
    prevBtn.textContent = 'Anterior';
    prevBtn.addEventListener('click', () => stepTour(-1));

    const nextBtn = document.createElement('button');
    nextBtn.id = 'factTourNext';
    nextBtn.type = 'button';
    nextBtn.className = 'fact-tour-btn is-primary';
    nextBtn.textContent = 'Siguiente';
    nextBtn.addEventListener('click', () => stepTour(1));

    navWrap.append(prevBtn, nextBtn);
    actions.append(closeBtn, navWrap);
    cardEl.append(tag, title, body, actions);
    document.body.appendChild(cardEl);
  }
}

function positionTour() {
  if (!tourActive || !spotEl || !cardEl) return;
  const s = TOUR_STEPS[tourIdx];
  let target = document.querySelector(s.selector);
  if ((!target || target.offsetWidth === 0 || target.offsetHeight === 0) && s.fallbackSelector) {
    target = document.querySelector(s.fallbackSelector);
  }
  if (!target || target.offsetWidth === 0) {
    spotEl.style.display = 'none';
    cardEl.style.left = Math.max(16, (window.innerWidth - cardEl.offsetWidth) / 2) + 'px';
    cardEl.style.top = Math.max(16, (window.innerHeight - cardEl.offsetHeight) / 2) + 'px';
    return;
  }

  const r = target.getBoundingClientRect();
  const pad = 6;
  const leftSpot = Math.max(2, r.left - pad);
  const topSpot = Math.max(2, r.top - pad);
  const wSpot = Math.min(window.innerWidth - leftSpot - 2, r.width + pad * 2);
  const hSpot = Math.min(window.innerHeight - topSpot - 2, r.height + pad * 2);

  spotEl.style.display = 'block';
  spotEl.className = s.red ? 'fact-tour-spot is-red' : 'fact-tour-spot';
  spotEl.style.left = `${leftSpot}px`;
  spotEl.style.top = `${topSpot}px`;
  spotEl.style.width = `${wSpot}px`;
  spotEl.style.height = `${hSpot}px`;

  const cw = cardEl.offsetWidth || 410;
  const ch = cardEl.offsetHeight || 190;
  let left = r.right + 18;
  let top = r.top;
  if (left + cw > window.innerWidth - 16) {
    if (r.left - cw - 18 >= 16) {
      left = r.left - cw - 18;
    } else {
      left = Math.max(16, Math.min(r.left, window.innerWidth - cw - 16));
      top = r.bottom + 18;
      if (top + ch > window.innerHeight - 16) top = Math.max(16, r.top - ch - 18);
    }
  }
  cardEl.style.left = `${left}px`;
  cardEl.style.top = `${Math.max(16, Math.min(top, window.innerHeight - ch - 16))}px`;
}

function renderTour() {
  ensureTourNodes();
  const s = TOUR_STEPS[tourIdx];
  if (s.nav === 'admin') {
    if (typeof store.setDrawer === 'function') store.setDrawer(false);
    if (typeof store.setActiveAdminTab === 'function' && s.adminTab) store.setActiveAdminTab(s.adminTab);
    if (typeof store.setNavTab === 'function') store.setNavTab('admin');
  } else if (typeof store.setNavTab === 'function') {
    store.setNavTab(s.nav);
    if (s.openDrawer) {
      if (!store.state.activeChatId && store.state.chats && store.state.chats.size > 0 && typeof store.setActiveChat === 'function') {
        const firstId = store.state.chats.keys().next().value;
        if (firstId) store.setActiveChat(firstId);
      }
      if (typeof store.setDrawer === 'function') store.setDrawer(true, s.openDrawer);
    } else if (typeof store.setDrawer === 'function' && store.state.drawerOpen) {
      store.setDrawer(false);
    }
  }

  const tag = document.getElementById('factTourTag');
  tag.textContent = `Paso ${tourIdx + 1} de ${TOUR_STEPS.length}`;
  tag.className = s.red ? 'fact-tour-tag is-red' : 'fact-tour-tag';
  document.getElementById('factTourTitle').textContent = s.title;
  document.getElementById('factTourBody').textContent = s.body;
  document.getElementById('factTourPrev').style.visibility = tourIdx === 0 ? 'hidden' : 'visible';
  document.getElementById('factTourNext').textContent = tourIdx === TOUR_STEPS.length - 1 ? 'Finalizar' : 'Siguiente';

  cardEl.classList.add('is-open');
  ensureRailButtons();
  ensureChatEmergencyButton();
  requestAnimationFrame(() => setTimeout(positionTour, 90));
}

function startTour() { tourIdx = 0; tourActive = true; renderTour(); }
function closeTour() {
  tourActive = false;
  if (spotEl) spotEl.style.display = 'none';
  if (cardEl) cardEl.classList.remove('is-open');
  if (typeof store.setDrawer === 'function' && store.state.drawerOpen) store.setDrawer(false);
  try { sessionStorage.setItem(TOUR_DISMISSED_SESSION_KEY, '1'); } catch (_) {}
}

let welcomeBackdropEl = null;
function closeStartupPrompt(persistHide) {
  try {
    sessionStorage.setItem(TOUR_DISMISSED_SESSION_KEY, '1');
    if (persistHide) localStorage.setItem(TOUR_HIDE_STARTUP_KEY, '1');
  } catch (_) {}
  if (welcomeBackdropEl) {
    welcomeBackdropEl.remove();
    welcomeBackdropEl = null;
  }
}

function showTourStartupPrompt() {
  if (welcomeBackdropEl || tourActive) return;
  const backdrop = document.createElement('div');
  backdrop.id = 'factWelcomeBackdrop';
  backdrop.className = 'fact-welcome-backdrop';

  const card = document.createElement('div');
  card.className = 'fact-welcome-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Opción de Tour Guiado');

  const tag = document.createElement('div');
  tag.className = 'fact-tour-tag';
  tag.textContent = 'WAOS Control Center · Dra. Odette Noyola';

  const title = document.createElement('h2');
  title.className = 'fact-tour-title';
  title.textContent = '👋 Bienvenida a tu WAOS Control Center Clínico';

  const body = document.createElement('p');
  body.className = 'fact-tour-body';
  body.textContent = '¿Quieres iniciar el recorrido rápido de 7 pasos para conocer tus chats de pacientes, el código QR, las reglas clínicas, cómo activar los mensajes automáticos y el botón rojo de Parada de Emergencia?';

  const optLabel = document.createElement('label');
  optLabel.className = 'fact-welcome-check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = 'factTourHideCb';
  const cbText = document.createElement('span');
  cbText.textContent = 'No volver a mostrar esta opción al iniciar';
  optLabel.append(cb, cbText);

  const actions = document.createElement('div');
  actions.className = 'fact-tour-actions';

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'fact-tour-btn';
  skipBtn.textContent = 'Ir directo a los chats';
  skipBtn.addEventListener('click', () => closeStartupPrompt(cb.checked));

  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'fact-tour-btn is-primary';
  startBtn.textContent = '🧭 Iniciar Tour Guiado';
  startBtn.addEventListener('click', () => {
    closeStartupPrompt(cb.checked);
    startTour();
  });

  actions.append(skipBtn, startBtn);
  card.append(tag, title, body, optLabel, actions);
  backdrop.appendChild(card);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) closeStartupPrompt(cb.checked);
  });
  document.body.appendChild(backdrop);
  welcomeBackdropEl = backdrop;
}
function stepTour(d) {
  tourIdx += d;
  if (tourIdx >= TOUR_STEPS.length) return closeTour();
  if (tourIdx < 0) tourIdx = 0;
  renderTour();
}

let rafQueued = false;
function scheduleUiSync() {
  if (rafQueued) return;
  rafQueued = true;
  requestAnimationFrame(() => {
    rafQueued = false;
    ensureRailButtons();
    ensureChatEmergencyButton();
  });
}

function boot() {
  scheduleUiSync();

  for (const slice of ['activeChat', 'chats', 'nav', 'gateway', 'ws', 'theme', 'adminTab']) {
    store.subscribe(slice, () => setTimeout(scheduleUiSync, 30));
  }
  store.subscribe('nav', () => {
    if (tourActive) setTimeout(positionTour, 90);
  });

  setInterval(() => {
    if (
      !document.getElementById('factGlobalStopBtn') ||
      (store.state.activeChatId && (!document.getElementById('factEmergencyChatBtn') || !document.getElementById('odetteSurveyChatBtn')))
    ) {
      scheduleUiSync();
    }
  }, 1500);

  window.addEventListener('resize', positionTour);

  // Render cloud bridge uses HTTPS polling (no WS tunnel required -> silence reconnect banner)
  try { socket.stop(); } catch (_) {}
  store.setWs({ status: 'open', protocol: 'v1', lastEventTs: Date.now() });

  async function pollBridge() {
    try {
      const [stRes, syRes] = await Promise.all([fetch('/api/status'), fetch('/api/sync')]);
      if (stRes.ok) store.setGateway(await stRes.json());
      if (syRes.ok) {
        const sy = await syRes.json();
        if (Array.isArray(sy.chats) && sy.chats.length > 0) store.ingestChatsBatch(sy.chats);
      }
      store.setWs({ status: 'open', protocol: 'v1', lastEventTs: Date.now() });
    } catch (_) {}
  }
  setTimeout(pollBridge, 400);
  setInterval(pollBridge, 6000);

  try {
    const hideForever = localStorage.getItem(TOUR_HIDE_STARTUP_KEY) === '1';
    const dismissedNow = sessionStorage.getItem(TOUR_DISMISSED_SESSION_KEY) === '1';
    if (!hideForever && !dismissedNow) setTimeout(showTourStartupPrompt, 900);
  } catch (_) {}
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else setTimeout(boot, 200);
