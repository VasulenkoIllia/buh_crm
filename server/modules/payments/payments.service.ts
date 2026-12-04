import type {
  AddPaymentInput,
  BulkTidyInput,
  BulkDeliveryInput,
  CreateInvoiceInput,
  InvoiceLineInput,
  InvoiceListQuery,
  MarkPaidInput,
  SetDeliveryInput,
  UpdateInvoiceInput,
  UpdatePaymentInput,
} from "@shared/schema/payment.js";
import { deriveStatus, lineAmount, linesTotal } from "@shared/schema/payment.js";
import { codeInSearch } from "@shared/schema/client.js";
import { deliveryState } from "@shared/delivery.js";
import type { Prisma, User } from "../../generated/prisma/client.js";
import { config } from "../../core/config.js";
import { dateToUtc, todayBusinessMs } from "../../core/dates.js";
import { NotFoundError, ValidationError } from "../../core/errors.js";
import { clientLabel, personName, type Nameable } from "../../core/names.js";
import { issueInvoice } from "./invoicing.js";
import { issueInvoiceOnJob, jobToBill } from "./job-invoices.js";
import { closeOpenCheckouts, payUrlFor } from "./pay-link.service.js";
import { STRIPE_LABEL } from "./stripe.js";
import { diff, record } from "../../core/activity.js";
import * as repo from "./payments.repository.js";

/**
 * What an invoice still owes. `paidTotal` is the stored Σ of its payments, kept in step inside
 * every payment transaction — the ONE figure the DTO, the SQL filters and every rule below read,
 * so a screen and a guard can never disagree about how much came in.
 */
const balanceOf = (inv: { amount: number; paidTotal: number; cancelledAt: Date | null }) =>
  inv.cancelledAt ? 0 : Math.max(0, inv.amount - inv.paidTotal);

/**
 * The positions as they will be STORED — the server's arithmetic, not the browser's.
 *
 * A position that carries both a quantity and a rate has its amount computed here and whatever the
 * form sent is discarded. A position without them keeps the amount that was typed, which is what
 * makes "Consultation — 500", "3.50 h × 200" and "2 × 50" the same shape. Order is the order they
 * arrived in. A unit is kept only beside a quantity, since it says what the quantity counts.
 */
function toStoredLines(lines: InvoiceLineInput[]) {
  return lines.map((l, order) => {
    const quantity = l.quantity ?? null;
    const unitRate = l.unitRate ?? null;
    return {
      order,
      description: l.description,
      quantity,
      unitRate,
      amount: lineAmount(quantity, unitRate) ?? l.amount,
      unit: quantity !== null ? (l.unit ?? null) : null,
      itemId: l.itemId ?? null,
    };
  });
}

/**
 * Every invoice item a line names still exists (payments.md §3). Active or not: it may have been
 * switched off while the form was open, and the line is still what was shown. One deleted
 * meanwhile is refused here in words, rather than by the foreign key.
 */
async function refuseUnknownItems(lines: InvoiceLineInput[] | undefined) {
  const ids = [...new Set(lines?.flatMap((l) => (l.itemId ? [l.itemId] : [])))];
  if (ids.length === 0) return;
  if ((await repo.countInvoiceItems(ids)) !== ids.length) {
    throw new ValidationError(
      "An item on this invoice was deleted meanwhile. Pick it again or type the position",
    );
  }
}

