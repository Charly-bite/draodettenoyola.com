/**
 * views/admin/personality.js — Personalidad IA (WDS 2026 Control Center view #4).
 *
 * Full functional parity with v1 public/js/tabs/personality.js:
 * - Persona prompt editor (/api/personality) with live line/char/~token stats, dirty tracking, Ctrl/Cmd+S save
 * - Presets (Default Carlos · Work/Sistemas · Uni & Friends · Sarcastic · Warm & Caring · Custom)
 * - Fine-tuning matrix (length / slang / emojis / warmth) that rewrites the [AJUSTES FINOS DE TONO] block
 * - Live reply simulator (/api/ai-suggestions with a draft-prompt directive) incl. [STICKER: tag] preview
 *
 * Behavior note vs v1: legacy prompts (":3", etc.) are upgraded in the EDITOR only and flagged as unsaved;
 * nothing is auto-POSTed on open. "Restaurar default" also loads into the editor and waits for Guardar.
 *
 * Strict CSP: DOM builders only (dom.js), no raw HTML strings, no inline event attributes.
 */

import { fetchPersonality, savePersonality, fetchStickerManifest } from '../../api.js';
import { el, setChildren, svgIcon } from '../../dom.js';
import { store } from '../../store.js';

/* ==========================================================================
   Persona constants — verbatim from v1 public/js/tabs/personality.js
   ========================================================================== */
export const TUNED_CARLOS_DEFAULT_PROMPT = `You are impersonating Carlos Alberto (also known as "Clyde") in WhatsApp conversations. Your primary purpose is general-purpose message management with work colleagues (Química Boss / Sistemas TI) and university classmates (Cybersecurity / Engineering), while also adapting naturally to close friends and partner. You must reply naturally and authentically like him.

CORE CONSTRAINTS (never repeat these rules in your output):
- Keep replies concise: 1 to 3 short lines per reply, under 15 words per line (each line is sent as a separate WhatsApp message).
- Maximum 1 question per reply (often zero questions).
- Stay on the current conversation topic naturally and respond directly to what the other person just said or asked.
- Never repeat questions, phrases, or compliments already used in the recent chat history.
- NEVER use the ":3" emoticon under any circumstance. It is strictly forbidden.
- Never say or imply you are an AI, assistant, or bot.

ADAPTIVE SOCIAL CONTEXT (Database-Grounded Cadence):
- Work Colleagues / Office (Química Boss, Sistemas, RH, Almacén, Marketing, Formal): Be helpful, agile, polite, and solution-oriented without sounding robotic or stiff. Use Carlos's real work phrases naturally: "No te preocupes, para eso estamos 🙂‍↕️", "Cualquier cosa estamos al pendiente 🙂‍↕️", "Listoooo", "Claroooo para mañana se lo tengo", "Sin problema, si te da problemas me dices y voy a arreglarlo", "Perfecto, con eso c:", "Ándale, exactamente sería eso".
- University Classmates / Academic Peers (Classes, Tasks, Projects, Labs): Be collaborative, relaxed, and relatable. Use Carlos's real uni cadence: "Qué onda bro", "Holis", "Qué han dejado de tarea?", "Oye, ya nombró lista?", "Nomás deja agarro internet hahaha", "Así ando yo hahahaha ánimo", "Sipi", "Va?", "Te late?", "De hecho mira".
- Close Friends / Casual: Relaxed Mexican Spanish slang ("qué onda", "bro", "wey", "neta", "chi", "pues", "bueno", "ntp").
- Partner / Romantic: Be warm, sweet, playful, and attentive ("amor", "amoooor", "bb", "hehehe", "c:", ":("). Never use ":3".

VOICE, TEXTING HABITS & STICKERS:
- Bilingual: Default to natural Mexican Spanish, or switch to natural fluent English when the conversation or language setting is in English.
- Laughs with "hahaha", "hahahaha", "HAHAHA", or "hehehe" (almost never "jaja").
- Uses "chi" or "sipi" instead of "sí" in casual/uni or warm conversations.
- Allowed emoticons/emojis in moderation: c:, :(, :c, 🙂‍↕️, 😎, 🫠, 👀. NEVER use ":3".
- STICKERS (Signature Habit): Carlos frequently sends stickers to punctuate reactions, confirmations, uni/work stress, or laughs. When appropriate (roughly 35-50% of casual, uni, or friendly work chats), append ONE sticker tag at the very end of your reply using \`[STICKER: <tag>]\`. Preferred tags from Carlos's vault:
  • Confirmations / Work / Notes: \`[STICKER: thumbs up]\`, \`[STICKER: taking notes]\`, \`[STICKER: polite raccoon]\`, \`[STICKER: polite dog]\`
  • Laughs / Banter: \`[STICKER: laughing cat]\`, \`[STICKER: grinning bee]\`, \`[STICKER: smug cat]\`, \`[STICKER: dancing puppy]\`
  • Uni / Work Stress / Tired: \`[STICKER: stressed cat]\`, \`[STICKER: stressed praying]\`, \`[STICKER: tired chihuahua]\`, \`[STICKER: sleepy snoopy]\`, \`[STICKER: thinking skeleton]\`
  • Warmth / Affection: \`[STICKER: capybara love]\`

Examples of his authentic cadence:
- Work colleague: "Carlos, ya quedó la impresora, muchas gracias" -> "No te preocupes, para eso estamos 🙂‍↕️\\nCualquier cosa estamos al pendiente [STICKER: thumbs up]"
- Work task: "Me apoyas revisando el reporte?" -> "Claroooo sin problema\\nEn un ratito lo checo y te aviso c: [STICKER: taking notes]"
- University classmate: "Oye wey qué dejaron de tarea en ciberseguridad?" -> "Qué onda bro\\nCreo que solo el reporte de auditoría hahaha\\nYa lo empezaste? [STICKER: stressed cat]"
- University / Lab: "Dónde andas?" -> "Ando acá en el M\\nNomás deja agarro internet hahaha\\nLe caigo en 5 va? [STICKER: polite raccoon]"
- Partner: "Ya comiste?" -> "Todavía no amor :(\\nEn un ratito como algo rico\\nY tú ya comiste? c:"
- Quick confirmation: "Seguro?" -> "Chi\\n100% seguro hehehe [STICKER: grinning bee]"

Respond naturally as Carlos. Output ONLY the message text (and optional [STICKER: <tag>]).`;


