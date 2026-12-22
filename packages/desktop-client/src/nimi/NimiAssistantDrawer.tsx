import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { Button, ButtonWithLoading } from '@actual-app/components/button';
import { Input } from '@actual-app/components/input';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import { send } from '@actual-app/core/platform/client/connection';
import * as monthUtils from '@actual-app/core/shared/months';
import { amountToInteger } from '@actual-app/core/shared/util';
import { useQueryClient } from '@tanstack/react-query';

import { closeBudget, loadAllFiles } from '#budgetfiles/budgetfilesSlice';
import { useMetadataPref } from '#hooks/useMetadataPref';
import { useNavigate } from '#hooks/useNavigate';
import { addNotification } from '#notifications/notificationsSlice';
import { loadPrefs } from '#prefs/prefsSlice';
import { useDispatch } from '#redux';

import {
  NON_ADVISORY_DISCLAIMER,
  parseReceiptOrBankText,
  runBudgetInsightsStream,
  runUncategorizedCategorySuggestions,
  type CategorySuggestionItem,
} from './advisor-ai';
import {
  formatBudgetSummaryForAdvisor,
  formatMoneyCents,
  loadActiveBudgetContext,
  type MonthlyBudgetContextSnapshot,
} from './budget-context';
import {
  deleteBudgetBackupFromNimiPC,
  downloadBudgetBackupFromNimiPC,
  listNimiBackupsOnDemand,
  saveBudgetBackupToNimiPC,
  type NimiBudgetBackupMeta,
} from './pc-backup';
import { runReceiptOcr, type ReceiptOcrProgress } from './receipt-ocr';
import {
  applyNimiBackupsForViewKey,
  closeNimiAssistant,
  getNimiSessionState,
  setNimiAssistantTab,
  setNimiSessionState,
  useNimiSessionState,
  type NimiAssistantTab,
} from './session-state';

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatIsoTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function toUint8Array(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error('Unexpected binary export payload from Actual.');
}

interface EditableDraftState {
  accountId: string;
  date: string;
  payee: string;
  amount: string;
  isInflow: boolean;
  categoryId: string;
  categorySuggestion: string;
  notes: string;
}

