/** Vocabulary panel in Audio to text: saved terms, preview, and apply. */
import { els } from '../app/dom.ts';
import {
  correctVocabulary,
  parseVocabulary,
  summarizeVocabularyChanges,
  type VocabularyResult,
  type VocabularyRule,
} from './vocabulary.ts';

export const VOCABULARY_STORAGE_KEY = 'localscribe.vocabulary';
let pending: VocabularyResult | null = null;

export function activeVocabularyRules(): VocabularyRule[] {
  return parseVocabulary(els.vocabularyTerms.value);
}

function clearPreview(): void {
  pending = null;
  els.vocabularyPreview.replaceChildren();
  els.vocabularyPreview.classList.add('hidden');
  els.vocabularyApply.classList.add('hidden');
}

export function setupVocabularyControls(): void {
  try {
    els.vocabularyTerms.value = localStorage.getItem(VOCABULARY_STORAGE_KEY) ?? '';
  } catch {
    // Storage is optional.
  }
  els.vocabularyTerms.addEventListener('input', () => {
    try {
      const value = els.vocabularyTerms.value;
      if (value.trim()) localStorage.setItem(VOCABULARY_STORAGE_KEY, value);
      else localStorage.removeItem(VOCABULARY_STORAGE_KEY);
    } catch {
      // Storage is optional.
    }
    clearPreview();
    els.vocabularyStatus.textContent = '';
  });
  els.vocabularyCheck.addEventListener('click', () => {
    const rules = activeVocabularyRules();
    if (!rules.length) {
      clearPreview();
      els.vocabularyStatus.textContent = 'Add at least one term first.';
      return;
    }
    const source = els.transcript.value;
    if (!source.trim()) {
      clearPreview();
      els.vocabularyStatus.textContent = 'Transcribe or paste text first.';
      return;
    }
    const result = correctVocabulary(source, rules);
    clearPreview();
    if (!result.changes.length) {
      els.vocabularyStatus.textContent = 'No changes found.';
      return;
    }
    pending = result;
    for (const change of summarizeVocabularyChanges(result.changes)) {
      const item = document.createElement('li');
      item.textContent = `${change.from} → ${change.to}${change.count > 1 ? ` · ×${change.count}` : ''}`;
      els.vocabularyPreview.append(item);
    }
    els.vocabularyPreview.classList.remove('hidden');
    els.vocabularyApply.classList.remove('hidden');
    els.vocabularyStatus.textContent = `${result.changes.length} correction${result.changes.length === 1 ? '' : 's'} suggested.`;
  });
  els.vocabularyApply.addEventListener('click', () => {
    const result = pending;
    if (!result) return;
    els.transcript.value = result.text;
    els.transcript.dispatchEvent(new Event('input', { bubbles: true }));
    const count = result.changes.length;
    clearPreview();
    els.vocabularyStatus.textContent = `Applied ${count} correction${count === 1 ? '' : 's'}.`;
  });
}
