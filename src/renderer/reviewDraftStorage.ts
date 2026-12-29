/**
 * Keeps the unsaved edits of the review editor in the window's storage, so
 * another session, a closed window or a crash never loses them.
 */

import type { ReviewFeedbackItem, ReviewSession } from '../shared/types';
import {
  createReviewDraft,
  hasSameReviewSessionKey,
  isReviewDraftDirty,
  type ReviewDraftEdit,
  type ReviewDraftState,
} from './reviewDraftState';

const KEY_PREFIX = 'qa-assistant:review-draft:';

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface StoredReviewDraft {
  session: ReviewSession;
  editing: ReviewDraftEdit | null;
  /** The saved items the edits started from. */
  base: ReviewFeedbackItem[];
}

export function hasSameItems(first: ReviewFeedbackItem[], second: ReviewFeedbackItem[]): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

/** True when leaving the editor now would lose something. */
export function hasUnsavedEdits(draft: ReviewDraftState): boolean {
  return isReviewDraftDirty(draft)
    || (draft.editing !== null && draft.editing.text !== draft.editing.originalText);
}

function readStored(storage: DraftStorage, sessionId: string): StoredReviewDraft | null {
  try {
    const stored = JSON.parse(storage.getItem(KEY_PREFIX + sessionId) ?? 'null') as StoredReviewDraft | null;
    return stored && Array.isArray(stored.session?.feedbackItems) && Array.isArray(stored.base) ? stored : null;
  } catch {
    return null;
  }
}

/** Stores the edits of `draft`, or removes the stored ones when it has none. */
export function storeReviewDraft(
  storage: DraftStorage,
  sessionId: string,
  draft: ReviewDraftState,
  base: ReviewFeedbackItem[],
): void {
  if (!hasUnsavedEdits(draft)) {
    removeStoredDraft(storage, sessionId);
    return;
  }
  const stored: StoredReviewDraft = { session: draft.session, editing: draft.editing, base };
  try {
    storage.setItem(KEY_PREFIX + sessionId, JSON.stringify(stored));
  } catch (error) {
    console.warn('[Workspace] Could not keep the unsaved edits:', error);
  }
}

export function removeStoredDraft(storage: DraftStorage, sessionId: string): void {
  storage.removeItem(KEY_PREFIX + sessionId);
}

/** Removes the stored edits once `saved` is on disk, unless newer ones were made. */
export function removeSavedDraft(storage: DraftStorage, sessionId: string, saved: ReviewSession): void {
  const stored = readStored(storage, sessionId);
  if (stored && !stored.editing && hasSameItems(stored.session.feedbackItems, saved.feedbackItems)) {
    removeStoredDraft(storage, sessionId);
  }
}

/** The unsaved edits kept for a session, as a draft to continue, or null. */
export function restoreReviewDraft(
  storage: DraftStorage,
  sessionId: string,
  saved: ReviewSession,
): { draft: ReviewDraftState; base: ReviewFeedbackItem[] } | null {
  const stored = readStored(storage, sessionId);
  if (!stored || !hasSameReviewSessionKey(stored.session, saved)) return null;
  const itemsChanged = !hasSameItems(stored.session.feedbackItems, stored.base);
  return {
    draft: {
      ...createReviewDraft(stored.session),
      revision: itemsChanged ? 1 : 0,
      editing: stored.editing,
      selectedItemId: stored.editing?.itemId ?? null,
    },
    base: stored.base,
  };
}