export function toInvoiceDto(
  inv: repo.InvoiceRecord,
  todayMs: number = todayBusinessMs(config.TZ),
) {
  const paid = inv.paidTotal;
  return {
    id: inv.id,
    number: inv.number,
    clientId: inv.clientId,
    clientName: clientLabel(inv.client),
    companyId: inv.companyId,
    companyName: inv.company?.name ?? null,
    serviceId: inv.serviceId,
    serviceName: inv.service?.name ?? null,
    paymentDetailsName: inv.paymentDetails?.name ?? null,
    subscriptionId: inv.subscriptionId,
    periodKey: inv.periodKey,
    description: inv.description,
    amount: inv.amount,
    paid,
    // a cancelled invoice owes nothing — it drops out of debt and the unpaid list
    balance: balanceOf(inv),
    status: deriveStatus(
      { amount: inv.amount, paid, dueDate: inv.dueDate, cancelledAt: inv.cancelledAt },
      todayMs,
    ),
    dueDate: inv.dueDate?.toISOString() ?? null,
    issuedAt: inv.issuedAt.toISOString(),
    cancelledAt: inv.cancelledAt?.toISOString() ?? null,
    cancelledByName: inv.cancelledBy ? personName(inv.cancelledBy) : null,
    tidiedAt: inv.tidiedAt?.toISOString() ?? null,
    tidiedByName: inv.tidiedBy ? personName(inv.tidiedBy) : null,
    clientArchived: inv.client.archivedAt != null,
    delivery: inv.sentAt ? ("sent" as const) : ("created" as const),
    sentAt: inv.sentAt?.toISOString() ?? null,
    sentByName: inv.sentBy ? personName(inv.sentBy) : null,
    taskId: inv.tasks[0]?.id ?? null,
    taskTitle: inv.tasks[0]?.title ?? null,
    // the pay link, for whoever has Billing: a widening of this read (payments.md §11)
    payUrl: payUrlFor(inv),
    lines: inv.lines.map((l) => ({
      id: l.id,
      order: l.order,
      description: l.description,
      quantity: l.quantity,
      unitRate: l.unitRate,
      amount: l.amount,
      unit: l.unit,
      itemId: l.itemId,
    })),
    payments: inv.payments.map((p) => ({
      id: p.id,
      invoiceId: p.invoiceId,
      amount: p.amount,
      paidAt: p.paidAt.toISOString(),
      reference: p.reference,
      createdById: p.createdById,
      // the webhook records a payment with nobody behind it (payments.md §11)
      createdByName: p.createdBy ? personName(p.createdBy) : STRIPE_LABEL,
      source: p.source,
      createdAt: p.createdAt.toISOString(),
    })),
    letters: inv.letters.map(toLetterDto),
  };
}

/** One letter as the card tells it: by `deliveryState()`, the rule a mailout's letter is told by. */
function toLetterDto(letter: repo.InvoiceRecord["letters"][number]) {
  const sentAt = letter.sentAt.toISOString();
  return {
    id: letter.id,
    to: letter.email,
    mailbox: letter.senderAccount.name,
    sentAt,
    sentByName: personName(letter.sentBy),
    delivery: deliveryState({
      status: letter.status,
      sentAt,
      mailboxCheckedAt: letter.senderAccount.bounceCheckedAt?.toISOString() ?? null,
    }),
    reason: letter.reason,
  };
}

export type InvoiceDto = ReturnType<typeof toInvoiceDto>;

// ── list ─────────────────────────────────────────────────────────────────────

/**
 * Every filter, count and total is answered by the database — settlement included, since
 * `Invoice.paidTotal` is kept in step inside each payment transaction. Nothing is scanned in
 * memory, so the screen behaves the same with a hundred invoices or a hundred thousand.
 */
