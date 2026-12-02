/**
 * views/qr.js — WhatsApp Link & Cuentas (WDS 2026 Control Center view #10).
 *
 * - ZERO external CDN dependency: 100% offline pure-JS QR SVG encoder (generateQrMatrix / renderQrSvg).
 * - Session-safe controls per Blueprint WP-0:
 *   - "Refrescar QR" and "Reconectar sin borrar sesión" ALWAYS send { wipeAuth: false }.
 *   - The only auth wipe is the phone-confirmed danger zone (exact account number must be typed).
 * - Multi-Account manager (/api/accounts): list, add (optional secondary QR session), switch, delete
 *   (inline confirm; the primary account can never be deleted).
 *
 * Entry points:
 * - Legacy pane: initQrView({ onToast }) binds #waQrPane and follows store.state.navTab === 'qr'.
 * - Admin router (Task 8): mountQrView(container, { onToast }) / refreshQrView() / unmountQrView().
 */

import {
  fetchQrStatus,
  requestQrRefresh,
  requestSessionReset,
  fetchAccounts,
  addAccount,
  switchAccount,
  deleteAccount
} from '../api.js';
import { el, setChildren, svgIcon, createAvatarNode } from '../dom.js';
import { store } from '../store.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLL_MS = 5000;
const ACCOUNTS_IDLE_POLL_TICKS = 6; // 30s when no secondary account is pairing

let paneEl = null; // legacy #waQrPane
let legacyCtx = null;
let mountCtx = null;
let toastFn = () => {};
let mountToastFn = null;
let mountUnsubs = [];
let pollTimer = null;
let pollTick = 0;

/** Shared (module-level) state so legacy pane and mounted view stay consistent. */
const acctState = {
  loaded: false,
  loading: false,
  error: '',
  activeId: 'primary',
  list: [],
  busyIds: new Set(),
  pendingDeleteId: null
};
const addState = { name: '', phone: '', serverUrl: '', startQrSession: false, busy: false };
const actionBusy = { refreshQr: false, reconnect: false, check: false, wipe: false };
const dangerState = { open: false, confirmText: '' };

function toast(msg, isError = false) {
  const fn = mountToastFn || toastFn;
  try { fn(msg, isError); } catch (_) { /* ignore */ }
}

/* ==========================================================================
   Legacy pane entry point (kept for app.js compatibility)
   ========================================================================== */
export function initQrView({ onToast } = {}) {
  paneEl = document.getElementById('waQrPane');
  if (onToast) toastFn = onToast;
  if (!paneEl) return;

  store.subscribe('gateway', () => {
    if (store.state.navTab === 'qr') renderQrView();
  });
  store.subscribe('ops', () => {
    if (store.state.navTab === 'qr') renderQrView();
  });
  store.subscribe('nav', () => {
    const show = store.state.navTab === 'qr';
    paneEl.hidden = !show;
    if (show) {
      if (!legacyCtx || legacyCtx.root !== paneEl) legacyCtx = createQrContext(paneEl, { legacy: true });
      renderQrView();
      fetchQrStatus().catch(() => {});
      loadAccounts();
    }
  });
}

/* ==========================================================================
   Admin router entry points
   ========================================================================== */
export function mountQrView(container, { onToast } = {}) {
  if (!container) return;
  unmountQrView();
  mountToastFn = typeof onToast === 'function' ? onToast : null;
  mountCtx = createQrContext(container, { legacy: false });
  const rerender = () => renderQrView();
  mountUnsubs = [store.subscribe('gateway', rerender), store.subscribe('ops', rerender)];
  renderQrView();
  refreshQrView();
  pollTick = 0;
  pollTimer = setInterval(() => {
    if (!mountCtx || !mountCtx.root.isConnected) return;
    pollTick++;
    const gw = store.state.gateway;
    if (!isGatewayConnected(gw)) fetchQrStatus().catch(() => {});
    const pairing = acctState.list.some((a) => !a.isPrimary && (a.qr || /qr|initializ|waiting/i.test(String(a.status || ''))));
    if (pairing || pollTick % ACCOUNTS_IDLE_POLL_TICKS === 0) loadAccounts({ silent: true });
  }, POLL_MS);
}

