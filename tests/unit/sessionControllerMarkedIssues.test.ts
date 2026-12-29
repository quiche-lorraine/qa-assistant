import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionController, type Session } from '../../src/main/SessionController';
import type { MarkedIssuePayload } from '../../src/shared/types';

function markedIssue(ordinal: number): MarkedIssuePayload {
  return {
    id: `marked-issue-${String(ordinal).padStart(3, '0')}`,
    ordinal,
    startedAt: ordinal * 100,
    markedAt: ordinal * 100 + 10,
    completedAt: ordinal * 100 + 20,
    strokeIds: [`stroke-${ordinal}`],
    tools: ['freehand'],
    colors: ['#ff3b30'],
    fallbackVideoTimestamp: ordinal,
    transcriptionStatus: 'pending',
    snapshotRevision: ordinal,
    transcriptSegmentIds: [],
  };
}

function activeController(): SessionController {
  const controller = new SessionController();
  const session: Session = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    startTime: 1_000,
    state: 'recording',
    sourceId: 'screen:0:0',
    feedbackItems: [],
    transcriptBuffer: [],
    screenshotBuffer: [],
    metadata: { sourceId: 'screen:0:0' },
  };
  Object.assign(controller, { session, state: 'recording', captureCount: 2 });
  return controller;
}

const controllers: SessionController[] = [];

afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.destroy());
});

describe('SessionController marked issues', () => {
  it('stores separate issues defensively and reports generic plus marked screenshot counts', () => {
    const controller = activeController();
    controllers.push(controller);
    const issues = [markedIssue(1), markedIssue(2)];

    expect(controller.setMarkedIssues(issues)).toBe(true);
    issues[0].strokeIds.push('external-mutation');
    const read = controller.getMarkedIssues();
    read[1].strokeIds.push('read-mutation');

    expect(controller.getMarkedIssues().map((issue) => issue.strokeIds)).toEqual([
      ['stroke-1'],
      ['stroke-2'],
    ]);
    expect(controller.getStatus().screenshotCount).toBe(4);
    expect(controller.getSession()?.metadata.markedIssues).toHaveLength(2);
  });

  it('replaces issue state idempotently and refuses writes without a session', () => {
    const controller = activeController();
    controllers.push(controller);

    controller.setMarkedIssues([markedIssue(1), markedIssue(2)]);
    controller.setMarkedIssues([markedIssue(1)]);
    expect(controller.getMarkedIssues()).toHaveLength(1);
    expect(controller.getStatus().screenshotCount).toBe(3);

    Object.assign(controller, { session: null, state: 'idle' });
    expect(controller.setMarkedIssues([markedIssue(1)])).toBe(false);
    expect(controller.getMarkedIssues()).toEqual([]);
  });

  it('ignores late writes from a finished session once another session is active', () => {
    const controller = activeController();
    controllers.push(controller);
    const activeId = controller.getSession()!.id;

    expect(controller.setMarkedIssues([markedIssue(1)], 'finished-session')).toBe(false);
    expect(controller.setSessionMetadata({ audioPath: '/old/audio.wav' }, 'finished-session')).toBe(false);
    expect(controller.getMarkedIssues()).toEqual([]);
    expect(controller.getSession()?.metadata.audioPath).toBeUndefined();

    expect(controller.setSessionMetadata({ audioPath: '/new/audio.wav' }, activeId)).toBe(true);
    expect(controller.getSession()?.metadata.audioPath).toBe('/new/audio.wav');
  });
});

describe('SessionController recording limits', () => {
  it('warns once near the limit, then asks for a saved stop', () => {
    const controller = activeController();
    controllers.push(controller);
    const onWarning = vi.fn();
    const onMaxDuration = vi.fn();
    controller.setEventCallbacks({ onStateChange: vi.fn(), onFeedbackItem: vi.fn(), onError: vi.fn(), onWarning, onMaxDuration });
    const internals = controller as unknown as {
      getActiveDurationMs: () => number;
      checkRecordingDuration: () => void;
      handleServiceError: (service: string, error: Error) => void;
    };
    const elapsed = vi.spyOn(internals, 'getActiveDurationMs').mockReturnValue(25 * 60_000);
    internals.checkRecordingDuration();
    internals.checkRecordingDuration();
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0][0]).toContain('in 5 min');
    expect(onMaxDuration).not.toHaveBeenCalled();

    elapsed.mockReturnValue(30 * 60_000);
    internals.checkRecordingDuration();
    expect(onMaxDuration).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe('recording');

    internals.handleServiceError('audio', new Error('unplugged'));
    expect(controller.getState()).toBe('recording');
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringContaining('Microphone lost'));
  });
});
