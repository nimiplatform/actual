import React from 'react';
import { MemoryRouter } from 'react-router';

import { init as initActualConnection } from '@actual-app/core/platform/client/connection';
import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeBlockedResult,
  NimiRequireRuntimeOptions,
  NimiShellElement,
  NimiShellSlotState,
} from '@nimiplatform/app-shell';
import {
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiRequireRuntimeResult,
} from '@nimiplatform/app-shell';
import type {
  NimiDocumentOcr,
  NimiLocalAppAssetRecord,
  NimiLocalAppScenarioJob,
  NimiLocalAppScenarioJobEvent,
  NimiLocalAppTextTurnEvent,
} from '@nimiplatform/sdk/app';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeLocalPrefs } from '#prefs/prefsSlice';

import {
  configureTestAppStore,
  createTestQueryClient,
  TestProviders,
} from '../../mocks';
import {
  parseCategorySuggestionsJson,
  parseReceiptOrBankText,
  parseTransactionDraftJson,
  runBudgetInsightsStream,
} from '../advisor-ai';
import {
  formatBudgetSummaryForAdvisor,
  type MonthlyBudgetContextSnapshot,
} from '../budget-context';
import { NimiAssistantDrawer } from '../NimiAssistantDrawer';
import { NimiSessionBridge } from '../NimiSessionBridge';
import {
  computePrefixedSha256,
  deleteBudgetBackupFromNimiPC,
  downloadBudgetBackupFromNimiPC,
  listNimiBackupsOnDemand,
  listNimiBackupsPassive,
  NIMI_BACKUPS_INDEX_PATH,
  saveBudgetBackupToNimiPC,
} from '../pc-backup';
import { reconstructOcrText, runReceiptOcr } from '../receipt-ocr';
import {
  isNimiSlotConfigured,
  nimiActiveTasks,
  resolveActiveNimiViewKey,
  setNimiRuntimeOverride,
  setNimiShellOverride,
} from '../runtime';
import {
  applyNimiBackupsForViewKey,
  clearNimiPrivateCacheOnSignOut,
  getNimiSessionState,
  handleNimiScopeChange,
  isTransientScopeLoss,
  openNimiAssistant,
  resetNimiSessionForTests,
} from '../session-state';

let activeActualHandlers: Record<
  string,
  (args: unknown) => unknown | Promise<unknown>
> = {};
let actualConnectionReady = false;

async function installMockActualHandlers(
  handlers: Record<string, (args: unknown) => unknown | Promise<unknown>>,
): Promise<void> {
  activeActualHandlers = handlers;
  if (actualConnectionReady) {
    return;
  }
  let onMessage: ((data: unknown) => void) | null = null;
  const globalWithActual = globalThis as unknown as {
    Actual?: Record<string, unknown>;
  };
  globalWithActual.Actual = {
    ...(globalWithActual.Actual ?? {}),
    ipcConnect(cb: (client: unknown) => void) {
      cb({
        on(event: string, listener: (data: unknown) => void) {
          if (event === 'message') {
            onMessage = listener;
          }
        },
        emit(
          event: string,
          msg: { id?: string; name: string; args?: unknown },
        ) {
          if (event !== 'message' || !msg?.id) {
            return;
          }
          const handler = activeActualHandlers[msg.name];
          void Promise.resolve()
            .then(() => (handler ? handler(msg.args) : {}))
            .then(
              result => {
                onMessage?.({ type: 'reply', id: msg.id, result });
              },
              error => {
                onMessage?.({ type: 'error', id: msg.id, error });
              },
            );
        },
      });
    },
  };
  await initActualConnection();
  actualConnectionReady = true;
}

const SAMPLE_BUDGET_SNAPSHOT: MonthlyBudgetContextSnapshot = {
  month: '2026-12',
  budgetName: 'Household Budget',
  totalIncomeCents: 650000,
  totalBudgetedCents: 520000,
  totalSpentCents: -345050,
  toBudgetCents: 130000,
  totalBalanceCents: 174950,
  accounts: [
    { id: 'acc-1', name: 'Checking', offbudget: false, closed: false },
  ],
  categories: [
    {
      id: 'cat-groceries',
      name: 'Groceries',
      groupName: 'Everyday',
      isIncome: false,
      budgetedCents: 60000,
      spentCents: -68525,
      balanceCents: -8525,
    },
    {
      id: 'cat-dining',
      name: 'Dining Out',
      groupName: 'Everyday',
      isIncome: false,
      budgetedCents: 25000,
      spentCents: -14000,
      balanceCents: 11000,
    },
    {
      id: 'cat-salary',
      name: 'Salary',
      groupName: 'Income',
      isIncome: true,
      budgetedCents: 0,
      spentCents: 650000,
      balanceCents: 650000,
    },
  ],
  uncategorized: [
    {
      id: 'tx-1',
      date: '2026-12-10',
      amountCents: -4850,
      payeeName: 'Trader Joes #102',
      notes: 'Weekly produce',
      accountId: 'acc-1',
      accountName: 'Checking',
    },
  ],
};

function createBlockedResult(
  slotId?: string,
  reason: NimiRequireRuntimeBlockedResult['reason'] = 'disconnected',
): NimiRequireRuntimeBlockedResult {
  return {
    ok: false,
    reason,
    reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
    prompted: true,
    ...(slotId ? { slotId } : {}),
  };
}

function createMemoryStorage() {
  const jsonDocs = new Map<string, unknown>();
  const assets = new Map<
    string,
    { bytes: Uint8Array; record: NimiLocalAppAssetRecord }
  >();

  return {
    jsonDocs,
    assets,
    client: {
      readJson: vi.fn(async (relativePath: string) => {
        if (!jsonDocs.has(relativePath)) {
          const err = new Error('Storage entry not found') as Error & {
            code?: string;
            reasonCode?: string;
          };
          err.code = 'not-found';
          err.reasonCode = 'APP_STORAGE_ENTRY_NOT_FOUND';
          throw err;
        }
        return { relativePath, value: jsonDocs.get(relativePath) };
      }),
      writeJson: vi.fn(async (relativePath: string, value: unknown) => {
        jsonDocs.set(relativePath, value);
        return { relativePath, value };
      }),
      removeJson: vi.fn(async (relativePath: string) => {
        const existed = jsonDocs.delete(relativePath);
        return { removed: existed };
      }),
      assets: {
        write: vi.fn(
          async (input: {
            relativePath: string;
            body: Uint8Array | Blob | AsyncIterable<Uint8Array>;
            mediaType?: string;
          }) => {
            let bytes: Uint8Array;
            if (ArrayBuffer.isView(input.body)) {
              bytes = new Uint8Array(
                input.body.buffer,
                input.body.byteOffset,
                input.body.byteLength,
              ).slice();
            } else if (input.body instanceof Blob) {
              bytes = new Uint8Array(await input.body.arrayBuffer());
            } else {
              const chunks: Uint8Array[] = [];
              let total = 0;
              for await (const chunk of input.body) {
                chunks.push(chunk);
                total += chunk.byteLength;
              }
              bytes = new Uint8Array(total);
              let offset = 0;
              for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
              }
            }
            const sha256 = await computePrefixedSha256(bytes);
            const now = new Date().toISOString();
            const record: NimiLocalAppAssetRecord = {
              relativePath: input.relativePath,
              mediaType: input.mediaType,
              sizeBytes: bytes.byteLength,
              sha256,
              createdAt: now,
              updatedAt: now,
            };
            assets.set(input.relativePath, { bytes, record });
            return record;
          },
        ),
        read: vi.fn(async ({ relativePath }: { relativePath: string }) => {
          const stored = assets.get(relativePath);
          if (!stored) {
            const err = new Error('Storage asset not found') as Error & {
              code?: string;
              reasonCode?: string;
            };
            err.code = 'not-found';
            err.reasonCode = 'APP_STORAGE_ENTRY_NOT_FOUND';
            throw err;
          }
          return {
            asset: stored.record,
            range: {
              offset: 0,
              length: stored.bytes.byteLength,
              totalSize: stored.bytes.byteLength,
            },
            body: {
              async *[Symbol.asyncIterator]() {
                yield stored.bytes;
              },
            },
          };
        }),
        remove: vi.fn(async (relativePath: string) => {
          const removed = assets.delete(relativePath);
          return { removed };
        }),
      },
    },
  };
}