export async function refreshQrView() {
  const results = await Promise.allSettled([fetchQrStatus(), loadAccounts()]);
  renderQrView();
  return results[0].status === 'fulfilled' ? results[0].value : null;
}

export function unmountQrView() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  for (const off of mountUnsubs) {
    try { off(); } catch (_) { /* ignore */ }
  }
  mountUnsubs = [];
  if (mountCtx) mountCtx.root.replaceChildren();
  mountCtx = null;
  mountToastFn = null;
  acctState.pendingDeleteId = null;
  dangerState.confirmText = '';
  dangerState.open = false;
}

/** Re-renders every live QR context (legacy pane and/or mounted admin view). */
export function renderQrView() {
  if (paneEl && !paneEl.hidden) {
    if (!legacyCtx || legacyCtx.root !== paneEl) legacyCtx = createQrContext(paneEl, { legacy: true });
    legacyCtx.update();
  }
  if (mountCtx) mountCtx.update();
}

/* ==========================================================================
   Accounts data
   ========================================================================== */
async function loadAccounts({ silent = false } = {}) {
  if (acctState.loading) return;
  acctState.loading = true;
  if (!silent) renderQrView();
  try {
    const { activeAccountId, accounts } = await fetchAccounts();
    acctState.list = Array.isArray(accounts) ? accounts : [];
    acctState.activeId = activeAccountId || 'primary';
    acctState.error = '';
    acctState.loaded = true;
  } catch (err) {
    acctState.error = err.message || 'Error al cargar cuentas';
  } finally {
    acctState.loading = false;
    renderQrView();
  }
}

function applyAccountsResponse(res) {
  if (res && Array.isArray(res.accounts)) {
    acctState.list = res.accounts;
    store.setOps({ accounts: res.accounts });
  }
  if (res && res.activeAccountId) acctState.activeId = res.activeAccountId;
}

function isGatewayConnected(gw) {
  return Boolean(gw && (gw.connected || gw.connectionStatus === 'ready'));
}

/* ==========================================================================
   View context (skeleton built once per container; regions re-rendered)
   ========================================================================== */
