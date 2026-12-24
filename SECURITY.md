# Security policy

CADF exists so that readers can trust what a feed serves. A flaw that lets a forged, altered or
replayed item pass verification is a security issue, and so is one in the publisher or server
code that could leak restricted data or sign something unintended.

## Reporting a vulnerability

Report it privately through GitHub:
[report a vulnerability](https://github.com/Fairmint/cadf/security/advisories/new) (the
repository's Security tab, "Report a vulnerability"). Do not open a public issue, pull request or
discussion.

Please include:

- what is affected: the `@fairmint/cadf` version and module, the spec section, or the Daml
  contract;
- how to reproduce it, ideally with a minimal feed, item or test;
- what an attacker gains.

We read every report and will work with you on disclosure where we can.

## Fixes

Fixes go into the latest release.
