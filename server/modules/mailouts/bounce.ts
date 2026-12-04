/**
 * Reading a delivery report.
 *
 * The rules here were written against six real bounces (`bounce-fixtures/`), and every one of them
 * changed something an invented sample would have agreed with. The important ones:
 *
 *   - **`Status:` is useless.** Exim writes a generic `5.0.0` for every kind of failure. The reason
 *     lives in `Diagnostic-Code:`.
 *   - **The enhanced code is optional.** Yahoo reports a dead mailbox as bare `552` with no `5.x.y`
 *     anywhere, so classifying on the number alone filed it as "the letter was too large" — never
 *     blacklisting an address that is gone.
 *   - **Wording outranks the number.** "mailbox not found" means the address died whatever code
 *     carried it.
 *   - **`Action:` says whether the letter is dead, the code does not** (RFC 3464 §2.3.3, read since
 *     2026-12-04). A delay warning carries the same 4xx as the final failure that may follow it,
 *     days later, when the relay gives up. Read by the code alone, the warning marked a letter Not
 *     delivered for ever, and the reader could not tell it from the real failure.
 *
 * Pure: text in, verdict out. No mailbox, no database, no clock.
 */

/** What the failure was ABOUT, which decides what may be done in response. */
export type BounceKind =
  /** the recipient's mailbox is gone — the only kind that may retire an address */
  | "address"
  /** a mail system between us and them, quite possibly our own — blame no address for it */
  | "system"
  /** the message itself was unacceptable, usually its size */
  | "letter"
  /**
   * 4.x.x: the far server only ever refused for now. In a final report it means the relay gave up
   * retrying, so the letter is dead, but the far server never said the address was: never retired
   */
  | "transient";

/**
 * What the report says became of the letter, from `Action:` (RFC 3464 §2.3.3).
 *
 *   failed   the sending server gave up: the letter is dead
 *   delayed  still being retried: nothing is known yet, so nothing may be marked (owner, 2026-12-04)
 *
 * A notice with no `Action:` (a plain-text one, with no delivery-status part) is read as `failed`,
 * as every report was before, and so is a value outside the RFC: a report that cannot say what it
 * is should not be the one that hides a dead letter. The cost is that a plain-text delay warning,
 * if one ever comes, still marks its letter. A success notice (`delivered`, `relayed`, `expanded`)
 * is not a bounce, and `parseBounce` passes it by.
 */
export type ReportAction = "failed" | "delayed";

export interface Bounce {
  /** the address that failed, lower-cased */
  email: string;
  /** the original `Message-ID`, when the report quotes one — the exact join key */
  messageId: string | null;
  kind: BounceKind;
  /** the enhanced code when present, else the bare three-digit reply */
  code: string;
  /** the receiving server's own words, trimmed to something a person can read */
  reason: string;
  /** which SMTP command drew the refusal: RCPT TO, HELO, end of data… */
  stage: string | null;
  action: ReportAction;
}

const HEADER = (raw: string, name: string): string | null => {
  // Unfolds continuation lines, which is how every long header in a DSN arrives.
  const re = new RegExp(`^${name}:[ \\t]*([^\\n]*(?:\\n[ \\t]+[^\\n]*)*)`, "im");
  const m = re.exec(raw);
  return m ? m[1].replace(/\s+/g, " ").trim() : null;
};

