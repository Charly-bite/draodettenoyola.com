/**
 * media/ptt-player.js — 1:1 WhatsApp Voice Note Player (X7 + B4 Parity).
 *
 * - Authentic WhatsApp layout: 40px avatar + mic badge (swaps to shared 1x/1.5x/2x pill while active)
 * - Bare play/pause icon (no filled accent circle)
 * - Inline timestamp/ticks slot inside the duration subrow (eliminates 3rd footer row!)
 * - preload="none" (stops 30 eager fetches on chat open!)
 * - Handles play() rejection cleanly (never silent dead button!)
 * - Guards Chromium WebM duration === Infinity safely
 */

import { transcribeVoiceNote } from '../api.js';
import { createAvatarNode, el, formatDuration, svgIcon } from '../dom.js';
import { store } from '../store.js';
import { createWaveformNode } from './waveform.js';

const SPEEDS = [1, 1.5, 2];
let globalSpeedIdx = 0;
let activeAudio = null;
let toastCallback = null;

export function configurePttPlayer({ onToast } = {}) {
  if (onToast) toastCallback = onToast;
}

export function pauseActivePtt(except = null) {
  if (activeAudio && activeAudio !== except && !activeAudio.paused) {
    activeAudio.pause();
  }
}

/** Resolve finite duration safely even for Chromium WebM recordings reporting Infinity */
function getSafeDuration(audio) {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  if (audio.seekable && audio.seekable.length > 0) {
    const end = audio.seekable.end(audio.seekable.length - 1);
    if (Number.isFinite(end) && end > 0) return end;
  }
  if (audio.buffered && audio.buffered.length > 0) {
    const end = audio.buffered.end(audio.buffered.length - 1);
    if (Number.isFinite(end) && end > 0) return end;
  }
  return 0;
}