function createQrContext(root, { legacy }) {
  const statusHolder = el('div', { class: 'adm-form' });
  const accountsHolder = el('div', { class: 'adm-form' });
  const headerPill = el('span', { class: 'adm-pill' });

  const checkBtn = el('button', { type: 'button', class: 'wa-btn-secondary' },
    svgIcon('refresh', 15), el('span', { text: 'Verificar estado' }));
  checkBtn.addEventListener('click', async () => {
    if (actionBusy.check) return;
    actionBusy.check = true;
    checkBtn.disabled = true;
    try {
      await Promise.all([fetchQrStatus(), loadAccounts({ silent: true })]);
      toast('Estado verificado');
    } catch (err) {
      toast(`Error: ${err.message}`, true);
    } finally {
      actionBusy.check = false;
      checkBtn.disabled = false;
    }
  });

  const header = el('header', { class: 'adm-header' },
    legacy
      ? el('button', {
          type: 'button',
          class: 'wa-icon-btn wa-mobile-back',
          dataset: { action: 'nav-tab', tab: 'chats' },
          'aria-label': 'Volver a chats'
        }, svgIcon('chevronLeft', 22))
      : null,
    el('span', { class: 'adm-header-icon' }, svgIcon('qr', 20)),
    el('h2', { class: 'adm-title', text: 'WhatsApp Link & Cuentas' }),
    el('div', { class: 'adm-header-actions' }, headerPill, checkBtn)
  );

  /* --- Safe actions card (never wipes auth) --- */
  const refreshQrBtn = el('button', { type: 'button', class: 'wa-btn-secondary' },
    svgIcon('qr', 15), el('span', { text: 'Refrescar QR' }));
  refreshQrBtn.addEventListener('click', async () => {
    if (actionBusy.refreshQr) return;
    actionBusy.refreshQr = true;
    refreshQrBtn.disabled = true;
    try {
      await requestQrRefresh();
      toast('QR actualizado');
      setTimeout(() => fetchQrStatus().catch(() => {}), 1500);
    } catch (err) {
      toast(`Error: ${err.message}`, true);
    } finally {
      actionBusy.refreshQr = false;
      refreshQrBtn.disabled = false;
    }
  });

  const safeReconnectBtn = el('button', { type: 'button', class: 'wa-btn-secondary' },
    svgIcon('refresh', 15), el('span', { text: 'Reconectar sin borrar sesión' }));
  safeReconnectBtn.addEventListener('click', async () => {
    if (actionBusy.reconnect) return;
    actionBusy.reconnect = true;
    safeReconnectBtn.disabled = true;
    try {
      await requestSessionReset({ wipeAuth: false });
      toast('Reconexión segura solicitada (credenciales intactas)');
      setTimeout(() => fetchQrStatus().catch(() => {}), 2500);
    } catch (err) {
      toast(`Error: ${err.message}`, true);
    } finally {
      actionBusy.reconnect = false;
      safeReconnectBtn.disabled = false;
    }
  });

  const safeCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Acciones seguras' }),
      el('span', { class: 'adm-pill is-ok', text: 'wipeAuth: false' })
    ),
    el('p', { class: 'adm-card-sub', text: 'Ambas acciones conservan .wwebjs_auth; nunca cierran la sesión de WhatsApp.' }),
    el('div', { class: 'adm-toolbar' }, refreshQrBtn, safeReconnectBtn)
  );

  /* --- Danger zone (phone-confirmed auth wipe; the ONLY wipe path) --- */
  const dangerHint = el('span');
  const confirmInput = el('input', {
    type: 'text',
    class: 'adm-input',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Confirmación de número de cuenta'
  });
  const wipeBtn = el('button', { type: 'button', class: 'waos-btn-danger', disabled: true },
    svgIcon('trash', 15), el('span', { text: 'Desvincular y borrar .wwebjs_auth' }));
  const details = el('details', { class: 'waos-danger-details' },
    el('summary', { text: 'Zona de peligro: Desvincular sesión y limpiar .wwebjs_auth' }),
    el('div', { class: 'waos-danger-body' }, dangerHint, confirmInput, wipeBtn)
  );
  details.addEventListener('toggle', () => { dangerState.open = details.open; });

  const expectedConfirm = () => {
    const num = String(store.state.gateway.account?.number || '').replace(/\D/g, '');
    return num || 'DESVINCULAR';
  };
  const syncWipeBtn = () => {
    wipeBtn.disabled = actionBusy.wipe || confirmInput.value.trim() !== expectedConfirm();
  };
  confirmInput.addEventListener('input', () => {
    dangerState.confirmText = confirmInput.value;
    syncWipeBtn();
  });
  wipeBtn.addEventListener('click', async () => {
    const expected = expectedConfirm();
    if (confirmInput.value.trim() !== expected || actionBusy.wipe) return;
    actionBusy.wipe = true;
    syncWipeBtn();
    try {
      await requestSessionReset({ wipeAuth: true, confirm: expected });
      toast('Reinicio con limpieza de sesión enviado');
      confirmInput.value = '';
      dangerState.confirmText = '';
      setTimeout(() => fetchQrStatus().catch(() => {}), 3000);
    } catch (err) {
      toast(`Bloqueado o error: ${err.message}`, true);
    } finally {
      actionBusy.wipe = false;
      syncWipeBtn();
    }
  });

  /* --- Add-account card (inputs persist across re-renders) --- */
  const addCard = buildAddAccountCard();

  const body = el('div', { class: 'adm-body' },
    el('div', { class: 'adm-grid adm-grid--2' },
      el('div', { class: 'adm-form' }, statusHolder, safeCard, details),
      el('div', { class: 'adm-form' }, accountsHolder, addCard)
    )
  );
  setChildren(root, header, body);

  return {
    root,
    update() {
      const gw = store.state.gateway;
      const connected = isGatewayConnected(gw);
      headerPill.className = connected ? 'adm-pill is-ok' : gw.qr ? 'adm-pill is-warn' : 'adm-pill is-error';
      headerPill.textContent = connected ? 'Vinculado' : gw.qr ? 'Esperando escaneo' : (gw.connectionStatus || 'initializing');

      setChildren(statusHolder, buildStatusCard(gw));
      setChildren(accountsHolder, buildAccountsCard());

      const expected = expectedConfirm();
      dangerHint.textContent = `Esta acción cierra la sesión actual de WhatsApp y exige re-escanear QR. Escribe "${expected}" para habilitar.`;
      confirmInput.placeholder = `Escribe "${expected}" para confirmar`;
      if (document.activeElement !== confirmInput && confirmInput.value !== dangerState.confirmText) {
        confirmInput.value = dangerState.confirmText;
      }
      if (details.open !== dangerState.open) details.open = dangerState.open;
      syncWipeBtn();
      addCard.sync();
    }
  };
}

