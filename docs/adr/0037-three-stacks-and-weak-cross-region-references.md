# 0037 — Module 3 is three stacks, joined by weak cross-region references

**Status:** Accepted
**Date:** 2026-12-25

Collects the record [ADR-0014](0014-one-stack-per-module.md) deferred to module 3 by name, in
its *"What it does not decide"*.

## Context

Module 3 peers three VPCs: A in `us-east-1`, B and C in `us-east-2`
([ADR-0039](0039-the-third-vpc-sits-in-b-region.md)). A CloudFormation stack is scoped to one
region, so the module is at least two stacks before any design argument.

The third stack comes from a cycle. The peering connection A↔B is requested from B's side, so
B's stack needs A's VPC id; A's route toward B needs the peering connection's id. Inside one
region that is the reference cycle ADR-0014 already hit between module 1's layers. Across two
regions it is the same cycle with a harder seam.

The plan ([`module3-vpc-peering.md`](../plans/module3-vpc-peering.md) §4, as first written)
assumed that seam was expensive. It said `Fn::GetStackOutput` — what this repository's
`@aws-cdk/core:defaultCrossStackReferences: "weak"` produces — was same-region only, and that
crossing a region therefore meant choosing between `crossRegionReferences: true`, which deploys
a Lambda-backed custom resource into a module that declares no compute, and passing the value by
CDK context in two manual passes.

**That premise was checked rather than carried, and it is false for this repository.** A scratch
app on `aws-cdk-lib` 2.269.0 — the version `package-lock.json` resolves — put a VPC in a
`us-east-1` stack and referenced it from a `us-east-2` stack, under both reference modes:

```
weak (this repository)   consumer   { "Fn::GetStackOutput": { "StackName": "A",
                                        "Region": "us-east-1", "OutputName": "PublishOutputRefVpc..." } }
                         extra resources   none, in either stack

strong (the CDK default) producer   Custom::CrossRegionExportWriter + AWS::Lambda::Function + AWS::IAM::Role
                         consumer   Custom::CrossRegionExportReader + AWS::Lambda::Function + AWS::IAM::Role
```

`crossRegionReferences: true` changed neither output. The Lambda the plan attributed to crossing
a region is the cost of the `strong` mode, which this repository does not use.

CloudFormation documents `Fn::GetStackOutput` with an optional `Region` argument and a
cross-region example
([reference](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/intrinsic-function-reference-getstackoutput.html));
cross-region and cross-account support was announced in May 2026
([what's new](https://aws.amazon.com/about-aws/whats-new/2026/05/aws-cloudformation-cdk-stack/)).

## Decision

Three stacks, deployed in this order and destroyed in the reverse:

| Stack | Region | Holds | Reads across the seam |
|---|---|---|---|
| `Net-M3-A` | `us-east-1` | VPC A and its probe | — |
| `Net-M3-BC` | `us-east-2` | VPCs B and C, peering A↔B (requester) and B↔C, the routes in B and C, their probes, B's flow log | A's VPC id — cross-region |
| `Net-M3-A-Routes` | `us-east-1` | A's route toward `10.2.0.0/16` | the A↔B peering id — cross-region |

Keep `defaultCrossStackReferences: "weak"`. **Do not set `crossRegionReferences`** — it is
inert under `weak`, and setting it would read as though the module depended on it.

The names extend ADR-0014's `Net-M<module>` with a suffix, because one module is now more than
one stack. The suffix names what is region-bound, not a layer. Like every stack name here, these
are permanent from the first deploy ([ADR-0011](0011-name-stacks-by-module-before-the-first-deploy.md)),
and nothing has been deployed.

## Consequences

**Easier.** One `cdk deploy` of the three stacks, in order, with no hand-carried value and no
compute. The module stays what §6 of the plan argues it should be: networking and three probes.

**Harder — the value is read once.** CloudFormation resolves `Fn::GetStackOutput` when the
consuming stack is created or updated, and does not track it afterwards. If `Net-M3-BC` replaces
the A↔B peering connection, `Net-M3-A-Routes` keeps pointing at the old one — a route in
`blackhole` state — until it is deployed again. A change to `Net-M3-BC` that touches the peering
is only complete when `Net-M3-A-Routes` has been redeployed after it.

**Harder — nothing protects the producer.** The same price ADR-0014 recorded for `weak`, now
across a region: CloudFormation will delete `Net-M3-A` while `Net-M3-BC` still peers with its
VPC. The teardown order in §7 of the plan is the only thing holding it, and it is documented,
not enforced.

**What it costs if it is wrong.** The mechanism has been observed in synthesized output and in
documentation, not in a deployment. The first deploy verifies it before anything is built on top
of it. If CloudFormation refuses the reference, the two options the plan first wrote out — the
`strong` mode's Lambda for this module only, or a context handoff — come back, and this record is
superseded rather than amended.

**A second Lambda, found while building the VPCs.** `cdk.json` enables
`@aws-cdk/aws-ec2:restrictDefaultSecurityGroup`, which backs every VPC with a Lambda-based custom
resource that strips the default security group's rules — three functions for three VPCs. Module
3's VPCs set `restrictDefaultSecurityGroup: false`. What that gives up: each default group keeps
its stock rules (inbound from itself, outbound anywhere). Nothing in module 3 is attached to one,
and every probe and endpoint gets its own group; a resource added later without an explicit group
would land in it. `test/module3-vpcs.test.ts` synthesizes with the flag on, because `jest` does
not read `cdk.json` and would otherwise pass for a reason that does not hold under the CLI.

**What holds it.** An assertion, written with the stacks: every module 3 cross-stack reference
synthesizes as `Fn::GetStackOutput` with a `Region`, and no module 3 stack contains an
`AWS::Lambda::Function`. Flipping the flag to `strong` would add three functions without a
single other test noticing; that assertion is what notices.
