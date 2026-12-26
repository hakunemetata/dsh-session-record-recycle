# Privacy

This plugin runs locally inside the DSH Host. It does not make network
requests, send telemetry, or use a model account.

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
Uninstalling, disabling, updating, or reloading the plugin does not
automatically purge the bin. After uninstalling, the records under
`<DSH_HOME>/session-recycle/` remain for the same profile and can be recovered
after reinstalling the plugin. To erase them, permanently delete the sessions
or empty the bin in the UI and let cleanup finish; a failed purge can leave
data on disk. Removing `DSH_HOME`, uninstalling DSH, or moving the data
directory has the same data-retention consequences as the rest of DSH.
