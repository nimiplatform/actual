import { useSyncExternalStore } from 'react';

import type {
  NimiAppScope,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';

import {
  listNimiBackupsPassive,
  type NimiBudgetBackupMeta,
} from './pc-backup';
import {
  getActiveNimiShell,
  nimiActiveTasks,
  resolveActiveNimiViewKey,
} from './runtime';

const NIMI_REVOCATION_REASON_CODES = new Set<string>([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

export function isNimiRevocationReasonCode(
  reasonCode: string | null | undefined,
): boolean {
  return (
    typeof reasonCode === 'string' &&
    NIMI_REVOCATION_REASON_CODES.has(reasonCode)
  );
}

export type NimiAssistantTab = 'insights' | 'parser' | 'backups';

export interface NimiSessionState {
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly revocationLocked: boolean;
  readonly privateResetEpoch: number;
  readonly backups: readonly NimiBudgetBackupMeta[];
  readonly backupsLoading: boolean;
  readonly backupsError: string | null;
  readonly lastConfirmedBackupAt: string | null;
  readonly assistantOpen: boolean;
  readonly assistantTab: NimiAssistantTab;
}

export const INITIAL_NIMI_SESSION_STATE: NimiSessionState = {
  connected: false,
  viewKey: null,
  revocationLocked: false,
  privateResetEpoch: 0,
  backups: [],
  backupsLoading: false,
  backupsError: null,
  lastConfirmedBackupAt: null,
  assistantOpen: false,
  assistantTab: 'insights',
};

let currentState: NimiSessionState = INITIAL_NIMI_SESSION_STATE;
const listeners = new Set<() => void>();
let latestScopeEpoch = 0;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getNimiSessionState(): NimiSessionState {
  return currentState;
}

export function setNimiSessionState(
  updater:
    | NimiSessionState
    | ((prev: NimiSessionState) => NimiSessionState),
): void {
  const next =
    typeof updater === 'function' ? updater(currentState) : updater;
  if (next === currentState) {
    return;
  }
  currentState = next;
  emit();
}

export function subscribeNimiSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNimiSessionState(): NimiSessionState {
  return useSyncExternalStore(
    subscribeNimiSession,
    getNimiSessionState,
    getNimiSessionState,
  );
}

export function openNimiAssistant(tab?: NimiAssistantTab): void {
  setNimiSessionState(prev => ({
    ...prev,
    assistantOpen: true,
    assistantTab: tab ?? prev.assistantTab,
  }));
}

export function closeNimiAssistant(): void {
  setNimiSessionState(prev => ({
    ...prev,
    assistantOpen: false,
  }));
}

export function setNimiAssistantTab(tab: NimiAssistantTab): void {
  setNimiSessionState(prev => ({
    ...prev,
    assistantTab: tab,
  }));
}

export function resetNimiSessionForTests(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  currentState = INITIAL_NIMI_SESSION_STATE;
  emit();
}

export interface NimiScopeChangeContext {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}

/**
 * Distinguishes transient runtime drops (where the user session is retained and
 * in-memory state + local workspace MUST stay intact) from explicit sign-out /
 * revocation events where private Nimi PC backup metadata caches should be
 * purged.
 */
export function isTransientScopeLoss(
  context?: NimiScopeChangeContext,
): boolean {
  if (!context) {
    return true;
  }
  if (
    context.reason === 'signed-out' ||
    context.reason === 'revoked' ||
    context.reason === 'session-changed'
  ) {
    return false;
  }
  if (
    context.retained === true ||
    context.reason === 'transient-disconnect'
  ) {
    return true;
  }
  if (context.retained === false || context.reason === 'manual-disconnect') {
    return false;
  }
  return true;
}

/**
 * Handles transient disconnects (`retained: true` / `transient-disconnect`):
 * aborts in-flight AI streams and OCR jobs only. Never wipes active SQLite WASM
 * budget state, open ledger, local drafts, or retained Nimi PC backup metadata.
 */
export function handleTransientNimiDisconnect(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  setNimiSessionState(prev => ({
    ...prev,
    connected: false,
    backupsLoading: false,
  }));
}

/**
 * Clears the revocation lock without touching private caches when a user
 * successfully re-establishes an admitted session.
 */
export function clearNimiRevocationLock(): void {
  setNimiSessionState(prev =>
    prev.revocationLocked ? { ...prev, revocationLocked: false } : prev,
  );
}

/**
 * Locks the session on revocation or failed server revocation
 * (`pendingRevocation: true`), aborts all in-flight tasks, purges private
 * in-memory backup metadata caches, and increments `privateResetEpoch` so UI
 * surfaces clear account-scoped errors even if `viewKey` was already `null`.
 */
export function handleNimiRevoked(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  setNimiSessionState(prev => ({
    ...INITIAL_NIMI_SESSION_STATE,
    revocationLocked: true,
    privateResetEpoch: prev.privateResetEpoch + 1,
    assistantOpen: prev.assistantOpen,
    assistantTab: prev.assistantTab,
  }));
}

/**
 * Purges private in-memory Nimi PC backup metadata cache, clears any
 * revocation lock, increments `privateResetEpoch`, and aborts all in-flight AI
 * streams and OCR jobs. Called ONLY on explicit sign-out or `retained === false`
 * scope loss. Never wipes active local SQLite WASM budget state, open ledger,
 * or local drafts.
 */
export function clearNimiPrivateCacheOnSignOut(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  setNimiSessionState(prev => ({
    ...INITIAL_NIMI_SESSION_STATE,
    revocationLocked: false,
    privateResetEpoch: prev.privateResetEpoch + 1,
    assistantOpen: prev.assistantOpen,
    assistantTab: prev.assistantTab,
  }));
}

/**
 * Applies an on-demand Nimi PC backup result only if the originating scope has
 * not been aborted, the session is not revocation-locked, and the view still
 * matches the active account `viewKey`, preventing stale responses from leaking
 * across sign-outs or account switches.
 */
export function applyNimiBackupsForViewKey(options: {
  readonly viewKey: string | null | undefined;
  readonly startedWithViewKey: string | null;
  readonly backups: readonly NimiBudgetBackupMeta[];
  readonly lastConfirmedBackupAt?: string | null;
  readonly scopeSignal?: AbortSignal;
}): boolean {
  if (options.scopeSignal?.aborted || currentState.revocationLocked) {
    return false;
  }
  const incomingViewKey = options.viewKey ?? null;
  if (
    options.startedWithViewKey !== null &&
    currentState.viewKey !== options.startedWithViewKey
  ) {
    return false;
  }
  if (
    currentState.viewKey !== null &&
    incomingViewKey !== null &&
    currentState.viewKey !== incomingViewKey
  ) {
    return false;
  }
  setNimiSessionState(current => ({
    ...current,
    connected: true,
    viewKey: incomingViewKey ?? current.viewKey,
    backups: options.backups,
    backupsLoading: false,
    backupsError: null,
    ...(options.lastConfirmedBackupAt !== undefined
      ? { lastConfirmedBackupAt: options.lastConfirmedBackupAt }
      : {}),
  }));
  return true;
}

/**
 * Handles `<nimi-shell>` `nimi:scope-change` events passively without ever
 * opening Nimi Center, showing guest-import nag banners, or modifying local
 * SQLite budget state.
 */
export async function handleNimiScopeChange(
  scope: NimiAppScope | null,
  viewKey: string | null,
  context?: NimiScopeChangeContext,
): Promise<void> {
  if (!scope) {
    if (context?.reason === 'revoked') {
      handleNimiRevoked();
    } else if (isTransientScopeLoss(context)) {
      handleTransientNimiDisconnect();
    } else {
      clearNimiPrivateCacheOnSignOut();
    }
    return;
  }

  const resolvedViewKey = resolveActiveNimiViewKey(
    scope,
    getActiveNimiShell(),
    viewKey,
  );
  const prev = currentState;
  const viewKeyChanged = prev.viewKey !== resolvedViewKey;
  const switchedAccount = prev.viewKey !== null && viewKeyChanged;

  if (switchedAccount) {
    nimiActiveTasks.abortAll();
  }

  const epoch = ++latestScopeEpoch;

  setNimiSessionState(current => ({
    ...current,
    connected: true,
    viewKey: resolvedViewKey,
    revocationLocked: false,
    backups: viewKeyChanged ? [] : current.backups,
    backupsLoading: true,
    backupsError: null,
    lastConfirmedBackupAt: viewKeyChanged
      ? null
      : current.lastConfirmedBackupAt,
  }));

  try {
    const backups = await listNimiBackupsPassive(scope);
    if (
      epoch !== latestScopeEpoch ||
      scope.signal.aborted ||
      currentState.viewKey !== resolvedViewKey
    ) {
      return;
    }
    setNimiSessionState(current => ({
      ...current,
      backups,
      backupsLoading: false,
      backupsError: null,
    }));
  } catch (error) {
    if (
      epoch !== latestScopeEpoch ||
      scope.signal.aborted ||
      currentState.viewKey !== resolvedViewKey
    ) {
      return;
    }
    setNimiSessionState(current => ({
      ...current,
      backupsLoading: false,
      backupsError:
        error instanceof Error
          ? error.message
          : 'Unable to load Nimi PC backup list.',
    }));
  }
}
