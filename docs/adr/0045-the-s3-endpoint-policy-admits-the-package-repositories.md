# 0045 — The S3 endpoint policy admits the package repositories

**Status:** Accepted, corrected 2026-12-26 — implemented, not yet deployed
**Date:** 2026-12-26

Revisits [ADR-0008](0008-s3-gateway-endpoint.md), which left the policy demonstration to module 4.

## Context

ADR-0008 put an S3 gateway endpoint in `Net-M1` and noted that an endpoint accepts a policy:
restrict it to one bucket and every other bucket returns `AccessDenied`. The demonstration is
the point. The trap is that it was described as if the instances used S3 for nothing else.

They do. Amazon Linux 2023's package repositories are S3 buckets, named
`al2023-repos-<region>-de612dc2`, and the gateway endpoint is the path to them. A policy that
admits only "the demo bucket" breaks `dnf install -y nodejs` on every new instance. That is the
same silent failure [ADR-0016](0016-ingress-only-while-egress-stays-open.md) describes: an
instance that never becomes healthy and an auto scaling group that keeps replacing it, with no
log line that names an endpoint policy.

`Net-M1` takes its region from the CLI, so the bucket name changes with the deployment.

## Decision

The S3 gateway endpoint gets a policy that allows two things:

1. The demonstration's bucket.
2. The Amazon Linux 2023 repository bucket: `s3:GetObject` and `s3:ListBucket` on both the bucket
   ARN and `<bucket>/*`.

The repository bucket name is built from the stack's region token, never written as a literal
region. Everything else is denied by omission, which is what produces the `AccessDenied` the
demonstration measures.

## Consequences

**Easier.** The demonstration does not break the module that hosts it. The policy states,
in the source, every bucket the instances depend on.

**Harder.** The policy now has to follow Amazon Linux. A change to how the distribution serves
its repositories breaks boot through this policy and nowhere else.

**Carried to the run.** `dnf` reaches the bucket through its dualstack S3 hostname. Whether that
resolves to IPv4 addresses that the gateway endpoint's prefix-list route catches, in a VPC with no
IPv6, is confirmed in the N2 run, not assumed here.

**What holds it.** Tests assert that the policy names the repository bucket built from the stack
region, and that it is not a literal region. The N2 run measures both halves: the repository
still installs, and a bucket outside the policy returns `AccessDenied`.

> **Corrected during implementation, 2026-12-26: there is no demonstration bucket.** Item 1 of the
> decision named "the demonstration's bucket", but no such bucket exists: `Net-M1` has none, the
> plan never defined one, and the instance role carries no S3 permission to read one. Rather than
> add a bucket, an IAM grant and a teardown step, the policy admits only the repository bucket.
> That is still a one-bucket policy, which is what [ADR-0008](0008-s3-gateway-endpoint.md)
> proposed demonstrating: N2 shows `dnf` still installs, and that any other bucket — a public one,
> read anonymously from an instance — returns `AccessDenied` through the endpoint. The policy is
> one statement: any principal, `s3:GetObject` and `s3:ListBucket`, on the bucket ARN and
> `<bucket>/*`.
