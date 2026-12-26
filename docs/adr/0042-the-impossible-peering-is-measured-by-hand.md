# 0042 — The impossible peering is measured by hand, never declared

**Status:** Accepted
**Date:** 2026-12-26

## Context

Module 4's premise is that the consumer VPC and module 3's VPC A cannot be peered, because both
use `10.1.0.0/16` ([ADR-0004](0004-intentional-cidr-overlap.md)). ADR-0004 says the overlap
"cannot be described; it has to be deployed and observed failing". This record decides how that
failure is produced.

A peering request between VPCs whose IPv4 ranges overlap goes straight to `failed`. Two details
of that state matter:

- A failed peering connection cannot be accepted, rejected or deleted. It stays visible to the
  requester for about two hours and then disappears on its own.
- In a template, the failure is a resource that cannot be created, so the stack fails and
  CloudFormation rolls it back.

## Decision

The failed peering is a manual step in the experiment runbook, run with the AWS CLI against the
two deployed VPCs. It is never an `AWS::EC2::VPCPeeringConnection` in any module 4 stack.

The evidence is the connection's status and status message as AWS reports them.

## Consequences

**Easier.** Every module 4 deploy succeeds. The failure appears once, where it is being looked at,
and not inside a rollback whose events hide it among other resources.

**Harder.** The premise of the module is not in the code. Someone reading only the templates sees
PrivateLink working and has to go to the runbook and the evidence to see what it replaced.

**Watch for.** The failed connection outlives the experiment by up to two hours and cannot be
removed. The teardown sweep must expect it, and must not treat it as a leak. It costs nothing.

**What holds it.** A test asserts that no module 4 stack contains a peering connection, so the
measurement cannot drift into a template and break every deploy.
