import type { Invoice } from "@shared/schema/payment";
import { reasonTone, StatusPill } from "@/modules/mailouts";
import { cn } from "@/shared/lib/cn";
import { fmtDateTime } from "@/shared/lib/format";
import { Button } from "@/shared/ui/button";

/**
 * Whether the letters an invoice was emailed with arrived (payments.md §12, 2026-12-04): each one
 * with Sent, Delivered or Not delivered, worked out on the server by the rule a mailout's letter is
 * told by, and the reason under one that did not arrive. Newest first; nothing when the invoice
 * never went by email.
 */
export function InvoiceLetters({ invoice }: { invoice: Invoice }) {
  if (invoice.letters.length === 0) return null;
  return (
    <div>
      <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-faint">
        Sent by email
      </div>
      {/* a long run of sends scrolls here, the card itself must not */}
      <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
        {invoice.letters.map((letter) => (
          <div
            key={letter.id}
            className="rounded-(--radius-field) border border-divider bg-[#fafbfc] px-3 py-2 text-[12px]"
          >
            {/* the address in full, wrapped: a wrong one is the usual reason a letter came back */}
            <div className="flex min-w-0 items-start gap-2">
              {/* the pill keeps its words on one line; the address is what wraps */}
              <span className="shrink-0">
                <StatusPill state={letter.delivery} />
              </span>
              <span className="min-w-0 break-all text-ink-700">{letter.to}</span>
            </div>
            <div className="mt-0.5 break-words text-muted">
              {fmtDateTime(letter.sentAt)} · {letter.sentByName} · from {letter.mailbox}
            </div>
            {letter.reason && (
              <p className={cn("mt-0.5 break-words", reasonTone(letter.delivery))}>
                {letter.reason}
              </p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Billing's row marks only the letter that did not arrive (owner, 2026-12-04): the one state
 * somebody has to act on. The latest letter decides, so a letter sent again and not refused clears
 * it. A press opens the card, where the reason is in full; at a desk it is also on hover. Not on a
 * cancelled invoice: it owes nothing, so nobody chases its letter.
 */
export function NotDeliveredMark({
  invoice,
  onOpen,
}: {
  invoice: Invoice;
  onOpen: () => void;
}) {
  const latest = invoice.letters[0];
  if (invoice.cancelledAt || latest?.delivery !== "not_delivered") return null;
  const why = latest.reason ? `Not delivered: ${latest.reason}` : "Not delivered";
  return (
    <Button
      variant="text"
      className="mt-0.5 h-auto w-full px-0 text-[11px] text-danger-text hover:text-danger-text"
      title={why}
      aria-label={`${why}. Open ${invoice.number}`}
      onClick={onOpen}
    >
      Not delivered
    </Button>
  );
}
