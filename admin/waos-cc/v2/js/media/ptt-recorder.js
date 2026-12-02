/**
 * media/ptt-recorder.js — WebM/Opus & OGG/Opus Voice Note Recorder (W8 & W4 Hardened).
 *
 * - W8: Synchronous `starting` guard prevents duplicate getUserMedia streams on double click
 *   and stops tracks immediately if chat changed or hostEl detached while awaiting permission.
 * - W4: Inserts an optimistic PTT bubble immediately on Send, patches ack:-1 + retry on failure!
 * - Always cleans up MediaStream tracks & AudioContext.
 * - T4: Pausing assembles the chunks recorded so far into a temporary Blob + object URL and shows an
 *   inline play/pause + scrubber preview; the URL is revoked immediately on resume, discard or send.
 */

import { blobToDataUrl, makeIdempotencyKey, sendMediaMessage, sendTypingIndicator } from '../api.js';
import { el, formatDuration, svgIcon } from '../dom.js';
import { store } from '../store.js';
import { pauseActivePtt } from './ptt-player.js';
import { LiveWaveformMeter } from './waveform.js';

function pickSupportedAudioMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    { mime: 'audio/ogg;codecs=opus', ext: 'ogg', cleanMime: 'audio/ogg' },
    { mime: 'audio/webm;codecs=opus', ext: 'webm', cleanMime: 'audio/webm' },
    { mime: 'audio/webm', ext: 'webm', cleanMime: 'audio/webm' },
    { mime: 'audio/mp4', ext: 'm4a', cleanMime: 'audio/mp4' }
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(c.mime)) {
      return c;
    }
  }
  return { mime: '', ext: 'webm', cleanMime: 'audio/webm' };
}

function stopStreamTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch {}
  }
}

export class PttRecorderController {
  constructor({ onDone, onError, onToast }) {
    this.onDone = onDone;
    this.onError = onError;
    this.onToast = onToast;
    this.recorder = null;
    this.stream = null;
    this.meter = null;
    this.chunks = [];
    this.timerId = null;
    this.startedAt = 0;
    this.elapsedMs = 0;
    this.paused = false;
    this.starting = false;
    this.active = false;
    this.chatId = null;
    this.mimeSpec = null;
    this.ui = null; // { bar, waveHost, dot, pauseBtn }
    this.preview = null; // { url, audio, node }
    this.previewToken = 0;
  }

  async start(chatId, hostEl, { quotedMessageId = null, quotedMsg = null } = {}) {
    // W8: Synchronous guard BEFORE async permission prompt!
    if (this.active || this.starting) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onError?.('Micrófono no disponible en este navegador o contexto inseguro');
      return;
    }
    const spec = pickSupportedAudioMime();
    if (!spec) {
      this.onError?.('MediaRecorder no soportado en este navegador');
      return;
    }

