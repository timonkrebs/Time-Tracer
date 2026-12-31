# Decluttery backlog — Time Tracer

The one list of open cleanup work, from the review of 2026-12-25. Line numbers refer to the version
this file is in. Pick an item by its ID.

"Reproduced" means a test or a browser run showed the problem. "Read" means it follows from the code
but was not triggered.

**Safe now?** ✅ yes · ⚠️ in steps, behind the existing tests · ❓ needs your decision first

## The short version

The foundation is good: strict TypeScript without a single `any` or `ts-ignore`, no circular imports,
more than 1,500 passing tests, and little copy-paste (1.2 % of the code, 4.8 % of the templates).

The complexity sits in three files, and they keep growing:

|                    |  2026-07-09 |  2026-12-23 |         now |
| ------------------ | ----------: | ----------: | ----------: |
| `repo-store.ts`    | 3,549 lines | 4,064 lines | 4,125 lines |
| `insights-view.ts` | 4,040 lines | 4,202 lines | 4,209 lines |
| `viewer-page.ts`   | 1,824 lines | 1,913 lines | 2,029 lines |

Together they hold 37 % of the production code, and two thirds of all commits to `src` change at least
one of them. Most findings below come from four causes:

1. **One value with two meanings.** An empty parent list also means "unknown", and "no answer" also
   used to mean "the request failed". This is where wrong results come from (M22).
2. **Nobody owns an asynchronous load.** Eleven hand-kept counters decide which answer is still
   wanted (C2).
3. **The view state has no model.** 23 navigation calls each decide on their own which URL parameters
   to clear (M1).
4. **One idea, several implementations.** Three bus factors, four ways to detect a rename (M23).

---

## 🔴 Critical

### C7 — Opening one file can use half of GitHub's anonymous budget ❓

- [ ] open
- **Where:** blame is on by default (`viewer-page.ts:868`) and requests one file version per commit.
- **Why:** measured: a file with 30 or more commits costs 31 of the 60 requests per hour. With merges among
  them it is up to 60, because behind a merge the app also has to ask who made each version; the README of
  this project costs 51. In a live run on this repository GitHub answered "rate limit exceeded" while the
  first file was still opening (on an address shared with others). A trace costs as much per version, up to
  all that are loaded. A folder scan goes on after the reader has gone to the start page: 118 more requests
  (reproduced). The README says normal browsing "stays well within the budget".
- **Do, one of:** (a) read old versions from `raw.githubusercontent.com`, which allows requests from a
  browser and has its own, unpublished limit, and fall back to the API when it refuses; (b) without a
  token, start blame only when asked. I would try (a) first. Correct the README either way.

### C2 — Break up `RepoStore` ⚠️

- [ ] open
- **Where:** `repo-store.ts`: one class with 208 members, 11 cancellation counters and 31 signals.
  `loadRepo` resets 37 things by hand; `computeSurvival` alone is 410 lines.
- **Why:** every feature adds a counter and more resets, and a forgotten one shows data of the previous
  repository. The good news: `ViewerPage` is its only user, so moving things out affects one file.
- **Do, in this order:** ~~one history loader~~ (done) → a `RepoSession` object per loaded repository
  that owns the caches and an `AbortController`, so that changing the repository means dropping the
  object → the Age walk as a pure function in `survival.ts` → separate stores for Insights, Branch
  Explorer, and blame with trace.

### C1 — Split `InsightsView` ⚠️

- [ ] open
- **Where:** `insights-view.ts`: seven tabs, 178 members and about 2,000 lines of template in one
  component. A tab is registered in about ten places.
- **Why:** each new tab touches all of them, and `tabDataset` (3908) writes every export column three
  times: header, row and JSON.
- **Do:** one component per tab and one registry entry each (`id`, `label`, component, export columns).
  Start with Age, which already has its own state.

### C3 — One request function for the five hosts ⚠️

- [ ] open · together with M5
- **Where:** the request and error handling in all five network providers; `toRepoProviderError` in
  `models.ts:191`.
- **Why:** copies drift: the wrong blame after a refused login came from five different readings of the
  same status. GitHub's secondary limit (403 or 429 with `Retry-After`) reads "request failed with status
  403". No request can be cancelled. Every `TypeError`, including a bug in our own code, is shown as
  "Network error — check your connection".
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

### Wrong results

