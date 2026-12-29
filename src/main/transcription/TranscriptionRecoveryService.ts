/**
 * TranscriptionRecoveryService
 *
 * Handles post-session transcription recovery when live transcription
 * produces no output. Tries the models of the transcription service of
 * providers.json in order (primary, then fallbacks), then local Whisper. Extracted from SessionController for separation of concerns.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapturedAudioAsset } from '../audio/AudioCapture';
import { CAPTURE_SAMPLE_RATE, extensionFromMimeType } from '../audio/audioUtils';
import { getSettingsManager } from '../settings';
import { whisperService } from './WhisperService';
import type { TranscriptEvent } from './types';
import type {
  TranscriptionFailure,
  TranscriptionProviderFailure,
  TranscriptionSource,
} from '../../shared/types';
import { LOCAL_WHISPER_PROVIDER_ID } from '../../shared/types';
import {
  PROVIDER_CONFIG_FILE_NAME,
  resolveModelEndpoint,
  serviceChain,
  type ModelRefConfig,
  type TranscriptionProviderConfig,
} from '../../shared/providerConfig';
import {
  getProviderConfigStore,
  resolveApiKeyReference,
  type ProviderConfigStore,
  type ProviderSecretStorage,
} from '../providers';
import { ProviderTranscriptionError, transcribeWithProvider } from './cloudTranscription';
export type {
  TranscriptionFailure,
  TranscriptionFailureCode,
  TranscriptionProviderFailure,
  TranscriptionSource,
} from '../../shared/types';

// =============================================================================
// Configuration
// =============================================================================

const WHISPER_RECOVERY_CHUNK_SECONDS = 30;
const WHISPER_CHUNK_ATTEMPTS = 2;
const MAX_FAILED_CHUNKS_IN_A_ROW = 3;

// =============================================================================
// Types
// =============================================================================

/**
 * Audio data needed for recovery.
 * Provided by the SessionController from its audio capture service.
 */
export interface RecoveryAudioData {
  /** Encoded audio asset (webm/ogg/mp4). Sent to the selected provider. */
  capturedAudioAsset: CapturedAudioAsset | null;
  /** Raw PCM Float32 buffer. Used by local Whisper. */
  capturedAudioBuffer: Buffer | null;
}

export interface TranscriptRecoveryResult {
  events: TranscriptEvent[];
  failure?: TranscriptionFailure;
  /** Who produced the events, when there are any. */
  source?: TranscriptionSource;
  /** Seconds of narration local Whisper could not transcribe, when it transcribed the rest. */
  skippedSeconds?: number;
  /** The selected provider failed; set even when local Whisper took over. */
  providerFailure?: TranscriptionProviderFailure;
}

export interface SelectedTranscriptionProvider {
  provider: TranscriptionProviderConfig;
  apiKey: string | null;
  language?: string;
}

export type ProviderResolution =
  | { selected: SelectedTranscriptionProvider; error?: undefined }
  | { error: TranscriptionProviderFailure; selected?: undefined };

export interface RecoveryAttempt {
  events: TranscriptEvent[];
  outcome: 'success' | 'no-speech' | 'provider-error';
  error?: string;
  skippedSeconds?: number;
}

export interface TranscriptionRecoveryDependencies {
  /**
   * The providers to try before local Whisper, in order: the transcription
   * service's models up to the first local Whisper entry.
   */
  resolveProviders(): Promise<ProviderResolution[]>;
  /** The providers listed after local Whisper, tried when Whisper finds nothing. */
  resolveProvidersAfterWhisper?(): Promise<ProviderResolution[]>;
  /** One provider, or null for local Whisper (tests and older callers). */
  resolveProvider?(): Promise<ProviderResolution | null>;
  recoverWithProvider(
    selected: SelectedTranscriptionProvider,
    audioAsset: CapturedAudioAsset,
    sessionStartSec: number,
    maxAttempts: number,
  ): Promise<RecoveryAttempt>;
  recoverWithWhisper(
    audioSamples: Float32Array,
    sessionStartSec: number,
    maxAttempts: number,
    onProgress?: (fraction: number) => void,
  ): Promise<RecoveryAttempt>;
  decodeAudio(asset: CapturedAudioAsset): Promise<Float32Array>;
  isLocalModelAvailable(): boolean;
}

// =============================================================================
// Pure Helper Functions
// =============================================================================

