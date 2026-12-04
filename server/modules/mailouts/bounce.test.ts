import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classify, isDeliveryReport, parseBounce } from "./bounce.js";

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`./bounce-fixtures/${name}.eml`, import.meta.url)),
    "utf8",
  );

/**
 * Six real reports, because an invented one agrees with whatever rule was invented beside it.
 * Every expectation here was read off a production bounce, not imagined.
 */
describe("reading a real delivery report", () => {
  it("recognises one, and passes ordinary mail by", () => {
    expect(isDeliveryReport(fixture("gmail-550-5.1.1-no-such-user"))).toBe(true);
    expect(isDeliveryReport("From: olena@example.com\nSubject: hello\n\nhi")).toBe(false);
  });

  it("reads Google's refusal at RCPT TO", () => {
    const b = parseBounce(fixture("gmail-550-5.1.1-no-such-user"))!;
    expect(b.email).toBe("nosuchuser@gmail.example");
    expect(b.kind).toBe("address");
    expect(b.code).toBe("5.1.1");
    expect(b.stage).toBe("RCPT TO");
    expect(b.reason).toContain("does not exist");
    // The folded diagnostic repeats "550-5.1.1" on every line; unfolded verbatim it is gibberish.
    expect(b.reason).not.toMatch(/550-5\.1\.1.*550-5\.1\.1/);
    expect(b.reason).not.toContain("http");
  });

  /**
   * The fixture that rewrote the rules. Yahoo reports a DEAD MAILBOX as bare `552` — the code an
   * earlier draft assigned to "message too large" — with no enhanced code anywhere. Classifying on
   * the number would have filed it under `letter`, so the address was never retired and the firm
   * went on writing to it.
   */
  it("believes Yahoo's words over Yahoo's number", () => {
    const b = parseBounce(fixture("yahoo-552-no-enhanced-code"))!;
    expect(b.email).toBe("bondarenko@yahoo.example");
    expect(b.kind).toBe("address");
    expect(b.code).toBe("552");
    expect(b.stage).toBe("end of data");
  });

  /**
   * The opposite mistake, and the more damaging one: ukr.net refused our relay's greeting, and the
   * report names a real client in `Final-Recipient:`. Blaming the address would blacklist a live
   * client over a setting on our own server.
   */
  it("blames the mail system, not the address, for a refused greeting", () => {
    const b = parseBounce(fixture("ukrnet-554-5.3.0-helo"))!;
    expect(b.kind).toBe("system");
    expect(b.code).toBe("5.3.0");
    expect(b.stage).toBe("HELO");
  });

  it("takes the join key out of References", () => {
    for (const name of [
      "gmail-550-5.1.1-no-such-user",
      "gmail-550-5.1.1-repeat",
      "google-550-5.1.1-no-such-user",
      "yahoo-552-no-enhanced-code",
      "ukrnet-554-5.3.0-helo",
      "ukrnet-554-5.3.0-helo-repeat",
    ]) {
      const b = parseBounce(fixture(name))!;
      expect(b, name).not.toBeNull();
      expect(b.messageId, name).toMatch(/^<.+@.+>$/);
      expect(b.email, name).toContain("@");
    }
  });
});

/**
 * `Action:` decides whether the letter is dead; the code cannot. The two reports here are
 * SYNTHETIC (see the fixtures' README): no real delay warning had arrived when this was written,
 * and they test only the field whose meaning RFC 3464 fixes.
 */
