import type {
  NimiAppScope,
  NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import {
  isNimiStorageNotFoundError,
  type NimiLocalAppAssetRecord,
  type NimiLocalAppAssetsClient,
} from '@nimiplatform/sdk/app';
import type { JsonValue } from '@nimiplatform/sdk/types';

import {
  getActiveNimiShell,
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  resolveActiveNimiViewKey,
} from './runtime';

export const NIMI_BACKUPS_INDEX_PATH = 'actual/v1/backups-index.json';
export const NIMI_BACKUPS_ASSET_PREFIX = 'actual/v1/backups/';
const ASSET_CHUNK_BYTES = 512 * 1024;
const MAX_RETAINED_BACKUPS = 25;

export interface NimiBudgetBackupMeta {
  readonly id: string;
  readonly budgetId: string;
  readonly budgetName: string;
  readonly assetPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NimiBackupsIndex {
  readonly format: 'nimi.actual.backups/v1';
  readonly updatedAt: string;
  readonly backups: readonly NimiBudgetBackupMeta[];
}

export type NimiBackupActionResult<T> =
  | {
      readonly ok: true;
      readonly data: T;
      readonly viewKey?: string;
      readonly scopeSignal?: AbortSignal;
    }
  | { readonly ok: false; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly ok: false; readonly error: Error };

type RuntimeStorageSurface = {
  readonly readJson: NimiAppScope['client']['storage']['readJson'];
  readonly writeJson: NimiAppScope['client']['storage']['writeJson'];
  readonly assets: Pick<NimiLocalAppAssetsClient, 'write' | 'read' | 'remove'>;
};

/**
 * Computes canonical `sha256:<64 lowercase hex>` matching `@nimiplatform/sdk`
 * asset integrity records.
 */
export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const hex = [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

function createBackupId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  return `bkp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (
        let offset = 0;
        offset < bytes.byteLength;
        offset += ASSET_CHUNK_BYTES
      ) {
        yield bytes.subarray(
          offset,
          Math.min(bytes.byteLength, offset + ASSET_CHUNK_BYTES),
        );
      }
    },
  };
}

async function readAssetBytes(
  assets: Pick<NimiLocalAppAssetsClient, 'read'>,
  relativePath: string,
): Promise<{ asset: NimiLocalAppAssetRecord; bytes: Uint8Array }> {
  const result = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of result.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { asset: result.asset, bytes: merged };
}

export function parseBackupsIndex(value: unknown): NimiBudgetBackupMeta[] {
  if (!value || typeof value !== 'object') {
    return [];
  }
  const doc = value as Partial<NimiBackupsIndex>;
  if (
    doc.format !== 'nimi.actual.backups/v1' ||
    !Array.isArray(doc.backups)
  ) {
    return [];
  }
  const valid: NimiBudgetBackupMeta[] = [];
  for (const entry of doc.backups) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof entry.id === 'string' &&
      typeof entry.budgetName === 'string' &&
      typeof entry.assetPath === 'string' &&
      entry.assetPath.startsWith(NIMI_BACKUPS_ASSET_PREFIX) &&
      typeof entry.sha256 === 'string' &&
      entry.sha256.startsWith('sha256:')
    ) {
      valid.push({
        id: entry.id,
        budgetId: typeof entry.budgetId === 'string' ? entry.budgetId : '',
        budgetName: entry.budgetName,
        assetPath: entry.assetPath,
        sizeBytes: typeof entry.sizeBytes === 'number' ? entry.sizeBytes : 0,
        sha256: entry.sha256,
        note: typeof entry.note === 'string' ? entry.note : '',
        createdAt:
          typeof entry.createdAt === 'string'
            ? entry.createdAt
            : new Date(0).toISOString(),
        updatedAt:
          typeof entry.updatedAt === 'string'
            ? entry.updatedAt
            : new Date(0).toISOString(),
      });
    }
  }
  return valid.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function readIndexFromStorage(
  storage: RuntimeStorageSurface,
): Promise<NimiBudgetBackupMeta[]> {
  try {
    const doc = await storage.readJson(NIMI_BACKUPS_INDEX_PATH);
    return parseBackupsIndex(doc.value);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      return [];
    }
    throw error;
  }
}

async function writeIndexToStorage(
  storage: RuntimeStorageSurface,
  backups: readonly NimiBudgetBackupMeta[],
  now: string,
): Promise<void> {
  const payload: NimiBackupsIndex = {
    format: 'nimi.actual.backups/v1',
    updatedAt: now,
    backups: [...backups]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_RETAINED_BACKUPS),
  };
  await storage.writeJson(
    NIMI_BACKUPS_INDEX_PATH,
    payload as unknown as JsonValue,
  );
}

/**
 * Passively reads the saved Nimi PC backup index using an already-connected
 * scope. Never triggers Nimi Center or login prompts.
 */
export async function listNimiBackupsPassive(
  scope: NimiAppScope,
): Promise<NimiBudgetBackupMeta[]> {
  if (scope.signal.aborted) {
    return [];
  }
  return readIndexFromStorage(scope.client.storage);
}

/**
 * Explicitly refreshes the saved Nimi PC backup index on demand.
 */
export async function listNimiBackupsOnDemand(): Promise<
  NimiBackupActionResult<NimiBudgetBackupMeta[]>
> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Budget Backups',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: guard };
    }
    return { ok: false, error: new Error('Nimi PC storage unavailable.') };
  }
  if (guard.scope.signal.aborted) {
    return {
      ok: false,
      error: new Error('Nimi session changed before the backup list loaded.'),
    };
  }
  const resolvedViewKey =
    resolveActiveNimiViewKey(guard.scope, getActiveNimiShell()) ?? undefined;
  try {
    const backups = await readIndexFromStorage(guard.scope.client.storage);
    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error('Nimi session changed before the backup list loaded.'),
      };
    }
    return {
      ok: true,
      data: backups,
      viewKey: resolvedViewKey,
      scopeSignal: guard.scope.signal,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Explicitly saves an Actual `.zip` budget archive to Nimi PC Runtime managed
 * asset storage (`assets`) with SHA-256 verification and lightweight JSON index.
 */
export async function saveBudgetBackupToNimiPC(input: {
  readonly budgetId: string;
  readonly budgetName: string;
  readonly zipBytes: Uint8Array;
  readonly note?: string;
}): Promise<
  NimiBackupActionResult<{
    readonly saved: NimiBudgetBackupMeta;
    readonly backups: readonly NimiBudgetBackupMeta[];
  }>
> {
  if (input.zipBytes.byteLength === 0) {
    return {
      ok: false,
      error: new Error('Exported budget archive is empty.'),
    };
  }

  const guard = await guardNimiRuntime({
    feature: 'Save Budget Backup to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: guard };
    }
    return { ok: false, error: new Error('Nimi PC storage unavailable.') };
  }

  const storage = guard.scope.client.storage;
  if (guard.scope.signal.aborted) {
    return {
      ok: false,
      error: new Error('Nimi session changed before the backup could be saved.'),
    };
  }
  const resolvedViewKey =
    resolveActiveNimiViewKey(guard.scope, getActiveNimiShell()) ?? undefined;
  const now = new Date().toISOString();
  const cleanName = input.budgetName.trim() || 'Actual Budget';
  const cleanNote = (input.note ?? '').trim();

  try {
    const computedSha256 = await computePrefixedSha256(input.zipBytes);
    const id = createBackupId();
    const stamp = now.replace(/[^0-9]/g, '').slice(0, 14);
    const shortHash = computedSha256.slice('sha256:'.length, 'sha256:'.length + 10);
    const assetPath = `${NIMI_BACKUPS_ASSET_PREFIX}${stamp}-${id}-${shortHash}.zip`;

    const record = await storage.assets.write({
      relativePath: assetPath,
      body:
        input.zipBytes.byteLength > ASSET_CHUNK_BYTES
          ? asChunkedStream(input.zipBytes)
          : input.zipBytes,
      mediaType: 'application/zip',
      overwrite: true,
    });

    if (
      record.sha256 !== computedSha256 ||
      record.sizeBytes !== input.zipBytes.byteLength
    ) {
      throw new Error(
        `Nimi PC backup integrity verification failed: expected ${computedSha256} (${input.zipBytes.byteLength} B), got ${record.sha256} (${record.sizeBytes} B).`,
      );
    }

    const existingList = await readIndexFromStorage(storage);
    const saved: NimiBudgetBackupMeta = {
      id,
      budgetId: input.budgetId,
      budgetName: cleanName,
      assetPath,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      note: cleanNote,
      createdAt: now,
      updatedAt: now,
    };

    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error(
          'Nimi session changed before the backup could be confirmed.',
        ),
      };
    }

    const nextBackups = [saved, ...existingList];
    await writeIndexToStorage(storage, nextBackups, now);

    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error(
          'Nimi session changed before the backup could be confirmed.',
        ),
      };
    }

    return {
      ok: true,
      data: {
        saved,
        backups: nextBackups.slice(0, MAX_RETAINED_BACKUPS),
      },
      viewKey: resolvedViewKey,
      scopeSignal: guard.scope.signal,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Downloads a saved `.zip` budget archive from Nimi PC managed storage and
 * verifies its SHA-256 digest (fail closed on mismatch) before returning bytes.
 */
export async function downloadBudgetBackupFromNimiPC(
  meta: NimiBudgetBackupMeta,
): Promise<
  NimiBackupActionResult<{
    readonly meta: NimiBudgetBackupMeta;
    readonly zipBytes: Uint8Array;
  }>
> {
  const guard = await guardNimiRuntime({
    feature: 'Restore Budget Backup from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: guard };
    }
    return { ok: false, error: new Error('Nimi PC storage unavailable.') };
  }

  if (guard.scope.signal.aborted) {
    return {
      ok: false,
      error: new Error(
        'Nimi session changed before the backup could be downloaded.',
      ),
    };
  }
  const resolvedViewKey =
    resolveActiveNimiViewKey(guard.scope, getActiveNimiShell()) ?? undefined;

  try {
    const { bytes } = await readAssetBytes(
      guard.scope.client.storage.assets,
      meta.assetPath,
    );
    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error(
          'Nimi session changed before the backup download completed.',
        ),
      };
    }
    const actualSha256 = await computePrefixedSha256(bytes);
    if (actualSha256 !== meta.sha256) {
      throw new Error(
        `Backup integrity mismatch for "${meta.budgetName}": expected ${meta.sha256}, got ${actualSha256}.`,
      );
    }
    return {
      ok: true,
      data: {
        meta,
        zipBytes: bytes,
      },
      viewKey: resolvedViewKey,
      scopeSignal: guard.scope.signal,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Deletes a saved budget archive from Nimi PC managed storage and updates the index.
 */
export async function deleteBudgetBackupFromNimiPC(
  meta: NimiBudgetBackupMeta,
): Promise<NimiBackupActionResult<readonly NimiBudgetBackupMeta[]>> {
  const guard = await guardNimiRuntime({
    feature: 'Delete Nimi PC Budget Backup',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: guard };
    }
    return { ok: false, error: new Error('Nimi PC storage unavailable.') };
  }

  const storage = guard.scope.client.storage;
  if (guard.scope.signal.aborted) {
    return {
      ok: false,
      error: new Error(
        'Nimi session changed before the backup could be deleted.',
      ),
    };
  }
  const resolvedViewKey =
    resolveActiveNimiViewKey(guard.scope, getActiveNimiShell()) ?? undefined;
  try {
    try {
      await storage.assets.remove(meta.assetPath);
    } catch (error) {
      if (!isNimiStorageNotFoundError(error)) {
        throw error;
      }
    }
    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error(
          'Nimi session changed before the backup index could be updated.',
        ),
      };
    }
    const existingList = await readIndexFromStorage(storage);
    const nextBackups = existingList.filter(item => item.id !== meta.id);
    await writeIndexToStorage(storage, nextBackups, new Date().toISOString());
    if (guard.scope.signal.aborted) {
      return {
        ok: false,
        error: new Error(
          'Nimi session changed before the backup deletion completed.',
        ),
      };
    }
    return {
      ok: true,
      data: nextBackups,
      viewKey: resolvedViewKey,
      scopeSignal: guard.scope.signal,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}