function buildStatusCard(gw) {
  const connected = isGatewayConnected(gw);
  const acctName = gw.account?.name || 'WhatsApp Conectado';
  const acctNumber = String(gw.account?.number || '').replace(/\D/g, '');

  if (connected) {
    return el('section', { class: 'adm-card' },
      el('div', { class: 'adm-card-head' },
        el('h3', { class: 'adm-card-title', text: 'Sesión activa' }),
        el('span', { class: 'adm-pill is-ok', text: 'Conectado' })
      ),
      el('div', { class: 'adm-cell-user' },
        createAvatarNode({ chatId: acctNumber ? `${acctNumber}@c.us` : 'primary', name: acctName, size: 'lg' }),
        el('div', {},
          el('div', { class: 'adm-cell-name', text: acctName }),
          acctNumber ? el('div', { class: 'adm-cell-sub is-mono', text: `+${acctNumber}` }) : null
        )
      ),
      el('p', { class: 'adm-card-sub', text: 'La sesión de WhatsApp Web está vinculada y operando normalmente.' })
    );
  }

  if (gw.qr) {
    const qrBox = el('div', { class: 'waos-qr-box' });
    if (String(gw.qr).startsWith('data:image/')) {
      qrBox.appendChild(el('img', { src: gw.qr, alt: 'Código QR de WhatsApp', width: '256', height: '256' }));
    } else {
      qrBox.appendChild(renderQrSvg(String(gw.qr), 256));
    }
    return el('section', { class: 'adm-card' },
      el('div', { class: 'adm-card-head' },
        el('h3', { class: 'adm-card-title', text: 'Escanea con WhatsApp' }),
        el('span', { class: 'adm-pill is-warn', text: 'Esperando escaneo' })
      ),
      qrBox,
      el('ol', { class: 'waos-qr-steps' },
        el('li', { text: 'Abre WhatsApp en tu teléfono.' }),
        el('li', { text: 'Ve a Dispositivos vinculados > Vincular un dispositivo.' }),
        el('li', { text: 'Apunta la cámara a este código QR.' })
      )
    );
  }

  const prog = gw.loadingProgress
    ? ` (${gw.loadingProgress.percent || 0}% - ${gw.loadingProgress.message || ''})`
    : '';
  const pct = Math.max(0, Math.min(100, Number(gw.loadingProgress?.percent) || 0));
  return el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Estado de conexión' }),
      el('span', { class: 'adm-pill is-warn', text: gw.connectionStatus || 'initializing' })
    ),
    gw.loadingProgress
      ? el('div', { class: 'adm-progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' },
          el('div', { class: 'adm-progress-fill', style: { '--progress': `${pct}%` } }))
      : null,
    el('p', {
      class: 'adm-card-sub',
      text: gw.lastError
        ? `Último aviso: ${gw.lastError}`
        : `Sincronizando sesión (${gw.connectionStatus || 'initializing'})${prog}... Usa "Refrescar QR" o "Reconectar" para reconectar sin borrar credenciales.`
    })
  );
}

