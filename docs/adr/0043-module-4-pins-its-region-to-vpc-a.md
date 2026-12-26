# 0043 — Module 4 pins its region to VPC A's, by reference

**Status:** Accepted
**Date:** 2026-12-26

Extends [ADR-0040](0040-module-3-pins-its-regions.md) to module 4. Modules 1 and 2 keep resolving
their region from the CLI ([ADR-0010](0010-resolve-the-deployment-environment-from-the-cli.md)).

## Context

The PrivateLink provider lives in module 3's VPC A ([ADR-0041](0041-the-privatelink-provider-is-module-3s-vpc-a.md)),
which ADR-0040 pinned to `us-east-1`. An endpoint service is consumed from the region it lives in;
cross-region PrivateLink exists, but it would add a second variable to an experiment that is
about one: the overlap.

So both module 4 stacks have to be in VPC A's region. The open question is how that is written.
A second `'us-east-1'` literal would be correct today and wrong the day VPC A moves, and nothing
would fail: the provider stack would follow A, the consumer would stay, and the endpoint would
point at a service in another region.

## Decision

`Net-M4-Provider` and `Net-M4` take their region from `MODULE_3_REGIONS.a`, by reference, through
the same `resolvePinnedEnvironment` helper module 3 uses. The account still comes from
`CDK_DEFAULT_ACCOUNT`. `CDK_DEFAULT_REGION` is not read for module 4.

## Consequences

**Easier.** Moving VPC A moves module 4 with it, in one edit. Module 4 needs no bootstrap beyond
the one module 3 already requires in `us-east-1`.

**Harder.** The same surprise ADR-0040 recorded: a profile whose default region is elsewhere still
deploys module 4 to `us-east-1`. The README says so beside the deploy command.

**What holds it.** A test synthesizes `bin/app.ts` with a foreign `CDK_DEFAULT_REGION` and asserts
both module 4 stacks land in `MODULE_3_REGIONS.a`.
