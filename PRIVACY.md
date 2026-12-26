# Privacy

This plugin handles session data locally inside the DSH Host. It sends no
telemetry and uses no model account. Its disable and uninstall actions call
DSH's plugin manager with the plugin package name and the requested operation.

It reads DSH session metadata, session directories, workspace membership,
projection-cache paths, and attachment references only to implement the
recycle-bin actions the user asked for. Its own state is stored under
`<DSH_HOME>/session-recycle/` (normally `~/.dsh/session-recycle/`):

- `manifest.json` lists recycled groups and the minimal metadata needed to
  restore or permanently delete them.
- `trash/<item-id>/` contains the moved session directories.
- a short-lived `journal.json` may exist while a file operation is recovering.
- `cleanup-backlog.json` may record a failed final cleanup that is retried
  later.

Recycled data stays in the bin until you restore it or permanently delete it.
The plugin detail page offers explicit choices before disabling or uninstalling.
Using the host's standard disable, uninstall, update, or reload actions keeps
the bin on disk. You can recover retained sessions after reinstalling the plugin.
A failed purge can leave data on disk. Removing `DSH_HOME`, uninstalling DSH,
or moving the data directory has the same data-retention consequences as the
rest of DSH.