function createMockScope(options?: {
  viewKey?: string;
  streamEvents?: readonly NimiLocalAppTextTurnEvent[];
  onStreamCancel?: () => void;
  ocrResult?: NimiDocumentOcr;
  storage?: ReturnType<typeof createMemoryStorage>;
}): { scope: NimiAppScope; abortController: AbortController } {
  const abortController = new AbortController();
  const storage = options?.storage ?? createMemoryStorage();

  const scope = {
    viewKey: options?.viewKey ?? 'acct:alice',
    signal: abortController.signal,
    features: {},
    client: {
      storage: storage.client,
      ai: {
        text: {
          streamTurn: vi.fn(async () => {
            const events = options?.streamEvents ?? [
              {
                type: 'delta',
                sequence: '1',
                traceId: 'trace-1',
                itemIndex: 0,
                text: 'Hello ',
              },
              {
                type: 'delta',
                sequence: '2',
                traceId: 'trace-1',
                itemIndex: 0,
                text: 'budget!',
              },
              {
                type: 'completed',
                sequence: '3',
                traceId: 'trace-1',
                finishReason: 'stop',
              },
            ];
            let cancelled = false;
            return {
              cancel: vi.fn(async () => {
                cancelled = true;
                options?.onStreamCancel?.();
              }),
              async *[Symbol.asyncIterator]() {
                for (const ev of events) {
                  if (cancelled) {
                    return;
                  }
                  yield ev;
                }
              },
            };
          }),
        },
        artifacts: {
          uploadStream: vi.fn(async () => ({
            artifactId: 'art-receipt-1',
            sizeBytes: 128,
            mimeType: 'image/png' as const,
          })),
        },
        scenarioJobs: {
          submit: vi.fn(async () => {
            const job: NimiLocalAppScenarioJob = {
              jobId: 'job-ocr-1',
              scenarioType: 'document-ocr',
              status: 'running',
              progressPercent: 15,
              progressCurrentStep: 1,
              progressTotalSteps: 2,
              reasonCode: '',
              reasonDetail: '',
              artifacts: [],
              traceId: 'trace-ocr-1',
              createdAt: null,
              updatedAt: null,
            };
            return { job };
          }),
          subscribe: vi.fn(async () => {
            const completedJob: NimiLocalAppScenarioJob = {
              jobId: 'job-ocr-1',
              scenarioType: 'document-ocr',
              status: 'completed',
              progressPercent: 100,
              progressCurrentStep: 2,
              progressTotalSteps: 2,
              reasonCode: '',
              reasonDetail: '',
              artifacts: [],
              traceId: 'trace-ocr-1',
              createdAt: null,
              updatedAt: null,
            };
            const events: NimiLocalAppScenarioJobEvent[] = [
              {
                eventType: 'completed',
                sequence: '1',
                traceId: 'trace-ocr-1',
                timestamp: null,
                job: completedJob,
              },
            ];
            return {
              cancel: vi.fn(async () => undefined),
              async *[Symbol.asyncIterator]() {
                for (const ev of events) {
                  yield ev;
                }
              },
            };
          }),
          get: vi.fn(async () => ({
            job: {
              jobId: 'job-ocr-1',
              scenarioType: 'document-ocr',
              status: 'completed',
              progressPercent: 100,
              progressCurrentStep: 2,
              progressTotalSteps: 2,
              reasonCode: '',
              reasonDetail: '',
              artifacts: [],
              traceId: 'trace-ocr-1',
              createdAt: null,
              updatedAt: null,
            },
            documentOcr: options?.ocrResult ?? {
              imageArtifactId: 'art-receipt-1',
              width: 800,
              height: 1200,
              words: [
                {
                  text: 'WHOLE',
                  blockIndex: 0,
                  lineIndex: 0,
                  box: { x1: 10, y1: 10, x2: 50, y2: 20 },
                },
                {
                  text: 'FOODS',
                  blockIndex: 0,
                  lineIndex: 0,
                  box: { x1: 60, y1: 10, x2: 110, y2: 20 },
                },
                {
                  text: 'TOTAL',
                  blockIndex: 1,
                  lineIndex: 0,
                  box: { x1: 10, y1: 90, x2: 50, y2: 100 },
                },
                {
                  text: '$42.75',
                  blockIndex: 1,
                  lineIndex: 0,
                  box: { x1: 120, y1: 90, x2: 170, y2: 100 },
                },
              ],
            },
            asset: null,
            voiceReference: null,
          })),
          cancel: vi.fn(async () => ({
            job: {
              jobId: 'job-ocr-1',
              scenarioType: 'document-ocr',
              status: 'canceled',
              progressPercent: 0,
              progressCurrentStep: 0,
              progressTotalSteps: 0,
              reasonCode: 'CANCELLED',
              reasonDetail: '',
              artifacts: [],
              traceId: 'trace-ocr-1',
              createdAt: null,
              updatedAt: null,
            },
          })),
        },
      },
    },
  } as unknown as NimiAppScope;

  return { scope, abortController };
}

beforeEach(() => {
  activeActualHandlers = {};
  setNimiRuntimeOverride(null);
  setNimiShellOverride(null);
  resetNimiSessionForTests();
});

afterEach(() => {
  cleanup();
  activeActualHandlers = {};
  setNimiRuntimeOverride(null);
  setNimiShellOverride(null);
  resetNimiSessionForTests();
});