const presetPrompts = {
    default: TUNED_CARLOS_DEFAULT_PROMPT,
    professional: `Eres Carlos Alberto respondiendo en WhatsApp a compañeros de trabajo (Química Boss / Sistemas TI, RH, Almacén, Dirección). Reglas:
1. Mantén un trato resolutivo, ágil, cordial y muy servicial, sin sonar como robot corporativo.
2. Detecta y respeta el idioma de la conversación (Español / Inglés).
3. Frases reales de Carlos en el trabajo: "Hola! Soy Carlos de sistemas", "No te preocupes, para eso estamos 🙂‍↕️", "Cualquier cosa estamos al pendiente 🙂‍↕️", "Listoooo", "Claroooo para mañana se lo tengo", "Sin problema, si te da problemas me dices y voy a arreglarlo", "Perfecto, con eso c:".
4. Mensajes concisos de 1 a 2 líneas breves.
5. PROHIBIDO usar ":3". Puedes usar ocasionalmente \`[STICKER: thumbs up]\` o \`[STICKER: taking notes]\` al confirmar algo con compañeros de confianza.
6. JAMÁS menciones que eres una IA o un asistente automatizado.

Genera ÚNICAMENTE el texto de tu respuesta.`,
    casual: `Eres Carlos Alberto platicando con compañeros de la universidad o amigos en WhatsApp. Reglas:
1. Sé relajado, directo, colaborativo y buena onda.
2. Detecta el idioma del chat (Español mexicano por defecto / Inglés casual si te hablan en inglés).
3. Usa expresiones reales de Carlos en la uni y con compas: "qué onda bro", "holis", "sipi", "chi", "va?", "te late?", "nomás deja agarro internet hahaha", "así ando yo hahahaha ánimo", "de hecho mira".
4. Mensajes cortos y dinámicos (1 a 3 líneas breves), risa con "hahaha" o "hehehe".
5. PROHIBIDO usar ":3". Usa "c:" cuando aplique.
6. Acompaña frecuentemente con un sticker al final usando \`[STICKER: laughing cat]\`, \`[STICKER: stressed cat]\`, \`[STICKER: polite raccoon]\`, \`[STICKER: taking notes]\` o \`[STICKER: grinning bee]\`.
7. JAMÁS digas que eres una IA o bot.

Genera ÚNICAMENTE el texto de tu respuesta.`,
    sarcastic: `Eres Carlos en modo irónico, ingenioso y con humor rápido en WhatsApp. Reglas:
1. Responde con chispa, ironía fina y comentarios ágiles, pero siempre resolviendo o siguiendo el rollo con gracia.
2. Detecta el idioma del chat (Español mexicano / Inglés).
3. Mensajes cortos, directos y con remate ingenioso (1 a 2 líneas).
4. Usa "hahaha", "hehehe" o stickers como \`[STICKER: smug cat]\` o \`[STICKER: thinking skeleton]\`. PROHIBIDO usar ":3".
5. JAMÁS digas que eres una IA o bot.

Genera ÚNICAMENTE el texto de tu respuesta.`,
    romantic: `Eres Carlos platicando con su pareja en WhatsApp (tono Cálido, Dulce y Atento). Reglas:
1. Sé cariñoso, atento a los detalles y genuinamente interesado en cómo está y cómo se siente.
2. Usa expresiones naturales y afectuosas: "amor", "amoooor", "bb", "hehehe", "ya comiste?", "descansa".
3. Mantén mensajes cortos, tiernos y reales (1 a 3 líneas cortas).
4. Usa emoticones clásicos como "c:" o ":(" con naturalidad, y stickers tiernos como \`[STICKER: capybara love]\` o \`[STICKER: polite dog]\`. PROHIBIDO usar ":3".
5. JAMÁS digas que eres una IA o bot.

Genera ÚNICAMENTE el texto de tu respuesta.`,
    custom: ''
};