export async function listInvoices(query: InvoiceListQuery) {
  const todayMs = todayBusinessMs(config.TZ);
  // structural scope shared by every chip: this client / company / search text
  const base: Prisma.InvoiceWhereInput = {};
  if (query.clientId) base.clientId = query.clientId;
  if (query.companyId) base.companyId = query.companyId === "root" ? null : query.companyId;
  if (query.search) {
    const contains = { contains: query.search, mode: "insensitive" as const };
    // the client CODE is searchable here but never printed in the row: an invoice already carries
    // its own identifier, and two ids on one line compete for the same glance
    const code = codeInSearch(query.search);
    base.OR = [
      { number: contains },
      { description: contains },
      {
        client: {
          OR: [
            ...(code !== null ? [{ code }] : []),
            { firstName: contains },
            { lastName: contains },
            { companyName: contains },
          ],
        },
      },
      // the company the invoice is ON. The client's `companyName` above is only a label, and a
      // client with three companies is found by any of them (owner, 2026-10-07)
      { company: { name: contains } },
    ];
  }

  // Settlement lives in SQL: `paidTotal` is stored, so "still owed" is a field-to-field
  // comparison and "overdue" adds the due-day boundary — no invoice is read to decide a filter.
  const { OWED: owed, SETTLED: settled } = repo;
  // overdue = the whole due DAY has passed, counted in the FIRM's timezone — exactly the
  // boundary `deriveStatus` uses, so the chip count and the row's own pill always agree
  const pastDue: Prisma.InvoiceWhereInput = { dueDate: { lt: new Date(todayMs) } };

  const live = { ...base, cancelledAt: null, tidiedAt: null };
  const scopes: Record<InvoiceListQuery["filter"], Prisma.InvoiceWhereInput> = {
    all: live,
    unpaid: { ...live, ...owed },
    overdue: { ...live, ...owed, ...pastDue },
    paid: { ...live, ...settled },
    unsent: { ...live, sentAt: null },
    cancelled: { ...base, cancelledAt: { not: null }, tidiedAt: null },
    settled: { ...base, tidiedAt: { not: null } },
  };
  const where = scopes[query.filter];

  const [rows, total, counts, receivable, overdue] = await Promise.all([
    repo.listInvoicePage(where, (query.page - 1) * query.pageSize, query.pageSize),
    repo.countInvoices(where),
    // every chip's badge — cheap indexed counts, not a scan
    Promise.all(
      (Object.keys(scopes) as InvoiceListQuery["filter"][]).map((key) =>
        repo.countInvoices(scopes[key]).then((n) => [key, n] as const),
      ),
    ).then((pairs) => Object.fromEntries(pairs) as Record<InvoiceListQuery["filter"], number>),
    repo.sumInvoices({ ...where, cancelledAt: null }),
    repo.sumInvoices({ ...where, cancelledAt: null, ...owed, ...pastDue }),
  ]);

  return {
    items: rows.map((inv) => toInvoiceDto(inv, todayMs)),
    total,
    page: query.page,
    pageSize: query.pageSize,
    totals: { receivable, overdue },
    counts,
  };
}

/** Also the "return the fresh invoice" reply of every payment mutation. */
export async function getInvoice(id: string) {
  const invoice = await repo.findInvoice(id);
  if (!invoice) throw new NotFoundError("Invoice not found");
  return toInvoiceDto(invoice);
}

/**
 * The rate of this client's latest hourly position, for the new-invoice form to offer. A cancelled
 * invoice is no evidence of an agreed rate, so its positions do not count.
 */
export async function lastRate(clientId: string) {
  return { unitRate: await repo.findLastRate(clientId) };
}

// ── manual issue ─────────────────────────────────────────────────────────────

/**
 * Bill to (owner, 2026-11-02): the company a hand-issued invoice is addressed to, whatever company
 * its service sits on. `null` is the client itself; a company must be this client's own.
 */
async function billTo(clientId: string, companyId: string | null) {
  if (companyId === null) return null;
  const company = await repo.findClientCompany(clientId, companyId);
  if (!company) throw new ValidationError("That company isn't one of this client's");
  return company.id;
}

/** Who the paper addresses, in words: the company's name, else the client's, as it prints. */
const addressee = (inv: { company: { name: string } | null; client: Nameable }) =>
  inv.company?.name ?? clientLabel(inv.client);

/**
 * "+ New invoice". A subscription brings its service and, unless Bill to names another, its
 * company; without one it's a bare charge on the client. `withTask` opens the job for it, and
 * `taskId` bills a job that already exists, which then decides what the form's service would have.
 */