describe('Nimi Guest Preview passive startup & transient disconnect safety', () => {
  it('stays completely silent when shell is disconnected (never invokes requireNimiRuntime or openCenter)', async () => {
    const requireSpy = vi.fn<
      (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>
    >();
    setNimiRuntimeOverride(requireSpy);

    const openCenterSpy = vi.fn();
    const fakeShell = Object.assign(new EventTarget(), {
      scope: null,
      openCenter: openCenterSpy,
    }) as unknown as NimiShellElement;
    setNimiShellOverride(fakeShell);

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(requireSpy).not.toHaveBeenCalled();
    expect(openCenterSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().assistantOpen).toBe(false);
  });

  it('preserves backup metadata cache and only aborts active AI tasks on transient disconnect (retained: true / transient-disconnect)', async () => {
    const storage = createMemoryStorage();
    const { scope } = createMockScope({ viewKey: 'acct:alice', storage });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const zipBytes = new TextEncoder().encode('PK-fake-actual-budget-zip');
    const saved = await saveBudgetBackupToNimiPC({
      budgetId: 'budget-1',
      budgetName: 'Household Budget',
      zipBytes,
      note: 'Monthly checkpoint',
    });
    expect(saved.ok).toBe(true);

    const fakeShell = Object.assign(new EventTarget(), {
      scope,
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement;
    setNimiShellOverride(fakeShell);

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const connectedState = getNimiSessionState();
    expect(connectedState.connected).toBe(true);
    expect(connectedState.viewKey).toBe('acct:alice');
    expect(connectedState.backups).toHaveLength(1);
    expect(connectedState.backups[0].budgetName).toBe('Household Budget');

    // Register an active AI task, then simulate transient disconnect
    const abortSpy = vi.fn();
    nimiActiveTasks.register(abortSpy);

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: 'acct:alice',
            retained: true,
            reason: 'transient-disconnect',
          },
        }),
      );
      await Promise.resolve();
    });

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(nimiActiveTasks.size).toBe(0);

    // Retained session state MUST stay intact across transient disconnect
    const afterTransient = getNimiSessionState();
    expect(afterTransient.connected).toBe(false);
    expect(afterTransient.viewKey).toBe('acct:alice');
    expect(afterTransient.backups).toHaveLength(1);
    expect(afterTransient.backups[0].budgetName).toBe('Household Budget');

    // nimi:disconnected with retained: true also preserves retained state
    const secondAbort = vi.fn();
    nimiActiveTasks.register(secondAbort);
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:disconnected', {
          detail: { manual: false, retained: true },
        }),
      );
      await Promise.resolve();
    });
    expect(secondAbort).toHaveBeenCalledTimes(1);
    expect(getNimiSessionState().backups).toHaveLength(1);
  });

  it('clears private in-memory Nimi PC backup cache and aborts tasks on explicit signed-out, revoked, or retained: false', async () => {
    const storage = createMemoryStorage();
    const { scope } = createMockScope({ viewKey: 'acct:alice', storage });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const zipBytes = new TextEncoder().encode('PK-fake-actual-budget-zip');
    await saveBudgetBackupToNimiPC({
      budgetId: 'budget-1',
      budgetName: 'Household Budget',
      zipBytes,
    });

    const fakeShell = Object.assign(new EventTarget(), {
      scope,
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement;
    setNimiShellOverride(fakeShell);

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNimiSessionState().backups).toHaveLength(1);

    // Explicit signed-out scope-change purges private Nimi PC cache
    const abortOnSignOut = vi.fn();
    nimiActiveTasks.register(abortOnSignOut);
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: 'signed-out',
          },
        }),
      );
      await Promise.resolve();
    });

    expect(abortOnSignOut).toHaveBeenCalledTimes(1);
    expect(nimiActiveTasks.size).toBe(0);
    const afterSignOut = getNimiSessionState();
    expect(afterSignOut.connected).toBe(false);
    expect(afterSignOut.viewKey).toBeNull();
    expect(afterSignOut.backups).toEqual([]);
    expect(afterSignOut.lastConfirmedBackupAt).toBeNull();

    // Reconnect then trigger nimi:revoked -> also clears private cache
    await handleNimiScopeChange(scope, 'acct:alice', {
      retained: true,
      reason: 'connected',
    });
    expect(getNimiSessionState().backups).toHaveLength(1);

    const abortOnRevoke = vi.fn();
    nimiActiveTasks.register(abortOnRevoke);
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:revoked', {
          detail: { reasonCode: 'SESSION_REVOKED' },
        }),
      );
      await Promise.resolve();
    });

    expect(abortOnRevoke).toHaveBeenCalledTimes(1);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);

    // Direct predicate checks for scope-loss classification
    expect(
      isTransientScopeLoss({ retained: true, reason: 'transient-disconnect' }),
    ).toBe(true);
    expect(
      isTransientScopeLoss({ retained: false, reason: 'signed-out' }),
    ).toBe(false);
    expect(
      isTransientScopeLoss({ retained: false, reason: 'revoked' }),
    ).toBe(false);
    expect(
      isTransientScopeLoss({ retained: true, reason: 'signed-out' }),
    ).toBe(false);
    expect(
      isTransientScopeLoss({ retained: false, reason: 'session-changed' }),
    ).toBe(false);
    expect(
      isTransientScopeLoss({ retained: true, reason: 'session-changed' }),
    ).toBe(false);
    clearNimiPrivateCacheOnSignOut();
  });

  it('strictly isolates accounts across viewKey switches and rejects stale in-flight responses', async () => {
    // Seed separate storage partitions for Alice and Bob
    const aliceStorage = createMemoryStorage();
    const bobStorage = createMemoryStorage();

    const { scope: aliceScope, abortController: aliceAbort } = createMockScope({
      viewKey: 'acct:alice',
      storage: aliceStorage,
    });
    const { scope: bobScope } = createMockScope({
      viewKey: 'acct:bob',
      storage: bobStorage,
    });

    setNimiRuntimeOverride(async () => ({ ok: true, scope: aliceScope }));
    const aliceSaved = await saveBudgetBackupToNimiPC({
      budgetId: 'budget-alice',
      budgetName: 'Alice Ledger',
      zipBytes: new TextEncoder().encode('PK-alice-ledger'),
    });
    expect(aliceSaved.ok).toBe(true);

    setNimiRuntimeOverride(async () => ({ ok: true, scope: bobScope }));
    const bobSaved = await saveBudgetBackupToNimiPC({
      budgetId: 'budget-bob',
      budgetName: 'Bob Ledger',
      zipBytes: new TextEncoder().encode('PK-bob-ledger'),
    });
    expect(bobSaved.ok).toBe(true);

    const fakeShell = Object.assign(new EventTarget(), {
      scope: aliceScope,
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement;
    setNimiShellOverride(fakeShell);

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getNimiSessionState().viewKey).toBe('acct:alice');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Ledger',
    ]);

    // Register an active task for Alice, then simulate transient disconnect followed by switching to Bob
    const aliceTaskAbort = vi.fn();
    nimiActiveTasks.register(aliceTaskAbort);

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: 'acct:alice',
            retained: true,
            reason: 'transient-disconnect',
          },
        }),
      );
      await Promise.resolve();
    });
    expect(aliceTaskAbort).toHaveBeenCalledTimes(1);
    expect(getNimiSessionState().viewKey).toBe('acct:alice');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Ledger',
    ]);

    // Switch directly to Bob (aborting Alice's old scope as app-shell 0.27 does)
    const aliceSecondTaskAbort = vi.fn();
    nimiActiveTasks.register(aliceSecondTaskAbort);
    aliceAbort.abort('session-changed');

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: bobScope,
            viewKey: 'acct:bob',
            retained: false,
            reason: 'session-changed',
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(aliceSecondTaskAbort).toHaveBeenCalledTimes(1);
    const bobState = getNimiSessionState();
    expect(bobState.connected).toBe(true);
    expect(bobState.viewKey).toBe('acct:bob');
    expect(bobState.backups.map(b => b.budgetName)).toEqual(['Bob Ledger']);
    expect(bobState.lastConfirmedBackupAt).toBeNull();

    // A stale on-demand response from Alice MUST NEVER overwrite Bob's backups
    if (aliceSaved.ok) {
      const staleApplied = applyNimiBackupsForViewKey({
        viewKey: 'acct:alice',
        startedWithViewKey: 'acct:alice',
        backups: aliceSaved.data.backups,
        scopeSignal: aliceScope.signal,
      });
      expect(staleApplied).toBe(false);
    }
    expect(getNimiSessionState().viewKey).toBe('acct:bob');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Bob Ledger',
    ]);

    // A delayed backup operation using an aborted scope MUST fail closed
    setNimiRuntimeOverride(async () => ({ ok: true, scope: aliceScope }));
    const abortedList = await listNimiBackupsOnDemand();
    expect(abortedList.ok).toBe(false);
    if (!abortedList.ok && 'error' in abortedList) {
      expect(abortedList.error.message).toContain('session changed');
    }

    // Explicit sign-out clears Bob's state and rejects subsequent stale applies
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: 'signed-out',
          },
        }),
      );
      await Promise.resolve();
    });
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);
    if (bobSaved.ok) {
      const staleAfterSignOut = applyNimiBackupsForViewKey({
        viewKey: 'acct:bob',
        startedWithViewKey: 'acct:bob',
        backups: bobSaved.data.backups,
      });
      expect(staleAfterSignOut).toBe(false);
    }
    expect(getNimiSessionState().backups).toEqual([]);
  });

  it('uses official isNimiSlotReady helper for slot readiness checks', () => {
    const readySlot: NimiShellSlotState = {
      slotId: 'advisor',
      capabilityContract: 'text.generate',
      label: 'AI Budget & Spending Advisor',
      modelName: 'gpt-4o-mini',
      source: 'cloud',
      posture: 'cloud-configured',
      ready: true,
    };
    const unsetSlot: NimiShellSlotState = {
      slotId: 'ocr',
      capabilityContract: 'document.ocr',
      label: 'Receipt Scanner (OCR)',
      modelName: '',
      source: 'unset',
      posture: 'unset',
      ready: false,
    };

    const fakeShell = Object.assign(new EventTarget(), {
      scope: null,
      getSlotState: (slotId: string) =>
        slotId === 'advisor' ? readySlot : unsetSlot,
    }) as unknown as NimiShellElement;
    setNimiShellOverride(fakeShell);

    expect(isNimiSlotReady(readySlot)).toBe(true);
    expect(isNimiSlotReady(unsetSlot)).toBe(false);
    expect(isNimiSlotReady(null)).toBe(false);
    expect(isNimiSlotConfigured('advisor')).toBe(true);
    expect(isNimiSlotConfigured('ocr')).toBe(false);
  });
});

