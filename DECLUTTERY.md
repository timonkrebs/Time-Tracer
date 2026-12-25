# Decluttery backlog — Time Tracer

The one list of open cleanup work. Reviewed on 2026-12-25 against `main` at `36043c2`; line numbers
refer to the branch this file is on. Pick an item by its ID.

"Reproduced" means a test or a browser run showed the problem. "Read" means it follows from the code
but was not triggered.

**Safe now?** ✅ yes · ⚠️ in steps, behind the existing tests · ❓ needs your decision first

## The short version

The foundation is good: strict TypeScript without a single `any` or `ts-ignore`, no circular imports,
more than 1,100 passing tests, and little copy-paste (1.2 % of the code, 4.8 % of the templates).

The complexity sits in three files, and they keep growing:

|                    |  2026-07-09 |  2026-12-23 |
| ------------------ | ----------: | ----------: |
| `repo-store.ts`    | 3,549 lines | 4,064 lines |
| `insights-view.ts` | 4,040 lines | 4,202 lines |
| `viewer-page.ts`   | 1,824 lines | 1,913 lines |

Together they hold 37 % of the production code, and 73 % of all commits to `src` change at least one
of them. Most findings below come from five causes:

1. **One value with two meanings.** "Not found" also means "login refused", an empty parent list also
   means "unknown". This is where wrong results come from (C5, M22).
2. **Nobody owns an asynchronous load.** Eleven hand-kept counters decide which answer is still
   wanted, and four functions load the same history (C8, C2).
3. **The view state has no model.** 21 navigation calls each decide on their own which URL parameters
   to clear (M1).
4. **Code that outlived its reason.** Half of the Age analysis can no longer be reached (M16).
5. **One idea, several implementations.** Three bus factors, four ways to detect a rename (M23).

---

## 🔴 Critical

### C5 — An expired token or lost folder access produces wrong blame ✅

- [ ] open · was M9, the top item of the July review
- **Where:** a refused login is reported as `'not-found'` in `gitlab-provider.ts:310`,
  `azd-provider.ts:297` and `:306`, `bitbucket-cloud-provider.ts:473` and
  `bitbucket-server-provider.ts:357`. `fsa-fs.ts:125` and `:144` report every file-system error that
  way. `repo-store.ts:1306`, `:1523`, `:3098` and `:3223` read it as "the file did not exist yet".
- **Why:** blame then stops early, credits the remaining lines to the wrong commit and calls itself
  finished. Reproduced: access withdrawn during the walk put up to 11 of 12 lines on the wrong commit,
  without any message.
- **Do:** add an error kind `'unauthorized'` and use `'not-found'` only for a real 404 or
  `NotFoundError`. One test per provider.

### C6 — A second folder with the same name shows the first one ✅

- [ ] open
- **Where:** `local-repos.ts:59` keeps folders by name only; `loadRepo` (`repo-store.ts:827`) returns
  early when name and ref are unchanged.
- **Why:** reproduced in the production build: after picking another folder called `app`, the tree of
  the first one stays, and opening a file says "was not found". For the same reason, picking a folder
  again does not show new commits, although the performance review describes that as the way to refresh.
- **Do:** compare folders with `isSameEntry`. The same folder reloads, a different one gets its own
  key. Add a refresh button for local folders.

### C7 — Opening one file can use half of GitHub's anonymous budget ❓

- [ ] open
- **Where:** blame is on by default (`viewer-page.ts:776`) and requests one file version per commit.
- **Why:** measured: a file with 30 or more commits costs 32 of the 60 requests per hour. In a live run
  on this repository GitHub answered "rate limit exceeded" while the first file was still opening (on an
  address shared with others). The README says normal browsing "stays well within the budget".
- **Do, one of:** (a) read old versions from `raw.githubusercontent.com`, which allows requests from a
  browser and has its own, unpublished limit, and fall back to the API when it refuses; (b) without a
  token, start blame only when asked. I would try (a) first. Correct the README either way.

### C8 — Four history loaders that do not know of each other ✅

- [ ] open · first step of C2
- **Where:** `repo-store.ts`: `loadHistory` (1536), `loadMoreHistory` (1584), `loadAllHistory` (1623),
  `historyFor` (2040).
- **Why:** all reproduced. Opening a file requests its first history page twice; that accounts for 38
  of the 343 requests in the viewer's own test flows. A trace started while the history is loading
  fails with "could not be loaded". "Load all" throws away pages it already has when a later one fails
  (30 of 90 commits kept).