/**
 * Normalize a transcript timestamp to epoch seconds.
 * Relative offsets (< 1 day) are rebased to session start.
 */
export function normalizeTranscriptTimestamp(timestamp: number, sessionStartSec: number): number {
  if (timestamp < 86_400) {
    return sessionStartSec + Math.max(0, timestamp);
  }
  if (timestamp < sessionStartSec - 60) {
    return sessionStartSec + Math.max(0, timestamp);
  }
  return timestamp;
}

export interface ProviderResolverSources {
  /**
   * The models to try, in order. Without it: the provider getSelectedId names,
   * or else the transcription service of the provider file.
   */
  getChain?(): ModelRefConfig[];
  /** One provider id (local-whisper for none). */
  getSelectedId?(): string | undefined;
  /** The language setting ('auto' lets the provider detect it). */
  getLanguage(): string | undefined;
  store: Pick<ProviderConfigStore, 'getState'>;
  secrets: ProviderSecretStorage;
  env?: NodeJS.ProcessEnv;
}

function chainOf(sources: ProviderResolverSources): ModelRefConfig[] {
  if (sources.getChain) return sources.getChain();
  if (sources.getSelectedId) {
    const id = sources.getSelectedId();
    return [{ provider: id || LOCAL_WHISPER_PROVIDER_ID }];
  }
  return serviceChain(sources.store.getState().config, 'transcription');
}

async function resolveOne(
  ref: ModelRefConfig,
  sources: ProviderResolverSources,
): Promise<ProviderResolution> {
  const state = sources.store.getState();
  let provider: TranscriptionProviderConfig | null;
  try {
    provider = resolveModelEndpoint(state.config, 'transcription', ref);
  } catch {
    provider = null;
  }
  if (!provider) {
    const known = state.config.providers.find((entry) => entry.id === ref.provider);
    return {
      error: {
        providerId: ref.provider,
        providerName: known?.name ?? ref.provider,
        message: known
          ? `the model ${ref.model ? `"${ref.model}" ` : ''}is not a transcription model of this provider in ${PROVIDER_CONFIG_FILE_NAME}`
          : `the provider "${ref.provider}" is not in ${PROVIDER_CONFIG_FILE_NAME}`,
      },
    };
  }

  let apiKey: string | null = null;
  if (provider.apiKey) {
    try {
      apiKey = await resolveApiKeyReference(provider.apiKey, sources.secrets, sources.env);
    } catch (error) {
      console.warn('[TranscriptionRecovery] Failed to read the provider API key:', error);
    }
    if (!apiKey) {
      const where = 'env' in provider.apiKey
        ? `the environment variable ${provider.apiKey.env} is empty`
        : `no key is saved under "${provider.apiKey.keychain}"`;
      return {
        error: { providerId: provider.id, providerName: provider.name, message: `no API key: ${where}` },
      };
    }
  }

  const language = sources.getLanguage();
  return {
    selected: {
      provider,
      apiKey,
      language: language && language !== 'auto' ? language : undefined,
    },
  };
}

/**
 * The providers to try, in order, with their API keys: the models of the
 * chain up to the first local Whisper entry. Local Whisper itself is always
 * the last resort and is not listed.
 */
export async function resolveTranscriptionProviders(
  sources: ProviderResolverSources,
): Promise<ProviderResolution[]> {
  const resolutions: ProviderResolution[] = [];
  for (const ref of chainOf(sources)) {
    if (ref.provider === LOCAL_WHISPER_PROVIDER_ID) break;
    resolutions.push(await resolveOne(ref, sources));
  }
  return resolutions;
}

/**
 * The providers listed after local Whisper in the chain: tried, in order,
 * when local Whisper cannot transcribe the session.
 */
export async function resolveTranscriptionProvidersAfterWhisper(
  sources: ProviderResolverSources,
): Promise<ProviderResolution[]> {
  const chain = chainOf(sources);
  const whisperAt = chain.findIndex((ref) => ref.provider === LOCAL_WHISPER_PROVIDER_ID);
  if (whisperAt === -1) return [];
  const after = chain.slice(whisperAt + 1).filter((ref) => ref.provider !== LOCAL_WHISPER_PROVIDER_ID);
  const resolutions: ProviderResolution[] = [];
  for (const ref of after) resolutions.push(await resolveOne(ref, sources));
  return resolutions;
}

