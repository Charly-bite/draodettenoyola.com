/**
 * views/admin/benchmarks.js — Benchmarks LLM (10 preguntas × modelos cloud + local).
 *
 * - Run full suite / single model (explicit inline confirm — it spends provider quota).
 * - Live progress banner + polling (2.5 s) while `running`, cleared on unmount.
 * - Leaderboard (sortable), latency + quality/score inline SVG charts (charts.js).
 * - 10-question inspector (model × question filter).
 * - Live log console: progress transitions from polling + WS `benchmark_*` lines
 *   (handleBenchmarkWsEvent, routed by the admin router).
 *
 * Endpoints: GET /api/benchmarks, POST /api/benchmarks/run { models: string[] | null }.
 */

import { fetchBenchmarks, runBenchmarks } from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';
import { renderSvgMultiBarChart } from './charts.js';
import { fetchSuggestionsModel } from '../../productivity.js';

const POLL_MS = 2500;
const MAX_LOG_LINES = 400;

let rootEl = null;
let toast = () => {};
let selectModel = null;
let pollTimer = null;
let confirmTimer = null;
let loadSeq = 0;

const slots = {};
const state = {
  data: null,
  sortBy: 'overall',
  inspectModel: null,
  inspectQuestion: 'ALL',
  pendingConfirm: null,
  logLines: [],
  lastProgressKey: '',
  defaultModel: 'auto'
};

/** Best benchmarked model that can serve suggestions (CLI models are benchmark-only). */
function recommendedKey() {
  let best = null;
  for (const m of models()) {
    const b = m.benchmark;
    if (!b || m.cli || m.benchmarkOnly || b.successCount < 8) continue;
    if (!best || b.overallScore > best.benchmark.overallScore) best = m;
  }
  return best ? best.key : null;
}

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */
function nowStamp() {
  return new Date().toLocaleTimeString('es-MX', { hour12: false });
}

function shortName(name) {
  return String(name || '').replace(/\s*\([^)]*\)/g, '').trim() || String(name || '');
}

function appendLog(text, level = '') {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines) state.logLines.push({ ts: nowStamp(), text: line, level });
  if (state.logLines.length > MAX_LOG_LINES) state.logLines.splice(0, state.logLines.length - MAX_LOG_LINES);
  renderLogs();
}

function models() {
  return Array.isArray(state.data?.models) ? state.data.models : [];
}

function sortedModels() {
  const list = [...models()];
  const by = state.sortBy;
  return list.sort((a, b) => {
    const ba = a.benchmark;
    const bb = b.benchmark;
    if (!ba && !bb) return 0;
    if (!ba) return 1;
    if (!bb) return -1;
    if (by === 'latency') {
      if (!ba.successCount) return 1;
      if (!bb.successCount) return -1;
      return (ba.avgLatencyMs || 0) - (bb.avgLatencyMs || 0);
    }
    if (by === 'quality') return (bb.avgQualityScore || 0) - (ba.avgQualityScore || 0) || (ba.avgLatencyMs || 0) - (bb.avgLatencyMs || 0);
    if (by === 'tps') return (bb.avgTokensPerSec || 0) - (ba.avgTokensPerSec || 0);
    return (bb.overallScore || 0) - (ba.overallScore || 0) || (ba.avgLatencyMs || 0) - (bb.avgLatencyMs || 0);
  });
}

function kpi(label, value, sub) {
  return el('div', { class: 'adm-kpi' },
    el('span', { class: 'adm-kpi-label', text: label }),
    el('span', { class: 'adm-kpi-value', text: value }),
    el('span', { class: 'adm-kpi-delta', text: sub })
  );
}

/* --------------------------------------------------------------------------
   Sections
   -------------------------------------------------------------------------- */
