# Privacy

This plugin handles session data locally inside the DSH Host. It sends no
telemetry and uses no model account. Its disable and uninstall actions call
DSH's plugin manager with the plugin package name and the requested operation.

It reads DSH session metadata, session directories, workspace membership,
projection-cache paths, and attachment references only to implement the
recycle-bin actions the user asked for. Its own state is stored under
`<DSH_HOME>/session-recycle/` (normally `~/.dsh/session-recycle/`):

- `manifest.json` (version 2) lists visible recycle-bin entries and the minimal
  metadata needed to restore or permanently delete them, including an optional
  expiry time when you enable a retention limit.
- `trash/<item-id>/` contains the moved session directories, including items
  already hidden from the recycle-bin list while their background cleanup is
  still pending or retrying.
- a short-lived `journal.json` may exist while a batch, file operation or
  retention settings/recovery transaction is recovering.
- `purge-queue.json` records the durable background cleanup work after a
  permanent-delete or retention expiry.
- `settings.json` stores the optional retention choice (7, 14 or 30 days),
  trusted clock high-water/pause data when you enable that feature, and the
  current clock epoch. `settings.corrupt.bak` is an original-byte backup made
  only when you explicitly reset a corrupt settings file; an existing backup
  is not overwritten.
- `manifest.v1.bak`, `cleanup-backlog.v1.bak` and the legacy
  `cleanup-backlog.json` (until migrated) may exist during migration from
  version 2.x.

By default recycled data stays in the bin until you restore it or permanently
delete it. If you explicitly choose and confirm the optional 7-, 14- or 30-day
automatic cleanup, entries already in the recycle bin restart their period from
that confirmation and entries moved in later count from when they are moved in;
they are removed and permanently deleted when the period expires. Under a
normal clock, entries that expire while DSH is closed are processed
automatically at the next startup (as explained in the confirmation) and
cannot be recovered. You can switch back to keeping entries indefinitely at
any time, which revokes pending automatic deletion authorizations. Clock
anomalies or a corrupt settings file pause new expiry deletions; you can
recalibrate and restart the period for all visible entries without deleting
them, or reset corrupt settings to keep indefinitely. Expired or permanently
deleted entries disappear from the list first and their files, projection
cache and exclusive image objects are cleaned in the background; a failed
cleanup can leave data on disk until a later retry. The plugin detail page
offers explicit choices before disabling or uninstalling. Using the host's
standard disable, uninstall, update, or reload actions keeps the bin, queue
and settings on disk. You can recover retained sessions after reinstalling the
plugin. Removing `DSH_HOME`, uninstalling DSH, or moving the data directory has
the same data-retention consequences as the rest of DSH.
