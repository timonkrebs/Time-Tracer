# Decluttery backlog — Time Tracer

The one list of open cleanup work, from the review of 2026-12-25. Line numbers refer to the version
this file is in. Pick an item by its ID.

"Reproduced" means a test or a browser run showed the problem. "Read" means it follows from the code
but was not triggered.

**Safe now?** ✅ yes · ⚠️ in steps, behind the existing tests · ❓ needs your decision first

## The short version

The foundation is good: strict TypeScript without a single `any` or `ts-ignore`, no circular imports,
more than 1,800 passing tests, and little copy-paste (1.2 % of the code, 4.8 % of the templates).

The complexity sits in three files:

|                    |  2026-07-09 |  2026-12-23 |         now |
| ------------------ | ----------: | ----------: | ----------: |
| `repo-store.ts`    | 3,549 lines | 4,064 lines | 3,757 lines |
| `insights-view.ts` | 4,040 lines | 4,202 lines | 4,209 lines |
| `viewer-page.ts`   | 1,824 lines | 1,913 lines | 2,049 lines |

Together they hold 35 % of the production code, and two thirds of all commits to `src` change at least
one of them. Most findings below come from four causes:

1. **One value with two meanings.** An empty parent list also meant "unknown", and "no answer" also "the
   request failed". Most of the wrong results came from there. What is left of it is small (M22).
2. **Nobody owns an asynchronous load.** Eleven hand-kept counters decide which answer is still
   wanted (C2).
3. **The view state has no model.** 20 navigation calls each decide on their own which URL parameters
   to clear (M1).
4. **One idea, several implementations.** Three bus factors, four ways to detect a rename (M23).

---

## 🔴 Critical

### C7 — Opening one file can use half of GitHub's anonymous budget ❓

- [ ] open
- **Where:** blame is on by default (`viewer-page.ts:878`) and requests one file version per commit.
- **Why:** measured: a file with 30 or more commits costs about 34 of the 60 requests per hour. With merges
  among them it is up to 60, because behind a merge the app also has to ask who made each version, and
  every rename costs one or two more. In a live run on this repository GitHub answered "rate limit
  exceeded" while the first file was still opening (on an address shared with others). A trace costs as
  much per version, up to all that are loaded. A folder scan goes on after the reader has gone to the
  start page: 118 more requests (reproduced).
- **Do, one of:** (a) read old versions from `raw.githubusercontent.com`, which allows requests from a
  browser and has its own, unpublished limit, and fall back to the API when it refuses; (b) without a
  token, start blame only when asked. I would try (a) first.

### C2 — Break up `RepoStore` ⚠️

- [ ] open
- **Where:** `repo-store.ts`: one class with 213 members, 11 cancellation counters and 31 signals.
  `loadRepo` resets 38 things by hand; `computeSurvival` alone is 410 lines.
- **Why:** every feature adds a counter and more resets, and a forgotten one shows data of the previous
  repository. The good news: `ViewerPage` is its only user, so moving things out affects one file.
- **Do, in this order:** ~~one history loader~~, ~~one way through the past of a file for blame and
  traces~~ (both done) → a `RepoSession` object per loaded repository that owns the caches and an
  `AbortController`, so that changing the repository means dropping the object → the Age walk as a pure
  function in `survival.ts` → separate stores for Insights, Branch Explorer, and blame with trace.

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
  `models.ts:193`.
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

- [ ] **M38 — A push while a page is open can lead to the wrong author** ⚠️ On a host, the files on screen are
      those of the moment in which the repository was opened, but their history is asked for by the name of the
      branch. After two pushes to a file that had not been opened yet, one of its 12 lines went to somebody who
      had never touched it. After a pushed merge, "Look further back" credited 16 of 70 lines to the wrong
      commits (both reproduced on simulated hosts; a local folder is not affected). Not new. **Do:** ask once
      which commit the branch points to, and use that one everywhere (tried: all right). It costs one more
      request per repository, and 37 tests that count requests have to be adapted.
