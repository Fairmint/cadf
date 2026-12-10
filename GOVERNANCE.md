# Governance of the standard

Version 1. This document says how the CADF specification, its profiles and its extension
registry change, and who decides. It covers the standard only; the SDK follows
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Canonical home

This repository is the one public home of the standard:

| Path | Holds | Who may add |
| --- | --- | --- |
| [`spec/`](spec/) | The envelope: [`SPEC.md`](spec/SPEC.md), [`VERIFY.md`](spec/VERIFY.md), [`schema/`](spec/schema/), [`examples/`](spec/examples/) | A reviewed change |
| [`spec/profiles/<name>/`](spec/profiles/) | One versioned profile per asset class: a page and a `profile.json` ([template](spec/profiles/TEMPLATE.md)) | A reviewed change |
| [`extensions/<dns-name>/`](extensions/) | The keys a publisher registers under a DNS name it controls | Any publisher, without approval |
| [`vectors/`](vectors/) | Test vectors every conforming implementation reproduces | A reviewed change |

## Review group

Changes under `spec/`, `spec/profiles/` and `vectors/` are approved by a review group of
publishers and consumers on record.

| Member | Role | Status |
| --- | --- | --- |
| Fairmint | Publisher (the reference publisher and the equity feed) | Member |
| Blockworks | Consumer | Pending confirmation: Blockworks has not yet agreed to join, and is not a member until it does |

Any publisher or consumer of a CADF feed may ask to join the group by opening an issue that
names the feed it publishes or consumes. The members are the rows of this table, and a change to
the table is itself a reviewed change.

## Approving a change

Every change to the standard is a pull request with a public comment window. It needs one
approval from a publisher in the review group and, once the group has a consumer
member, one from a consumer. Until then, the publisher approval and the public comment window
are enough. A spec change starts as a
"Spec or profile proposal" issue, as [`CONTRIBUTING.md`](CONTRIBUTING.md) says, so it is discussed
before it is written. Normative changes carry their schema, vector and test updates in the same
pull request, and `VERIFY.md` stays in step with `SPEC.md`.

## Adding a metric or a profile

A proposal carries, for each metric, a definition, a unit, its dimensions and a methodology note.
A proposal for a new profile also states its disclosure rules: public aggregate or restricted
record-level (SPEC section 11).

## Definitions never change

A published definition never changes meaning. A revised meaning is a new key. A profile is
versioned, and every declaration names the profile version and the methodology hash it was
computed under, so a historical statement keeps its meaning. A correction to a published value
never edits it: it supersedes it (SPEC section 8).

## Extensions and graduation

An extension key (`<dns-name>/<name>`, SPEC section 3.2) needs no approval: a publisher registers
it in [`extensions/`](extensions/README.md) by pull request. An extension that two publishers use,
or that a consumer asks for, is proposed for the profile as a new profile key through the process
above. The extension key keeps its meaning and stays registered.

## Keys: kind, naming and retirement

A key's kind is `point` (a level at the cutoff) or `flow` (an amount over the item's period), and
the methodology entry that publishes the key states the same kind (SPEC section 3.3). A flow's name
SHOULD be a past-participle event (`shares_issued`); a measurement unit (`bytes`, `cc`, `usd`) goes
only in the unit, never in a new key's name, and a point that counts things MAY end in `_count`;
keys registered before this rule (such as `equity/valuation_usd`) keep their names. A published key never changes meaning: a wrong definition is fixed by a new key and the
retirement of the old one.

Before 1.0 a key MAY be retired in a minor version, with no deprecation period: readers of an older
spec version already refuse the new one. From 1.0 a key is first deprecated, with a sunset date at
least one minor version later and a validator warning, and is retired at the sunset; it is never a
hard break inside a major version. A retired key moves to the **Retired keys** table of its profile
page or registry file ([`extensions/README.md`](extensions/README.md#retired-keys)), and is never
used again, with any meaning.

## Ownership

Fairmint stewards the repository during the funded window. Afterwards Blockworks and Fairmint
co-steward under this same process, Blockworks leading the consumer side, and any publisher or
consumer on record may join the review group. The co-stewardship depends on Blockworks'
confirmation, which is pending; the agreement is published here once it exists.

## Changing this document

A change to this document is a pull request under the process above.