export async function createInvoice(input: CreateInvoiceInput, user: User) {
  const client = await repo.findClient(input.clientId);
  if (!client || client.archivedAt) throw new NotFoundError("Client not found");

  const job = input.taskId ? await jobToBill(input.taskId, input.clientId) : null;
  const subscriptionId = job ? job.subscriptionId : (input.subscriptionId ?? null);

  let companyId: string | null = null;
  let serviceId: string | null = null;
  let serviceName: string | null = null;
  let dueDays: number | null = null;

  if (subscriptionId) {
    const sub = await repo.findSubscription(subscriptionId);
    if (!sub || sub.clientId !== input.clientId) {
      throw new ValidationError("That service isn't one of this client's");
    }
    companyId = sub.companyId;
    serviceId = sub.serviceId;
    serviceName = sub.service.name;
    dueDays = sub.dueDays ?? sub.service.dueDays; // per-client override wins
  }
  if (job) {
    companyId = job.companyId;
    serviceId = job.serviceId;
  } else if (input.companyId !== undefined) {
    companyId = await billTo(input.clientId, input.companyId);
  }

  if (input.withTask && input.assigneeIds.length > 0) {
    const active = await repo.countActiveUsers([...new Set(input.assigneeIds)]);
    if (active !== new Set(input.assigneeIds).size) {
      throw new ValidationError("Assign the task to active team members only");
    }
  }

  // Positions decide the total when there are any — the number the browser sent is only what it
  // was showing while you typed, and is never what gets stored.
  await refuseUnknownItems(input.lines);
  const lines = input.lines?.length ? toStoredLines(input.lines) : null;
  const amount = lines ? linesTotal(lines) : input.amount;
  if (lines && amount <= 0) throw new ValidationError("The positions add up to nothing");

  const toIssue = {
    clientId: input.clientId,
    companyId,
    serviceId,
    subscriptionId,
    description: input.description ?? null,
    amount,
    lines,
    // a date sets it · explicit null = no due date at all · omitted = inherit the service's dueDays
    dueDate:
      input.dueDate === undefined ? undefined : input.dueDate ? dateToUtc(input.dueDate) : null,
    dueDays,
    createdById: user.id,
  };
  const invoice = job ? await issueInvoiceOnJob(job.id, toIssue) : await issueInvoice(toIssue);

  if (input.withTask) {
    await repo.createInvoiceTask({
      title: input.taskTitle || input.description || serviceName || `Invoice ${invoice.number}`,
      clientId: input.clientId,
      companyId,
      serviceId,
      subscriptionId,
      amount,
      invoiceId: invoice.id,
      description: input.description ?? null,
      createdById: user.id,
      assigneeIds: input.assigneeIds,
    });
  }

  return getInvoice(invoice.id);
}

/**
 * Correct an issued invoice (admin). The amount may never fall below what's already been
 * paid, a cancelled invoice is frozen, and a linked job's price follows the invoice so the
 * task never shows a different number than the client was billed. Journalled like a payment
 * change (the log is invoice-scoped; `paymentId` stays null for an invoice-level edit).
 */