- [ ] **M32 — Wrong authors on Azure DevOps where branches were merged** ⚠️ Azure lists commits without
      their parents (checked on a public project). Blame and traces therefore take the next commit in the list
      for the version before (`needsParentWalk`, `repo-store.ts:4056`). If two branches have changed a file,
      that can be the other branch's: in 34 of 90 random histories some lines went to the wrong commit,
      without a hint. Not new, and not checked on the real Azure, where no public project with merges was at
      hand. **Do:** ask for the parents of the listed commits, one request each, and name no commit where
      they are unknown. Goes well with M22.
- [ ] **M33 — Blame ends where a file was renamed** ⚠️ Every older line is credited to the commit, and the
      person, that renamed or moved the file, while `git blame` goes on in the old file (reproduced in a local
      folder and on a simulated GitHub: lines of three people all went to a fourth, who had only moved the
      file). The README says that `git blame` stopped there, too, and calls following renames a later milestone
      of the history, without a word on blame. **Do:** ask for the files of the oldest commit, one request on a
      host, and go on in the old file if it was renamed, as the Age analysis does. Correct the README.
- [ ] **M35 — Two distant changes count as a rewrite of everything between them** ✅ If a commit changes two
      places of a file that are more than 5,000 lines apart, the changes view shows all lines from the first
      to the second as removed and added, and blame and the Age analysis credit them to its author
      (reproduced: 5,989 lines of a file with 6,000, where git counts two). The diff gives up there without
      saying so (`SIZE_GUARD`, `diff.ts:43`), while the README calls it minimal. **Do:** search 1,000 steps
      before giving up (tried: right, and at most 20 ms per diff).
- [ ] **M36 — Large renames get lost in Insights** ✅ If a commit gives more than 50 files a new name and edits
      them, as when a project moves from `.js` to `.ts`, Hotspots lists names that no longer exist, and the Age
      analysis credits all of their lines to whoever renamed them. Its own search for renamed files finds
      mostly unrelated ones, and can freeze the page for 20 seconds (all reproduced). **Do:** compare up to 200
      files instead of 100 (`renames.ts:22`), and drop the second search (tried).

### Complexity

- [ ] **M1 — Give the viewer a URL model** ⚠️ `viewer-page.ts` has 23 navigation calls that each choose
      which of 10 parameters to clear, and 13 effects that react to them. The Branch Explorer's selection is
      not part of the URL at all, so it is gone after "Back" (reproduced; `branch-explorer.ts:887`). **Do:**
      one typed state (`file`, `diff`, `graph`, `insights`) with one function to and from the URL.
- [ ] **M22 — Say "unknown" explicitly in the models** ⚠️ `parentShas: []` means both "first commit" and
      "Azure did not say", which led to several workarounds including a "more than half" guess
      (`repo-store.ts:2074`). `CommitFileChange.status` is free text matched by patterns: five providers
      use the same four words, GitHub's own are passed on unchecked. "Is it local?" is asked in three
      different ways. **Do:** `parentShas: … | null`, a union type for the status, and a `capabilities`
      object per provider.
- [ ] **M23 — Decide what the terms mean** ❓ Bus factor is computed three ways (`ownership.ts`,
      `knowledge.ts`, `bus-factor.ts`), knowledge risk two ways, renames are detected in four places with
      three similarity measures. The app can show different bus factors for the same code. **Do:** one
      definition per term, and other names for what remains.
- [ ] **M24 — Read local repositories in a worker** ⚠️ Measured on a synthetic repository: about 170 commits
      per second, at a constant rate. The main thread is busy the whole time and stays usable only because the
      provider gives it a turn every 10 ms (`giveTurn`). Half of the time goes into decompression inside
      `isomorphic-git`. Moving `LocalGitProvider` into a worker is the lever that counts. Until then, a
      repository from a host that is opened meanwhile takes about a second longer (reproduced).
- [ ] **M5 — Shared provider constants and helpers** ✅ with C3. `MAX_FILE_SIZE_BYTES` and `mapCommit`
      exist six times, the paging loop several times.
- [ ] **M6 — One step function for blame and trace** ⚠️ `runBlame` (`repo-store.ts:1280`) and
      `walkLineTrace` (`:3170`) follow lines through versions separately, each in two variants. Comes with C2.
- [ ] **M7 — Shared display helpers** 🔸 partly done: `notice-bar.ts` shows every notice above a file. Left:
      the template of the blame cell exists three times, `formatBytes` twice with different output (1536
      bytes are "1.5 kB" or "2 KB"). ❓ Which one wins?
- [ ] **M15 — Shared toolbar for file and diff view** ⚠️ About 80 template lines and the line selection
      are the same in `file-view.ts` and `diff-view.ts`. `ownership-panel.ts` holds two components.
