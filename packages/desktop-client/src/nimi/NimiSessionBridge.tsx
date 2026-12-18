import { useEffect, useRef } from 'react';

import type { NimiShellElement, NimiShellEvents } from '@nimiplatform/app-shell';

import { useMetadataPref } from '#hooks/useMetadataPref';
import { useSelector } from '#redux';

import { waitForActiveNimiShell } from './runtime';
import {
  clearNimiSessionOnDisconnect,
  handleNimiScopeChange,
} from './session-state';

/**
 * Passive lifecycle bridge between Actual Budget and the mounted `<nimi-shell>`
 * custom element.
 *
 * - Never calls `requireNimiRuntime({ silent: false })` or opens Nimi Center on
 *   page load (preserves instant Guest Preview cold boot).
 * - Syncs passive scope availability and immediately purges cached Nimi PC
 *   backups + aborts in-flight AI/OCR tasks on disconnect, sign-out, or
 *   revocation.
 */
export function NimiSessionBridge() {
  const [activeBudgetId] = useMetadataPref('id');
  const allFiles = useSelector(state => state.budgetfiles.allFiles);

  const hasLocalBudgetsRef = useRef(false);
  const hasLocalBudgetsNow = Boolean(
    activeBudgetId || (allFiles && allFiles.length > 0),
  );
  useEffect(() => {
    hasLocalBudgetsRef.current = hasLocalBudgetsNow;
  }, [hasLocalBudgetsNow]);

  useEffect(() => {
    let disposed = false;
    let boundShell: NimiShellElement | null = null;

    const hasLocalBudgets = () => hasLocalBudgetsRef.current;

    const onScopeChange = (event: NimiShellEvents['nimi:scope-change']) => {
      if (disposed) {
        return;
      }
      void handleNimiScopeChange(
        event.detail.scope,
        event.detail.viewKey,
        hasLocalBudgets,
      );
    };

    const onReady = (event: NimiShellEvents['nimi:ready']) => {
      if (disposed) {
        return;
      }
      const shell = event.detail.shell;
      if (shell.scope) {
        void handleNimiScopeChange(
          shell.scope,
          shell.scope.viewKey,
          hasLocalBudgets,
        );
      }
    };

    const onDisconnected = () => {
      if (disposed) {
        return;
      }
      clearNimiSessionOnDisconnect();
    };

    const onRevoked = () => {
      if (disposed) {
        return;
      }
      clearNimiSessionOnDisconnect();
    };

    void waitForActiveNimiShell(8000).then(shell => {
      if (disposed || !shell) {
        return;
      }
      boundShell = shell;
      shell.addEventListener('nimi:ready', onReady);
      shell.addEventListener('nimi:scope-change', onScopeChange);
      shell.addEventListener('nimi:disconnected', onDisconnected);
      shell.addEventListener('nimi:revoked', onRevoked);

      // Passive hydration only if the shell already holds an active scope.
      if (shell.scope) {
        void handleNimiScopeChange(
          shell.scope,
          shell.scope.viewKey,
          hasLocalBudgets,
        );
      }
    });

    return () => {
      disposed = true;
      if (boundShell) {
        boundShell.removeEventListener('nimi:ready', onReady);
        boundShell.removeEventListener('nimi:scope-change', onScopeChange);
        boundShell.removeEventListener('nimi:disconnected', onDisconnected);
        boundShell.removeEventListener('nimi:revoked', onRevoked);
      }
    };
  }, []);

  return null;
}