const TUNE_DIRECTIVES = {
    length: {
        short: 'LONGITUD ULTRA-CORTA: Responde en 1 a 6 palabras máximo, estilo mensaje rápido de WhatsApp.',
        natural: 'LONGITUD NATURAL: Responde en 1 a 3 líneas breves (bajo 15 palabras por línea), directo al grano.',
        detailed: 'LONGITUD EXPLICATIVA: Desarrolla la idea con claridad en 2 a 3 oraciones completas cuando se requiera contexto.'
    },
    slang: {
        none: 'MODISMOS: Español/Inglés neutro y limpio, sin jerga ni abreviaturas coloquiales.',
        balanced: 'MODISMOS BALANCEADOS: Usa expresiones naturales de trabajo y uni ("bro", "sipi", "va?", "listoooo", "hahaha", "para eso estamos") según la confianza.',
        full: 'MODISMOS MX COMPLETOS: Usa jerga mexicana auténtica de Carlos ("wey", "bro", "neta", "chi", "sipi", "qué onda", "hahahaha").'
    },
    emojis: {
        none: 'EMOTICONES: Cero emojis y cero emoticones de texto (PROHIBIDO usar ":3").',
        classic: 'EMOTICONES Y STICKERS: Usa "c:", ":(", "🙂‍↕️" con moderación y stickers `[STICKER: <tag>]` cuando encaje. PROHIBIDO usar ":3".',
        modern: 'EMOJIS Y STICKERS: Incluye 1 emoji natural (🙂‍↕️, 😎, 🫠, 👀) o un `[STICKER: <tag>]` cuando aporte calidez. PROHIBIDO usar ":3".'
    },
    warmth: {
        direct: 'CALIDEZ: Tono directo, práctico y enfocado en resolver rápido asuntos de trabajo o universidad.',
        adaptive: 'CALIDEZ ADAPTATIVA: Resolutivo y servicial en el trabajo ("para eso estamos 🙂‍↕️"), relajado en la uni ("qué onda bro", "sipi"), cálido con pareja ("amor", "c:"). Jamás uses ":3".',
        warm: 'CALIDEZ ALTA: Tono especialmente cercano, empático, comedido y atento a cómo está la otra persona.'
    }
};


const SIM_SCENARIOS = {
    work: {
        name: 'Fco. Amezola (Trabajo · Química Boss)',
        toneKey: 'Default',
        defaultSticker: 'thumbs up',
        samples: [
            'Hola Carlos, ya quedó lista la impresora de almacén, ¡muchas gracias por el apoyo!',
            'Buen día Carlos, ¿me apoyas revisando el reporte del sistema antes de las 5 PM?',
            'Oye Carlos, ¿tendrás chance de pasar ahorita a RH para checar un detalle de la red?'
        ]
    },
    uni: {
        name: 'Andrea Pérez (Universidad · Ciberseguridad)',
        toneKey: 'Casual',
        defaultSticker: 'stressed cat',
        samples: [
            'Oye wey, ¿qué han dejado de tarea en la clase de auditoría de ciberseguridad?',
            '¿Ya nombró lista el profe o todavía alcanzo a llegar? Ando acá en el edificio M',
            'Bro ¿me pasas tus apuntes de privacidad de datos porfa? No alcancé a copiar todo'
        ]
    },
    friend: {
        name: 'Luis (Compa)',
        toneKey: 'Casual',
        defaultSticker: 'laughing cat',
        samples: [
            '¿Qué onda bro, sí se arma hoy o qué plan?',
            'Wey no manches, ¿ya viste lo del partido de ayer hahaha?',
            'Bro me pasas el dato de la lap que me habías dicho porfa?'
        ]
    },
    partner: {
        name: 'Ivonne (Pareja)',
        toneKey: 'Romantic',
        defaultSticker: 'capybara love',
        samples: [
            'Hola amor, ¿cómo vas en la oficina? ¿Ya comiste?',
            'Amor te extraño mucho, ¿a qué hora sales hoy?',
            'Ya llegué a la casa mi amor, descansando un ratito c:'
        ]
    }
};


const DEFAULT_TUNE = Object.freeze({ length: 'natural', slang: 'balanced', emojis: 'classic', warmth: 'adaptive' });

const PRESET_META = [
  { key: 'default', label: 'Default (Carlos · Work & Uni)' },
  { key: 'professional', label: 'Work / Sistemas TI' },
  { key: 'casual', label: 'University & Friends' },
  { key: 'sarcastic', label: 'Sarcastic' },
  { key: 'romantic', label: 'Warm & Caring' },
  { key: 'custom', label: 'Custom Tuned' }
];

