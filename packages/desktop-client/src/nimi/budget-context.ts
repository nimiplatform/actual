import { send } from '@actual-app/core/platform/client/connection';
import * as monthUtils from '@actual-app/core/shared/months';
import { q } from '@actual-app/core/shared/query';
import { integerToAmount } from '@actual-app/core/shared/util';

import { aqlQuery } from '../queries/aqlQuery';

export interface BudgetCategorySnapshot {
  readonly id: string;
  readonly name: string;
  readonly groupName: string;
  readonly isIncome: boolean;
  readonly budgetedCents: number;
  readonly spentCents: number;
  readonly balanceCents: number;
}

export interface AccountSnapshot {
  readonly id: string;
  readonly name: string;
  readonly offbudget: boolean;
  readonly closed: boolean;
}

export interface UncategorizedTransactionSnapshot {
  readonly id: string;
  readonly date: string;
  readonly amountCents: number;
  readonly payeeName: string;
  readonly notes: string;
  readonly accountId: string;
  readonly accountName: string;
}

export interface MonthlyBudgetContextSnapshot {
  readonly month: string;
  readonly budgetName: string;
  readonly totalIncomeCents: number;
  readonly totalBudgetedCents: number;
  readonly totalSpentCents: number;
  readonly toBudgetCents: number;
  readonly totalBalanceCents: number;
  readonly categories: readonly BudgetCategorySnapshot[];
  readonly accounts: readonly AccountSnapshot[];
  readonly uncategorized: readonly UncategorizedTransactionSnapshot[];
}

export function formatMoneyCents(cents: number): string {
  const amount = integerToAmount(cents);
  const sign = amount < 0 ? '-' : '';
  return `${sign}${Math.abs(amount).toFixed(2)}`;
}

/**
 * Formats a concise, transparent text summary of the active month's budget
 * that the user can inspect before explicitly sending it to the Nimi `advisor`
 * model.
 */
export function formatBudgetSummaryForAdvisor(
  snapshot: MonthlyBudgetContextSnapshot,
): string {
  const lines: string[] = [
    `Budget: ${snapshot.budgetName || 'Local Budget'}`,
    `Month: ${snapshot.month}`,
    `Total Income: ${formatMoneyCents(snapshot.totalIncomeCents)}`,
    `Total Budgeted: ${formatMoneyCents(snapshot.totalBudgetedCents)}`,
    `Total Spent: ${formatMoneyCents(snapshot.totalSpentCents)}`,
    `Ready to Assign / To Budget: ${formatMoneyCents(snapshot.toBudgetCents)}`,
    `Total Remaining Category Balance: ${formatMoneyCents(snapshot.totalBalanceCents)}`,
  ];

  const expenseCategories = snapshot.categories.filter(cat => !cat.isIncome);
  if (expenseCategories.length > 0) {
    lines.push('', 'Expense Categories (Group / Category | Budgeted | Spent | Balance):');
    for (const cat of expenseCategories.slice(0, 60)) {
      const flag = cat.balanceCents < 0 ? ' [OVERSPENT]' : '';
      lines.push(
        `- ${cat.groupName} / ${cat.name}: budgeted ${formatMoneyCents(cat.budgetedCents)}, spent ${formatMoneyCents(cat.spentCents)}, balance ${formatMoneyCents(cat.balanceCents)}${flag}`,
      );
    }
  } else {
    lines.push('', 'Expense Categories: none recorded yet.');
  }

  if (snapshot.uncategorized.length > 0) {
    lines.push(
      '',
      `Uncategorized Transactions (${snapshot.uncategorized.length} shown):`,
    );
    for (const tx of snapshot.uncategorized.slice(0, 15)) {
      lines.push(
        `- ${tx.date} | ${tx.accountName} | ${tx.payeeName || '(no payee)'} | ${formatMoneyCents(tx.amountCents)}${tx.notes ? ` | note: ${tx.notes}` : ''}`,
      );
    }
  }

  return lines.join('\n');
}

interface RawBudgetMonthResponse {
  month?: string;
  totalIncome?: number;
  totalBudgeted?: number;
  totalSpent?: number;
  toBudget?: number;
  totalBalance?: number;
  categoryGroups?: Array<{
    id: string;
    name: string;
    is_income?: boolean | number;
    hidden?: boolean | number;
    categories?: Array<{
      id: string;
      name: string;
      hidden?: boolean | number;
      is_income?: boolean | number;
      budgeted?: number;
      spent?: number;
      received?: number;
      balance?: number;
    }>;
  }>;
}

