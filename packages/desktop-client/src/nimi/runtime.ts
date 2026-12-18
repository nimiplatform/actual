import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
} from '@nimiplatform/app-shell';
import type {
  NimiAppScope,
  NimiRequireRuntimeOptions,
  NimiRequireRuntimeResult,
  NimiShellElement,
} from '@nimiplatform/app-shell';

export const NIMI_APP_ID = 'io.github.nimiplatform.actual';
export const NIMI_SLOT_ADVISOR = 'advisor' as const;
export const NIMI_SLOT_OCR = 'ocr' as const;

export type NimiSlotId = typeof NIMI_SLOT_ADVISOR | typeof NIMI_SLOT_OCR;

export type RequireNimiRuntimeFn = (
  options?: NimiRequireRuntimeOptions,
) => Promise<NimiRequireRuntimeResult>;

let requireRuntimeOverride: RequireNimiRuntimeFn | null = null;
let shellOverride: NimiShellElement | null = null;

/**
 * Test seam for injecting a mock `requireNimiRuntime` without mutating global DOM.
 */
export function setNimiRuntimeOverride(fn: RequireNimiRuntimeFn | null): void {
  requireRuntimeOverride = fn;
}

/**
 * Test seam for injecting a mock `<nimi-shell>` element.
 */
export function setNimiShellOverride(shell: NimiShellElement | null): void {
  shellOverride = shell;
}

export function getActiveNimiShell(): NimiShellElement | null {
  if (shellOverride) {
    return shellOverride;
  }
  return getNimiShell();
}

export function getPassiveNimiScope(): NimiAppScope | null {
  return getActiveNimiShell()?.scope ?? null;
}

export async function waitForActiveNimiShell(
  timeoutMs = 5000,
): Promise<NimiShellElement | null> {
  if (shellOverride) {
    return shellOverride;
  }
  const existing = getNimiShell();
  if (existing) {
    return existing;
  }
  try {
    return await waitForNimiShell({ timeoutMs });
  } catch {
    return null;
  }
}

export async function guardNimiRuntime(
  options: NimiRequireRuntimeOptions,
): Promise<NimiRequireRuntimeResult> {
  const fn = requireRuntimeOverride ?? requireNimiRuntime;
  return fn(options);
}

export {
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
};

export function isNimiSlotConfigured(slotId: NimiSlotId): boolean {
  const slot = getActiveNimiShell()?.getSlotState(slotId);
  return isNimiSlotReady(slot);
}

type ActiveCancelFn = () => void;

/**
 * Tracks all in-flight AI text streams and OCR scenario jobs so
 * `nimi:scope-change` (`scope: null`), `nimi:disconnected`, or `nimi:revoked`
 * immediately cancels every pending call.
 */
class NimiActiveTaskRegistry {
  private readonly tasks = new Set<ActiveCancelFn>();

  register(cancel: ActiveCancelFn): () => void {
    this.tasks.add(cancel);
    return () => {
      this.tasks.delete(cancel);
    };
  }

  abortAll(): void {
    const snapshot = [...this.tasks];
    this.tasks.clear();
    for (const cancel of snapshot) {
      try {
        cancel();
      } catch {
        // Best-effort abort during disconnect/revocation cleanup.
      }
    }
  }

  get size(): number {
    return this.tasks.size;
  }
}

export const nimiActiveTasks = new NimiActiveTaskRegistry();