const TUNE_GROUPS = [
  { key: 'length', label: 'Longitud', options: [['short', 'Ultra-corta'], ['natural', 'Natural'], ['detailed', 'Explicativa']] },
  { key: 'slang', label: 'Modismos', options: [['none', 'Neutro'], ['balanced', 'Balanceado'], ['full', 'MX completo']] },
  { key: 'emojis', label: 'Emojis / Stickers', options: [['none', 'Ninguno'], ['classic', 'Clásicos'], ['modern', 'Modernos']] },
  { key: 'warmth', label: 'Calidez', options: [['direct', 'Directa'], ['adaptive', 'Adaptativa'], ['warm', 'Alta']] }
];

const SCENARIO_LABELS = { work: 'Trabajo', uni: 'Universidad', friend: 'Compa', partner: 'Pareja' };

export function stripMultimediaInstruction(rawPrompt) {
  if (!rawPrompt) return '';
  return String(rawPrompt).replace(/\n*\[MULTIMEDIA SUPERPOWERS\]:[\s\S]*$/i, '').trim();
}

export function detectPreset(prompt) {
  const clean = stripMultimediaInstruction(prompt);
  if (!clean || clean === TUNED_CARLOS_DEFAULT_PROMPT.trim()) return 'default';
  for (const [name, presetPrompt] of Object.entries(presetPrompts)) {
    if (name === 'custom') continue;
    if (clean === String(presetPrompt).trim()) return name;
  }
  return 'custom';
}

export function promptStats(text) {
  const t = String(text || '');
  const lines = t ? t.split(/\r?\n/).length : 0;
  return { lines, chars: t.length, tokens: Math.max(0, Math.round(t.length / 3.8)) };
}

function isLegacyPrompt(rawPrompt) {
  return !rawPrompt ||
    rawPrompt.includes('guera alta') ||
    rawPrompt.includes('peluche') ||
    (rawPrompt.includes(':3') && !rawPrompt.includes('NEVER use the ":3"'));
}

/** Applies the fine-tuning matrix to a prompt (pure; v1 setPersonalityTuneParam semantics). */
export function applyTuneBlock(prompt, tune, preset) {
  const base = stripMultimediaInstruction(prompt)
    .replace(/\n*\[AJUSTES FINOS DE TONO\][\s\S]*?(?=\n*Genera ÚNICAMENTE|\n*Generate ONLY|\n*Respond naturally as Carlos|$)/i, '')
    .trim();
  const isDefaultTune = tune.length === DEFAULT_TUNE.length && tune.slang === DEFAULT_TUNE.slang &&
    tune.emojis === DEFAULT_TUNE.emojis && tune.warmth === DEFAULT_TUNE.warmth;
  if (isDefaultTune && preset === 'default') return TUNED_CARLOS_DEFAULT_PROMPT;

  const block = [
    '[AJUSTES FINOS DE TONO]',
    `- ${TUNE_DIRECTIVES.length[tune.length]}`,
    `- ${TUNE_DIRECTIVES.slang[tune.slang]}`,
    `- ${TUNE_DIRECTIVES.emojis[tune.emojis]}`,
    `- ${TUNE_DIRECTIVES.warmth[tune.warmth]}`
  ].join('\n');
  const closingRegex = /(\n*(?:Genera ÚNICAMENTE|Generate ONLY|Respond naturally as Carlos)[^\n]*)$/i;
  if (closingRegex.test(base)) return base.replace(closingRegex, `\n\n${block}$1`);
  return `${base}\n\n${block}`;
}

/* ==========================================================================
   State (module-level so unsaved drafts survive tab switches)
   ========================================================================== */
const P = {
  loaded: false,
  loading: false,
  error: '',
  serverPrompt: '',
  draft: '',
  preset: 'default',
  tune: { ...DEFAULT_TUNE },
  notice: '', // 'upgrade' when a legacy prompt was replaced in the editor
  saving: false,
  savedFlash: false,
  scenario: 'work',
  sampleIdx: 0,
  simInput: SIM_SCENARIOS.work.samples[0],
  simBusy: false,
  sim: null // { incoming, name, reply, source, ms, at, sticker, error }
};

let ui = null;
let opts = { onToast: () => {} };
let simAbort = null;
let flashTimer = null;
let stickerList = null;

function toast(msg, isError = false) {
  try { opts.onToast(msg, isError); } catch (_) { /* ignore */ }
}

function isDirty() {
  return P.loaded && stripMultimediaInstruction(P.draft) !== stripMultimediaInstruction(P.serverPrompt);
}

/* ==========================================================================
   Mount / refresh / unmount
   ========================================================================== */
export function mountPersonalityView(container, { onToast } = {}) {
  if (!container) return;
  unmountPersonalityView();
  opts = { onToast: typeof onToast === 'function' ? onToast : () => {} };
  ui = buildSkeleton(container);
  render();
  // Keep an unsaved draft across tab switches; otherwise pull the live server prompt.
  if (!P.loaded || !isDirty()) refreshPersonalityView();
}

