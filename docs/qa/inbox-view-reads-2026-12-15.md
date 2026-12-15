# Sharing notification visibility checks · 15 December 2026

**Enabled in dashboard source.** The unread list, toast cards and voice reader now check a list of notifications against a single snapshot of which answers the user is viewing. The next list starts with a fresh read. This saves synchronous work in each page that handles the inbox. The standalone renderer experiments used an earlier build, so the change has no measured whole-app saving yet.

## What changed

The [visibility reader](../../dashboard/src/lib/notification-view-presence.ts) already shares a local geometry result within one JavaScript turn. Previously, reading other windows' short-lived viewing records appended those entries to the shared local array. Repeated reads could accumulate duplicates and retain a removed remote entry for the rest of the turn. The reader now builds a separate list and collects remote inline selection IDs in the same pass. The local geometry result stays local.

The [inbox predicate](../../dashboard/src/lib/chat-notification-inbox.ts) reads and validates the snapshot on its first use. Empty lists and already hidden items avoid that scan. The [unread list](../../dashboard/src/lib/conversations/unread-client.ts) identifies messages to mark read and records to display in one traversal. Repeated presence reports for the same records also skip serialization of two unchanged lists. [Toast](../../dashboard/src/app/components/toast.tsx) and [voice](../../dashboard/src/app/components/voice-assistant-runtime.tsx) each start a new check when they process a list. No snapshot is retained across an asynchronous delivery, a poll or an account change.

The four-second heartbeat continues. It handles attendance, lease expiry and retries for failed read receipts. A notification from another page still needs a current viewing record, and a message that requires proof of visibility still needs a matching message key. The change leaves the rules for visibility, focus, real input and delivery in place.

## Measurements

The [headless Edge test](../../dashboard/tests/notification-attendance.test.mjs) checked 100 synthetic records against eight valid remote viewing records, two outside the permitted time window, one malformed entry and 40 unrelated storage keys. Both paths selected the same 11 notifications. Each path used the corrected reader. The control called it once per record. The trial used one predicate for the list. This isolates batching from the duplicate-array fix.

| Operation per 100 notifications | Per record | Per list |
| --- | ---: | ---: |
| Storage key lookups | 5,100 | 51 |
| Storage value reads | 1,100 | 11 |
| First run, median / p95 in ms | 1.40 / 2.40 | 0.10 / 0.10 |
| Second run, median / p95 in ms | 1.70 / 2.20 | 0.10 / 0.20 |
| Final suite, median / p95 in ms | 1.40 / 2.00 | Below timer resolution / 0.20 |

Each timing run alternated the order over 20 measured lists per condition after two warmup lists. The counters were removed before timing. Sub-millisecond samples approach the resolution of the browser clock. The 99% drop in storage calls applies to this list size only. It cannot be extrapolated to CPU or memory across the app.

## Verification

The fixture also checks repeated reads, a removed remote record, a replacement, a malformed message-key list, unavailable storage, Garden and Terminal aliases, inline selections, questions and approvals. The [actual unread component](../../dashboard/tests/notification-view-presence-ui.test.mjs) reads the remote record once for a storage event and preserves an unread answer. The separate [chat rendering test](../../dashboard/tests/chat-notification-real-renderer.test.mjs) now checks the [existing white bubble in light mode and charcoal in dark mode](../../dashboard/src/app/globals.css#L9453) across a theme change. The previous assertion expected charcoal immediately after switching to light mode, a [known failure](notification-polls-2026-12-14.md) that predates this work. The stylesheet is unchanged.

All 66 related unit checks and all 10 browser checks passed. TypeScript checked the five changed dashboard sources with the dashboard compiler settings. The QA TypeScript project and 27 residency, activity and graphics tests passed separately.

## Repeat from the repository root

```powershell
node --test --test-concurrency=1 dashboard/tests/signed-out-voice.test.mjs dashboard/tests/learn-notifications.test.mjs dashboard/tests/organization-notifications.test.mjs dashboard/tests/task-completion-notification.test.mjs dashboard/tests/chat-notification-inbox.test.mjs dashboard/tests/notification-history.test.mjs dashboard/tests/notification-overlay.test.mjs
node --test --test-concurrency=1 dashboard/tests/notification-attendance.test.mjs dashboard/tests/notification-view-presence-ui.test.mjs dashboard/tests/chat-notification-visibility-browser.test.mjs dashboard/tests/chat-notification-real-renderer.test.mjs dashboard/tests/chat-notification-native-delivery-browser.test.mjs dashboard/tests/notification-center-browser.test.mjs
```

The timing diagnostics are informational. The browser test fails on changed read decisions, stale messages or extra storage reads. For an isolated comparison with single-record processing, use the exported `isChatNotificationRecordViewed` on each record, as in the measurement fixture. Keep remote entries separate from the local array in either case.