/**
 * The first provider to try, with its API key. Returns null when local
 * Whisper comes first.
 */
export async function resolveTranscriptionProvider(
  sources: ProviderResolverSources,
): Promise<ProviderResolution | null> {
  const [first] = await resolveTranscriptionProviders({
    ...sources,
    getChain: () => chainOf(sources).slice(0, 1),
  });
  return first ?? null;
}

function selectedSources(): ProviderResolverSources {
  const settings = getSettingsManager();
  return {
    getLanguage: () => settings.get('language'),
    store: getProviderConfigStore(),
    secrets: settings,
  };
}

/** The transcription service of this app's provider file. */
function resolveSelectedProviders(): Promise<ProviderResolution[]> {
  return resolveTranscriptionProviders(selectedSources());
}

function resolveSelectedProvidersAfterWhisper(): Promise<ProviderResolution[]> {
  return resolveTranscriptionProvidersAfterWhisper(selectedSources());
}

// =============================================================================
// Recovery Strategies
// =============================================================================

/**
 * Recover transcript through the selected provider from an encoded audio asset.
 */
async function recoverWithProvider(
  selected: SelectedTranscriptionProvider,
  audioAsset: CapturedAudioAsset,
  sessionStartSec: number,
  maxAttempts: number,
): Promise<RecoveryAttempt> {
  const { provider } = selected;
  let lastError = 'request failed';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const segments = await transcribeWithProvider(provider, selected.apiKey, {
        buffer: audioAsset.buffer,
        mimeType: audioAsset.mimeType,
        fileName: `session-audio${extensionFromMimeType(audioAsset.mimeType)}`,
        durationMs: audioAsset.durationMs,
      }, { language: selected.language });

      const events: TranscriptEvent[] = segments.map((segment) => ({
        text: segment.text,
        isFinal: true,
        confidence: 0.9,
        timestamp: normalizeTranscriptTimestamp(sessionStartSec + segment.start, sessionStartSec),
        tier: 'whisper',
      }));

      if (events.length === 0) {
        console.warn(
          `[TranscriptionRecovery] ${provider.name} detected no speech (attempt ${attempt}/${maxAttempts}).`,
        );
        return { events: [], outcome: 'no-speech' };
      }

      console.log(
        `[TranscriptionRecovery] Recovered ${events.length} segments via ${provider.name} (attempt ${attempt}/${maxAttempts}).`,
      );
      return { events, outcome: 'success' };
    } catch (error) {
      const retryable = error instanceof ProviderTranscriptionError ? error.retryable : true;
      lastError = error instanceof Error ? error.message : String(error);
      console.warn(
        `[TranscriptionRecovery] ${provider.name} attempt ${attempt}/${maxAttempts} failed: ${lastError}`,
      );
      if (!retryable) break;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }
  }

  return { events: [], outcome: 'provider-error', error: lastError };
}

/**
 * Recover transcript via local Whisper from raw PCM audio samples. A chunk that
 * keeps failing is skipped: the others are not transcribed again for it.
 */
