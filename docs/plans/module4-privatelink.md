# Implementation Plan — Module 4: PrivateLink between VPCs that cannot be peered

**Status:** planned, nothing deployed. No code exists yet.
**Stack names:** `Net-M4-Provider`, `Net-M4` (Part 1); Part 2 changes `Net-M1` in place — see §4.
**Depends on:** module 3's `Net-M3-A` being deployed. The provider side of this module lives in
module 3's VPC A, on purpose (§3).

This module collects three debts other records left for it, and this plan is where they are paid
or explicitly re-deferred:

| Debt | Left by | Paid in |
|---|---|---|
| The deliberate `10.1.0.0/16` collision, and the proof that PrivateLink does not care | [ADR-0004](../adr/0004-intentional-cidr-overlap.md), `IPV4_ADDRESS_PLAN.module4.deliberatelyOverlappingConsumer` | **Part 1** |
| Interface endpoints for Systems Manager, so `Net-M1` egress can finally be narrowed | [ADR-0016](../adr/0016-ingress-only-while-egress-stays-open.md), `lib/module1-security-groups.ts` | **Part 2** |
| A policy on `Net-M1`'s S3 gateway endpoint, and the `AccessDenied` it produces | [ADR-0008](../adr/0008-s3-gateway-endpoint.md) | **Part 2** |

The two parts share one idea, which is why they share one module: **an interface endpoint is a
network interface in your subnet that answers for a service living somewhere else.** Part 1 points
it at a service this repository owns. Part 2 points it at AWS services. The mechanism is identical;
only the provider changes.

---

## 1. What this module is

Peering joins two address spaces into one routing domain. That is exactly why it fails when the
spaces overlap: a route table cannot hold two meanings for `10.1.0.42`. Module 3 proved peering
*limited* (not transitive, routes one-directional). This module proves it *impossible* for one
specific pair, and then connects that pair anyway.

PrivateLink does not join anything. The consumer gets an endpoint network interface addressed from
its **own** range, inside its **own** subnet. Traffic to that interface is carried to a Network
Load Balancer in the provider's VPC and re-originated from there. No route between the two ranges
ever exists, so there is nothing for the overlap to break.

The finding worth measuring is the consequence of that re-origination: **the provider never sees a
consumer address.** If it did, `10.1.0.42` from the consumer would be indistinguishable from
`10.1.0.42` in the provider's own subnet. §5 L3 measures what the provider actually sees.

---

## 2. Scope boundary

**In, Part 1.** One consumer VPC on the overlapping range, one internal NLB and one endpoint
service in VPC A, one interface endpoint, one client in the consumer, and the measurements in §5.

**In, Part 2.** Interface endpoints for Systems Manager in `Net-M1`; `allowAllOutbound` flipped to
`false` and real egress rules written; a policy on the existing S3 gateway endpoint.

**Out, and owned elsewhere:**

- **Changing module 3.** `Net-M3-A` is consumed, never edited. The provider lives in a separate
  stack that references VPC A (§4). If Part 1 needs a change inside `Net-M3-A`, that is a design
  failure to raise, not a patch to make.
- **Cross-region PrivateLink.** It exists, and it is a different lesson. Provider and consumer sit
  in the same region so the only variable is the overlap.
- **Private DNS names for the endpoint service.** They require proving ownership of a public
  domain. The consumer uses the endpoint's own regional DNS name.
- **Removing `Net-M1`'s NAT Gateway.** Narrowed egress might make it removable. Whether it does is
  a finding for the Part 2 run, recorded and not acted on here
  ([ADR-0006](../adr/0006-single-nat-gateway-by-default.md) stands).
- **Durable log retention.** Module 5.

---

## 3. The two VPCs, and why the provider is module 3's

| VPC | Range | Region | Owner stack | Role |
|---|---|---|---|---|
| A | `10.1.0.0/16` | `us-east-1` | `Net-M3-A` (module 3) | **provider** — its existing probe on port 8000 is the service |
| consumer | `10.1.0.0/16` | `us-east-1` | `Net-M4` | **consumer** — a client and the interface endpoint |