- [ ] **M8 — One `TokenField` component** ✅ Five nearly equal blocks in `loader-page.ts`. They store a token
      when their field is left, which a look at another tab in the middle of typing is, too: the half-typed
      token then replaces the stored one (reproduced). **Do:** a "Save" button in the component. Guessing when
      to store or take back a token has been tried: it lost tokens, or sent them to the wrong instance.

### Upkeep

- [ ] **M37 — Folders made with Git 3 will not open** ⚠️ Git 3 is to give new repositories SHA-256 ids and to
      keep their branches in the `reftable` format ([announcement](https://git-scm.com/docs/BreakingChanges),
      still without a date). `isomorphic-git` reads neither. Such a folder ends in "Ref "main" was not found"
      and a button "Reconnect folder" that cannot help (reproduced, the second format imitated). **Do:** first
      say what is wrong, and that `git refs migrate --ref-format=files` brings the branches back. Then read
      `reftable` in the app, for clones will have it, too (from memory). SHA-256 needs the library.
- [ ] **M34 — Update to Angular 22** ⚠️ `npm audit` names 24 packages with 48 advisories, all of them in
      Angular's build tools and none in what is shipped. They are only fixed for Angular 22, which also needs
      TypeScript 6. They concern the inlining of CSS during the build and what `ng add` and `ng update`
      download, so this is hygiene, not an emergency.
- [ ] **M25 — Keep open work in one place** ❓ It is spread over the README roadmap, two July reviews, this
      file and GitHub issues, and they contradict each other. Suggestion: this file for cleanup, issues for
      features, and a note on the July reviews that they are history.
- [ ] **M13 — Keep the keyboard focus inside the file finder** ✅ Tab leaves the open dialog, and closing it
      does not return the focus.
- [ ] **M12 — Read dates in one way** ✅ Three variants (`new Date`, `Date.parse`, `Date.parse … || 0`);
      the last one treats an unreadable date as 1970.

---

## 🟢 Nice to have

- [ ] **N10 — Accessibility** ✅ An automated scan of eight views found problems in four: weak contrast in
      the blame column, unnamed graphics in Coupling and Team, and buttons that screen readers cannot see in
      the Branch Explorer. The latter also has one tab stop per commit. Screen readers hear of a failure in
      the history, the changes view and the ownership of a folder, but not of one in Insights, the Branch
      Explorer, a trace or the file view (read), nor of the error page of a repository. "Try again" there
      loses the keyboard focus (both reproduced).
- [ ] **N11 — `localhost.` passes the address check** ✅ `host-url.ts:59` does not strip a trailing dot.
- [ ] **N12 — A lone `}` counts as moved code** ⚠️ If a commit adds a single brace and removes a block with
      one, blame credits the old commit (`line-range.ts:161`).
- [ ] **N13 — Hosts without folders or sizes** ✅ Bitbucket Server lists no folders, so the header shows
      "0 folders". It and GitLab report no file sizes, so all treemap tiles are equally large.
- [ ] **N1 — Unused exports** ❓ `hunkChangedRange` is used only by its test. Delete it, or keep it for the
      planned symbol history?
- [ ] **N2 — Copy button** ✅ Announces neither success nor failure.
- [ ] **N3 — Heat explanation** ✅ Opens only by hovering, not by keyboard or touch.
- [ ] **N5 — Project data** ✅ Package name and version, `.nvmrc`.
- [ ] **N29 — Let new package versions wait a week** ✅ npm 11 can do that by itself (`min-release-age` in
      `.npmrc`), npm 10 ignores it. Versions that turn out to be broken or tampered with are mostly found within
      days. In December, this kept out a version of `isomorphic-git` that was ten hours old.
- [ ] **N7 — Provider details** ✅ Outdated comment in `git-provider.ts:27`. Whether Bitbucket Server knows
      shortened commit ids, as they occur in links, is not checked; Azure does not, and the app says so.
- [ ] **N9 — Consistency** ✅ Button order in file and diff view, and the row height `24` as a literal.
- [ ] **N14 — Azure lists only the first page of a large commit** ⚠️ `azd-provider.ts:230` (read).
- [ ] **N15 — Branch names with a slash in pasted links** ✅ Resolved correctly for GitHub only (read).
- [ ] **N16 — Long lists and caches** ⚠️ The history panel renders every commit after "Load all", caches
      grow until the repository changes, and `findBlockOrigin` (`similarity.ts:138`) has slow worst cases.
      Taken over from the July reviews, not measured again. An open local folder also keeps the packs that
      `git gc` has replaced in memory until "Reload folder" (reproduced), which hardly matters.
- [ ] **N17 — Two open tabs do not know of each other** ✅ Tokens and the recent list are read once per tab,
      so a new token helps the other tab only after a reload (reproduced). **Do:** listen to `storage`. An open
      repository must keep its token until it is loaded again or the host refuses one: otherwise a token that is
      still being typed elsewhere breaks it at once (tried).
- [ ] **N18 — Failures nobody hears of** ✅ A refused request for the tags in the Branch Explorer (reproduced),
      a PNG export the browser cannot draw (read), and a folder without a repository that is picked in place
      of one that was moved (reproduced). When the first request of an analysis fails, Insights names the
      reason, but only "Reset" leads on (read).
- [ ] **N19 — The rename search compares only the first eight deleted files** ✅ and does not say so
      (`repo-store.ts:3654`, reproduced). **Do:** sort them by likeness first, or say it.
- [ ] **N20 — Unusual local repositories** ⚠️ Clones made with `--shared` and linked worktrees do not open.
      In a shallow clone, older lines are credited to its oldest commit as in `git blame`, but not marked as
      there. In a clone without large files (`--filter=blob:limit`), the ownership of a folder stops at the
      first version that is missing.
- [ ] **N23 — Branches that Chromium does not let the app read** ✅ It refuses file names such as `aux`,
      `x.url` or `a|b`, so a branch `feature/aux` is missing or shown as of the last `git gc` (reproduced).
      The same happens to a folder that is opened in the very moment `git gc` packs its branches. **Do:**
      read once more, then say that a branch could not be read and that `git pack-refs --all` helps.
- [ ] **N22 — GitHub's reason for a refusal is lost** ✅ A 403 that is not about the request limit, such as
      single sign-on or a token without the right for a repository, only reads "GitHub API request failed
      with status 403". **Do:** show the message GitHub sends with it.
- [ ] **N24 — Clicks during a look-up are dropped** ✅ While the branch of a pasted link is looked up, examples,
      recent repositories and another address do nothing, and in the end the first link opens (reproduced).
      **Do:** let a newer choice replace the look-up.
- [ ] **N21 — A web page counts as file text** ✅ Bitbucket Server can answer a file with its login page and
      status 200, Bitbucket Cloud answers a folder with a list (read). **Do:** check the content type.
- [ ] **N25 — Versions of a branch that is not merged** ✅ On a host, opening one loads 150 commits of the
      current branch in vain, and "Newer", "Look further back" and a trace go on through the rest of them: 26
      requests in a file with 900 commits (reproduced). **Do:** ask first whether the branch contains the
      commit. A trace can also follow the version's own history (tried: 1 request instead of 26, and it finds
      the origin).
