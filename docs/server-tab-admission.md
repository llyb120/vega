# Managed private-browser capacity (opt-in)

This trial coordinates server-managed Chromium capacity on one active Vega server. It preserves the separate per-owner/private browser profiles, login state, permissions, existing per-profile/per-expert budgets and personal client browsers.

## Configuration and covered paths

- Unset `VEGA_SERVER_PREVIEW_TAB_LIMIT` to preserve existing behavior. Set it to a positive integer (for example, 20) to enable shared admission for **Task → Browser → New tab**. This is the preview-only mode.
- In an isolated test deployment also set `VEGA_RUNTIME_TAB_ADMISSION=1` to cover managed browser experts' explicit and implicit new-page calls, ordinary authenticated owner-only cloud sessions, legacy direct new-page paths and UI snapshot-sandbox opens (including automatic open after capture). The same pool admits native private-profile cold starts. Tabless private Cookie import/export uses the same Chromium process's browser-level default store rather than creating a helper page; an existing usable tab retains its original cookie context, including incognito.
- The pool at this stage is for private managed `EmployeeBrowsers` profiles; the default isolated Docker deployment does not start the old shared global browser. It does not cover the optional non-isolated server's legacy global Chrome, which keeps its old behavior. The task-browser New tab route, BOT browser tool API and ordinary cloud owner browser tool API share the same admission and request lifetime for explicit creates. Existing task ownership and direct human browser scope remain separate; human API requests do not invent task evidence.
- An ordinary session may keep its filesystem on a client while using its owner's server browser. In the admitted isolation mode the resolved browser location, not the filesystem location, selects the private profile; a personal-client browser stays outside the pool.
- Tabless ordinary handoff capture/injection uses the admitted private native default store and retains existing cookies; unopened origin storage remains pending until actual pages exist. Explicit `restoreBrowser` page navigation/verification needs its own capacity-aware fixture; Cookie transfer is not proof of login success.
- Viewing, navigating, capturing, patching or closing an existing page does not take a new-page slot. A cold private profile acquires one conservative startup reservation before native spawn, then replaces it with its complete inventory. The managed browser requests no default page. A failed census is not proof of zero pages.
- Native inventory includes observed tabs and retains uncertain sends. The host does not promise a hard instantaneous physical ceiling on unsolicited website actions. If a website opens unexpected additional pages, the actual pages count and further controlled creates wait until physical capacity is free. Do not close legitimate OAuth or popup pages merely to enforce the count. If a browser unexpectedly restores several pages on startup, count them and report the startup behavior unsupported.

## Waiting, authorization and recovery

- Owners rotate fairly; same-owner requests remain FIFO. Lowering the capacity never destroys open tabs. A confirmed actual tab close wakes blocked requests, with a shared fallback census while waiting. Capacity waiting creates no additional model request or evidence receipt.
- A disconnected human HTTP caller relinquishes its own known-unsent intent, including participation in a cold browser startup wait from a management-page status/read refresh. Stopping an absent cloud profile does not launch it. A warm profile retains its fast path; only its existing cold-start coordinator consults the captured scope. The original authenticated session, task revision, current owner/route/permissions and disconnect signal are checked before startup and again before physical creation. Other valid callers for the same profile may still proceed. Reconnecting with the same request ID is an explicit retry, not autonomous replay; an uncertain send never creates a duplicate. Terminal request IDs expire after 24 hours.
- A read-only browser stage lends its runnable permits only when all live tools are parked. A scheduled parent may lend its own runnable slot only while it is waiting and all active children are parked. A ready result, active consultant, runnable child, shell or pinned writer prevents surrender; writable UI steps keep their necessary write authority. Neither the database writer nor browser command queue is held while waiting for capacity. The task and original work session remain owned and cancellable.
- The host rechecks original requirements and permissions when the original operation resumes and at its physical send. The scheduler can recover one exact, definitely-unsent explicit `browser_tabs(action=open)` from the original accepted non-coverage browser-worker delegation, including an abrupt interruption while its cold profile is still waiting to start. The original call is recorded before startup, without taking another physical reservation or opening a replacement expert. It must still match the current task, original user, intent/plan, epoch, single outstanding assistant call, arguments and scope. Changed/cancelled/expired intent, ambiguous physical send, foreign/retired work and mixed pending calls remain ineligible. Existing graceful shutdown can still leave work interrupted; transparency across every restart is not claimed.
- These bookkeeping events are not evidence that a page or task succeeded; only actual results of the original scoped operation may enter its evidence chain.
- The private ledger contains opaque request/scope keys, profile/tag identifiers and states, not URLs, page contents, cookies or access tokens. SQLite admission uses a short writer transaction; MySQL relies on Vega's existing single-active writer. Use a stable `VEGA_SERVER_RESOURCE_HOST` if the hostname can change. This is not a distributed quota across independent servers.

## Boundaries and validation

Known physical tabs and uncertain sends remain charged on disconnect, timeout, task stop, close requests or stale heartbeats; none proves actual release. Only a complete fresh inventory can retire confirmed-gone tabs, and only confirmed process death can clear unknown sends. A container proxy exit does not itself prove browser death. Reconciliation of unknown *resident* process state after unclean server replacement and transparent graceful-shutdown recovery still need trustworthy lifecycle evidence. A missing census can delay admission but ordinary non-create operations are not globally serialized.

Actual Chromium headless-shell experiments verified normal website popups can exceed the managed limit, and that the shell's block-new-web-contents switch prevents normal new-window actions. The matching full Chrome binary used by Vega does not contain that shell-specific switch; it is not a user-facing production setting. Normal browser navigation and OAuth behavior are preserved. Keep the full managed trial disabled outside a validated deployment.

## Repeatable Linux validation

With no native browser installed, run the scoped fixture suite:

```sh
node --import tsx --test --test-concurrency=1 tests/server-tab-pool*.test.ts tests/server-tab-runtime.test.ts tests/server-tab-startup.test.ts tests/private-browser-cookies.test.ts tests/server-tab-handoff-cookie.test.ts tests/browser-handoff.test.ts tests/handoff.test.ts tests/handoff-io-opt.test.ts tests/task-browser-page.test.ts tests/scheduler-resilience.test.ts tests/local-browser.test.ts tests/owner-browser-share.test.ts
```

The separate Linux **Managed browser admission (native CDP and MV3)** PR job installs matching Chrome for Testing binaries. It sets `VEGA_POOL_TEST_CHROME` to the installed Chromium headless-shell and `VEGA_POOL_TEST_TWENTY=1` for actual native CDP/SQLite/H3 and seven-private-profile 20+1 checks. The production-extension cases require full Chrome for Testing, not headless-shell. Set `VEGA_POOL_TEST_FULL_CHROME` to that full executable and run each case in its own process:

```sh
node --import tsx --test --test-concurrency=1 --test-timeout=90000 --test-name-pattern='native MV3 profiles' tests/server-tab-pool-http.test.ts
node --import tsx --test --test-concurrency=1 --test-timeout=90000 --test-name-pattern='actual private full Chrome' tests/server-tab-startup.test.ts
```

The authenticated HTTP fixture uses the real application singleton; do not run both variants in the same process. The native transport/context fixtures are not evidence of production tenant OS identity. Container/isolated Chromium lifecycle and extension compatibility (in addition to the ordinary Linux test), MySQL, independent-server limits and all-site compatibility still require separate validation.
