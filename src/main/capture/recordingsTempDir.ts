import { app } from 'electron';
import { join } from 'path';

/**
 * Where a running session's video (`<id>.webm`) and audio (`<id>-audio.webm`) are written;
 * crash recovery reads them back from here.
 */
export function recordingsTempDir(): string {
  return join(app.getPath('temp'), 'markuprx-recordings');
}
