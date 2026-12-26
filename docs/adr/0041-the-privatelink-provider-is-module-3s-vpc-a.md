# 0041 — The PrivateLink provider is module 3's VPC A, in a stack of its own

**Status:** Accepted
**Date:** 2026-12-26

## Context

[ADR-0004](0004-intentional-cidr-overlap.md) gave module 4's consumer VPC the range `10.1.0.0/16`,
byte for byte the range of module 3's VPC A, and stated the finding as *the same pair of VPCs
where peering is impossible and PrivateLink is unbothered*.

That sentence constrains where the PrivateLink provider can live. A fresh provider VPC on a third
range would carry PrivateLink between two ranges that do not overlap, which proves nothing about
overlap. The provider has to be the VPC the consumer collides with: VPC A.

VPC A belongs to `Net-M3-A`, which is code complete and asserted. Putting a Network Load Balancer
and an endpoint service inside that stack would edit a finished module and tie module 3's
teardown to module 4's.

There is a second force, found while planning. An NLB with a security group evaluates its inbound
rules against PrivateLink traffic by default, and it evaluates them against the **consumer's**
private address. Here that address is `10.1.0.x`. The only rule that admits the consumer is
`10.1.0.0/16`, and that rule admits every host in VPC A too. AWS's documentation names
overlapping consumers as the reason to turn the evaluation off.

## Decision

The provider side lives in VPC A and in a new stack, `Net-M4-Provider`, that references VPC A
and never edits `Net-M3-A`.

- The service is module 3's existing probe in A, unchanged: port `MODULE_3_PROBE.port`, behind an
  internal NLB in A's isolated subnet, published through a `VpcEndpointService`.
- The NLB is created with a security group, because a group can only be attached at creation, and
  with `enforceSecurityGroupInboundRulesOnPrivateLinkTraffic` set to `off`, written out rather
  than left to the default.
- The probe admits the NLB by **A's subnet CIDR**, which is where the NLB's nodes live, through a
  rule on the imported probe group. The `AWS::EC2::SecurityGroupIngress` is owned by
  `Net-M4-Provider`. With enforcement off, AWS's guidance is that the target admits the load
  balancer's private addresses rather than its group.

## Consequences

**Easier.** Module 3's three templates stay byte-identical, and a test asserts it. Module 4 can be
deployed and destroyed without touching module 3's stacks.

**Harder — module 4 cannot exist alone.** `Net-M4-Provider` depends on `Net-M3-A`. Deploying
module 4 means module 3's A stack is up; destroying `Net-M3-A` first fails, because the provider
holds a reference to VPC A and a rule on its probe group. The teardown order is module 4 first.

**Harder — the provider's firewall is wider than it looks.** The probe rule admits A's whole
subnet, not only the NLB. That subnet holds the probe, its Instance Connect Endpoint and the NLB
nodes, so in practice nothing else is admitted. A host added to A's subnet later would be.

**What is given up.** With enforcement off, the NLB does not filter PrivateLink traffic at all;
who may connect is decided by the endpoint service's allowed principals. That is the right
control for an overlapping consumer, and experiment L5 in the module 4 plan measures the
alternative instead of arguing it.

**What holds it.** Tests assert that the NLB is internal and in A's subnet, that enforcement is
explicitly `off`, that the probe rule is by CIDR and lives in `Net-M4-Provider`, and that the
module 3 templates did not change.

> **Corrected during implementation, 2026-12-26.** "Byte-identical" does not hold for `Net-M3-A`.
> `Net-M4-Provider` reads VPC A's subnet, the probe's group and the probe instance as weak
> references, and a weak reference is an `Fn::GetStackOutput` that needs the producing stack to
> publish an Output. `Net-M3-A` therefore gains Outputs, and deploying module 4 updates it. Its
> Resources do not change. The guard asserts exactly that: `Net-M3-A`'s Resources are
> byte-identical and its Outputs only gain keys, and `Net-M3-BC` and `Net-M3-A-Routes` stay
> byte-identical. The decision itself is unchanged.
