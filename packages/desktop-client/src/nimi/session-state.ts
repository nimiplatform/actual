import { useSyncExternalStore } from 'react';

import type { NimiAppScope } from '@nimiplatform/app-shell';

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
  /**
   * Shown once explicitly after connecting when the user already has local
   * guest budget(s) on this device—never merges or uploads local budgets
   * silently.
   */
  readonly guestBackupPromptVisible: boolean;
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
  guestBackupPromptVisible: false,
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

export function dismissGuestBackupPrompt(): void {
  setNimiSessionState(prev => ({
    ...prev,
    guestBackupPromptVisible: false,
  }));
}

export function resetNimiSessionForTests(): void {
  latestScopeEpoch += 1;
  nimiActiveTasks.abortAll();
  currentState = INITIAL_NIMI_SESSION_STATE;
  emit();
}

/**
 * Purges every authenticated in-memory cache and aborts all in-flight AI
 * streams and OCR jobs. Called on `nimi:scope-change` (`scope: null`),
 * `nimi:disconnected`, `nimi:revoked`, or sign-out.
 */
export function clearNimiSessionOnDisconnect(): void {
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
 * opening Nimi Center or merging/uploading local guest budgets silently.
 */
export async function handleNimiScopeChange(
  scope: NimiAppScope | null,
  viewKey: string | null,
  hasLocalGuestBudgets: () => boolean,
): Promise<void> {
  if (!scope) {
    clearNimiSessionOnDisconnect();
    return;
  }

  const prev = currentState;
  const switchedAccount =
    prev.viewKey !== null && viewKey !== null && prev.viewKey !== viewKey;

  if (switchedAccount) {
    nimiActiveTasks.abortAll();
  }

  const epoch = ++latestScopeEpoch;
  const shouldPromptGuestBackup =
    (!prev.connected || switchedAccount) && hasLocalGuestBudgets();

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
    guestBackupPromptVisible: shouldPromptGuestBackup
      ? true
      : switchedAccount
        ? false
        : current.guestBackupPromptVisible,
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
