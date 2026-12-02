/**
 * views/hovercard.js — Floating preview card shown while hovering/focusing an element.
 *
 * attachHoverCard(target, render) — `render()` returns a Node or a Promise<Node|null>; it runs
 * after a short delay and its result is cached per target. One card is visible at a time; it is
 * placed beside the target (left of it when there is room, as the drawer lives on the right),
 * clamped to the viewport, and removed on leave / blur / scroll / Escape.
 * Strict CSP: DOM nodes only, positioned with style properties.
 */
import { el } from '../dom.js';

const SHOW_DELAY_MS = 350;
const HIDE_DELAY_MS = 120;
const GAP = 12;

let cardEl = null;
let currentTarget = null;
let showTimer = null;
let hideTimer = null;
let globalsBound = false;

function ensureCard() {
  if (cardEl && cardEl.isConnected) return cardEl;
  cardEl = el('div', { class: 'waos-hovercard', role: 'tooltip', hidden: true });
  cardEl.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  cardEl.addEventListener('mouseleave', () => scheduleHide());
  document.body.appendChild(cardEl);
  return cardEl;
}

function bindGlobals() {
  if (globalsBound) return;
  globalsBound = true;
  document.addEventListener('scroll', () => hideHoverCard(), { capture: true, passive: true });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideHoverCard(); });
  window.addEventListener('blur', () => hideHoverCard());
}

function place(target) {
  const card = ensureCard();
  const r = target.getBoundingClientRect();
  const cw = card.offsetWidth;
  const ch = card.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = r.left - cw - GAP;
  if (left < 8) left = Math.min(vw - cw - 8, r.right + GAP);
  if (left < 8) left = 8;
  let top = r.top + r.height / 2 - ch / 2;
  top = Math.max(8, Math.min(vh - ch - 8, top));
  card.style.setProperty('left', `${Math.round(left)}px`);
  card.style.setProperty('top', `${Math.round(top)}px`);
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => hideHoverCard(), HIDE_DELAY_MS);
}

export function hideHoverCard() {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  currentTarget = null;
  if (cardEl) {
    cardEl.hidden = true;
    cardEl.replaceChildren();
  }
}

async function show(target, render) {
  currentTarget = target;
  const card = ensureCard();
  let node = target._hoverCardNode || null;
  if (!node) {
    card.replaceChildren(el('div', { class: 'waos-hovercard-loading', text: 'Cargando vista previa…' }));
    card.hidden = false;
    place(target);
    try {
      node = await render();
    } catch (_) {
      node = null;
    }
    if (node) target._hoverCardNode = node;
  }
  if (currentTarget !== target) return; // pointer moved on while loading
  if (!node) {
    hideHoverCard();
    return;
  }
  card.replaceChildren(node);
  card.hidden = false;
  place(target);
  // Images inside the card change its size once decoded
  for (const img of card.querySelectorAll('img')) {
    if (!img.complete) img.addEventListener('load', () => { if (currentTarget === target) place(target); }, { once: true });
  }
}

export function attachHoverCard(target, render) {
  if (!target || typeof render !== 'function') return target;
  bindGlobals();
  const enter = () => {
    clearTimeout(hideTimer);
    clearTimeout(showTimer);
    showTimer = setTimeout(() => show(target, render), SHOW_DELAY_MS);
  };
  const leave = () => {
    clearTimeout(showTimer);
    if (currentTarget === target) scheduleHide();
  };
  target.addEventListener('mouseenter', enter);
  target.addEventListener('focus', enter);
  target.addEventListener('mouseleave', leave);
  target.addEventListener('blur', leave);
  target.addEventListener('click', () => hideHoverCard());
  return target;
}
