# Security policy

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Open a private security advisory on GitHub (Security -> Advisories -> Report a
vulnerability) or email thf85@qq.com. Please do not open a public issue.

## Threat model

hive runs inside the repository it coordinates, with the privileges of the user who
runs it:

- the hook executes the Node interpreter and CLI path recorded at install time;
- leases are advisory: anyone who can push can push refs/hive/v1/** directly;
- the board and lease blobs are visible to anyone who can read the repository;
- no network access is performed, and no repository-supplied code is executed.