- [ ] **M36 — Large renames get lost in Insights** ✅ If a commit gives more than 50 files entirely new names and
      edits them, Hotspots lists names that no longer exist, and the Age analysis credits all of their lines to
      whoever renamed them. Its own search for renamed files finds mostly unrelated ones (all reproduced). A new
      folder or a new ending, as from `.js` to `.ts`, is recognised for a thousand files by now. **Do:** compare
      up to 200 files instead of 100 (`renames.ts:22`), and drop the second search (tried).

### Complexity

- [ ] **M1 — Give the viewer a URL model** ⚠️ `viewer-page.ts` has 20 navigation calls that each choose
      which of 11 parameters to clear, and 13 effects that react to them. The Branch Explorer's selection is
      not part of the URL at all, so it is gone after "Back" (reproduced; `branch-explorer.ts:888`). **Do:**
      one typed state (`file`, `diff`, `graph`, `insights`) with one function to and from the URL.
- [ ] **M22 — Say what is known in the models** ⚠️ That the parents of a commit are unknown is explicit now.
      Left: `CommitFileChange.status` is free text matched by patterns; five providers use the same four words,
      GitHub's own are passed on unchecked. "Is it local?" is asked in three different ways. **Do:** a union
      type for the status, and a `capabilities` object per provider.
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
- [ ] **N13 — Hosts without folders or sizes** ✅ Bitbucket Server lists no folders, so the header shows
      "0 folders". It and GitLab report no file sizes, so all treemap tiles are equally large.
- [ ] **N1 — Unused code** ❓ `hunkChangeRanges`, `hunkChangedRange` and `riskLevel` are used only by their
      tests, `selectedFileMetric` in the store by nobody. Delete them, or keep the first two for the planned
      symbol history?
- [ ] **N2 — Copy button** ✅ Announces neither success nor failure.
- [ ] **N3 — Heat explanation** ✅ Opens only by hovering, not by keyboard or touch.
- [ ] **N5 — Project data** ✅ Package name and version, `.nvmrc`.
- [ ] **N29 — Let new package versions wait a week** ✅ npm 11 can do that by itself (`min-release-age` in
      `.npmrc`), npm 10 ignores it. Versions that turn out to be broken or tampered with are mostly found within
      days. In December, this kept out a version of `isomorphic-git` that was ten hours old.
- [ ] **N7 — Provider details** ✅ Outdated comment in `git-provider.ts:28`. Whether Bitbucket Server knows
      shortened commit ids, as they occur in links, is not checked; Azure does not, and the app says so.
- [ ] **N9 — Consistency** ✅ Button order in file and diff view, and the row height `24` as a literal.
- [ ] **N15 — Branch names with a slash in pasted links** ✅ Resolved correctly for GitHub only (read).
- [ ] **N16 — Long lists and caches** ⚠️ The history panel renders every commit after "Load all", caches
      grow until the repository changes, and `findBlockOrigin` (`similarity.ts:138`) has slow worst cases.
      Taken over from the July reviews, not measured again. Two long texts that nobody writes, such as one with
      every line twice or one with 100,000 lines in another order, take up to nine seconds to compare; of 5,992
      real changes, none took more than 0.22 (measured). An open local folder also keeps the packs that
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
      (`repo-store.ts:3302`, reproduced). **Do:** sort them by likeness first, or say it.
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
      status 200 (read). **Do:** check the content type.
- [ ] **N25 — Versions of a branch that is not merged** ✅ On a host, opening one loads 150 commits of the
      current branch in vain, and "Newer" goes on through the rest of them (reproduced). Blame and traces
      follow the version's own history by now. **Do:** ask first whether the branch contains the commit.
- [ ] **N26 — Notices that do not quite fit** ✅ "Try again" is offered for a file that the viewed commit does
      not have, and on Azure DevOps in the History panel under a name that has only lived on a merged branch.
      That file "may have been added later or deleted by this commit", it says, even where the commit has renamed
      it. "Select a file" stands below the notice that a commit could not be looked up. With blame off, nothing
      says that the history of an old version could not be loaded (all reproduced).