function accountStatusPill(acc) {
  const st = String(acc.status || '').toLowerCase();
  if (acc.connected || st === 'ready') return el('span', { class: 'adm-pill is-ok', text: 'Conectada' });
  if (st.startsWith('error')) return el('span', { class: 'adm-pill is-error', text: 'Error', title: String(acc.status) });
  if (/qr|waiting|initializ/.test(st)) return el('span', { class: 'adm-pill is-warn', text: st === 'qr_ready' ? 'QR listo' : 'Vinculando' });
  return el('span', { class: 'adm-pill', text: st || 'standby' });
}

function buildAccountsCard() {
  const head = el('div', { class: 'adm-card-head' },
    el('h3', { class: 'adm-card-title', text: 'Cuentas WAOS' }),
    acctState.loading ? el('span', { class: 'adm-pill', text: 'Cargando…' }) : el('span', { class: 'adm-pill', text: `${acctState.list.length}` })
  );

  if (!acctState.loaded) {
    return el('section', { class: 'adm-card' }, head,
      acctState.error
        ? el('p', { class: 'adm-card-sub', text: `No se pudieron cargar las cuentas: ${acctState.error}` })
        : el('p', { class: 'adm-card-sub', text: 'Cargando cuentas…' })
    );
  }

  const rows = [];
  for (const acc of acctState.list) {
    if (!acc || !acc.id) continue;
    const isActive = acc.isActive || acc.id === acctState.activeId;
    const busy = acctState.busyIds.has(acc.id);
    const actions = el('div', { class: 'adm-toolbar' });

    if (!isActive) {
      const useBtn = el('button', { type: 'button', class: 'wa-btn-secondary', disabled: busy, text: 'Usar' });
      useBtn.addEventListener('click', () => onSwitchAccount(acc));
      actions.appendChild(useBtn);
    }
    if (!acc.isPrimary && acc.id !== 'primary') {
      const delBtn = el('button', {
        type: 'button',
        class: 'wa-icon-btn wa-icon-btn--sm',
        disabled: busy,
        title: 'Eliminar cuenta',
        'aria-label': `Eliminar cuenta ${acc.name || acc.id}`
      }, svgIcon('trash', 16));
      delBtn.addEventListener('click', () => {
        acctState.pendingDeleteId = acc.id;
        renderQrView();
      });
      actions.appendChild(delBtn);
    }

    rows.push(el('tr', { class: isActive ? 'is-selected' : null },
      el('td', {},
        el('div', { class: 'adm-cell-user' },
          createAvatarNode({ chatId: acc.wid || acc.id, name: acc.name || acc.id, size: 'sm' }),
          el('div', {},
            el('div', { class: 'adm-cell-name', text: acc.name || acc.id }),
            el('div', { class: 'adm-cell-sub is-mono', text: acc.phone || '—' })
          )
        )
      ),
      el('td', {},
        el('div', { class: 'adm-toolbar' },
          accountStatusPill(acc),
          isActive ? el('span', { class: 'adm-pill is-ai', text: 'Activa' }) : null,
          acc.isPrimary ? el('span', { class: 'adm-pill', text: 'Principal' }) : null
        )
      ),
      el('td', { class: 'is-num' }, actions)
    ));

    if (acctState.pendingDeleteId === acc.id) {
      const cancelBtn = el('button', { type: 'button', class: 'wa-btn-secondary', text: 'Cancelar' });
      cancelBtn.addEventListener('click', () => {
        acctState.pendingDeleteId = null;
        renderQrView();
      });
      const confirmBtn = el('button', { type: 'button', class: 'waos-btn-danger', disabled: busy },
        svgIcon('trash', 15), el('span', { text: 'Eliminar cuenta' }));
      confirmBtn.addEventListener('click', () => onDeleteAccount(acc));
      rows.push(el('tr', {},
        el('td', { colspan: '3' },
          el('div', { class: 'waos-danger-details', role: 'alertdialog', 'aria-label': 'Confirmar eliminación de cuenta' },
            el('div', { class: 'waos-danger-body' },
              el('span', { text: `¿Eliminar "${acc.name || acc.id}"? Se detendrá su sesión secundaria y se quitará del registro (la cuenta principal no se toca).` }),
              el('div', { class: 'adm-toolbar' }, cancelBtn, confirmBtn)
            )
          )
        )
      ));
    }

    if (!acc.isPrimary && acc.qr && !acc.connected) {
      const qrBox = el('div', { class: 'waos-qr-box' });
      qrBox.appendChild(String(acc.qr).startsWith('data:image/')
        ? el('img', { src: acc.qr, alt: `QR de ${acc.name || acc.id}`, width: '200', height: '200' })
        : renderQrSvg(String(acc.qr), 200));
      rows.push(el('tr', {},
        el('td', { colspan: '3' },
          el('p', { class: 'adm-card-sub', text: `Escanea para vincular "${acc.name || acc.id}" (Dispositivos vinculados > Vincular un dispositivo).` }),
          qrBox
        )
      ));
    }
  }

  return el('section', { class: 'adm-card' }, head,
    acctState.error ? el('p', { class: 'adm-card-sub', text: `Aviso: ${acctState.error}` }) : null,
    rows.length === 0
      ? el('div', { class: 'adm-empty' }, svgIcon('groups', 28), el('span', { text: 'Sin cuentas registradas' }))
      : el('div', { class: 'adm-table-wrap' },
          el('table', { class: 'adm-table' },
            el('thead', {}, el('tr', {},
              el('th', { text: 'Cuenta' }),
              el('th', { text: 'Estado' }),
              el('th', { class: 'is-num', text: 'Acciones' })
            )),
            el('tbody', {}, rows)
          )
        ),
    el('p', { class: 'adm-card-sub', text: 'Cambiar de cuenta solo selecciona la cuenta activa del panel; no desvincula ni borra ninguna sesión.' })
  );
}

