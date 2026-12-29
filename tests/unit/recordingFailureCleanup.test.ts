import { describe, expect, it, vi } from 'vitest';
import { cleanupFailedRecordingStart, recorderStoppedMidSession } from '../../src/renderer/capture/recordingFailureCleanup';

describe('cleanupFailedRecordingStart', () => {
  it('releases capture and cancels the owning session when exact-source startup fails', async () => {
    const releaseCaptureTracks = vi.fn();
    const endAnnotation = vi.fn().mockRejectedValue(new Error('overlay already gone'));
    const cancelSession = vi.fn().mockResolvedValue({ success: true });

    await cleanupFailedRecordingStart({ releaseCaptureTracks, endAnnotation, cancelSession });

    expect(releaseCaptureTracks).toHaveBeenCalledOnce();
    expect(endAnnotation).toHaveBeenCalledOnce();
    expect(cancelSession).toHaveBeenCalledOnce();
  });
});

describe('recorderStoppedMidSession', () => {
  it('never restarts a recorder that already ran for this session', () => {
    expect(recorderStoppedMidSession(false, 'session-1', 'session-1')).toBe(true);
    expect(recorderStoppedMidSession(true, 'session-1', 'session-1')).toBe(false);
    expect(recorderStoppedMidSession(false, null, 'session-1')).toBe(false);
    expect(recorderStoppedMidSession(false, 'session-0', 'session-1')).toBe(false);
  });
});
