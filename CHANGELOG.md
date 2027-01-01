# Changelog

## [3.1.0] - 2027-01-01

### Changed

- P1 Host performance work: cached lightweight `/cleanup-status` and
  `state()` reads; startup sweep delayed and timer-driven wakeups scheduled
  from the nearest expiry/retry with a uniform 5-minute idle fallback;
  retention commits split into bounded slices that yield between slices;
  background `pending-dir` scans batched with one queue write per batch;
  empty image candidates skip the retained-reference scan and unchanged
  session/storage files reuse signature-checked scan results. P1 acceptance
  uses `npm run test:p1:1000` with synthetic temporary data only.
- Add benchmark chart spec v2 and summary schema v2. Reports can import the
  previous published measurement, chart paired timings and percentage changes,
  and summarize the five main metrics for 200 and 1000 sessions. The charts
  describe what users wait for in plain language and explain percentiles,
  sample counts, and how to read the comparison bars. The renderer still
  reproduces published v1 charts, and the fixed historical comparison is
  documented in the benchmark appendix.
- Archive benchmark summaries and charts by tested version. The README and
  charts compare the v3.1.0 worktree run with v3.0.2, whose original summary
  and charts are preserved in `assets/benchmark/v3.0.2/`.

## [3.0.4] - 2027-01-01

### Changed

- README layout: move the「性能实测」section (benchmark charts and tables)
  below the product sections so its charts follow the remaining product
  screenshots, and remove the standalone expiry-cleanup settings screenshot
  from the「到期自动清理」section.

## [3.0.3] - 2027-01-01

### Added

- Add a reproducible synthetic-data stress benchmark for the recycle bin:
  `scripts/stress-recycle.mjs` measures manual clear and cleanup-time
  responsiveness, `scripts/stress-history.mjs` compares the published
  v2.1.2 and v3.0.2 cleanup flows, and `scripts/render-benchmark-charts.mjs`
  renders deterministic light/dark SVG charts from the public summary.
- Publish v3.0.2 baseline performance data (now under `assets/benchmark/v3.0.2/`),
  `docs/BENCHMARK.md` and the README「性能实测」section, with guard tests for
  summary schema, chart determinism, package contents and user-facing wording.

### Changed

- Restyle the published benchmark charts in an instrument-panel design:
  single hairline panels, measured values in tabular monospace, cool blue for
  cleanup/new/typical values and amber for old/P95, in paired paper/graphite
  light and dark themes.
- Align benchmark chart value labels with their data markers: each value text
  uses the same color as its point/bar, and range text matches the range line.
  Document the rule in the benchmark chart spec and guard it in tests.

### Fixed

- Keep responsiveness connectors clear of the idle rings and add space between
  the cleanup timing chart's release legend and its value labels.
- Validate benchmark dates, environments, and both history sentinel field
  names. Include history in the report CLI example and make the benchmark
  reproduction steps work in Bash and zsh.

## [3.0.2] - 2026-12-31

### Changed

- Keep the recycle-bin bulk action bar stable while toggling selection: show
  「取消选择」 permanently, disable it without a selection, keep the selected
  count width fixed, and return focus to 「全选本页」 after clearing.
- Clarify the retention card: the period is X days; newly moved sessions count
  from move-in time and existing sessions are re-timed at confirmation.
  Expired entries disappear first and are permanently deleted in the
  background.
- Remove the per-item session count from recycle-bin rows while keeping the
  panel summary and confirmation-dialog counts.
- Refresh the recycle-bin and auto-cleanup screenshots and put the move
  confirmation screenshot first for the DSH plugin market.

## [3.0.1] - 2026-12-30

### Changed

- Reorganize the README for the DSH plugin market with a concise product
  overview, updated v3 feature descriptions, and three curated screenshots:
  recycle-bin panel, auto-cleanup settings and move-to-recycle-bin confirmation.

## [3.0.0] - 2026-12-28

### Added

- Batch permanent deletion and clear recycle bin through a two-step in-memory
  plan and a single durable batch commit. Items disappear from the recycle-bin
  list as soon as the batch commit is written; log scanning, cache cleanup,
  directory removal and exclusive-image deletion run in a durable background
  worker from `purge-queue.json`.
- Optional recycle-bin retention of 7, 14 or 30 days (default: keep indefinitely),
  with explicit confirmation whenever a limit is selected. Existing entries
  restart their period from the confirmation time and newly moved entries count
  from move-in time. Remaining-days display, startup/periodic expiry sweeps,
  trusted UTC high-water checks, and pause on rollback, abnormal jumps, invalid
  time or corrupt settings are included. Under a normal clock, entries already
  overdue at startup are hidden automatically through the same batch path as
  entries expiring while running; if DSH was closed, the next startup handles
  them. The confirmation explains that DSH-closed expiry is processed on next
  startup and cannot be recovered.
