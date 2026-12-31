import { commitPending, isImeComposing } from './index.js';

/**
 * Bind input/composition/Enter listeners so search queries wait until
 * built-in or native IME finishes composing a word.
 */
export function bindImeSearchInput(inputEl, imeHandle, { onDebounced, onImmediate } = {}) {
  let nativeComposing = false;
  const composing = () => nativeComposing || isImeComposing();

  const onCompStart = () => {
    nativeComposing = true;
  };
  const onCompEnd = () => {
    nativeComposing = false;
    onDebounced?.();
  };
  const onInput = () => {
    if (composing()) return;
    onDebounced?.();
  };
  const onKeyDown = async (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (composing()) {
      await commitPending(imeHandle?.ime);
    }
    onImmediate?.();
  };

  inputEl.addEventListener('compositionstart', onCompStart);
  inputEl.addEventListener('compositionend', onCompEnd);
  inputEl.addEventListener('input', onInput);
  inputEl.addEventListener('keydown', onKeyDown);

  return () => {
    inputEl.removeEventListener('compositionstart', onCompStart);
    inputEl.removeEventListener('compositionend', onCompEnd);
    inputEl.removeEventListener('input', onInput);
    inputEl.removeEventListener('keydown', onKeyDown);
  };
}
