# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
[security advisory form](https://github.com/hakunemetata/dsh-session-record-recycle/security/advisories/new).
Do not open a public issue with exploit details, session paths, attachment
contents, or other personal data.

This is a local-only DSH plugin. The highest-impact issue classes are:

- deletion of data outside the documented DSH-owned deletion scope;
- path traversal, symlink following, or a bypass of the JSONL/version checks;
- a second confirmation, `owner` authentication bypass, or route reachable by
  a non-owner;
- an attachment deletion that removes a still-referenced object;
- a journal recovery path that can delete data without an explicit permanent
  deletion confirmation.

Please include the plugin version, DSH version, reproduction steps with
synthetic data, and the expected safe behavior. Do not use real conversations
or private files in a report.

## Supported versions

Security fixes are provided for the latest released major version (currently 3.x). The current
compatibility target is DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`
(the seven-version compatibility matrix is verified in README) and the
JSONL v4 session format. Other DSH versions and storage backends fail closed.

## Scope notes

The plugin deliberately relies on a few implementation details of the current
DSH Host because DSH has no public session-deletion API. A DSH upgrade can
therefore be a security-relevant change. Unsupported layouts are refused
rather than guessed.

The plugin does not modify workspace files. Its permanent delete step removes
the session directories in the recycle bin, projection-cache files, and only
those DSH-managed image objects that are no longer referenced anywhere after a
full reference scan. Every deletion path validates its parent directory chain
below the resolved `DSH_HOME` boundary and rejects symlinks. Original images,
ordinary file attachments, shared image objects, forks, side/rewind sessions,
and unrelated orphan files are outside its deletion scope.

The plugin has no network client, telemetry, or model-callable deletion tool.