ADR-0004 states the finding as *"the same pair of VPCs where peering is impossible and PrivateLink
is unbothered."* That only holds if the PrivateLink provider **is** the VPC the consumer collides
with. A fresh provider VPC on a third range would make PrivateLink work across two ranges that do
not overlap, which proves nothing about overlap. So the provider is VPC A, and module 4 depends on
module 3 by construction.

The service is module 3's probe in A, unchanged: `python3 -m http.server 8000`
(`lib/module3-probes.ts`). It already logs every request's source address to the journal, which
is exactly the instrument L3 needs.

### Availability zones must line up, and nothing checks it by name

An interface endpoint can only be placed in a zone where the NLB has a node. Both VPCs use
`maxAzs: 1`, which picks the first zone the account reports in the region — so both land in the
same zone **in the same account**. The test (§8) asserts both subnets resolve to the same zone; the
run records the zone *ID*, because zone names are mapped per account and IDs are not.

---

## 4. The stack shape

| Stack | Region | Contains | Depends on |
|---|---|---|---|
| `Net-M4-Provider` | `us-east-1` | internal NLB in A's isolated subnet, its security group, target group → A's probe on 8000, `VpcEndpointService`, one ingress rule on A's probe group, by A's subnet CIDR | `Net-M3-A` |
| `Net-M4` | `us-east-1` | consumer VPC, interface endpoint to the service, endpoint security group, client instance, Instance Connect Endpoint | `Net-M4-Provider` |
| `Net-M1` | CLI region | Part 2 only: SSM interface endpoints, narrowed egress, S3 endpoint policy | — |

**Why the provider is not inside `Net-M3-A`.** Adding an NLB there edits a module that is code
complete and asserted, and couples module 3's teardown to module 4's. A separate stack keeps
module 3's templates byte-identical — which a test asserts, the same way module 3 asserted `Net-M2`
did not change.

**The one cross-stack write into A.** A's probe group admits port 8000 only from B and C. The NLB
re-originates traffic from its own address inside A, so the probe needs one more rule. It is
written **by CIDR — A's subnet, where the NLB's nodes live — on the imported probe group**, so the
`AWS::EC2::SecurityGroupIngress` is owned by `Net-M4-Provider` and `Net-M3-A` stays byte-identical.
That is not only convenient: with PrivateLink enforcement off (below), AWS's guidance is that the
target admits the load balancer's private addresses, not its group.

**The NLB's security group, and the overlap reaching the firewall** (resolved 2026-12-26, §11 Q1).
An NLB with a security group evaluates PrivateLink traffic against its inbound rules by default
(`enforceSecurityGroupInboundRulesOnPrivateLinkTraffic: on`), and it evaluates them against the
**consumer's private address**, not the endpoint's. Here that address is `10.1.0.x` — so the only
rule that admits the consumer is `10.1.0.0/16`, which admits every host in A as well. The rule
cannot tell the two apart; AWS's documentation names overlapping consumers as the reason to turn
the evaluation off. The NLB gets a group (it can only be added at creation) with enforcement
**off**, stated explicitly; L5 measures the alternative.

**Regions are pinned**, following [ADR-0040](../adr/0040-module-3-pins-its-regions.md): both
module 4 stacks take `MODULE_3_REGIONS.a`, by reference, so moving VPC A moves the provider and
the consumer with it.

**Cross-stack values** (VPC A, its subnet, the probe instance and group, the service name) travel
as weak references, as everywhere else in the repository
([ADR-0037](../adr/0037-three-stacks-and-weak-cross-region-references.md)). Same region here, so
none of ADR-0037's cross-region caveats apply.

**Part 2 edits `Net-M1` in place.** No new stack; the endpoints belong to the VPC whose egress they
make narrowable.

---

## 5. The experiments

Ordered so each measurement has one available explanation.

### Part 1

