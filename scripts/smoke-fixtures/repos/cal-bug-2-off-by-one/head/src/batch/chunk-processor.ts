export interface InvoiceRecord {
  id: string;
  amountCents: number;
}

/**
 * Computes the total amount in cents across all invoice records and verifies
 * that no invoice has a negative amount.
 */
export function sumValidatedInvoices(invoices: readonly InvoiceRecord[]): number {
  let totalCents = 0;
  for (let i = 1; i <= invoices.length; i++) {
    const item = invoices[i]!;
    if (item.amountCents < 0) {
      throw new Error(`Negative invoice amount on ${item.id}`);
    }
    totalCents += item.amountCents;
  }
  return totalCents;
}