export async function recoverWithWhisper(
  audioSamples: Float32Array,
  sessionStartSec: number,
  maxAttempts: number,
  onProgress?: (fraction: number) => void,
): Promise<RecoveryAttempt> {
  const chunkSamples = CAPTURE_SAMPLE_RATE * WHISPER_RECOVERY_CHUNK_SECONDS;
  const events: TranscriptEvent[] = [];
  let lastError = 'local model failed after retries';
  let skippedSeconds = 0;
  let failedInARow = 0;

  for (let offset = 0; offset < audioSamples.length; offset += chunkSamples) {
    const chunk = audioSamples.subarray(offset, Math.min(audioSamples.length, offset + chunkSamples));
    const chunkSeconds = chunk.length / CAPTURE_SAMPLE_RATE;

    // The model does not work at all: don't make the user wait for every other chunk.
    if (failedInARow === MAX_FAILED_CHUNKS_IN_A_ROW) {
      skippedSeconds += chunkSeconds;
      continue;
    }

    let transcribed = false;
    for (let attempt = 1; attempt <= maxAttempts && !transcribed; attempt++) {
      try {
        const segments = await whisperService.transcribeSamples(
          chunk,
          sessionStartSec + offset / CAPTURE_SAMPLE_RATE,
        );
        events.push(...segments
          .filter((segment) => segment.text.trim().length > 0)
          .map((segment) => ({
            text: segment.text,
            isFinal: true as const,
            confidence: segment.confidence,
            timestamp: normalizeTranscriptTimestamp(segment.startTime, sessionStartSec),
            tier: 'whisper' as const,
          })));
        transcribed = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        lastError = message.trim().slice(0, 180) || lastError;
        console.warn(
          `[TranscriptionRecovery] Whisper chunk at ${Math.round(offset / CAPTURE_SAMPLE_RATE)}s failed `
          + `(attempt ${attempt}/${maxAttempts}): ${message}`,
        );
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
      }
    }

    failedInARow = transcribed ? 0 : failedInARow + 1;
    if (!transcribed) skippedSeconds += chunkSeconds;
    onProgress?.(Math.min(1, (offset + chunk.length) / audioSamples.length));
    // Yield between chunks to keep the app responsive during longer sessions.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  if (events.length === 0) {
    return skippedSeconds > 0
      ? { events, outcome: 'provider-error', error: lastError }
      : { events, outcome: 'no-speech' };
  }
  console.log(
    `[TranscriptionRecovery] Recovered ${events.length} segments via Whisper`
    + `${skippedSeconds > 0 ? `, ${Math.round(skippedSeconds)}s skipped` : ''}.`,
  );
  return { events, outcome: 'success', ...(skippedSeconds > 0 ? { skippedSeconds } : {}) };
}