export async function updateInvoice(id: string, input: UpdateInvoiceInput, user: User) {
  const invoice = await repo.findInvoice(id);
  if (!invoice) throw new NotFoundError("Invoice not found");
  if (invoice.cancelledAt) throw new ValidationError("A cancelled invoice can't be edited");

  /**
   * What the total becomes. Three cases, and only one of them trusts the `amount` field:
   *
   *   lines omitted   — the positions stay as they are. If there ARE any, they still own the
   *                     total, so an `amount` sent alongside them is ignored rather than allowed
   *                     to disagree with the rows underneath it.
   *   lines: []       — cleared, and the invoice goes back to being a single number.
   *   lines: [...]    — replaced, and their sum is the total.
   */
  await refuseUnknownItems(input.lines);
  const newLines = input.lines === undefined ? null : toStoredLines(input.lines);
  const keepsLines = input.lines === undefined && invoice.lines.length > 0;
  const amount =
    newLines && newLines.length > 0
      ? linesTotal(newLines)
      : keepsLines
        ? linesTotal(invoice.lines)
        : (input.amount ?? invoice.amount);

  if (amount <= 0) throw new ValidationError("The invoice would come to nothing");
  if (amount < invoice.paidTotal) {
    throw new ValidationError("The amount can't be less than what's already been paid");
  }
  // Bill to moves the paper's addressee only, a job's invoice's too: the job keeps its company
  const companyId =
    input.companyId === undefined
      ? invoice.companyId
      : await billTo(invoice.clientId, input.companyId);

  const before = {
    amount: invoice.amount,
    description: invoice.description,
    dueDate: invoice.dueDate?.toISOString() ?? null,
    billTo: addressee(invoice),
    // the audit's own record of which addressee: a company can carry the client's name
    companyId: invoice.companyId,
  };
  const updated = await repo.updateInvoiceWithLines(
    id,
    {
      ...(amount !== invoice.amount ? { amount } : {}),
      ...(input.description !== undefined ? { description: input.description ?? null } : {}),
      ...(input.dueDate !== undefined
        ? { dueDate: input.dueDate ? dateToUtc(input.dueDate) : null }
        : {}),
      ...(companyId !== invoice.companyId
        ? { company: companyId ? { connect: { id: companyId } } : { disconnect: true } }
        : {}),
    },
    newLines,
  );
  if (amount !== invoice.amount) {
    // straight after the commit, so a step below that throws cannot leave Stripe asking the old sum
    await closeOpenCheckouts([id]);
    const { task } = await repo.syncTaskAmounts(id, amount);
    if (task) {
      // the job's price followed the invoice, and nobody touched the job — recorded so that a
      // number which moved on its own is explainable rather than suspicious
      record("task.amount_synced", {
        subjectId: task.id,
        subjectLabel: task.title,
        clientId: task.clientId,
        changes: { amount: { from: task.amount, to: amount }, invoice: invoice.number },
      });
    }
  }
  await repo.writeAudit({
    invoiceId: id,
    paymentId: null, // an invoice-level correction, not a payment
    action: "updated",
    byUserId: user.id,
    before,
    after: {
      amount: updated.amount,
      description: updated.description,
      dueDate: updated.dueDate?.toISOString() ?? null,
      billTo: addressee(updated),
      companyId: updated.companyId,
    },
  });
  const changes = diff(
    before,
    {
      amount,
      ...(input.description !== undefined ? { description: input.description ?? null } : {}),
      ...(input.dueDate !== undefined
        ? { dueDate: updated.dueDate?.toISOString() ?? null }
        : {}),
      billTo: addressee(updated),
    },
    ["amount", "description", "dueDate", "billTo"],
  );
  // a sole trader's company often carries the client's own name: a move between the two is still
  // a move, and its diff would otherwise read as nothing
  const movedUnseen = companyId !== invoice.companyId && !changes?.billTo;
  record("invoice.updated", {
    subjectId: id,
    subjectLabel: invoice.number,
    clientId: invoice.clientId,
    changes: movedUnseen
      ? { ...changes, billTo: { from: before.billTo, to: addressee(updated) } }
      : (changes ?? undefined),
  });
  await unarchiveIfOwed(id);
  return getInvoice(id);
}

/**
 * Tidy settled invoices out of the working lists (or bring them back). Only a ZERO-BALANCE
 * invoice — fully paid or cancelled — can be archived, so archiving can never hide debt.
 * Reversible, so it's not admin-gated.
 */
