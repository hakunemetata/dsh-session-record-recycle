# Privacy

This plugin runs locally inside the DSH Host. It does not make network
requests, send telemetry, or use a model account.

It reads DSH session metadata, session directories, workspace membership,
projection-cache paths, and attachment references only to implement the
recycle-bin actions the user asked for. Its own state is stored under
`<DSH_HOME>/session-recycle/` (normally `~/.dsh/session-recycle/`):

- `manifest.json` lists recycled groups and the minimal metadata needed to
  restore or permanently delete them;
- `trash/<item-id>/` contains the moved session directories;
- a short-lived `journal.json` may exist while a file operation is recovering.

Recycled data remains on disk until the user permanently deletes it. Removing
the plugin does not empty the plugin's recycle-bin directory; keep or remove
that directory yourself after reviewing it. Uninstalling DSH or moving
`DSH_HOME` has the same data-retention consequences as the rest of DSH.