- `GET /cleanup-status`, `POST /purge-batch/plan`, `POST /purge-batch`,
  `POST /settings/preview`, `POST /settings` and `POST /retention/recover`
  owner-only routes. Existing `/state`, `/purge`, `/retention/confirm-expired`
  (now an idempotent no-op for old clients) and other routes remain compatible.
- Pre-commit hook (`.githooks/pre-commit`, install with
  `npm run hooks:install`) and `npm run verify` to run the complete test suite
  plus `git diff --check` and `npm pack --dry-run`.

### Changed

- `manifest.json` is now version 2 with a revision counter and optional
  `expiresAt` / `retentionPolicyVersion` fields. Version 1 manifests are read,
  backed up to `manifest.v1.bak` and migrated atomically. Old version-1
  permanent-purge journals and `cleanup-backlog.json` are still recovered and
  migrated; old backlog entries only enter the image/cache cleanup stage and
  never authorize directory deletion.
- Background cleanup retries no longer drop entries after 10 attempts. Entries
  stay in `purge-queue.json`, switch to `needs-attention` after the threshold
  and remain visible in the UI while retrying at a capped interval.
- Retention settings, recalibration and corrupt-settings resets now share a
  replayable `kind: "retention"` journal transaction covering both
  `manifest.json` and `settings.json`. Clock/trusted-watermark write failures
  submit no expiry deletions for that round. Invalid retention fields and
  future `deletedAt` values are isolated per entry and counted instead of
  blocking the whole manifest or other due entries. The panel offers explicit
  “核对时间并重新计时” and “重置为一直保留” recovery actions; corrupt settings
  are backed up to `settings.corrupt.bak` before reset. A pending move/restore
  journal now blocks expiry commits so it cannot be overwritten.
- Background cleanup verifies a mutation epoch before deleting exclusive
  images, so concurrent move/restore operations cause a rescan instead of a
  stale deletion. Projection-cache pruning is done once per batch and image
  object digests are computed with streaming reads.
- The DSH compatibility smoke now also covers batch plan/confirm deletion,
  retention settings and the legacy `/purge` route in addition to
  preview/move/restore.

### Compatibility

- Manifest v2 is not readable by 2.x plugins and fails closed. Before
  downgrading, finish cleanup and back up `<DSH_HOME>/session-recycle/`.
- The older 2.x plugins also cannot read version 3 `purge-batch` journals or
  `purge-queue.json`; keep the new version installed until the cleanup queue is
  empty.

## [2.1.2] - 2026-12-28

### Changed

- Style the「移入回收站」confirmation button as a danger action so it stands
  out from the neutral Cancel button: the light theme now uses a red fill
  with a darker red hover, and the dark theme uses a light coral fill with a
  lighter coral hover.
- Apply the same theme-aware colors to other danger buttons such as
  permanent-delete confirmations, fixing their hover feedback and dark-mode
  text contrast.

### Fixed

- Use DSH's primary-button tokens for primary buttons with per-theme neutral
  hover steps instead of a hard-coded blue fallback; the default
  near-black/near-white button no longer turns blue on hover.

## [2.1.1] - 2026-12-26

### Changed

- Error toasts now auto-dismiss after 1 second like standard and undo toasts;
  hovering or focusing a toast pauses its countdown, and leaving it restarts the
  full 1-second timer.
- Remove the extra cleaned-images detail from the permanent-deletion success
  toast while keeping cleanup warnings and the warning count.

### Fixed

- Reject symlinks or non-directories at the recycle-bin data directory and its
  metadata files (`manifest.json`, `journal.json`, `cleanup-backlog.json`) by
  routing store reads, writes, and removals through the DSH_HOME boundary guard.
- Decode multi-frame `.jsonl.zstd` session logs frame by frame in
  `decodeSessionLog()` so older Node 22 releases no longer truncate after the
  first frame.
- Stop retrying a failed background cleanup after 10 attempts: log the final
  warnings and drop the backlog entry so the committed item cannot reappear in
  the recycle bin.

## [2.1.0] - 2026-12-26

### Added

- Add disable and uninstall actions to the plugin detail page. Disable offers
  keeping or permanently deleting recycle-bin data. Uninstall offers restoring
  or permanently deleting it. The actions wait for session handling and any
  requested cleanup before changing the plugin.

### Changed

- Shorten auto-dismiss duration for both undo and standard toasts to 1 second
  (warning toasts remain sticky until dismissed).
- Coalesce attachment reference rescans across consecutive batch permanent
  deletions and multi-entry backlog retries so retained sessions are scanned
  once per batch instead of once per deleted group, while still committing
  each group durably one by one.