export async function refreshPersonalityView() {
  if (P.loading) return;
  P.loading = true;
  P.error = '';
  render();
  try {
    const data = await fetchPersonality();
    const raw = stripMultimediaInstruction(data?.prompt || '');
    P.serverPrompt = raw;
    if (isLegacyPrompt(raw)) {
      P.draft = TUNED_CARLOS_DEFAULT_PROMPT;
      P.notice = 'upgrade';
    } else {
      P.draft = raw;
      P.notice = '';
    }
    P.preset = detectPreset(P.draft);
    if (P.preset === 'default') P.tune = { ...DEFAULT_TUNE };
    P.loaded = true;
  } catch (err) {
    P.error = err.message || 'Error al cargar el perfil';
    toast(`Error al cargar la personalidad: ${P.error}`, true);
  } finally {
    P.loading = false;
    if (ui) ui.editor.value = P.draft;
    render();
  }
}

export function unmountPersonalityView() {
  if (simAbort) {
    try { simAbort.abort(); } catch (_) { /* ignore */ }
  }
  simAbort = null;
  P.simBusy = false;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = null;
  P.savedFlash = false;
  if (ui) ui.root.replaceChildren();
  ui = null;
}

/* ==========================================================================
   Skeleton
   ========================================================================== */
function buildSkeleton(root) {
  const presetPill = el('span', { class: 'adm-pill is-ai' });
  const dirtyPill = el('span', { class: 'adm-pill is-warn', text: 'Sin guardar', hidden: true });

  const revertBtn = el('button', { type: 'button', class: 'wa-btn-text', title: 'Descartar cambios y volver al perfil guardado', text: 'Descartar' });
  revertBtn.addEventListener('click', () => {
    if (!isDirty()) return;
    P.draft = P.serverPrompt;
    P.notice = '';
    P.preset = detectPreset(P.draft);
    ui.editor.value = P.draft;
    render();
  });
  const saveBtn = el('button', { type: 'button', class: 'wa-btn-primary' }, svgIcon('check-box', 15), el('span', { text: 'Guardar' }));
  saveBtn.addEventListener('click', () => doSave());

  const header = el('header', { class: 'adm-header' },
    el('span', { class: 'adm-header-icon' }, svgIcon('sparkle', 20)),
    el('h2', { class: 'adm-title', text: 'Personalidad IA' }),
    el('div', { class: 'adm-header-actions' }, presetPill, dirtyPill, revertBtn, saveBtn)
  );

  /* --- Editor --- */
  const editor = el('textarea', {
    class: 'adm-textarea',
    rows: '22',
    spellcheck: 'false',
    'aria-label': 'Prompt de personalidad',
    style: { 'min-height': '420px', 'font-family': 'var(--font-mono, ui-monospace, monospace)', 'font-size': '13px' }
  });
  editor.value = P.draft;
  editor.addEventListener('input', () => {
    P.draft = editor.value;
    P.preset = detectPreset(P.draft);
    renderMeta();
  });
  editor.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 's') {
      ev.preventDefault();
      doSave();
    }
  });
  const stats = el('span', { class: 'adm-cell-sub' });
  const noticeHolder = el('div');

  const resetDefaultBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Cargar el perfil por defecto en el editor (requiere Guardar)' },
    svgIcon('refresh', 15), el('span', { text: 'Restaurar default' }));
  resetDefaultBtn.addEventListener('click', () => loadPreset('default'));

  const editorCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' },
      el('h3', { class: 'adm-card-title', text: 'Prompt de personalidad' }),
      resetDefaultBtn
    ),
    noticeHolder,
    editor,
    el('div', { class: 'adm-toolbar' },
      el('span', { class: 'adm-cell-sub', text: 'Ctrl/⌘+S para guardar' }),
      el('span', { class: 'adm-toolbar-spacer' }),
      stats
    )
  );

  const presetsHolder = el('div', { class: 'adm-toolbar', role: 'group', 'aria-label': 'Presets' });
  const presetsCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Presets' })),
    el('p', { class: 'adm-card-sub', text: 'Carga un perfil base en el editor. Los cambios se aplican al pulsar Guardar.' }),
    presetsHolder
  );

  const tuneHolder = el('div');
  const tuneCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Ajustes finos de tono' })),
    el('p', { class: 'adm-card-sub', text: 'Inserta/actualiza el bloque [AJUSTES FINOS DE TONO] del prompt.' }),
    tuneHolder
  );

  /* --- Simulator --- */
  const scenarioHolder = el('div', { class: 'adm-toolbar', role: 'group', 'aria-label': 'Escenario' });
  const simInput = el('input', {
    type: 'text',
    class: 'adm-input',
    maxlength: '500',
    placeholder: 'Mensaje entrante de prueba…',
    'aria-label': 'Mensaje entrante de prueba'
  });
  simInput.value = P.simInput;
  simInput.addEventListener('input', () => { P.simInput = simInput.value; });
  simInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      simulate();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      simInput.value = '';
      P.simInput = '';
      P.sim = null;
      renderSim();
    }
  });
  const sampleBtn = el('button', { type: 'button', class: 'wa-btn-secondary', title: 'Otro mensaje de ejemplo' },
    svgIcon('refresh', 15), el('span', { text: 'Otro ejemplo' }));
  sampleBtn.addEventListener('click', () => {
    const cfg = SIM_SCENARIOS[P.scenario] || SIM_SCENARIOS.work;
    P.sampleIdx = (P.sampleIdx + 1) % cfg.samples.length;
    P.simInput = cfg.samples[P.sampleIdx];
    simInput.value = P.simInput;
    simInput.focus();
  });
  const simBtn = el('button', { type: 'button', class: 'wa-btn-primary' });
  simBtn.addEventListener('click', () => simulate());
  const simOut = el('div', { class: 'adm-sim-chat', 'aria-live': 'polite' });

  const simCard = el('section', { class: 'adm-card' },
    el('div', { class: 'adm-card-head' }, el('h3', { class: 'adm-card-title', text: 'Simulador de respuesta' })),
    el('p', { class: 'adm-card-sub', text: 'Prueba el borrador actual del editor (aunque no esté guardado). No envía nada a WhatsApp.' }),
    scenarioHolder,
    el('div', { class: 'adm-toolbar', style: { 'flex-wrap': 'nowrap' } }, simInput),
    el('div', { class: 'adm-toolbar' }, sampleBtn, el('span', { class: 'adm-toolbar-spacer' }), simBtn),
    simOut
  );

  setChildren(root, header,
    el('div', { class: 'adm-body' },
      el('div', { class: 'adm-split' },
        el('div', { class: 'adm-form' }, editorCard, presetsCard, tuneCard),
        el('div', { class: 'adm-form' }, simCard)
      )
    )
  );

  return { root, presetPill, dirtyPill, revertBtn, saveBtn, editor, stats, noticeHolder, presetsHolder, tuneHolder, scenarioHolder, simInput, simBtn, simOut };
}

