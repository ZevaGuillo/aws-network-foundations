# 0038 — No NAT Gateway in module 3

**Status:** Accepted
**Date:** 2026-12-25

A per-module value of the parameter [ADR-0006](0006-single-nat-gateway-by-default.md) exposes,
not a reversal of it. Module 1 keeps its one NAT Gateway.

## Context

ADR-0006 set one NAT Gateway as the default and made the count a typed property, because the
right number depends on what a deployment needs. Module 1 needs one: its tiers install Node at
boot ([ADR-0031](0031-one-runtime-node.md)), and installing needs the internet.

Module 3 needs to prove that an address in one VPC is reachable from another, and that one is
not. A TCP connect proves that. Nothing in it needs the internet:

- **The probe** is whatever answers a TCP port with what the AMI already ships. No package, no
  external repository ([ADR-0002](0002-self-contained-repository.md)), no download.
- **Access to the instances** is an EC2 Instance Connect Endpoint per VPC, which reaches an
  instance's network interface privately and needs no route to the internet — the reason module 1
  already uses it ([ADR-0030](0030-instance-connect-endpoint-keeps-the-client-ip-off.md)).

The source lab spends most of its cost on a NAT Gateway and its Elastic IP, and leaks the Elastic
IP in its cleanup ([`module3/lab-notes.md`](../../module3/lab-notes.md)).

## Decision

Module 3's VPCs have **no NAT Gateway and no public subnet**. Every subnet is isolated: the only
routes in it are the VPC's own range and the peering routes this module declares. With no public
subnet there is nothing for an internet gateway to serve, so there is none.

## Consequences

**Easier.** The lab's most expensive bug cannot happen: with no NAT there is no Elastic IP to
leak. The idle cost of the module is three `t3.micro`, their volumes and the flow log.

**Easier to read.** The route tables hold nothing but what the experiment is about. P1's
orphaned reply has no default route to escape through, so it dies at B's route table, which is
the mechanism the experiment names — the lab's version dies on the internet instead, behind its
NAT.

**Harder.** Nothing on these instances can be installed, updated or fetched. Session Manager does
not work either: its agent needs the SSM endpoints, and there is no path to them. The Instance
Connect Endpoint is the only way in.

**What it costs if it is wrong.** The probe depends on a TCP listener the AMI ships — `python3`
is expected on AL2023, and it has not been confirmed against the image this repository would
launch (plan §11, question 3). If it is absent, the probe needs a package, a package needs a path
out, and this record has to be re-argued — with an interface endpoint priced against a NAT, not
by quietly adding the NAT back.

**What holds it.** An assertion, written with the stacks: no `AWS::EC2::NatGateway`, no
`AWS::EC2::EIP` and no `AWS::EC2::InternetGateway` in any module 3 stack.