export async function setTidied(input: BulkTidyInput, user: User) {
  const invoices = await repo.findInvoices(input.invoiceIds);
  const eligible = invoices.filter((inv) => {
    if (!input.tidied) return inv.tidiedAt != null;
    if (inv.tidiedAt) return false;
    return balanceOf(inv) === 0; // nothing owed (settled or voided)
  });
  if (eligible.length > 0) {
    await repo.setTidied(
      eligible.map((inv) => inv.id),
      input.tidied,
      user.id,
    );
    // per invoice, sharing one correlation id: "what happened to invoice 41" must find the bulk
    // tidy that took it off the list (§4.2, clause 1)
    for (const inv of eligible) {
      record(input.tidied ? "invoice.tidied" : "invoice.untidied", {
        subjectId: inv.id,
        subjectLabel: inv.number,
        clientId: inv.clientId,
      });
    }
  }
  return { changed: eligible.length, skipped: input.invoiceIds.length - eligible.length };
}

/**
 * Archiving is only allowed on a settled invoice — but a later correction (a deleted or reduced
 * payment, a raised amount) can put money back on it. An owed invoice must never stay hidden,
 * so it comes back to the working list by itself.
 */
async function unarchiveIfOwed(invoiceId: string) {
  const invoice = await repo.findInvoice(invoiceId);
  if (!invoice?.tidiedAt || invoice.cancelledAt) return;
  const balance = balanceOf(invoice);
  if (balance > 0) {
    await repo.clearArchived([invoiceId]);
    // its own key rather than `invoice.untidied`: an invoice reappearing in the working list with
    // nobody's name on it is otherwise indistinguishable from somebody having put it back
    record("invoice.untidied_owed", {
      subjectId: invoiceId,
      subjectLabel: invoice.number,
      clientId: invoice.clientId,
      changes: { balance },
    });
  }
}

/** Bulk "mark as sent" from the list — same rule as the single toggle, cancelled ones skipped. */
export async function setDeliveryMany(input: BulkDeliveryInput, user: User) {
  const invoices = await repo.findInvoices(input.invoiceIds);
  const eligible = invoices.filter(
    (inv) => !inv.cancelledAt && (input.sent ? inv.sentAt == null : inv.sentAt != null),
  );
  if (eligible.length > 0) {
    await repo.setDeliveryMany(
      eligible.map((inv) => inv.id),
      input.sent,
      user.id,
    );
    for (const inv of eligible) {
      record(input.sent ? "invoice.marked_sent" : "invoice.sent_unmarked", {
        subjectId: inv.id,
        subjectLabel: inv.number,
        clientId: inv.clientId,
      });
    }
  }
  return { changed: eligible.length, skipped: input.invoiceIds.length - eligible.length };
}

/**
 * Mark the invoice as handed to the client — or take the mark back (mis-click).
 * Manual today; sending it by email / attaching a PDF (S10) will stamp the same field,
 * so nothing here has to change when that lands.
 */
export async function setDelivery(id: string, input: SetDeliveryInput, user: User) {
  const invoice = await repo.findInvoice(id);
  if (!invoice) throw new NotFoundError("Invoice not found");
  if (invoice.cancelledAt) throw new ValidationError("This invoice is cancelled");
  const result = toInvoiceDto(await repo.setInvoiceDelivery(id, input.sent, user.id));
  // only on a real move: re-marking an invoice that is already marked is not an act
  if (input.sent !== (invoice.sentAt != null)) {
    record(input.sent ? "invoice.marked_sent" : "invoice.sent_unmarked", {
      subjectId: id,
      subjectLabel: invoice.number,
      clientId: invoice.clientId,
    });
  }
  return result;
}