- **Do:** one `HistoryLoader` that remembers the running request per path, used by all four. In the same
  step, let the four places that fetch a commit's files past the cache use it (`repo-store.ts:1056`,
  `:2730`, `:3446`, `:3569`); on GitHub they repeat the request that already delivered the commit.

### C2 — Break up `RepoStore` ⚠️

- [ ] open
- **Where:** `repo-store.ts`: one class with 201 members, 11 cancellation counters and 36 signals.
  `loadRepo` resets 36 things by hand; `computeSurvival` alone is 434 lines.
- **Why:** every feature adds a counter and more resets, and a forgotten one shows data of the previous
  repository. The good news: `ViewerPage` is its only user, so moving things out affects one file.
- **Do, in this order:** C8 → a `RepoSession` object per loaded repository that owns the caches and an
  `AbortController`, so that changing the repository means dropping the object → the Age walk as a pure
  function in `survival.ts` → separate stores for Insights, Branch Explorer, and blame with trace.

### C1 — Split `InsightsView` ⚠️

- [ ] open
- **Where:** `insights-view.ts`: seven tabs, 177 members and about 2,000 lines of template in one
  component. A tab is registered in about ten places.
- **Why:** each new tab touches all of them, and `tabDataset` (3901) writes every export column three
  times: header, row and JSON.
- **Do:** one component per tab and one registry entry each (`id`, `label`, component, export columns).
  Start with Age, which already has its own state.

### C3 — One request function for the five hosts ⚠️

- [ ] open · after C5, together with M5
- **Where:** the request and error handling in all five network providers; `toRepoProviderError` in
  `models.ts:192`.
- **Why:** the copies have drifted. A 401 is `'unknown'` on GitHub and `'not-found'` elsewhere. GitHub's
  secondary limit (403 or 429 with `Retry-After`) reads "request failed with status 403". No request can
  be cancelled. Every `TypeError`, including a bug in our own code, is shown as "Network error — check
  your connection".
- **Do:** one shared function with the login header and messages per host. Handle `Retry-After` and
  cancellation there, and turn a failed `fetch` into a network error only there.

### C4 — Send security headers ✅ headers · ⚠️ content security policy

- [ ] open
- **Where:** neither `public/_headers` nor `netlify.toml` exists. (Read from the repository; the live
  site was not reachable from the review environment.)
- **Why:** access tokens are kept in `localStorage`, so one unsafe line of HTML output would expose
  them. There is none today, but PR #64 contains exactly such a line.
- **Do:** `nosniff`, `Referrer-Policy` and `frame-ancestors` now. Then a content security policy in
  report-only mode; it has to allow the inline theme script by hash, the analysis worker and `https:`
  connections, because hosts are entered by the user.

---

## 🟡 Medium

### Small, confirmed bugs

- [ ] **M17 — After a deploy, open tabs click into nothing** ✅ (includes M11). `_redirects` answers a
      script that no longer exists with `index.html` and status 200. Reproduced: clicking a repository does
      nothing and says nothing, and the service worker stores that HTML under the script's address. Its
      `VERSION` (`sw.js:14`) never changes, so old files pile up as well. **Do:** reload the target URL with
      `withNavigationErrorHandler` in `app.config.ts:21`, cache only responses of the expected type, and
      take the version from the build.
- [ ] **M18 — Deleting a typed token keeps its first character** ✅ `loader-page.ts:634` and `:757`
      store on every keystroke but ignore an empty field. Reproduced: type "ghp", delete it, and "g" stays
      stored as a saved token. **Do:** store when the field is left or confirmed.
- [ ] **M19 — "Try again" on a failed comparison does nothing** ✅ `onDiffRetry` (`viewer-page.ts:1789`)
      leaves out the file it compares with. Reproduced; one line.

### Complexity

- [ ] **M16 — Remove the unreachable half of the Age analysis** ✅ unless you plan the tab for hosted
      repositories. `util/patch.ts`, `CommitFileChange.patch` and `resolveNewLines` (`repo-store.ts:3062`)
      rebuild files from GitHub's inline diffs, but the tab has been limited to local folders since the day
      that code was written (2026-06-16). A trial deletion removed 241 lines and broke only the test of that
      path.
- [ ] **M1 — Give the viewer a URL model** ⚠️ `viewer-page.ts` has 21 navigation calls that each choose
      which of 10 parameters to clear, and 13 effects that react to them. The Branch Explorer's selection is
      not part of the URL at all, so it is gone after "Back" (reproduced; `branch-explorer.ts:887`). **Do:**
      one typed state (`file`, `diff`, `graph`, `insights`) with one function to and from the URL.