describe("what a report says became of the letter", () => {
  const REAL = [
    "gmail-550-5.1.1-no-such-user",
    "gmail-550-5.1.1-repeat",
    "google-550-5.1.1-no-such-user",
    "yahoo-552-no-enhanced-code",
    "ukrnet-554-5.3.0-helo",
    "ukrnet-554-5.3.0-helo-repeat",
  ];

  it("reads every real report as a final failure", () => {
    for (const name of REAL) expect(parseBounce(fixture(name))?.action, name).toBe("failed");
  });

  /** The bug this field fixes: the same 4xx as the failure, on a letter that may yet arrive. */
  it("knows a delay warning from a failure carrying the same code", () => {
    const delayed = parseBounce(fixture("synthetic-delayed-451-4.7.1"))!;
    const failed = parseBounce(fixture("synthetic-failed-451-4.7.1"))!;
    expect(delayed.action).toBe("delayed");
    expect(failed.action).toBe("failed");
    for (const b of [delayed, failed]) {
      expect(b.email).toBe("slowpoke@greylist.example");
      expect(b.messageId).toBe("<2d6c9a40-58e1-4b7f-a3d2-0f9e17c4b865@firm.example>");
      expect(b.code).toBe("4.7.1");
      expect(b.stage).toBe("RCPT TO");
    }
  });

  /** The relay gave up, so the letter is dead; the far server only ever said "not now". */
  it("never reads a final 4xx as a dead address", () => {
    expect(parseBounce(fixture("synthetic-failed-451-4.7.1"))!.kind).toBe("transient");
    const userUnknown = fixture("synthetic-failed-451-4.7.1").replace(
      /451 4\.7\.1 Greylisted, please try again later/g,
      "450 4.1.1 User unknown",
    );
    expect(parseBounce(userUnknown)!.kind).toBe("transient");
  });

  /**
   * A report that cannot say what it is must not be the one that hides a dead letter. The cost,
   * named in `ReportAction`: a plain-text delay warning would still mark its letter.
   */
  it("reads a report with no Action, or an unreadable one, as a failure", () => {
    const bare = fixture("gmail-550-5.1.1-no-such-user").replace(/^Action:.*\n/im, "");
    expect(bare).not.toMatch(/^Action:/im);
    expect(parseBounce(bare)?.action).toBe("failed");
    const odd = fixture("gmail-550-5.1.1-no-such-user").replace(
      "Action: failed",
      "Action: x-gone",
    );
    expect(parseBounce(odd)?.action).toBe("failed");
  });

  /** The CRM never asks for success notices, but one that arrives is no bounce. */
  it("passes a success notice by", () => {
    for (const value of ["delivered", "relayed", "expanded"]) {
      const notice = fixture("gmail-550-5.1.1-no-such-user").replace(
        "Action: failed",
        `Action: ${value}`,
      );
      expect(parseBounce(notice), value).toBeNull();
    }
  });

  /** Free text around the report must not decide whether a letter is dead. */
  it("reads Action only inside the delivery-status part", () => {
    const planted = fixture("gmail-550-5.1.1-no-such-user")
      .replace("Action: failed\n", "")
      .replace(
        "This message was created automatically",
        "Action: delayed\nThis message was created automatically",
      )
      .replace("Message-ID: <73bf", "Action: delayed\nMessage-ID: <73bf");
    expect(planted.match(/^Action: delayed$/gm)).toHaveLength(2);
    expect(parseBounce(planted)?.action).toBe("failed");
    const shouted = fixture("synthetic-delayed-451-4.7.1").replace(
      "Action: delayed",
      "ACTION: Delayed",
    );
    expect(parseBounce(shouted)?.action).toBe("delayed");
  });

  /**
   * A far server that expanded the address (an alias, a list) reports a group per address it
   * reached. A delay or a relay ahead of a failure must not hide the failure, and the address and
   * reason are the failed group's: retiring the address that was reached would lose a live one.
   */
  it("reads a failure in any group, and blames that group's address", () => {
    // the far server's own report: no X-Failed-Recipients, which only Exim writes
    const ahead = (name: string, group: string) =>
      fixture(name)
        .replace(/^X-Failed-Recipients:.*\n/m, "")
        .replace(/^Action: (\w+)$/m, `${group}\n\nAction: $1`);
    const reached = "Final-Recipient: rfc822;reached@list.example";

    const afterRelay = parseBounce(
      ahead("gmail-550-5.1.1-no-such-user", `Action: relayed\n${reached}\nStatus: 2.0.0`),
    );
    expect(afterRelay).toMatchObject({
      action: "failed",
      email: "nosuchuser@gmail.example",
      kind: "address",
    });

    const afterDelay = parseBounce(
      ahead(
        "gmail-550-5.1.1-no-such-user",
        `Action: delayed\n${reached}\nStatus: 4.0.0\nDiagnostic-Code: smtp; 451 4.7.1 Try later`,
      ),
    );
    expect(afterDelay).toMatchObject({
      action: "failed",
      email: "nosuchuser@gmail.example",
      kind: "address",
      code: "5.1.1",
    });

    const afterExpansion = parseBounce(
      ahead("synthetic-delayed-451-4.7.1", `Action: expanded\n${reached}\nStatus: 2.0.0`),
    );
    expect(afterExpansion).toMatchObject({
      action: "delayed",
      email: "slowpoke@greylist.example",
    });

    // a line with no readable value is unknown, so a failure, never a quiet delay
    for (const line of ["Action:", "Action: 5.1.1"]) {
      const unreadable = parseBounce(
        ahead("synthetic-delayed-451-4.7.1", `${line}\n${reached}`),
      );
      expect(unreadable?.action, line).toBe("failed");
    }
  });

  /** IMAP hands over CRLF; the fixtures are LF. */
  it("reads the same verdicts from CRLF mail", () => {
    const crlf = (name: string) => fixture(name).replace(/\n/g, "\r\n");
    expect(parseBounce(crlf("synthetic-delayed-451-4.7.1"))?.action).toBe("delayed");
    expect(parseBounce(crlf("synthetic-failed-451-4.7.1"))?.action).toBe("failed");
  });

  it("reads the international part, and a part left unterminated", () => {
    const global = fixture("synthetic-delayed-451-4.7.1").replace(
      "Content-type: message/delivery-status",
      "Content-Type: message/global-delivery-status",
    );
    expect(parseBounce(global)?.action).toBe("delayed");
    const source = fixture("synthetic-delayed-451-4.7.1");
    const cut = source.slice(0, source.indexOf("Will-Retry-Until:"));
    expect(cut.slice(cut.indexOf("message/delivery-status"))).not.toMatch(/\n--/);
    expect(parseBounce(cut)?.action).toBe("delayed");
  });
});

