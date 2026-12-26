# 0039 — The third VPC sits in B's region

**Status:** Accepted
**Date:** 2026-12-25

## Context

Module 3 measures that VPC peering is not transitive: A reaches B, B reaches C, and A does not
reach C. A finding like that is only worth the measurement if the failure has one available
explanation.

A is in `us-east-1` and B in `us-east-2`, so that A↔B is a cross-region peering. C has to go
somewhere. If C lived in a third region, a failed probe from A to C would have two candidate
causes — peering is not transitive, or something about the third region, its peering or its
routing — and the experiment could not tell them apart.

## Decision

**C is in `us-east-2`, beside B.** B↔C is a same-region peering; A↔B is cross-region.

| VPC | CIDR | Region |
|---|---|---|
| A | `10.1.0.0/16` | `us-east-1` |
| B | `10.2.0.0/16` | `us-east-2` |
| C | `10.3.0.0/16` | `us-east-2` |

The ranges are not chosen here; they come from `IPV4_ADDRESS_PLAN.module3`
([ADR-0003](0003-repo-wide-ipv4-addressing-plan.md)). The regions are written in `lib/config.ts`
under [ADR-0040](0040-module-3-pins-its-regions.md).

## Consequences

**Easier.** The A→C failure has exactly one cause: there is no peering connection between A and
C to route through. That is a missing attachment, not a missing rule, and it is why Transit
Gateway exists.

**Also gained.** Both flavours of peering, for one extra VPC. Whatever differs between a
same-region and a cross-region peering — security group references across the connection, MTU,
data transfer pricing — is observable inside the module.

**Harder.** `Net-M3-BC` holds two VPCs, so a failed deployment of it rolls back both. Accepted:
they share a region and a lifecycle, and splitting them buys a seam with nothing on the other
side of it.

**What holds it.** An assertion, written with the stacks: the B↔C peering is same-region and the
A↔B peering is not. Moving C to a third region would leave every stack green and the experiment
quietly confounded; the assertion is what turns that red.
