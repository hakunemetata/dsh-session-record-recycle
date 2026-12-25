# Contributing

Thanks for taking a look. This plugin deletes user data, so changes that touch
deletion, recovery, path validation, authentication, or attachment reference
handling need tests and a careful review.

## Local setup

Requirements: Node.js 22+ and DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`
(verified with `0.2.2-rc.5`, `0.3.0-alpha.1`, `0.3.0-rc.3`, `0.3.0-rc.4`, and
`0.3.0-rc.5`).

```bash
npm test
```

There are no install-time npm dependencies. The tests use synthetic data in
temporary directories; they never read the user's DSH profile.

To try the plugin locally, install this directory with DSH's `plugin_manager`
`install_bundle`, then re-read the Host status. For UI changes, reload the
client module (disable/enable the plugin entry) and verify the actual DSH
window. Do not test permanent deletion on real sessions.

## Safety invariants

Please keep these true when changing the code:

- Only `origin === "subagent"` descendants are included. Forks, side and
  rewind sessions are not.
- A group with a running turn, busy agent or reported workspace activity is
  refused; do not stop the user's job on their behalf.
- Both `owner` principal checks and the `auth: "required"` WebRoute gate stay
  in place. Never add a model-callable deletion tool.
- Every path comes from a validated snapshot, is inside the current DSH
  session root, and is not a symlink.
- Persistent mutations are journaled; recovery must never invent a
  permanent-deletion confirmation.
- A shared or still-referenced image object is never removed. Read failures
  fail closed.
- Update `README.md`, `docs/DETAIL.md`, `CHANGELOG.md`, and the relevant tests
  when behavior or limitations change.

## Pull requests

Keep changes focused, add tests for new failure paths, and describe the data
affected and the recovery behavior. Do not include real session IDs,
transcripts, paths or screenshots from a personal profile.
