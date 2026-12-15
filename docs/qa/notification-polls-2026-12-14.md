# Compiling the two inbox queries once per database

14 December 2026 · Windows · Node 24.14.1 · in-memory SQLite

**Enabled in source for the next build.** The [notification store](../../dashboard/src/lib/chat-notifications/store.ts) now prepares the large pending and unread statements once per open database connection. Each read still checks the current account and its baselines, binds the parameters again and executes the original SQL. A concurrent reader gets its own statement if the first is busy. The two weak maps keep no response snapshots, user IDs or notification rows. Delivery timers, inserts, dismissals and reads use the existing paths. Set `NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS=0` for a new build to restore per-call preparation.

## Measurements

The [benchmark](../../dashboard/scripts/measure-chat-polls.mjs) used fresh in-memory databases for every batch. Each of 260 polls alternated between two accounts and included both lists. The populated fixture started with twelve replies per owner, dismissed ten per owner and verified that two remained. The control and candidate each warmed up before six pairs per workload. The order alternated. Timings below are medians across batches. Each p95 describes a single pending and unread read together. CPU covers the whole driver batch, including result hashing.

| Workload | Comparison | CPU ms per batch | Wall ms per batch | p95 ms per poll |
| --- | --- | ---: | ---: | ---: |
| Empty | [Unchanged control twice](chat-polls-aa-2026-12-14.json) | 156.5 / 156 | 157.2 / 153.3 | 0.638 / 0.643 |
| Pending | Unchanged control twice | 188 / 203 | 190.5 / 200.8 | 0.858 / 1.030 |
| Empty | [Opt-in](chat-polls-ab-2026-12-14.json) | 156 / 62.5 | 157.5 / 54.6 | 0.685 / 0.234 |
| Pending | Opt-in | 195.5 / 94 | 198.7 / 86.7 | 0.859 / 0.356 |
| Empty | [Rollback and default](chat-polls-default-2026-12-14.json) | 156 / 62 | 157.2 / 55.0 | 0.649 / 0.231 |
| Pending | Rollback and default | 195.5 / 86 | 193.6 / 85.0 | 0.847 / 0.348 |

The default reduced median batch CPU by 60% with an empty inbox and 56% with pending notices. Both the opt-in and final default runs improved CPU, elapsed time and p95 in all six pairs per workload. Every result digest matched. The comparison ran alongside a standalone build, so host load varied. The fixture isolates statement preparation and execution. It does not measure total app CPU, delivery latency, private memory, high-volume histories or first-click performance. The two cached statements consume some SQLite memory while a connection is open.

## Verification

The [inbox test](../../dashboard/tests/chat-notification-inbox.test.mjs) covers both accounts, a separate database, schema changes, new messages, dismissal, an active cursor and the rollback path. With reuse enabled it counted two query preparations over six pairs of reads. A nested reader temporarily added one and the original statement remained usable afterward. The rollback prepared twelve over the first six reads.

The unchanged suite passed 50 of 51 checks. After adding the query test, both the explicit opt-in and the new default passed 51 of 52. The same [light-theme color assertion](../../dashboard/tests/chat-notification-real-renderer.test.mjs#L236) expects charcoal. The [stylesheet](../../dashboard/src/app/globals.css#L9453) renders the light bubble white and applies charcoal in dark mode. No visual rules or expectations were changed.

Run these from the checkout with a new JSON path. Use `--aa` for two rollback batches, `--ab` to opt in explicitly or `--default` for the configured default.

```powershell
node dashboard/scripts/measure-chat-polls.mjs .tmp-notification-measurement.json --default
node --test --test-concurrency=1 dashboard/tests/chat-notification-inbox.test.mjs dashboard/tests/notification-history.test.mjs dashboard/tests/chat-notification-real-renderer.test.mjs dashboard/tests/chat-notification-visibility-browser.test.mjs dashboard/tests/learn-notifications.test.mjs
```

## Sharing one session lookup on navigation

The [mixed workspace test](garden-binding-2026-12-14.md) counted 100 session reads over 50 client-side selections. The root layout mounts [Recall startup](../../dashboard/src/app/components/recall-autostart.tsx) and [the desktop relay](../../dashboard/src/app/components/chatgpt-web-tab-agent.tsx). Both recheck the session on pathname changes. The [shared read](../../dashboard/src/app/components/navigation-session.ts) pairs one call from each effect for the same path in the current document. Either the second reader consumes the promise or the next microtask drops the reference, even if the request has yet to finish. Each consumer still handles its own cancellation and the relay still needs the desktop bridge. Session broadcasts remain disabled for these reads.

The [headless browser test](../../dashboard/tests/navigation-session-browser.test.mjs) bundles both real effects, React and the installed NextAuth client, with a simulated path, relay lock and local endpoint responses. With both consumers active, 50 path changes made 100 session requests with sharing disabled and 50 with the default. Both runs announced Recall once and called the relay lock 50 times. Both checked a signed-out page, ignored the old owner's responses after a rapid A → B → A transition and recognized the new owner. With the relay unavailable each made a single request. A later call with a pending response performs a new read. No session result survives in the helper.

Set `NEXT_PUBLIC_BREADBOARD_SHARE_NAVIGATION_SESSION=0` and rebuild to disable pairing. This measures a request count in the browser fixture. The standalone workspace build predates this optimization. Whole-app memory, CPU and first-click effects remain unmeasured.

```powershell
node --test --test-concurrency=1 dashboard/tests/navigation-session-browser.test.mjs dashboard/tests/recall-autostart-lifecycle.test.mjs dashboard/tests/recall-wiring.test.mjs
```
