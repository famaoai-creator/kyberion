import { safeRmSync } from '@agent/core/secure-io';
import {
  createScreenCaptureBridge,
  type ScreenCaptureRequest,
} from '@agent/core/virtual/screen-capture-bridge';
import { redactScreenCaptureFile } from '@agent/core/virtual/screen-frame-redaction';

export async function captureAndRedactSystemScreenshot(
  rawPath: string,
  outputPath: string,
  request: ScreenCaptureRequest
): Promise<void> {
  try {
    const result = await createScreenCaptureBridge().captureScreenshot({
      ...request,
      save_path: rawPath,
    });
    await redactScreenCaptureFile(result.save_path || rawPath, outputPath);
  } finally {
    try {
      safeRmSync(rawPath, { force: true });
    } catch {
      // Preserve the capture error if the temporary path cannot be removed.
    }
  }
}