- [ ] **N27 — No room for the file on a phone** ⚠️ At 390 px, the file tree and the History panel, which opens
      by itself for a link to a commit, leave the file 0 px, and its notices with it (reproduced). **Do:** open
      neither by itself on a narrow screen (tried, works); a layout for phones is missing in general.
- [ ] **N28 — Rough edges of steps and blame** ✅ Going further back at one version makes blame go as far at
      every other version of the file. In a local folder, "Newer" can lead to an edit that a merge has
      discarded, which "Older" passes over. Where a merge has kept a file under its old and its new name, it
      also shows what was done to the other one. Until blame has come across them, so also after a reload, it
      passes over the versions of a file that was moved away and back. Without blame, a host does not say what
      comes after a version whose name only a merged branch had (all reproduced). It crosses a rename, and
      "Older" stops there. After a link to a version with a former name, or if the host has cut the list of
      files, a key press counts only once the version on screen has loaded.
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
- [ ] **N33 — Links to a file under its former name** ✅ The links of the app say what a file was called at an old
      commit (`as`). Those that were copied from GitHub or saved before do not, nor do those from the Branch
      Explorer and from "Where did these lines come from?". "Newer" leads from them to the file of today, unless
      another one has the old name by now, but "Back to main" ends at "This file does not exist at the current
      ref". So does the way back from a branch on which the file still has its old name (all reproduced).
      **Do:** follow the file forwards as `newerCommit` does.
- [ ] **N34 — Rare texts in which blame names the wrong commit** ⚠️ Whoever removes a stray zero byte from a text,
      or on GitHub replaces a symbolic link by a file, gets all of its lines. In a text that is not UTF-8, a
      letter that became another special one is no change (all reproduced). In the 170,000 changes of seven
      projects this concerns four lines. **Do:** nothing for now. Keeping binary versions costs a lot of memory,
      and reading the last kind as Windows-1252 spoils texts with a single wrong byte (both tried).
- [ ] **N35 — Traces of lines that come from far apart** ⚠️ If the lines of a selection stood far apart in an
      older version, a trace goes on with everything between them: ten lines of a test in scrapy become 1,285,
      and 83 of the 98 commits it lists are not in `git log -L` (reproduced). **Do:** follow the parts
      separately. A first attempt listed a third of the wrong commits, but also missed more of the right ones.
- [ ] **N36 — Fewer requests for blame on Azure DevOps** ⚠️ It can send the text of a version together with its
      commit, which saves a quarter of the requests (tried on a simulated host). **Do:** look at a real answer
      first, for a very large file and for one in UTF-16, and take only plain ASCII that way. Three other ideas
      were tried and are not worth their code: stopping at the page of a large commit that has the file (GitHub,
      26 → 18 requests, but only for the first file of a visit), taking the makers from the list of commits
      (GitLab, 22 → 21 for most files, and more than now on older servers), and not asking after each "not found"
      whether the repository is still there (4 to 7 %).
- [ ] **N37 — The owners of a folder leave open why lines have no author** ✅ Below a file, the Owners panel says
      that an older version is too large, or that the host left out what the file was called before. Below a
      folder, it only counts such lines (reproduced). **Do:** keep the reasons while the folder is scanned.
- [ ] **N38 — Former names in the very largest commits** ⚠️ If a commit adds and removes more than about 1,000
      files and folders, Azure DevOps does not look for renames, and the app only finds a former file of the same
      name. One that also got another name counts as new: all its lines go to whoever made that commit. On GitLab
      the same can happen when its comparison of such a commit fails (both reproduced). In 6,659 real commits
      neither occurred. **Do:** nothing for now; three lines for the first and 15 for the second would do (tried).
- [ ] **M4 — Shared time constants** ✅ now small: `DAY_MS` exists five times. The commit window itself is
      shared since December.

---

## Possible improvements

