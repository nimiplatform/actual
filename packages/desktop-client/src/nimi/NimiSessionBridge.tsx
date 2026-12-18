import { useEffect } from 'react';

import type { NimiShellElement, NimiShellEvents } from '@nimiplatform/app-shell';

import { waitForActiveNimiShell } from './runtime';
import {
  clearNimiPrivateCacheOnSignOut,
  handleNimiScopeChange,
  handleTransientNimiDisconnect,
} from './session-state';

/**
 * Passive lifecycle bridge between Actual Budget and the mounted `<nimi-shell>`
 * custom element.
 *
 * - Never calls `requireNimiRuntime({ silent: false })` or opens Nimi Center on
 *   page load (preserves instant Guest Preview cold boot).
 * - Never touches Actual's local SQLite WASM budget state, open ledger, or
 *   local drafts on any Nimi lifecycle transition.
 * - On transient disconnects (`retained: true` / `transient-disconnect`), only
 *   aborts in-flight AI/OCR tasks.
 * - On explicit sign-out, revocation, or `retained === false`, aborts in-flight
 *   tasks and purges private in-memory Nimi PC backup metadata caches.
 */
export function NimiSessionBridge() {
  useEffect(() => {
    let disposed = false;
    let boundShell: NimiShellElement | null = null;

    const onScopeChange = (event: NimiShellEvents['nimi:scope-change']) => {
      if (disposed) {
        return;
      }
      void handleNimiScopeChange(event.detail.scope, event.detail.viewKey, {
        retained: event.detail.retained,
        reason: event.detail.reason,
      });
    };

    const onReady = (event: NimiShellEvents['nimi:ready']) => {
      if (disposed) {
        return;
      }
      const shell = event.detail.shell;
      if (shell.scope) {
        void handleNimiScopeChange(shell.scope, shell.scope.viewKey, {
          retained: true,
          reason: 'connected',
        });
      }
    };

    const onDisconnected = (event: NimiShellEvents['nimi:disconnected']) => {
      if (disposed) {
        return;
      }
      if (event.detail?.retained === false) {
        clearNimiPrivateCacheOnSignOut();
      } else {
        handleTransientNimiDisconnect();
      }
    };

    const onRevoked = () => {
      if (disposed) {
        return;
      }
      clearNimiPrivateCacheOnSignOut();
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
        void handleNimiScopeChange(shell.scope, shell.scope.viewKey, {
          retained: true,
          reason: 'connected',
        });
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
