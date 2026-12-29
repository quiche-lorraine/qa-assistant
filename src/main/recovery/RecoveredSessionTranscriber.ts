import { readFile } from 'node:fs/promises';
import type { RetranscriptionResult } from '../../shared/types';
import { retranscribeSession } from '../output/SessionRetranscriber';
import { recoverTranscript } from '../transcription/TranscriptionRecoveryService';
import { whisperService } from '../transcription/WhisperService';

/** Transcribes a recovered session with the engine a normal stop would have used. */
export async function transcribeRecoveredSession(
  sessionDir: string,
  outputRoot: string,
): Promise<RetranscriptionResult> {
  return retranscribeSession(sessionDir, {
    outputRoot,
    transcribe: async (audio) => {
      const samples = whisperService.isModelAvailable()
        ? await whisperService.loadAudioAsSamples(audio.path).catch((error: unknown) => {
            console.warn('[Recovery] Local Whisper cannot read the recovered audio:', error);
            return null;
          })
        : null;
      const recovery = await recoverTranscript(0, {
        capturedAudioAsset: {
          buffer: await readFile(audio.path),
          mimeType: audio.mimeType,
          durationMs: audio.durationMs,
        },
        capturedAudioBuffer: samples && Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
      });
      if (recovery.events.length === 0) {
        throw new Error(recovery.failure?.message ?? 'no speech was detected');
      }
      return {
        engine: recovery.source?.kind === 'provider' ? recovery.source.providerName : 'Local Whisper',
        segments: recovery.events.map((event) => ({ text: event.text, startSec: event.timestamp })),
      };
    },
  }).catch((error: unknown) => ({
    success: false,
    error: error instanceof Error ? error.message : String(error),
  }));
}