function buildAddAccountCard() {
  const nameInput = el('input', { type: 'text', class: 'adm-input', placeholder: 'Cuenta Secundaria', maxlength: '80', autocomplete: 'off' });
  const phoneInput = el('input', { type: 'tel', class: 'adm-input', placeholder: '+52 1 33 1234 5678 (opcional)', maxlength: '32', autocomplete: 'off' });
  const serverInput = el('input', { type: 'url', class: 'adm-input', placeholder: 'http://host:puerto (opcional)', maxlength: '200', autocomplete: 'off' });
  const qrCheck = el('input', { type: 'checkbox' });
  const submitBtn = el('button', { type: 'submit', class: 'wa-btn-primary' }, svgIcon('plus', 15), el('span', { text: 'Agregar cuenta' }));

  nameInput.addEventListener('input', () => { addState.name = nameInput.value; });
  phoneInput.addEventListener('input', () => { addState.phone = phoneInput.value; });
  serverInput.addEventListener('input', () => { addState.serverUrl = serverInput.value; });
  qrCheck.addEventListener('change', () => { addState.startQrSession = qrCheck.checked; });

  const form = el('form', { class: 'adm-form', novalidate: true },
    el('div', { class: 'adm-form-row' },
      el('label', { class: 'adm-label' }, el('span', { text: 'Nombre' }), nameInput),
      el('label', { class: 'adm-label' }, el('span', { text: 'Teléfono' }), phoneInput)
    ),
    el('label', { class: 'adm-label' }, el('span', { text: 'Servidor WAOS' }), serverInput),
    el('label', { class: 'adm-switch-row' },
      qrCheck,
      el('span', { class: 'adm-switch-text' },
        el('span', { text: 'Iniciar sesión QR secundaria ahora' }),
        el('span', { class: 'adm-card-sub', text: 'Arranca un navegador headless adicional en el gateway; el QR aparecerá en la lista.' })
      )
    ),
    el('div', { class: 'adm-card-foot' }, submitBtn)
  );

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (addState.busy) return;
    const name = addState.name.trim();
    if (!name) {
      toast('Escribe un nombre para la cuenta', true);
      nameInput.focus();
      return;
    }
    const serverUrl = addState.serverUrl.trim();
    if (serverUrl && !/^https?:\/\//i.test(serverUrl)) {
      toast('El servidor debe iniciar con http:// o https://', true);
      serverInput.focus();
      return;
    }
    addState.busy = true;
    submitBtn.disabled = true;
    try {
      const res = await addAccount({ name, phone: addState.phone.trim(), serverUrl, startQrSession: addState.startQrSession });
      applyAccountsResponse(res);
      addState.name = '';
      addState.phone = '';
      addState.serverUrl = '';
      addState.startQrSession = false;
      nameInput.value = '';
      phoneInput.value = '';
      serverInput.value = '';
      qrCheck.checked = false;
      toast(`Cuenta "${name}" agregada`);
      renderQrView();
      setTimeout(() => loadAccounts({ silent: true }), 2500);
    } catch (err) {
      toast(`Error al agregar cuenta: ${err.message}`, true);
    } finally {
      addState.busy = false;
      submitBtn.disabled = false;
    }
  });

  const card = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Agregar cuenta' })
    ),
    form
  );
  card.sync = () => {
    if (document.activeElement !== nameInput) nameInput.value = addState.name;
    if (document.activeElement !== phoneInput) phoneInput.value = addState.phone;
    if (document.activeElement !== serverInput) serverInput.value = addState.serverUrl;
    qrCheck.checked = addState.startQrSession;
    submitBtn.disabled = addState.busy;
  };
  return card;
}

