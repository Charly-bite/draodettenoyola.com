/**
 * views/emoji-data.js — Curated, zero-CDN emoji catalog for the WDS 2026 picker.
 *
 * - 8 categories (Recientes + 7 static), ~300 emojis with Spanish/English search keywords.
 * - Pure data + helpers: NO DOM access at import time (safe to import from Node tests).
 * - Recents persist in localStorage['waos_v2_recent_emojis'] (every access wrapped in try/catch).
 */

const RECENTS_KEY = 'waos_v2_recent_emojis';
const RECENTS_MAX = 32;

/* Each row: [emoji, 'keywords (es + en)'] — accents are folded at search time. */
const RAW = {
  smileys: [
    ['😀', 'cara sonriente sonrisa feliz grinning smile happy'],
    ['😃', 'sonrisa ojos grandes feliz smiley happy'],
    ['😄', 'sonrisa ojos risa feliz smile happy'],
    ['😁', 'sonrisa dientes radiante grin beaming'],
    ['😆', 'risa carcajada ojos cerrados laughing'],
    ['😅', 'risa sudor nervios alivio sweat smile'],
    ['🤣', 'carcajada rodando risa jaja rofl laugh'],
    ['😂', 'llorar de risa jaja lagrimas joy laugh lol'],
    ['🙂', 'sonrisa leve ligera slight smile'],
    ['🙃', 'cara al reves ironia upside down'],
    ['🫠', 'derretido derritiendo verguenza melting'],
    ['😉', 'guino guinar ojo wink'],
    ['😊', 'sonrisa sonrojado feliz blush happy'],
    ['😇', 'angel inocente aureola halo innocent'],
    ['🥰', 'enamorado corazones amor carino love hearts'],
    ['😍', 'ojos de corazon enamorado amor heart eyes love'],
    ['🤩', 'estrellas emocionado asombro star struck'],
    ['😘', 'beso corazon besito kiss blowing'],
    ['😗', 'beso besar kissing'],
    ['😚', 'beso ojos cerrados kissing closed eyes'],
    ['😋', 'delicioso rico sabroso lengua yum tasty'],
    ['😛', 'lengua fuera burla tongue'],
    ['😜', 'lengua guino loco broma winking tongue crazy'],
    ['🤪', 'loco chiflado zany crazy'],
    ['🤑', 'dinero billete rico money'],
    ['🤗', 'abrazo abrazar hug hugging'],
    ['🤭', 'mano en la boca risita oops giggle'],
    ['🤫', 'silencio secreto shh shush quiet'],
    ['🤔', 'pensando pensar duda hmm thinking'],
    ['🫡', 'saludo militar respeto salute'],
    ['🤐', 'boca cerrada callado cremallera zipper mouth'],
    ['🤨', 'ceja levantada sospecha raised eyebrow suspicious'],
    ['😐', 'neutral serio inexpresivo neutral face'],
    ['😑', 'sin expresion meh expressionless'],
    ['😶', 'sin boca sin palabras no mouth speechless'],
    ['😏', 'sonrisa picara presumido smirk'],
    ['😒', 'aburrido molesto unamused'],
    ['🙄', 'ojos en blanco fastidio eye roll'],
    ['😬', 'mueca incomodo nervios grimace awkward'],
    ['😌', 'aliviado tranquilo relieved calm'],
    ['😔', 'pensativo triste decaido pensive sad'],
    ['😪', 'sueno somnoliento sleepy'],
    ['😴', 'dormido dormir zzz sleeping'],
    ['😷', 'cubrebocas mascarilla enfermo mask sick'],
    ['🤒', 'fiebre termometro enfermo fever sick'],
    ['🤢', 'nauseas asco verde nauseated'],
    ['🤮', 'vomito vomitar asco vomit'],
    ['🥵', 'calor caliente sudor hot'],
    ['🥶', 'frio congelado cold freezing'],
    ['🤯', 'mente explota impactado mind blown'],
    ['🥳', 'fiesta celebrar cumpleanos party celebrate'],
    ['😎', 'lentes de sol cool genial sunglasses'],
    ['🤓', 'nerd lentes estudioso geek'],
    ['🧐', 'monoculo analizar curioso monocle'],
    ['😕', 'confundido confused'],
    ['😟', 'preocupado worried'],
    ['🙁', 'triste ceno fruncido frown sad'],
    ['😮', 'sorpresa boca abierta asombro wow surprised'],
    ['😲', 'asombrado impactado astonished shocked'],
    ['😳', 'sonrojado avergonzado flushed embarrassed'],
    ['🥺', 'suplicando ojitos por favor pleading puppy eyes'],
    ['🥹', 'conmovido lagrimas contenidas holding back tears'],
    ['😨', 'miedo asustado fearful scared'],
    ['😰', 'ansiedad sudor frio anxious'],
    ['😢', 'llorando lagrima triste crying tear sad'],
    ['😭', 'llanto llorar mucho sollozo sob crying'],
    ['😱', 'grito terror panico scream horror'],
    ['😩', 'cansado agotado weary tired'],
    ['😤', 'enojado resoplido triunfo huffing frustrated'],
    ['😡', 'furioso enojado rojo angry rage pouting'],
    ['😠', 'enojado molesto angry mad'],
    ['🤬', 'groserias maldiciendo insultos cursing swearing'],
    ['😈', 'diablo travieso cuernos devil smiling imp'],
    ['💀', 'calavera muerto me muero skull dead'],
    ['💩', 'popo caca poop'],
    ['🤡', 'payaso clown'],
    ['👻', 'fantasma halloween ghost'],
    ['🤖', 'robot bot ia ai']
  ],
  gestures: [
    ['👋', 'hola adios saludo mano wave hello bye'],
    ['🤚', 'mano levantada raised back hand'],
    ['✋', 'mano alto alto ahi stop raised hand'],
    ['👌', 'ok perfecto bien ok hand'],
    ['🤌', 'dedos juntos italiano pinched fingers'],
    ['✌️', 'paz victoria dos peace victory'],
    ['🤞', 'dedos cruzados suerte crossed fingers luck'],
    ['🤟', 'te quiero rock love you gesture'],
    ['🤘', 'rock cuernos metal horns'],
    ['🤙', 'llamame shaka call me'],
    ['👈', 'izquierda senalar point left'],
    ['👉', 'derecha senalar point right'],
    ['👆', 'arriba senalar point up'],
    ['👇', 'abajo senalar point down'],
    ['☝️', 'indice uno atencion index up'],
    ['👍', 'like pulgar arriba bien si ok thumbs up yes'],
    ['👎', 'dislike pulgar abajo mal no thumbs down'],
    ['✊', 'puno fuerza raised fist'],
    ['👊', 'puno golpe chocala fist bump punch'],
    ['👏', 'aplausos aplaudir bravo clap applause'],
    ['🙌', 'manos arriba celebrar hurra raising hands'],
    ['👐', 'manos abiertas open hands'],
    ['🤲', 'palmas juntas rezar ofrecer palms up'],
    ['🤝', 'apreton de manos trato acuerdo handshake deal'],
    ['🙏', 'gracias por favor rezar orar pray thanks please'],
    ['✍️', 'escribir escribiendo writing hand'],
    ['💅', 'unas manicure esmalte nail polish'],
    ['💪', 'fuerza musculo biceps fuerte strong muscle'],
    ['🫶', 'manos corazon amor heart hands'],
    ['🫵', 'tu senalarte you point at viewer'],
    ['👀', 'ojos mirando ver eyes looking'],
    ['🧠', 'cerebro mente inteligente brain smart'],
    ['🙋', 'levantar la mano yo pregunta raising hand'],
    ['🙅', 'no prohibido gesture no'],
    ['🤷', 'no se encogerse de hombros shrug idk'],
    ['🤦', 'palma en la cara facepalm'],
    ['🙇', 'reverencia disculpa bow sorry'],
    ['💁', 'informacion persona tipping hand'],
    ['🏃', 'correr corriendo prisa run running'],
    ['💃', 'bailar bailarina fiesta dance dancer'],
    ['🕺', 'bailar hombre bailando dancing man'],
    ['👨‍💻', 'programador computadora developer coder'],
    ['👶', 'bebe nino baby']
  ],
  hearts: [
    ['❤️', 'corazon rojo amor te quiero red heart love'],
    ['🧡', 'corazon naranja orange heart'],
    ['💛', 'corazon amarillo yellow heart'],
    ['💚', 'corazon verde green heart'],
    ['💙', 'corazon azul blue heart'],
    ['🩵', 'corazon azul claro light blue heart'],
    ['💜', 'corazon morado purple heart'],
    ['🤎', 'corazon cafe marron brown heart'],
    ['🖤', 'corazon negro black heart'],
    ['🩶', 'corazon gris grey heart'],
    ['🤍', 'corazon blanco white heart'],
    ['🩷', 'corazon rosa pink heart'],
    ['💔', 'corazon roto desamor broken heart'],
    ['❤️‍🔥', 'corazon en llamas pasion heart on fire'],
    ['❤️‍🩹', 'corazon sanando vendado mending heart'],
    ['❣️', 'corazon exclamacion heart exclamation'],
    ['💕', 'dos corazones amor two hearts'],
    ['💞', 'corazones girando revolving hearts'],
    ['💓', 'corazon latiendo beating heart'],
    ['💗', 'corazon creciendo growing heart'],
    ['💖', 'corazon brillante sparkling heart'],
    ['💘', 'corazon flecha cupido arrow heart cupid'],
    ['💝', 'corazon regalo moño gift heart'],
    ['💟', 'corazon decoracion heart decoration'],
    ['💌', 'carta de amor love letter'],
    ['💋', 'beso labios marca kiss mark lips'],
    ['💍', 'anillo compromiso boda ring engagement'],
    ['💐', 'ramo flores bouquet flowers'],
    ['🌹', 'rosa flor amor rose flower'],
    ['😻', 'gato enamorado heart eyes cat'],
    ['💑', 'pareja corazon couple heart'],
    ['💏', 'beso pareja kiss couple'],
    ['🫂', 'abrazo personas people hugging'],
    ['♥️', 'corazon carta baraja heart suit'],
    ['💯', 'cien perfecto 100 hundred'],
    ['💢', 'enojo simbolo anger symbol'],
    ['💥', 'explosion choque boom collision'],
    ['💫', 'mareo estrella dizzy'],
    ['✨', 'brillos destellos magia sparkles'],
    ['🔥', 'fuego llamas genial fire lit hot']
  ],
  animals: [
    ['🐶', 'perro perrito cachorro dog puppy'],
    ['🐱', 'gato gatito michi cat kitten'],
    ['🐭', 'raton mouse'],
    ['🐹', 'hamster'],
    ['🐰', 'conejo conejito bunny rabbit'],
    ['🦊', 'zorro fox'],
    ['🐻', 'oso bear'],
    ['🐼', 'panda'],
    ['🐨', 'koala'],
    ['🐯', 'tigre tiger'],
    ['🦁', 'leon lion'],
    ['🐮', 'vaca cow'],
    ['🐷', 'cerdo puerco cochino pig'],
    ['🐸', 'rana sapo frog'],
    ['🐵', 'mono chango monkey'],
    ['🙈', 'mono no ver tapar ojos see no evil monkey'],
    ['🙉', 'mono no oir hear no evil'],
    ['🙊', 'mono no hablar speak no evil'],
    ['🐔', 'gallina pollo chicken'],
    ['🐧', 'pinguino penguin'],
    ['🐦', 'pajaro ave bird'],
    ['🦅', 'aguila eagle'],
    ['🦉', 'buho lechuza owl'],
    ['🐴', 'caballo horse'],
    ['🦄', 'unicornio unicorn'],
    ['🐝', 'abeja bee'],
    ['🦋', 'mariposa butterfly'],
    ['🐌', 'caracol lento snail'],
    ['🐞', 'catarina mariquita ladybug'],
    ['🐢', 'tortuga turtle'],
    ['🐍', 'serpiente vibora snake'],
    ['🐙', 'pulpo octopus'],
    ['🐬', 'delfin dolphin'],
    ['🐳', 'ballena whale'],
    ['🦈', 'tiburon shark'],
    ['🐊', 'cocodrilo crocodile'],
    ['🐘', 'elefante elephant'],
    ['🦒', 'jirafa giraffe'],
    ['🐾', 'huellas patitas paw prints'],
    ['🌵', 'cactus nopal desierto'],
    ['🌲', 'pino arbol tree evergreen'],
    ['🌴', 'palmera playa palm tree'],
    ['🍀', 'trebol suerte four leaf clover luck'],
    ['🌻', 'girasol sunflower'],
    ['🌸', 'flor de cerezo sakura cherry blossom'],
    ['🌷', 'tulipan tulip'],
    ['🌈', 'arcoiris rainbow'],
    ['☀️', 'sol soleado sun sunny'],
    ['🌙', 'luna noche moon night'],
    ['⭐', 'estrella star'],
    ['⚡', 'rayo electricidad energia lightning zap'],
    ['❄️', 'copo de nieve frio snowflake'],
    ['🌧️', 'lluvia nube rain cloud'],
    ['🌊', 'ola mar oceano wave ocean']
  ],
  food: [
    ['🍎', 'manzana roja apple'],
    ['🍊', 'naranja mandarina orange tangerine'],
    ['🍋', 'limon amarillo lemon'],
    ['🍌', 'platano banana'],
    ['🍉', 'sandia watermelon'],
    ['🍇', 'uvas grapes'],
    ['🍓', 'fresa strawberry'],
    ['🍒', 'cerezas cherries'],
    ['🍑', 'durazno melocoton peach'],
    ['🥭', 'mango'],
    ['🍍', 'pina pineapple'],
    ['🥥', 'coco coconut'],
    ['🥑', 'aguacate avocado'],
    ['🌶️', 'chile picante pepper hot'],
    ['🌽', 'elote maiz corn'],
    ['🥕', 'zanahoria carrot'],
    ['🍞', 'pan bread'],
    ['🧀', 'queso cheese'],
    ['🥚', 'huevo egg'],
    ['🍳', 'huevo estrellado sarten cocinar cooking'],
    ['🥓', 'tocino bacon'],
    ['🍔', 'hamburguesa burger'],
    ['🍟', 'papas fritas fries'],
    ['🍕', 'pizza'],
    ['🌭', 'hot dog salchicha jocho'],
    ['🌮', 'taco tacos'],
    ['🌯', 'burrito'],
    ['🥗', 'ensalada salad'],
    ['🍝', 'espagueti pasta spaghetti'],
    ['🍜', 'ramen sopa fideos noodles'],
    ['🍣', 'sushi'],
    ['🍤', 'camaron frito shrimp'],
    ['🍦', 'helado nieve ice cream'],
    ['🍩', 'dona donut'],
    ['🍪', 'galleta cookie'],
    ['🎂', 'pastel cumpleanos birthday cake'],
    ['🍰', 'rebanada pastel cake slice'],
    ['🍫', 'chocolate'],
    ['🍿', 'palomitas popcorn cine'],
    ['☕', 'cafe taza coffee'],
    ['🍵', 'te taza tea'],
    ['🥤', 'refresco vaso popote soda drink'],
    ['🍺', 'cerveza chela beer'],
    ['🍻', 'brindis cervezas salud cheers beers'],
    ['🍷', 'vino copa wine'],
    ['🥂', 'brindis champan salud champagne toast'],
    ['🍾', 'botella celebracion champagne bottle'],
    ['🧉', 'mate'],
    ['💧', 'agua gota water drop']
  ],
  objects: [
    ['📱', 'celular telefono movil phone mobile'],
    ['💻', 'laptop computadora portatil computer'],
    ['🖥️', 'monitor computadora escritorio desktop'],
    ['⌨️', 'teclado keyboard'],
    ['🖨️', 'impresora printer'],
    ['📷', 'camara foto camera photo'],
    ['📸', 'camara flash foto selfie camera flash'],
    ['🎥', 'camara de cine video movie camera'],
    ['📞', 'telefono llamada phone call'],
    ['🔋', 'bateria battery'],
    ['🔌', 'enchufe clavija plug'],
    ['💡', 'foco idea bombilla light bulb'],
    ['🔦', 'linterna flashlight'],
    ['📦', 'paquete caja envio package box'],
    ['🛒', 'carrito compras shopping cart'],
    ['💰', 'bolsa dinero money bag'],
    ['💵', 'billete dolar dinero dollar money'],
    ['💳', 'tarjeta credito pago credit card'],
    ['🧾', 'recibo ticket factura receipt'],
    ['📈', 'grafica subiendo ventas chart up'],
    ['📉', 'grafica bajando chart down'],
    ['📊', 'grafica barras estadisticas bar chart'],
    ['📅', 'calendario fecha calendar date'],
    ['⏰', 'alarma reloj despertador alarm clock'],
    ['⌛', 'reloj de arena tiempo hourglass'],
    ['📌', 'chincheta fijar pin pushpin'],
    ['📎', 'clip adjunto paperclip'],
    ['✏️', 'lapiz pencil'],
    ['📝', 'nota memo apuntes notes memo'],
    ['📄', 'documento pagina hoja document page'],
    ['📁', 'carpeta folder'],
    ['📚', 'libros estudiar books'],
    ['🔒', 'candado cerrado seguro lock'],
    ['🔑', 'llave clave key'],
    ['🔧', 'llave inglesa herramienta wrench tool'],
    ['🔨', 'martillo hammer'],
    ['⚙️', 'engrane configuracion gear settings'],
    ['🧪', 'tubo de ensayo quimica laboratorio test tube chemistry'],
    ['💊', 'pastilla medicina pill medicine'],
    ['🚗', 'carro coche auto car'],
    ['🚚', 'camion entrega envio truck delivery'],
    ['✈️', 'avion viaje airplane travel'],
    ['🚀', 'cohete lanzamiento rocket launch'],
    ['🏠', 'casa hogar house home'],
    ['🏢', 'oficina edificio office building'],
    ['🎁', 'regalo gift present'],
    ['🎈', 'globo balloon'],
    ['🎉', 'fiesta confeti celebracion party popper tada'],
    ['🎊', 'confeti bola confetti'],
    ['🏆', 'trofeo ganador campeon trophy winner'],
    ['🥇', 'medalla oro primer lugar gold medal'],
    ['⚽', 'futbol balon soccer ball'],
    ['🏀', 'basquetbol baloncesto basketball'],
    ['🎮', 'videojuego control gaming'],
    ['🎵', 'musica nota cancion music note'],
    ['🎧', 'audifonos auriculares headphones'],
    ['🎤', 'microfono cantar karaoke microphone']
  ],
  symbols: [
    ['✅', 'check listo hecho correcto si done yes'],
    ['☑️', 'casilla marcada check box'],
    ['✔️', 'palomita check mark'],
    ['❌', 'equis no incorrecto cancelar cross x'],
    ['❎', 'equis cuadro cross mark button'],
    ['❗', 'exclamacion importante exclamation'],
    ['❓', 'pregunta interrogacion question'],
    ['⁉️', 'exclamacion pregunta interrobang'],
    ['⚠️', 'advertencia peligro cuidado warning'],
    ['🚫', 'prohibido no permitido prohibited'],
    ['⛔', 'no entrar alto no entry'],
    ['🆗', 'ok boton'],
    ['🆕', 'nuevo new'],
    ['🆓', 'gratis free'],
    ['🔝', 'top arriba lo mejor'],
    ['🔴', 'circulo rojo red circle'],
    ['🟠', 'circulo naranja orange circle'],
    ['🟡', 'circulo amarillo yellow circle'],
    ['🟢', 'circulo verde green circle'],
    ['🔵', 'circulo azul blue circle'],
    ['🟣', 'circulo morado purple circle'],
    ['⚫', 'circulo negro black circle'],
    ['⚪', 'circulo blanco white circle'],
    ['➡️', 'flecha derecha arrow right'],
    ['⬅️', 'flecha izquierda arrow left'],
    ['⬆️', 'flecha arriba arrow up'],
    ['⬇️', 'flecha abajo arrow down'],
    ['🔄', 'actualizar repetir ciclo refresh repeat'],
    ['🔁', 'repetir repeat'],
    ['➕', 'mas sumar plus add'],
    ['➖', 'menos restar minus'],
    ['✖️', 'multiplicar por multiply'],
    ['➗', 'dividir divide'],
    ['💲', 'dolar precio dollar sign'],
    ['™️', 'marca registrada trademark'],
    ['©️', 'copyright derechos'],
    ['#️⃣', 'numero gato hashtag'],
    ['🔟', 'diez ten'],
    ['🆘', 'auxilio ayuda sos help'],
    ['💤', 'dormir zzz sleep'],
    ['💬', 'globo dialogo mensaje chat speech'],
    ['🗨️', 'burbuja comentario speech bubble'],
    ['🔔', 'campana notificacion bell notification'],
    ['🔕', 'silencio sin sonido mute bell'],
    ['📢', 'altavoz anuncio megafono loudspeaker announcement'],
    ['♻️', 'reciclar reciclaje recycle'],
    ['🇲🇽', 'mexico bandera flag mexico'],
    ['🏁', 'bandera meta final checkered flag finish']
  ]
};