| | Name | What it measures | Kind |
|---|---|---|---|
| **L0** | Baseline | The consumer client reaches nothing outside its VPC; A's probe answers locally | measured |
| **L1** | Peering is impossible | A peering request between consumer and A goes straight to `failed` | **measured — the premise** |
| **L2** | PrivateLink works anyway | The client fetches A's probe through the endpoint's DNS name | **measured — the centrepiece** |
| **L3** | What the provider sees | The source address in A's probe log is an address in A, not the consumer's | measured |
| **L4** | One direction only | Nothing in A can initiate toward the consumer; A's route table has no entry for it, and cannot | asserted + measured |
| **L5** | The overlap at the firewall | With PrivateLink enforcement on, the only rule admitting the consumer also admits all of A | measured, optional |

**L1 is a CLI step, never a CDK resource.** A peering connection between overlapping ranges moves
immediately to `failed`; declared in a template it would fail the deploy and roll the stack back,
which teaches nothing. Run by hand, the evidence is the status and its message. Note what the
failed object leaves behind: it **cannot be deleted**, and stays visible to the requester for about
two hours. It costs nothing, and the §7 sweep must not mistake it for a leak.

**L2** uses the endpoint's regional DNS name (`vpce-…​.vpce-svc-….us-east-1.vpce.amazonaws.com`).
Prediction: the same body A's probe serves locally in L0.

**L3 is the finding.** The prediction: A's probe logs the NLB's private address in A's subnet,
never the client's. Client IP preservation does not apply to traffic arriving through PrivateLink;
a provider that needs the consumer's identity reads it from Proxy Protocol v2, which also carries
the endpoint ID. The write-up should place the two addresses side by side — client `10.1.0.x` in
the consumer, NLB `10.1.0.y` in A — and point out that they come from the same range and mean
different machines. Proxy Protocol is **not** enabled; `http.server` does not parse it.

**L5 — the overlap at the NLB's firewall (optional, cheap).** Flip
`enforceSecurityGroupInboundRulesOnPrivateLinkTraffic` to `on` with no inbound rule: L2 stops.
Add the only rule that admits the consumer, `10.1.0.0/16`: L2 works again — and the rule now
equally admits every host in A. The overlap that routing never sees reappears in the one place
the consumer's address is still evaluated. Measured by redeploying `Net-M4-Provider` with the
attribute changed, then reverting.

**L4** has a sharp form: from A's probe, `curl` the consumer client's address. That address is
inside A's own range, so it is delivered *locally inside A* — to some other host or to nobody.
That is the overlap made visible from the other side.

### Part 2

| | Name | What it measures | Kind |
|---|---|---|---|
| **N0** | Baseline | `Net-M1` as deployed today: sessions establish, targets healthy | measured |
| **N1** | Egress narrowed | With `allowAllOutbound: false` and explicit rules, instances still boot, register healthy and accept Session Manager | **measured** |
| **N2** | The endpoint policy | A policy naming one bucket returns `AccessDenied` for another — and must still admit the Amazon Linux repositories | **measured** |

**N1 is the egress the repository promised.** The rules have to name every destination the tiers
actually use: the SSM endpoints' security group on 443, the S3 prefix list on 443 (package
repositories, via the gateway endpoint), and the tier-to-balancer paths. Anything forgotten fails
the way ADR-0016 already described: a session that never establishes, or a `dnf install` that hangs
and an auto scaling group that loops. The existing assertion that watches for discarded egress
rules is narrowed, not deleted, exactly as ADR-0016's *When this is revisited* asks.

**N2 has a trap the record did not mention.** Amazon Linux 2023's package repositories are S3
buckets reached through the same gateway endpoint. A policy that allows only "the demo bucket"
breaks `dnf install -y nodejs` on every new instance, silently. The policy must allow the
repository buckets too; a test asserts it does.

**Corrected at implementation, 2026-12-26: no demo bucket.** None existed to name. The policy
admits the repository bucket and nothing else, so the bucket N2 reads for `AccessDenied` is any
other one — a public bucket read anonymously from an instance (correction on ADR-0045).

---

## 6. Cost

Priced on the day of the run, not trusted here. The shape:

- **Part 1:** one NLB (hourly + capacity units), one interface endpoint in one zone (hourly + per
  GB), one more `t3.micro` and its volume. The endpoint service itself has no charge. No NAT.
- **Part 2:** interface endpoints for `ssm` and `ssmmessages` — not `ec2messages` (§11 Q3) — in
  **two** zones, because `Net-M1` spans two
  (`MODULE_1_NETWORK.azCount`). Interface endpoints bill per endpoint per zone per hour, so Part 2
  adds a standing hourly cost to a module whose idle cost is already dominated by its NAT Gateway.

Neither part leaves an Elastic IP behind; neither creates one.

---

## 7. Teardown, in order

```
npx cdk destroy Net-M4 && npx cdk destroy Net-M4-Provider
```

Module 4 before module 3: `Net-M4-Provider` holds an ingress rule on A's probe group and a
reference to VPC A, so destroying `Net-M3-A` first fails. An endpoint service with an active
endpoint connection cannot be deleted either, which is why `Net-M4` goes first.

Part 2 is undone by reverting the `Net-M1` change and redeploying, or by destroying `Net-M1` as
today.

The sweep checks `us-east-1` for leftover endpoints, endpoint services and load balancers, and
expects to see the L1 `failed` peering for up to two hours.

---

## 8. The assertions, and what each one catches

| Assertion | Catches |
|---|---|
| The consumer VPC's synthesized `CidrBlock` equals VPC A's | The collision being "fixed" at the construct, where the existing config-level guard (`test/module1-base-network.test.ts`) cannot see it |
| No `AWS::EC2::VPCPeeringConnection` in any module 4 stack | L1 creeping into a template and failing every deploy |
| No route in the consumer at all; no route in `Net-M4-Provider` | Someone trying to route around the overlap |
| The interface endpoint's service name is the provider's service, not a literal | A hard-coded `com.amazonaws.vpce…` string that silently points elsewhere |
| NLB is internal, in A's isolated subnet, listener and target on `MODULE_3_PROBE.port` | A public NLB, or a port drifting from the probe's |
| Both module 4 subnets and A's subnet resolve to the same zone | An endpoint placed where the NLB has no node |
| `Net-M3-A`'s Resources byte-identical before and after, and its Outputs only gain keys; `Net-M3-BC` and `Net-M3-A-Routes` byte-identical | Module 4 editing module 3. `Net-M3-A` cannot stay byte-identical: every weak reference into it adds an Output (corrected 2026-12-26, see the note on ADR-0041) |
| No NAT, EIP or IGW in module 4 stacks; no Lambda | The lab's cost and leak, again |
| Part 2: no group in `Net-M1` has `allowAllOutbound`; each egress rule names a group, the S3 prefix list or a port | ADR-0016's open egress returning |
| Part 2: the S3 endpoint policy allows the Amazon Linux repository buckets | N2's trap |
| NLB has a security group with PrivateLink enforcement explicitly `off`; the probe rule is by A's subnet CIDR and lives in `Net-M4-Provider` | The default silently re-applying the consumer's overlapping address at the firewall |
| Part 2: SSM endpoints have private DNS enabled | Endpoints that exist and are never resolved |
| Part 2: endpoints for `ssm` and `ssmmessages` exist, and none for `ec2messages` | An hourly line the current agent does not use |
| Part 2: the repository bucket name in the policy is built from the stack region, not a literal | A policy that works in `us-east-1` and breaks boot in any other region |

---

## 9. Verification — code complete, runs not started

Same discipline as module 3: every task strict RED → GREEN, absence assertions anchored by an
existence assertion, mutation checks on the guards. Real-app synthesis via `bin/app.ts`
(`test/app.test.ts`) extended to the two new stacks. **No deploy** is part of the code work; the
§5 runs are a separate, user-run step, as module 3's are.