function renderConfirm() {
  if (!slots.confirm) return;
  const p = state.pendingConfirm;
  if (!p) { slots.confirm.hidden = true; slots.confirm.replaceChildren(); return; }
  slots.confirm.hidden = false;
  setChildren(slots.confirm,
    el('div', { class: 'adm-card-head' },
      svgIcon('alert', 18),
      el('strong', { class: 'adm-card-title', text: 'Confirmar ejecución' })
    ),
    el('div', { class: 'adm-card-sub', text: p.message }),
    el('div', { class: 'adm-card-foot' },
      el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'bench-confirm-no' }, text: 'Cancelar' }),
      el('button', { type: 'button', class: 'wa-btn-primary', dataset: { admAction: 'bench-confirm-yes' }, text: p.confirmLabel || 'Ejecutar' })
    )
  );
}

function askConfirm(message, run, confirmLabel) {
  state.pendingConfirm = { message, run, confirmLabel };
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => { state.pendingConfirm = null; renderConfirm(); }, 20000);
  renderConfirm();
}

function renderBanner() {
  if (!slots.banner) return;
  const d = state.data;
  if (!d || !d.running) { slots.banner.hidden = true; slots.banner.replaceChildren(); return; }
  const p = d.progress || {};
  const pct = p.totalSteps > 0 ? Math.round((p.completedSteps / p.totalSteps) * 100) : 5;
  const fill = el('div', { class: 'adm-progress-fill' });
  fill.style.setProperty('--progress', `${pct}%`);
  slots.banner.hidden = false;
  setChildren(slots.banner,
    el('div', { class: 'adm-card-head' },
      el('span', { class: 'adm-pill is-ai', text: 'En ejecución' }),
      el('span', { class: 'adm-card-sub', text: `${p.currentModel || 'Modelo'} (${p.currentQuestion || 'Q1'}) — ${p.completedSteps || 0}/${p.totalSteps || 0} pruebas (${pct}%)` })
    ),
    el('div', { class: 'adm-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, fill)
  );
}

function renderKpis() {
  if (!slots.kpis) return;
  const d = state.data || {};
  const tested = models().filter((m) => m.benchmark && m.benchmark.successCount > 0);
  const cloud = tested.filter((m) => m.type === 'cloud');
  const local = tested.find((m) => m.type === 'local');
  const fastest = [...cloud].sort((a, b) => a.benchmark.avgLatencyMs - b.benchmark.avgLatencyMs)[0];
  const quality = [...tested].sort((a, b) => b.benchmark.avgQualityScore - a.benchmark.avgQualityScore || a.benchmark.avgLatencyMs - b.benchmark.avgLatencyMs)[0];
  const best = [...tested].sort((a, b) => b.benchmark.overallScore - a.benchmark.overallScore)[0];
  const updated = d.updatedAt ? new Date(d.updatedAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : '';
  setChildren(slots.kpis,
    kpi('Más rápido (cloud)', fastest ? `${fastest.benchmark.avgLatencyMs} ms` : '—', fastest ? `${shortName(fastest.name)} · ${fastest.benchmark.avgTokensPerSec} tok/s` : 'Sin datos'),
    kpi('Mejor calidad', quality ? `${quality.benchmark.avgQualityScore}%` : '—', quality ? `${shortName(quality.name)} · ${quality.benchmark.successCount}/${quality.benchmark.questionsCount || 10} OK` : 'Sin datos'),
    kpi('Local (GPU)', local ? `${(local.benchmark.avgLatencyMs / 1000).toFixed(1)} s · ${local.benchmark.avgQualityScore}%` : (d.running ? 'En cola…' : 'Pendiente'),
      local ? `${local.benchmark.avgTokensPerSec} tok/s · ${local.benchmark.successCount}/${local.benchmark.questionsCount || 10} OK` : 'Ollama local'),
    kpi('Ganador global', best ? shortName(best.name) : '—', best ? `Score ${best.benchmark.overallScore}/100${updated ? ` · ${updated}` : ''}` : 'Ejecuta el benchmark para clasificar')
  );
  if (slots.runAll) {
    slots.runAll.disabled = Boolean(d.running);
    slots.runAllLabel.textContent = d.running ? 'Ejecutando…' : 'Ejecutar suite completa';
  }
}

function renderTable() {
  if (!slots.table) return;
  const list = sortedModels();
  if (list.length === 0) {
    setChildren(slots.table, el('div', { class: 'adm-empty', text: 'No hay modelos configurados para benchmark.' }));
    return;
  }
  const running = Boolean(state.data?.running);
  const recKey = recommendedKey();
  const rows = list.map((m, idx) => {
    const b = m.benchmark;
    const selected = m.key === state.inspectModel;
    const inUse = m.key === state.defaultModel;
    const isRecommended = m.key === recKey;
    const typeLabel = m.type === 'local' ? 'Local GPU' : (m.cli === 'claude' ? 'Claude Code' : (m.cli === 'agy' ? 'Antigravity CLI' : 'Cloud'));
    const actions = el('td', { class: 'is-num' },
      b ? el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'bench-inspect', key: m.key }, text: 'Ver 10 Qs' }) : null,
      selectModel && !m.cli && !m.benchmarkOnly && !inUse
        ? el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'bench-use', key: m.key }, title: 'Usar este modelo por defecto para las sugerencias y los resúmenes', text: 'Usar para sugerencias' })
        : null,
      el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'bench-run-one', key: m.key }, disabled: running, text: b ? 'Re-ejecutar' : 'Probar' })
    );
    const nameCell = el('td', null,
      el('div', { class: 'adm-cell-name' },
        el('span', { text: m.name || m.key }),
        inUse ? el('span', { class: 'adm-pill is-ok', text: 'En uso' }) : null,
        isRecommended ? el('span', { class: 'adm-pill', title: 'Mejor score global con al menos 8/10 respuestas válidas', text: 'Recomendado' }) : null
      ),
      el('div', { class: 'adm-cell-sub', text: m.modelId || '', title: m.description || '' })
    );
    const typeCell = el('td', null,
      el('span', { class: m.type === 'local' ? 'adm-pill is-warn' : 'adm-pill', text: typeLabel }),
      el('div', { class: 'adm-cell-sub', text: m.provider || '' })
    );
    if (!b) {
      return el('tr', { class: selected ? 'is-selected' : null },
        el('td', { class: 'is-mono', text: `#${idx + 1}` }),
        nameCell, typeCell,
        el('td', { class: 'is-mono', text: m.contextWindow || '' }),
        el('td', { colspan: '5', class: 'adm-cell-sub', text: 'En espera de ejecución…' }),
        actions
      );
    }
    const passCls = b.successCount >= 9 ? 'adm-pill is-ok' : (b.successCount >= 5 ? 'adm-pill is-warn' : 'adm-pill is-error');
    return el('tr', { class: selected ? 'is-selected' : null },
      el('td', { class: 'is-mono', text: `#${idx + 1}` }),
      nameCell, typeCell,
      el('td', { class: 'is-mono', text: m.contextWindow || '' }),
      el('td', null, el('span', { class: passCls, text: `${b.successCount}/${b.questionsCount} (${b.successRatePct}%)` })),
      el('td', { class: 'is-num is-mono' },
        el('div', { text: b.avgLatencyMs > 0 ? `${b.avgLatencyMs} ms` : '—' }),
        el('div', { class: 'adm-cell-sub', text: `min ${b.minLatencyMs} / max ${b.maxLatencyMs}` })
      ),
      el('td', { class: 'is-num is-mono', text: `${b.avgTokensPerSec} tok/s` }),
      el('td', { class: 'is-num is-mono', text: `${b.avgQualityScore}%` }),
      el('td', { class: 'is-num is-mono', text: `${b.overallScore} pts` }),
      actions
    );
  });
  setChildren(slots.table,
    el('table', { class: 'adm-table' },
      el('thead', null, el('tr', null,
        el('th', { text: '#' }), el('th', { text: 'Modelo' }), el('th', { text: 'Tipo' }), el('th', { text: 'Contexto' }),
        el('th', { text: 'Éxito' }), el('th', { class: 'is-num', text: 'Latencia' }), el('th', { class: 'is-num', text: 'Velocidad' }),
        el('th', { class: 'is-num', text: 'Calidad' }), el('th', { class: 'is-num', text: 'Score' }), el('th', { class: 'is-num', text: 'Acciones' })
      )),
      el('tbody', null, ...rows)
    )
  );
}