- Stream session logs and storage JSON files and decompress `.jsonl.zstd`
  asynchronously (supporting multi-frame zstd and header-only reads) to cut
  peak RSS and avoid blocking the DSH Host event loop on large logs.
- Lazily reclaim projection-cache deletion tombstones only after `remove()`
  completes, no tracked `cache.write()` is in flight, the session is no longer
  in `cache.dirty`, and a conservative grace window has elapsed.
- Show pending, completed, and retrying background cleanup in the recycle bin
  after permanent deletion. Pause batch deletion when the last result is unknown.
- Uninstalling, disabling, updating, or reloading the plugin no longer clears
  the recycle bin. The recycle bin is preserved for the same profile and can be
  recovered after reinstalling. Users explicitly empty or permanently delete
  entries from the UI instead.

### Fixed

- Portal dialogs and toasts to `document.body` via `react-dom` (with inline
  fallback) and set `-webkit-app-region: no-drag` so modals escape DSH's
  `shell.overlay` (`z-index: 20`) stacking context and are no longer overlapped
  by page sticky headers or top banners.
- Validate parent directory chains below the resolved `DSH_HOME` boundary
  against symlinks and non-directories across recycle-bin, projection-cache,
  and attachment deletion paths (covering normal deletion, crash recovery,
  and background cleanup retries), while accepting legitimate OS path aliases.
- Normalize session-root aliases when checking for session ID collisions
  during restore.
- Update `SECURITY.md` supported version line from `1.x` to `2.x`.
- Refuse to restore a group if one of its session IDs is already used by
  a live session or by a session in another project.
- Serialize operations across plugin reloads in the same DSH Host so the new
  instance waits for active transactions and cleanup before reading the journal.
- Preserve session directories and the restore journal when the manifest is
  missing or member locations disagree with a committed restore. Remove only
  empty recycle-bin directories after a restore.
- Establish projection-cache deletion guards before writing the purge journal,
  and write a version 2 journal with `phase: "ready"` after the guards exist.
  Recovery rebuilds the guards and refuses to delete when they are unavailable.
- Recover purge journals written by earlier releases when the session directory
  is already gone. Keep any remaining session data and journal when deletion
  progress cannot be determined.
- Re-read the manifest after a save failure during move/restore. If the new
  manifest was already written, do not roll back the directories; keep the
  journal so the next load can finish the committed operation.

## [2.0.0] - 2026-12-26

### Changed

- Promote the post-review release and compatibility automation to the 2.0.0
  major baseline. Functional changes are the same as 1.0.10; Node.js
  `>=22.15.0` and the verified DSH compatibility matrix form the current
  support baseline.

## [1.0.10] - 2026-12-26

### Added

- Local DSH compatibility smoke (`npm run test:compat -- <dsh-version>`) and
  an informational GitHub Actions matrix for seven supported DSH versions.
  The smoke uses an isolated `DSH_HOME`, a synthetic JSONL v4 session, and the
  real DSH web server to check preview → move → restore → move → purge.
- Harden the informational compatibility workflow: cancel superseded PR runs,
  skip docs-only changes, aggregate the matrix in `compat-summary`, and keep
  its version list covered by a unit test.

### Changed

- Declare Node.js `>=22.15.0` in `package.json` for the unit-test baseline.
- Simplify recycle-bin session counts and batch operation messages to describe
  sessions directly. The header now reads “共 N 个会话，约 X。” and plural
  confirmations use the total session count.

### Fixed

- Publish a move/restore/purge journal in memory only after the write succeeds.
  A failed write no longer lets the next `state()` call finish a rejected purge.
  Pending workspace recovery now prevents another operation from replacing
  the journal.
- Stop trusting the session root stored in an old manifest or journal. After a
  DSH session-root move, restore and attachment reference scans use the live
  session root instead of writing to or scanning the stale location.
- Reject a restore whose existing project directory has become a symlink (or
  other non-directory) outside the session root, and re-check immediately
  before each rename.
- Re-check the whole deletion group for renewed activity after every member has
  been detached and before the move journal is written.
- Accept arrays and sets for workspace archive/pin collections, reject invalid
  values and use the same list fallback when reattaching workspaces.
- Preserve newer projection checkpoints when a session ID is reused. Reuse
  the existing cache guard after a module reload.
- Prevent busy dialogs from being replaced, show page-specific checkbox state,
  offer a retry after a failed trash read and stop toast timers on disposal.
- Make the compatibility smoke wait until `journal.json` is gone before it
  reports cleanup complete.
- Correct PRIVACY: uninstalling the plugin triggers the recycle-bin purge.

## [1.0.9] - 2026-12-25

### Changed

- Lower the supported DSH range to `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`.
  Verified with DSH `0.2.2-rc.5`, `0.3.0-alpha.1`, `0.3.0-rc.3`, `0.3.0-rc.4`,
  and `0.3.0-rc.5` (load, recycle-bin UI, and complete
  preview → move → purge → empty-state smoke flow).

