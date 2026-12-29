interface RecordingFailureCleanupDependencies {
  releaseCaptureTracks: () => void;
  endAnnotation: () => Promise<unknown>;
  cancelSession: () => Promise<unknown>;
}

/**
 * The recorder starts once per session. If it stops mid-session (the captured
 * window closed), restarting would fail and cancel a session that already holds
 * minutes of audio and video; the recorder's own fatal handler stops it instead.
 */
export function recorderStoppedMidSession(
  isRecording: boolean,
  startedSessionId: string | null,
  sessionId: string,
): boolean {
  return !isRecording && startedSessionId === sessionId;
}

/** Fail closed when the selected source cannot become a real recorder. */
export async function cleanupFailedRecordingStart(
  dependencies: RecordingFailureCleanupDependencies,
): Promise<void> {
  dependencies.releaseCaptureTracks();
  await Promise.allSettled([
    dependencies.endAnnotation(),
    dependencies.cancelSession(),
  ]);
}
