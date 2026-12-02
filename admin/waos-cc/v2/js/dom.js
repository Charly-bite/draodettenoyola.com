/**
 * dom.js — Zero-XSS DOM Builder, Keyed patchList(), Safe WA Markdown & SVG Icons.
 * Rule: Pure DOM node construction & textContent only; zero raw HTML injection or inline event attrs.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Y6: Strict URL scheme allowlist for href / src attributes inside el() */
export function sanitizeUrl(raw, attrName = 'href') {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  if (s.startsWith('./') || s.startsWith('../')) return s;
  const lower = s.toLowerCase();
  if (lower.startsWith('https://') || lower.startsWith('http://')) return s;
  if (lower.startsWith('blob:')) return s;
  if (attrName === 'src') {
    if (lower.startsWith('data:image/') || lower.startsWith('data:audio/')) return s;
  }
  return null;
}

/** Create an HTML element safely using textContent / DOM nodes only. */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('on')) continue;

      if (key === 'class' || key === 'className') {
        node.className = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== null && sv !== undefined) node.style.setProperty(sk, String(sv));
        }
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'value' && ('value' in node)) {
        node.value = String(val);
      } else if (key === 'checked' && ('checked' in node)) {
        node.checked = Boolean(val);
      } else if (key === 'disabled' && ('disabled' in node)) {
        node.disabled = Boolean(val);
      } else if (key === 'hidden') {
        node.hidden = Boolean(val);
      } else if (lowerKey === 'href' || lowerKey === 'src') {
        const safe = sanitizeUrl(val, lowerKey);
        if (safe) node.setAttribute(lowerKey, safe);
      } else {
        node.setAttribute(key, val === true ? '' : String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

export function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

export function setChildren(parent, ...children) {
  const frag = document.createDocumentFragment();
  appendChildren(frag, children);
  parent.replaceChildren(frag);
}

/**
 * Y1 Hardened Keyed DOM list reconciler (patchList).
 * - Preserves focus across node moves (uses moveBefore when available + activeElement restore).
 * - Deduplicates any duplicate-key children & trims trailing extra children.
 * - Appending 1 item touches 1 DOM node; ack update mutates 1 tick node.
 */
export function patchList(container, items, getKey, createNode, updateNode) {
  const focused = document.activeElement && container.contains(document.activeElement)
    ? document.activeElement
    : null;

  const existing = new Map();
  for (const child of Array.from(container.children)) {
    const k = child.dataset && child.dataset.key;
    if (k !== undefined && !existing.has(k)) {
      existing.set(k, child);
    } else {
      child.remove();
    }
  }

  const nextKeys = new Set();
  const orderedNodes = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const key = String(getKey(item, i));
    if (nextKeys.has(key)) continue;
    nextKeys.add(key);

    let node = existing.get(key);
    if (node) {
      if (updateNode) {
        const replacement = updateNode(node, item, i);
        if (replacement instanceof Element && replacement !== node) {
          replacement.dataset.key = key;
          node.replaceWith(replacement);
          node = replacement;
        }
      }
    } else {
      node = createNode(item, i);
      if (node && node.dataset) node.dataset.key = key;
    }
    orderedNodes.push(node);
  }

  for (const [k, node] of existing.entries()) {
    if (!nextKeys.has(k)) node.remove();
  }

  const canMoveBefore = typeof container.moveBefore === 'function';
  for (let i = 0; i < orderedNodes.length; i++) {
    const desired = orderedNodes[i];
    const currentAtIndex = container.children[i];
    if (currentAtIndex !== desired) {
      if (canMoveBefore && desired.parentNode === container) {
        try {
          container.moveBefore(desired, currentAtIndex || null);
        } catch {
          container.insertBefore(desired, currentAtIndex || null);
        }
      } else {
        container.insertBefore(desired, currentAtIndex || null);
      }
    }
  }

  // Trim any unexpected trailing ghost children
  while (container.children.length > orderedNodes.length) {
    container.lastElementChild.remove();
  }

  if (focused && focused.isConnected && document.activeElement !== focused) {
    try { focused.focus({ preventScroll: true }); } catch {}
  }
}

/* ==========================================================================
   Pure SVG Icon Factory (createElementNS — pure DOM nodes, zero external CDN)
   ========================================================================== */
const ICON_DEFS = {
  ops: [
    ['polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }]
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41' }]
  ],
  moon: [
    ['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }]
  ],
  monitor: [
    ['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2' }],
    ['line', { x1: '8', y1: '21', x2: '16', y2: '21' }],
    ['line', { x1: '12', y1: '17', x2: '12', y2: '21' }]
  ],
  qr: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1' }],
    ['path', { d: 'M14 14h3v3h-3zM18 18h3v3h-3zM18 14h3M14 18v3' }]
  ],
  sparkle: [
    ['path', { d: 'M12 3l1.9 5.5a2 2 0 0 0 1.2 1.2L20.6 12l-5.5 1.9a2 2 0 0 0-1.2 1.2L12 20.6l-1.9-5.5a2 2 0 0 0-1.2-1.2L3.4 12l5.5-1.9a2 2 0 0 0 1.2-1.2L12 3z' }]
  ],
  // Classic WhatsApp paper-plane silhouette (not present in the WDS capture JSON)
  send: [
    ['path', { d: 'M3.4 20.4 21.85 12.5a.55.55 0 0 0 0-1L3.4 3.6a.55.55 0 0 0-.77.6L4 10.2l9.5 1.8L4 13.8l-1.37 6a.55.55 0 0 0 .77.6Z', fill: 'currentColor', stroke: 'none' }]
  ],
  sticker: [
    ['path', { d: 'M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3z' }],
    ['path', { d: 'M15 3v6h6' }]
  ],
  image: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
    ['polyline', { points: '21 15 16 10 5 21' }]
  ],
  video: [
    ['polygon', { points: '23 7 16 12 23 17 23 7' }],
    ['rect', { x: '1', y: '5', width: '15', height: '14', rx: '2' }]
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }]
  ],
  reply: [
    ['polyline', { points: '9 17 4 12 9 7' }],
    ['path', { d: 'M20 18v-2a4 4 0 0 0-4-4H4' }]
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]
  ],
  close: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]
  ],
  chevronDown: [
    ['polyline', { points: '6 9 12 15 18 9' }]
  ],
  chevronLeft: [
    ['polyline', { points: '15 18 9 12 15 6' }]
  ],
  chevronRight: [
    ['polyline', { points: '9 18 15 12 9 6' }]
  ],
  expand: [
    ['polyline', { points: '15 3 21 3 21 9' }],
    ['polyline', { points: '9 21 3 21 3 15' }],
    ['line', { x1: '21', y1: '3', x2: '14', y2: '10' }],
    ['line', { x1: '3', y1: '21', x2: '10', y2: '14' }]
  ],
  pin: [
    ['path', { d: 'M12 17v5' }],
    ['path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5a1 1 0 0 0 0-2h-9a1 1 0 0 0 0 2H8a1 1 0 0 1 1 1z' }]
  ],
  mute: [
    ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
    ['line', { x1: '23', y1: '9', x2: '17', y2: '15' }],
    ['line', { x1: '17', y1: '9', x2: '23', y2: '15' }]
  ],
  archive: [
    ['polyline', { points: '21 8 21 21 3 21 3 8' }],
    ['rect', { x: '1', y: '3', width: '22', height: '5' }],
    ['line', { x1: '10', y1: '12', x2: '14', y2: '12' }]
  ],
  refresh: [
    ['polyline', { points: '23 4 23 10 17 10' }],
    ['path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }]
  ],
  play: [
    ['polygon', { points: '6 4 20 12 6 20 6 4', fill: 'currentColor', stroke: 'none' }]
  ],
  pause: [
    ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1', fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1', fill: 'currentColor', stroke: 'none' }]
  ],
  block: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M5.6 5.6l12.8 12.8' }]
  ],
  'clear-chat': [
    ['path', { d: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z' }],
    ['path', { d: 'M9 12h6' }]
  ],
  bell: [
    ['path', { d: 'M18 16v-5a6 6 0 1 0-12 0v5l-2 2h16z' }],
    ['path', { d: 'M10 21a2 2 0 0 0 4 0' }]
  ],
  tag: [
    ['path', { d: 'M3 12V4h8l10 10-8 8z' }],
    ['circle', { cx: '7.5', cy: '8.5', r: '1.5' }]
  ],
  note: [
    ['path', { d: 'M5 3h10l4 4v14H5z' }],
    ['path', { d: 'M14 3v5h5M8 13h8M8 17h5' }]
  ],
  bolt: [
    ['path', { d: 'M13 2L4 14h7l-1 8 9-12h-7z' }]
  ],
  'schedule-send': [
    ['circle', { cx: '10', cy: '13', r: '7' }],
    ['path', { d: 'M10 9v4l2.5 2' }],
    ['path', { d: 'M16 3l5 3-5 3' }]
  ],
  summary: [
    ['path', { d: 'M4 5h16M4 10h16M4 15h10M4 20h7' }]
  ],
  trash: [
    ['polyline', { points: '3 6 5 6 21 6' }],
    ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
    ['path', { d: 'M10 11v6M14 11v6' }]
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]
  ],
  zoomIn: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }],
    ['line', { x1: '11', y1: '8', x2: '11', y2: '14' }],
    ['line', { x1: '8', y1: '11', x2: '14', y2: '11' }]
  ],
  zoomOut: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }],
    ['line', { x1: '8', y1: '11', x2: '14', y2: '11' }]
  ],
  lock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]
  ],
  alert: [
    ['circle', { cx: '12', cy: '12', r: '9.5' }],
    ['line', { x1: '12', y1: '7.5', x2: '12', y2: '13' }],
    ['circle', { cx: '12', cy: '16.2', r: '0.9', fill: 'currentColor', stroke: 'none' }]
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['polyline', { points: '12 7 12 12 15.5 14' }]
  ],
  plus: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }]
  ]
};

