# Contributing

Thanks for taking a look. This plugin deletes user data, so changes that touch
deletion, recovery, path validation, authentication, or attachment reference
handling need tests and a careful review.

## Local setup

Requirements: Node.js >=22.15.0 for the unit tests, Node.js 24.22.3 for the
compatibility smoke, and DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`
(the current smoke matrix covers `0.2.2-rc.5`, `0.3.0-alpha.1`,
`0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, and
`0.3.0-rc.5`).

```bash
npm test
```

There are no install-time npm dependencies. The tests use synthetic data in
temporary directories; they never read the user's DSH profile.

The default suite includes small P1 performance/regression checks. The
optional 1000-item offline-backlog acceptance run lives in
`scripts/verify-p1-1000.mjs` and writes only into temp directories plus the
ignored `.benchmark/` directory:

```bash
npm run test:p1:1000
```

### DSH compatibility smoke

The unit tests do not install DSH. To exercise the built plugin against a real
DSH web server without touching your profile:

```bash
npm install --global pnpm@11.28.5   # once; requires Node.js 24.22.3
npm run test:compat -- 0.3.0-rc.5
```

The script creates a temporary `DSH_HOME`, installs that exact
`@deepseek-ai/dsh` version and this repository's packed tarball, writes one
synthetic JSONL v4 session, then checks the plugin routes and the real
preview → move → restore → move → purge flow. It cleans up the temporary
directory on success or failure; set `DSH_COMPAT_KEEP_TMP=1` to keep it for
debugging. Never point the smoke at a real profile.

`.github/workflows/compat.yml` runs the same smoke for the seven versions
listed above. The matrix is informational for now and is not a required check.
It exposes `compat-summary` as the single entry point for a future required
check; promote it only after the matrix has been stable in CI.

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
