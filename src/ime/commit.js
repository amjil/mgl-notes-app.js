/**
 * Commit only an active phonetic composition before blur / save / submit.
 * Never commit next-word prediction candidates when `composition` is empty.
 */
export async function commitPending(ime) {
  const state = ime?.getState?.();
  if (!state || !state.enabled) return false;

  let committed = false;
  if (state.composition) {
    await ime.core?.commitCurrent?.({ addSpaceAfter: false });
    committed = true;
  }

  if ((state.candidates?.length ?? 0) > 0 || state.candidateVisible) {
    if (typeof ime.core?.dismissComposition === 'function') {
      ime.core.dismissComposition();
    } else {
      ime.core?.setState?.({
        candidateVisible: false,
        candidates: [],
        composition: '',
        composing: false,
      });
    }
    ime.hideCandidates?.();
    if (ime.candidatesEl) ime.candidatesEl.visible = false;
  }

  return committed;
}
