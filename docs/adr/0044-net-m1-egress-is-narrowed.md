# 0044 — `Net-M1` egress is narrowed, through Systems Manager endpoints

**Status:** Accepted — implemented 2026-12-26, not yet deployed
**Date:** 2026-12-26

Revisits [ADR-0016](0016-ingress-only-while-egress-stays-open.md), which deferred this decision to
module 4 by name.

## Context

ADR-0016 kept every module 1 security group at `allowAllOutbound: true`, for two reasons. Closing
egress without a path to Systems Manager makes Session Manager sessions fail without any error,
and package installs during boot hang, which sends the auto scaling group into a loop. And with
`allowAllOutbound` true, `addEgressRule` is silently discarded, so a narrowed rule cannot even be
written while the default stands. ADR-0016 named the condition for revisiting: interface endpoints
for Systems Manager.

Two facts about those endpoints were settled while planning module 4:

- SSM Agent 3.3.40.0 and later uses `ssmmessages` whenever it is available, instead of
  `ec2messages`. Session Manager needs `ssm` and `ssmmessages`.
- Amazon Linux 2023's package repositories are S3 buckets, which `Net-M1` already reaches through
  its gateway endpoint ([ADR-0008](0008-s3-gateway-endpoint.md)).

## Decision

`Net-M1` gets interface endpoints for `ssm` and `ssmmessages`, with private DNS enabled, in both
of its zones. It gets none for `ec2messages`.

Every module 1 security group sets `allowAllOutbound: false`, and egress is written out per tier:
to the endpoints' security group on 443, to the S3 prefix list on 443, and along the existing
tier-to-balancer and balancer-to-tier paths, by group reference as
[ADR-0015](0015-reference-security-groups-by-identity.md) requires.

ADR-0016's assertion that watches for discarded egress rules is narrowed, not deleted, as
ADR-0016 asked.

## Consequences

**Easier.** Each egress rule now does what it says. Review can read the module's outbound policy
from the source, which ADR-0016 said it could not.

**Harder — a missing rule fails silently.** That is ADR-0016's warning, and it stands: a forgotten
destination is a session that never opens or a boot that never finishes, with no message naming
a security group. The module 4 plan's N1 run measures that instances still boot, become healthy
and accept sessions.

**The cost.** Two interface endpoints in two zones is four endpoint-hours per hour: about
$0.04/hour, or $29/month, plus data processed, at the date of this record. It is added to a
module whose idle cost is already led by its NAT Gateway.

**Not decided here.** Narrowed egress might make the NAT Gateway unnecessary. Whether it does is a
finding of the N1 run. Acting on it is a separate decision against
[ADR-0006](0006-single-nat-gateway-by-default.md).

**Watch for.** An AMI whose agent is older than 3.3.40.0 would still need `ec2messages`. The N0
run records the agent version.

> **Implementation note, 2026-12-26.** The S3 prefix list has no CloudFormation intrinsic, so
> `Net-M1` looks it up at synthesis (`ec2.PrefixList.fromLookup`, by the name
> `com.amazonaws.<region>.s3`). A lookup needs a concrete region, which the CLI gives `Net-M1`
> ([ADR-0010](0010-resolve-the-deployment-environment-from-the-cli.md)) but the module 1 and 2 test
> helpers did not: they now synthesize in a fixed placeholder environment, as their own comment
> said they would the day an assertion needed one. The cached value lands in `cdk.context.json`,
> which stays ignored. The endpoints' security group is a sixth group in the trust chain.
>
> **A closed default needs an inline rule.** Every egress rule here names a group or a prefix
> list, so the CDK emits each as a standalone resource and drops its own "disallow all"
> placeholder from the group. A group with no inline egress is one CloudFormation gives the
> default allow-all on create (not on update): the template would have been narrowed when
> updating the deployed stack and open on every fresh deploy. Each module 1 group keeps one
> inline rule that matches nothing, and a test asserts that inline egress is present and closed.
> Found by independent verification before any deploy.