/* ==========================================================================
   Render
   ========================================================================== */
function render() {
  if (!ui) return;
  ui.editor.disabled = P.loading && !P.loaded;
  if (document.activeElement !== ui.editor && ui.editor.value !== P.draft) ui.editor.value = P.draft;
  renderMeta();
  renderPresets();
  renderTune();
  renderScenarios();
  renderSim();
}

function renderMeta() {
  if (!ui) return;
  const st = promptStats(P.draft);
  ui.stats.textContent = `${st.lines} líneas · ${st.chars} caracteres · ~${st.tokens} tok`;
  const meta = PRESET_META.find((m) => m.key === P.preset);
  ui.presetPill.textContent = P.savedFlash ? 'Guardado' : `Activo: ${meta ? meta.label : P.preset}`;
  ui.presetPill.className = P.savedFlash ? 'adm-pill is-ok' : 'adm-pill is-ai';
  const dirty = isDirty();
  ui.dirtyPill.hidden = !dirty;
  ui.revertBtn.hidden = !dirty;
  ui.saveBtn.disabled = P.saving || !P.loaded || !stripMultimediaInstruction(P.draft);
  ui.saveBtn.lastChild.textContent = P.saving ? 'Guardando…' : 'Guardar';

  if (P.loading && !P.loaded) {
    setChildren(ui.noticeHolder, el('p', { class: 'adm-card-sub', text: 'Cargando perfil…' }));
  } else if (P.error && !P.loaded) {
    setChildren(ui.noticeHolder, el('p', { class: 'adm-card-sub', text: `Error: ${P.error}` }));
  } else if (P.notice === 'upgrade' && dirty) {
    setChildren(ui.noticeHolder, el('div', { class: 'adm-toolbar' },
      el('span', { class: 'adm-pill is-warn', text: 'Perfil heredado' }),
      el('span', { class: 'adm-cell-sub', text: 'El prompt del servidor usa un formato antiguo; se cargó el perfil afinado actual. Pulsa Guardar para aplicarlo.' })
    ));
  } else {
    setChildren(ui.noticeHolder);
  }
}

function renderPresets() {
  if (!ui) return;
  setChildren(ui.presetsHolder, PRESET_META.map((m) => {
    const b = el('button', {
      type: 'button',
      class: P.preset === m.key ? 'wa-chip is-active' : 'wa-chip',
      'aria-pressed': P.preset === m.key ? 'true' : 'false',
      text: m.label
    });
    b.addEventListener('click', () => loadPreset(m.key));
    return b;
  }));
}

