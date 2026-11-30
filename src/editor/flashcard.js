/**
 * Flashcard block plugin (vertical-lr).
 * - Responsive full-height card (no fixed 24rem overflow on mobile)
 * - Left meta rail: mastery dot, due date, Hint (?), Bidirectional (⇄) and Suspend (⏸) toggles
 * - Optional collapsible Hint column
 * - Self-quiz veil over the Answer column while in reading mode (click to reveal)
 * - Tab / Shift+Tab navigation across Front -> Hint -> Back fields
 * - Full SM-2 metadata preservation (forward + reverse scheduling state in data attributes)
 *
 * Data shape (`data_json.data`): front, back, [hint], [bidirectional], [suspended],
 * reps, interval, ease, lapses, due, last_reviewed_at, [rev]. Optional flags are omitted when off.
 */
import { cardStage } from '../services/flashcards.js';
import { t } from '../i18n.js';
import { dismissActiveComposition, isImeComposing } from '../ime/index.js';
import { dateTitle } from '../util.js';

const CSS = `
.mgl-editor-scope .mgl-flashcard {
  writing-mode: vertical-lr;
  -webkit-writing-mode: vertical-lr;
  text-orientation: mixed;
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  inline-size: 100%;
  min-inline-size: 9rem;
  max-inline-size: 100%;
  margin: 0 0.65rem 0 0;
  border: 1px solid color-mix(in srgb, var(--app-accent, #246a4e) 32%, var(--app-line, #ddd));
  border-block-start: 3px solid var(--app-accent, #246a4e);
  border-radius: 0.85rem;
  background: color-mix(in srgb, var(--app-bg-2, #fcf9f2) 94%, transparent);
  box-shadow: var(--app-card-shadow, 0 4px 12px rgba(24, 32, 28, 0.06));
  font-family: var(--app-font-mongol);
  box-sizing: border-box;
  overflow: hidden;
  transition: border-color 160ms ease, box-shadow 160ms ease;
}
.mgl-editor-scope .mgl-flashcard:focus-within {
  border-color: var(--app-accent, #246a4e);
  box-shadow: 0 0 0 2px var(--app-accent-soft, rgba(36, 106, 78, 0.14));
}
.mgl-editor-scope .mgl-flashcard.is-suspended {
  opacity: 0.62;
  border-block-start-color: var(--app-muted, #5c6659);
}

/* Leftmost slim rail: stage dot, due date, and toggle icons */
.mgl-editor-scope .mgl-flashcard__rail {
  flex: 0 0 auto;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  padding: 0.55rem 0.32rem;
  border-block-end: 1px solid var(--app-line, rgba(110, 88, 48, 0.16));
  background: color-mix(in srgb, var(--app-accent-soft, rgba(36, 106, 78, 0.10)) 55%, var(--app-bg-2, #fcf9f2));
  user-select: none;
  -webkit-user-select: none;
}
.mgl-editor-scope .mgl-flashcard__meta {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 0.35rem;
}
.mgl-editor-scope .mgl-flashcard__dot {
  writing-mode: horizontal-tb;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: var(--app-accent, #246a4e);
  flex: 0 0 auto;
}
.mgl-editor-scope .mgl-flashcard[data-stage="new"] .mgl-flashcard__dot {
  background: var(--app-daily-color, #2b6cb0);
}
.mgl-editor-scope .mgl-flashcard[data-stage="due"] .mgl-flashcard__dot {
  background: var(--app-accent-2, #946b2d);
}
.mgl-editor-scope .mgl-flashcard.is-suspended .mgl-flashcard__dot {
  background: var(--app-muted, #5c6659);
}
.mgl-editor-scope .mgl-flashcard__due {
  font-family: var(--app-font-ui, sans-serif);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-orientation: sideways;
  color: var(--app-muted, #5c6659);
  white-space: nowrap;
}
.mgl-editor-scope .mgl-flashcard__tools {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 0.25rem;
}
.mgl-editor-scope .mgl-flashcard__tool {
  writing-mode: horizontal-tb;
  width: 1.55rem;
  height: 1.55rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 0.4rem;
  background: transparent;
  color: var(--app-muted, #5c6659);
  font: 600 12px/1 var(--app-font-ui, sans-serif);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
}
.mgl-editor-scope .mgl-flashcard__tool:hover {
  background: var(--app-gold-soft, rgba(148, 107, 45, 0.14));
  color: var(--app-text, #18201c);
}
.mgl-editor-scope .mgl-flashcard__tool.is-on {
  background: var(--app-accent-soft, rgba(36, 106, 78, 0.14));
  border-color: color-mix(in srgb, var(--app-accent, #246a4e) 45%, transparent);
  color: var(--app-accent, #246a4e);
}
.note-editor.is-readonly .mgl-editor-scope .mgl-flashcard__tools {
  display: none;
}

/* Front / Hint / Back columns */
.mgl-editor-scope .mgl-flashcard__col {
  position: relative;
  display: flex;
  flex-direction: row;
  align-items: stretch;
  gap: 0.4rem;
  padding: 0.6rem 0.45rem;
  min-block-size: 3.1rem;
  max-block-size: 16rem;
  box-sizing: border-box;
  border-block-end: 1px dashed var(--app-line, rgba(110, 88, 48, 0.18));
}
.mgl-editor-scope .mgl-flashcard__col:last-child {
  border-block-end: 0;
}
.mgl-editor-scope .mgl-flashcard__col--hint {
  background: color-mix(in srgb, var(--app-gold-soft, rgba(148, 107, 45, 0.10)) 55%, transparent);
}
.mgl-editor-scope .mgl-flashcard__col--hint[hidden] {
  display: none !important;
}
.mgl-editor-scope .mgl-flashcard__col--back {
  background: color-mix(in srgb, var(--app-accent-soft, rgba(36, 106, 78, 0.08)) 42%, transparent);
}

.mgl-editor-scope .mgl-flashcard__badge {
  writing-mode: horizontal-tb;
  flex: 0 0 auto;
  align-self: flex-start;
  min-width: 1.35rem;
  padding: 0.16rem 0.3rem;
  border-radius: 0.38rem;
  background: var(--app-accent-soft, rgba(36, 106, 78, 0.14));
  color: var(--app-accent, #246a4e);
  font: 700 10px/1.2 var(--app-font-ui, sans-serif);
  text-align: center;
  user-select: none;
  -webkit-user-select: none;
}
.mgl-editor-scope .mgl-flashcard__col--hint .mgl-flashcard__badge {
  background: var(--app-gold-soft, rgba(148, 107, 45, 0.18));
  color: var(--app-accent-2, #946b2d);
}
.mgl-editor-scope .mgl-flashcard__col--back .mgl-flashcard__badge {
  background: color-mix(in srgb, var(--app-accent-2, #946b2d) 16%, transparent);
  color: var(--app-accent-2, #946b2d);
}

.mgl-editor-scope .mgl-flashcard__field {
  flex: 1 1 auto;
  min-inline-size: 5rem;
  min-block-size: 2.3rem;
  max-block-size: 14rem;
  padding: 0.2rem 0.25rem;
  outline: none;
  border-radius: 0.4rem;
  line-height: 1.75;
  white-space: pre-wrap;
  font-size: calc(18px * var(--app-font-scale, 1));
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
}
.mgl-editor-scope .mgl-flashcard__field.fc-front {
  font-weight: 600;
}
.mgl-editor-scope .mgl-flashcard__field.fc-hint {
  font-size: calc(15px * var(--app-font-scale, 1));
  color: var(--app-muted, #5c6659);
}
.mgl-editor-scope .mgl-flashcard__field:focus {
  background: color-mix(in srgb, var(--app-gold-soft, rgba(148, 107, 45, 0.15)) 55%, transparent);
}
.mgl-editor-scope .mgl-flashcard__field:empty::before {
  content: attr(data-placeholder);
  color: var(--app-muted, #5c6659);
  opacity: 0.58;
  font-weight: 400;
}

/* Self-quiz veil in reading mode: blur answer until tapped */
.note-editor.is-readonly .mgl-editor-scope .mgl-flashcard__col--back {
  cursor: pointer;
}
.note-editor.is-readonly .mgl-editor-scope .mgl-flashcard:not(.is-revealed) .mgl-flashcard__col--back .fc-back {
  filter: blur(7px);
  opacity: 0.4;
  user-select: none;
  -webkit-user-select: none;
  transition: filter 180ms ease, opacity 180ms ease;
}
.note-editor.is-readonly .mgl-editor-scope .mgl-flashcard.is-revealed .mgl-flashcard__col--back .fc-back {
  filter: none;
  opacity: 1;
}
`;

