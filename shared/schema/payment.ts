import { z } from "zod";
import { isPastBusinessDate, localBusinessTodayMs } from "../dates.js";
import { money, paginated, uuid } from "./common.js";
import {
  deliveryStateSchema,
  invoiceDelivery,
  invoiceLineUnit,
  invoiceStatus,
  type InvoiceLineUnit,
} from "./enums.js";

// S7 Payments. Invoices originate from tasks (one-time jobs), from the per-period
// subscription sweep, or are issued manually. Money is USD minor units; paid/balance/
// status are DERIVED (never stored) — see `deriveStatus` below, the single source of
// that rule for both sides.

// ── DTOs ─────────────────────────────────────────────────────────────────────

export const paymentSchema = z.object({
  id: uuid,
  invoiceId: uuid,
  amount: money,
  paidAt: z.iso.datetime(),
  /** external reconcile number (bank statement / accounting system) */
  reference: z.string().nullable(),
  /** null for a payment the Stripe webhook recorded; `createdByName` then says Stripe */
  createdById: uuid.nullable(),
  createdByName: z.string(),
  /** typed by a person, or recorded by the Stripe webhook (payments.md §11) */
  source: z.enum(["manual", "stripe"]),
  createdAt: z.iso.datetime(),
});
export type Payment = z.infer<typeof paymentSchema>;

/**
 * One position on an invoice.
 *
 * `quantity` is HUNDREDTHS OF A UNIT — 2.50 h = 250, 2 items = 200 — so it is an integer for the
 * same reason money is: a float hour times a rate is where the last cent goes missing. Both it and
 * `unitRate` are optional, so one shape covers "Consultation — 500", "3.50 h × 200 = 700" and
 * "2 × 50 = 100". `unit` says what is counted; null on a line from before units, read as hours.
 */
export const invoiceLineSchema = z.object({
  id: uuid,
  order: z.number().int(),
  description: z.string(),
  quantity: z.number().int().nullable(),
  unitRate: money.nullable(),
  amount: money,
  unit: invoiceLineUnit.nullable(),
  /** the invoice item it was picked from; the line's own fields above are what it says */
  itemId: uuid.nullable(),
});
export type InvoiceLine = z.infer<typeof invoiceLineSchema>;

/** A line counts items only when it says so: a line from before units counted hours. */
export const isItemLine = (line: { unit?: InvoiceLineUnit | null }) => line.unit === "item";

/** Items are counted whole: 2 items, never 2.5. The server refuses it, and the form says so first. */
export const FRACTIONAL_ITEMS = "Items are counted in whole numbers";
export const isFractionalItemCount = (line: {
  unit?: InvoiceLineUnit | null;
  quantity?: number | null;
}) => isItemLine(line) && line.quantity != null && line.quantity % 100 !== 0;

/** Quantity × rate, hours or items, in minor units — the ONE place the arithmetic lives, so both sides agree. */
export function lineAmount(quantity: number | null, unitRate: number | null): number | null {
  if (quantity == null || unitRate == null) return null;
  return Math.round((quantity * unitRate) / 100);
}

/** What an invoice's amount must be, given its lines. Empty list = the amount stands on its own. */
export const linesTotal = (lines: { amount: number }[]) =>
  lines.reduce((sum, l) => sum + l.amount, 0);

/**
 * One letter the invoice was emailed with (payments.md §12). `delivery` is worked out on the
 * server by `deliveryState()`, the same rule a mailout's letter is told by.
 */
export const invoiceLetterSchema = z.object({
  id: uuid,
  /** the address it went to, as it was then */
  to: z.string(),
  mailbox: z.string(),
  sentAt: z.iso.datetime(),
  sentByName: z.string(),
  delivery: deliveryStateSchema,
  /** why it did not arrive, already a sentence; null while nothing came back */
  reason: z.string().nullable(),
});
export type InvoiceLetter = z.infer<typeof invoiceLetterSchema>;

