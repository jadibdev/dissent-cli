import { sumValidatedInvoices, type InvoiceRecord } from "../batch/chunk-processor.js";

export interface MonthlyRollup {
  accountId: string;
  totalCents: number;
  count: number;
}

export function buildMonthlyRollup(
  accountId: string,
  records: readonly InvoiceRecord[],
): MonthlyRollup {
  return {
    accountId,
    totalCents: sumValidatedInvoices(records),
    count: records.length,
  };
}
