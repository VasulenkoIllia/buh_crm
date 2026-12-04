# Real bounces, sanitised

Six delivery-status notifications from production, 19–25 Aug 2026. They exist because an **invented**
fixture agrees with whatever rule you invented alongside it, and these did not: the Yahoo one is a
dead mailbox reported as `552` with **no enhanced status code at all**, which the first draft of the
classifier would have filed as "the letter was too large" — never blacklisting an address that is
gone. Only real samples show that.

| File                                       | Stage         | Code                      | Truth                    |
| ------------------------------------------ | ------------- | ------------------------- | ------------------------ |
| `gmail-550-5.1.1-no-such-user` / `-repeat` | `RCPT TO`     | 550 5.1.1                 | mailbox gone             |
| `google-550-5.1.1-no-such-user`            | `RCPT TO`     | 550 5.1.1                 | mailbox gone             |
| `yahoo-552-no-enhanced-code`               | `end of data` | 552, **no enhanced code** | mailbox gone             |
| `ukrnet-554-5.3.0-helo` / `-repeat`        | `HELO`        | 554 5.3.0                 | our own relay's greeting |

`Status:` is `5.0.0` in all six — Exim's generic "permanent", carrying nothing. The reason lives in
`Diagnostic-Code:`, and the enhanced code inside it is **optional**. `Action:` is `failed` in all six.

## Two synthetic ones, and why they are allowed

| File                          | `Action:` | Code      | Truth                                       |
| ----------------------------- | --------- | --------- | ------------------------------------------- |
| `synthetic-delayed-451-4.7.1` | `delayed` | 451 4.7.1 | still being retried; nothing is known yet   |
| `synthetic-failed-451-4.7.1`  | `failed`  | 451 4.7.1 | the relay gave up retrying; the letter died |

**Written by hand on 2026-12-04, not captured.** No delay warning and no final failure with a 4xx
had reached the firm's mailboxes when the parser learnt to read `Action:`. They test only that
field, whose meaning RFC 3464 §2.3.3 fixes rather than anything invented beside the rule; what a
diagnostic means stays pinned by the six real ones.

Both are about the same letter (the same `References:`), in the order they would arrive: the
warning after a day on the queue, then the failure when the retries ran out. Their structure copies
the real six (the relay's Exim 4.96: boundaries, header order, the `Diagnostic-Code:`). The delay
warning's wording, its `Will-Retry-Until:` and its returning only the letter's headers
(`text/rfc822-headers`) follow Exim's default warning as far as it is known here, not a capture.

**Replace either with a real one when one arrives**, sanitised as below, and keep the tests' names.

## What was changed, and what was not

This repository is public, so every identity is replaced: real recipients, the firm's mailbox, the
relay hostname, the CRM host and its IP. **Unsubscribe tokens are stripped** — they are live and
would let anyone opt a real client out. The returned letter's **body is dropped entirely**; its
headers are kept, because `References:` quoting the original `Message-ID` is precisely the thing
these fixtures are here to prove.

Structure is otherwise byte-exact — boundaries, folding, header order, the duplicated tail in the
ukr.net diagnostic. Do not tidy it: the awkwardness is the test.

**Never add a raw production bounce here.** Sanitise identities and strip tokens first, and check
the result before staging it.
