# Earlier releases

Sources CI still needs from earlier releases, kept here so that no workflow
fetches an old commit:

- `schema/<version>/`: the JSON Schemas of spec versions 0.1 and 0.2. The
  Pages site republishes them, so their `$id` URLs keep resolving.
- `daml/<version>/`: the `cadf-declaration` source of 0.4.0 (the previous
  release) and 0.2.0 (the release DevNet's declarations were created under).
  The daml workflow rebuilds each, checks it against its row in
  `daml/README.md`, and checks that the current DAR upgrades it.

These are copies; never edit them.