export function NimiAssistantDrawer() {
  const session = useNimiSessionState();
  const [budgetId] = useMetadataPref('id');
  const [budgetName] = useMetadataPref('budgetName');
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const isBudgetOpen = Boolean(budgetId);

  // Active budget context (loaded explicitly when drawer is open & budget loaded)
  const [selectedMonth, setSelectedMonth] = useState(() =>
    monthUtils.currentMonth(),
  );
  const [contextSnapshot, setContextSnapshot] =
    useState<MonthlyBudgetContextSnapshot | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [showContextPreview, setShowContextPreview] = useState(false);

  // Tab 1: Insights + Category Suggestions
  const [advisorQuestion, setAdvisorQuestion] = useState('');
  const [insightsText, setInsightsText] = useState('');
  const [insightsStreaming, setInsightsStreaming] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const insightsAbortRef = useRef<AbortController | null>(null);

  const [suggestions, setSuggestions] = useState<
    readonly CategorySuggestionItem[]
  >([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionsError, setSuggestionsError] = useState<string | null>(null);
  const [appliedTxIds, setAppliedTxIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const suggestionsAbortRef = useRef<AbortController | null>(null);

  // Tab 2: Receipt & Text Parser + Optional OCR
  const [receiptText, setReceiptText] = useState('');
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<ReceiptOcrProgress | null>(
    null,
  );
  const [ocrError, setOcrError] = useState<string | null>(null);
  const ocrAbortRef = useRef<AbortController | null>(null);

  const [parseRunning, setParseRunning] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const parseAbortRef = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState<EditableDraftState | null>(null);
  const [addingTx, setAddingTx] = useState(false);
  const [txSavedMessage, setTxSavedMessage] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const receiptFileInputRef = useRef<HTMLInputElement | null>(null);

  // Tab 3: Nimi PC Backups
  const [backupNote, setBackupNote] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupStatusMessage, setBackupStatusMessage] = useState<string | null>(
    null,
  );
  const [backupError, setBackupError] = useState<string | null>(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const prevViewKeyRef = useRef<string | null>(session.viewKey);
  const prevPrivateResetEpochRef = useRef<number>(session.privateResetEpoch);

  // Clear account-scoped backup UI prompts/status on sign-out, revocation, or
  // account switch without touching local receipt drafts or retained state
  // across transient drops. Watching `privateResetEpoch` ensures resets still
  // run when explicit `signed-out` arrives after `manual-disconnect` or
  // `revoked` (when `session.viewKey` was already `null`).
  useEffect(() => {
    const prevViewKey = prevViewKeyRef.current;
    const prevResetEpoch = prevPrivateResetEpochRef.current;
    const viewKeyChangedFromActive =
      prevViewKey !== null && prevViewKey !== session.viewKey;
    const privateResetIncremented =
      prevResetEpoch !== session.privateResetEpoch;

    if (viewKeyChangedFromActive || privateResetIncremented) {
      setConfirmRestoreId(null);
      setBackupStatusMessage(null);
      setBackupError(null);
      setBackupNote('');
    }
    prevViewKeyRef.current = session.viewKey;
    prevPrivateResetEpochRef.current = session.privateResetEpoch;
  }, [session.viewKey, session.privateResetEpoch]);

  const refreshBudgetContext = useCallback(async () => {
    if (!isBudgetOpen) {
      setContextSnapshot(null);
      return;
    }
    setContextLoading(true);
    setContextError(null);
    try {
      const snap = await loadActiveBudgetContext({
        month: selectedMonth,
        budgetName: budgetName || 'Local Budget',
      });
      setContextSnapshot(snap);
    } catch (error) {
      setContextError(
        error instanceof Error
          ? error.message
          : 'Unable to load active budget summary.',
      );
    } finally {
      setContextLoading(false);
    }
  }, [budgetName, isBudgetOpen, selectedMonth]);

  useEffect(() => {
    if (session.assistantOpen && isBudgetOpen) {
      void refreshBudgetContext();
    }
  }, [session.assistantOpen, isBudgetOpen, refreshBudgetContext]);

  // Abort local controllers on unmount.
  useEffect(() => {
    return () => {
      insightsAbortRef.current?.abort();
      suggestionsAbortRef.current?.abort();
      ocrAbortRef.current?.abort();
      parseAbortRef.current?.abort();
    };
  }, []);

  if (!session.assistantOpen) {
    return null;
  }

  const handleAnalyzeBudget = async () => {
    if (!isBudgetOpen) {
      setInsightsError('Open or create a budget first to analyze monthly spending.');
      return;
    }
    insightsAbortRef.current?.abort();
    const controller = new AbortController();
    insightsAbortRef.current = controller;

    setInsightsError(null);
    setInsightsText('');
    setInsightsStreaming(true);

    try {
      const snapshot =
        contextSnapshot ??
        (await loadActiveBudgetContext({
          month: selectedMonth,
          budgetName: budgetName || 'Local Budget',
        }));
      setContextSnapshot(snapshot);

      const result = await runBudgetInsightsStream({
        snapshot,
        question: advisorQuestion,
        signal: controller.signal,
        onDelta: delta => {
          setInsightsText(prev => prev + delta);
        },
      });

      if (!result.ok) {
        if ('blocked' in result || 'cancelled' in result) {
          // Nimi Center handles connection / slot setup without redundant error toasts.
          return;
        }
        if ('error' in result) {
          setInsightsError(result.error.message);
        }
      }
    } finally {
      if (insightsAbortRef.current === controller) {
        insightsAbortRef.current = null;
      }
      setInsightsStreaming(false);
    }
  };

  const handleStopInsights = () => {
    insightsAbortRef.current?.abort();
    insightsAbortRef.current = null;
    setInsightsStreaming(false);
  };

  const handleSuggestCategories = async () => {
    if (!isBudgetOpen) {
      return;
    }
    suggestionsAbortRef.current?.abort();
    const controller = new AbortController();
    suggestionsAbortRef.current = controller;

    setSuggestionsError(null);
    setSuggestions([]);
    setAppliedTxIds(new Set());
    setSuggestionsLoading(true);

    try {
      const snapshot =
        contextSnapshot ??
        (await loadActiveBudgetContext({
          month: selectedMonth,
          budgetName: budgetName || 'Local Budget',
        }));
      setContextSnapshot(snapshot);

      if (snapshot.uncategorized.length === 0) {
        setSuggestionsError('No uncategorized transactions found in this budget.');
        return;
      }

      const result = await runUncategorizedCategorySuggestions({
        categories: snapshot.categories,
        uncategorized: snapshot.uncategorized,
        signal: controller.signal,
      });

      if (!result.ok) {
        if ('blocked' in result || 'cancelled' in result) {
          return;
        }
        if ('error' in result) {
          setSuggestionsError(result.error.message);
        }
        return;
      }

      if (result.suggestions.length === 0) {
        setSuggestionsError(
          'No confident category matches were returned for the current uncategorized transactions.',
        );
      } else {
        setSuggestions(result.suggestions);
      }
    } finally {
      if (suggestionsAbortRef.current === controller) {
        suggestionsAbortRef.current = null;
      }
      setSuggestionsLoading(false);
    }
  };

  const handleApplySuggestion = async (item: CategorySuggestionItem) => {
    try {
      await send('transactions-batch-update', {
        updated: [{ id: item.transactionId, category: item.categoryId }],
      });
      await queryClient.invalidateQueries();
      setAppliedTxIds(prev => new Set([...prev, item.transactionId]));
      dispatch(
        addNotification({
          notification: {
            type: 'message',
            title: 'Category assigned',
            message: `Assigned "${item.categoryName}" to transaction.`,
          },
        }),
      );
      void refreshBudgetContext();
    } catch (error) {
      setSuggestionsError(
        error instanceof Error
          ? error.message
          : 'Failed to update transaction category.',
      );
    }
  };

  const handleReceiptImageSelected = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }

    ocrAbortRef.current?.abort();
    const controller = new AbortController();
    ocrAbortRef.current = controller;

    setOcrError(null);
    setOcrProgress(null);
    setOcrRunning(true);

    try {
      const arrayBuffer = await file.arrayBuffer();
      const result = await runReceiptOcr({
        imageBytes: new Uint8Array(arrayBuffer),
        mimeType: file.type || 'image/png',
        signal: controller.signal,
        onProgress: progress => setOcrProgress(progress),
      });

      if (!result.ok) {
        if ('blocked' in result || 'cancelled' in result) {
          return;
        }
        if ('error' in result) {
          setOcrError(result.error.message);
        }
        return;
      }

      setReceiptText(result.output.text);
    } finally {
      if (ocrAbortRef.current === controller) {
        ocrAbortRef.current = null;
      }
      setOcrRunning(false);
      setOcrProgress(null);
    }
  };

  const handleCancelOcr = () => {
    ocrAbortRef.current?.abort();
    ocrAbortRef.current = null;
    setOcrRunning(false);
    setOcrProgress(null);
  };

  const handleParseReceiptText = async () => {
    parseAbortRef.current?.abort();
    const controller = new AbortController();
    parseAbortRef.current = controller;

    setParseError(null);
    setTxSavedMessage(null);
    setCopiedJson(false);
    setParseRunning(true);

    try {
      const snapshot = isBudgetOpen
        ? (contextSnapshot ??
          (await loadActiveBudgetContext({
            month: selectedMonth,
            budgetName: budgetName || 'Local Budget',
          })))
        : null;
      if (snapshot) {
        setContextSnapshot(snapshot);
      }

      const defaultDate = monthUtils.currentDay();
      const result = await parseReceiptOrBankText({
        rawText: receiptText,
        defaultDate,
        categories: snapshot?.categories ?? [],
        signal: controller.signal,
      });

      if (!result.ok) {
        if ('blocked' in result || 'cancelled' in result) {
          return;
        }
        if ('error' in result) {
          setParseError(result.error.message);
        }
        return;
      }

      const defaultAccountId = snapshot?.accounts[0]?.id ?? '';
      setDraft({
        accountId: defaultAccountId,
        date: result.draft.date,
        payee: result.draft.payee,
        amount: result.draft.amount.toFixed(2),
        isInflow: result.draft.isInflow,
        categoryId: result.draft.matchedCategoryId,
        categorySuggestion: result.draft.categorySuggestion,
        notes: result.draft.notes,
      });
    } finally {
      if (parseAbortRef.current === controller) {
        parseAbortRef.current = null;
      }
      setParseRunning(false);
    }
  };

  const handleConfirmAddTransaction = async () => {
    if (!draft) {
      return;
    }
    if (!isBudgetOpen) {
      setParseError('Open a budget first to log transactions into an account.');
      return;
    }
    if (!draft.accountId) {
      setParseError('Select a target account (or create an account in Actual first).');
      return;
    }

    const numeric = Number.parseFloat(draft.amount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      setParseError('Enter a valid positive amount before adding.');
      return;
    }

    setAddingTx(true);
    setParseError(null);
    setTxSavedMessage(null);

    try {
      const signedAmount = draft.isInflow ? Math.abs(numeric) : -Math.abs(numeric);
      await send('api/transactions-add', {
        accountId: draft.accountId,
        transactions: [
          {
            date: draft.date,
            amount: amountToInteger(signedAmount),
            payee_name: draft.payee.trim() || 'Unknown Payee',
            category: draft.categoryId || undefined,
            notes: draft.notes.trim() || undefined,
            cleared: false,
          },
        ],
      });
      await queryClient.invalidateQueries();
      setTxSavedMessage(
        `Added ${draft.isInflow ? '+' : '-'}${Math.abs(numeric).toFixed(2)} for "${draft.payee.trim() || 'Unknown Payee'}" on ${draft.date}.`,
      );
      dispatch(
        addNotification({
          notification: {
            type: 'message',
            title: 'Transaction added',
            message: `Recorded "${draft.payee.trim()}" (${draft.date}).`,
          },
        }),
      );
      void refreshBudgetContext();
    } catch (error) {
      setParseError(
        error instanceof Error
          ? error.message
          : 'Failed to add transaction to account.',
      );
    } finally {
      setAddingTx(false);
    }
  };

  const handleCopyDraftJson = async () => {
    if (!draft) {
      return;
    }
    const payload = {
      payee: draft.payee,
      date: draft.date,
      amount: Number.parseFloat(draft.amount) || 0,
      isInflow: draft.isInflow,
      categorySuggestion: draft.categorySuggestion,
      notes: draft.notes,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setCopiedJson(true);
    } catch {
      setParseError('Clipboard copy was unavailable in this browser context.');
    }
  };

  const handleRefreshBackups = async () => {
    const startedWithViewKey = getNimiSessionState().viewKey;
    setBackupError(null);
    setBackupStatusMessage(null);
    setNimiSessionState(prev => ({
      ...prev,
      backupsLoading: true,
      backupsError: null,
    }));

    try {
      const result = await listNimiBackupsOnDemand();
      if (!result.ok) {
        if ('blocked' in result) {
          return;
        }
        if ('error' in result) {
          setBackupError(result.error.message);
        }
        return;
      }

      applyNimiBackupsForViewKey({
        viewKey: result.viewKey,
        startedWithViewKey,
        backups: result.data,
        scopeSignal: result.scopeSignal,
      });
    } catch (error) {
      setBackupError(
        error instanceof Error
          ? error.message
          : 'Failed to refresh Nimi PC backups.',
      );
    } finally {
      setNimiSessionState(prev =>
        prev.backupsLoading ? { ...prev, backupsLoading: false } : prev,
      );
    }
  };

  const handleSaveBackupToNimiPC = async () => {
    if (!isBudgetOpen || !budgetId) {
      setBackupError('Open a budget first before saving a backup archive.');
      return;
    }

    const startedWithViewKey = getNimiSessionState().viewKey;
    setBackupBusy(true);
    setBackupError(null);
    setBackupStatusMessage(null);

    try {
      const exported = await send('export-budget');
      if ('error' in exported && exported.error) {
        setBackupError(`Actual export failed (${exported.error}).`);
        return;
      }
      if (!exported.data) {
        setBackupError('Actual returned an empty export archive.');
        return;
      }

      const zipBytes = toUint8Array(exported.data);
      const savedResult = await saveBudgetBackupToNimiPC({
        budgetId,
        budgetName: budgetName || 'Actual Budget',
        zipBytes,
        note: backupNote,
      });

      if (!savedResult.ok) {
        if ('blocked' in savedResult) {
          return;
        }
        if ('error' in savedResult) {
          setBackupError(savedResult.error.message);
        }
        return;
      }

      const applied = applyNimiBackupsForViewKey({
        viewKey: savedResult.viewKey,
        startedWithViewKey,
        backups: savedResult.data.backups,
        lastConfirmedBackupAt: savedResult.data.saved.updatedAt,
        scopeSignal: savedResult.scopeSignal,
      });
      if (!applied) {
        return;
      }

      setBackupNote('');
      setBackupStatusMessage(
        `Saved verified backup (${formatBytes(savedResult.data.saved.sizeBytes)}, ${savedResult.data.saved.sha256.slice(0, 19)}…) to Nimi PC.`,
      );
      dispatch(
        addNotification({
          notification: {
            type: 'message',
            title: 'Backup saved to Nimi PC',
            message: `"${savedResult.data.saved.budgetName}" archived with SHA-256 verification.`,
          },
        }),
      );
    } catch (error) {
      setBackupError(
        error instanceof Error ? error.message : 'Failed to save backup.',
      );
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRestoreBackup = async (meta: NimiBudgetBackupMeta) => {
    const startedWithViewKey = getNimiSessionState().viewKey;
    setRestoringId(meta.id);
    setBackupError(null);
    setBackupStatusMessage(null);

    try {
      const downloaded = await downloadBudgetBackupFromNimiPC(meta);
      if (!downloaded.ok) {
        if ('blocked' in downloaded) {
          return;
        }
        if ('error' in downloaded) {
          setBackupError(downloaded.error.message);
        }
        return;
      }

      const activeState = getNimiSessionState();
      const activeViewKey = activeState.viewKey;
      if (
        activeState.revocationLocked ||
        downloaded.scopeSignal?.aborted ||
        (startedWithViewKey !== null && activeViewKey !== startedWithViewKey) ||
        (activeViewKey !== null &&
          downloaded.viewKey &&
          activeViewKey !== downloaded.viewKey)
      ) {
        setConfirmRestoreId(null);
        setBackupError(
          'Account session changed; restore cancelled to keep account budgets isolated.',
        );
        return;
      }

      if (isBudgetOpen) {
        await dispatch(closeBudget());
      }

      const bufferCopy = downloaded.data.zipBytes.slice().buffer;
      const importResult = await send('import-budget', {
        buffer: bufferCopy,
        filename: `${meta.budgetName}.zip`,
        type: 'actual',
      });

      if (importResult && 'error' in importResult && importResult.error) {
        setBackupError(`Actual import failed (${importResult.error}).`);
        return;
      }

      await dispatch(loadAllFiles());
      await dispatch(loadPrefs());
      setConfirmRestoreId(null);
      setBackupStatusMessage(
        `Restored "${meta.budgetName}" after SHA-256 integrity verification.`,
      );
      void navigate('/budget');
    } catch (error) {
      setBackupError(
        error instanceof Error ? error.message : 'Failed to restore backup.',
      );
    } finally {
      setRestoringId(null);
    }
  };

  const handleDownloadBackupZip = async (meta: NimiBudgetBackupMeta) => {
    const startedWithViewKey = getNimiSessionState().viewKey;
    setBackupError(null);
    const downloaded = await downloadBudgetBackupFromNimiPC(meta);
    if (!downloaded.ok) {
      if ('blocked' in downloaded) {
        return;
      }
      if ('error' in downloaded) {
        setBackupError(downloaded.error.message);
      }
      return;
    }
    const activeState = getNimiSessionState();
    const activeViewKey = activeState.viewKey;
    if (
      activeState.revocationLocked ||
      downloaded.scopeSignal?.aborted ||
      (startedWithViewKey !== null && activeViewKey !== startedWithViewKey) ||
      (activeViewKey !== null &&
        downloaded.viewKey &&
        activeViewKey !== downloaded.viewKey)
    ) {
      setBackupError(
        'Account session changed; download cancelled to keep account budgets isolated.',
      );
      return;
    }
    const safeName = meta.budgetName.replace(/[^a-zA-Z0-9_-]+/g, '-');
    window.Actual.saveFile(
      downloaded.data.zipBytes as unknown as Buffer,
      `${meta.createdAt.slice(0, 10)}-${safeName || 'actual-backup'}.zip`,
      'Download Nimi PC backup',
    );
  };

  const handleDeleteBackup = async (meta: NimiBudgetBackupMeta) => {
    const startedWithViewKey = getNimiSessionState().viewKey;
    setDeletingId(meta.id);
    setBackupError(null);
    try {
      const res = await deleteBudgetBackupFromNimiPC(meta);
      if (!res.ok) {
        if ('blocked' in res) {
          return;
        }
        if ('error' in res) {
          setBackupError(res.error.message);
        }
        return;
      }
      applyNimiBackupsForViewKey({
        viewKey: res.viewKey,
        startedWithViewKey,
        backups: res.data,
        scopeSignal: res.scopeSignal,
      });
    } catch (error) {
      setBackupError(
        error instanceof Error ? error.message : 'Failed to delete backup.',
      );
    } finally {
      setDeletingId(null);
    }
  };

  const tabButtonStyle = (tab: NimiAssistantTab): React.CSSProperties => ({
    flex: 1,
    padding: '7px 8px',
    fontSize: 12,
    fontWeight: session.assistantTab === tab ? 600 : 500,
    borderRadius: 6,
    border: `1px solid ${
      session.assistantTab === tab ? theme.buttonPrimaryBackground : theme.tableBorder
    }`,
    backgroundColor:
      session.assistantTab === tab
        ? theme.buttonPrimaryBackground
        : 'transparent',
    color:
      session.assistantTab === tab
        ? theme.buttonPrimaryText
        : theme.pageText,
    cursor: 'pointer',
  });

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '7px 9px',
    borderRadius: 6,
    border: `1px solid ${theme.tableBorder}`,
    backgroundColor: theme.tableBackground,
    color: theme.pageText,
    fontSize: 13,
  };

  return (
    <View
      role="complementary"
      aria-label="Nimi AI Budget Assistant"
      data-testid="nimi-assistant-drawer"
      style={{
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        width: 'min(440px, 96vw)',
        backgroundColor: theme.modalBackground,
        color: theme.pageText,
        borderLeft: `1px solid ${theme.tableBorder}`,
        boxShadow: '-8px 0 28px rgba(0, 0, 0, 0.16)',
        zIndex: 3500,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 14px',
          borderBottom: `1px solid ${theme.tableBorder}`,
          flexShrink: 0,
        }}
      >
        <View>
          <Text style={{ fontSize: 15, fontWeight: 700 }}>
            Nimi AI &amp; Backup
          </Text>
          <Text style={{ fontSize: 11, color: theme.pageTextSubdued }}>
            {isBudgetOpen
              ? `Active budget: ${budgetName || 'Local Budget'}`
              : 'No budget open (restore or open a local budget)'}
          </Text>
        </View>
        <Button
          variant="bare"
          aria-label="Close Nimi AI & Backup panel"
          onPress={() => closeNimiAssistant()}
        >
          Close
        </Button>
      </View>

      {/* Tabs */}
      <View
        style={{
          flexDirection: 'row',
          gap: 6,
          padding: '10px 14px',
          borderBottom: `1px solid ${theme.tableBorder}`,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="nimi-tab-insights"
          style={tabButtonStyle('insights')}
          onClick={() => setNimiAssistantTab('insights')}
        >
          Budget Insights
        </button>
        <button
          type="button"
          data-testid="nimi-tab-parser"
          style={tabButtonStyle('parser')}
          onClick={() => setNimiAssistantTab('parser')}
        >
          Receipt Parser
        </button>
        <button
          type="button"
          data-testid="nimi-tab-backups"
          style={tabButtonStyle('backups')}
          onClick={() => setNimiAssistantTab('backups')}
        >
          Nimi PC Backups
        </button>
      </View>

      {/* Scrollable body */}
      <View
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: 14,
          gap: 12,
        }}
      >
        {/* Non-advisory notice on AI tabs */}
        {(session.assistantTab === 'insights' ||
          session.assistantTab === 'parser') && (
          <View
            data-testid="nimi-non-advisory-disclaimer"
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              border: `1px solid ${theme.tableBorder}`,
              backgroundColor: theme.tableRowBackgroundHover,
              fontSize: 11.5,
              lineHeight: 1.45,
              color: theme.pageTextSubdued,
            }}
          >
            {NON_ADVISORY_DISCLAIMER}
          </View>
        )}

        {/* TAB 1: BUDGET INSIGHTS */}
        {session.assistantTab === 'insights' && (
          <View style={{ gap: 12 }}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: 600 }}>
                Advisor Model
              </Text>
              <nimi-model-pill slot-id="advisor" />
            </View>

            {!isBudgetOpen ? (
              <Text style={{ color: theme.pageTextSubdued, fontSize: 13 }}>
                Open a local budget (or click <strong>Try the demo</strong> on
                the welcome screen) to analyze monthly categories and cashflow.
              </Text>
            ) : (
              <>
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <Text style={{ fontSize: 12, flexShrink: 0 }}>Month:</Text>
                  <Input
                    aria-label="Budget month"
                    value={selectedMonth}
                    onChangeValue={val => setSelectedMonth(val)}
                    placeholder="YYYY-MM"
                    style={{ width: 110 }}
                  />
                  <Button
                    variant="normal"
                    onPress={() => void refreshBudgetContext()}
                    isDisabled={contextLoading}
                  >
                    {contextLoading ? 'Loading…' : 'Refresh'}
                  </Button>
                  <Button
                    variant="bare"
                    onPress={() => setShowContextPreview(v => !v)}
                  >
                    {showContextPreview ? 'Hide summary' : 'Preview data'}
                  </Button>
                </View>

                {contextError && (
                  <Text style={{ color: theme.errorText, fontSize: 12 }}>
                    {contextError}
                  </Text>
                )}

                {contextSnapshot && (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 6,
                      border: `1px solid ${theme.tableBorder}`,
                      backgroundColor: theme.tableBackground,
                      gap: 4,
                      fontSize: 12,
                    }}
                  >
                    <Text style={{ fontWeight: 600 }}>
                      {contextSnapshot.month} Summary (ready for review)
                    </Text>
                    <Text style={{ color: theme.pageTextSubdued }}>
                      Income: {formatMoneyCents(contextSnapshot.totalIncomeCents)}{' '}
                      | Budgeted:{' '}
                      {formatMoneyCents(contextSnapshot.totalBudgetedCents)} |
                      Spent: {formatMoneyCents(contextSnapshot.totalSpentCents)}
                    </Text>
                    <Text style={{ color: theme.pageTextSubdued }}>
                      Categories: {contextSnapshot.categories.length} |
                      Uncategorized tx: {contextSnapshot.uncategorized.length}
                    </Text>
                    {showContextPreview && (
                      <pre
                        style={{
                          margin: '6px 0 0',
                          padding: 8,
                          maxHeight: 150,
                          overflow: 'auto',
                          fontSize: 11,
                          whiteSpace: 'pre-wrap',
                          borderRadius: 4,
                          border: `1px solid ${theme.tableBorder}`,
                        }}
                      >
                        {formatBudgetSummaryForAdvisor(contextSnapshot)}
                      </pre>
                    )}
                  </View>
                )}

                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 12, fontWeight: 600 }}>
                    Optional Focus Question
                  </Text>
                  <Input
                    aria-label="Optional budgeting question"
                    value={advisorQuestion}
                    onChangeValue={setAdvisorQuestion}
                    placeholder="e.g., Where am I overspending this month?"
                  />
                </View>

                <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                  <ButtonWithLoading
                    variant="primary"
                    isLoading={insightsStreaming}
                    onPress={() => void handleAnalyzeBudget()}
                  >
                    Analyze Month
                  </ButtonWithLoading>
                  {insightsStreaming && (
                    <Button variant="normal" onPress={handleStopInsights}>
                      Stop
                    </Button>
                  )}
                  <ButtonWithLoading
                    variant="normal"
                    isLoading={suggestionsLoading}
                    onPress={() => void handleSuggestCategories()}
                  >
                    Suggest Categories
                  </ButtonWithLoading>
                </View>

                {insightsError && (
                  <Text style={{ color: theme.errorText, fontSize: 12 }}>
                    {insightsError}
                  </Text>
                )}

                {insightsText && (
                  <View
                    data-testid="nimi-insights-output"
                    style={{
                      padding: 12,
                      borderRadius: 8,
                      border: `1px solid ${theme.tableBorder}`,
                      backgroundColor: theme.tableBackground,
                      fontSize: 13,
                      lineHeight: 1.55,
                    }}
                  >
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {insightsText}
                    </ReactMarkdown>
                  </View>
                )}

                {suggestionsError && (
                  <Text style={{ color: theme.errorText, fontSize: 12 }}>
                    {suggestionsError}
                  </Text>
                )}

                {suggestions.length > 0 && (
                  <View style={{ gap: 8 }}>
                    <Text style={{ fontSize: 13, fontWeight: 600 }}>
                      Suggested Categories (Review &amp; Apply)
                    </Text>
                    {suggestions.map(item => {
                      const tx = contextSnapshot?.uncategorized.find(
                        u => u.id === item.transactionId,
                      );
                      const isApplied = appliedTxIds.has(item.transactionId);
                      return (
                        <View
                          key={item.transactionId}
                          style={{
                            padding: 10,
                            borderRadius: 6,
                            border: `1px solid ${theme.tableBorder}`,
                            backgroundColor: theme.tableBackground,
                            gap: 4,
                          }}
                        >
                          <View
                            style={{
                              flexDirection: 'row',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 8,
                            }}
                          >
                            <Text style={{ fontWeight: 600, fontSize: 12.5 }}>
                              {tx?.payeeName ?? item.transactionId}
                            </Text>
                            <Text style={{ fontSize: 12 }}>
                              {tx ? formatMoneyCents(tx.amountCents) : ''}
                            </Text>
                          </View>
                          <Text
                            style={{
                              fontSize: 12,
                              color: theme.pageTextSubdued,
                            }}
                          >
                            {tx?.date} • Suggested:{' '}
                            <strong>
                              {item.groupName} / {item.categoryName}
                            </strong>
                          </Text>
                          <Text
                            style={{
                              fontSize: 11.5,
                              color: theme.pageTextSubdued,
                            }}
                          >
                            {item.reason}
                          </Text>
                          <View
                            style={{
                              flexDirection: 'row',
                              justifyContent: 'flex-end',
                              marginTop: 4,
                            }}
                          >
                            <Button
                              variant={isApplied ? 'bare' : 'primary'}
                              isDisabled={isApplied}
                              onPress={() => void handleApplySuggestion(item)}
                            >
                              {isApplied ? 'Applied' : 'Apply Category'}
                            </Button>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                )}
              </>
            )}
          </View>
        )}

        {/* TAB 2: SMART TRANSACTION & RECEIPT PARSER */}
        {session.assistantTab === 'parser' && (
          <View style={{ gap: 12 }}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: 600 }}>Parser</Text>
              <nimi-model-pill slot-id="advisor" />
            </View>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: 600 }}>
                Receipt OCR (optional)
              </Text>
              <nimi-model-pill slot-id="ocr" />
            </View>

            {/* Optional receipt image upload */}
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                border: `1px dashed ${theme.tableBorder}`,
                backgroundColor: theme.tableBackground,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: 600 }}>
                Scan Receipt Image (Optional OCR)
              </Text>
              <Text style={{ fontSize: 11.5, color: theme.pageTextSubdued }}>
                Upload a local PNG, JPEG, or WEBP receipt photo to extract text
                via Nimi Runtime <code>document.ocr</code>, then review before
                parsing.
              </Text>
              <input
                ref={receiptFileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                style={{ display: 'none' }}
                onChange={e => void handleReceiptImageSelected(e)}
              />
              <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                <ButtonWithLoading
                  variant="normal"
                  isLoading={ocrRunning}
                  onPress={() => receiptFileInputRef.current?.click()}
                >
                  Upload Receipt Image
                </ButtonWithLoading>
                {ocrRunning && (
                  <Button variant="bare" onPress={handleCancelOcr}>
                    Cancel OCR
                  </Button>
                )}
                {ocrProgress && (
                  <Text style={{ fontSize: 11.5, color: theme.pageTextSubdued }}>
                    {ocrProgress.status} ({Math.round(ocrProgress.progressPercent)}%)
                  </Text>
                )}
              </View>
              {ocrError && (
                <Text style={{ color: theme.errorText, fontSize: 12 }}>
                  {ocrError}
                </Text>
              )}
            </View>

            {/* Paste receipt / SMS / bank note text */}
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, fontWeight: 600 }}>
                Receipt / SMS / Bank Note Text
              </Text>
              <textarea
                aria-label="Receipt or bank note text"
                data-testid="nimi-receipt-textarea"
                rows={5}
                value={receiptText}
                onChange={e => setReceiptText(e.target.value)}
                placeholder="Paste a receipt, card SMS alert, or OCR result here..."
                style={{
                  ...inputStyle,
                  resize: 'vertical',
                  fontFamily: 'inherit',
                }}
              />
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <ButtonWithLoading
                  variant="primary"
                  isLoading={parseRunning}
                  onPress={() => void handleParseReceiptText()}
                >
                  Parse into Draft Transaction
                </ButtonWithLoading>
                {receiptText && (
                  <Button
                    variant="bare"
                    onPress={() => {
                      setReceiptText('');
                      setDraft(null);
                      setParseError(null);
                      setTxSavedMessage(null);
                    }}
                  >
                    Clear
                  </Button>
                )}
              </View>
            </View>

            {parseError && (
              <Text style={{ color: theme.errorText, fontSize: 12 }}>
                {parseError}
              </Text>
            )}

            {/* Editable Draft Transaction Review */}
            {draft && (
              <View
                data-testid="nimi-parsed-draft-card"
                style={{
                  padding: 12,
                  borderRadius: 8,
                  border: `1px solid ${theme.tableBorder}`,
                  backgroundColor: theme.tableBackground,
                  gap: 10,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: 700 }}>
                  Review Draft Transaction
                </Text>

                {isBudgetOpen && (
                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Target Account
                    </Text>
                    <select
                      aria-label="Target Account"
                      value={draft.accountId}
                      onChange={e =>
                        setDraft({ ...draft, accountId: e.target.value })
                      }
                      style={inputStyle}
                    >
                      <option value="">-- Select Account --</option>
                      {(contextSnapshot?.accounts ?? []).map(acc => (
                        <option key={acc.id} value={acc.id}>
                          {acc.name}
                          {acc.offbudget ? ' (Off-budget)' : ''}
                        </option>
                      ))}
                    </select>
                  </View>
                )}

                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Date (YYYY-MM-DD)
                    </Text>
                    <input
                      aria-label="Transaction Date"
                      value={draft.date}
                      onChange={e =>
                        setDraft({ ...draft, date: e.target.value })
                      }
                      style={inputStyle}
                    />
                  </View>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Amount
                    </Text>
                    <input
                      aria-label="Transaction Amount"
                      value={draft.amount}
                      onChange={e =>
                        setDraft({ ...draft, amount: e.target.value })
                      }
                      style={inputStyle}
                    />
                  </View>
                </View>

                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 2, gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Payee
                    </Text>
                    <input
                      aria-label="Transaction Payee"
                      value={draft.payee}
                      onChange={e =>
                        setDraft({ ...draft, payee: e.target.value })
                      }
                      style={inputStyle}
                    />
                  </View>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Direction
                    </Text>
                    <select
                      aria-label="Transaction Direction"
                      value={draft.isInflow ? 'inflow' : 'outflow'}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          isInflow: e.target.value === 'inflow',
                        })
                      }
                      style={inputStyle}
                    >
                      <option value="outflow">Expense (-)</option>
                      <option value="inflow">Income (+)</option>
                    </select>
                  </View>
                </View>

                {isBudgetOpen && (
                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 11.5, fontWeight: 600 }}>
                      Category{' '}
                      {draft.categorySuggestion
                        ? `(AI suggested: ${draft.categorySuggestion})`
                        : ''}
                    </Text>
                    <select
                      aria-label="Transaction Category"
                      value={draft.categoryId}
                      onChange={e =>
                        setDraft({ ...draft, categoryId: e.target.value })
                      }
                      style={inputStyle}
                    >
                      <option value="">(Uncategorized)</option>
                      {(contextSnapshot?.categories ?? []).map(cat => (
                        <option key={cat.id} value={cat.id}>
                          {cat.groupName} / {cat.name}
                        </option>
                      ))}
                    </select>
                  </View>
                )}

                <View style={{ gap: 4 }}>
                  <Text style={{ fontSize: 11.5, fontWeight: 600 }}>Notes</Text>
                  <input
                    aria-label="Transaction Notes"
                    value={draft.notes}
                    onChange={e =>
                      setDraft({ ...draft, notes: e.target.value })
                    }
                    style={inputStyle}
                  />
                </View>

                <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                  {isBudgetOpen && (
                    <ButtonWithLoading
                      variant="primary"
                      isLoading={addingTx}
                      onPress={() => void handleConfirmAddTransaction()}
                    >
                      Add Transaction to Account
                    </ButtonWithLoading>
                  )}
                  <Button
                    variant="normal"
                    onPress={() => void handleCopyDraftJson()}
                  >
                    {copiedJson ? 'Copied JSON' : 'Copy Draft JSON'}
                  </Button>
                </View>

                {txSavedMessage && (
                  <Text
                    style={{
                      color: theme.noticeText,
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    {txSavedMessage}
                  </Text>
                )}
              </View>
            )}
          </View>
        )}

        {/* TAB 3: NIMI PC BUDGET ARCHIVE BACKUPS */}
        {session.assistantTab === 'backups' && (
          <View style={{ gap: 12 }}>
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                border: `1px solid ${theme.tableBorder}`,
                backgroundColor: theme.tableBackground,
                gap: 4,
                fontSize: 12,
              }}
            >
              <Text style={{ fontWeight: 600 }}>
                Local-First &amp; Explicit Nimi PC Archives
              </Text>
              <Text style={{ color: theme.pageTextSubdued, lineHeight: 1.45 }}>
                Your active SQLite budget stays locally on this device. Save a
                verified <code>.zip</code> snapshot to Nimi PC managed storage
                whenever you want an off-browser backup, or restore any saved
                archive explicitly.
              </Text>
              <Text style={{ color: theme.pageTextSubdued, fontSize: 11.5 }}>
                {session.lastConfirmedBackupAt
                  ? `Last confirmed Nimi PC backup: ${formatIsoTime(session.lastConfirmedBackupAt)}`
                  : 'No backup confirmed in this session yet (local changes remain on this device).'}
              </Text>
            </View>

            {/* Save active budget backup */}
            {isBudgetOpen && (
              <View
                style={{
                  padding: 12,
                  borderRadius: 8,
                  border: `1px solid ${theme.tableBorder}`,
                  backgroundColor: theme.tableBackground,
                  gap: 8,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: 700 }}>
                  Archive Active Budget ({budgetName || 'Local Budget'})
                </Text>
                <Input
                  aria-label="Optional backup note"
                  value={backupNote}
                  onChangeValue={setBackupNote}
                  placeholder="Optional label (e.g. Before May reconciliation)"
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <ButtonWithLoading
                    variant="primary"
                    isLoading={backupBusy}
                    onPress={() => void handleSaveBackupToNimiPC()}
                  >
                    Save Backup to Nimi PC
                  </ButtonWithLoading>
                </View>
              </View>
            )}

            {backupStatusMessage && (
              <Text
                style={{
                  color: theme.noticeText,
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                {backupStatusMessage}
              </Text>
            )}

            {(backupError || session.backupsError) && (
              <Text style={{ color: theme.errorText, fontSize: 12 }}>
                {backupError || session.backupsError}
              </Text>
            )}

            {/* Saved Backups List */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: 700 }}>
                Saved Nimi PC Archives ({session.backups.length})
              </Text>
              <ButtonWithLoading
                variant="normal"
                isLoading={session.backupsLoading}
                onPress={() => void handleRefreshBackups()}
              >
                Refresh List
              </ButtonWithLoading>
            </View>

            {session.backups.length === 0 ? (
              <Text style={{ fontSize: 12.5, color: theme.pageTextSubdued }}>
                {session.connected
                  ? 'No budget backups stored on Nimi PC yet.'
                  : 'Click Refresh List to load saved Nimi PC archives, or save your active budget above.'}
              </Text>
            ) : (
              <View style={{ gap: 8 }}>
                {session.backups.map(meta => (
                  <View
                    key={meta.id}
                    style={{
                      padding: 10,
                      borderRadius: 6,
                      border: `1px solid ${theme.tableBorder}`,
                      backgroundColor: theme.tableBackground,
                      gap: 4,
                    }}
                  >
                    <Text style={{ fontWeight: 700, fontSize: 13 }}>
                      {meta.budgetName}
                    </Text>
                    <Text
                      style={{ fontSize: 11.5, color: theme.pageTextSubdued }}
                    >
                      {formatIsoTime(meta.updatedAt)} •{' '}
                      {formatBytes(meta.sizeBytes)}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: theme.pageTextSubdued,
                      }}
                    >
                      {meta.sha256.slice(0, 27)}…
                    </Text>
                    {meta.note && (
                      <Text style={{ fontSize: 12 }}>{meta.note}</Text>
                    )}

                    <View
                      style={{
                        flexDirection: 'row',
                        gap: 6,
                        marginTop: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      {confirmRestoreId === meta.id ? (
                        <>
                          <ButtonWithLoading
                            variant="primary"
                            isLoading={restoringId === meta.id}
                            onPress={() => void handleRestoreBackup(meta)}
                          >
                            Confirm Restore
                          </ButtonWithLoading>
                          <Button
                            variant="bare"
                            onPress={() => setConfirmRestoreId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="normal"
                          onPress={() => setConfirmRestoreId(meta.id)}
                        >
                          Restore
                        </Button>
                      )}
                      <Button
                        variant="normal"
                        onPress={() => void handleDownloadBackupZip(meta)}
                      >
                        Download .zip
                      </Button>
                      <ButtonWithLoading
                        variant="bare"
                        isLoading={deletingId === meta.id}
                        onPress={() => void handleDeleteBackup(meta)}
                      >
                        Delete
                      </ButtonWithLoading>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>
        )}
      </View>
    </View>
  );
}