## [1.0.8] - 2026-12-24

### Added

- Recycle bin multi-select: per-item and select-all-on-page checkboxes, selected
  count, restore selected, permanently delete selected (with a separate
  confirmation showing the selected count), and clear selection.

### Changed

- After a single or selected permanent deletion succeeds, stay in the recycle
  bin panel instead of closing it automatically; the user closes it when done.

## [1.0.7] - 2026-12-24

### Changed

- Relax `engines.dsh` from `^0.3.0-rc.4` to `>=0.3.0-rc.4` following the
  broader range convention used by popular dsh-market plugins. This removes the
  `<0.4.0` upper bound so future DSH releases are accepted without another
  package release; compatibility is still validated by CI before publishing.

## [1.0.6] - 2026-12-24

### Fixed

- Widen `engines.dsh` from exact `0.3.0-rc.4` to `^0.3.0-rc.4` so the plugin
  also loads on DSH `0.3.0-rc.5` after upgrading DSH. Compatibility notes now
  cover both versions.

## [1.0.5] - 2026-12-24

### Documentation

- Warn in Quick Start to upgrade through the plugin detail's Version → Update
  entry rather than uninstalling and reinstalling. Uninstalling empties the
  recycle bin; restore any sessions you want to keep before uninstalling.

## [1.0.4] - 2026-12-22

### Fixed

- Fix the recycle-bin list not scrolling when it overflows. The description
  wrapper is now constrained as a flex column, so only the list scrolls and
  the title, summary, pager, and footer stay fixed.
- Add a regression assertion for the flex layout constraint.

## [1.0.3] - 2026-12-22

### Changed

- Uninstalling the plugin now asynchronously empties its recycle bin with the
  existing purge flow. Updating or reloading the plugin does not trigger the
  cleanup. The cleanup uses the captured projection-cache service because the
  plugin context is gone while it is still running.
- Add 108 tests including uninstall-event handling and update suppression.

## [1.0.2] - 2026-12-22

### Fixed

- Correct the README installation command to include the required
  `--profile <name>` argument.

## [1.0.1] - 2026-12-20

### Changed

- The README installation section no longer says the package is not yet on npm.
- The release is published from a `v1.0.1` tag through GitHub Actions OIDC
  Trusted Publishing and carries npm provenance.

## [1.0.0] - 2026-12-20

### Added

- Session context-menu action「移入回收站…」with a preview of the deletion group,
  subagent descendants, storage size, and blocking reasons.
- Persistent recycle bin with restore, undo, single permanent deletion, and
  clear-all flows; active sessions are refused without stopping their work.
- Crash-safe move, restore, and purge journals; owner-only Host API routes;
  cleanup of projection-cache files and exclusively referenced DSH image
  objects after a full reference scan.
- Light/dark UI built with DSH slots and design tokens.
- Recycle-bin list now uses local pagination (20 items per page, newest first,
  clamped page state) with a dedicated scroll area and fixed pager/footer.
- 105 Node tests covering group discovery, path guards, manifests, attachment
  references, HTTP routes, client state, activity races, projection-cache
  tombstones, and crash recovery.

### Security

- Session files, workspaces, original images, and shared attachment objects are
  never removed by the plugin. Unsupported storage layouts fail closed.
- Journal cleanup now happens only after post-commit workspace work, and
  symlinked storage entries fail closed instead of being skipped.

### Changed

- The delete confirmation now says「将把此会话移入回收站。之后可从回收站恢复或彻底删除。」.
  It no longer shows a session count, an expandable subagent member list, or
  the subagent/fork/workspace scope note.
- The move-to-recycle toast now auto-dismisses after 3 seconds instead of 10.
- The single-session permanent-delete confirmation now only shows the target
  session name and the two-sentence irreversibility warning.
- Permanent deletion now commits and returns to the UI immediately after the
  manifest update. The full retained-reference scan and exclusive image-object
  removal continue in the serialized background queue; `state()` reads the
  committed in-memory snapshot while that cleanup is pending. In particular,
  an attachment scan failure after commit keeps candidate images and records a
  warning instead of aborting the already-confirmed session deletion.
- Failed post-commit cleanup is persisted in a separate cleanup backlog and
  retried automatically from the plugin lifecycle (backoff from 30 seconds up
  to 6 hours). No manual cleanup UI is added; warnings stay in logs only.
- Dialog and footer typography now follows Harness’s own font stack and scale
  (`--dsw-font-family`, 16/24/500 titles, 14/22 body, and the native 12/18
  compact controls). The wide-sidebar footer entry now matches the 14/22,
  34px-high 「会话与工作区」 control; the narrow rail stays 36×36.