- [ ] **N26 — Notices that do not quite fit** ✅ "Try again" is offered for a file that the viewed commit does
      not have. "Select a file" stands below the notice that a commit could not be looked up. With blame off,
      nothing says that the history of an old version could not be loaded (all reproduced).
- [ ] **N27 — No room for the file on a phone** ⚠️ At 390 px, the file tree and the History panel, which opens
      by itself for a link to a commit, leave the file 0 px, and its notices with it (reproduced). **Do:** open
      neither by itself on a narrow screen (tried, works); a layout for phones is missing in general.
- [ ] **N28 — Rough edges of steps and blame** ✅ On a host, the 30th, 60th … commit of a file shows no authors
      until "Look further back" is clicked, because the commits before it are not loaded yet; decide with C7.
      Going further back at one version makes blame go as far at every other version of the file. In a local
      folder, "Newer" can lead to an edit that a merge has discarded, which "Older" passes over (all
      reproduced).
- [ ] **N30 — Two rare gaps in the Age analysis** ✅ In a shallow clone of several branches, a branch that starts
      at the tip of another one only counts what it has changed (112 of 312 lines). If a commit moves a file
      and adds an identical copy in an ignored folder such as `dist/`, the lines of the moved file count as new
      (both reproduced). **Do:** both take a few lines (tried).
- [ ] **N31 — Local folders without a network** ❓ They only open once one has been opened with a connection,
      because the code that reads them is loaded then. Loading it ahead costs every first visitor about 79 kB
      in the background (tried, one line). Worth it?
- [ ] **N32 — File sizes after a short failure of the drive** ✅ If a local folder cannot be read for a moment
      while it opens, some files stay without a size, and Hotspots takes them for empty until the folder is
      loaded again (reproduced, `withSizes` in `local-provider.ts`). **Do:** when a file is not found, look
      whether the folder still is, once for all that are missing at the same time (tried).
- [ ] **M4 — Shared time constants** ✅ now small: `DAY_MS` exists five times. The commit window itself is
      shared since December.