describe("what a diagnostic means", () => {
  it("never retires an address over a transient failure", () => {
    expect(classify("451 4.7.1 Greylisted, try again later").kind).toBe("transient");
    expect(classify("421 4.3.2 Service not available").kind).toBe("transient");
    expect(classify("450 4.1.1 User unknown").kind).toBe("transient");
  });

  /** A full mailbox EXISTS. Retiring it loses a client over a week of holiday photographs. */
  it("does not retire a mailbox that is merely full", () => {
    expect(classify("552 5.2.2 Mailbox full").kind).toBe("system");
    expect(classify("452 4.2.2 over quota").kind).toBe("transient");
  });

  it("retires a mailbox that is gone, whatever the number", () => {
    for (const text of [
      "550 5.1.1 User unknown",
      "552 1 Requested mail action aborted, mailbox not found",
      "550 Recipient address rejected: User unknown in virtual mailbox table",
      "553 no such user here",
    ]) {
      expect(classify(text).kind, text).toBe("address");
    }
  });

  it("keeps our own mail system's failures away from the address", () => {
    expect(classify("554 5.3.0 Invalid parameters of HELO").kind).toBe("system");
    expect(classify("550 5.7.1 Sender address rejected").kind).toBe("system");
  });

  /**
   * The case the wording rules exist for, and the only one the codes cannot save.
   *
   * A server refusing to verify OUR sender often answers in the ADDRESSING class — `5.1.x` — while
   * the failure is entirely about us. Trusting the code would retire a live client's mailbox over
   * our own configuration, which is the most damaging mistake this module can make.
   */
  it("does not retire a recipient when the SENDER is what was refused", () => {
    expect(classify("550 5.1.1 Sender verify failed").kind).toBe("system");
    expect(classify("550 5.1.0 Sender address rejected: not owned by user").kind).toBe(
      "system",
    );
    expect(classify("550 5.1.8 Sender address rejected: Domain not found").kind).toBe("system");
  });

  it("knows an oversized letter from a dead mailbox", () => {
    expect(classify("552 5.3.4 Message size exceeds fixed limit").kind).toBe("letter");
  });
});
