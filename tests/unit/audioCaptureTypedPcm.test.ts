import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import {
  AUDIO_IPC_CHANNELS,
  AudioCaptureServiceImpl,
} from '../../src/main/audio/AudioCapture';

describe('AudioCapture typed PCM IPC', () => {
  let service: AudioCaptureServiceImpl;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(ipcMain, { removeListener: vi.fn() });
    service = new AudioCaptureServiceImpl();
    service.setMainWindow({
      webContents: { send: vi.fn() },
    } as never);
  });

  afterEach(async () => {
    if (service.isCapturing()) {
      const stopPromise = service.stop();
      const stoppedHandler = vi.mocked(ipcMain.on).mock.calls
        .filter(([channel]) => channel === AUDIO_IPC_CHANNELS.CAPTURE_STOPPED)
        .at(-1)?.[1];
      stoppedHandler?.({} as never);
      await stopPromise;
    }
    service.clearCapturedAudio();
  });

  async function start(recoveryBasePath?: string): Promise<void> {
    const startPromise = service.start(recoveryBasePath);
    await vi.waitFor(() => {
      expect(
        vi.mocked(ipcMain.once).mock.calls.some(
          ([channel]) => channel === AUDIO_IPC_CHANNELS.CAPTURE_STARTED,
        ),
      ).toBe(true);
    });
    const startedHandler = vi.mocked(ipcMain.once).mock.calls
      .find(([channel]) => channel === AUDIO_IPC_CHANNELS.CAPTURE_STARTED)?.[1];
    startedHandler?.({} as never);
    await startPromise;
  }

  it('buffers Float32Array samples delivered through Electron IPC', async () => {
    await start();

    const chunkHandler = vi.mocked(ipcMain.on).mock.calls
      .filter(([channel]) => channel === AUDIO_IPC_CHANNELS.AUDIO_CHUNK)
      .at(-1)?.[1];
    const backingSamples = new Float32Array([9, 0.25, -0.5, 0.75, 9]);
    chunkHandler?.({} as never, {
      samples: backingSamples.subarray(1, 4),
      timestamp: 42,
      duration: 0.1875,
    });

    const captured = service.getCapturedAudioBuffer();
    expect(captured).not.toBeNull();
    expect(Array.from(new Float32Array(
      captured!.buffer,
      captured!.byteOffset,
      captured!.byteLength / Float32Array.BYTES_PER_ELEMENT,
    ))).toEqual([0.25, -0.5, 0.75]);
  });

  it('keeps a copy of the audio on disk while capturing, until the session is saved', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'markuprx-audio-recovery-'));
    try {
      await start(join(dir, 'abc-audio'));
      const chunkHandler = vi.mocked(ipcMain.on).mock.calls
        .filter(([channel]) => channel === AUDIO_IPC_CHANNELS.AUDIO_CHUNK)
        .at(-1)?.[1];
      for (const value of [0.25, 0.5]) {
        chunkHandler?.({} as never, { samples: new Float32Array([value]), timestamp: 1, duration: 1 });
        await service.flushRecoveryFile();
      }
      const saved = await readFile(join(dir, 'abc-audio.pcm'));
      expect([saved.readFloatLE(0), saved.readFloatLE(4)]).toEqual([0.25, 0.5]);

      service.clearCapturedAudio();
      await vi.waitFor(async () => expect(await readdir(dir)).toEqual([]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
