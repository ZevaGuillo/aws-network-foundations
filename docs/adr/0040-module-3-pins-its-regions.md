# 0040 — Module 3 pins its regions; the account still comes from the CLI

**Status:** Accepted
**Date:** 2026-12-25

Narrows [ADR-0010](0010-resolve-the-deployment-environment-from-the-cli.md) for module 3 only.
Modules 1 and 2 keep resolving both values from the CLI, unchanged.

## Context

ADR-0010 resolves the environment from `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION` through
`resolveEnvironment`, and fails when either is missing. That fits a module that lives in one
region: the region is a property of the deployment, and the same source can deploy anywhere.

Module 3 lives in two regions, and which two is not a property of the deployment — it is the
experiment. A must be in a different region from B, and C in the same region as B
([ADR-0039](0039-the-third-vpc-sits-in-b-region.md)). The CLI supplies one region. There is no
reading of `CDK_DEFAULT_REGION` that yields two, and deriving the second from the first would
hide the one fact the module is built on.

The account is a different matter. It is still a property of the deployment, and the reason
ADR-0010 keeps it out of the source — an account id is reconnaissance material in a public
repository — applies unchanged.

## Decision

Module 3's regions are constants in `lib/config.ts`: `us-east-1` for A, `us-east-2` for B and C.

Its stacks take the account from `CDK_DEFAULT_ACCOUNT`, failing without it exactly as
`resolveEnvironment` does, and the region from those constants. `CDK_DEFAULT_REGION` is not read
for module 3.

`resolveEnvironment` itself does not change. Whatever helper module 3 uses sits beside it, and
modules 1 and 2 keep calling the function they call today.

## Consequences

**Easier.** The two regions are read in one place, next to the address plan, and a test can
assert their relationship — different for A↔B, equal for B↔C — without synthesizing anything.

**Harder — the profile's region is ignored.** A profile whose default region is `eu-west-1`
deploys modules 1 and 2 there and module 3 to `us-east-1` and `us-east-2`. That is correct and
surprising, and the README has to say it where the deploy command is.

**Harder — two bootstraps.** Each region a stack deploys into needs its own `cdk bootstrap`.
Module 3 cannot deploy into an account where only the CLI's default region has been
bootstrapped, and the failure names a missing bootstrap stack, not a region.

**What holds it.** Two assertions, written with the code: module 3's stacks synthesize into the
pinned regions whatever `CDK_DEFAULT_REGION` says, and `resolveEnvironment`'s existing tests keep
passing untouched — the proof that modules 1 and 2 were not moved.
