# Changelog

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
  confirmation listing the selected items), and clear selection.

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