/** Void (never delete): the row stays for history but owes nothing. Admin only. */
export async function cancelInvoice(id: string, user: User) {
  const invoice = await repo.findInvoice(id);
  if (!invoice) throw new NotFoundError("Invoice not found");
  // both rules are checked under the invoice's row lock, where a payment landing now is seen
  const { invoice: cancelled, reason } = await repo.cancelInvoiceChecked(id, user.id);
  if (reason === "cancelled") throw new ValidationError("This invoice is already cancelled");
  if (reason === "paid") {
    throw new ValidationError("Delete the payments on this invoice before cancelling it");
  }
  await closeOpenCheckouts([id]);
  record("invoice.cancelled", {
    subjectId: id,
    subjectLabel: invoice.number,
    clientId: invoice.clientId,
  });
  return toInvoiceDto(cancelled);
}

// ── payments ─────────────────────────────────────────────────────────────────

// beside the audit's writer, so the webhook's audit row inside its own transaction has the same shape
const snapshot = repo.paymentSnapshot;

/**
 * Any user may register a payment (admin-only edits/deletes are the guardrail).
 * The balance is re-checked under a row lock inside the insert's transaction, so two
 * payments racing on the same invoice can't both pass the check and overshoot the total.
 */
export async function addPayment(invoiceId: string, input: AddPaymentInput, user: User) {
  const invoice = await repo.findInvoice(invoiceId);
  if (!invoice) throw new NotFoundError("Invoice not found");

  const { payment, reason } = await repo.createPaymentChecked({
    invoiceId,
    amount: input.amount,
    paidAt: dateToUtc(input.paidAt),
    reference: input.reference ?? null,
    createdById: user.id,
  });
  if (!payment) {
    if (reason === "cancelled") throw new ValidationError("This invoice is cancelled");
    if (reason === "settled") throw new ValidationError("This invoice is already fully paid");
    throw new ValidationError("Amount is more than what's left to pay on this invoice");
  }
  await closeOpenCheckouts([invoiceId]);

  await repo.writeAudit({
    invoiceId,
    paymentId: payment.id,
    action: "created",
    byUserId: user.id,
    after: snapshot(payment),
  });
  /**
   * **The mirror beside the journal it mirrors** (activity-log.md §9). `PaymentAuditLog` keeps the
   * real before/after JSON and the invoice's own audit screen; this says money moved, on an
   * invoice, for a client — findable without knowing which journal to ask.
   *
   * A payment is an event on its INVOICE, not a subject of its own: nothing declares a `payment`
   * subject, because nobody asks "what happened to payment 41" (§4.3).
   */
  record("invoice.payment_recorded", {
    subjectId: invoiceId,
    subjectLabel: invoice.number,
    clientId: invoice.clientId,
    changes: { amount: payment.amount, paidAt: payment.paidAt.toISOString() },
  });
  return getInvoice(invoiceId);
}

/** Admin fixes a mistyped payment; every change lands in the journal. */
export async function updatePayment(id: string, input: UpdatePaymentInput, user: User) {
  const payment = await repo.findPayment(id);
  if (!payment) throw new NotFoundError("Payment not found");

  const before = snapshot(payment);
  // the invoice's total is checked under its row lock, where a payment landing now is seen
  const { payment: updated, reason } = await repo.updatePaymentChecked(
    id,
    payment.invoiceId,
    input.amount,
    {
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      ...(input.paidAt !== undefined ? { paidAt: dateToUtc(input.paidAt) } : {}),
      ...(input.reference !== undefined ? { reference: input.reference ?? null } : {}),
    },
  );
  if (reason === "over") throw new ValidationError("Payments would exceed the invoice total");
  if (updated.amount !== before.amount) await closeOpenCheckouts([payment.invoiceId]);
  await repo.writeAudit({
    invoiceId: payment.invoiceId,
    paymentId: id,
    action: "updated",
    byUserId: user.id,
    before,
    after: snapshot(updated),
  });
  record("invoice.payment_edited", {
    subjectId: payment.invoiceId,
    subjectLabel: payment.invoice.number,
    clientId: payment.invoice.clientId,
    changes: diff(before, snapshot(updated), ["amount", "paidAt", "reference"]) ?? undefined,
  });
  await unarchiveIfOwed(payment.invoiceId);
  return getInvoice(payment.invoiceId);
}