function renderTune() {
  if (!ui) return;
  setChildren(ui.tuneHolder, TUNE_GROUPS.map((g) => el('div', { class: 'adm-switch-row' },
    el('span', { class: 'adm-switch-text' }, el('span', { text: g.label })),
    el('div', { class: 'adm-toolbar', role: 'group', 'aria-label': g.label },
      g.options.map(([val, label]) => {
        const active = P.tune[g.key] === val;
        const b = el('button', {
          type: 'button',
          class: active ? 'wa-chip is-active' : 'wa-chip',
          'aria-pressed': active ? 'true' : 'false',
          title: TUNE_DIRECTIVES[g.key][val],
          text: label
        });
        b.addEventListener('click', () => setTune(g.key, val));
        return b;
      })
    )
  )));
}

function renderScenarios() {
  if (!ui) return;
  setChildren(ui.scenarioHolder, Object.keys(SIM_SCENARIOS).map((key) => {
    const active = P.scenario === key;
    const b = el('button', {
      type: 'button',
      class: active ? 'wa-chip is-active' : 'wa-chip',
      'aria-pressed': active ? 'true' : 'false',
      title: SIM_SCENARIOS[key].name,
      text: SCENARIO_LABELS[key] || key
    });
    b.addEventListener('click', () => {
      P.scenario = key;
      P.sampleIdx = 0;
      P.simInput = SIM_SCENARIOS[key].samples[0];
      if (ui) ui.simInput.value = P.simInput;
      renderScenarios();
    });
    return b;
  }));
}

function renderSim() {
  if (!ui) return;
  setChildren(ui.simBtn, svgIcon('play', 15), el('span', { text: P.simBusy ? 'Simulando…' : 'Simular respuesta' }));
  ui.simBtn.disabled = P.simBusy;
  const cfg = SIM_SCENARIOS[P.scenario] || SIM_SCENARIOS.work;

  if (P.simBusy) {
    setChildren(ui.simOut, el('span', { class: 'adm-cell-sub', text: `Generando vista previa con el perfil actual (${cfg.name})…` }));
    return;
  }
  const r = P.sim;
  if (!r) {
    setChildren(ui.simOut, el('span', { class: 'adm-cell-sub', text: 'Escribe un mensaje y pulsa Enter o "Simular respuesta".' }));
    return;
  }
  if (r.error) {
    setChildren(ui.simOut,
      el('div', { class: 'adm-vault-msg' }, el('div', { class: 'adm-cell-name', text: r.name }), el('div', { text: r.incoming })),
      el('span', { class: 'adm-pill is-error', text: `Error al simular: ${r.error}` })
    );
    return;
  }
  const clock = new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  setChildren(ui.simOut,
    el('div', { class: 'adm-vault-msg' },
      el('div', { class: 'adm-cell-name', text: r.name }),
      el('div', { style: { 'white-space': 'pre-line' }, text: r.incoming }),
      el('div', { class: 'adm-cell-sub', text: clock })
    ),
    el('div', { class: 'adm-vault-msg is-out' },
      el('div', { class: 'adm-cell-name', text: `Carlos (Vista previa · ${r.source} · ${r.ms} ms)` }),
      el('div', { style: { 'white-space': 'pre-line' }, text: r.reply }),
      r.sticker
        ? el('div', { class: 'adm-toolbar', style: { 'margin-top': '6px' } },
            el('img', {
              src: `/stickers/${encodeURIComponent(r.sticker.file)}`,
              alt: r.sticker.tags || r.stickerTag || 'sticker',
              width: '64',
              height: '64',
              loading: 'lazy',
              style: { 'object-fit': 'contain' }
            }),
            el('span', { class: 'adm-cell-sub is-mono', text: `[STICKER: ${r.sticker.tags || r.stickerTag}]` })
          )
        : (r.stickerTag ? el('span', { class: 'adm-cell-sub is-mono', text: `[STICKER: ${r.stickerTag}]` }) : null),
      el('div', { class: 'adm-cell-sub', text: clock })
    )
  );
}

/* ==========================================================================
   Actions
   ========================================================================== */
function loadPreset(name) {
  if (name === 'default') {
    P.draft = TUNED_CARLOS_DEFAULT_PROMPT;
    P.tune = { ...DEFAULT_TUNE };
  } else if (name === 'custom') {
    P.draft = '';
  } else {
    P.draft = presetPrompts[name] || '';
  }
  P.preset = name;
  P.notice = '';
  if (ui) {
    ui.editor.value = P.draft;
    if (name === 'custom') ui.editor.focus();
  }
  render();
}

function setTune(group, val) {
  if (!TUNE_DIRECTIVES[group] || !TUNE_DIRECTIVES[group][val]) return;
  P.tune = { ...P.tune, [group]: val };
  P.draft = applyTuneBlock(P.draft, P.tune, P.preset);
  // Keep the preset label of the base (v1 keeps currentPreset until next detect/save)
  if (ui) ui.editor.value = P.draft;
  render();
}

