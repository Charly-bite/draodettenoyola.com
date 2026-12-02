/**
 * media/waveform.js — WhatsApp PTT Waveform Bars & Live Mic Amplitude Meter.
 *
 * - Playback uses server-provided peaks when present, or deterministic fallback peaks.
 * - X7: Full keyboard accessibility on waveform slider (ArrowLeft/ArrowRight/Home/End).
 * - Live recording uses AnalyserNode cleanly and ALWAYS closes AudioContext on stop.
 */

import { el } from '../dom.js';

const DEFAULT_BARS = 34;

/** Normalize server peaks (0..255 or 0..1 array) or generate deterministic fallback peaks */
export function resolveWaveformPeaks(seedKey, serverPeaks = null, count = DEFAULT_BARS) {
  if (Array.isArray(serverPeaks) && serverPeaks.length >= 8) {
    const out = [];
    const maxVal = Math.max(...serverPeaks.map((n) => Number(n) || 0), 1);
    const scale = maxVal > 1 ? maxVal : 1;
    for (let i = 0; i < count; i++) {
      const idx = Math.min(serverPeaks.length - 1, Math.floor((i / count) * serverPeaks.length));
      const v = Math.max(0.14, Math.min(1, (Number(serverPeaks[idx]) || 0) / scale));
      out.push(v);
    }
    return out;
  }

  const s = String(seedKey || 'ptt');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const out = [];
  for (let i = 0; i < count; i++) {
    h = (Math.imul(h ^ (i * 37), 1664525) + 1013904223) >>> 0;
    const raw = (h % 100) / 100;
    const taper = Math.sin(((i + 0.5) / count) * Math.PI);
    const height = Math.max(0.18, Math.min(1, 0.22 + raw * 0.68 * (0.45 + 0.55 * taper)));
    out.push(height);
  }
  return out;
}

/** Build an interactive keyboard-accessible scrubbed waveform DOM node */
export function createWaveformNode({ seedKey, peaks = null, onSeek = null }) {
  const normalized = resolveWaveformPeaks(seedKey, peaks);
  const bars = normalized.map((amp) =>
    el('span', {
      class: 'wa-waveform-bar',
      style: { height: `${Math.round(amp * 100)}%` }
    })
  );

  let currentRatio = 0;

  const track = el('div', {
    class: 'wa-waveform',
    role: 'slider',
    tabindex: '0',
    'aria-label': 'Progreso de nota de voz',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0'
  }, bars);

  let dragging = false;
  const emitRatio = (ratio) => {
    const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
    currentRatio = clamped;
    if (onSeek) onSeek(clamped);
  };

  const emitFromX = (clientX) => {
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    emitRatio((clientX - rect.left) / rect.width);
  };

  track.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation();
    dragging = true;
    try { track.setPointerCapture(ev.pointerId); } catch {}
    emitFromX(ev.clientX);
  });

  track.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    emitFromX(ev.clientX);
  });

  const endDrag = () => { dragging = false; };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  // X7: Keyboard support for focusable slider
  track.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      emitRatio(currentRatio + 0.05);
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      emitRatio(currentRatio - 0.05);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      emitRatio(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      emitRatio(1);
    }
  });

  function setProgress(ratio) {
    const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
    currentRatio = clamped;
    const cutoff = Math.floor(clamped * bars.length);
    track.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
    for (let i = 0; i < bars.length; i++) {
      bars[i].classList.toggle('is-played', i < cutoff);
    }
  }

  return { element: track, setProgress };
}

/** Live microphone amplitude meter for active recording ONLY */
export class LiveWaveformMeter {
  constructor(container, barCount = 28) {
    this.container = container;
    this.barCount = barCount;
    this.audioCtx = null;
    this.analyser = null;
    this.dataArray = null;
    this.rafId = null;
    this.samples = new Array(barCount).fill(0.16);
    this.lastPush = 0;

    this.bars = this.samples.map((h) =>
      el('span', { class: 'wa-rec-wave-bar', style: { height: `${Math.round(h * 100)}%` } })
    );
    this.container.replaceChildren(...this.bars);
  }

  start(stream) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);
      this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
      this.#tick();
    } catch {
      this.stop();
    }
  }

  #tick() {
    this.rafId = requestAnimationFrame((now) => {
      if (!this.analyser) return;
      if (now - this.lastPush >= 75) {
        this.lastPush = now;
        this.analyser.getByteTimeDomainData(this.dataArray);
        let peak = 0;
        for (let i = 0; i < this.dataArray.length; i++) {
          const v = Math.abs(this.dataArray[i] - 128) / 128;
          if (v > peak) peak = v;
        }
        const level = Math.max(0.14, Math.min(1, peak * 2.4));
        this.samples.push(level);
        if (this.samples.length > this.barCount) this.samples.shift();
        for (let i = 0; i < this.bars.length; i++) {
          this.bars[i].style.height = `${Math.round(this.samples[i] * 100)}%`;
        }
      }
      this.#tick();
    });
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.analyser = null;
    this.dataArray = null;
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
