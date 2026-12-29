import { describe, expect, it } from 'vitest';
import { createReviewDraft, isReviewDraftDirty, reviewDraftReducer } from '../../src/renderer/reviewDraftState';
import {
  hasUnsavedEdits,
  removeSavedDraft,
  restoreReviewDraft,
  storeReviewDraft,
} from '../../src/renderer/reviewDraftStorage';
import type { ReviewSession } from '../../src/shared/types';

const saved: ReviewSession = {
  id: 'session-a',
  startTime: 1_000,
  feedbackItems: [{ id: 'item-a', transcription: 'Alpha', timestamp: 1, screenshots: [] }],
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('review draft storage', () => {
  it('brings back saved changes and the text being typed', () => {
    const storage = memoryStorage();
    let draft = reviewDraftReducer(createReviewDraft(saved), {
      type: 'update-item', itemId: 'item-a', changes: { severity: 'High' },
    });
    draft = reviewDraftReducer(draft, { type: 'start-edit', itemId: 'item-a' });
    draft = reviewDraftReducer(draft, { type: 'update-edit', text: 'Alpha, half typed' });
    storeReviewDraft(storage, 'a', draft, saved.feedbackItems);

    const restored = restoreReviewDraft(storage, 'a', saved);
    expect(restored?.base).toEqual(saved.feedbackItems);
    expect(restored && isReviewDraftDirty(restored.draft)).toBe(true);
    expect(restored?.draft.session.feedbackItems[0].severity).toBe('High');
    expect(restored?.draft.editing?.text).toBe('Alpha, half typed');
    expect(restoreReviewDraft(storage, 'b', saved)).toBeNull();
    expect(restoreReviewDraft(storage, 'a', { ...saved, startTime: 2_000 })).toBeNull();
  });

  it('keeps nothing without edits, and forgets only what was saved', () => {
    const storage = memoryStorage();
    const untouched = reviewDraftReducer(createReviewDraft(saved), { type: 'start-edit', itemId: 'item-a' });
    expect(hasUnsavedEdits(untouched)).toBe(false);
    storeReviewDraft(storage, 'a', untouched, saved.feedbackItems);
    expect(storage.values.size).toBe(0);

    const first = reviewDraftReducer(createReviewDraft(saved), {
      type: 'update-item', itemId: 'item-a', changes: { transcription: 'First' },
    });
    const second = reviewDraftReducer(first, {
      type: 'update-item', itemId: 'item-a', changes: { transcription: 'Second' },
    });
    storeReviewDraft(storage, 'a', second, saved.feedbackItems);
    removeSavedDraft(storage, 'a', first.session);
    expect(storage.values.size).toBe(1);
    removeSavedDraft(storage, 'a', second.session);
    expect(storage.values.size).toBe(0);
  });

  it('ignores a damaged entry', () => {
    const storage = memoryStorage();
    storage.setItem('qa-assistant:review-draft:a', '{oops');
    expect(restoreReviewDraft(storage, 'a', saved)).toBeNull();
  });
});