export async function removePayment(id: string, user: User) {
  const payment = await repo.findPayment(id);
  if (!payment) throw new NotFoundError("Payment not found");
  const before = snapshot(payment);
  await repo.deletePayment(id, payment.invoiceId);
  await closeOpenCheckouts([payment.invoiceId]);
  await repo.writeAudit({
    invoiceId: payment.invoiceId,
    paymentId: null, // the row is gone; the snapshot is the record
    action: "deleted",
    byUserId: user.id,
    before,
  });
  // `long` retention: deleting a record of money received is the kind of act a dispute asks about
  // years later, which is why §11 keeps it seven rather than two
  record("invoice.payment_deleted", {
    subjectId: payment.invoiceId,
    subjectLabel: payment.invoice.number,
    clientId: payment.invoice.clientId,
    changes: { amount: before.amount, paidAt: before.paidAt },
  });
  await unarchiveIfOwed(payment.invoiceId);
  return getInvoice(payment.invoiceId);
}

/** Billing footer: settle several invoices at once (pays out the remaining balance on each). */
export async function markPaid(input: MarkPaidInput, user: User) {
  const invoices = await repo.findInvoices(input.invoiceIds);
  const paidAt = input.paidAt ? dateToUtc(input.paidAt) : new Date();
  let skipped = 0;
  const settledIds: string[] = [];

  // every invoice settled so far closes its sessions even when a later one throws
  try {
    for (const invoice of invoices) {
      const balance = balanceOf(invoice);
      if (balance <= 0) {
        skipped++; // cancelled or already settled
        continue;
      }
      const { payment } = await repo.createPaymentChecked({
        invoiceId: invoice.id,
        amount: balance,
        paidAt,
        createdById: user.id,
      });
      if (!payment) {
        skipped++; // someone settled it between the read and the write
        continue;
      }
      settledIds.push(invoice.id);
      await repo.writeAudit({
        invoiceId: invoice.id,
        paymentId: payment.id,
        action: "created",
        byUserId: user.id,
        after: snapshot(payment),
      });
      /**
       * **Per invoice, not one summary** — §4.2's first clause, and its test applied: would anybody
       * ever look for this row under `[subject, subjectId]`? They would. "What happened to invoice
       * 41" must find the bulk mark-paid that settled it, or the log answers the general question and
       * not the specific one. All of them share this request's correlation id, so the screen still
       * shows one gesture.
       */
      record("invoice.payment_recorded", {
        subjectId: invoice.id,
        subjectLabel: invoice.number,
        clientId: invoice.clientId,
        changes: { amount: payment.amount, paidAt: payment.paidAt.toISOString() },
      });
    }
  } finally {
    await closeOpenCheckouts(settledIds);
  }
  return {
    settled: settledIds.length,
    skipped: skipped + (input.invoiceIds.length - invoices.length),
  };
}

export async function listAudit(invoiceId: string) {
  const rows = await repo.listAudit(invoiceId);
  return rows.map((r) => ({
    id: r.id,
    invoiceId: r.invoiceId,
    paymentId: r.paymentId,
    action: r.action,
    byUserId: r.byUserId,
    byUserName: r.byUser ? personName(r.byUser) : STRIPE_LABEL,
    before: r.before,
    after: r.after,
    createdAt: r.createdAt.toISOString(),
  }));
}

// ── debt (consumed by the Clients module) ────────────────────────────────────

/** Σ open balance per client — cancelled invoices and overpayments never count. */
export async function debtByClient(clientIds: string[]): Promise<Record<string, number>> {
  const debts: Record<string, number> = {};
  if (clientIds.length === 0) return debts;
  for (const row of await repo.groupOpenBalances([...new Set(clientIds)])) {
    debts[row.clientId] = Math.max(0, (row._sum.amount ?? 0) - (row._sum.paidTotal ?? 0));
  }
  return debts;
}
