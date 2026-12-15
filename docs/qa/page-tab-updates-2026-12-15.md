# Which tab updates need a React render?

15 December 2026 · Headless Edge · synthetic 26-tab window

**Enabled in dashboard source.** The page title spacer, navigation progress, anchored navigation guard and browser shortcut now ignore unrelated tab selections. Each component previously committed an update on every selection in the isolated test. All four stayed mounted with no commits during the same 50 selections after the change.

| React Profiler observations | Before | After |
| --- | ---: | ---: |
| Page title bar | 50 | 0 |
| Navigation progress | 50 | 0 |
| Anchored navigation guard | 50 | 0 |
| Browser shortcut | 50 | 0 |
| Final observed tab state revision | 50 | 50 |
| Preload subscriptions | 1 | 1 |

The [test](../../dashboard/tests/desktop-tab-subscribers.test.mjs) bundled the four components with the real [desktop tab store](../../dashboard/src/lib/desktop-browser-tabs.ts). The fixture provides the router, preload and side-chat menu. Each selection publishes a fresh copy of the full 26-entry state with an updated presentation revision. The test alternates the current page and a second tab while the persistent desktop shell owns the window controls. The measurements count commits for each profiled component independently. Several components can commit together. They do not measure display frames, CPU time or Windows memory.

The same test ran before and after the edit. The original implementation passed the behavior checks and failed the new zero-update assertion with 50 observations per component. The updated implementation passed. The test verifies that changing the anchored flag still protects navigation, disabling tabs hides the shortcut, and switching to a legacy window restores the full caption strip. A second pane with a new document generation reports loading and acknowledges its own restore ticket. Unmounting releases the subscription.

## Scope of the change

The [title bar](../../dashboard/src/app/components/desktop-title-bar.tsx) subscribes to caption ownership. The component drawing the actual tab strip still reads the complete state. [Progress](../../dashboard/src/app/components/navigation-progress.tsx) observes only the relevant pending flag, persistent shell mode, page ID, generation and restore ticket. Its [reader](../../dashboard/src/app/components/use-desktop-tabs.ts) is scoped to the pane identity and retains only those fields. The [shortcut](../../dashboard/src/app/components/browser-shortcut.tsx) and [guard](../../dashboard/src/app/components/anchored-tab-navigation-guard.tsx) use the existing enabled flag subscription. The guard checks the current page at navigation time.

The change leaves the IPC stream and the navigation bar's appearance and timing intact. The separate [hidden browser filter](hidden-browser-2026-12-15.md) stays off. To roll back the component change, restore full `useDesktopTabs()` subscriptions in the four components.

## Verification

Run the focused check with `node --test dashboard/tests/desktop-tab-subscribers.test.mjs`. The expanded suite passed 72 checks including anchored navigation, tab overflow and recovery, navigation progress, split panes, the browser dock and Terminal glass. The Terminal fixture copied and uploaded all 12 sampled frames. The largest channel difference among nine wallpaper samples before and after switching was zero. Two PDF browser tests also passed. All five changed component sources passed targeted TypeScript checks.

The UI tests do not establish the 5% Liquid Glass frame-time requirement. That requires a hardware comparison on the rebuilt desktop, along with matched CPU and memory measurements.
