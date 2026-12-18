import type {
  NimiAppScope,
  NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import type {
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnInput,
} from '@nimiplatform/sdk/app';

import {
  formatBudgetSummaryForAdvisor,
  formatMoneyCents,
  type BudgetCategorySnapshot,
  type MonthlyBudgetContextSnapshot,
  type UncategorizedTransactionSnapshot,
} from './budget-context';
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NIMI_SLOT_ADVISOR,
  nimiActiveTasks,
} from './runtime';

export const NON_ADVISORY_DISCLAIMER =
  'AI insights, category suggestions, and parsed receipt drafts are informational budgeting aids only—not financial, tax, or investment advice. Actual never modifies your ledger without your explicit confirmation.';

const BUDGET_INSIGHTS_SYSTEM_PROMPT = [
  'You are a concise, grounded personal budgeting assistant inside Actual Budget (an envelope budgeting app).',
  'Analyze ONLY the user-approved budget summary provided. Never invent transactions, balances, or accounts not present in the summary.',
  'Organize your response into concise Markdown sections:',
  '1. **Monthly Snapshot** — 2–3 sentences summarizing income, budgeted total, spending pace, and unallocated funds.',
  '2. **Attention Areas** — highlight overspent categories or high-spend categories based on the numbers.',
  '3. **Practical Next Steps** — 2–4 concrete envelope-budgeting adjustments the user can consider.',
  'Include a brief one-line reminder that this is informational budgeting help and not licensed financial advice.',
].join('\n');

const CATEGORY_SUGGESTIONS_SYSTEM_PROMPT = [
  'You are a budgeting categorization helper for Actual Budget.',
  'Given a list of available categories (with exact id and name) and a list of uncategorized transactions, suggest the best matching category ID for each transaction.',
  'Output ONLY a raw JSON array (no markdown fences or commentary). Each item must match:',
  '{"transactionId":"...","categoryId":"...","reason":"short 1-sentence reason"}',
  'Rules:',
  '- Use ONLY exact categoryId values from the provided Available Categories list.',
  '- If no category is a reasonable match, omit that transaction instead of guessing wildly.',
].join('\n');

const RECEIPT_PARSER_SYSTEM_PROMPT = [
  'You are a structured transaction parser for Actual Budget.',
  'Extract a single draft transaction from the user-provided receipt text, SMS alert, bank notification, or OCR text.',
  'Output ONLY a single raw JSON object (no markdown fences or commentary) with this exact shape:',
  '{"payee":"Merchant or Payee Name","date":"YYYY-MM-DD","amount":12.34,"isInflow":false,"categorySuggestion":"Groceries","notes":"concise receipt summary"}',
  'Rules:',
  '- "amount" must always be a positive decimal number (use "isInflow": true for refunds/deposits/salary, false for expenses/purchases).',
  '- "date" must be ISO YYYY-MM-DD; if the text has no date, use the provided defaultDate.',
  '- Prefer matching one of the provided Available Categories in "categorySuggestion" when applicable.',
  '- Never fabricate line items or totals not present in the source text.',
].join('\n');

export interface StreamAdvisorTurnOptions {
  readonly feature: string;
  readonly messages: readonly NimiLocalAppTextMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string) => void;
  readonly scopeOverride?: NimiAppScope;
}

export type StreamAdvisorTurnResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly finishReason: string;
    }
  | {
      readonly ok: false;
      readonly blocked: NimiRequireRuntimeBlockedResult;
    }
  | {
      readonly ok: false;
      readonly cancelled: true;
      readonly partialText: string;
    }
  | {
      readonly ok: false;
      readonly error: Error;
      readonly partialText: string;
    };

