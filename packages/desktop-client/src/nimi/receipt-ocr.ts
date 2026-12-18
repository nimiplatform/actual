import type { NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell';
import type {
  NimiDocumentOcr,
  NimiLocalAppArtifactUploadMime,
  NimiLocalAppScenarioJob,
} from '@nimiplatform/sdk/app';

import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NIMI_SLOT_OCR,
  nimiActiveTasks,
} from './runtime';

export type ReceiptImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif';

const SUPPORTED_IMAGE_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const MAX_RECEIPT_IMAGE_BYTES = 16 * 1024 * 1024;

export interface ReceiptOcrProgress {
  readonly status: NimiLocalAppScenarioJob['status'];
  readonly progressPercent: number;
}

export interface ReceiptOcrOutput {
  readonly text: string;
  readonly wordCount: number;
  readonly artifactId: string;
}

export type ReceiptOcrResult =
  | { readonly ok: true; readonly output: ReceiptOcrOutput }
  | { readonly ok: false; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly error: Error };

export function normalizeReceiptImageMime(
  mimeType: string,
): ReceiptImageMime | null {
  const lower = mimeType.trim().toLowerCase();
  if (lower === 'image/jpg') {
    return 'image/jpeg';
  }
  if (SUPPORTED_IMAGE_MIMES.has(lower)) {
    return lower as ReceiptImageMime;
  }
  return null;
}

/**
 * Reconstructs readable multi-line receipt text from a `NimiDocumentOcr`
 * word-box list sorted by `(blockIndex, lineIndex, box.x1)`.
 */
export function reconstructOcrText(ocr: NimiDocumentOcr): string {
  if (!ocr.words || ocr.words.length === 0) {
    return '';
  }

  const sorted = [...ocr.words].sort((a, b) => {
    if (a.blockIndex !== b.blockIndex) {
      return a.blockIndex - b.blockIndex;
    }
    if (a.lineIndex !== b.lineIndex) {
      return a.lineIndex - b.lineIndex;
    }
    return a.box.x1 - b.box.x1;
  });

  const lines: string[] = [];
  let currentKey = '';
  let currentLineWords: string[] = [];

  for (const word of sorted) {
    const token = word.text.trim();
    if (!token) {
      continue;
    }
    const key = `${word.blockIndex}:${word.lineIndex}`;
    if (currentKey !== '' && key !== currentKey) {
      if (currentLineWords.length > 0) {
        lines.push(currentLineWords.join(' '));
      }
      currentLineWords = [];
    }
    currentKey = key;
    currentLineWords.push(token);
  }

  if (currentLineWords.length > 0) {
    lines.push(currentLineWords.join(' '));
  }

  return lines.join('\n').trim();
}