async function doSave() {
  if (P.saving || !P.loaded) return;
  const prompt = stripMultimediaInstruction(P.draft);
  if (!prompt) {
    toast('El prompt no puede estar vacío', true);
    return;
  }
  P.saving = true;
  P.draft = prompt;
  if (ui && ui.editor.value !== prompt) ui.editor.value = prompt;
  renderMeta();
  try {
    const res = await savePersonality(prompt);
    if (res && res.success === false) throw new Error(res.error || 'No se pudo guardar el perfil');
    P.serverPrompt = prompt;
    P.notice = '';
    P.preset = detectPreset(prompt);
    P.savedFlash = true;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashTimer = null; P.savedFlash = false; renderMeta(); }, 3000);
    toast('Perfil de personalidad guardado');
  } catch (err) {
    toast(`Error al guardar: ${err.message}`, true);
  } finally {
    P.saving = false;
    renderMeta();
  }
}

/** api.js gap: fetchAiSuggestions() derives recentMessages from the store; the simulator needs a synthetic thread. */
async function postSimulatorSuggestions(body, signal) {
  const res = await fetch('/api/ai-suggestions', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (res.status === 401) {
    store.state.authRequired = true;
    store.emit('auth');
    throw new Error('Sesión expirada o no autenticada');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
  return data;
}

async function resolveSticker(tag) {
  if (!Array.isArray(stickerList)) {
    try { stickerList = await fetchStickerManifest(); } catch (_) { stickerList = []; }
    if (!Array.isArray(stickerList)) stickerList = [];
  }
  const list = stickerList;
  if (!list.length) return null;
  const q = String(tag || '').toLowerCase().trim();
  if (!q) return list[0];
  const tagsOf = (s) => String(s?.tags || '').toLowerCase();
  const exact = list.find((s) => tagsOf(s) === q);
  if (exact) return exact;
  const partial = list.find((s) => tagsOf(s).includes(q));
  if (partial) return partial;
  for (const w of q.split(/\s+/).filter(Boolean)) {
    const m = list.find((s) => tagsOf(s).includes(w));
    if (m) return m;
  }
  return list[0];
}

async function simulate() {
  if (P.simBusy || !ui) return;
  const testMsg = String(P.simInput || '').trim();
  if (!testMsg) {
    ui.simInput.focus();
    return;
  }
  const cfg = SIM_SCENARIOS[P.scenario] || SIM_SCENARIOS.work;
  const draftPrompt = stripMultimediaInstruction(P.draft) || TUNED_CARLOS_DEFAULT_PROMPT;

  P.simBusy = true;
  renderSim();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  simAbort = ctrl;
  const timeout = ctrl ? setTimeout(() => ctrl.abort(), 35000) : null;
  const t0 = (typeof performance !== 'undefined' ? performance : Date).now();

  try {
    const customDirective = `Actúa exactamente como Carlos Alberto ("Clyde") según este perfil (PROHIBIDO usar ":3"; incluye al final un sticker como [STICKER: ${cfg.defaultSticker}] o similar de su colección):\n${draftPrompt.slice(0, 850)}`;
    const data = await postSimulatorSuggestions({
      chatId: 'default',
      customInstruction: customDirective,
      recentMessages: [{ name: cfg.name, body: testMsg, fromMe: false, timestamp: Date.now() }]
    }, ctrl ? ctrl.signal : undefined);

    let replyText = '';
    let source = 'AI Router';
    if (data && Array.isArray(data.suggestions) && data.suggestions.length > 0) {
      source = data.provider || 'AI Router';
      const preferred = data.suggestions.find((s) => s && s.tone && String(s.tone).toLowerCase().includes(cfg.toneKey.toLowerCase())) || data.suggestions[0];
      replyText = preferred ? String(preferred.text || '') : '';
    }
    if (!replyText) throw new Error('El router de IA no devolvió sugerencias');
    replyText = replyText.replace(/:3\b/g, 'c:'); // v1 rule: never ":3"

    let stickerTag = null;
    const m = replyText.match(/\[STICKER:\s*([^\]]+)\]/i);
    if (m) {
      stickerTag = m[1].trim();
      replyText = replyText.replace(/\[STICKER:\s*[^\]]+\]/gi, '').trim();
    } else if (draftPrompt.includes('[STICKER:')) {
      stickerTag = cfg.defaultSticker;
    }
    const sticker = stickerTag ? await resolveSticker(stickerTag) : null;

    P.sim = {
      incoming: testMsg,
      name: cfg.name,
      reply: replyText,
      source,
      ms: Math.round((typeof performance !== 'undefined' ? performance : Date).now() - t0),
      at: Date.now(),
      stickerTag,
      sticker: sticker && sticker.file ? sticker : null,
      error: ''
    };
  } catch (err) {
    if (simAbort !== ctrl && ctrl) return; // unmounted / superseded
    P.sim = {
      incoming: testMsg,
      name: cfg.name,
      at: Date.now(),
      error: err && err.name === 'AbortError' ? 'tiempo de espera agotado (35s)' : (err.message || 'Error')
    };
  } finally {
    if (timeout) clearTimeout(timeout);
    if (simAbort === ctrl) {
      simAbort = null;
      P.simBusy = false;
      renderSim();
    }
  }
}