/**
 * Loads the active budget's monthly category totals, open accounts, and recent
 * uncategorized transactions from Actual's local SQLite worker.
 */
export async function loadActiveBudgetContext(options: {
  readonly month?: string;
  readonly budgetName?: string;
}): Promise<MonthlyBudgetContextSnapshot> {
  const targetMonth = options.month || monthUtils.currentMonth();

  const [monthDataRaw, accountsRes, payeesRes, uncategorizedRes] =
    await Promise.all([
      send('api/budget-month', { month: targetMonth }).catch(() => null),
      aqlQuery(
        q('accounts')
          .filter({ closed: false })
          .select(['id', 'name', 'offbudget', 'closed']),
      ).catch(() => ({ data: [] })),
      aqlQuery(q('payees').select(['id', 'name'])).catch(() => ({ data: [] })),
      aqlQuery(
        q('transactions')
          .filter({
            category: null,
            is_parent: false,
            transfer_id: null,
          })
          .select([
            'id',
            'date',
            'amount',
            'payee',
            'imported_payee',
            'notes',
            'account',
          ])
          .orderBy({ date: 'desc' })
          .limit(20),
      ).catch(() => ({ data: [] })),
    ]);

  const accounts: AccountSnapshot[] = (
    (accountsRes?.data as Array<{
      id: string;
      name: string;
      offbudget?: boolean | number;
      closed?: boolean | number;
    }>) ?? []
  ).map(acc => ({
    id: acc.id,
    name: acc.name,
    offbudget: Boolean(acc.offbudget),
    closed: Boolean(acc.closed),
  }));

  const accountNameById = new Map<string, string>(
    accounts.map(acc => [acc.id, acc.name]),
  );

  const payeeNameById = new Map<string, string>(
    (
      (payeesRes?.data as Array<{ id: string; name?: string | null }>) ?? []
    ).map(p => [p.id, p.name ?? '']),
  );

  const monthData = (monthDataRaw ?? {}) as RawBudgetMonthResponse;
  const categories: BudgetCategorySnapshot[] = [];

  for (const group of monthData.categoryGroups ?? []) {
    if (group.hidden) {
      continue;
    }
    const groupIsIncome = Boolean(group.is_income);
    for (const cat of group.categories ?? []) {
      if (cat.hidden) {
        continue;
      }
      const isIncome = groupIsIncome || Boolean(cat.is_income);
      categories.push({
        id: cat.id,
        name: cat.name,
        groupName: group.name,
        isIncome,
        budgetedCents: typeof cat.budgeted === 'number' ? cat.budgeted : 0,
        spentCents: isIncome
          ? typeof cat.received === 'number'
            ? cat.received
            : 0
          : typeof cat.spent === 'number'
            ? cat.spent
            : 0,
        balanceCents: typeof cat.balance === 'number' ? cat.balance : 0,
      });
    }
  }

  const uncategorized: UncategorizedTransactionSnapshot[] = (
    (uncategorizedRes?.data as Array<{
      id: string;
      date?: string;
      amount?: number;
      payee?: string | null;
      imported_payee?: string | null;
      notes?: string | null;
      account?: string;
    }>) ?? []
  ).map(tx => ({
    id: tx.id,
    date: tx.date ?? '',
    amountCents: typeof tx.amount === 'number' ? tx.amount : 0,
    payeeName:
      (tx.payee ? payeeNameById.get(tx.payee) : '') ||
      tx.imported_payee ||
      '(unknown payee)',
    notes: tx.notes ?? '',
    accountId: tx.account ?? '',
    accountName: (tx.account ? accountNameById.get(tx.account) : '') || 'Account',
  }));

  return {
    month: targetMonth,
    budgetName: options.budgetName || 'Local Budget',
    totalIncomeCents:
      typeof monthData.totalIncome === 'number' ? monthData.totalIncome : 0,
    totalBudgetedCents:
      typeof monthData.totalBudgeted === 'number' ? monthData.totalBudgeted : 0,
    totalSpentCents:
      typeof monthData.totalSpent === 'number' ? monthData.totalSpent : 0,
    toBudgetCents:
      typeof monthData.toBudget === 'number' ? monthData.toBudget : 0,
    totalBalanceCents:
      typeof monthData.totalBalance === 'number' ? monthData.totalBalance : 0,
    categories,
    accounts,
    uncategorized,
  };
}