/** Short badge text for the rail, derived from the card's data-* scheduling state. */
function dueBadgeText(card) {
  if (card.dataset.suspended === '1') return '⏸';
  const today = dateTitle();
  const state = {
    reps: Number(card.dataset.reps) || 0,
    interval: Number(card.dataset.interval) || 0,
    due: card.dataset.due || null,
    last_reviewed_at: card.dataset.lastReviewedAt || null,
  };
  if (cardStage(state, today) === 'new') return 'NEW';
  if (!state.due || state.due <= today) return 'DUE';
  return String(state.due).slice(5); // MM-DD
}

function clean(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  clone.querySelectorAll('div, p').forEach((node) => {
    if (node.previousSibling) node.before('\n');
  });
  return clone.textContent.replace(/\u200b/g, '').replace(/\r\n/g, '\n').trim();
}

export function createFlashcardPlugin() {
  return {
    type: 'flashcard',
    label: '🗂',
    title: 'Flashcard',
    atomic: true,
    css: CSS,
    defaultData() {
      return { front: '', back: '', reps: 0, interval: 0, ease: 2.5, lapses: 0, due: null };
    },
    build({ data, text, notify }) {
      const safe = data || {};
      const frontText = safe.front ?? text ?? '';
      const backText = safe.back ?? '';
      const hintText = safe.hint ?? '';
      const isBidirectional = Boolean(safe.bidirectional);
      const isSuspended = Boolean(safe.suspended);

      const card = document.createElement('div');
      card.className = `mgl-flashcard${isSuspended ? ' is-suspended' : ''}`;
      card.dataset.bidirectional = isBidirectional ? '1' : '0';
      card.dataset.suspended = isSuspended ? '1' : '0';
      if (safe.due) card.dataset.due = String(safe.due);
      if (safe.interval != null) card.dataset.interval = String(safe.interval);
      if (safe.ease != null) card.dataset.ease = String(safe.ease);
      if (safe.reps != null) card.dataset.reps = String(safe.reps);
      if (safe.lapses != null) card.dataset.lapses = String(safe.lapses);
      if (safe.last_reviewed_at) card.dataset.lastReviewedAt = String(safe.last_reviewed_at);
      if (safe.rev && typeof safe.rev === 'object') {
        try { card.dataset.rev = JSON.stringify(safe.rev); } catch { /* ignore */ }
      }
      card.dataset.stage = cardStage({
        reps: card.dataset.reps,
        interval: card.dataset.interval,
        due: card.dataset.due,
        last_reviewed_at: card.dataset.lastReviewedAt,
      }, dateTitle());

      const emitChange = () => {
        if (typeof notify === 'function') notify();
      };

      const makeCol = (badgeText, value, placeholder, cls, modCls) => {
        const col = document.createElement('div');
        col.className = `mgl-flashcard__col ${modCls}`;

        const badge = document.createElement('span');
        badge.className = 'mgl-flashcard__badge';
        badge.contentEditable = 'false';
        badge.textContent = badgeText;

        const field = document.createElement('div');
        field.className = `mgl-flashcard__field mgl-cell ${cls}`;
        field.contentEditable = 'true';
        field.spellcheck = false;
        field.dataset.mglEditable = 'true';
        field.dataset.mglPaste = 'plain-br';
        field.dataset.placeholder = placeholder;
        field.textContent = value;

        col.append(badge, field);
        return { col, field };
      };

      const frontCol = makeCol('Q', frontText, t('fcFrontPlaceholder'), 'fc-front', 'mgl-flashcard__col--front');
      const hintCol = makeCol('?', hintText, t('fcHintPlaceholder'), 'fc-hint', 'mgl-flashcard__col--hint');
      const backCol = makeCol('A', backText, t('fcBackPlaceholder'), 'fc-back', 'mgl-flashcard__col--back');
      hintCol.col.hidden = !hintText;

      // Reading-mode self-quiz: tap the answer column to reveal / hide.
      backCol.col.addEventListener('click', () => {
        if (!card.closest('.note-editor.is-readonly')) return;
        card.classList.toggle('is-revealed');
      });

      // Left control & status rail
      const rail = document.createElement('div');
      rail.className = 'mgl-flashcard__rail';
      rail.contentEditable = 'false';

      const meta = document.createElement('div');
      meta.className = 'mgl-flashcard__meta';
      const dot = document.createElement('span');
      dot.className = 'mgl-flashcard__dot';
      const dueEl = document.createElement('span');
      dueEl.className = 'mgl-flashcard__due';
      dueEl.textContent = dueBadgeText(card);
      meta.append(dot, dueEl);

      const makeTool = (glyph, title, on) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mgl-flashcard__tool${on ? ' is-on' : ''}`;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.setAttribute('data-mgl-control', '');
        btn.textContent = glyph;
        // Keep the caret/selection inside the editor when tapping toolbar buttons.
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        return btn;
      };
      const setTool = (btn, on) => {
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      };

      const hintBtn = makeTool('?', t('fcHint'), !hintCol.col.hidden);
      hintBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (hintCol.col.hidden) {
          hintCol.col.hidden = false;
          setTool(hintBtn, true);
          hintCol.field.focus();
        } else if (!clean(hintCol.field)) {
          // Only collapse an empty hint; never silently discard typed text.
          hintCol.col.hidden = true;
          setTool(hintBtn, false);
        } else {
          hintCol.field.focus();
        }
      });

      const biBtn = makeTool('⇄', t('fcBidirectional'), isBidirectional);
      biBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const next = card.dataset.bidirectional !== '1';
        card.dataset.bidirectional = next ? '1' : '0';
        setTool(biBtn, next);
        emitChange();
      });

      const suspendBtn = makeTool('⏸', t('fcSuspend'), isSuspended);
      suspendBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const next = card.dataset.suspended !== '1';
        card.dataset.suspended = next ? '1' : '0';
        card.classList.toggle('is-suspended', next);
        setTool(suspendBtn, next);
        dueEl.textContent = dueBadgeText(card);
        emitChange();
      });

      const tools = document.createElement('div');
      tools.className = 'mgl-flashcard__tools';
      tools.append(hintBtn, biBtn, suspendBtn);
      rail.append(meta, tools);

      card.append(rail, frontCol.col, hintCol.col, backCol.col);
      return card;
    },
    read(wrapper) {
      const card = wrapper.querySelector('.mgl-flashcard');
      const front = clean(card?.querySelector('.fc-front'));
      const back = clean(card?.querySelector('.fc-back'));
      const hint = clean(card?.querySelector('.fc-hint'));
      const data = { front, back };
      // Optional flags are only written when on, so turning them off removes them (see bridge.js).
      if (hint) data.hint = hint;
      if (card?.dataset.bidirectional === '1') data.bidirectional = true;
      if (card?.dataset.suspended === '1') data.suspended = true;
      if (card?.dataset.due) data.due = card.dataset.due;
      if (card?.dataset.interval != null) data.interval = Number(card.dataset.interval) || 0;
      if (card?.dataset.ease != null) data.ease = Number(card.dataset.ease) || 2.5;
      if (card?.dataset.reps != null) data.reps = Number(card.dataset.reps) || 0;
      if (card?.dataset.lapses != null) data.lapses = Number(card.dataset.lapses) || 0;
      if (card?.dataset.lastReviewedAt) data.last_reviewed_at = card.dataset.lastReviewedAt;
      if (card?.dataset.rev) {
        try {
          const parsedRev = JSON.parse(card.dataset.rev);
          if (parsedRev && typeof parsedRev === 'object') data.rev = parsedRev;
        } catch { /* ignore */ }
      }
      return {
        html: '',
        text: front,
        data,
      };
    },
    attach(editorContent, { notify } = {}) {
      const onKeyDown = (e) => {
        if (e.isComposing || e.keyCode === 229 || isImeComposing()) return;
        const field = e.target.closest?.('.mgl-flashcard__field');
        const card = field?.closest?.('.mgl-flashcard');
        if (!field || !card || !editorContent.contains(card)) return;
        if (!e.altKey && !e.metaKey && !e.ctrlKey
          && (e.key === 'ArrowUp' || e.key === 'ArrowDown'
            || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount && typeof sel.modify === 'function') {
            e.preventDefault();
            e.stopPropagation();
            const alter = e.shiftKey ? 'extend' : 'move';
            const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
            const unit = (e.key === 'ArrowUp' || e.key === 'ArrowDown')
              ? 'character'
              : 'line';
            sel.modify(alter, forward ? 'forward' : 'backward', unit);
          }
          return;
        }
        if (e.key === 'Tab') {
          const fields = Array.from(card.querySelectorAll('.mgl-flashcard__field'))
            .filter((el) => !el.closest('[hidden]'));
          const idx = fields.indexOf(field);
          const next = fields[idx + (e.shiftKey ? -1 : 1)];
          if (!next) return;
          e.preventDefault();
          e.stopPropagation();
          dismissActiveComposition();
          next.focus();
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          document.execCommand('insertLineBreak');
          if (typeof notify === 'function') notify();
        }
      };
      editorContent.addEventListener('keydown', onKeyDown, true);
      return () => editorContent.removeEventListener('keydown', onKeyDown, true);
    },
  };
}