function renderCharts() {
  if (!slots.charts) return;
  const active = sortedModels().filter((m) => m.benchmark && m.benchmark.successCount > 0);
  if (active.length === 0) {
    setChildren(slots.charts, el('div', { class: 'adm-empty', text: 'Las gráficas aparecen cuando al menos un modelo completa pruebas.' }));
    return;
  }
  const labels = active.map((m) => shortName(m.name));
  setChildren(slots.charts,
    el('section', { class: 'adm-card' },
      el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Latencia promedio (menor es mejor)' })),
      renderSvgMultiBarChart({
        labels,
        orientation: 'horizontal',
        unit: 'ms',
        title: 'Latencia promedio por modelo',
        legend: false,
        series: [{ name: 'Latencia', values: active.map((m) => m.benchmark.avgLatencyMs), seriesIndex: 1 }]
      })
    ),
    el('section', { class: 'adm-card' },
      el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Calidad & score global' })),
      renderSvgMultiBarChart({
        labels,
        orientation: 'horizontal',
        max: 100,
        title: 'Calidad y score global por modelo',
        series: [
          { name: 'Calidad (%)', values: active.map((m) => m.benchmark.avgQualityScore), seriesIndex: 0 },
          { name: 'Score (0-100)', values: active.map((m) => m.benchmark.overallScore), seriesIndex: 3 }
        ]
      })
    )
  );
}