/** Official WDS 2026 icons copied verbatim from the WhatsApp Web capture (waweb_light_main_104545.json). */
const OFFICIAL_ICONS = {
  // wa-wordmark
  'wa-wordmark': { viewBox: '0 0 104 28', paths: [{d:'m69.56 15.13 2.05-6.26 2.07 6.26zm28.8 3.94c-1.49 0-2.33-1.04-2.33-3.16v-.54c0-1.92.89-3.09 2.42-3.09 1.25 0 2.27.89 2.27 3.35s-.93 3.44-2.36 3.44m-5.55 6.43h3.2v-5.36a3.8 3.8 0 0 0 3.15 1.52c2.98 0 4.84-2.34 4.84-6.12 0-3.77-1.6-5.85-4.62-5.85-1.5 0-2.61.54-3.46 1.67v-1.32h-3.1zm-7.04-6.43c-1.49 0-2.33-1.04-2.33-3.16v-.54c0-1.92.89-3.09 2.42-3.09 1.25 0 2.27.89 2.27 3.35s-.93 3.44-2.36 3.44m-5.55 6.43h3.2v-5.36a3.8 3.8 0 0 0 3.15 1.52c2.98 0 4.84-2.34 4.84-6.12 0-3.77-1.6-5.85-4.62-5.85-1.5 0-2.61.54-3.46 1.67v-1.32h-3.1zm-16.06-4.19h3.41l1.14-3.41h5.81l1.15 3.41h3.52L73.69 5.9h-4zm-5.42.35c3.26 0 4.92-1.34 4.92-3.54S62.62 15 59.64 14.5l-1.4-.24c-1.2-.2-1.58-.58-1.58-1.2 0-.63.48-1.13 1.84-1.13 1.27 0 1.8.47 2 1.68h2.99c-.17-2.57-1.82-3.93-4.99-3.93-2.96 0-4.86 1.28-4.86 3.46s1.27 3.02 4.13 3.5l1.3.21c1.18.2 1.46.63 1.46 1.28 0 .75-.5 1.23-1.86 1.23s-2.14-.52-2.26-1.7h-3.05c.1 2.8 2.16 3.99 5.38 3.99m-8.86-.09c1 0 2.01-.28 2.62-.7v-2.41q-.92.52-1.73.52c-.93 0-1.43-.39-1.43-1.58v-4.86h3.16v-2.5h-3.16v-3.1H46.5v1.73c0 .97-.23 1.38-1.2 1.38h-.85v2.5h1.7v4.97c0 2.61 1 4.06 3.74 4.06m-11.96-2.16c-1.04 0-1.62-.45-1.62-1.25 0-.9.67-1.34 2.22-1.6a5 5 0 0 0 2.06-.7v1.11c0 1.49-1.06 2.44-2.66 2.44m-.82 2.25c1.66 0 2.83-.7 3.74-1.7q.16.8.56 1.35h3.02q-.8-1.27-.78-3.76v-3.6c0-2.68-1.42-4.26-4.8-4.26-2.97 0-4.72 1.23-5.07 3.93h2.92c.17-1.03.8-1.64 2.05-1.64 1.17 0 1.84.48 1.84 1.3s-.5 1.1-2.7 1.42c-2.4.35-4.6 1.21-4.6 3.63 0 2.16 1.53 3.33 3.82 3.33m-15.61-.35h3.2v-6.6c0-.79.19-1.15.66-1.63a2.5 2.5 0 0 1 1.77-.73c1.06 0 1.62.58 1.62 2v6.96h3.2v-7.56c0-2.61-1.3-4.06-3.74-4.06-1.25 0-2.42.4-3.52 1.69V5.89h-3.2zm-17.34 0h3.52l2.55-11.12 2.59 11.12h3.56L20.45 5.9h-3.54l-2.42 11.38-2.59-11.3H8.7L6.07 17.33 3.65 5.89H0z'}] },
  // wa-logo
  'wa-logo': { viewBox: '0 0 31 30', paths: [{d:'M30.31 14.32A14.87 14.87 0 0 0 15.54 0h-.07A14.87 14.87 0 0 0 2.41 22L1.1 29.87a.11.11 0 0 0 .11.13h.02l7.79-1.73c2 .96 4.2 1.47 6.44 1.46h.42a14.86 14.86 0 0 0 14.43-15.4Zm-14.5 12.83h-.35a12.3 12.3 0 0 1-5.67-1.38l-.4-.2-5.27 1.24.97-5.34-.22-.38a12.3 12.3 0 0 1 10.25-18.5h.36a12.29 12.29 0 0 1 .34 24.56h-.01Z'},{d:'M10.29 7.69a1.37 1.37 0 0 0-.98.44c-.35.36-1.34 1.23-1.4 3.07-.06 1.84 1.23 3.65 1.4 3.9.18.26 2.46 4.23 6.2 5.84 2.2.95 3.17 1.11 3.8 1.11.25 0 .45-.03.65-.04.69-.04 2.24-.83 2.57-1.7.34-.86.36-1.61.28-1.76-.1-.15-.34-.26-.7-.46-.37-.19-2.18-1.15-2.52-1.29a.91.91 0 0 0-.4-.1.55.55 0 0 0-.44.26c-.3.38-1 1.2-1.23 1.43a.55.55 0 0 1-.4.19.97.97 0 0 1-.41-.11 9.52 9.52 0 0 1-2.94-1.96c-.8-.78-1.47-1.68-2-2.66-.2-.38 0-.57.19-.75.19-.18.39-.42.58-.64.16-.18.29-.38.4-.6a.69.69 0 0 0-.02-.66c-.09-.19-.75-2.05-1.07-2.8-.25-.64-.55-.66-.81-.68a8.15 8.15 0 0 0-.72-.03h-.03'}] },
  // wds-ic-chat-filled
  'chats': { viewBox: '0 0 24 24', paths: [{d:'M22 6.67C22 5.19 20.8 4 19.33 4H1.8a1 1 0 0 0-.85 1.53L3 9v8.33C3 18.81 4.2 20 5.67 20h13.66c1.48 0 2.67-1.2 2.67-2.67V6.67ZM7 10a1 1 0 0 1 1-1h9a1 1 0 1 1 0 2H8a1 1 0 0 1-1-1Zm1 3a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2H8Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // wds-ic-status
  'statuses': { viewBox: '0 0 24 24', paths: [{d:'M13.56 3.14c.1-.55.62-.92 1.15-.77a10 10 0 0 1 6.98 12.1.91.91 0 0 1-1.23.6c-.52-.18-.78-.75-.66-1.3a8 8 0 0 0-5.44-9.41c-.53-.17-.9-.68-.8-1.22Zm5.34 14.65c.42.35.48.98.08 1.37a10 10 0 0 1-13.96 0c-.4-.39-.34-1.02.08-1.38a1.11 1.11 0 0 1 1.46.09 8 8 0 0 0 10.88 0c.4-.38 1.03-.44 1.45-.09ZM3.54 15.08c-.52.19-1.1-.08-1.23-.62A10 10 0 0 1 9.29 2.37c.53-.15 1.05.22 1.15.77.1.54-.27 1.05-.8 1.22a8 8 0 0 0-5.44 9.42c.12.54-.14 1.1-.66 1.3Z'},{d:'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2a6 6 0 1 0 0-12 6 6 0 0 0 0 12Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // wds-ic-communities
  'groups': { viewBox: '0 0 24 24', paths: [{d:'M6.37 18.67a1.81 1.81 0 0 1-.58-1.24c-.01-.5-.03-1.5.03-1.94a2.7 2.7 0 0 1 .4-1.1 2.84 2.84 0 0 1 .9-.82c.46-.28.98-.46 1.4-.58A12.2 12.2 0 0 1 12 12.5a12.69 12.69 0 0 1 3.47.49 5.76 5.76 0 0 1 1.52.65c.28.19.56.44.78.76a2.41 2.41 0 0 1 .41 1.1c.06.43.04 1.43.03 1.93a1.9 1.9 0 0 1-.58 1.24c-.22.2-.48.33-.75.33H7.12c-.27 0-.53-.13-.75-.33Zm13.6-3.27c.04.6.03.86.02 1.6v.49a4.58 4.58 0 0 1-.3 1.51h2.97c.72 0 1.31-1.85 1.33-2.58.01-.4.02-.13-.02-.46a2.34 2.34 0 0 0-.95-1.6 4.27 4.27 0 0 0-1.41-.68h-.02v-.01a7.72 7.72 0 0 0-2.35-.27 4.18 4.18 0 0 1 .72 2Zm-2.04-3.95a2.65 2.65 0 0 0 3.16.06 2.67 2.67 0 1 0-3.16-.06ZM14.9 9.62A3.54 3.54 0 0 0 15.5 7a3.56 3.56 0 1 0-.61 2.62Zm-7.88.4a2.67 2.67 0 1 0-5.16-1.38 2.67 2.67 0 0 0 5.16 1.38Zm-4.42 3.6-.18.05h-.03a4.3 4.3 0 0 0-1.41.69 2.3 2.3 0 0 0-.95 1.6c-.04.33-.03 1.06-.02 1.46.02.73.61 1.58 1.33 1.58H4.3a4.58 4.58 0 0 1-.3-1.51V17c-.01-.74-.02-1 .03-1.6 0-.05 0-.1.02-.15a4.48 4.48 0 0 1 .7-1.85 7.22 7.22 0 0 0-2.16.22Zm9.4.88c-1.21 0-2.22.2-2.92.4-.37.12-.68.23-.91.38-.23.13-.3.25-.34.34a.7.7 0 0 0-.03.14s0-.01 0 0L7.79 17h8.42v-1.24c-.01-.01 0 .01 0 0a.7.7 0 0 0-.04-.14c-.03-.09-.11-.2-.34-.34a3.84 3.84 0 0 0-.91-.37c-.7-.2-1.7-.41-2.92-.41ZM12 6a1.55 1.55 0 1 0 0 3.11c.86 0 1.56-.7 1.56-1.55C13.56 6.7 12.86 6 12 6Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // ic-attach-file
  'attach': { viewBox: '0 0 24 24', paths: [{d:'M18 15.75c0 1.73-.6 3.2-1.82 4.43A6.03 6.03 0 0 1 11.75 22a6 6 0 0 1-4.42-1.82 6.03 6.03 0 0 1-1.83-4.43V6.5c0-1.25.44-2.31 1.31-3.19A4.34 4.34 0 0 1 10 2c1.25 0 2.31.44 3.19 1.31A4.34 4.34 0 0 1 14.5 6.5v8.75c0 .77-.27 1.42-.8 1.95s-1.18.8-1.95.8-1.42-.27-1.95-.8a2.65 2.65 0 0 1-.8-1.95V7a1 1 0 0 1 2 0v8.25a.73.73 0 0 0 .75.75.73.73 0 0 0 .75-.75V6.5c-.02-.7-.26-1.3-.74-1.78A2.37 2.37 0 0 0 10 4c-.7 0-1.3.24-1.78.72A2.41 2.41 0 0 0 7.5 6.5v9.25a4 4 0 0 0 1.22 3.01A4.14 4.14 0 0 0 11.75 20c1.17 0 2.16-.41 2.97-1.24A4.3 4.3 0 0 0 16 15.75V7a1 1 0 1 1 2 0v8.75Z'}] },
  // wds-ic-sticker-smiley
  'emoji': { viewBox: '0 0 24 24', paths: [{d:'M8.5 10.25a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm8.5-1.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z'},{d:'M16.82 19.98A6.97 6.97 0 0 1 12 22H9.27A7.27 7.27 0 0 1 2 14.73V9.27A7.27 7.27 0 0 1 9.27 2h5.46A7.27 7.27 0 0 1 22 9.27v2.54c0 1.94-.77 3.8-2.15 5.17l-3.03 3ZM14.72 4H9.28A5.27 5.27 0 0 0 4 9.27v5.46A5.27 5.27 0 0 0 9.27 20h2.06a.9.9 0 0 0 .68-.88l-.02-2.26v-.11a5.5 5.5 0 0 1-4.65-2.6.6.6 0 0 1 .03-.6c.12-.2.3-.3.53-.3h5.7a4.8 4.8 0 0 1 3.22-1.23l2.26.01c.5 0 .9-.4.9-.9V9.07H20A5.27 5.27 0 0 0 14.73 4Zm-.71 15.11c0 .15-.01.3-.04.44a4.96 4.96 0 0 0 1.44-.99l3.03-3c.46-.46.83-.99 1.09-1.56-.15.02-.3.03-.46.03h-2.26A2.8 2.8 0 0 0 14 16.84l.02 2.26Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // ic-mic
  'mic': { viewBox: '0 0 24 24', paths: [{d:'M12 14a3 3 0 0 1-2.13-.87A3 3 0 0 1 9 11V5q0-1.25.87-2.12A3 3 0 0 1 12 2q1.25 0 2.12.88Q15 3.75 15 5v6q0 1.25-.88 2.13A3 3 0 0 1 12 14m-1 6v-2.07a6.8 6.8 0 0 1-3.94-1.95 7 7 0 0 1-1.99-3.95A.9.9 0 0 1 6 11q.42 0 .71.29.3.29.39.71a4.8 4.8 0 0 0 1.74 2.88A5 5 0 0 0 12 16q1.8 0 3.17-1.14A5 5 0 0 0 16.9 12q.1-.42.39-.71.29-.3.7-.29a.9.9 0 0 1 .93 1.03 7 7 0 0 1-5.92 5.9V20q0 .42-.29.71-.29.3-.71.29a1 1 0 0 1-.71-.29 1 1 0 0 1-.3-.71m1-8q.42 0 .71-.29.3-.29.29-.71V5q0-.42-.29-.71A1 1 0 0 0 12 4q-.42 0-.71.29-.3.29-.3.71v6q0 .42.3.71.29.3.7.29'}] },
  // wds-ic-new-chat-filled
  'new-chat': { viewBox: '0 0 24 24', paths: [{d:'M19.33 4C20.81 4 22 5.2 22 6.67v10.66c0 1.48-1.2 2.67-2.67 2.67H5.67A2.67 2.67 0 0 1 3 17.33V8.85L.94 5.53A1 1 0 0 1 1.8 4h17.54Zm-9.8 9h1.98v1.97c0 .43.25.85.67.98a1 1 0 0 0 1.31-.94v-2.02h1.98c.43 0 .85-.25.98-.67a1 1 0 0 0-.94-1.31h-2.02V9.03c0-.43-.25-.85-.67-.98a1 1 0 0 0-1.31.94v2.02H9.49a1 1 0 0 0-.94 1.31c.13.42.55.67.98.67Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // ic-search
  'search': { viewBox: '0 0 24 24', paths: [{d:'M9.5 16a6.27 6.27 0 0 1-4.61-1.89A6.27 6.27 0 0 1 3 9.5c0-1.82.63-3.35 1.89-4.61A6.27 6.27 0 0 1 9.5 3c1.82 0 3.35.63 4.61 1.89A6.27 6.27 0 0 1 16 9.5a6.1 6.1 0 0 1-1.3 3.8l5.6 5.6c.18.18.27.42.27.7 0 .28-.09.52-.27.7a.95.95 0 0 1-.7.27.95.95 0 0 1-.7-.27l-5.6-5.6A5.96 5.96 0 0 1 9.5 16Zm0-2c1.25 0 2.31-.44 3.19-1.31A4.34 4.34 0 0 0 14 9.5c0-1.25-.44-2.31-1.31-3.19A4.34 4.34 0 0 0 9.5 5c-1.25 0-2.31.44-3.19 1.31A4.34 4.34 0 0 0 5 9.5c0 1.25.44 2.31 1.31 3.19A4.34 4.34 0 0 0 9.5 14Z'}] },
  // ic-more-vert
  'menu': { viewBox: '0 0 24 24', paths: [{d:'M12 20c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41 0-.55.2-1.02.59-1.41.39-.4.86-.59 1.41-.59.55 0 1.02.2 1.41.59.4.39.59.86.59 1.41 0 .55-.2 1.02-.59 1.41-.39.4-.86.59-1.41.59Zm0-6c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41 0-.55.2-1.02.59-1.41.39-.4.86-.59 1.41-.59.55 0 1.02.2 1.41.59.4.39.59.86.59 1.41 0 .55-.2 1.02-.59 1.41-.39.4-.86.59-1.41.59Zm0-6c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41 0-.55.2-1.02.59-1.41.39-.4.86-.59 1.41-.59.55 0 1.02.2 1.41.59.4.39.59.86.59 1.41 0 .55-.2 1.02-.59 1.41-.39.4-.86.59-1.41.59Z'}] },
  // ic-call
  'call': { viewBox: '0 0 24 24', paths: [{d:'M19.95 21c-2.08 0-4.14-.45-6.17-1.36a18.3 18.3 0 0 1-5.55-3.87 18.47 18.47 0 0 1-3.87-5.54C3.46 8.18 3 6.13 3 4.04A1.02 1.02 0 0 1 4.05 3H8.1c.23 0 .44.08.63.24a.9.9 0 0 1 .32.56l.65 3.5c.03.27.03.5-.02.67-.05.19-.15.35-.28.48L6.97 10.9c.34.62.73 1.21 1.2 1.79.45.57.96 1.13 1.5 1.66A17.59 17.59 0 0 0 13.1 17l2.35-2.35a1.61 1.61 0 0 1 1.3-.4l3.45.7c.23.07.43.19.57.36.16.18.23.37.23.59v4.05A1.02 1.02 0 0 1 19.95 21ZM6.03 9l1.64-1.65L7.25 5H5.03c.08.68.2 1.36.34 2.03.16.66.37 1.32.66 1.97Zm8.95 8.95a12.42 12.42 0 0 0 4.02 1v-2.2l-2.35-.48-1.67 1.68Z'}] },
  // ic-videocam
  'videocam': { viewBox: '0 0 24 24', paths: [{d:'M4 20c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41V6c0-.55.2-1.02.59-1.41C2.98 4.19 3.45 4 4 4h12c.55 0 1.02.2 1.41.59.4.39.59.86.59 1.41v4.5l3.15-3.15c.17-.17.35-.2.55-.13.2.09.3.25.3.48v8.6c0 .23-.1.4-.3.47-.2.09-.38.05-.55-.12L18 13.5V18c0 .55-.2 1.02-.59 1.41-.39.4-.86.59-1.41.59H4Zm0-2h12V6H4v12Z'}] },
  // wds-ic-channels
  'channels': { viewBox: '0 0 24 24', paths: [{d:'M15.83 8.63A1 1 0 0 1 17.2 9a5.98 5.98 0 0 1 0 6 1 1 0 0 1-1.73-1 3.98 3.98 0 0 0 0-4 1 1 0 0 1 .36-1.37Zm-7.66 0A1 1 0 0 1 8.53 10a3.98 3.98 0 0 0 0 4 1 1 0 0 1-1.73 1 5.98 5.98 0 0 1 0-6 1 1 0 0 1 1.37-.37Z','fill-rule':'evenodd','clip-rule':'evenodd'},{d:'M13.5 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z'},{d:'m5.33 16.48-.23.8c-.24.77-.48 1.6-.68 2.3.7-.2 1.53-.44 2.3-.68l.8-.23.72.39a8 8 0 1 0-3.3-3.3l.4.72Zm-2.15.22A48.91 48.91 0 0 0 2 21a1 1 0 0 0 1 1c.31 0 2.46-.63 4.3-1.18a10 10 0 1 0-4.12-4.12Z','fill-rule':'evenodd','clip-rule':'evenodd'}] },
  // ic-filter
  'media': { viewBox: '0 0 24 24', paths: [{d:'M13.25 12.5 12.1 11a.48.48 0 0 0-.4-.2c-.17 0-.3.07-.4.2l-1.68 2.2a.47.47 0 0 0-.06.53c.1.18.25.27.46.27h7.96c.21 0 .37-.1.46-.28.09-.18.07-.35-.07-.52l-2.42-3.17a.48.48 0 0 0-.4-.2c-.17 0-.3.06-.4.2l-1.9 2.47ZM8 18c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41V4c0-.55.2-1.02.59-1.41C6.98 2.19 7.45 2 8 2h12c.55 0 1.02.2 1.41.59.4.39.59.86.59 1.41v12c0 .55-.2 1.02-.59 1.41-.39.4-.86.59-1.41.59H8Zm0-2h12V4H8v12Zm-4 6c-.55 0-1.02-.2-1.41-.59-.4-.39-.59-.86-.59-1.41V7c0-.28.1-.52.29-.71.19-.2.43-.29.71-.29.28 0 .52.1.71.29.2.19.29.43.29.71v13h13c.28 0 .52.1.71.29.2.19.29.43.29.71 0 .28-.1.52-.29.71A.94.94 0 0 1 17 22H4Z'}] },
};

/** Official bubble tails (viewBox 0 0 8 13): [shadow path, fill path] */
const TAIL_PATHS = {
  in: { viewBox: '0 0 8 13', shadow: 'M1.533,3.568L8,12.193V1H2.812 C1.042,1,0.474,2.156,1.533,3.568z', fill: 'M1.533,2.568L8,11.193V0L2.812,0C1.042,0,0.474,1.156,1.533,2.568z' },
  out: { viewBox: '0 0 8 13', shadow: 'M5.188,1H0v11.193l6.467-8.625 C7.526,2.156,6.958,1,5.188,1z', fill: 'M5.188,0H0v11.193l6.467-8.625C7.526,1.156,6.958,0,5.188,0z' }
};

/* Clean minimal stroke icons for names the WDS capture JSON does not include (24x24 grid). */
Object.assign(ICON_DEFS, {
  admin: [
    ['rect', { x: '3.5', y: '3.5', width: '7', height: '7', rx: '2' }],
    ['rect', { x: '13.5', y: '3.5', width: '7', height: '7', rx: '2' }],
    ['rect', { x: '3.5', y: '13.5', width: '7', height: '7', rx: '2' }],
    ['rect', { x: '13.5', y: '13.5', width: '7', height: '7', rx: '2' }]
  ],
  react: [
    ['path', { d: 'M20.9 13.2A9 9 0 1 1 10.8 3.1' }],
    ['path', { d: 'M8.5 14.5s1.3 2 3.5 2 3.5-2 3.5-2' }],
    ['circle', { cx: '9', cy: '10', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '10', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M18.5 2.5v6M15.5 5.5h6' }]
  ],
  forward: [
    ['path', { d: 'M14 5l7 7-7 7' }],
    ['path', { d: 'M21 12H10a6 6 0 0 0-6 6v1' }]
  ],
  star: [
    ['polygon', { points: '12 3 14.8 8.7 21 9.6 16.5 14 17.6 20.2 12 17.3 6.4 20.2 7.5 14 3 9.6 9.2 8.7 12 3' }]
  ],
  'star-filled': [
    ['polygon', { points: '12 3 14.8 8.7 21 9.6 16.5 14 17.6 20.2 12 17.3 6.4 20.2 7.5 14 3 9.6 9.2 8.7 12 3', fill: 'currentColor' }]
  ],
  edit: [
    ['path', { d: 'M4 20h4L19 9a2.83 2.83 0 0 0-4-4L4 16v4z' }],
    ['path', { d: 'M13.5 6.5l4 4' }]
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '9.5' }],
    ['line', { x1: '12', y1: '11', x2: '12', y2: '16.5' }],
    ['circle', { cx: '12', cy: '7.8', r: '0.9', fill: 'currentColor', stroke: 'none' }]
  ],
  'check-box': [
    ['rect', { x: '3.5', y: '3.5', width: '17', height: '17', rx: '3' }],
    ['polyline', { points: '7.5 12 10.5 15 16.5 9' }]
  ],
  eye: [
    ['path', { d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z' }],
    ['circle', { cx: '12', cy: '12', r: '3' }]
  ],
  unlock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.75-1.4' }]
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6' }],
    ['circle', { cx: '12', cy: '12', r: '6.5' }]
  ],
  theme: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 3a9 9 0 0 1 0 18z', fill: 'currentColor', stroke: 'none' }]
  ]
});

/** Kebab-case / legacy aliases → canonical registry names. */
const ICON_ALIASES = {
  'chats-filled': 'chats',
  status: 'statuses',
  paperclip: 'attach',
  'chevron-down': 'chevronDown',
  'chevron-left': 'chevronLeft',
  'chevron-right': 'chevronRight',
  'zoom-in': 'zoomIn',
  'zoom-out': 'zoomOut'
};

/** Every name svgIcon() resolves without falling back. */
export const SVG_ICON_NAMES = Object.freeze([
  ...new Set([...Object.keys(OFFICIAL_ICONS), ...Object.keys(ICON_DEFS), ...Object.keys(ICON_ALIASES)])
]);

function applyAttrs(node, attrs) {
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
}

/**
 * svgIcon(name, size, extraClass) — static trusted SVG registry rendered via createElementNS only.
 * Official WDS icons are filled with currentColor; supplementary icons are 1.9px currentColor strokes.
 * `size` is the rendered height; non-square official glyphs (wordmark/logo) keep their aspect ratio.
 */
export function svgIcon(name, size = 20, extraClass = '') {
  const key = ICON_ALIASES[name] || name;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', extraClass ? `wa-svg ${extraClass}` : 'wa-svg');
  svg.setAttribute('data-icon', String(key));

  const official = OFFICIAL_ICONS[key] || (ICON_DEFS[key] ? null : OFFICIAL_ICONS.chats);
  if (official) {
    const [, , vbW, vbH] = official.viewBox.split(/\s+/).map(Number);
    const h = Number(size) || 20;
    const w = vbW && vbH ? Math.round((h * vbW) / vbH * 100) / 100 : h;
    applyAttrs(svg, { viewBox: official.viewBox, width: w, height: h, fill: 'currentColor' });
    for (const attrs of official.paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      applyAttrs(p, { fill: 'currentColor', ...attrs });
      svg.appendChild(p);
    }
    return svg;
  }

  applyAttrs(svg, {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.9',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round'
  });
  for (const [tag, attrs] of ICON_DEFS[key]) {
    const p = document.createElementNS(SVG_NS, tag);
    applyAttrs(p, attrs);
    svg.appendChild(p);
  }
  return svg;
}

/** Official WhatsApp Web bubble tail (tail-in / tail-out, viewBox="0 0 8 13"): soft shadow path + fill path. */
export function createBubbleTailSvg(isOut) {
  const def = isOut ? TAIL_PATHS.out : TAIL_PATHS.in;
  const svg = document.createElementNS(SVG_NS, 'svg');
  applyAttrs(svg, {
    viewBox: def.viewBox,
    width: '8',
    height: '13',
    preserveAspectRatio: 'xMidYMid slice',
    'aria-hidden': 'true',
    class: isOut ? 'wa-bubble-tail is-out' : 'wa-bubble-tail is-in'
  });
  const shadow = document.createElementNS(SVG_NS, 'path');
  applyAttrs(shadow, { class: 'wa-bubble-tail-shadow', d: def.shadow });
  const fill = document.createElementNS(SVG_NS, 'path');
  applyAttrs(fill, { fill: 'currentColor', d: def.fill });
  svg.appendChild(shadow);
  svg.appendChild(fill);
  return svg;
}

/** Shared 16x11 WhatsApp single/double-check SVG (Cross-Client Parity with APK) */
function createCheckSvg(doubleCheck) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 11');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '11');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'wa-svg');

  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('fill', 'currentColor');
  p.setAttribute(
    'd',
    doubleCheck
      ? 'M11.071.653a.457.457 0 0 0-.304-.102.493.493 0 0 0-.381.178l-6.19 7.636-2.405-2.272a.463.463 0 0 0-.336-.146.47.47 0 0 0-.343.146l-.311.31a.445.445 0 0 0-.14.337c0 .136.047.25.14.343l2.996 2.996a.724.724 0 0 0 .501.203.697.697 0 0 0 .546-.266l6.646-8.417a.497.497 0 0 0 .108-.299.441.441 0 0 0-.19-.374l-.337-.273zm3.69 0a.457.457 0 0 0-.304-.102.493.493 0 0 0-.381.178l-6.19 7.636-1.2-1.134-.636.794 1.482 1.482a.724.724 0 0 0 .501.203.697.697 0 0 0 .546-.266l6.646-8.417a.497.497 0 0 0 .108-.299.441.441 0 0 0-.19-.374l-.337-.273z'
      : 'M11.071.653a.457.457 0 0 0-.304-.102.493.493 0 0 0-.381.178l-6.19 7.636-2.405-2.272a.463.463 0 0 0-.336-.146.47.47 0 0 0-.343.146l-.311.31a.445.445 0 0 0-.14.337c0 .136.047.25.14.343l2.996 2.996a.724.724 0 0 0 .501.203.697.697 0 0 0 .546-.266l6.646-8.417a.497.497 0 0 0 .108-.299.441.441 0 0 0-.19-.374l-.337-.273z'
  );
  svg.appendChild(p);
  return svg;
}

/** W4 + Parity: Render WhatsApp tick node for ack -1 (failed), 0 (pending), 1..4 */
export function createTickNode(ack) {
  const num = typeof ack === 'number' ? ack : 1;
  const cls = num === -1
    ? 'wa-tick is-failed'
    : (num >= 3 ? 'wa-tick is-read' : 'wa-tick');
  const span = el('span', { class: cls });
  span.dataset.ack = String(num);

  if (num === -1) {
    span.appendChild(svgIcon('alert', 14));
    span.title = 'Error al enviar';
  } else if (num === 0) {
    span.appendChild(svgIcon('clock', 12));
    span.title = 'Enviando';
  } else if (num === 1) {
    span.appendChild(createCheckSvg(false));
    span.title = 'Enviado';
  } else {
    span.appendChild(createCheckSvg(true));
    span.title = num >= 3 ? 'Leído' : 'Entregado';
  }
  return span;
}

/* ==========================================================================
   Safe DOM-Built WhatsApp Markdown Renderer (pure TextNode & Element nodes)
   Blocks: ```pre```, "> " blockquote, "- "/"* " bullet lists, "1. " ordered lists.
   Inline: `code`, *bold*, _italic_, ~strike~, safe http(s) links, @<digits> mentions.
   Every regex is created per call (no shared global lastIndex across recursion).
   ========================================================================== */
const URL_SRC = 'https?:\\/\\/[^\\s<>()"\']+(?:\\([^\\s<>()"\']*\\)[^\\s<>()"\']*)?';
const MENTION_SRC = '(?<![\\w@])@(\\d{5,20})(?:@(?:c\\.us|lid|s\\.whatsapp\\.net))?(?![\\w@])';
const INLINE_SRC = [
  '`[^`\\n]+`',
  '(?<![\\w*])\\*(?=\\S)(?:[^*\\n]*?\\S)?\\*(?![\\w*])',
  '(?<![\\w_])_(?=\\S)(?:[^_\\n]*?\\S)?_(?![\\w_])',
  '(?<![\\w~])~(?=\\S)(?:[^~\\n]*?\\S)?~(?![\\w~])',
  URL_SRC,
  MENTION_SRC
].join('|');
const TRAILING_URL_PUNCT_RE = /[.,;:!?]+$/;
const MAX_INLINE_DEPTH = 4;

/** Returns the normalized href for a safe http(s) URL, or null. */
function normalizeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** First safe http(s) URL in a message (trailing punctuation stripped), normalized, or null. */
export function extractFirstUrl(rawText) {
  const str = String(rawText ?? '');
  if (!str) return null;
  const re = new RegExp(URL_SRC, 'gi');
  let m;
  while ((m = re.exec(str)) !== null) {
    const href = normalizeHttpUrl(m[0].replace(TRAILING_URL_PUNCT_RE, ''));
    if (href) return href;
  }
  return null;
}

function resolveMention(digits, opts) {
  if (!opts.mentionResolver) return digits;
  try {
    const name = opts.mentionResolver(digits);
    const clean = name === null || name === undefined ? '' : String(name).trim();
    return clean || digits;
  } catch {
    return digits;
  }
}

function appendTextWithNewlines(parent, text) {
  const parts = String(text).split('\n');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) parent.appendChild(document.createElement('br'));
    if (parts[i]) parent.appendChild(document.createTextNode(parts[i]));
  }
}

function renderInline(parent, str, opts, depth = 0) {
  if (!str) return;
  if (depth > MAX_INLINE_DEPTH) {
    appendTextWithNewlines(parent, str);
    return;
  }
  const re = new RegExp(INLINE_SRC, 'g');
  let lastIdx = 0;
  let match;
  while ((match = re.exec(str)) !== null) {
    const tok = match[0];
    if (!tok) { re.lastIndex++; continue; }
    if (match.index > lastIdx) appendTextWithNewlines(parent, str.slice(lastIdx, match.index));

    const first = tok[0];
    if (first === '`') {
      parent.appendChild(el('code', { text: tok.slice(1, -1) }));
    } else if (first === '*' || first === '_' || first === '~') {
      const tag = first === '*' ? 'strong' : first === '_' ? 'em' : 's';
      const node = el(tag);
      renderInline(node, tok.slice(1, -1), opts, depth + 1);
      parent.appendChild(node);
    } else if (first === '@') {
      const digits = tok.slice(1).replace(/@.*$/, '');
      parent.appendChild(el('span', {
        class: 'wa-mention',
        dataset: { mention: digits },
        text: `@${resolveMention(digits, opts)}`
      }));
    } else {
      const cleanUrl = tok.replace(TRAILING_URL_PUNCT_RE, '');
      const trail = tok.slice(cleanUrl.length);
      const href = normalizeHttpUrl(cleanUrl);
      if (href) {
        parent.appendChild(el('a', {
          class: 'wa-link',
          href,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: cleanUrl
        }));
      } else {
        appendTextWithNewlines(parent, cleanUrl);
      }
      if (trail) appendTextWithNewlines(parent, trail);
    }
    lastIdx = match.index + tok.length;
  }
  if (lastIdx < str.length) appendTextWithNewlines(parent, str.slice(lastIdx));
}

const QUOTE_LINE_RE = /^>\s?(.*)$/;
const BULLET_LINE_RE = /^[-*•]\s+(\S.*)$/;
const ORDERED_LINE_RE = /^(\d{1,3})[.)]\s+(\S.*)$/;

function renderBlocks(parent, text, opts) {
  const lines = text.split('\n');
  let prevKind = null; // 'text' | 'block'
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('>')) {
      const bq = el('blockquote', { class: 'wa-quote-block' });
      let n = 0;
      while (i < lines.length && lines[i].startsWith('>')) {
        if (n++ > 0) bq.appendChild(document.createElement('br'));
        renderInline(bq, lines[i].replace(QUOTE_LINE_RE, '$1'), opts);
        i++;
      }
      parent.appendChild(bq);
      prevKind = 'block';
      continue;
    }

    if (BULLET_LINE_RE.test(line)) {
      const ul = el('ul', { class: 'wa-list' });
      while (i < lines.length && BULLET_LINE_RE.test(lines[i])) {
        const li = el('li');
        renderInline(li, lines[i].replace(BULLET_LINE_RE, '$1'), opts);
        ul.appendChild(li);
        i++;
      }
      parent.appendChild(ul);
      prevKind = 'block';
      continue;
    }

    if (ORDERED_LINE_RE.test(line)) {
      const startNum = Number(line.match(ORDERED_LINE_RE)[1]);
      const ol = el('ol', { class: 'wa-list', start: startNum !== 1 ? String(startNum) : null });
      while (i < lines.length && ORDERED_LINE_RE.test(lines[i])) {
        const li = el('li');
        renderInline(li, lines[i].replace(ORDERED_LINE_RE, '$2'), opts);
        ol.appendChild(li);
        i++;
      }
      parent.appendChild(ol);
      prevKind = 'block';
      continue;
    }

    if (prevKind === 'text') parent.appendChild(document.createElement('br'));
    renderInline(parent, line, opts);
    prevKind = 'text';
    i++;
  }
}

/**
 * renderWhatsAppText(rawText, { mentionResolver }) → DocumentFragment built only from
 * text nodes and allowlisted elements (strong/em/s/code/pre/a/br/span/blockquote/ul/ol/li).
 * Links are restricted to normalized http(s) hrefs; `@<digits>` tokens become
 * <span class="wa-mention">@DisplayName</span> via mentionResolver(digits) -> name|null.
 */
export function renderWhatsAppText(rawText, { mentionResolver } = {}) {
  const frag = document.createDocumentFragment();
  const str = String(rawText ?? '');
  if (!str) return frag;
  const opts = { mentionResolver: typeof mentionResolver === 'function' ? mentionResolver : null };

  const fenceRe = /```([\s\S]+?)```/g;
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(str)) !== null) {
    if (match.index > lastIdx) renderBlocks(frag, str.slice(lastIdx, match.index).replace(/\n$/, ''), opts);
    frag.appendChild(el('pre', { text: match[1].replace(/^\n|\n$/g, '') }));
    lastIdx = match.index + match[0].length;
    if (str[lastIdx] === '\n') lastIdx++;
  }
  if (lastIdx < str.length) renderBlocks(frag, str.slice(lastIdx), opts);
  return frag;
}

/* ==========================================================================
   Large-emoji detection (1–3 standalone emoji graphemes, nothing else)
   ========================================================================== */
const EMOJI_CLUSTER_RE = /^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣\u{E0020}-\u{E007F}]|[#*0-9](?=️?⃣))+$/u;
const EMOJI_BASE_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u;
const EMOJI_JOINER_RE = /[‍️⃣\p{Emoji_Modifier}\u{E0020}-\u{E007F}]/u;

function splitGraphemes(str) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(str), (s) => s.segment);
  }
  // Fallback: approximate clusters (ZWJ / modifiers / variation selectors attach to the previous base)
  const out = [];
  for (const ch of Array.from(str)) {
    const prev = out.length ? out[out.length - 1] : '';
    const isFlagHalf = /^\p{Regional_Indicator}$/u.test(ch) && /^\p{Regional_Indicator}$/u.test(prev);
    const joinsPrev = out.length && (EMOJI_JOINER_RE.test(ch) || prev.endsWith('‍') || isFlagHalf);
    if (joinsPrev) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

/** true for 1–3 standalone emojis (whitespace ignored, no other text). */
export function isLargeEmojiOnly(rawText) {
  const s = String(rawText ?? '').replace(/\s+/g, '');
  if (!s || s.length > 64) return false;
  const clusters = splitGraphemes(s);
  if (clusters.length < 1 || clusters.length > 3) return false;
  return clusters.every((c) => EMOJI_CLUSTER_RE.test(c) && EMOJI_BASE_RE.test(c));
}

/** Parse [MEDIA:mime:filename] segments out of a raw WAOS message body */
const MEDIA_TAG_RE = /\[MEDIA:([^:\]]+):([^\]]+)\]/g;

export function splitMediaTokens(rawText) {
  const str = String(rawText || '');
  const media = [];
  const textParts = [];
  let last = 0;
  MEDIA_TAG_RE.lastIndex = 0;
  let m;
  while ((m = MEDIA_TAG_RE.exec(str)) !== null) {
    if (m.index > last) textParts.push(str.slice(last, m.index));
    const mime = m[1].trim().toLowerCase();
    const filename = m[2].trim();
    if (filename && !filename.includes('..') && !filename.includes('/')) {
      media.push({ mime, filename, url: `/media/${encodeURIComponent(filename)}` });
    }
    last = m.index + m[0].length;
  }
  if (last < str.length) textParts.push(str.slice(last));
  return {
    media,
    text: textParts.join('').trim()
  };
}

/** X5: Structured media/text preview descriptor (icon + clean label + optional thumbUrl) */
export function describeMediaPreview(rawText, quotedType = '') {
  const s = String(rawText || '').trim();
  const { media, text } = splitMediaTokens(s);
  if (media.length > 0) {
    const first = media[0];
    if (first.mime.includes('webp') || first.filename.endsWith('.webp')) {
      return { icon: 'sticker', label: text || 'Sticker', thumbUrl: first.url };
    }
    if (first.mime.startsWith('image/')) {
      return { icon: 'image', label: text || 'Foto', thumbUrl: first.url };
    }
    if (first.mime.startsWith('video/')) {
      return { icon: 'video', label: text || 'Video', thumbUrl: null };
    }
    if (first.mime.startsWith('audio/')) {
      return { icon: 'mic', label: text || 'Nota de voz', thumbUrl: null };
    }
    return { icon: 'file', label: text || first.filename || 'Documento', thumbUrl: null };
  }

  const lower = s.toLowerCase();
  const qt = String(quotedType || '').toLowerCase();
  // SQLite keeps "[AUDIO (mensaje de voz): "…"]" transcripts and raw base64 JPEG thumbs as body
  if (/^\[audio[^\]:]*:\s*"/i.test(s)) {
    return { icon: 'mic', label: 'Nota de voz', thumbUrl: null };
  }
  if (s.length >= 120 && !/\s/.test(s) && /^[A-Za-z0-9+/=]+$/.test(s)) {
    return { icon: 'image', label: 'Foto', thumbUrl: null };
  }
  if (lower === '[gif]') return { icon: 'video', label: 'GIF', thumbUrl: null };
  if (lower === '[revoked]') return { icon: 'alert', label: 'Se eliminó este mensaje', thumbUrl: null };
  if (lower === '[e2e_notification]') return { icon: 'lock', label: 'Mensajes cifrados de extremo a extremo', thumbUrl: null };
  if (lower === '[album]') return { icon: 'image', label: 'Álbum', thumbUrl: null };
  if (/^\[(protocol|notification_template|message_history_notice|rich_response|ciphertext|call_log)\]$/.test(lower)) {
    return { icon: null, label: 'Notificación de WhatsApp', thumbUrl: null };
  }
  if (lower === '[photo]' || lower === '[image]' || (!s && qt === 'image')) {
    return { icon: 'image', label: 'Foto', thumbUrl: null };
  }
  if (lower === '[sticker]' || (!s && qt === 'sticker')) {
    return { icon: 'sticker', label: 'Sticker', thumbUrl: null };
  }
  if (lower === '[audio]' || lower === '[ptt]' || lower === '[voice note]' || (!s && (qt === 'ptt' || qt === 'audio'))) {
    return { icon: 'mic', label: 'Nota de voz', thumbUrl: null };
  }
  if (lower === '[video]' || (!s && qt === 'video')) {
    return { icon: 'video', label: 'Video', thumbUrl: null };
  }
  if (lower === '[document]' || (!s && qt === 'document')) {
    return { icon: 'file', label: 'Documento', thumbUrl: null };
  }
  return { icon: null, label: s.replace(/\s+/g, ' '), thumbUrl: null };
}

/** Clean plain-text preview for chat list rows & search */
export function formatPreviewText(rawText) {
  const desc = describeMediaPreview(rawText);
  return desc.label;
}

/** Normalize quoted author name (X5: never show raw "Me") */
export function formatAuthorDisplay(author, fromMe = false) {
  if (fromMe) return 'Tú';
  const clean = String(author || '').trim();
  if (!clean || clean.toLowerCase() === 'me') return 'Tú';
  return clean;
}

/* ==========================================================================
   Avatar & Formatting Helpers
   ========================================================================== */
const AVATAR_PALETTE = [
  '#00A884', '#0284C7', '#7C3AED', '#DB2777',
  '#D97706', '#059669', '#4F46E5', '#E11D48',
  '#0D9488', '#2563EB'
];

export function hashColor(seed) {
  const s = String(seed || 'wa');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
}

/** Number of official WDS pastel avatar pairs (--avatar-surface-N / --avatar-content-N). */
export const AVATAR_PALETTE_SIZE = 10;

/** Deterministic 0..9 index into the WDS pastel avatar palette (FNV-1a over the seed). */
export function getAvatarPaletteIndex(seed) {
  const s = String(seed || 'wa');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % AVATAR_PALETTE_SIZE;
}

export function getInitials(name, fallbackId = '') {
  const clean = String(name || '').trim();
  if (clean && !/^\+?\d[\d\s-]+$/.test(clean)) {
    // Letters/digits only, by code point: emoji and decorations never become (broken) initials
    const firsts = clean.split(/\s+/).map((w) => (w.match(/[\p{L}\p{N}]/u) || [])[0]).filter(Boolean);
    if (firsts.length >= 2) return (firsts[0] + firsts[1]).toUpperCase();
    const chars = Array.from(clean.matchAll(/[\p{L}\p{N}]/gu), (m) => m[0]).slice(0, 2);
    if (chars.length > 0) return chars.join('').toUpperCase();
  }
  const digits = String(fallbackId || clean).replace(/\D/g, '');
  return digits.slice(-2) || 'WA';
}

export function createAvatarNode({ chatId, name, avatarUrl, size = 'md', waosKind = null }) {
  const cls = size === 'sm' ? 'wa-avatar wa-avatar--sm' : size === 'lg' ? 'wa-avatar wa-avatar--lg' : 'wa-avatar';
  const wrap = el('div', { class: cls });
  const paletteIdx = getAvatarPaletteIndex(chatId || name);
  const inner = el('div', {
    class: 'wa-avatar-inner',
    dataset: { palette: paletteIdx },
    style: {
      '--avatar-bg': `var(--avatar-surface-${paletteIdx})`,
      '--avatar-fg': `var(--avatar-content-${paletteIdx})`
    }
  });
  const fallback = el('span', { class: 'wa-avatar-initials', text: getInitials(name, chatId) });
  inner.appendChild(fallback);

  if (avatarUrl) {
    const safeUrl = sanitizeUrl(avatarUrl, 'src');
    if (safeUrl) {
      const img = el('img', {
        class: 'wa-avatar-img',
        src: safeUrl,
        alt: '',
        loading: 'lazy',
        decoding: 'async'
      });
      img.addEventListener('error', () => {
        img.remove();
        fallback.hidden = false;
      }, { once: true });
      img.addEventListener('load', () => {
        fallback.hidden = true;
      }, { once: true });
      inner.appendChild(img);
    }
  }

  wrap.appendChild(inner);
  if (waosKind) {
    const dot = el('span', { class: 'wa-avatar-waos-dot', dataset: { kind: waosKind } });
    wrap.appendChild(dot);
  }
  return wrap;
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function getDateKey(ts) {
  const d = new Date(Number(ts || Date.now()));
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDatePill(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const todayKey = getDateKey(now.getTime());
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const key = getDateKey(d.getTime());
  if (key === todayKey) return 'Hoy';
  if (key === getDateKey(yest.getTime())) return 'Ayer';
  return d.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });
}

export function formatChatListTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const key = getDateKey(d.getTime());
  if (key === getDateKey(now.getTime())) return formatTime(ts);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === getDateKey(yest.getTime())) return 'Ayer';
  const diffDays = (now.getTime() - d.getTime()) / 86400000;
  if (diffDays < 7 && diffDays >= 0) {
    return d.toLocaleDateString('es-MX', { weekday: 'short' });
  }
  return d.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

export function formatDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num < 0) return '0:00';
  const sec = Math.floor(num);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function normalizeSearchStr(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}