async function onSwitchAccount(acc) {
  if (acctState.busyIds.has(acc.id)) return;
  acctState.busyIds.add(acc.id);
  renderQrView();
  try {
    const res = await switchAccount(acc.id);
    applyAccountsResponse(res);
    toast(`Cuenta activa: ${acc.name || acc.id}`);
  } catch (err) {
    toast(`Error al cambiar de cuenta: ${err.message}`, true);
  } finally {
    acctState.busyIds.delete(acc.id);
    renderQrView();
  }
}

async function onDeleteAccount(acc) {
  if (acc.isPrimary || acc.id === 'primary' || acctState.busyIds.has(acc.id)) return;
  acctState.busyIds.add(acc.id);
  renderQrView();
  try {
    const res = await deleteAccount(acc.id);
    applyAccountsResponse(res);
    if (!res || !Array.isArray(res.accounts)) acctState.list = acctState.list.filter((a) => a.id !== acc.id);
    acctState.pendingDeleteId = null;
    toast(`Cuenta "${acc.name || acc.id}" eliminada`);
  } catch (err) {
    toast(`Error al eliminar cuenta: ${err.message}`, true);
  } finally {
    acctState.busyIds.delete(acc.id);
    renderQrView();
  }
}

/* ==========================================================================
   Self-Hosted Pure-JS QR Code Generator (ISO/IEC 18004 Byte Mode, ECC-L, V1..V16)
   ========================================================================== */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return res;
}