/** Raw samples of an encoded recording, when the raw capture is missing. */
async function decodeAudio(asset: CapturedAudioAsset): Promise<Float32Array> {
  const directory = await mkdtemp(join(tmpdir(), 'markuprx-decode-'));
  try {
    const path = join(directory, `audio${extensionFromMimeType(asset.mimeType)}`);
    await writeFile(path, asset.buffer);
    return await whisperService.loadAudioAsSamples(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// =============================================================================
// Main Recovery Orchestrator
// =============================================================================

/**
 * Run post-session transcription recovery.
 *
 * Attempts the selected provider first, then falls back to local Whisper.
 * Returns recovered transcript events, or an empty array if all strategies fail.
 *
 * @param sessionStartSec - Session start time in epoch seconds
 * @param audioData - Audio data from the capture service
 * @param onProgress - Share of the audio local Whisper has gone through
 * @returns Recovered transcript events (may be empty)
 */
export async function recoverTranscript(
  sessionStartSec: number,
  audioData: RecoveryAudioData,
  dependencyOverrides: Partial<TranscriptionRecoveryDependencies> = {},
  onProgress?: (fraction: number) => void,
): Promise<TranscriptRecoveryResult> {
  const legacyResolve = dependencyOverrides.resolveProvider;
  const dependencies: TranscriptionRecoveryDependencies = {
    resolveProviders: legacyResolve
      ? async () => {
          const resolution = await legacyResolve();
          return resolution ? [resolution] : [];
        }
      : resolveSelectedProviders,
    resolveProvidersAfterWhisper: legacyResolve ? async () => [] : resolveSelectedProvidersAfterWhisper,
    recoverWithProvider,
    recoverWithWhisper,
    decodeAudio,
    isLocalModelAvailable: () => whisperService.isModelAvailable(),
    ...dependencyOverrides,
  };
  const hasEncodedAudio = Boolean(
    audioData.capturedAudioAsset && audioData.capturedAudioAsset.buffer.byteLength > 0
  );
  const hasPcmAudio = Boolean(
    audioData.capturedAudioBuffer && audioData.capturedAudioBuffer.byteLength > 0
  );

  if (!hasEncodedAudio && !hasPcmAudio) {
    return {
      events: [],
      failure: {
        code: 'audio-unavailable',
        message: 'No recorded narration audio was available for transcription.',
      },
    };
  }

  let providerAttempt: RecoveryAttempt | undefined;
  let providerFailure: TranscriptionProviderFailure | undefined;
  let localAttempt: RecoveryAttempt | undefined;

  let resolutions: ProviderResolution[] = [];
  try {
    resolutions = await dependencies.resolveProviders();
  } catch (error) {
    console.warn('[TranscriptionRecovery] Could not read the transcription service:', error);
  }

  // The failure kept is the first one: the primary's, when it failed.
  const noteFailure = (failure: TranscriptionProviderFailure): void => {
    if (!providerFailure) providerFailure = failure;
    console.warn(`[TranscriptionRecovery] ${failure.providerName} failed (${failure.message}).`);
  };

  const tryProviders = async (list: ProviderResolution[]): Promise<TranscriptRecoveryResult | undefined> => {
    for (const resolution of list) {
      if (resolution.error) {
        noteFailure(resolution.error);
        continue;
      }
      const { provider } = resolution.selected;
      if (!hasEncodedAudio || !audioData.capturedAudioAsset) {
        noteFailure({
          providerId: provider.id,
          providerName: provider.name,
          message: 'the captured audio format cannot be sent to a provider',
        });
        return undefined;
      }
      providerAttempt = await dependencies.recoverWithProvider(
        resolution.selected,
        audioData.capturedAudioAsset,
        sessionStartSec,
        2,
      );
      if (providerAttempt.events.length > 0) {
        const result: TranscriptRecoveryResult = {
          events: providerAttempt.events,
          source: { kind: 'provider', providerId: provider.id, providerName: provider.name },
        };
        return providerFailure ? { ...result, providerFailure } : result;
      }
      if (providerAttempt.outcome === 'no-speech') return undefined;
      noteFailure({
        providerId: provider.id,
        providerName: provider.name,
        message: providerAttempt.error || 'request failed',
      });
    }
    return undefined;
  };

  const fromProviders = await tryProviders(resolutions);
  if (fromProviders) return fromProviders;
  if (providerFailure) {
    console.warn(
      `[TranscriptionRecovery] ${providerFailure.providerName} failed (${providerFailure.message}); trying local Whisper.`,
    );
  }
  const withProviderFailure = <T extends TranscriptRecoveryResult>(result: T): T =>
    providerFailure ? { ...result, providerFailure } : result;

  // Fall back to local Whisper
  const localModelAvailable = dependencies.isLocalModelAvailable();
  if (localModelAvailable) {
    try {
      const pcm = audioData.capturedAudioBuffer;
      const audioSamples = pcm && hasPcmAudio
        ? new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4))
        : await dependencies.decodeAudio(audioData.capturedAudioAsset!);
      localAttempt = await dependencies.recoverWithWhisper(
        audioSamples,
        sessionStartSec,
        WHISPER_CHUNK_ATTEMPTS,
        onProgress,
      );
    } catch (error) {
      localAttempt = {
        events: [],
        outcome: 'provider-error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (localAttempt.events.length > 0) {
      return withProviderFailure({
        events: localAttempt.events,
        source: { kind: 'local-whisper' },
        ...(localAttempt.skippedSeconds ? { skippedSeconds: localAttempt.skippedSeconds } : {}),
      });
    }
  }

  // Providers listed after local Whisper, when it found nothing.
  if (localAttempt?.outcome !== 'no-speech' && providerAttempt?.outcome !== 'no-speech') {
    let after: ProviderResolution[] = [];
    try {
      after = await (dependencies.resolveProvidersAfterWhisper?.() ?? Promise.resolve([]));
    } catch (error) {
      console.warn('[TranscriptionRecovery] Could not read the transcription fallbacks:', error);
    }
    const fromFallbacks = await tryProviders(after);
    if (fromFallbacks) return fromFallbacks;
  }

  if (localAttempt?.outcome === 'no-speech' || providerAttempt?.outcome === 'no-speech') {
    return withProviderFailure({
      events: [],
      failure: {
        code: 'no-speech',
        message: 'No speech was detected in the recorded narration.',
      },
    });
  }

  if (providerFailure) {
    return withProviderFailure({
      events: [],
      failure: {
        code: 'provider-failed',
        message: `${providerFailure.providerName} transcription failed: ${providerFailure.message}`
          + (localAttempt?.outcome === 'provider-error'
            ? `. Local Whisper also failed: ${localAttempt.error || 'local model failed'}`
            : localModelAvailable ? '' : '. No local Whisper model is downloaded to fall back on'),
      },
    });
  }

  if (localAttempt?.outcome === 'provider-error') {
    return {
      events: [],
      failure: {
        code: 'whisper-failed',
        message: `Local Whisper transcription failed: ${localAttempt.error || 'local model failed'}`,
      },
    };
  }

  return {
    events: [],
    failure: {
      code: 'not-configured',
      message: 'Download a local Whisper model or choose a transcription provider, then record again.',
    },
  };
}