---

## Possible improvements

|     | Idea                                     | Effort | Note                                              |
| --- | ---------------------------------------- | ------ | ------------------------------------------------- |
| I1  | Open pasted links at their lines         | small  | `…/a.ts#L10-L20` loses the line range today       |
| I2  | Tags in the branch menu                  | small  | every provider can already list tags              |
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
- The start page and the Hotspots, Knowledge and Bus factor tabs passed the accessibility scan.
- Blame and traces name the right commit for every line in 240 random histories with merges and wrong clocks,
  in a local folder and on a host that names the parents of a commit (for Azure DevOps see M32). Blame also
  does for 280 random readers who click on while answers are late or refused.

## Done

**Bug fixes of December 2026**

- **C5** Refused logins and unreadable folders no longer lead to wrong blame. The cause was wider than
  noted here: `isomorphic-git` calls everything it cannot read "not found", so `git gc` in the terminal and
  partial clones had the same effect. Hosts do the same for a private repository once the token is gone;
  a "not found" now costs one more request that asks whether the repository is still there.
- **C6, I3** Folders with the same name stay apart, "Reload folder" shows new commits, and a folder that was
  moved keeps its name and links once it is picked at its new place.
- **C8** One history loader for panel, blame, traces and folder scan. The Age walk stays outside the cache
  on purpose: it reads each commit once, and keeping all of them would only cost memory.
- **M17, M11** Open tabs keep working after a deploy, and the app starts offline after the first visit. A
  new build replaces the stored one only once it has started and all its files are there. The worker's
  `VERSION` stays fixed: a new one per build would delete files that open tabs still need.
- **M18, M19** Tokens are stored once they are entered, not per keystroke, and "Try again" repeats the right
  comparison.
- **M26** The Age analysis keeps its pace on large repositories: 1,000 commits with 3.5 million lines take 14
  seconds instead of about 12 minutes.
- **M28** A step whose look-up fails ("Older", "Before", traces, the files of a merge) leaves the reader where
  they are, says why and offers "Try again". One function does this for all of them.
- **M29** Blame that is stopped on its way keeps the lines it has, and "Try again" goes on from there.
- **M31** Links to old commits have both arrows, their entry in the History panel and blame. The history is
  loaded back to them: on a host at most 150 commits unasked, any number after a click. Shortened ids are
  looked up first, and an id that no commit has leads to the newest version, with the reason.
- Found on the way: guessed branches when a host did not answer, incomplete ownership and Insights shown as
  finished, failed requests counted as "no match" in the search for renames and origins, Age and coupling
  that failed in shallow clones, and links to a line that marked another one when lines above it had no author.
- Found by the reviews of these fixes: lines credited to the wrong commit where a clock was wrong or an older
  version was over 2 MB, "Older" that led to discarded edits or stayed on at the first commit, and blame that
  read on for a file nobody looked at, or read versions twice behind a merge. On a host, blame now goes back 30
  commits, and "Look further back" 30 more per click.

**Upkeep of December 2026**

- **M16** The Age analysis no longer contains the half that only served hosts, about 530 lines with their tests.
- **M20** No known advisories in the packages that are shipped; six of them had 19. There are 26 instead of 62.
  The new `isomorphic-git` asks the disk ahead of every object it reads from a pack: the first blame in a folder
  with 2,500 commits no longer finished within 40 seconds instead of 17. The app now answers that from memory.
- **M10** CI checks the formatting, and an unused import, variable or private member fails the build.
- **M27** Nine tests in a real browser, also in CI: the web worker behind the Insights and the ways around it,
  the start without a network, blame and steps in a local folder and on a simulated GitHub.
- Found by the review of these: since the update, a file called `...` in any old commit kept a local folder from
  opening, and `git gc` or a copy that was still running left one that could not be read. The app now takes the
  directories of git apart itself. The unit tests failed with Node 25 and newer, and the format check in a clone
  with the usual settings of Git for Windows.
- Also faster on the way: in a shallow clone with 45 packs, "Scan all" takes 8 seconds instead of 18 for 400
  files, because a commit that the clone was made without is looked for only once.

**Before**

- **M2** storage helper · **M3** URL helpers · **M14** Azure size check and failing analyses · **N4** CLI
  analytics off · **N6** small utilities · **N8** missing tests · **M9** moved to C5

## Suggested order

1. Wrong authors: M33 after a rename, M35 after two distant changes, M32 on Azure DevOps
2. The message of M37, before Git 3 is out
3. Your decision on C7
4. Structure: C2 step by step, then C3, M1 and C1