const QR_L_TABLE = {
  1:  [19,   7,  [[1, 19]], []],
  2:  [34,   10, [[1, 34]], [6, 18]],
  3:  [55,   15, [[1, 55]], [6, 22]],
  4:  [80,   20, [[1, 80]], [6, 26]],
  5:  [108,  26, [[1, 108]], [6, 30]],
  6:  [136,  18, [[2, 68]], [6, 34]],
  7:  [156,  20, [[2, 78]], [6, 22, 38]],
  8:  [194,  24, [[2, 97]], [6, 24, 42]],
  9:  [232,  30, [[2, 116]], [6, 26, 46]],
  10: [274,  18, [[2, 68], [2, 69]], [6, 28, 50]],
  11: [324,  20, [[4, 81]], [6, 30, 54]],
  12: [370,  24, [[2, 92], [2, 93]], [6, 32, 58]],
  13: [428,  26, [[4, 107]], [6, 34, 62]],
  14: [461,  30, [[3, 115], [1, 116]], [6, 26, 46, 66]],
  15: [523,  22, [[5, 87], [1, 88]], [6, 26, 48, 70]],
  16: [589,  24, [[5, 98], [1, 99]], [6, 26, 50, 74]]
};

export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let version = 0;
  for (let v = 1; v <= 16; v++) {
    const countBits = v < 10 ? 8 : 16;
    const capBits = QR_L_TABLE[v][0] * 8;
    if (4 + countBits + bytes.length * 8 <= capBits) {
      version = v;
      break;
    }
  }
  if (!version) throw new Error('Payload QR excede capacidad V16');

  const [totalData, ecLen, blockSpec, alignPos] = QR_L_TABLE[version];
  const size = version * 4 + 17;

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataCw.push(val);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataCw.length < totalData) {
    dataCw.push(padBytes[padIdx]);
    padIdx ^= 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, cwLen] of blockSpec) {
    for (let b = 0; b < count; b++) {
      const slice = dataCw.slice(offset, offset + cwLen);
      offset += cwLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecLen));
    }
  }

  const finalBytes = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const blk of ecBlocks) finalBytes.push(blk[i]);
  }

  const mat = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mat[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark =
          dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r0 + dr, c0 + dc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  for (const r of alignPos) {
    for (const c of alignPos) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  const maskId = 0;
  let bitIdx = 0;
  const totalBits = finalBytes.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = (((size - 1 - right) >> 1) % 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (finalBytes[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        if ((r + c) % 2 === 0) bit ^= 1;
        mat[r][c] = bit;
      }
    }
  }

  const fmtData = (0b01 << 3) | maskId;
  let fmtRem = fmtData;
  for (let i = 0; i < 10; i++) fmtRem = (fmtRem << 1) ^ ((fmtRem >>> 9) * 0x537);
  const fmtBits = ((fmtData << 10) | fmtRem) ^ 0x5412;

  for (let i = 0; i <= 5; i++) setFunc(8, i, Boolean((fmtBits >>> (14 - i)) & 1));
  setFunc(8, 7, Boolean((fmtBits >>> 8) & 1));
  setFunc(8, 8, Boolean((fmtBits >>> 7) & 1));
  setFunc(7, 8, Boolean((fmtBits >>> 6) & 1));
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, Boolean((fmtBits >>> (14 - i)) & 1));

  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, Boolean((fmtBits >>> i) & 1));
  for (let i = 8; i < 15; i++) setFunc(size - 15 + i, 8, Boolean((fmtBits >>> i) & 1));

  return mat;
}

export function renderQrSvg(qrText, pixelSize = 256) {
  try {
    const mat = generateQrMatrix(qrText);
    const quiet = 4;
    const dim = mat.length + quiet * 2;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
    svg.setAttribute('width', String(pixelSize));
    svg.setAttribute('height', String(pixelSize));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Código QR de WhatsApp');
    svg.setAttribute('shape-rendering', 'crispEdges');

    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('width', String(dim));
    bg.setAttribute('height', String(dim));
    bg.setAttribute('fill', '#FFFFFF');
    svg.appendChild(bg);

    let d = '';
    for (let r = 0; r < mat.length; r++) {
      for (let c = 0; c < mat.length; c++) {
        if (mat[r][c]) {
          d += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', '#111B21');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  } catch (err) {
    return el('div', {
      class: 'waos-qr-error',
      text: `No se pudo renderizar el QR: ${err.message}`
    });
  }
}