- [ ] **M22 — Say "unknown" explicitly in the models** ⚠️ `parentShas: []` means both "first commit" and
      "Azure did not say", which led to several workarounds including a "more than half" guess
      (`repo-store.ts:1968`). `CommitFileChange.status` is free text matched by patterns: five providers
      use the same four words, GitHub's own are passed on unchecked. "Is it local?" is asked in three
      different ways. **Do:** `parentShas: … | null`, a union type for the status, and a `capabilities`
      object per provider.
- [ ] **M23 — Decide what the terms mean** ❓ Bus factor is computed three ways (`ownership.ts`,
      `knowledge.ts`, `bus-factor.ts`), knowledge risk two ways, renames are detected in four places with
      three similarity measures. The app can show different bus factors for the same code. **Do:** one
      definition per term, and other names for what remains.
- [ ] **M24 — Read local repositories in a worker** ⚠️ Measured on a synthetic repository: about 110 commits
      per second, at a constant rate, with the main thread busy the whole time but still responsive. 38 % is
      decompression inside `isomorphic-git`. Moving `LocalGitProvider` into a worker is the lever that counts.
- [ ] **M26 — The Age analysis bogs down on large repositories** ✅ Each summary runs on the main thread.
      Measured: 0.1 s for 100,000 tracked lines, 1 s for a million. The 600 ms pause between two summaries
      is counted from before the first one starts (`repo-store.ts:3029`), so once a summary takes longer
      than that, it runs again after every commit (read). **Do:** count from its end and wait a multiple of
      its duration; compute it in the worker later.
- [ ] **M5 — Shared provider constants and helpers** ✅ with C3. `MAX_FILE_SIZE_BYTES` and `mapCommit`
      exist six times, the paging loop several times.
- [ ] **M6 — One step function for blame and trace** ⚠️ `runBlame` (1213) and `walkLineTrace` (3142)
      follow lines through versions separately, each in two variants. Comes with C2.
- [ ] **M7 — Shared display helpers** 🔸 partly done. Left: the blame cell exists three times;
      `formatBytes` twice with different output (1536 bytes are "1.5 kB" or "2 KB"). ❓ Which one wins?
- [ ] **M15 — Shared toolbar for file and diff view** ⚠️ About 80 template lines and the line selection
      are the same in `file-view.ts` and `diff-view.ts`. `ownership-panel.ts` holds two components.
- [ ] **M8 — One `TokenField` component** ✅ Five nearly equal blocks in `loader-page.ts`. Do it with M18.

### Upkeep

- [ ] **M20 — Update dependencies** ✅ `npm audit` lists 54 advisories, 6 of them in production packages.
      `npm update` within the current ranges leaves none in production packages and 18 in the build tools,
      which need Angular 22; tried it, all tests and the build pass. The affected parts (server rendering,
      translations, checkout) are not used here, so this is hygiene, not an emergency.
- [ ] **M10 — Check formatting in CI** ✅ `prettier --check` passes today, so the check can be added in one
      line.
- [ ] **M25 — Keep open work in one place** ❓ It is spread over the README roadmap, two July reviews, this
      file and GitHub issues, and they contradict each other. Suggestion: this file for cleanup, issues for
      features, and a note on the July reviews that they are history.
- [ ] **M27 — A few tests in a real browser** ✅ The test environment has no web workers, so the code path
      every visitor uses for Insights is never tested; that is how M14 went wrong. `file-history.ts` (570
      lines) and `analysis-runner.ts` have no tests of their own. **Do:** a small Playwright suite in CI. It
      needs neither network nor API budget when it opens a prepared repository as a local folder from the
      browser's private storage, as this review did.
- [ ] **M13 — Keep the keyboard focus inside the file finder** ✅ Tab leaves the open dialog, and closing it
      does not return the focus.
- [ ] **M12 — Read dates in one way** ✅ Three variants (`new Date`, `Date.parse`, `Date.parse … || 0`);
      the last one treats an unreadable date as 1970.

---

## 🟢 Nice to have

- [ ] **N10 — Accessibility** ✅ An automated scan of eight views found problems in four: weak contrast in
      the blame column, unnamed graphics in Coupling and Team, and buttons that screen readers cannot see in
      the Branch Explorer. The latter also has one tab stop per commit.