export const invoiceSchema = z.object({
  id: uuid,
  number: z.string().min(1),
  clientId: uuid,
  clientName: z.string(),
  companyId: uuid.nullable(),
  companyName: z.string().nullable(),
  serviceId: uuid.nullable(),
  serviceName: z.string().nullable(),
  /**
   * The payment details set it was issued with, by name. Its text is on the paper only (payments.md
   * §10). `null` = issued before sets existed, or while there were none.
   */
  paymentDetailsName: z.string().nullable(),
  subscriptionId: uuid.nullable(),
  /** set for per-period invoices (e.g. "2026-07", "2026-Q3") */
  periodKey: z.string().nullable(),
  description: z.string().nullable(),
  amount: money,
  /** derived: Σ payments */
  paid: money,
  /** derived: amount − paid (0 once cancelled) */
  balance: money,
  /** derived from paid/dueDate/cancelledAt */
  status: invoiceStatus,
  dueDate: z.iso.datetime().nullable(),
  issuedAt: z.iso.datetime(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelledByName: z.string().nullable(),
  /** delivery state, orthogonal to payment: "created" until it goes out, then "sent" */
  delivery: invoiceDelivery,
  sentAt: z.iso.datetime().nullable(),
  sentByName: z.string().nullable(),
  /** settled business tidied out of the working lists (never deleted) */
  tidiedAt: z.iso.datetime().nullable(),
  tidiedByName: z.string().nullable(),
  /** the owner client is archived — the money is still owed, so the row stays visible + flagged */
  clientArchived: z.boolean(),
  /** the job this invoice was issued for (one-time task), if any */
  taskId: uuid.nullable(),
  taskTitle: z.string().nullable(),
  /**
   * The pay link, `https://<domain>/pay/<token>` (payments.md §11): set only while Stripe is on and
   * the invoice owes something and is not cancelled. Copy pay link shows exactly when it is set.
   */
  payUrl: z.string().nullable(),
  /** the breakdown; empty = a single amount, which is how every invoice looked before lines */
  lines: z.array(invoiceLineSchema),
  payments: z.array(paymentSchema),
  /** the letters it was emailed with, newest first; empty when it never went by email */
  letters: z.array(invoiceLetterSchema),
});
export type Invoice = z.infer<typeof invoiceSchema>;

/**
 * What Send by email on an invoice would do (payments.md §12), shown before anybody presses Send.
 * Read the same way the send reads it, so the window cannot promise a letter the send refuses.
 */
export const invoiceEmailPreviewSchema = z.object({
  /** the invoice company's address, else the client's: the address the PDF prints */
  to: z.string().nullable(),
  /** the mailbox marked for invoices, with its From; null when none is */
  mailbox: z.object({ name: z.string(), from: z.string() }).nullable(),
  subject: z.string().nullable(),
  /** the letter as the client will read it; null when it cannot go */
  html: z.string().nullable(),
  /** the PDF it carries, named as Download names it */
  fileName: z.string(),
  /** why it cannot go; null = it can */
  blockedReason: z.string().nullable(),
});
export type InvoiceEmailPreview = z.infer<typeof invoiceEmailPreviewSchema>;

export const invoiceListSchema = paginated(invoiceSchema).extend({
  /** totals across the WHOLE filtered set (not just this page) */
  totals: z.object({ receivable: money, overdue: money }),
  /** how many invoices each filter chip would show, in the current client/search scope */
  counts: z.object({
    all: z.number().int(),
    unpaid: z.number().int(),
    overdue: z.number().int(),
    paid: z.number().int(),
    unsent: z.number().int(),
    cancelled: z.number().int(),
    settled: z.number().int(),
  }),
});
export type InvoiceList = z.infer<typeof invoiceListSchema>;

// ── derived status (shared rule) ─────────────────────────────────────────────

/**
 * cancelled > paid > overdue > partial > unpaid.
 *
 * Overdue starts once the whole due DAY has passed — due dates are business dates in the UI
 * ("due 08/08/2026"), and the stored value is a midnight date for period invoices but a real
 * timestamp for job invoices (issue + N days). Both are compared as calendar days by the shared
 * `isPastBusinessDate`, so an invoice due today is never already late. The SAME rule decides an
 * overdue TASK (`isTaskOverdue`) and the Billing overdue filter in SQL — one definition, one answer.
 *
 * `todayMs` is today as a business date (see shared/dates.ts) — injectable for tests, and passed
 * explicitly by the server so the firm timezone decides the day, not the process timezone.
 */
/**
 * Is this job billed by an invoice that still COUNTS?
 *
 * A cancelled invoice is void — no balance, out of the debt, out of the unpaid list — so a job
 * pointing at one is not billed. Reading `invoiceId` alone strands such a job: it cannot be
 * re-invoiced (the billing guard sees a link), its price cannot be corrected, and it cannot be
 * called off either, which is how a user found the last of those on 2026-08-28.
 *
 * Here rather than in either module because BOTH ask it — Tasks before locking a price or calling
 * a job off, Payments before issuing a second invoice for the same work. It was written out twice,
 * and the two copies agreeing was luck rather than design (audit, 2026-08-28).
 */
export function hasLiveInvoice(job: {
  invoiceId: string | null;
  invoice?: { cancelledAt: Date | null } | null;
}): boolean {
  return !!job.invoiceId && !job.invoice?.cancelledAt;
}

export function deriveStatus(
  invoice: {
    amount: number;
    paid: number;
    dueDate: Date | string | null;
    cancelledAt: Date | string | null;
  },
  todayMs: number = localBusinessTodayMs(),
): z.infer<typeof invoiceStatus> {
  if (invoice.cancelledAt) return "cancelled";
  if (invoice.paid >= invoice.amount) return "paid";
  if (isPastBusinessDate(invoice.dueDate, todayMs)) return "overdue";
  return invoice.paid > 0 ? "partial" : "unpaid";
}

// ── inputs ───────────────────────────────────────────────────────────────────

export const invoiceListQuery = z.object({
  /** the Billing screen's filter chips; "all" hides nothing but cancelled invoices */
  filter: z
    .enum(["all", "unpaid", "overdue", "paid", "unsent", "cancelled", "settled"])
    .default("all"),
  clientId: uuid.optional(),
  /** which of the client's companies the invoice concerns; "root" = the client itself */
  companyId: z.union([uuid, z.literal("root")]).optional(),
  search: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type InvoiceListQuery = z.infer<typeof invoiceListQuery>;

/** `download=1` saves the PDF; without it the browser opens it. */
export const invoicePdfQuery = z.object({
  download: z.enum(["1"]).optional(),
});

export const lastRateQuery = z.object({ clientId: uuid });

/** What the new-invoice form offers as the rate of an hourly position. */
export const lastRateSchema = z.object({ unitRate: money.nullable() });
export type LastRate = z.infer<typeof lastRateSchema>;

export const unbilledJobsQuery = z.object({ clientId: uuid });

/** A one-time job of a client that no live invoice bills: what can take a hand-issued invoice. */
export const unbilledJobSchema = z.object({
  id: uuid,
  title: z.string(),
  amount: money.nullable(),
  done: z.boolean(),
  subscriptionId: uuid.nullable(),
  serviceName: z.string().nullable(),
  companyId: uuid.nullable(),
  companyName: z.string().nullable(),
});
export type UnbilledJob = z.infer<typeof unbilledJobSchema>;

/** Attaching an issued invoice to a job (admin). The job's price follows the invoice. */
export const attachInvoiceInput = z.object({ taskId: uuid });

/**
 * Manual invoice (design: "+ New invoice"). A subscription pins the service + company
 * target exactly like a task does; without one the invoice is a bare client charge.
 * `withTask` additionally opens a job for it, already linked to this invoice.
 */
/**
 * A position as the form sends it. `amount` is sent so the browser can show a live total, and is
 * RECOMPUTED on the server whenever hours and a rate are both present — the total a client types
 * is never the total that gets stored.
 */
export const invoiceLineInput = z
  .object({
    description: z.string().trim().min(1, "Name the position").max(200),
    /** hundredths of a unit; null = a flat position with no quantity */
    quantity: z.number().int().min(1).max(1_000_00).nullable().optional(),
    unitRate: money.nullable().optional(),
    amount: money.min(0),
    /** what the quantity counts; omitted = hours, as every caller before units sent */
    unit: invoiceLineUnit.nullable().optional(),
    /**
     * The invoice item it was picked from (payments.md §3). Only a record of where it came from:
     * the server stores the fields above as sent and never reads the item's price.
     */
    itemId: uuid.nullable().optional(),
  })
  .refine((l) => !isFractionalItemCount(l), { path: ["quantity"], message: FRACTIONAL_ITEMS });
export type InvoiceLineInput = z.infer<typeof invoiceLineInput>;

export const createInvoiceInput = z
  .object({
    clientId: uuid,
    subscriptionId: uuid.nullable().optional(),
    description: z.string().trim().max(500).optional(),
    amount: money.min(1, "Amount is required"),
    /** a date sets it · `null` = explicitly no due date · omitted = inherit the service's dueDays */
    dueDate: z.iso.date().nullable().optional(),
    /** positions; when given, the invoice's amount is their sum and `amount` above is ignored */
    lines: z.array(invoiceLineInput).max(50).optional(),
    withTask: z.boolean().default(false),
    taskTitle: z.string().trim().max(200).optional(),
    assigneeIds: z.array(uuid).max(20).default([]),
    /** an existing one-time job this invoice bills; the job then decides service and company */
    taskId: uuid.optional(),
    /**
     * Who the invoice is addressed to (owner, 2026-11-02): one of the client's companies, or `null`
     * for the client itself. Omitted = the service's company, as before Bill to existed. A job
     * still decides its own.
     */
    companyId: uuid.nullable().optional(),
  })
  .refine((v) => !v.withTask || !!(v.taskTitle || v.description), {
    path: ["taskTitle"],
    message: "Name the task (or fill the description)",
  })
  .refine((v) => !v.withTask || !v.taskId, {
    path: ["taskId"],
    message: "An invoice opens a new task or bills an existing job, not both",
  });
export type CreateInvoiceInput = z.infer<typeof createInvoiceInput>;

/**
 * Correcting an issued invoice (admin). Amount may never drop below what's already been
 * paid, and a cancelled invoice is frozen. A linked job's price follows the invoice.
 */
export const updateInvoiceInput = z.object({
  amount: money.min(1).optional(),
  /**
   * Omitted = the positions are left alone (every caller before this one).
   * `[]` = cleared, and then `amount` decides the total again.
   * Non-empty = replaced wholesale, and the total is their sum.
   */
  lines: z.array(invoiceLineInput).max(50).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  /** a date sets it · `null` clears it · omitted keeps the current one */
  dueDate: z.iso.date().nullable().optional(),
  /**
   * Bill to (owner, 2026-11-03): one of the client's companies, `null` for the client itself,
   * omitted keeps it. A job's invoice too: only the paper's addressee moves, the job keeps its own.
   */
  companyId: uuid.nullable().optional(),
});
export type UpdateInvoiceInput = z.infer<typeof updateInvoiceInput>;

export const addPaymentInput = z.object({
  amount: money.min(1, "Amount is required"),
  paidAt: z.iso.date(),
  reference: z.string().trim().max(120).nullable().optional(),
});
export type AddPaymentInput = z.infer<typeof addPaymentInput>;

export const updatePaymentInput = z.object({
  amount: money.min(1).optional(),
  paidAt: z.iso.date().optional(),
  reference: z.string().trim().max(120).nullable().optional(),
});
export type UpdatePaymentInput = z.infer<typeof updatePaymentInput>;

/**
 * Mark an invoice as handed to the client (or take the mark back). Manual today; when
 * invoice-by-email / PDF land (S10) the same field is stamped by the sender.
 */
export const setDeliveryInput = z.object({ sent: z.boolean() });
export type SetDeliveryInput = z.infer<typeof setDeliveryInput>;

/** Billing footer: settle several invoices at once (records the remaining balance on each). */
export const markPaidInput = z.object({
  invoiceIds: z.array(uuid).min(1).max(100),
  paidAt: z.iso.date().optional(),
});
export type MarkPaidInput = z.infer<typeof markPaidInput>;

/** Same footer, for the other two bulk marks — no money moves, so both are reversible. */
export const bulkDeliveryInput = z.object({
  invoiceIds: z.array(uuid).min(1).max(100),
  sent: z.boolean(),
});
export type BulkDeliveryInput = z.infer<typeof bulkDeliveryInput>;

export const bulkTidyInput = z.object({
  invoiceIds: z.array(uuid).min(1).max(100),
  tidied: z.boolean(),
});
export type BulkTidyInput = z.infer<typeof bulkTidyInput>;

/** What a bulk mark actually did — the UI reports skips instead of silently doing less. */
export const bulkResultSchema = z.object({
  changed: z.number().int(),
  skipped: z.number().int(),
});
export type BulkResult = z.infer<typeof bulkResultSchema>;