/** True when this looks like a delivery report rather than ordinary mail. */
export function isDeliveryReport(raw: string): boolean {
  const type = HEADER(raw, "content-type") ?? "";
  if (/report-type=["']?delivery-status/i.test(type)) return true;
  // Servers that send a plain-text notice instead of a proper report still announce themselves.
  const from = (HEADER(raw, "from") ?? "").toLowerCase();
  return /mailer-daemon|postmaster/.test(from);
}

/**
 * Wording that names a dead RECIPIENT mailbox, whatever code the server attached to it.
 *
 * "Sender address rejected" is deliberately absent. It contains "address rejected" and was being
 * read as a dead recipient — so a server refusing OUR From would have retired a live client's
 * address. Anything about the sender belongs to `SYSTEM_WORDS`.
 */
const ADDRESS_WORDS =
  /no such (user|mailbox|recipient)|user unknown|does not exist|doesn'?t exist|mailbox not found|unknown user|recipient (address )?rejected|invalid recipient|user not found|no mailbox here/i;
const FULL_WORDS = /mailbox (is )?full|over quota|quota exceeded|insufficient storage/i;

/** Wording that blames a mail system — ours or theirs — and never the recipient. */
const SYSTEM_WORDS =
  /sender (address )?(rejected|verify|denied)|from address|\bhelo\b|\behlo\b|\bspf\b|dkim|dmarc|relay (access )?denied|not permitted to send|blocked using|blacklist|spam|policy/i;
const SIZE_WORDS =
  /message (file )?too (big|large)|size (of the message )?exceeds|exceeds (the )?(fixed )?maximum/i;

/**
 * What a diagnostic means.
 *
 * Order matters and is the lesson of the fixtures: the words are consulted before the number,
 * because Yahoo's `552 … mailbox not found` is a dead address wearing the code for an oversized
 * message. A classifier that trusted the number would have kept writing to it forever.
 */
export function classify(diagnostic: string): { kind: BounceKind; code: string } {
  const enhanced = /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(diagnostic)?.[1] ?? null;
  const basic = /\b([245]\d\d)\b/.exec(diagnostic)?.[1] ?? null;
  const code = enhanced ?? basic ?? "";
  const severity = (enhanced ?? basic ?? "5")[0];

  // Transient first: the far server called the refusal temporary, so nothing about the address may
  // be read into it, even once the relay has given up and the report is final (owner, 2026-12-04).
  if (severity === "4") return { kind: "transient", code };

  // A full mailbox EXISTS. Retiring it would lose a client over a week of holiday photographs.
  if (FULL_WORDS.test(diagnostic)) return { kind: "system", code };
  // Ahead of the address words, because "Sender address rejected" contains "address rejected" and
  // is about US. Reading it as a dead recipient would retire a live client over our own setup.
  if (SYSTEM_WORDS.test(diagnostic)) return { kind: "system", code };
  if (ADDRESS_WORDS.test(diagnostic)) return { kind: "address", code };
  if (SIZE_WORDS.test(diagnostic)) return { kind: "letter", code };

  if (enhanced?.startsWith("5.1.")) return { kind: "address", code };
  if (enhanced?.startsWith("5.2.")) return { kind: "system", code };
  if (enhanced?.startsWith("5.3.")) return { kind: "system", code };
  if (enhanced?.startsWith("5.5.")) return { kind: "system", code };
  return { kind: "system", code };
}

/**
 * The stage of the conversation the refusal arrived at.
 *
 * Matched against the known verbs rather than "everything up to the colon", which dragged the
 * command's argument along with it — `HELO illion-web` instead of `HELO`. The stage is what
 * corroborates the classification: `RCPT TO` and `end of data` mean the recipient was examined;
 * `HELO` and `MAIL FROM` mean it never was, so no address is implicated.
 */
function stageOf(raw: string): string | null {
  const m =
    /SMTP error from remote mail server after (end of data|initial connection|connection|MAIL FROM|RCPT TO|STARTTLS|HELO|EHLO|DATA|BDAT|AUTH)/i.exec(
      raw,
    );
  return m ? m[1].toUpperCase().replace("END OF DATA", "end of data") : null;
}

/**
 * The diagnostic as one line.
 *
 * `Diagnostic-Code:` folds across several lines and repeats the enhanced code on each, which reads
 * as gibberish once unfolded ("550-5.1.1 … 550-5.1.1 … 550 5.1.1 …"). The leading repeats are
 * dropped so what reaches the screen is a sentence.
 */
function tidy(diagnostic: string): string {
  let kept = false;
  return (
    diagnostic
      .replace(/\s+/g, " ")
      .trim()
      // "smtp; 550 …" — the type prefix names the protocol, and no reader needs telling.
      .replace(/^(smtp|x-[\w-]+)\s*;\s*/i, "")
      // Keep the FIRST code and drop every later repeat. An earlier attempt dropped them all,
      // which left the classifier reading a three-digit number out of Google's session id.
      .replace(/\b\d{3}[- ]\d{1,3}\.\d{1,3}\.\d{1,3}\b[ ]*/g, (m) => {
        if (kept) return "";
        kept = true;
        return m;
      })
      .replace(/\s*https?:\/\/\S+/g, "")
      // Google signs off with an opaque session id: it identifies the conversation, not the failure.
      .replace(/\s+[\w-]{16,}\s*-\s*g?smtp\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

const SUCCESS_ACTIONS = new Set(["delivered", "relayed", "expanded"]);

/** One recipient's fields in a delivery-status part (RFC 3464 §2.3). */
interface RecipientGroup {
  /** lower-cased; "" when the line holds no readable value, which counts as unknown */
  action: string;
  recipient: string | null;
  diagnostic: string | null;
}

/**
 * The recipient groups of the report's delivery-status part; empty when it has none.
 *
 * Read only inside that part: the human-readable part and the returned letter are free text, and a
 * line there that happens to start "Action:" must not decide whether a letter is dead. Groups are
 * separated by blank lines; a group with no `Action:` (the per-message fields) is not one.
 */
function groupsOf(raw: string): RecipientGroup[] {
  const part = /^content-type:[ \t]*message\/(global-)?delivery-status/im.exec(raw);
  if (!part) return [];
  const rest = raw.slice(part.index);
  const end = rest.search(/\n--/);
  const fields = end === -1 ? rest : rest.slice(0, end);
  return fields.split(/\r?\n(?:[ \t]*\r?\n)+/).flatMap((block) => {
    const action = /^Action:[ \t]*(\S*)/im.exec(block)?.[1];
    if (action === undefined) return [];
    return [
      {
        action: action.toLowerCase(),
        recipient:
          /^Final-Recipient:[^;\n]*;[ \t]*([^\r\n]+)/im.exec(block)?.[1]?.trim() ?? null,
        diagnostic:
          /^Diagnostic-Code:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/im.exec(block)?.[1] ?? null,
      },
    ];
  });
}

/**
 * What the report says became of the letter, and the group that says it.
 *
 * Every group, not the first. A letter goes to one address, but a far server that expanded it (an
 * alias, a list) reports one group per address it reached, and a `delayed` or `relayed` group
 * ahead of a `failed` one would otherwise hide the failure (review, 2026-12-04). So any failure, or
 * any value outside the RFC, makes the report a failure; it is a delay only when nothing failed.
 * The deciding group is also where the address and the reason are read from, so a report never
 * retires the address that was reached over the one that failed.
 */
function verdictOf(raw: string): {
  action: ReportAction | "delivered";
  group?: RecipientGroup;
} {
  const groups = groupsOf(raw);
  if (groups.length === 0) return { action: "failed" };
  const failed = groups.find((g) => g.action !== "delayed" && !SUCCESS_ACTIONS.has(g.action));
  if (failed) return { action: "failed", group: failed };
  const delayed = groups.find((g) => g.action === "delayed");
  return delayed ? { action: "delayed", group: delayed } : { action: "delivered" };
}

/**
 * Read one report. Returns null when the message is not one, names no failed address, or says the
 * letter arrived.
 *
 * The join key is taken from `References:` — the original `Message-ID`, quoted back — with the
 * failed address as the fallback the caller matches on when it is absent.
 */
export function parseBounce(raw: string): Bounce | null {
  if (!isDeliveryReport(raw)) return null;
  const { action, group } = verdictOf(raw);
  if (action === "delivered") return null;

  // the deciding group's own fields when there is one, never another group's
  const email =
    HEADER(raw, "x-failed-recipients") ??
    (group ? group.recipient : /^Final-Recipient:\s*[^;]*;\s*(.+)$/im.exec(raw)?.[1]?.trim()) ??
    null;
  if (!email) return null;

  const diagRaw =
    (group
      ? group.diagnostic
      : /^Diagnostic-Code:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/im.exec(raw)?.[1]) ??
    /SMTP error from remote mail server[^\n]*\n((?:[ \t]+[^\n]+\n?)+)/i.exec(raw)?.[1] ??
    "";
  const diagnostic = tidy(diagRaw);

  const references = HEADER(raw, "references");
  const messageId = references ? (/<([^>]+)>/.exec(references)?.[0] ?? null) : null;

  return {
    email: email.split(",")[0].trim().toLowerCase(),
    messageId,
    ...classify(diagnostic),
    reason: diagnostic || "The receiving server gave no reason.",
    stage: stageOf(raw),
    action,
  };
}