- [ ] **N11 — `localhost.` passes the address check** ✅ `host-url.ts:59` does not strip a trailing dot.
- [ ] **N12 — A lone `}` counts as moved code** ⚠️ If a commit adds a single brace and removes a block with
      one, blame credits the old commit (`line-range.ts:161`).
- [ ] **N13 — Hosts without folders or sizes** ✅ Bitbucket Server lists no folders, so the header shows
      "0 folders". It and GitLab report no file sizes, so all treemap tiles are equally large.
- [ ] **N1 — Unused exports** ❓ `hunkChangedRange` is used only by its test. Delete it, or keep it for the
      planned symbol history?
- [ ] **N2 — Copy button** ✅ Announces neither success nor failure.
- [ ] **N3 — Heat explanation** ✅ Opens only by hovering, not by keyboard or touch.
- [ ] **N5 — Project data** ✅ Package name and version, `.nvmrc`; `@vitest/browser-playwright` is unused.
- [ ] **N7 — Provider details** ✅ Outdated comment in `git-provider.ts:27`; Azure and Bitbucket Server
      reject short commit ids that the others accept.
- [ ] **N9 — Consistency** ✅ Button order in file and diff view, the row height `24` as a literal, and
      four comments that announce features which exist (`models.ts:131`, `diff.ts:6`, `file-history.ts:25`,
      `repo-store.ts:1534`).
- [ ] **N14 — Azure lists only the first page of a large commit** ⚠️ `azd-provider.ts:223` (read).
- [ ] **N15 — Branch names with a slash in pasted links** ✅ Resolved correctly for GitHub only (read).
- [ ] **N16 — Long lists and caches** ⚠️ The history panel renders every commit after "Load all", caches
      grow until the repository changes, and `findBlockOrigin` (`similarity.ts:138`) has slow worst cases.
      Taken over from the July reviews, not measured again.
- [ ] **M4 — Shared time constants** ✅ now small: `DAY_MS` exists five times. The commit window itself is
      shared since December.

---

## Possible improvements

|     | Idea                                     | Effort | Note                                              |
| --- | ---------------------------------------- | ------ | ------------------------------------------------- |
| I1  | Open pasted links at their lines         | small  | `…/a.ts#L10-L20` loses the line range today       |
| I2  | Tags in the branch menu                  | small  | every provider can already list tags              |
| I3  | Refresh a local folder                   | small  | together with C6                                  |
| I4  | Syntax highlighting                      | medium | next on the README roadmap                        |
| I5  | Render only visible diff lines           | medium | the file view already does; open since July       |
| I6  | Use the host's own blame where it exists | medium | GitLab offers it; saves most requests of C7 there |

## Issues and pull requests

|                           | State                                                                                                                                                                                 | Suggestion                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| #37 Contributors by email | Done differently: people are matched by email _or_ name everywhere, and namesakes need a `.mailmap` entry                                                                             | Close with that note, or keep it for telling namesakes apart |
| #38 Fold renamed files    | Done for all Insights tabs, covered by tests                                                                                                                                          | Close                                                        |
| #57 Branch history tree   | Done as the Branch Explorer                                                                                                                                                           | Close                                                        |
| #58 Support for Lore      | Blocked: no server interface a browser can reach, the JavaScript SDK needs a native library, formats may still change. Epic plans a web client for 2027                               | Keep, label as blocked                                       |
| PR #64                    | Changes 12 things for the worse and fixes none: commit messages rendered as trusted HTML, a stored token written into the page, added and removed counts swapped, line numbers from 0 | Close without merging                                        |

## Checked and fine

No need to look at these again:

- **Long analyses do not slow down with their length.** Both July reviews list the store's map copies as
  a quadratic cost; up to 6,000 commits the rate was constant and the copies did not show in the profile.
- Every accent colour in the templates has its light-theme counterpart.
- "Load older" recovers after a failed request.
- The start page and the Hotspots, Knowledge and Bus factor tabs passed the accessibility scan.

## Done

- **M2** storage helper · **M3** URL helpers · **M14** Azure size check and failing analyses · **N4** CLI
  analytics off · **N6** small utilities · **N8** missing tests
- **M9** moved to C5 · **M11** moved to M17

**M14 was marked done too early:** the first fix still left Insights on "computing" when the analysis
itself failed. It shows the error since December.

## Suggested order

1. Confirmed bugs: M19, M18, C6, C5, C8, M17, M26
2. Upkeep: M10, M20, M16, M27
3. Your decision on C7
4. Structure: C2 step by step, then C3, M1 and C1
