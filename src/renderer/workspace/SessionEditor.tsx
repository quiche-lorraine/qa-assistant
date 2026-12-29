/**
 * SessionEditor - the review editor of a saved session, in the workspace.
 *
 * Holds its own draft, so several sessions can be reopened one after the
 * other, and writes each save back into the session folder. Unsaved edits are
 * kept in the window's storage and come back when the session is reopened.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewSession, SessionReportContent } from '../../shared/types';
import { SessionReview } from '../components/SessionReview';
import {
  createReviewDraft,
  reviewDraftReducer,
  type ReviewDraftAction,
  type ReviewDraftState,
} from '../reviewDraftState';
import {
  hasSameItems,
  hasUnsavedEdits,
  removeSavedDraft,
  restoreReviewDraft,
  storeReviewDraft,
} from '../reviewDraftStorage';

export interface SessionEditorProps {
  /** Mount with the session as `key`: a draft belongs to one session. */
  report: SessionReportContent & { review: ReviewSession };
  /** Called after a save, so the report and the list can be read again. */
  onSaved: () => void;
  onCopyReportPath: () => void;
  onOpenFolder: () => void;
  onClose: (hasUnsavedEdits: boolean) => void;
}

export function SessionEditor({
  report,
  onSaved,
  onCopyReportPath,
  onOpenFolder,
  onClose,
}: SessionEditorProps): React.ReactElement {
  const [restored] = useState(() => restoreReviewDraft(window.localStorage, report.id, report.review));
  const [draft, setDraft] = useState<ReviewDraftState>(() => restored?.draft ?? createReviewDraft(report.review));
  const [showRestored, setShowRestored] = useState(restored !== null);
  const [aiReportKept, setAiReportKept] = useState(false);
  // The saved items the edits started from.
  const [base, setBase] = useState(restored?.base ?? report.review.feedbackItems);
  const expectsOwnSave = useRef(false);
  const changedElsewhere = !hasSameItems(base, report.review.feedbackItems) && hasUnsavedEdits(draft);

  // The items on disk changed: by this editor's save, whose newer edits go on,
  // or by something else, such as a new transcription.
  useEffect(() => {
    const ownSave = expectsOwnSave.current;
    expectsOwnSave.current = false;
    if (hasSameItems(base, report.review.feedbackItems)) return;
    if (ownSave) {
      setBase(report.review.feedbackItems);
    } else if (!hasUnsavedEdits(draft)) {
      setBase(report.review.feedbackItems);
      setDraft(createReviewDraft(report.review));
    }
    // Only a newly read report matters here, not each edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report.review]);

  useEffect(() => {
    storeReviewDraft(window.localStorage, report.id, draft, base);
  }, [report.id, draft, base]);

  const dispatch = useCallback((action: ReviewDraftAction) => {
    setDraft((current) => reviewDraftReducer(current, action));
  }, []);

  const handleSave = useCallback(async (
    session: ReviewSession,
    sessionKey: string,
    revision: number,
  ) => {
    dispatch({ type: 'save-started', sessionKey, revision });
    try {
      const result = await window.markuprx.output.save(session, report.folder);
      if (!result.success) {
        throw new Error(result.error || 'Unable to save review changes.');
      }
      // The editor may have been closed during the save.
      removeSavedDraft(window.localStorage, report.id, session);
      expectsOwnSave.current = true;
      dispatch({ type: 'save-succeeded', sessionKey, revision });
      setShowRestored(false);
      if (result.aiReportCopyPath) setAiReportKept(true);
      onSaved();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save review.';
      dispatch({ type: 'save-failed', sessionKey, revision, message });
    }
  }, [dispatch, onSaved, report.folder, report.id]);

  const discardEdits = useCallback(() => {
    setBase(report.review.feedbackItems);
    setDraft(createReviewDraft(report.review));
    setShowRestored(false);
  }, [report.review]);

  const unsavedNotice = changedElsewhere
    ? 'This session changed since you started these edits. Saving them replaces the newer version.'
    : showRestored
      ? 'Your unsaved edits were restored.'
      : null;

  return (
    <div className="ws-editor">
      {unsavedNotice ? (
        <div className="ws-notice" role="status">
          <p className="ws-notice__text">{unsavedNotice}</p>
          <button type="button" className="ws-notice__action" onClick={discardEdits} disabled={draft.savingRevision !== null}>
            Discard My Edits
          </button>
        </div>
      ) : aiReportKept && (
        <div className="ws-notice" role="status">
          <p className="ws-notice__text">
            {'Your edits are saved in a report without AI. The AI report is kept in feedback-report.ai.md. '
              + 'For an AI report with your edits, go back to the report and choose Write Report Again.'}
          </p>
          <button type="button" className="ws-notice__action" onClick={() => setAiReportKept(false)}>
            Dismiss
          </button>
        </div>
      )}
      <SessionReview
        draft={draft}
        onDraftAction={dispatch}
        onSave={handleSave}
        onCopy={onCopyReportPath}
        onOpenFolder={onOpenFolder}
        onClose={() => onClose(hasUnsavedEdits(draft))}
        backLabel="Back to the report"
      />
    </div>
  );
}

export default SessionEditor;