    pauseActivePtt(null);
    this.starting = true;
    this.chatId = chatId;

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      this.starting = false;
      this.chatId = null;
      this.onError?.(`Permiso de micrófono denegado: ${err.message}`);
      return;
    }

    // W8: If cancelled, chat changed, or host detached during permission prompt -> stop tracks & bail!
    if (!this.starting || store.state.activeChatId !== chatId || !hostEl || !hostEl.isConnected) {
      stopStreamTracks(stream);
      this.starting = false;
      this.chatId = null;
      return;
    }

    this.stream = stream;
    this.mimeSpec = spec;
    this.chunks = [];
    this.elapsedMs = 0;
    this.paused = false;
    this.starting = false;
    this.active = true;
    this.startedAt = Date.now();

    const opts = spec.mime ? { mimeType: spec.mime } : {};
    this.recorder = new MediaRecorder(this.stream, opts);
    this.recorder.addEventListener('dataavailable', (ev) => {
      if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
    });

    sendTypingIndicator(chatId, 'recording');

    const timerNode = el('span', { class: 'wa-rec-timer', text: '0:00' });
    const waveHost = el('div', { class: 'wa-rec-wave' });
    const cancelBtn = el('button', {
      type: 'button',
      class: 'wa-icon-btn',
      title: 'Descartar audio',
      'aria-label': 'Descartar grabación'
    }, svgIcon('trash', 19));

    const pauseBtn = el('button', {
      type: 'button',
      class: 'wa-icon-btn',
      title: 'Pausar / Reanudar',
      'aria-label': 'Pausar grabación'
    }, svgIcon('pause', 18));

    const sendBtn = el('button', {
      type: 'button',
      class: 'wa-send-btn is-ready',
      title: 'Enviar nota de voz',
      'aria-label': 'Enviar nota de voz'
    }, svgIcon('send', 19));

    const dotNode = el('span', { class: 'wa-rec-dot' });
    const bar = el('div', { class: 'wa-recorder-bar' },
      cancelBtn,
      dotNode,
      timerNode,
      waveHost,
      pauseBtn,
      sendBtn
    );
    hostEl.replaceChildren(bar);
    this.ui = { bar, waveHost, dot: dotNode, pauseBtn };

    this.meter = new LiveWaveformMeter(waveHost);
    this.meter.start(this.stream);

    this.timerId = setInterval(() => {
      if (!this.paused) {
        const totalSec = (this.elapsedMs + (Date.now() - this.startedAt)) / 1000;
        timerNode.textContent = formatDuration(totalSec);
      }
    }, 250);

    cancelBtn.addEventListener('click', () => this.cancel());

    pauseBtn.addEventListener('click', () => {
      if (!this.recorder) return;
      if (!this.paused && typeof this.recorder.pause === 'function') {
        this.recorder.pause();
        this.elapsedMs += Date.now() - this.startedAt;
        this.paused = true;
        pauseBtn.replaceChildren(svgIcon('mic', 18));
        pauseBtn.title = 'Reanudar grabación';
        pauseBtn.setAttribute('aria-label', 'Reanudar grabación');
        dotNode.hidden = true;
        this.#showPausedPreview();
      } else if (this.paused && typeof this.recorder.resume === 'function') {
        this.#disposePreview();
        this.recorder.resume();
        this.startedAt = Date.now();
        this.paused = false;
        pauseBtn.replaceChildren(svgIcon('pause', 18));
        pauseBtn.title = 'Pausar grabación';
        pauseBtn.setAttribute('aria-label', 'Pausar grabación');
        dotNode.hidden = false;
      }
    });

    sendBtn.addEventListener('click', () => {
      sendBtn.disabled = true;
      this.#finishAndSend({ quotedMessageId, quotedMsg });
    });

    this.recorder.start(200);
  }

  async #finishAndSend({ quotedMessageId, quotedMsg }) {
    if (!this.active || !this.recorder) return;
    this.#disposePreview();
    const chatId = this.chatId;
    const spec = this.mimeSpec;

    const blob = await new Promise((resolve) => {
      this.recorder.addEventListener('stop', () => {
        const actualMime = this.recorder.mimeType || spec.cleanMime || 'audio/webm';
        resolve(new Blob(this.chunks, { type: actualMime }));
      }, { once: true });
      if (this.recorder.state !== 'inactive') {
        this.recorder.stop();
      } else {
        resolve(new Blob(this.chunks, { type: spec.cleanMime || 'audio/webm' }));
      }
    });

    this.#cleanup();
    sendTypingIndicator(chatId, 'paused');

    if (!blob || blob.size < 256) {
      this.onError?.('Nota de voz demasiado corta');
      this.onDone?.(false);
      return;
    }

    this.onDone?.(true);

    const optId = makeIdempotencyKey();
    const mime = (blob.type || spec.cleanMime || 'audio/webm').split(';')[0];
    const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
    const filename = `ptt_${Date.now()}.${ext}`;

    let dataUrl = '';
    try {
      dataUrl = await blobToDataUrl(blob);
    } catch (err) {
      this.onError?.(`Error leyendo nota de voz: ${err.message}`);
      return;
    }

    const objectUrl = URL.createObjectURL(blob);
    const retryPayload = {
      kind: 'ptt',
      chatId,
      mediaData: dataUrl,
      filename,
      mimetype: mime,
      sendAsVoice: true,
      quotedMessageId,
      quotedMsg,
      idempotencyKey: optId
    };

    // W4: Optimistic PTT voice bubble immediately in chat!
    store.clearUnreadDivider(chatId);
    store.mergeMessages(chatId, [{
      id: optId,
      hexId: optId,
      clientMsgId: optId,
      chatId,
      fromMe: true,
      type: 'ptt',
      body: '',
      ts: Date.now(),
      ack: 0,
      quotedMsg,
      mediaInfo: { filename, mimetype: mime, objectUrl, sendAsVoice: true },
      source: 'manual:web',
      retryPayload
    }]);

    try {
      const res = await sendMediaMessage(retryPayload);
      const sentId = res?.messageId || res?.id || res?.messages?.[0]?.id || optId;
      const sentHex = res?.hexId || res?.messages?.[0]?.hexId || optId;
      store.mergeMessages(chatId, [{
        id: sentId,
        hexId: sentHex,
        clientMsgId: optId,
        chatId,
        fromMe: true,
        type: 'ptt',
        body: res?.savedMediaTag || '',
        ts: Date.now(),
        ack: 1,
        quotedMsg,
        mediaInfo: { filename, mimetype: mime, objectUrl, sendAsVoice: true },
        source: 'manual:web'
      }]);
    } catch (err) {
      store.markMessageFailed(chatId, optId, err.message);
      this.onError?.(`Error enviando nota de voz: ${err.message}`);
    }
  }

  cancel() {
    const cid = this.chatId;
    this.starting = false;
    if (this.recorder && this.recorder.state !== 'inactive') {
      try { this.recorder.stop(); } catch {}
    }
    this.#cleanup();
    if (cid) sendTypingIndicator(cid, 'paused');
    this.onDone?.(false);
  }

  /** Build an inline listen-before-send player from the chunks recorded so far. */
  #showPausedPreview() {
    if (!this.recorder || !this.ui) return;
    this.#disposePreview();
    const token = ++this.previewToken;
    let built = false;

    const build = () => {
      if (built || token !== this.previewToken || !this.active || !this.paused || !this.ui) return;
      if (this.chunks.length === 0) return;
      built = true;
      const type = (this.recorder && this.recorder.mimeType) || this.mimeSpec?.cleanMime || 'audio/webm';
      const blob = new Blob(this.chunks, { type });
      const url = URL.createObjectURL(blob);
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.src = url;

      const knownSec = this.elapsedMs / 1000;
      const getDur = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : knownSec);

      const playBtn = el('button', {
        type: 'button',
        class: 'wa-ptt-play-bare',
        title: 'Escuchar',
        'aria-label': 'Escuchar grabación'
      }, svgIcon('play', 20));
      const scrubber = el('input', {
        type: 'range',
        class: 'wa-ptt-preview-scrubber',
        min: '0',
        max: '1000',
        step: '1',
        value: '0',
        'aria-label': 'Posición del audio',
        style: { flex: '1', 'min-width': '0', 'accent-color': 'var(--wa-accent)' }
      });
      const timeNode = el('span', { class: 'wa-rec-timer', text: formatDuration(knownSec) });

      const setIcon = (playing) => {
        playBtn.replaceChildren(svgIcon(playing ? 'pause' : 'play', 20));
        playBtn.title = playing ? 'Pausar' : 'Escuchar';
        playBtn.setAttribute('aria-label', playing ? 'Pausar reproducción' : 'Escuchar grabación');
      };

      playBtn.addEventListener('click', () => {
        if (audio.paused) {
          pauseActivePtt(null);
          if (audio.ended) {
            try { audio.currentTime = 0; } catch {}
          }
          audio.play().catch((err) => this.onError?.(`No se pudo reproducir: ${err.message}`));
        } else {
          audio.pause();
        }
      });
      audio.addEventListener('play', () => setIcon(true));
      audio.addEventListener('pause', () => setIcon(false));
      audio.addEventListener('ended', () => {
        setIcon(false);
        scrubber.value = '1000';
        timeNode.textContent = formatDuration(getDur());
      });
      audio.addEventListener('timeupdate', () => {
        const dur = getDur();
        if (dur > 0) scrubber.value = String(Math.min(1000, Math.round((audio.currentTime / dur) * 1000)));
        timeNode.textContent = formatDuration(audio.currentTime);
      });
      scrubber.addEventListener('input', () => {
        const dur = getDur();
        if (dur <= 0) return;
        try { audio.currentTime = (Number(scrubber.value) / 1000) * dur; } catch {}
        timeNode.textContent = formatDuration((Number(scrubber.value) / 1000) * dur);
      });

      const node = el('div', { class: 'wa-ptt-preview' }, playBtn, scrubber, timeNode);
      this.ui.waveHost.hidden = true;
      this.ui.waveHost.after(node);
      this.preview = { url, audio, node };
    };

    // Flush the in-flight chunk so the preview contains everything recorded until the pause.
    if (this.recorder.state === 'paused' && typeof this.recorder.requestData === 'function') {
      this.recorder.addEventListener('dataavailable', () => build(), { once: true });
      try {
        this.recorder.requestData();
      } catch {
        build();
      }
      setTimeout(build, 400); // fallback if no dataavailable fires
    } else {
      build();
    }
  }

  /** Stop and remove the paused preview, revoking its object URL immediately. */
  #disposePreview() {
    this.previewToken += 1;
    const p = this.preview;
    this.preview = null;
    if (p) {
      try { p.audio.pause(); } catch {}
      try {
        p.audio.removeAttribute('src');
        p.audio.load();
      } catch {}
      try { URL.revokeObjectURL(p.url); } catch {}
      p.node.remove();
    }
    if (this.ui && this.ui.waveHost) this.ui.waveHost.hidden = false;
  }

  #cleanup() {
    this.#disposePreview();
    this.ui = null;
    this.starting = false;
    this.active = false;
    clearInterval(this.timerId);
    this.timerId = null;
    if (this.meter) {
      this.meter.stop();
      this.meter = null;
    }
    stopStreamTracks(this.stream);
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
  }
}