export function createPttPlayerCard({
  url,
  filename,
  chatId,
  fromMe = false,
  senderName = '',
  avatarUrl = null,
  waveform = null,
  initialTranscript = null,
  inlineMetaNode = null
}) {
  const cached = initialTranscript || store.state.voiceTranscripts.get(filename)?.text || '';
  let maxObservedTime = 0;

  // X7: preload="none" avoids firing dozens of requests when opening a chat!
  const audio = el('audio', {
    src: url,
    preload: 'none',
    hidden: true
  });

  const playIcon = svgIcon('play', 20);
  const pauseIcon = svgIcon('pause', 20);
  const playBtn = el('button', {
    type: 'button',
    class: 'wa-ptt-play-bare',
    'aria-label': 'Reproducir nota de voz',
    title: 'Reproducir / Pausar'
  }, playIcon);

  // Avatar + mic badge (swaps to speed pill while playing!)
  const avatarSlot = el('div', { class: 'wa-ptt-avatar-wrap' });
  const avatarVisual = el('div', { class: 'wa-ptt-avatar-wrap' },
    createAvatarNode({
      chatId: fromMe ? 'me' : (chatId || senderName),
      name: fromMe ? 'Tú' : (senderName || 'WA'),
      avatarUrl: fromMe ? null : avatarUrl,
      size: 'sm'
    }),
    el('span', { class: 'wa-ptt-mic-badge' }, svgIcon('mic', 11))
  );

  const speedPill = el('button', {
    type: 'button',
    class: 'wa-ptt-speed-pill',
    title: 'Cambiar velocidad (1x / 1.5x / 2x)',
    text: `${SPEEDS[globalSpeedIdx]}x`
  });

  const showAvatar = () => avatarSlot.replaceChildren(avatarVisual);
  const showSpeedPill = () => {
    speedPill.textContent = `${SPEEDS[globalSpeedIdx]}x`;
    avatarSlot.replaceChildren(speedPill);
  };
  showAvatar();

  const timeNode = el('span', { class: 'wa-ptt-time', text: '0:00' });

  const transcribeLabel = el('span', { text: cached ? 'Texto' : 'IA' });
  const transcribeBtn = el('button', {
    type: 'button',
    class: 'wa-ptt-transcribe',
    title: 'Transcribir nota de voz con Whisper IA'
  }, svgIcon('sparkle', 10), transcribeLabel);

  const transcriptBox = el('div', {
    class: 'wa-ptt-transcript',
    hidden: !cached,
    text: cached
  });

  const wf = createWaveformNode({
    seedKey: filename || url,
    peaks: waveform,
    onSeek: (ratio) => {
      const dur = getSafeDuration(audio) || maxObservedTime;
      if (dur > 0) {
        try {
          audio.currentTime = ratio * dur;
        } catch {}
        wf.setProgress(ratio);
        timeNode.textContent = formatDuration(ratio * dur);
      }
    }
  });

  playBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (audio.paused) {
      pauseActivePtt(audio);
      activeAudio = audio;
      audio.playbackRate = SPEEDS[globalSpeedIdx];
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          playBtn.replaceChildren(playIcon);
          showAvatar();
          toastCallback?.(`No se pudo reproducir el audio (${err?.name || 'formato no soportado'})`, true);
        });
      }
    } else {
      audio.pause();
    }
  });

  speedPill.addEventListener('click', (ev) => {
    ev.stopPropagation();
    globalSpeedIdx = (globalSpeedIdx + 1) % SPEEDS.length;
    const next = SPEEDS[globalSpeedIdx];
    audio.playbackRate = next;
    speedPill.textContent = `${next}x`;
  });

  if (!filename || filename.startsWith('opt_')) {
    transcribeBtn.hidden = true;
  }

  transcribeBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (transcriptBox.textContent) {
      transcriptBox.hidden = !transcriptBox.hidden;
      return;
    }
    transcribeBtn.disabled = true;
    transcribeLabel.textContent = '...';
    try {
      const res = await transcribeVoiceNote(filename, chatId);
      const text = res?.text || 'Sin texto detectado';
      transcriptBox.textContent = text;
      transcriptBox.hidden = false;
      transcribeLabel.textContent = 'Texto';
    } catch (err) {
      transcriptBox.textContent = `Error: ${err.message}`;
      transcriptBox.hidden = false;
      transcribeLabel.textContent = 'Reintentar';
    } finally {
      transcribeBtn.disabled = false;
    }
  });

  const updateDurationDisplay = () => {
    const dur = getSafeDuration(audio);
    if (dur > 0 && audio.paused) {
      timeNode.textContent = formatDuration(dur);
    }
  };

  audio.addEventListener('loadedmetadata', updateDurationDisplay);
  audio.addEventListener('durationchange', updateDurationDisplay);

  audio.addEventListener('timeupdate', () => {
    if (audio.currentTime > maxObservedTime) maxObservedTime = audio.currentTime;
    const dur = getSafeDuration(audio);
    if (dur > 0) {
      wf.setProgress(audio.currentTime / dur);
    } else if (maxObservedTime > 0) {
      // WebM Infinity duration fallback: keep progress visually alive instead of frozen!
      wf.setProgress(Math.min(0.95, (audio.currentTime % 30) / 30));
    }
    timeNode.textContent = formatDuration(audio.currentTime);
  });

  audio.addEventListener('play', () => {
    pauseActivePtt(audio);
    activeAudio = audio;
    audio.playbackRate = SPEEDS[globalSpeedIdx];
    playBtn.replaceChildren(pauseIcon);
    showSpeedPill();
  });

  audio.addEventListener('pause', () => {
    playBtn.replaceChildren(playIcon);
    if (audio.currentTime === 0 || audio.ended) showAvatar();
  });

  audio.addEventListener('ended', () => {
    playBtn.replaceChildren(playIcon);
    showAvatar();
    wf.setProgress(0);
    const dur = getSafeDuration(audio) || maxObservedTime;
    timeNode.textContent = formatDuration(dur);
  });

  audio.addEventListener('error', () => {
    playBtn.replaceChildren(playIcon);
    showAvatar();
  });

  const card = el('div', { class: 'wa-ptt-card', dataset: { audioFile: filename || '' } },
    el('div', { class: 'wa-ptt-main' },
      avatarSlot,
      playBtn,
      el('div', { class: 'wa-ptt-wave-col' },
        wf.element,
        el('div', { class: 'wa-ptt-subrow' },
          el('div', { class: 'wa-ptt-left-meta' }, timeNode, transcribeBtn),
          inlineMetaNode ? el('div', { class: 'wa-ptt-inline-meta' }, inlineMetaNode) : null
        )
      )
    ),
    transcriptBox,
    audio
  );

  card._updateTranscript = (text) => {
    if (text && !transcriptBox.textContent) {
      transcriptBox.textContent = text;
      transcriptBox.hidden = false;
      transcribeLabel.textContent = 'Texto';
    }
  };

  return card;
}