|     | Idea                                     | Effort | Note                                                                                          |
| --- | ---------------------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| I1  | Open pasted links at their lines         | small  | `…/a.ts#L10-L20` loses the line range today                                                   |
| I2  | Tags in the branch menu                  | small  | every provider can already list tags                                                          |
| I4  | Syntax highlighting                      | medium | next on the README roadmap                                                                    |
| I5  | Render only visible diff lines           | medium | the file view already does; a commit that rewrites 20,000 lines freezes the page (reproduced) |
| I6  | Use the host's own blame where it exists | medium | GitLab and Bitbucket Server offer it; saves most requests of C7 there                         |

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
- Blame names the right commit for every line in 400 random histories with merges, renames and wrong clocks, in a
  local folder and on five simulated hosts. The one exception is a host that pairs a removed file with only one
  of two new ones. In seven real projects, what differs from `git blame` are repeated lines and lines that were
  moved within a file, which the app credits to whoever wrote them. Blame also does for 280 random readers who
  click on while answers are late or refused.
- GitLab calls a file renamed if it is about a third like the old one, git only from half on (one at 35 % counted
  on gitlab.com, one at 23 % did not). Blame goes by the host, so it can go on where `git blame` ends.
- Traces list the commits of `git log -L`, with one difference on purpose: where a commit has replaced a whole
  block, git goes on with all of it, the app with the selected lines. That shows in 81 of 1,265 random traces.
  With git's rule, 8 would be left: files that are about half alike, a rename that only shows against the second
  parent of a merge, and lines for which `git blame` names the same commit as the app.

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

**Right authors, December 2026**

- **M33** Blame and traces go on past a rename, like `git blame` and `git log --follow`: in a local folder among
  all files that the commit has removed, on a host by what it lists of the commit. Of very large commits, hosts
  leave files or renames out; then the names and contents of the files that are gone decide, and where that is
  not enough, the lines have no author and a notice names the commit. A click on a line leads to the old name:
  the link keeps the present one and says in `as` what the file was called at that commit.
- **M32** On Azure DevOps, blame and traces ask who made a version, and for the parents of that commit, instead of
  taking the next one in the list. This also holds for GitLab, which names the maker as well.
- **M35** The changes of a file are the fewest possible in texts of up to 5,000 lines, and in longer ones for up
  to 4,000 changed lines. Beyond that, the lines that occur once lead from one text to the other. Over the
  5,992 real changes that were compared, that comes within 0.2 % of the minimum.
- **M6** One class for the past of a file (`file-past.ts`), used by blame and by the walk of a trace
  (`trace-walk.ts`). A trace follows both sides of a merge when both have changed its lines. `repo-store.ts` is
  460 lines shorter for it.
- **N14** Azure DevOps and GitLab list all files of a large commit. **N12** Blank lines and brackets no longer
  count as moved by themselves; they had made traces of ten lines grow to the whole file.
- Found on the way: in a local folder, an error was thrown and caught for every object that was read, which took
  up to a quarter of the time.
- Found by the reviews of this work, and fixed: a trace that named whoever made a merge although a side of it
  could not be read, former names that were lost after a reload or on the way back to the branch, the Age
  analysis that stood still for ten seconds when a commit replaced many long files, and the scan of a local
  folder. After a mass move it took minutes, and for a million lines eleven and 2.4 GB. These take two now,
  and 700 MB, because only 100 MB of old versions are kept and the panel counts the lines less often.
- Three more reviews found mistakes in this work itself, all fixed: in very large commits, blame went on in the
  wrong file, or ended at whoever imported a thousand others along with it (Azure DevOps). One new file among
  several of the same name had no authors. A trace named the wrong beginning when there were two. "Newer" lost
  quick key presses, showed an error page at a rename, could lead to another file that once had the same name,
  and ended in the middle of what a merged branch had done. Blame on an older GitLab server took over what it
  had read from a folder with the same project.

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

1. The last wrong results: M36, then M38
2. The message of M37, before Git 3 is out
3. Your decision on C7
4. Structure: C2 step by step, then C3, M1 and C1
