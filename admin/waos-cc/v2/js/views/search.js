/**
 * views/search.js — Inline Debounced Chat Search Panel (inside Right Drawer).
 *
 * - Queries WP-3 FTS5 GET /api/search?q=...&chatId=... when available
 * - Clean instant client-side fallback across loaded chat messages in M1
 * - Safe DOM <mark> highlighting using TextNode slices
 * - Clickable results jump straight to the message bubble (with WP-3 around=<hexId> fetch!)
 */

import { fetchChatHistory, searchChatMessages } from '../api.js';
import { el, formatAuthorDisplay, formatChatListTime, formatPreviewText, normalizeSearchStr, setChildren, svgIcon } from '../dom.js';
import { store } from '../store.js';
import { jumpToMessage } from './chat.js';

let debounceTimer = null;
let lastQuery = '';

function buildHighlightedSnippet(text, query) {
  const frag = document.createDocumentFragment();
  const str = String(text || '');
  const q = String(query || '').trim();
  if (!q) {
    frag.appendChild(document.createTextNode(str));
    return frag;
  }

  const normText = normalizeSearchStr(str);
  const normQ = normalizeSearchStr(q);
  const idx = normText.indexOf(normQ);
  if (idx === -1) {
    frag.appendChild(document.createTextNode(str));
    return frag;
  }

  const start = Math.max(0, idx - 36);
  const end = Math.min(str.length, idx + q.length + 72);
  if (start > 0) frag.appendChild(document.createTextNode('...'));
  if (idx > start) frag.appendChild(document.createTextNode(str.slice(start, idx)));
  frag.appendChild(el('mark', { text: str.slice(idx, idx + q.length) }));
  if (end > idx + q.length) frag.appendChild(document.createTextNode(str.slice(idx + q.length, end)));
  if (end < str.length) frag.appendChild(document.createTextNode('...'));
  return frag;
}

export function renderInlineSearchPanel(container, chatId) {
  const inputEl = el('input', {
    type: 'search',
    class: 'waos-input',
    placeholder: 'Buscar mensajes en este chat...',
    value: lastQuery,
    autocomplete: 'off'
  });

  const metaEl = el('div', {
    class: 'waos-sub-meta',
    text: 'Escribe al menos 2 caracteres para buscar'
  });

  const resultsEl = el('div', { class: 'waos-search-list' });

  const runSearch = async (query) => {
    lastQuery = query;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      metaEl.textContent = 'Escribe al menos 2 caracteres para buscar';
      resultsEl.replaceChildren();
      return;
    }

    metaEl.textContent = 'Buscando...';
    try {
      const res = await searchChatMessages(chatId, trimmed, 50);
      let hits = [];
      let sourceLabel = 'FTS5';

      if (res.mode === 'fts5' && Array.isArray(res.hits)) {
        hits = res.hits.map((h) => ({
          key: h.hexId || h.hex_id || h.id || '',
          hexId: h.hexId || h.hex_id || '',
          author: formatAuthorDisplay(h.author || h.sender_name || 'Contacto', Boolean(h.fromMe || h.from_me)),
          body: h.body || h.message || h.snippet || '',
          ts: h.ts || h.timestamp || h.created_at || 0
        }));
      } else {
        sourceLabel = 'Local';
        const normQ = normalizeSearchStr(trimmed);
        const msgs = store.getMessages(chatId);
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          const preview = formatPreviewText(m.body);
          if (normalizeSearchStr(preview).includes(normQ)) {
            hits.push({
              key: m.key,
              hexId: m.hexId,
              author: formatAuthorDisplay(m.author || 'Contacto', m.fromMe),
              body: preview,
              ts: m.ts
            });
            if (hits.length >= 60) break;
          }
        }
      }

      metaEl.textContent = `${hits.length} ${hits.length === 1 ? 'coincidencia' : 'coincidencias'} (${sourceLabel})`;
      if (hits.length === 0) {
        setChildren(resultsEl, el('div', { class: 'wa-empty-list' },
          svgIcon('search', 24),
          el('span', { text: 'Sin mensajes que coincidan' })
        ));
        return;
      }

      setChildren(
        resultsEl,
        hits.map((h) => {
          const btn = el('button', { type: 'button', class: 'waos-search-hit' },
            el('div', { class: 'waos-search-hit-meta' },
              el('span', { text: h.author }),
              el('span', { text: formatChatListTime(h.ts) })
            ),
            el('div', { class: 'waos-search-hit-text' }, buildHighlightedSnippet(h.body, trimmed))
          );
          btn.addEventListener('click', async () => {
            const jumped = jumpToMessage({ key: h.key, hex: h.hexId, bodySnippet: h.body });
            if (!jumped && h.hexId) {
              await fetchChatHistory(chatId, { around: h.hexId, limit: 60 }).catch(() => {});
              jumpToMessage({ key: h.key, hex: h.hexId, bodySnippet: h.body });
            }
          });
          return btn;
        })
      );
    } catch (err) {
      metaEl.textContent = `Error buscando: ${err.message}`;
    }
  };

  inputEl.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => runSearch(inputEl.value), 250);
  });

  setChildren(container, inputEl, metaEl, resultsEl);

  setTimeout(() => inputEl.focus(), 40);
  if (lastQuery.trim().length >= 2) {
    runSearch(lastQuery);
  }
}
