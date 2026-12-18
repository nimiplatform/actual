import { useSyncExternalStore } from 'react';

import type {
  NimiAppScope,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';

import {
  listNimiBackupsPassive,
  type NimiBudgetBackupMeta,
} from './pc-backup';
import { nimiActiveTasks } from './runtime';

export type NimiAssistantTab = 'insights' | 'parser' | 'backups';

export interface NimiSessionState {
  readonly connected: boolean;
  readonly viewKey: string | null;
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
  if (context.reason === 'signed-out' || context.reason === 'revoked') {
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
 * Purges private in-memory Nimi PC backup metadata cache and aborts all
 * in-flight AI streams and OCR jobs. Called ONLY on explicit sign-out,
 * revocation, or `retained === false` scope loss. Never wipes active local
 * SQLite WASM budget state, open ledger, or local drafts.
 */
export function clearNimiPrivateCacheOnSignOut(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  setNimiSessionState(prev => ({
    ...INITIAL_NIMI_SESSION_STATE,
    assistantOpen: prev.assistantOpen,
    assistantTab: prev.assistantTab,
  }));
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
    if (isTransientScopeLoss(context)) {
      handleTransientNimiDisconnect();
    } else {
      clearNimiPrivateCacheOnSignOut();
    }
    return;
  }

  const prev = currentState;
  const switchedAccount =
    prev.viewKey !== null && viewKey !== null && prev.viewKey !== viewKey;

  if (switchedAccount) {
    nimiActiveTasks.abortAll();
  }

  const epoch = ++latestScopeEpoch;

  setNimiSessionState(current => ({
    ...current,
    connected: true,
    viewKey,
    backups: switchedAccount ? [] : current.backups,
    backupsLoading: true,
    backupsError: null,
    lastConfirmedBackupAt: switchedAccount
      ? null
      : current.lastConfirmedBackupAt,
  }));

  try {
    const backups = await listNimiBackupsPassive(scope);
    if (epoch !== latestScopeEpoch || scope.signal.aborted) {
      return;
    }
    setNimiSessionState(current => ({
      ...current,
      backups,
      backupsLoading: false,
      backupsError: null,
    }));
  } catch (error) {
    if (epoch !== latestScopeEpoch || scope.signal.aborted) {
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