function renderInspector() {
  if (!slots.inspector) return;
  const list = models();
  const questions = Array.isArray(state.data?.questions) ? state.data.questions : [];
  if (!state.inspectModel || !list.some((m) => m.key === state.inspectModel)) {
    const firstTested = list.find((m) => m.benchmark);
    state.inspectModel = (firstTested || list[0] || {}).key || null;
  }
  const modelSel = el('select', { class: 'adm-select', dataset: { admInput: 'bench-model' }, 'aria-label': 'Modelo a inspeccionar' },
    ...list.map((m) => el('option', {
      value: m.key,
      text: `${m.name}${m.benchmark ? ` (${m.benchmark.avgLatencyMs} ms · ${m.benchmark.avgQualityScore}%)` : ' (sin datos)'}`
    }))
  );
  modelSel.value = state.inspectModel || '';
  const qSel = el('select', { class: 'adm-select', dataset: { admInput: 'bench-question' }, 'aria-label': 'Pregunta' },
    el('option', { value: 'ALL', text: `Todas las preguntas (${questions.length || 10})` }),
    ...questions.map((q) => el('option', { value: q.id, text: `${q.id} — ${q.category || ''}` }))
  );
  qSel.value = state.inspectQuestion;

  const target = list.find((m) => m.key === state.inspectModel);
  let results;
  if (!target || !target.benchmark || !Array.isArray(target.benchmark.results)) {
    results = [el('div', { class: 'adm-empty', text: 'Selecciona un modelo con pruebas completadas o ejecuta el benchmark.' })];
  } else {
    const filtered = state.inspectQuestion === 'ALL'
      ? target.benchmark.results
      : target.benchmark.results.filter((r) => r.questionId === state.inspectQuestion);
    results = filtered.map((r) => {
      const q = questions.find((x) => x.id === r.questionId) || {};
      return el('div', { class: 'adm-card' },
        el('div', { class: 'adm-toolbar' },
          el('span', { class: 'adm-pill', text: r.questionId || '?' }),
          el('strong', { text: r.category || q.category || '' }),
          el('span', { class: 'adm-pill', text: String(r.lang || 'es').toUpperCase() }),
          el('span', { class: 'adm-toolbar-spacer' }),
          el('span', { class: r.success ? 'adm-pill is-ok' : 'adm-pill is-error', text: r.success ? `${r.latencyMs} ms` : 'TIMEOUT/ERR' }),
          el('span', { class: 'adm-subtitle', text: `${r.tokensPerSec || 0} tok/s` }),
          el('span', { class: (r.qualityScore || 0) >= 80 ? 'adm-pill is-ok' : 'adm-pill', text: `Calidad ${r.qualityScore || 0}%` })
        ),
        q.prompt ? el('div', { class: 'adm-card-sub', text: q.prompt }) : null,
        el('div', { class: r.reply ? 'adm-vault-msg' : 'adm-vault-msg is-undecryptable', text: r.reply || 'Sin respuesta devuelta por el proveedor' }),
        Array.isArray(r.notes) && r.notes.length ? el('div', { class: 'adm-cell-sub', text: `Notas: ${r.notes.join(' • ')}` }) : null
      );
    });
    if (results.length === 0) results = [el('div', { class: 'adm-empty', text: 'Sin resultados para esta pregunta.' })];
  }
  setChildren(slots.inspector,
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Inspector de respuestas (10 preguntas)' })),
    el('div', { class: 'adm-form-row' }, modelSel, qSel),
    ...results
  );
}