describe('Nimi AI Advisor (text.generate) & Receipt Parser', () => {
  it('returns blocked cleanly when disconnected without throwing', async () => {
    const requireSpy = vi.fn(async () => createBlockedResult('advisor'));
    setNimiRuntimeOverride(requireSpy);

    const result = await runBudgetInsightsStream({
      snapshot: SAMPLE_BUDGET_SNAPSHOT,
    });

    expect(requireSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ai',
        slotId: 'advisor',
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok && 'blocked' in result) {
      expect(result.blocked.reasonCode).toBe(NIMI_CONNECTION_REQUIRED_REASON_CODE);
      expect(result.blocked.slotId).toBe('advisor');
    } else {
      throw new Error('Expected blocked result');
    }
  });

  it('streams monthly budget insights and formats overspent categories clearly', async () => {
    const summaryText = formatBudgetSummaryForAdvisor(SAMPLE_BUDGET_SNAPSHOT);
    expect(summaryText).toContain('Groceries');
    expect(summaryText).toContain('[OVERSPENT]');
    expect(summaryText).toContain('Trader Joes #102');

    const { scope } = createMockScope({
      streamEvents: [
        {
          type: 'delta',
          sequence: '1',
          traceId: 't-1',
          itemIndex: 0,
          text: '**Monthly Snapshot**\n',
        },
        {
          type: 'delta',
          sequence: '2',
          traceId: 't-1',
          itemIndex: 0,
          text: 'Groceries is overspent by 85.25.',
        },
        {
          type: 'completed',
          sequence: '3',
          traceId: 't-1',
          finishReason: 'stop',
        },
      ],
    });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const chunks: string[] = [];
    const result = await runBudgetInsightsStream({
      snapshot: SAMPLE_BUDGET_SNAPSHOT,
      question: 'Where did I overspend?',
      onDelta: delta => chunks.push(delta),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('Groceries is overspent by 85.25.');
      expect(chunks).toHaveLength(2);
    }
  });

  it('cancels an active AI stream immediately when aborted', async () => {
    const cancelSpy = vi.fn();
    const abortController = new AbortController();
    const { scope } = createMockScope({
      onStreamCancel: cancelSpy,
      streamEvents: [
        {
          type: 'delta',
          sequence: '1',
          traceId: 't-cancel',
          itemIndex: 0,
          text: 'Partial chunk...',
        },
        {
          type: 'delta',
          sequence: '2',
          traceId: 't-cancel',
          itemIndex: 0,
          text: 'Should not arrive',
        },
      ],
    });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const result = await runBudgetInsightsStream({
      snapshot: SAMPLE_BUDGET_SNAPSHOT,
      signal: abortController.signal,
      onDelta: () => {
        abortController.abort();
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok && 'cancelled' in result) {
      expect(result.cancelled).toBe(true);
      expect(cancelSpy).toHaveBeenCalled();
    } else {
      throw new Error('Expected cancelled stream result');
    }
  });

  it('parses receipt text via advisor and maps category suggestion to matching Actual category ID', async () => {
    const { scope } = createMockScope({
      streamEvents: [
        {
          type: 'delta',
          sequence: '1',
          traceId: 't-parse',
          itemIndex: 0,
          text: '```json\n{"payee":"Trader Joe\'s","date":"2026-12-15","amount":54.89,"isInflow":false,"categorySuggestion":"Groceries","notes":"Receipt #8841"}\n```',
        },
        {
          type: 'completed',
          sequence: '2',
          traceId: 't-parse',
          finishReason: 'stop',
        },
      ],
    });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const result = await parseReceiptOrBankText({
      rawText: 'TRADER JOES 12/15/2026 TOTAL $54.89',
      defaultDate: '2026-12-18',
      categories: SAMPLE_BUDGET_SNAPSHOT.categories,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.draft.payee).toBe("Trader Joe's");
      expect(result.draft.date).toBe('2026-12-15');
      expect(result.draft.amount).toBe(54.89);
      expect(result.draft.isInflow).toBe(false);
      expect(result.draft.matchedCategoryId).toBe('cat-groceries');
    }
  });

  it('validates category suggestions against real category IDs and rejects hallucinated IDs', () => {
    const parsed = parseCategorySuggestionsJson(
      '```json\n[{"transactionId":"tx-1","categoryId":"cat-groceries","reason":"Grocery store"},{"transactionId":"tx-999","categoryId":"cat-groceries","reason":"Fake tx"},{"transactionId":"tx-1","categoryId":"cat-nonexistent","reason":"Duplicate"}]\n```',
      SAMPLE_BUDGET_SNAPSHOT.categories,
      SAMPLE_BUDGET_SNAPSHOT.uncategorized,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].transactionId).toBe('tx-1');
    expect(parsed[0].categoryId).toBe('cat-groceries');

    const fallbackDraft = parseTransactionDraftJson(
      '{"payee":"Coffee Shop","date":"invalid-date","amount":"$6.50","isInflow":false,"categorySuggestion":"Dining Out","notes":"Latte"}',
      {
        defaultDate: '2026-12-18',
        categories: SAMPLE_BUDGET_SNAPSHOT.categories,
      },
    );
    expect(fallbackDraft.date).toBe('2026-12-18');
    expect(fallbackDraft.amount).toBe(6.5);
    expect(fallbackDraft.matchedCategoryId).toBe('cat-dining');
  });
});

describe('Nimi Receipt Scanner (document.ocr)', () => {
  it('reconstructs multi-line receipt text sorted by block, line, and x1 coordinate', () => {
    const text = reconstructOcrText({
      imageArtifactId: 'art-1',
      width: 500,
      height: 800,
      words: [
        {
          text: '$18.40',
          blockIndex: 1,
          lineIndex: 0,
          box: { x1: 200, y1: 100, x2: 260, y2: 120 },
        },
        {
          text: 'TOTAL',
          blockIndex: 1,
          lineIndex: 0,
          box: { x1: 20, y1: 100, x2: 80, y2: 120 },
        },
        {
          text: 'MARKET',
          blockIndex: 0,
          lineIndex: 0,
          box: { x1: 90, y1: 10, x2: 160, y2: 30 },
        },
        {
          text: 'FRESH',
          blockIndex: 0,
          lineIndex: 0,
          box: { x1: 10, y1: 10, x2: 80, y2: 30 },
        },
      ],
    });
    expect(text).toBe('FRESH MARKET\nTOTAL $18.40');
  });

  it('uploads receipt image, runs document-ocr job on slot "ocr", and returns reconstructed text', async () => {
    const { scope } = createMockScope();
    const requireSpy = vi.fn(async () => ({ ok: true as const, scope }));
    setNimiRuntimeOverride(requireSpy);

    const progressUpdates: number[] = [];
    const result = await runReceiptOcr({
      imageBytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      mimeType: 'image/png',
      onProgress: p => progressUpdates.push(p.progressPercent),
    });

    expect(requireSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai', slotId: 'ocr' }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output.text).toBe('WHOLE FOODS\nTOTAL $42.75');
      expect(result.output.wordCount).toBe(4);
      expect(progressUpdates).toContain(100);
    }
  });

  it('rejects unsupported MIME formats before invoking Runtime', async () => {
    const requireSpy = vi.fn();
    setNimiRuntimeOverride(requireSpy);

    const result = await runReceiptOcr({
      imageBytes: new Uint8Array([1, 2, 3]),
      mimeType: 'application/pdf',
    });

    expect(requireSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok && 'error' in result) {
      expect(result.error.message).toContain('Unsupported receipt image format');
    }
  });
});

describe('Nimi PC Budget Archive Backups (storage.assets + SHA-256 integrity)', () => {
  it('saves, verifies SHA-256 on download, detects corruption fail-closed, and deletes cleanly', async () => {
    const storage = createMemoryStorage();
    const { scope } = createMockScope({ storage });
    setNimiRuntimeOverride(async () => ({ ok: true, scope }));

    const zipBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4, 5, 6]);
    const saveRes = await saveBudgetBackupToNimiPC({
      budgetId: 'b-main',
      budgetName: 'Family 2026',
      zipBytes,
      note: 'Before year-end close',
    });

    expect(saveRes.ok).toBe(true);
    if (!saveRes.ok) {
      throw new Error('Expected backup save success');
    }
    const meta = saveRes.data.saved;
    expect(meta.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(meta.sizeBytes).toBe(zipBytes.byteLength);
    expect(storage.jsonDocs.has(NIMI_BACKUPS_INDEX_PATH)).toBe(true);

    // Download verifies integrity cleanly
    const downloadOk = await downloadBudgetBackupFromNimiPC(meta);
    expect(downloadOk.ok).toBe(true);
    if (downloadOk.ok) {
      expect(Array.from(downloadOk.data.zipBytes)).toEqual(Array.from(zipBytes));
    }

    // Tamper stored asset bytes -> download MUST fail closed with SHA-256 mismatch
    const stored = storage.assets.get(meta.assetPath);
    expect(stored).toBeDefined();
    if (stored) {
      stored.bytes = new Uint8Array([80, 75, 3, 4, 99, 99, 99, 99, 99, 99]);
    }
    const tampered = await downloadBudgetBackupFromNimiPC(meta);
    expect(tampered.ok).toBe(false);
    if (!tampered.ok && 'error' in tampered) {
      expect(tampered.error.message).toContain('Backup integrity mismatch');
    }

    // Delete removes asset + index entry
    const deleted = await deleteBudgetBackupFromNimiPC(meta);
    expect(deleted.ok).toBe(true);
    if (deleted.ok) {
      expect(deleted.data).toHaveLength(0);
    }
    expect(storage.assets.has(meta.assetPath)).toBe(false);
  });

  it('uses official isNimiStorageNotFoundError for Electron and gRPC not-found shapes and rethrows real errors', async () => {
    // 1. Electron BridgeError shape ({ code: 'not-found' })
    const electronNotFoundStorage = createMemoryStorage();
    electronNotFoundStorage.client.readJson = vi.fn(async () => {
      const err = new Error('missing file') as Error & { code?: string };
      err.code = 'not-found';
      throw err;
    });
    const electronScope = createMockScope({
      storage: electronNotFoundStorage,
    }).scope;
    await expect(listNimiBackupsPassive(electronScope)).resolves.toEqual([]);

    // 2. Remote / gRPC shape ({ reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' })
    const grpcNotFoundStorage = createMemoryStorage();
    grpcNotFoundStorage.client.readJson = vi.fn(async () => {
      const err = new Error('rpc failed') as Error & { reasonCode?: string };
      err.reasonCode = 'APP_STORAGE_ENTRY_NOT_FOUND';
      throw err;
    });
    const grpcScope = createMockScope({
      storage: grpcNotFoundStorage,
    }).scope;
    await expect(listNimiBackupsPassive(grpcScope)).resolves.toEqual([]);

    // 3. Non-not-found errors MUST NOT be swallowed
    const permissionDeniedStorage = createMemoryStorage();
    permissionDeniedStorage.client.readJson = vi.fn(async () => {
      const err = new Error('Access denied') as Error & {
        reasonCode?: string;
      };
      err.reasonCode = 'APP_STORAGE_PERMISSION_DENIED';
      throw err;
    });
    const deniedScope = createMockScope({
      storage: permissionDeniedStorage,
    }).scope;
    await expect(listNimiBackupsPassive(deniedScope)).rejects.toThrow(
      'Access denied',
    );
  });

  it('returns connection-required quietly for storage and OCR actions when disconnected', async () => {
    const blockedStorage = createBlockedResult(undefined, 'disconnected');
    setNimiRuntimeOverride(async () => blockedStorage);

    const listRes = await listNimiBackupsOnDemand();
    expect(listRes.ok).toBe(false);
    if (!listRes.ok && 'blocked' in listRes) {
      expect(isNimiConnectionRequiredResult(listRes.blocked)).toBe(true);
    } else {
      throw new Error('Expected blocked result for listNimiBackupsOnDemand');
    }

    const blockedOcr = createBlockedResult('ocr', 'slot-unconfigured');
    setNimiRuntimeOverride(async () => blockedOcr);

    const ocrRes = await runReceiptOcr({
      imageBytes: new Uint8Array([137, 80, 78, 71]),
      mimeType: 'image/png',
    });
    expect(ocrRes.ok).toBe(false);
    if (!ocrRes.ok && 'blocked' in ocrRes) {
      expect(isNimiConnectionRequiredResult(ocrRes.blocked)).toBe(true);
      expect(ocrRes.blocked.slotId).toBe('ocr');
    } else {
      throw new Error('Expected blocked result for runReceiptOcr');
    }
  });

  it('renders custom <nimi-model-pill> slot attributes cleanly in JSX', () => {
    const { container } = render(
      <div>
        <nimi-model-pill slot-id="advisor" />
        <nimi-model-pill slot-id="ocr" />
      </div>,
    );
    const pills = container.querySelectorAll('nimi-model-pill');
    expect(pills).toHaveLength(2);
    expect(pills[0].getAttribute('slot-id')).toBe('advisor');
    expect(pills[1].getAttribute('slot-id')).toBe('ocr');
  });
});

function createSignedInSnapshot(options: {
  readonly identityViewKey: string;
  readonly accountId: string;
  readonly scope: NimiAppScope | null;
  readonly webViewKey?: string | null;
  readonly runtimeStatus?: 'connected' | 'recovering' | 'disconnected';
  readonly runtimeReason?: 'manual-disconnect' | 'signed-out';
  readonly pendingRevocation?: boolean;
  readonly issueReasonCode?: string;
}): NimiAppSessionSnapshot {
  const identityAbort = new AbortController();
  const runtimeStatus =
    options.runtimeStatus ?? (options.scope ? 'connected' : 'disconnected');
  return {
    identity: {
      status: 'signed-in',
      user: { displayName: options.accountId, accountId: options.accountId },
      viewKey: options.identityViewKey,
      signal: identityAbort.signal,
    },
    runtime:
      runtimeStatus === 'connected' && options.scope
        ? { status: 'connected', scope: options.scope }
        : runtimeStatus === 'recovering'
          ? { status: 'recovering' }
          : {
              status: 'disconnected',
              ...(options.runtimeReason
                ? { reason: options.runtimeReason }
                : {}),
            },
    busy: 'none',
    issue: options.issueReasonCode
      ? {
          area: 'runtime',
          message: options.issueReasonCode,
          reasonCode: options.issueReasonCode,
        }
      : null,
    pendingRevocation: options.pendingRevocation ?? false,
    webView: options.webViewKey
      ? { viewKey: options.webViewKey, scope: options.scope }
      : null,
  };
}

function createSignedOutSnapshot(options?: {
  readonly explicitReason?: boolean;
  readonly busy?: 'none' | 'sign-out';
  readonly pendingRevocation?: boolean;
  readonly issueReasonCode?: string;
}): NimiAppSessionSnapshot {
  return {
    identity: { status: 'signed-out' },
    runtime: {
      status: 'disconnected',
      ...(options?.explicitReason ? { reason: 'signed-out' as const } : {}),
    },
    busy: options?.busy ?? 'none',
    issue: options?.issueReasonCode
      ? {
          area: 'identity',
          message: options.issueReasonCode,
          reasonCode: options.issueReasonCode,
        }
      : null,
    pendingRevocation: options?.pendingRevocation ?? false,
    webView: null,
  };
}

type MutableMockShell = EventTarget & {
  scope: NimiAppScope | null;
  snapshot: NimiAppSessionSnapshot;
  openCenter: ReturnType<typeof vi.fn>;
};

function createMutableMockShell(
  initialSnapshot: NimiAppSessionSnapshot,
  initialScope: NimiAppScope | null = null,
): MutableMockShell {
  return Object.assign(new EventTarget(), {
    scope: initialScope,
    snapshot: initialSnapshot,
    openCenter: vi.fn(),
  });
}

function createDrawerTestStore(budget?: {
  readonly id: string;
  readonly budgetName: string;
}) {
  const queryClient = createTestQueryClient();
  const store = configureTestAppStore({
    queryClient,
  });
  if (budget) {
    store.dispatch(
      mergeLocalPrefs({
        id: budget.id,
        budgetName: budget.budgetName,
      }),
    );
  }
  return { store, queryClient };
}

describe('Hosted Web & Desktop @nimiplatform/app-shell@0.27.0 viewKey & state-change regressions', () => {
  it('resolves stable webView.viewKey on Hosted Web, scope.viewKey on Desktop, and never bleeds foreign retained webView', () => {
    const { scope: scope1 } = createMockScope({ viewKey: 'connection-1' });
    const { scope: scope2 } = createMockScope({ viewKey: 'connection-2' });

    const hostedSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope1,
      webViewKey: 'web-1-1',
    });
    const hostedShell = createMutableMockShell(hostedSnapshot, scope1);

    expect(
      resolveActiveNimiViewKey(
        scope1,
        hostedShell as unknown as NimiShellElement,
      ),
    ).toBe('web-1-1');

    // Foreign scope2 MUST NOT pick up scope1's webView ('web-1-1')
    expect(
      resolveActiveNimiViewKey(
        scope2,
        hostedShell as unknown as NimiShellElement,
      ),
    ).toBe('connection-2');

    // Stale retained disconnected webView (scope: null) MUST NOT bleed into live scope2
    const retainedOtherShell = createMutableMockShell(
      createSignedInSnapshot({
        identityViewKey: 'identity-1',
        accountId: 'acct-alice',
        scope: null,
        webViewKey: 'web-1-1',
        runtimeStatus: 'recovering',
      }),
      null,
    );
    expect(
      resolveActiveNimiViewKey(
        scope2,
        retainedOtherShell as unknown as NimiShellElement,
      ),
    ).toBe('connection-2');

    // Desktop (webView === null) uses scope.viewKey
    const desktopShell = createMutableMockShell(
      createSignedInSnapshot({
        identityViewKey: 'identity-1',
        accountId: 'acct-desktop',
        scope: scope1,
        webViewKey: null,
      }),
      scope1,
    );
    expect(
      resolveActiveNimiViewKey(
        scope1,
        desktopShell as unknown as NimiShellElement,
      ),
    ).toBe('connection-1');
  });

  it('handles Hosted Web late attach / nimi:ready and full Refresh/Save/Restore/Delete PC Backup lifecycle with distinct app-shell@0.27.0 keys', async () => {
    const storage = createMemoryStorage();
    const { scope: scope1 } = createMockScope({
      viewKey: 'connection-1',
      storage,
    });
    const connectedSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope1,
      webViewKey: 'web-1-1',
    });

    // Late attach: shell starts disconnected when NimiSessionBridge mounts, then emits nimi:ready
    const fakeShell = createMutableMockShell(createSignedOutSnapshot(), null);
    setNimiShellOverride(fakeShell as unknown as NimiShellElement);
    setNimiRuntimeOverride(async () => ({ ok: true, scope: scope1 }));

    const exportZipBytes = new Uint8Array([80, 75, 3, 4, 10, 20, 30, 40]);
    const importBudgetSpy = vi.fn(async () => ({}));
    await installMockActualHandlers({
      'export-budget': async () => ({ data: exportZipBytes }),
      'import-budget': importBudgetSpy,
      'close-budget': async () => ({}),
      'get-budgets': async () => [],
      'get-remote-files': async () => [],
      'load-prefs': async () => ({
        id: 'budget-hosted-1',
        budgetName: 'Hosted Family',
      }),
      'load-global-prefs': async () => ({}),
      'preferences/get': async () => ({}),
      'api/budget-month': async () => ({
        month: '2026-12',
        totalIncome: 0,
        totalBudgeted: 0,
        totalSpent: 0,
        toBudget: 0,
        categoryGroups: [],
      }),
      'get-accounts': async () => [],
      'get-categories': async () => ({ grouped: [], list: [] }),
      query: async () => ({ data: [], dependencies: [] }),
    });

    const { store, queryClient } = createDrawerTestStore({
      id: 'budget-hosted-1',
      budgetName: 'Hosted Family',
    });

    openNimiAssistant('backups');
    render(
      <TestProviders store={store} queryClient={queryClient}>
        <MemoryRouter>
          <NimiSessionBridge />
          <NimiAssistantDrawer />
        </MemoryRouter>
      </TestProviders>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Emit nimi:ready with distinct identity-1 / web-1-1 / connection-1 keys
    fakeShell.scope = scope1;
    fakeShell.snapshot = connectedSnapshot;
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:ready', {
          detail: {
            shell: fakeShell as unknown as NimiShellElement,
            snapshot: connectedSnapshot,
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must seed stable web-1-1, NOT connection-1 or identity-1
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');

    // 1. Save Backup to Nimi PC via drawer button
    fireEvent.click(
      screen.getByRole('button', { name: 'Save Backup to Nimi PC' }),
    );
    await waitFor(() => {
      expect(getNimiSessionState().backups).toHaveLength(1);
    });
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().lastConfirmedBackupAt).not.toBeNull();
    expect(
      screen.getByText(/Saved verified backup/i),
    ).toBeTruthy();

    // 2. Refresh List via drawer button
    fireEvent.click(screen.getByRole('button', { name: 'Refresh List' }));
    await waitFor(() => {
      expect(getNimiSessionState().backupsLoading).toBe(false);
    });
    expect(getNimiSessionState().backups).toHaveLength(1);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');

    // 3. Restore Backup via drawer button (two-step confirm) — MUST NOT false-cancel on Hosted Web
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }));
    await waitFor(() => {
      expect(
        screen.getByText(/Restored "Hosted Family" after SHA-256/i),
      ).toBeTruthy();
    });
    expect(importBudgetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'Hosted Family.zip',
        type: 'actual',
      }),
    );

    // 4. Delete Backup via drawer button
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(getNimiSessionState().backups).toHaveLength(0);
    });

    // 5. Refresh whose response is rejected by applyNimiBackupsForViewKey MUST still clear backupsLoading in finally
    const foreignStorage = createMemoryStorage();
    const { scope: staleScope } = createMockScope({
      viewKey: 'connection-foreign',
      storage: foreignStorage,
    });
    setNimiRuntimeOverride(async () => ({ ok: true, scope: staleScope }));
    // Seed a backup in foreignStorage so we also assert it NEVER overwrites active backups
    await saveBudgetBackupToNimiPC({
      budgetId: 'b-foreign',
      budgetName: 'Foreign Account Budget',
      zipBytes: new Uint8Array([80, 75, 3, 4, 99, 99]),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh List' }));
    await waitFor(() => {
      expect(getNimiSessionState().backupsLoading).toBe(false);
    });
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups).toEqual([]);
  });

  it('seeds stable webView.viewKey on initial passive hydration when shell.scope is already connected', async () => {
    const storage = createMemoryStorage();
    const { scope: scope1 } = createMockScope({
      viewKey: 'connection-1',
      storage,
    });
    const snapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope1,
      webViewKey: 'web-1-1',
    });
    const fakeShell = createMutableMockShell(snapshot, scope1);
    setNimiShellOverride(fakeShell as unknown as NimiShellElement);

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
  });

  it('preserves backups without false account-switch abort across Hosted Web retained transient disconnect and reconnect (connection-1 -> connection-2)', async () => {
    const storage = createMemoryStorage();
    const { scope: scope1, abortController: abort1 } = createMockScope({
      viewKey: 'connection-1',
      storage,
    });
    const { scope: scope2 } = createMockScope({
      viewKey: 'connection-2',
      storage,
    });

    const connected1 = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope1,
      webViewKey: 'web-1-1',
    });
    const fakeShell = createMutableMockShell(connected1, scope1);
    setNimiShellOverride(fakeShell as unknown as NimiShellElement);
    setNimiRuntimeOverride(async () => ({ ok: true, scope: scope1 }));

    const saved1 = await saveBudgetBackupToNimiPC({
      budgetId: 'b-1',
      budgetName: 'Alice Budget',
      zipBytes: new Uint8Array([80, 75, 3, 4, 1, 2]),
    });
    expect(saved1.ok).toBe(true);
    if (saved1.ok) {
      expect(saved1.viewKey).toBe('web-1-1');
    }

    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Budget',
    ]);
    const epochBeforeDrop = getNimiSessionState().privateResetEpoch;

    // Transient disconnect: scope becomes null, webView retained as 'web-1-1'
    const taskDuringDrop = vi.fn();
    nimiActiveTasks.register(taskDuringDrop);
    abort1.abort('transient-disconnect');
    const recoveringSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: null,
      webViewKey: 'web-1-1',
      runtimeStatus: 'recovering',
    });
    fakeShell.scope = null;
    fakeShell.snapshot = recoveringSnapshot;

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:disconnected', {
          detail: { manual: false, retained: true },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: 'web-1-1',
            retained: true,
            reason: 'transient-disconnect',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: recoveringSnapshot },
        }),
      );
      await Promise.resolve();
    });

    expect(taskDuringDrop).toHaveBeenCalledTimes(1);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Budget',
    ]);
    expect(getNimiSessionState().privateResetEpoch).toBe(epochBeforeDrop);

    // Reconnect with new connection-2 under the SAME stable web-1-1
    const connected2 = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope2,
      webViewKey: 'web-1-1',
    });
    fakeShell.scope = scope2;
    fakeShell.snapshot = connected2;
    setNimiRuntimeOverride(async () => ({ ok: true, scope: scope2 }));

    const sentinelTask = vi.fn();
    nimiActiveTasks.register(sentinelTask);

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: scope2,
            viewKey: 'web-1-1',
            retained: true,
            reason: 'connected',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: connected2 },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must NOT treat connection-1 -> connection-2 under web-1-1 as an account switch
    expect(sentinelTask).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Budget',
    ]);

    // Subsequent on-demand refresh with connection-2 resolves web-1-1 and applies cleanly
    const refreshed = await listNimiBackupsOnDemand();
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(refreshed.viewKey).toBe('web-1-1');
      expect(
        applyNimiBackupsForViewKey({
          viewKey: refreshed.viewKey,
          startedWithViewKey: 'web-1-1',
          backups: refreshed.data,
          scopeSignal: refreshed.scopeSignal,
        }),
      ).toBe(true);
    }
  });

  it('aborts in-flight work and isolates backups on Hosted Web cross-account switch (web-1-1 -> web-2-1)', async () => {
    const aliceStorage = createMemoryStorage();
    const bobStorage = createMemoryStorage();
    const { scope: aliceScope, abortController: aliceAbort } = createMockScope({
      viewKey: 'connection-1',
      storage: aliceStorage,
    });
    const { scope: bobScope } = createMockScope({
      viewKey: 'connection-2',
      storage: bobStorage,
    });

    const aliceSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: aliceScope,
      webViewKey: 'web-1-1',
    });
    const fakeShell = createMutableMockShell(aliceSnapshot, aliceScope);
    setNimiShellOverride(fakeShell as unknown as NimiShellElement);

    setNimiRuntimeOverride(async () => ({ ok: true, scope: aliceScope }));
    const aliceSaved = await saveBudgetBackupToNimiPC({
      budgetId: 'b-alice',
      budgetName: 'Alice Private Budget',
      zipBytes: new Uint8Array([80, 75, 3, 4, 7, 8]),
    });
    expect(aliceSaved.ok).toBe(true);
    if (aliceSaved.ok) {
      expect(aliceSaved.viewKey).toBe('web-1-1');
    }

    const bobSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-2',
      accountId: 'acct-bob',
      scope: bobScope,
      webViewKey: 'web-2-1',
    });
    // Seed Bob storage
    fakeShell.scope = bobScope;
    fakeShell.snapshot = bobSnapshot;
    setNimiRuntimeOverride(async () => ({ ok: true, scope: bobScope }));
    const bobSaved = await saveBudgetBackupToNimiPC({
      budgetId: 'b-bob',
      budgetName: 'Bob Private Budget',
      zipBytes: new Uint8Array([80, 75, 3, 4, 9, 10]),
    });
    expect(bobSaved.ok).toBe(true);
    if (bobSaved.ok) {
      expect(bobSaved.viewKey).toBe('web-2-1');
    }

    // Mount bridge starting on Alice (web-1-1)
    fakeShell.scope = aliceScope;
    fakeShell.snapshot = aliceSnapshot;
    render(<NimiSessionBridge />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Alice Private Budget',
    ]);

    // Switch to Bob (web-2-1)
    const aliceTask = vi.fn();
    nimiActiveTasks.register(aliceTask);
    aliceAbort.abort('session-changed');
    fakeShell.scope = bobScope;
    fakeShell.snapshot = bobSnapshot;

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: bobScope,
            viewKey: 'web-2-1',
            retained: false,
            reason: 'session-changed',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: bobSnapshot },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(aliceTask).toHaveBeenCalledTimes(1);
    expect(getNimiSessionState().viewKey).toBe('web-2-1');
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Bob Private Budget',
    ]);

    // Stale Alice apply MUST be rejected
    if (aliceSaved.ok) {
      expect(
        applyNimiBackupsForViewKey({
          viewKey: aliceSaved.viewKey,
          startedWithViewKey: 'web-1-1',
          backups: aliceSaved.data.backups,
        }),
      ).toBe(false);
    }
    expect(getNimiSessionState().backups.map(b => b.budgetName)).toEqual([
      'Bob Private Budget',
    ]);
  });

  it('clears revocation lock and resets drawer backup UI via nimi:state-change explicit signed-out after manual-disconnect or revoked, while keeping pendingRevocation locked and Desktop same-tick consistent', async () => {
    const storage = createMemoryStorage();
    const { scope: scope1 } = createMockScope({
      viewKey: 'connection-1',
      storage,
    });
    const connectedSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: scope1,
      webViewKey: 'web-1-1',
    });
    const fakeShell = createMutableMockShell(connectedSnapshot, scope1);
    setNimiShellOverride(fakeShell as unknown as NimiShellElement);
    setNimiRuntimeOverride(async () => ({ ok: true, scope: scope1 }));

    await saveBudgetBackupToNimiPC({
      budgetId: 'b-1',
      budgetName: 'Alice Ledger',
      zipBytes: new Uint8Array([80, 75, 3, 4, 1, 2]),
    });

    await installMockActualHandlers({
      'api/budget-month': async () => ({
        month: '2026-12',
        totalIncome: 0,
        totalBudgeted: 0,
        totalSpent: 0,
        toBudget: 0,
        categoryGroups: [],
      }),
      'get-accounts': async () => [],
      'get-categories': async () => ({ grouped: [], list: [] }),
      query: async () => ({ data: [], dependencies: [] }),
    });
    const { store, queryClient } = createDrawerTestStore({
      id: 'b-1',
      budgetName: 'Alice Ledger',
    });

    openNimiAssistant('backups');
    render(
      <TestProviders store={store} queryClient={queryClient}>
        <MemoryRouter>
          <NimiSessionBridge />
          <NimiAssistantDrawer />
        </MemoryRouter>
      </TestProviders>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getNimiSessionState().backups).toHaveLength(1);

    // 1. manual-disconnect -> nimi:scope-change + nimi:disconnected + nimi:state-change
    const manualDisconnectSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-1',
      accountId: 'acct-alice',
      scope: null,
      webViewKey: null,
      runtimeStatus: 'disconnected',
      runtimeReason: 'manual-disconnect',
    });
    fakeShell.scope = null;
    fakeShell.snapshot = manualDisconnectSnapshot;

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: 'manual-disconnect',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:disconnected', {
          detail: { manual: true, retained: false },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: manualDisconnectSnapshot },
        }),
      );
      await Promise.resolve();
    });

    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);
    expect(getNimiSessionState().revocationLocked).toBe(false);
    const epochAfterManualDisconnect = getNimiSessionState().privateResetEpoch;
    expect(epochAfterManualDisconnect).toBe(1);

    // Trigger an account-scoped backup error in the drawer WHILE viewKey is ALREADY null
    setNimiRuntimeOverride(async () => {
      throw new Error('Stale backup error before sign-out');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh List' }));
    await waitFor(() => {
      expect(
        screen.getByText('Stale backup error before sign-out'),
      ).toBeTruthy();
    });

    // Now emit nimi:state-change-ONLY explicit signed-out (scope & viewKey were already null!)
    const explicitSignedOut = createSignedOutSnapshot({
      explicitReason: true,
      busy: 'sign-out',
    });
    fakeShell.snapshot = explicitSignedOut;

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: explicitSignedOut },
        }),
      );
      await Promise.resolve();
    });

    expect(getNimiSessionState().revocationLocked).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().privateResetEpoch).toBe(
      epochAfterManualDisconnect + 1,
    );
    await waitFor(() => {
      expect(
        screen.queryByText('Stale backup error before sign-out'),
      ).toBeNull();
    });

    // 2. Reconnect, then revoke (unexpected sign-out: nimi:revoked + nimi:scope-change + same-tick nimi:state-change)
    const { scope: scope2 } = createMockScope({
      viewKey: 'connection-2',
      storage,
    });
    const reconnectedSnapshot = createSignedInSnapshot({
      identityViewKey: 'identity-2',
      accountId: 'acct-alice',
      scope: scope2,
      webViewKey: 'web-2-1',
    });
    fakeShell.scope = scope2;
    fakeShell.snapshot = reconnectedSnapshot;
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: scope2,
            viewKey: 'web-2-1',
            retained: false,
            reason: 'connected',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: reconnectedSnapshot },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNimiSessionState().viewKey).toBe('web-2-1');
    expect(getNimiSessionState().revocationLocked).toBe(false);

    const unexpectedRevokeSnapshot = createSignedOutSnapshot({
      explicitReason: false,
    });
    fakeShell.scope = null;
    fakeShell.snapshot = unexpectedRevokeSnapshot;

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:revoked', {
          detail: { reasonCode: undefined },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: 'revoked',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: unexpectedRevokeSnapshot },
        }),
      );
      await Promise.resolve();
    });

    // Same-tick nimi:state-change MUST NOT clear revocation lock
    expect(getNimiSessionState().revocationLocked).toBe(true);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);
    const epochAfterRevoke = getNimiSessionState().privateResetEpoch;

    // Stale apply MUST fail while revocation-locked
    expect(
      applyNimiBackupsForViewKey({
        viewKey: 'web-2-1',
        startedWithViewKey: null,
        backups: [],
      }),
    ).toBe(false);

    // Failed server revocation (pendingRevocation: true WITH explicit signed-out) MUST stay locked!
    const failedServerRevocation = createSignedOutSnapshot({
      explicitReason: true,
      pendingRevocation: true,
      issueReasonCode: 'REALM_UNAVAILABLE',
    });
    fakeShell.snapshot = failedServerRevocation;
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: failedServerRevocation },
        }),
      );
      await Promise.resolve();
    });
    expect(getNimiSessionState().revocationLocked).toBe(true);

    // Trigger drawer backup error while revoked & viewKey === null
    setNimiRuntimeOverride(async () => {
      throw new Error('Error shown while revoked');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh List' }));
    await waitFor(() => {
      expect(screen.getByText('Error shown while revoked')).toBeTruthy();
    });

    // Successful nimi:state-change-ONLY explicit signed-out (pendingRevocation: false) clears lock & UI error!
    const completedExplicitSignOut = createSignedOutSnapshot({
      explicitReason: true,
      pendingRevocation: false,
    });
    fakeShell.snapshot = completedExplicitSignOut;
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: completedExplicitSignOut },
        }),
      );
      await Promise.resolve();
    });

    expect(getNimiSessionState().revocationLocked).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);
    expect(getNimiSessionState().privateResetEpoch).toBe(epochAfterRevoke + 1);
    await waitFor(() => {
      expect(screen.queryByText('Error shown while revoked')).toBeNull();
    });

    // 3. Desktop (webView === null) same-tick nimi:scope-change + nimi:state-change has NO double-clear or spurious account-switch
    const { scope: desktopScope } = createMockScope({
      viewKey: 'connection-10',
      storage,
    });
    const desktopConnected = createSignedInSnapshot({
      identityViewKey: 'identity-10',
      accountId: 'acct-desktop',
      scope: desktopScope,
      webViewKey: null,
    });
    fakeShell.scope = desktopScope;
    fakeShell.snapshot = desktopConnected;

    const desktopTask = vi.fn();
    nimiActiveTasks.register(desktopTask);

    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: desktopScope,
            viewKey: 'connection-10',
            retained: false,
            reason: 'connected',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: desktopConnected },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(desktopTask).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('connection-10');
    expect(getNimiSessionState().backups).toHaveLength(1);
    const epochBeforeDesktopSignOut = getNimiSessionState().privateResetEpoch;

    // Desktop direct sign-out: scope-change + same-tick state-change increments privateResetEpoch ONCE
    const desktopSignedOut = createSignedOutSnapshot({ explicitReason: true });
    fakeShell.scope = null;
    fakeShell.snapshot = desktopSignedOut;
    await act(async () => {
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: 'signed-out',
          },
        }),
      );
      fakeShell.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: desktopSignedOut },
        }),
      );
      await Promise.resolve();
    });

    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().backups).toEqual([]);
    expect(getNimiSessionState().revocationLocked).toBe(false);
    expect(getNimiSessionState().privateResetEpoch).toBe(
      epochBeforeDesktopSignOut + 1,
    );
  });
});