export function stripJsonCodeFences(raw: string): string {
  let text = raw.trim();
  const openFence = text.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n/);
  if (openFence) {
    text = text.slice(openFence[0].length);
  }
  const closeFence = text.match(/\r?\n```[ \t]*$/);
  if (closeFence) {
    text = text.slice(0, text.length - closeFence[0].length);
  }
  return text.trim();
}

export async function streamNimiAdvisorTurn(
  options: StreamAdvisorTurnOptions,
): Promise<StreamAdvisorTurnResult> {
  let scope: NimiAppScope;
  if (options.scopeOverride) {
    scope = options.scopeOverride;
  } else {
    const guard = await guardNimiRuntime({
      feature: options.feature,
      action: 'ai',
      slotId: NIMI_SLOT_ADVISOR,
    });
    if (!guard.ok) {
      if (isNimiConnectionRequiredResult(guard)) {
        return { ok: false, blocked: guard };
      }
      return {
        ok: false,
        error: new Error('Nimi Runtime unavailable.'),
        partialText: '',
      };
    }
    scope = guard.scope;
  }

  if (options.signal?.aborted || scope.signal.aborted) {
    return { ok: false, cancelled: true, partialText: '' };
  }

  const input: NimiLocalAppTextTurnInput = {
    selection: { slotId: NIMI_SLOT_ADVISOR },
    messages: options.messages,
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    ...(options.maxTokens !== undefined
      ? { maxTokens: options.maxTokens }
      : {}),
  };

  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;
  let accumulated = '';

  const triggerCancel = () => {
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregisterTask = nimiActiveTasks.register(triggerCancel);
  options.signal?.addEventListener('abort', triggerCancel, { once: true });
  scope.signal.addEventListener('abort', triggerCancel, { once: true });

  try {
    const stream = await scope.client.ai.text.streamTurn(input);
    cancelStream = () => stream.cancel();

    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      await stream.cancel().catch(() => undefined);
      return { ok: false, cancelled: true, partialText: accumulated };
    }

    let finishReason = 'stop';
    let sawTerminal = false;

    for await (const event of stream) {
      if (cancelled || options.signal?.aborted || scope.signal.aborted) {
        await stream.cancel().catch(() => undefined);
        return { ok: false, cancelled: true, partialText: accumulated };
      }

      if (event.type === 'delta' && event.text) {
        accumulated += event.text;
        options.onDelta?.(event.text);
      } else if (event.type === 'completed') {
        finishReason = event.finishReason;
        sawTerminal = true;
        break;
      } else if (event.type === 'failed') {
        sawTerminal = true;
        const message = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : `Nimi AI failed (${event.reasonCode})`;
        return {
          ok: false,
          error: new Error(message),
          partialText: accumulated,
        };
      }
    }

    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }

    if (!sawTerminal && !accumulated.trim()) {
      return {
        ok: false,
        error: new Error('Nimi Runtime stream ended without output.'),
        partialText: accumulated,
      };
    }

    return {
      ok: true,
      text: accumulated,
      finishReason,
    };
  } catch (error) {
    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
      partialText: accumulated,
    };
  } finally {
    unregisterTask();
    options.signal?.removeEventListener('abort', triggerCancel);
    scope.signal.removeEventListener('abort', triggerCancel);
  }
}

export async function runBudgetInsightsStream(options: {
  readonly snapshot: MonthlyBudgetContextSnapshot;
  readonly question?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string) => void;
}): Promise<StreamAdvisorTurnResult> {
  const summary = formatBudgetSummaryForAdvisor(options.snapshot);
  const userText = [
    'Please analyze my approved monthly budget summary below.',
    options.question?.trim()
      ? `Specific question: ${options.question.trim()}`
      : '',
    summary,
  ]
    .filter(Boolean)
    .join('\n\n');

  return streamNimiAdvisorTurn({
    feature: 'Budget & Cashflow Insights',
    messages: [
      { role: 'system', text: BUDGET_INSIGHTS_SYSTEM_PROMPT },
      { role: 'user', text: userText },
    ],
    temperature: 0.3,
    signal: options.signal,
    onDelta: options.onDelta,
  });
}

export interface CategorySuggestionItem {
  readonly transactionId: string;
  readonly categoryId: string;
  readonly categoryName: string;
  readonly groupName: string;
  readonly reason: string;
}

export function parseCategorySuggestionsJson(
  rawText: string,
  validCategories: readonly BudgetCategorySnapshot[],
  validTransactions: readonly UncategorizedTransactionSnapshot[],
): CategorySuggestionItem[] {
  const cleaned = stripJsonCodeFences(rawText);
  const arrayStart = cleaned.indexOf('[');
  const arrayEnd = cleaned.lastIndexOf(']');
  const slice =
    arrayStart !== -1 && arrayEnd > arrayStart
      ? cleaned.slice(arrayStart, arrayEnd + 1)
      : cleaned;

  const parsed: unknown = JSON.parse(slice);
  if (!Array.isArray(parsed)) {
    throw new Error('Model did not return a JSON array of category suggestions.');
  }

  const catById = new Map(validCategories.map(c => [c.id, c]));
  const catByLowerName = new Map(
    validCategories.map(c => [c.name.trim().toLowerCase(), c]),
  );
  const validTxIds = new Set(validTransactions.map(tx => tx.id));
  const seen = new Set<string>();
  const results: CategorySuggestionItem[] = [];

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const transactionId =
      typeof rec.transactionId === 'string' ? rec.transactionId.trim() : '';
    if (!transactionId || !validTxIds.has(transactionId) || seen.has(transactionId)) {
      continue;
    }

    const rawCatId =
      typeof rec.categoryId === 'string' ? rec.categoryId.trim() : '';
    const rawCatName =
      typeof rec.categoryName === 'string'
        ? rec.categoryName.trim().toLowerCase()
        : '';
    const matchedCat =
      (rawCatId ? catById.get(rawCatId) : undefined) ??
      (rawCatName ? catByLowerName.get(rawCatName) : undefined);

    if (!matchedCat) {
      continue;
    }
    seen.add(transactionId);
    results.push({
      transactionId,
      categoryId: matchedCat.id,
      categoryName: matchedCat.name,
      groupName: matchedCat.groupName,
      reason:
        typeof rec.reason === 'string' && rec.reason.trim()
          ? rec.reason.trim()
          : 'Matches merchant/description context.',
    });
  }

  return results;
}

export type CategorySuggestionsResult =
  | { readonly ok: true; readonly suggestions: readonly CategorySuggestionItem[] }
  | { readonly ok: false; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly error: Error };

export async function runUncategorizedCategorySuggestions(options: {
  readonly categories: readonly BudgetCategorySnapshot[];
  readonly uncategorized: readonly UncategorizedTransactionSnapshot[];
  readonly signal?: AbortSignal;
}): Promise<CategorySuggestionsResult> {
  if (options.uncategorized.length === 0) {
    return { ok: true, suggestions: [] };
  }
  const availableCategories = options.categories.filter(c => !c.isIncome);
  if (availableCategories.length === 0) {
    return {
      ok: false,
      error: new Error('No expense categories available in this budget yet.'),
    };
  }

  const catLines = availableCategories
    .slice(0, 80)
    .map(c => `- id="${c.id}" | ${c.groupName} / ${c.name}`)
    .join('\n');
  const txLines = options.uncategorized
    .slice(0, 15)
    .map(
      tx =>
        `- transactionId="${tx.id}" | date=${tx.date} | payee="${tx.payeeName}" | amount=${formatMoneyCents(tx.amountCents)}${tx.notes ? ` | notes="${tx.notes}"` : ''}`,
    )
    .join('\n');

  const result = await streamNimiAdvisorTurn({
    feature: 'Category Suggestions',
    messages: [
      { role: 'system', text: CATEGORY_SUGGESTIONS_SYSTEM_PROMPT },
      {
        role: 'user',
        text: `Available Categories:\n${catLines}\n\nUncategorized Transactions:\n${txLines}`,
      },
    ],
    temperature: 0.15,
    signal: options.signal,
  });

  if (!result.ok) {
    if ('blocked' in result) {
      return { ok: false, blocked: result.blocked };
    }
    if ('cancelled' in result) {
      return { ok: false, cancelled: true };
    }
    if ('error' in result) {
      return { ok: false, error: result.error };
    }
    return { ok: false, error: new Error('Nimi advisor request failed.') };
  }

  try {
    const suggestions = parseCategorySuggestionsJson(
      result.text,
      availableCategories,
      options.uncategorized,
    );
    return { ok: true, suggestions };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error
          : new Error('Failed to parse AI category suggestions.'),
    };
  }
}

export interface ParsedTransactionDraft {
  readonly payee: string;
  readonly date: string;
  readonly amount: number;
  readonly isInflow: boolean;
  readonly categorySuggestion: string;
  readonly matchedCategoryId: string;
  readonly notes: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseTransactionDraftJson(
  rawText: string,
  options: {
    readonly defaultDate: string;
    readonly categories: readonly BudgetCategorySnapshot[];
  },
): ParsedTransactionDraft {
  const cleaned = stripJsonCodeFences(rawText);
  const objStart = cleaned.indexOf('{');
  const objEnd = cleaned.lastIndexOf('}');
  const slice =
    objStart !== -1 && objEnd > objStart
      ? cleaned.slice(objStart, objEnd + 1)
      : cleaned;

  const parsed: unknown = JSON.parse(slice);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model did not return a JSON object for the draft transaction.');
  }

  const rec = parsed as Record<string, unknown>;
  const payee =
    typeof rec.payee === 'string' && rec.payee.trim()
      ? rec.payee.trim()
      : 'Unknown Payee';

  const rawDate = typeof rec.date === 'string' ? rec.date.trim() : '';
  const date = ISO_DATE_RE.test(rawDate) ? rawDate : options.defaultDate;

  let rawAmount = 0;
  if (typeof rec.amount === 'number' && Number.isFinite(rec.amount)) {
    rawAmount = rec.amount;
  } else if (typeof rec.amount === 'string') {
    const normalized = rec.amount.replace(/[^0-9.-]/g, '');
    const numeric = Number.parseFloat(normalized);
    if (Number.isFinite(numeric)) {
      rawAmount = numeric;
    }
  }

  const isInflow =
    typeof rec.isInflow === 'boolean' ? rec.isInflow : rawAmount > 0 && rec.isInflow === 'true';
  const amount = Math.round(Math.abs(rawAmount) * 100) / 100;

  const categorySuggestion =
    typeof rec.categorySuggestion === 'string'
      ? rec.categorySuggestion.trim()
      : '';
  const notes = typeof rec.notes === 'string' ? rec.notes.trim() : '';

  const lowerSuggestion = categorySuggestion.toLowerCase();
  const matchedCat = lowerSuggestion
    ? options.categories.find(
        c =>
          c.name.trim().toLowerCase() === lowerSuggestion ||
          `${c.groupName} / ${c.name}`.toLowerCase() === lowerSuggestion,
      ) ??
      options.categories.find(c =>
        c.name.trim().toLowerCase().includes(lowerSuggestion),
      )
    : undefined;

  return {
    payee,
    date,
    amount,
    isInflow,
    categorySuggestion,
    matchedCategoryId: matchedCat?.id ?? '',
    notes,
  };
}

export type ParseReceiptResult =
  | { readonly ok: true; readonly draft: ParsedTransactionDraft }
  | { readonly ok: false; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly error: Error };

export async function parseReceiptOrBankText(options: {
  readonly rawText: string;
  readonly defaultDate: string;
  readonly categories: readonly BudgetCategorySnapshot[];
  readonly signal?: AbortSignal;
}): Promise<ParseReceiptResult> {
  const trimmed = options.rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: new Error('Paste receipt, SMS, or bank transaction text first.'),
    };
  }

  const categoryList = options.categories
    .slice(0, 60)
    .map(c => `${c.groupName} / ${c.name}`)
    .join(', ');

  const userPrompt = [
    `defaultDate: ${options.defaultDate}`,
    categoryList ? `Available Categories: ${categoryList}` : '',
    'Receipt / Bank Note Text:',
    trimmed,
  ]
    .filter(Boolean)
    .join('\n\n');

  const result = await streamNimiAdvisorTurn({
    feature: 'Smart Transaction & Receipt Parser',
    messages: [
      { role: 'system', text: RECEIPT_PARSER_SYSTEM_PROMPT },
      { role: 'user', text: userPrompt },
    ],
    temperature: 0.1,
    signal: options.signal,
  });

  if (!result.ok) {
    if ('blocked' in result) {
      return { ok: false, blocked: result.blocked };
    }
    if ('cancelled' in result) {
      return { ok: false, cancelled: true };
    }
    if ('error' in result) {
      return { ok: false, error: result.error };
    }
    return { ok: false, error: new Error('Nimi advisor request failed.') };
  }

  try {
    const draft = parseTransactionDraftJson(result.text, {
      defaultDate: options.defaultDate,
      categories: options.categories,
    });
    return { ok: true, draft };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error
          : new Error('Failed to parse receipt into a structured transaction.'),
    };
  }
}
