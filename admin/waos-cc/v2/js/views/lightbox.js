/**
 * views/lightbox.js — Full-Screen WhatsApp Media Lightbox (X8 Hardened).
 *
 * - Mutates transform IN PLACE (zero <img> re-creation flash on wheel/button zoom!)
 * - Supports clamped drag pan when zoomed > 1x, double-click 1x <-> 2x, and 2-finger pinch-zoom
 * - Displays sender + time in header and caption in bottom scrim
 * - Sets #app.inert = open for proper modal focus trapping
 */

import { el, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';

let rootEl = null;
let appEl = null;
let renderedItemSig = '';
let mediaNode = null;
let zoomLblNode = null;

// Pan & pinch state (mutates transform in-place without rebuilding DOM!)
let panX = 0;
let panY = 0;
let dragging = false;
let dragStartX = 0;
let dragStartY = 0;
let panStartX = 0;
let panStartY = 0;
const pointers = new Map();
let pinchStartDist = 0;
let pinchStartZoom = 1;

export function initLightbox() {
  rootEl = document.getElementById('waLightbox');
  appEl = document.getElementById('app');
  if (!rootEl) return;

  store.subscribe('lightbox', () => renderLightbox());

  window.addEventListener('keydown', (ev) => {
    if (!store.state.lightbox.open) return;
    if (ev.key === 'Escape') {
      closeLightbox();
    } else if (ev.key === 'ArrowLeft') {
      stepLightbox(-1);
    } else if (ev.key === 'ArrowRight') {
      stepLightbox(1);
    } else if (ev.key === '+' || ev.key === '=') {
      adjustLightboxZoom(0.25);
    } else if (ev.key === '-') {
      adjustLightboxZoom(-0.25);
    } else if (ev.key === '0') {
      setZoomInPlace(1);
    }
  });

  rootEl.addEventListener('wheel', (ev) => {
    if (!store.state.lightbox.open) return;
    const item = store.state.lightbox.items[store.state.lightbox.index];
    if (!item || item.kind === 'video') return;
    ev.preventDefault();
    adjustLightboxZoom(ev.deltaY < 0 ? 0.2 : -0.2);
  }, { passive: false });
}

export function openLightbox(items, index = 0) {
  if (!Array.isArray(items) || items.length === 0) return;
  panX = 0;
  panY = 0;
  renderedItemSig = '';
  store.setLightbox({
    open: true,
    items,
    index: Math.max(0, Math.min(items.length - 1, index)),
    zoom: 1
  });
}

export function closeLightbox() {
  panX = 0;
  panY = 0;
  pointers.clear();
  renderedItemSig = '';
  store.setLightbox({ open: false, zoom: 1 });
}

export function stepLightbox(delta) {
  const { items, index } = store.state.lightbox;
  if (!items.length) return;
  panX = 0;
  panY = 0;
  const next = (index + delta + items.length) % items.length;
  store.setLightbox({ index: next, zoom: 1 });
}

export function adjustLightboxZoom(delta) {
  const next = Math.max(1, Math.min(3.5, Math.round((store.state.lightbox.zoom + delta) * 100) / 100));
  setZoomInPlace(next);
}

function clampPan(zoom) {
  if (!mediaNode || zoom <= 1) {
    panX = 0;
    panY = 0;
    return;
  }
  const rect = mediaNode.getBoundingClientRect();
  const baseW = rect.width / Math.max(1, store.state.lightbox.zoom);
  const baseH = rect.height / Math.max(1, store.state.lightbox.zoom);
  const maxX = Math.max(0, ((zoom - 1) * baseW) / 2);
  const maxY = Math.max(0, ((zoom - 1) * baseH) / 2);
  panX = Math.max(-maxX, Math.min(maxX, panX));
  panY = Math.max(-maxY, Math.min(maxY, panY));
}

function applyTransformInPlace(zoom) {
  if (mediaNode && mediaNode.tagName === 'IMG') {
    mediaNode.style.transform = `translate3d(${Math.round(panX)}px, ${Math.round(panY)}px, 0) scale(${zoom})`;
  }
  if (zoomLblNode) {
    zoomLblNode.textContent = `${Math.round(zoom * 100)}%`;
  }
}

function setZoomInPlace(nextZoom) {
  const clamped = Math.max(1, Math.min(3.5, Math.round(nextZoom * 100) / 100));
  clampPan(clamped);
  store.state.lightbox.zoom = clamped;
  applyTransformInPlace(clamped);
}

function bindImageGestures(imgEl, stageEl) {
  imgEl.addEventListener('dblclick', (ev) => {
    ev.stopPropagation();
    const next = store.state.lightbox.zoom > 1.05 ? 1 : 2;
    if (next === 1) { panX = 0; panY = 0; }
    setZoomInPlace(next);
  });

  stageEl.addEventListener('pointerdown', (ev) => {
    if (ev.target !== imgEl) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try { imgEl.setPointerCapture(ev.pointerId); } catch {}

    if (pointers.size === 2) {
      const pts = Array.from(pointers.values());
      pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom = store.state.lightbox.zoom;
      dragging = false;
      imgEl.classList.add('is-dragging');
    } else if (pointers.size === 1 && store.state.lightbox.zoom > 1) {
      dragging = true;
      dragStartX = ev.clientX;
      dragStartY = ev.clientY;
      panStartX = panX;
      panStartY = panY;
      imgEl.classList.add('is-dragging');
    }
  });

  stageEl.addEventListener('pointermove', (ev) => {
    if (!pointers.has(ev.pointerId)) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (pointers.size === 2 && pinchStartDist > 10) {
      const pts = Array.from(pointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      setZoomInPlace(pinchStartZoom * (dist / pinchStartDist));
    } else if (dragging && store.state.lightbox.zoom > 1) {
      panX = panStartX + (ev.clientX - dragStartX);
      panY = panStartY + (ev.clientY - dragStartY);
      clampPan(store.state.lightbox.zoom);
      applyTransformInPlace(store.state.lightbox.zoom);
    }
  });

  const endPtr = (ev) => {
    pointers.delete(ev.pointerId);
    if (pointers.size < 2) pinchStartDist = 0;
    if (pointers.size === 0) {
      dragging = false;
      imgEl.classList.remove('is-dragging');
    }
  };
  stageEl.addEventListener('pointerup', endPtr);
  stageEl.addEventListener('pointercancel', endPtr);
}

function renderLightbox() {
  if (!rootEl) return;
  const lb = store.state.lightbox;
  rootEl.hidden = !lb.open;
  if (appEl) appEl.inert = Boolean(lb.open);

  if (!lb.open) {
    rootEl.replaceChildren();
    mediaNode = null;
    zoomLblNode = null;
    renderedItemSig = '';
    return;
  }

  const item = lb.items[lb.index];
  if (!item) {
    rootEl.hidden = true;
    if (appEl) appEl.inert = false;
    return;
  }

  const sig = `${lb.index}|${item.url}|${lb.items.length}`;
  if (sig === renderedItemSig && mediaNode) {
    applyTransformInPlace(lb.zoom);
    return;
  }
  renderedItemSig = sig;
  panX = 0;
  panY = 0;

  const isVideo = item.kind === 'video';
  const counter = lb.items.length > 1 ? ` · ${lb.index + 1}/${lb.items.length}` : '';
  const senderHeading = item.sender || item.title || 'Multimedia';
  const subHeading = `${item.timeLabel || ''}${counter}`.replace(/^ · /, '');

  mediaNode = isVideo
    ? el('video', {
        class: 'wa-lightbox-media',
        src: item.url,
        controls: true,
        autoplay: true,
        playsinline: true
      })
    : el('img', {
        class: 'wa-lightbox-media',
        src: item.url,
        alt: item.caption || item.title || 'Imagen',
        draggable: 'false'
      });

  const stage = el('div', { class: 'wa-lightbox-stage', dataset: { action: 'lightbox-backdrop' } },
    lb.items.length > 1
      ? el('button', {
          type: 'button',
          class: 'wa-lightbox-nav wa-lightbox-nav--prev',
          dataset: { action: 'lightbox-prev' },
          'aria-label': 'Anterior'
        }, svgIcon('chevronLeft', 22))
      : null,
    mediaNode,
    lb.items.length > 1
      ? el('button', {
          type: 'button',
          class: 'wa-lightbox-nav wa-lightbox-nav--next',
          dataset: { action: 'lightbox-next' },
          'aria-label': 'Siguiente'
        }, svgIcon('chevronRight', 22))
      : null
  );

  if (!isVideo) bindImageGestures(mediaNode, stage);

  zoomLblNode = !isVideo ? el('span', { class: 'wa-lightbox-zoom-lbl', text: `${Math.round(lb.zoom * 100)}%` }) : null;

  const header = el('div', { class: 'wa-lightbox-top' },
    el('div', { class: 'wa-lightbox-meta' },
      el('span', { class: 'wa-lightbox-sender', text: senderHeading }),
      subHeading ? el('span', { class: 'wa-lightbox-sub', text: subHeading }) : null
    ),
    el('div', { class: 'wa-lightbox-tools' },
      !isVideo
        ? [
            el('button', {
              type: 'button',
              class: 'wa-icon-btn',
              dataset: { action: 'lightbox-zoom-out' },
              title: 'Alejar'
            }, svgIcon('zoomOut', 18)),
            zoomLblNode,
            el('button', {
              type: 'button',
              class: 'wa-icon-btn',
              dataset: { action: 'lightbox-zoom-in' },
              title: 'Acercar'
            }, svgIcon('zoomIn', 18))
          ]
        : null,
      el('a', {
        href: item.url,
        download: item.title || 'media',
        class: 'wa-icon-btn',
        title: 'Descargar'
      }, svgIcon('download', 18)),
      el('button', {
        type: 'button',
        class: 'wa-icon-btn',
        dataset: { action: 'lightbox-close' },
        title: 'Cerrar (Esc)',
        'aria-label': 'Cerrar visor'
      }, svgIcon('close', 20))
    )
  );

  const captionBar = item.caption
    ? el('div', { class: 'wa-lightbox-caption', text: item.caption })
    : null;

  setChildren(rootEl, header, stage, captionBar);
  applyTransformInPlace(lb.zoom);
}