function createSubmissionId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return `actual-ocr-${crypto.randomUUID()}`;
  }
  return `actual-ocr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Runs optional Nimi Runtime `document.ocr` (`slot_id: "ocr"`) on a local
 * receipt image so the user can review the extracted text and parse it into a
 * draft transaction.
 */
export async function runReceiptOcr(options: {
  readonly imageBytes: Uint8Array;
  readonly mimeType: string;
  readonly languages?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ReceiptOcrProgress) => void;
}): Promise<ReceiptOcrResult> {
  const mimeType = normalizeReceiptImageMime(options.mimeType);
  if (!mimeType) {
    return {
      ok: false,
      error: new Error(
        'Unsupported receipt image format. Please choose a PNG, JPEG, WEBP, or GIF image.',
      ),
    };
  }
  if (options.imageBytes.byteLength === 0) {
    return {
      ok: false,
      error: new Error('The selected receipt image is empty.'),
    };
  }
  if (options.imageBytes.byteLength > MAX_RECEIPT_IMAGE_BYTES) {
    return {
      ok: false,
      error: new Error('Receipt image exceeds the 16 MiB size limit.'),
    };
  }

  const guard = await guardNimiRuntime({
    feature: 'Receipt Scanner (OCR)',
    action: 'ai',
    slotId: NIMI_SLOT_OCR,
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: guard };
    }
    return {
      ok: false,
      error: new Error('Nimi Runtime unavailable.'),
    };
  }

  const scope = guard.scope;
  if (options.signal?.aborted || scope.signal.aborted) {
    return { ok: false, cancelled: true };
  }

  let cancelled = false;
  let activeJobId: string | null = null;
  let cancelSubscription: (() => Promise<void>) | null = null;
  const uploadController = new AbortController();

  const triggerCancel = () => {
    cancelled = true;
    uploadController.abort('cancelled');
    void cancelSubscription?.().catch(() => undefined);
    if (activeJobId) {
      const jobToCancel = activeJobId;
      activeJobId = null;
      void scope.client.ai.scenarioJobs
        .cancel(jobToCancel, 'cancelled_by_user')
        .catch(() => undefined);
    }
  };

  const unregisterTask = nimiActiveTasks.register(triggerCancel);
  options.signal?.addEventListener('abort', triggerCancel, { once: true });
  scope.signal.addEventListener('abort', triggerCancel, { once: true });

  try {
    const uploaded = await scope.client.ai.artifacts.uploadStream({
      body: options.imageBytes,
      mimeType: mimeType as Exclude<NimiLocalAppArtifactUploadMime, 'text/vnd.abc'>,
      signal: uploadController.signal,
    });

    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true };
    }

    const submitted = await scope.client.ai.scenarioJobs.submit(
      {
        type: 'document-ocr',
        imageArtifactId: uploaded.artifactId,
        languages:
          options.languages && options.languages.length > 0
            ? [...options.languages]
            : ['en', 'zh'],
      },
      {
        clientSubmissionId: createSubmissionId(),
        selection: { slotId: NIMI_SLOT_OCR },
      },
    );

    let job = submitted.job;
    activeJobId = job.jobId;
    options.onProgress?.({
      status: job.status,
      progressPercent: job.progressPercent,
    });

    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      triggerCancel();
      return { ok: false, cancelled: true };
    }

    if (
      job.status !== 'completed' &&
      job.status !== 'failed' &&
      job.status !== 'canceled' &&
      job.status !== 'timeout'
    ) {
      const subscription = await scope.client.ai.scenarioJobs.subscribe(
        job.jobId,
      );
      cancelSubscription = () => subscription.cancel();

      for await (const event of subscription) {
        if (cancelled || options.signal?.aborted || scope.signal.aborted) {
          triggerCancel();
          return { ok: false, cancelled: true };
        }
        job = event.job;
        options.onProgress?.({
          status: job.status,
          progressPercent: job.progressPercent,
        });
        if (
          event.eventType === 'completed' ||
          event.eventType === 'failed' ||
          event.eventType === 'canceled' ||
          event.eventType === 'timeout'
        ) {
          break;
        }
      }
    }

    activeJobId = null;

    if (cancelled || job.status === 'canceled') {
      return { ok: false, cancelled: true };
    }

    if (job.status !== 'completed') {
      const detail =
        job.reasonDetail || job.reasonCode || `status=${job.status}`;
      return {
        ok: false,
        error: new Error(`Receipt OCR failed (${detail}).`),
      };
    }

    const fetched = await scope.client.ai.scenarioJobs.get(job.jobId);
    const ocrData = fetched.documentOcr;
    if (!ocrData) {
      return {
        ok: false,
        error: new Error('Receipt OCR completed without recognized text data.'),
      };
    }

    const text = reconstructOcrText(ocrData);
    if (!text) {
      return {
        ok: false,
        error: new Error('No readable text was detected in the receipt image.'),
      };
    }

    return {
      ok: true,
      output: {
        text,
        wordCount: ocrData.words.length,
        artifactId: uploaded.artifactId,
      },
    };
  } catch (error) {
    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true };
    }
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    unregisterTask();
    options.signal?.removeEventListener('abort', triggerCancel);
    scope.signal.removeEventListener('abort', triggerCancel);
  }
}
