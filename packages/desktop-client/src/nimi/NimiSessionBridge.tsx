import { useEffect } from 'react';

import type {
  NimiAppSessionSnapshot,
  NimiShellElement,
  NimiShellEvents,
} from '@nimiplatform/app-shell';

import { resolveActiveNimiViewKey, waitForActiveNimiShell } from './runtime';
import {
  clearNimiPrivateCacheOnSignOut,
  clearNimiRevocationLock,
  getNimiSessionState,
  handleNimiRevoked,
  handleNimiScopeChange,
  handleTransientNimiDisconnect,
} from './session-state';

export function NimiSessionBridge() {
  useEffect(() => {
    let disposed = false;
    let boundShell: NimiShellElement | null = null;
    let lastIdentityStatus: NimiAppSessionSnapshot['identity']['status'] | null =
      null;
    let handledSignedOutCycle = false;
    let revokedInCurrentDispatch = false;
    let signedOutInCurrentDispatch = false;
    let clearedInCurrentDispatch = false;
    let dispatchResetScheduled = false;

    const resetDispatchFlags = () => {
      revokedInCurrentDispatch = false;
      signedOutInCurrentDispatch = false;
      clearedInCurrentDispatch = false;
    };

    const scheduleDispatchFlagReset = () => {
      if (dispatchResetScheduled) {
        return;
      }
      dispatchResetScheduled = true;
      queueMicrotask(() => {
        dispatchResetScheduled = false;
        resetDispatchFlags();
      });
    };

    const isRevocationSnapshot = (
      snapshot: NimiAppSessionSnapshot | null | undefined,
    ): boolean => {
  return snapshot?.revoked === true;
};

    const onScopeChange = (event: NimiShellEvents['nimi:scope-change']) => {
      if (disposed) {
        return;
      }
      const nextScope = event.detail.scope ?? null;
      const reason = event.detail.reason;
      const nextViewKey = resolveActiveNimiViewKey(
        nextScope,
        boundShell,
        event.detail.viewKey,
      );

      if (nextScope) {
        handledSignedOutCycle = false;
        lastIdentityStatus = 'signed-in';
      } else if (reason === 'revoked') {
        handledSignedOutCycle = false;
        if (revokedInCurrentDispatch && getNimiSessionState().revocationLocked) {
          return;
        }
        revokedInCurrentDispatch = true;
        clearedInCurrentDispatch = true;
        scheduleDispatchFlagReset();
      } else if (reason === 'signed-out') {
        signedOutInCurrentDispatch = true;
        handledSignedOutCycle = true;
        scheduleDispatchFlagReset();
        if (clearedInCurrentDispatch && !getNimiSessionState().revocationLocked) {
          return;
        }
        clearedInCurrentDispatch = true;
      } else if (
        event.detail.retained === false ||
        reason === 'manual-disconnect' ||
        reason === 'session-changed'
      ) {
        if (clearedInCurrentDispatch) {
          return;
        }
        clearedInCurrentDispatch = true;
        scheduleDispatchFlagReset();
      }

      void handleNimiScopeChange(nextScope, nextViewKey, {
        retained: event.detail.retained,
        reason,
      });
    };

    const onReady = (event: NimiShellEvents['nimi:ready']) => {
      if (disposed) {
        return;
      }
      const shell = event.detail.shell;
      const snapshot = event.detail.snapshot ?? shell.snapshot ?? null;
      if (snapshot?.identity?.status) {
        lastIdentityStatus = snapshot.identity.status;
      }
      if (isRevocationSnapshot(snapshot)) {
        handledSignedOutCycle = false;
        handleNimiRevoked();
        return;
      }
      if (shell.scope) {
        handledSignedOutCycle = false;
        lastIdentityStatus = 'signed-in';
        const nextViewKey = resolveActiveNimiViewKey(
          shell.scope,
          shell,
          undefined,
          snapshot,
        );
        void handleNimiScopeChange(shell.scope, nextViewKey, {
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
        if (clearedInCurrentDispatch) {
          return;
        }
        clearedInCurrentDispatch = true;
        scheduleDispatchFlagReset();
        clearNimiPrivateCacheOnSignOut();
      } else {
        handleTransientNimiDisconnect();
      }
    };

    const onRevoked = () => {
      if (disposed) {
        return;
      }
      handledSignedOutCycle = false;
      revokedInCurrentDispatch = true;
      clearedInCurrentDispatch = true;
      scheduleDispatchFlagReset();
      handleNimiRevoked();
    };

    const onStateChange = (event: NimiShellEvents['nimi:state-change']) => {
      if (disposed) {
        return;
      }
      const snapshot = event.detail?.snapshot;
      if (!snapshot) {
        resetDispatchFlags();
        return;
      }

      const prevIdentityStatus = lastIdentityStatus;
      lastIdentityStatus = snapshot.identity.status;
      const state = getNimiSessionState();

      try {
        // A revoked session takes precedence over connection and sign-out events.
        // `signed-out` so failed server revocations remain locked.
        if (isRevocationSnapshot(snapshot)) {
          handledSignedOutCycle = false;
          if (
            !state.revocationLocked ||
            state.connected ||
            state.viewKey !== null ||
            state.backups.length > 0
          ) {
            handleNimiRevoked();
          }
          return;
        }

        if (snapshot.identity.status === 'signed-out') {
          const isExplicitSignOut =
            snapshot.runtime.status === 'disconnected' &&
            snapshot.runtime.reason === 'signed-out';

          // Preserve revocation lock when `nimi:revoked` fired in the same
          // synchronous dispatch for unexpected session loss.
          if (revokedInCurrentDispatch && !isExplicitSignOut) {
            return;
          }

          if (state.revocationLocked) {
            if (isExplicitSignOut || prevIdentityStatus === 'signed-in') {
              handledSignedOutCycle = true;
              clearNimiPrivateCacheOnSignOut();
            }
            return;
          }

          // Avoid duplicate clear when `nimi:scope-change` already cleared for
          // sign-out on this tick or earlier in the same signed-out cycle.
          if (signedOutInCurrentDispatch || handledSignedOutCycle) {
            return;
          }

          if (
            isExplicitSignOut ||
            prevIdentityStatus === 'signed-in' ||
            state.connected ||
            state.viewKey !== null ||
            state.backups.length > 0
          ) {
            handledSignedOutCycle = true;
            clearNimiPrivateCacheOnSignOut();
          }
          return;
        }

        if (snapshot.identity.status === 'signed-in') {
          handledSignedOutCycle = false;
          if (
            state.revocationLocked &&
            (snapshot.runtime.status === 'connected' ||
              prevIdentityStatus !== 'signed-in')
          ) {
            clearNimiRevocationLock();
          }
        }
      } finally {
        resetDispatchFlags();
      }
    };

    void waitForActiveNimiShell(8000).then(shell => {
      if (disposed || !shell) {
        return;
      }
      boundShell = shell;
      shell.addEventListener('nimi:ready', onReady);
      shell.addEventListener('nimi:scope-change', onScopeChange);
      shell.addEventListener('nimi:state-change', onStateChange);
      shell.addEventListener('nimi:disconnected', onDisconnected);
      shell.addEventListener('nimi:revoked', onRevoked);

      const initialSnapshot = shell.snapshot ?? null;
      if (initialSnapshot?.identity?.status) {
        lastIdentityStatus = initialSnapshot.identity.status;
      }

      // Passive hydration only if the shell already holds revocation lock or an active scope.
      if (isRevocationSnapshot(initialSnapshot)) {
        handledSignedOutCycle = false;
        handleNimiRevoked();
      } else if (shell.scope) {
        handledSignedOutCycle = false;
        lastIdentityStatus = 'signed-in';
        const nextViewKey = resolveActiveNimiViewKey(shell.scope, shell);
        void handleNimiScopeChange(shell.scope, nextViewKey, {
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
        boundShell.removeEventListener('nimi:state-change', onStateChange);
        boundShell.removeEventListener('nimi:disconnected', onDisconnected);
        boundShell.removeEventListener('nimi:revoked', onRevoked);
      }
    };
  }, []);

  return null;
}