function renderLogs() {
  if (!slots.logs) return;
  if (state.logLines.length === 0) {
    setChildren(slots.logs, el('span', { class: 'adm-log-line is-debug', text: 'Sin actividad. Los eventos de ejecución aparecerán aquí en vivo.' }));
    return;
  }
  const nearBottom = slots.logs.scrollHeight - slots.logs.scrollTop - slots.logs.clientHeight < 32;
  setChildren(slots.logs, ...state.logLines.map((l) => el('span', { class: l.level ? `adm-log-line ${l.level}` : 'adm-log-line' },
    el('span', { class: 'adm-log-ts', text: `[${l.ts}]` }),
    l.text
  )));
  if (nearBottom) slots.logs.scrollTop = slots.logs.scrollHeight;
}

function renderAll() {
  renderConfirm();
  renderBanner();
  renderKpis();
  renderTable();
  renderCharts();
  renderInspector();
  renderLogs();
}

/* --------------------------------------------------------------------------
   Data / polling
   -------------------------------------------------------------------------- */
function trackProgress(data) {
  if (!data) return;
  const p = data.progress || {};
  const key = data.running ? `${p.currentModel}|${p.currentQuestion}|${p.completedSteps}` : 'idle';
  if (key === state.lastProgressKey) return;
  const wasRunning = state.lastProgressKey && state.lastProgressKey !== 'idle';
  state.lastProgressKey = key;
  if (data.running) {
    appendLog(`[RUN] ${p.currentModel || 'Modelo'} · ${p.currentQuestion || ''} — ${p.completedSteps || 0}/${p.totalSteps || 0}`, 'is-info');
  } else if (wasRunning) {
    appendLog('[DONE] Benchmark de modelos completado.', 'is-success');
  }
}

function applyData(data) {
  if (!data || typeof data !== 'object') return;
  state.data = data;
  trackProgress(data);
  renderAll();
  syncPolling();
}