**Status, 2026-12-26.** Part 1 merged (PRs #23–#25). Part 2 code complete on
`feat/module4-part2`: the §8 Part 2 assertions live in `test/module1-endpoints.test.ts` and
`test/module1-security-groups.test.ts`, each checked by mutation. The S3 prefix list is looked up
at synthesis, so the module 1 and 2 test helpers now pin a placeholder environment (note on
ADR-0044). The N0–N2 runs are the user's.

---

## 10. The records this module owes

All five written 2026-12-26.

| ADR | Decision |
|---|---|
| [0041](../adr/0041-the-privatelink-provider-is-module-3s-vpc-a.md) | The provider lives in module 3's VPC A, in its own stack; module 3 is never edited |
| [0042](../adr/0042-the-impossible-peering-is-measured-by-hand.md) | The impossible peering is a CLI measurement, never a template resource |
| [0043](../adr/0043-module-4-pins-its-region-to-vpc-a.md) | Module 4 pins its region to VPC A's, by reference |
| [0044](../adr/0044-net-m1-egress-is-narrowed.md) | `Net-M1` egress is narrowed — revisits ADR-0016 |
| [0045](../adr/0045-the-s3-endpoint-policy-admits-the-package-repositories.md) | The S3 endpoint policy admits the package repositories — revisits ADR-0008 |

---

## 11. Open questions, carried not buried

1. ~~**Does an NLB security group change what the target sees?**~~ **Resolved 2026-12-26.** No:
   the target sees the NLB nodes' private addresses either way. What changes is what the *NLB*
   evaluates: with enforcement on (the default), its inbound rules are checked against the
   consumer's private address — `10.1.0.x`, indistinguishable by rule from A's own hosts. Decision
   in §4 (enforcement off, target rule by A's subnet CIDR); the alternative becomes L5.
   Source: [NLB security groups](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-security-groups.html).
2. ~~**Acceptance required or not?**~~ **Decided at implementation, 2026-12-26:** not required,
   the deploying account as the only allowed principal, held in `MODULE_4_ENDPOINT_SERVICE`. Same account, so `acceptanceRequired: false` with the account as
   the only allowed principal is the simple default. Requiring acceptance would add a visible
   manual step that teaches the provider's control — at the cost of a deploy that is not complete
   until someone accepts.
3. ~~**Is `ec2messages` still required?**~~ **Resolved 2026-12-26.** No, for SSM Agent 3.3.40.0
   and later: the agent uses `ssmmessages` whenever it is available, and in Regions launched from
   2024 `ec2messages` does not exist. Part 2 creates `ssm` and `ssmmessages` only, and a test
   asserts no `ec2messages` endpoint. Carried into the run: N0 records the agent version on the
   AMI, because an agent older than 3.3.40.0 would still need it.
   Source: [ec2messages, ssmmessages and other API operations](https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-setting-up-messageAPIs.html),
   [VPC endpoints for Systems Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html).
4. ~~**Which bucket names?**~~ **Resolved 2026-12-26, one part carried.** The repositories live in
   `al2023-repos-<region>-de612dc2`; the N2 policy allows `s3:GetObject` and `s3:ListBucket` on both
   the bucket ARN and `<bucket>/*`. `Net-M1` follows the CLI region, so the name is built from the
   stack's region token, never a literal `us-east-1` — and a test asserts that. **Still carried:**
   `dnf` reaches the bucket through its *dualstack* hostname; whether that resolves to IPv4
   addresses the gateway endpoint's prefix-list route catches, on an IPv4-only VPC, is confirmed
   in the N2 run, not assumed.
   Source: [AL2023 kernel live patching](https://docs.aws.amazon.com/linux/al2023/ug/live-patching.html),
   [MGN network requirements](https://docs.aws.amazon.com/mgn/latest/ug/preparing-environments.html).
5. **Does N1 make `Net-M1`'s NAT removable?** Recorded as a finding; acting on it is a separate
   decision against ADR-0006.
6. **Probe reuse.** The consumer's client needs an instance and an Instance Connect Endpoint —
   `Module3Probe` minus the server. Generalising it is cleaner; copying it keeps module 3
   untouched. **Decided at implementation, 2026-12-26:** a separate module 4 construct
   (`Module4Client`); `Module3Probe` is not edited, so the module 3 guard cannot be tripped by it.