const CATEGORY_META = [
  { id: 'recent', label: 'Recientes', icon: '🕘' },
  { id: 'smileys', label: 'Caritas', icon: '😀' },
  { id: 'gestures', label: 'Gestos', icon: '👋' },
  { id: 'hearts', label: 'Corazones', icon: '❤️' },
  { id: 'animals', label: 'Animales', icon: '🐶' },
  { id: 'food', label: 'Comida', icon: '🍔' },
  { id: 'objects', label: 'Objetos', icon: '💡' },
  { id: 'symbols', label: 'Símbolos', icon: '🔣' }
];

/** Fold case + accents so "corazón" === "corazon". */
export function normalizeEmojiQuery(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * EMOJI_CATEGORIES — 8 frozen categories: { id, label, icon, emojis: [{ emoji, keywords }] }.
 * The 'recent' category is intentionally empty here; read it via getRecentEmojis().
 */
export const EMOJI_CATEGORIES = Object.freeze(CATEGORY_META.map((meta) => Object.freeze({
  ...meta,
  emojis: Object.freeze((RAW[meta.id] || []).map(([emoji, keywords]) => Object.freeze({
    emoji,
    keywords: normalizeEmojiQuery(keywords)
  })))
})));

const ALL_EMOJIS = Object.freeze(EMOJI_CATEGORIES.flatMap((c) => c.emojis));

/**
 * searchEmojis(query, limit = 96) → string[] of emoji characters.
 * Every whitespace-separated query term must appear (substring) in the entry keywords.
 * Results whose keywords start with the first term rank first.
 */
export function searchEmojis(query, limit = 96) {
  const q = normalizeEmojiQuery(query);
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const prefixHits = [];
  const otherHits = [];
  const seen = new Set();
  for (const entry of ALL_EMOJIS) {
    if (seen.has(entry.emoji)) continue;
    if (!terms.every((t) => entry.keywords.includes(t))) continue;
    seen.add(entry.emoji);
    const words = entry.keywords.split(' ');
    if (words.some((w) => w.startsWith(terms[0]))) prefixHits.push(entry.emoji);
    else otherHits.push(entry.emoji);
  }
  return prefixHits.concat(otherHits).slice(0, Math.max(0, limit));
}

function getStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** getRecentEmojis() → string[] (most recent first, max 32). Never throws. */
export function getRecentEmojis() {
  try {
    const storage = getStorage();
    if (!storage) return [];
    const parsed = JSON.parse(storage.getItem(RECENTS_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => typeof e === 'string' && e.length > 0 && e.length <= 16).slice(0, RECENTS_MAX);
  } catch {
    return [];
  }
}

/** recordRecentEmoji(emoji) → updated string[] of recents (moved to front, de-duplicated). */
export function recordRecentEmoji(emoji) {
  const e = String(emoji || '');
  if (!e || e.length > 16) return getRecentEmojis();
  const next = [e, ...getRecentEmojis().filter((x) => x !== e)].slice(0, RECENTS_MAX);
  try {
    getStorage()?.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {}
  return next;
}