async function load({ silent = false } = {}) {
  const seq = ++loadSeq;
  try {
    const [data, defModel] = await Promise.all([fetchBenchmarks(), fetchSuggestionsModel().catch(() => state.defaultModel)]);
    if (seq !== loadSeq || !rootEl) return;
    state.defaultModel = defModel || 'auto';
    applyData(data);
  } catch (err) {
    if (seq !== loadSeq || !rootEl) return;
    if (!silent && err.status !== 401) toast(`Error cargando benchmarks: ${err.message}`, true);
  }
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function syncPolling() {
  if (state.data && state.data.running && rootEl) {
    if (!pollTimer) pollTimer = setInterval(() => load({ silent: true }), POLL_MS);
  } else {
    stopPolling();
  }
}

async function startRun(modelKey) {
  try {
    appendLog(`[INIT] Iniciando benchmark (${modelKey || 'todos los modelos'})…`, 'is-info');
    const res = await runBenchmarks(modelKey ? [modelKey] : null);
    if (!rootEl) return;
    if (res && res.alreadyRunning) toast('Ya hay un benchmark en ejecución');
    if (res && res.state) applyData(res.state);
    else load({ silent: true });
    if (!pollTimer) pollTimer = setInterval(() => load({ silent: true }), POLL_MS);
  } catch (err) {
    if (!rootEl) return;
    appendLog(`[ERR] ${err.message}`, 'is-error');
    if (err.status !== 401) toast(`No se pudo iniciar el benchmark: ${err.message}`, true);
  }
}

/* --------------------------------------------------------------------------
   Events
   -------------------------------------------------------------------------- */
function onClick(ev) {
  const btn = ev.target.closest ? ev.target.closest('[data-adm-action]') : null;
  if (!btn || !rootEl || !rootEl.contains(btn)) return;
  const action = btn.dataset.admAction;
  const key = btn.dataset.key || null;
  if (action === 'bench-refresh') load();
  else if (action === 'bench-run-all') {
    const n = models().length;
    askConfirm(`Se ejecutarán 10 preguntas contra ${n || 'todos los'} modelos (consume cuota de los proveedores y GPU local). ¿Continuar?`, () => startRun(null), 'Ejecutar suite');
  } else if (action === 'bench-run-one' && key) {
    const m = models().find((x) => x.key === key);
    askConfirm(`Se ejecutarán 10 preguntas contra ${m ? m.name : key}. ¿Continuar?`, () => startRun(key), 'Ejecutar');
  } else if (action === 'bench-confirm-yes') {
    const p = state.pendingConfirm;
    state.pendingConfirm = null;
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    renderConfirm();
    if (p && typeof p.run === 'function') p.run();
  } else if (action === 'bench-confirm-no') {
    state.pendingConfirm = null;
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    renderConfirm();
  } else if (action === 'bench-inspect' && key) {
    state.inspectModel = key;
    state.inspectQuestion = 'ALL';
    renderTable();
    renderInspector();
    if (slots.inspector && typeof slots.inspector.scrollIntoView === 'function') slots.inspector.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } else if (action === 'bench-use' && key && selectModel) {
    const m = models().find((x) => x.key === key);
    Promise.resolve(selectModel(key)).then((saved) => {
      state.defaultModel = saved || key;
      renderTable();
      toast(`Sugerencias y resúmenes usarán ${m ? m.name : key}`);
    }).catch((err) => toast(`No se pudo guardar: ${err.message}`, true));
  } else if (action === 'bench-clear-log') {
    state.logLines = [];
    renderLogs();
  }
}

function onChange(ev) {
  const t = ev.target;
  if (!t || !t.dataset) return;
  if (t.dataset.admInput === 'bench-sort') {
    state.sortBy = String(t.value || 'overall');
    renderTable();
    renderCharts();
  } else if (t.dataset.admInput === 'bench-model') {
    state.inspectModel = String(t.value || '');
    renderTable();
    renderInspector();
  } else if (t.dataset.admInput === 'bench-question') {
    state.inspectQuestion = String(t.value || 'ALL');
    renderInspector();
  }
}

/**
 * WS events `benchmark_started` / `benchmark_log` / `benchmark_completed` (emitted by the
 * QA matrix runner in labRoutes) are mirrored into the live log console. Safe to call while
 * unmounted (lines are buffered for the next mount, capped).
 */
export function handleBenchmarkWsEvent(type, data) {
  const t = String(type || '');
  if (t === 'benchmark_started') appendLog('[RUN] Benchmark QA iniciado…', 'is-info');
  else if (t === 'benchmark_log') appendLog(data && typeof data.text === 'string' ? data.text : '');
  else if (t === 'benchmark_completed') {
    const code = data && data.code !== undefined ? ` (código ${data.code})` : '';
    appendLog(`[DONE] Benchmark QA completado${code}.`, data && data.code ? 'is-error' : 'is-success');
    if (rootEl) load({ silent: true });
  } else if (t.startsWith('benchmark_')) {
    appendLog(`[${t}] ${data ? JSON.stringify(data).slice(0, 300) : ''}`);
  }
}

/** mountBenchmarksView(container, { onToast, onSelectModel }) — onSelectModel(key) optional. */
export function mountBenchmarksView(container, { onToast, onSelectModel } = {}) {
  unmountBenchmarksView();
  if (!container) return;
  toast = typeof onToast === 'function' ? onToast : () => {};
  selectModel = typeof onSelectModel === 'function' ? onSelectModel : null;
  rootEl = container;

  slots.runAllLabel = el('span', { text: 'Ejecutar suite completa' });
  slots.runAll = el('button', { type: 'button', class: 'wa-btn-primary', dataset: { admAction: 'bench-run-all' } }, svgIcon('play', 15), slots.runAllLabel);
  slots.confirm = el('section', { class: 'adm-card adm-card--elevated', role: 'alertdialog', 'aria-label': 'Confirmar ejecución', hidden: true });
  slots.banner = el('section', { class: 'adm-card', hidden: true, 'aria-live': 'polite' });
  slots.kpis = el('div', { class: 'adm-kpis' });
  slots.table = el('div', { class: 'adm-table-wrap' });
  slots.charts = el('div', { class: 'adm-grid adm-grid--2' });
  slots.inspector = el('section', { class: 'adm-card' });
  slots.logs = el('pre', { class: 'adm-console', role: 'log' });

  const sortSel = el('select', { class: 'adm-select', dataset: { admInput: 'bench-sort' }, 'aria-label': 'Ordenar por' },
    el('option', { value: 'overall', text: 'Ordenar: Score global' }),
    el('option', { value: 'latency', text: 'Ordenar: Latencia' }),
    el('option', { value: 'quality', text: 'Ordenar: Calidad' }),
    el('option', { value: 'tps', text: 'Ordenar: Tokens/s' })
  );
  sortSel.value = state.sortBy;

  setChildren(container,
    el('header', { class: 'adm-header' },
      el('span', { class: 'adm-header-icon' }, svgIcon('clock', 20)),
      el('h2', { class: 'adm-title', text: 'Benchmarks LLM' }),
      el('div', { class: 'adm-header-actions' },
        el('button', { type: 'button', class: 'wa-btn-secondary', dataset: { admAction: 'bench-refresh' } }, svgIcon('refresh', 15), el('span', { text: 'Actualizar' })),
        slots.runAll
      )
    ),
    el('div', { class: 'adm-body' },
      slots.confirm,
      slots.banner,
      slots.kpis,
      el('div', { class: 'adm-toolbar' }, el('strong', { text: 'Clasificación' }), el('span', { class: 'adm-toolbar-spacer' }), sortSel),
      slots.table,
      slots.charts,
      slots.inspector,
      el('section', { class: 'adm-card' },
        el('div', { class: 'adm-card-head' },
          el('h3', { class: 'adm-card-title', text: 'Registro en vivo' }),
          el('button', { type: 'button', class: 'wa-btn-text', dataset: { admAction: 'bench-clear-log' }, text: 'Limpiar' })
        ),
        slots.logs
      )
    )
  );
  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  renderAll();
  load();
}

export function unmountBenchmarksView() {
  stopPolling();
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
  state.pendingConfirm = null;
  loadSeq++;
  if (rootEl) {
    rootEl.removeEventListener('click', onClick);
    rootEl.removeEventListener('change', onChange);
    rootEl.replaceChildren();
  }
  rootEl = null;
  selectModel = null;
  for (const k of Object.keys(slots)) delete slots[k];
}
