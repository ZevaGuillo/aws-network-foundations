# Evidence — Module 3: VPC peering across three VPCs

**State:** complete. All experiments measured, infrastructure destroyed and verified empty in both regions. Filled by running [`experiment-runbook.md`](experiment-runbook.md) in
order; each section names the runbook step it records.

**The rule that makes this worth keeping:** an empty cell is information. A cell filled with what
*should* have happened is not. If something was not measured, it says `not measured` and why.

| Field | Value |
|---|---|
| Run date | 2026-12-29 |
| Regions | `us-east-1` (A), `us-east-2` (B, C) |
| Account (last 4) | `0731` (identity `user/zevadmin`) |
| Machine | macOS arm64, `zsh`, Node v24.24.0, aws-cli v2 |
| CDK version | `2.1141.0 (build c07d251)` |
| `npm test` before deploying | 229 passed, 229 total |
| `npx tsc --noEmit` | clean |
| Stack deploy times | not recorded |

---

## 1. The infrastructure, as it landed (runbook §2)

| | Instance | Private IP | Private DNS name |
|---|---|---|---|
| A | `i-00f32e0178b5a7f13` | `10.1.0.227` | `ip-10-1-0-227.ec2.internal` |
| B | `i-0fd0dd94ab25b25fc` | `10.2.0.13` | `ip-10-2-0-13.us-east-2.compute.internal` |
| C | `i-0c6df564cf437ecf7` | `10.3.0.253` | `ip-10-3-0-253.us-east-2.compute.internal` |

Flow log group on VPC B: `Net-M3-BC-FlowLogBLogGroup93B0CE53-7xED3oDyfovb`.

---

## 2. First-deploy checks (runbook §3)

### Q1 — weak references across regions: **resolved in practice**

`Net-M3-BC` (`us-east-2`) read VPC A's id from `Net-M3-A` (`us-east-1`), and `Net-M3-A-Routes`
read the A↔B peering id back from `Net-M3-BC`. The deploy of all three completed.

### Q2 — cross-region peering auto-accepts: **yes, measured**

| Name | Id | Status | Requester | Accepter |
|---|---|---|---|---|
| `net-m3-pcx-ab` | `pcx-0bf351f647f0f9097` | `active` | `10.2.0.0/16` `us-east-2` | `10.1.0.0/16` `us-east-1` |
| `net-m3-pcx-bc` | `pcx-0ce5773762a531605` | `active` | `10.2.0.0/16` `us-east-2` | `10.3.0.0/16` `us-east-2` |

The `Name` tag filter returned nothing in `us-east-1`: the tags live on the requester's side only.

### Peering routes, as declared (runbook 3.4)

| Region | Destination | Target | State |
|---|---|---|---|
| `us-east-1` (A) | `10.2.0.0/16` | `pcx-0bf351f647f0f9097` | `active` |
| `us-east-2` (B, C) | `10.2.0.0/16` | `pcx-0ce5773762a531605` | `active` |
| `us-east-2` (B, C) | `10.1.0.0/16` | `pcx-0bf351f647f0f9097` | `active` |
| `us-east-2` (B, C) | `10.3.0.0/16` | `pcx-0ce5773762a531605` | `active` |

No `10.3.0.0/16` in A and no `10.1.0.0/16` toward C's side: the absence P2 measures.

### Q3 — the probe listens with nothing installed: **yes, measured**

| Probe | `systemctl is-active module3-probe` | `command -v python3` | `curl 127.0.0.1:8000` |
|---|---|---|---|
| A | `active` | `/usr/bin/python3` | `200` |
| B | `active` | `/usr/bin/python3` | `200` |
| C | `active` | `/usr/bin/python3` | `200` |

AL2023 ships `python3`; the no-NAT position (ADR-0038) holds. Reported by the operator as a
summary, not pasted raw.

---

## 3. E0 — Baseline (runbook §4)

From probe A (`10.1.0.227`), raw:

```
$ curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://10.3.0.253:8000/   # A → C
000 5.002504s
exit 28
$ curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://10.2.0.13:8000/    # A → B
200 0.028700s
exit 0
```

| Pair | Result | What it says |
|---|---|---|
| A → C | `000`, timeout at 5.0 s (curl exit 28) | No peering, no route: the unpeered gap |
| A → B | `200` in 28.7 ms | Cross-region peering with both routes works; 28.7 ms is the `us-east-1` ↔ `us-east-2` round trip plus the HTTP exchange |

---

## 4. P1 — The route in two steps (runbook §5)

### 5.1 — B's route back to A removed

`lib/config.ts` → `declareReturnRoute: false` (uncommitted). `npm test`: **5 failed**, 224 passed —
not the 1 the runbook first predicted. All five record the same missing route:
`config.test.ts` "defaults to true", and four `module3-routes.test.ts` counts of the default's
routes (4 → 3, `Net-M3-BC` 3 → 2). The remaining three synthesized routes were the expected ones.
`npx cdk deploy Net-M3-BC`, then:

| Region | Destination | Target | State |
|---|---|---|---|
| `us-east-2` (B, C) | `10.2.0.0/16` | `pcx-0ce5773762a531605` | `active` |
| `us-east-2` (B, C) | `10.3.0.0/16` | `pcx-0ce5773762a531605` | `active` |
| `us-east-1` (A) | `10.2.0.0/16` | `pcx-0bf351f647f0f9097` | `active` |

`10.1.0.0/16 → pcx-ab` is gone from `us-east-2`; A's route to B is untouched.

### 5.2 — The half-open request

From probe A, starting **02:34:35 UTC**:

```
000 5.002513s
000 5.002509s
000 5.002510s
000 5.020594s
```

Four lines pasted (the fifth and the closing timestamp were not captured). Every one a 5 s timeout
— from the client, identical to E0's A → C.

### 5.3 — E3: B's flow log

Queried before the restore deploy finished (02:40:50 UTC), so at most ~6 minutes after the P1 attempts. Account id redacted to its last 4 (ADR-0010); every other field raw.
Start/end converted to UTC alongside.

**Request, A → B:8000:**

```
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 33428 8000 6 5 346 1798597279 1798597280 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:21:19 — E0
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 41610 8000 6 3 180 1798598098 1798598105 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:34:58 — P1
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 49152 8000 6 3 180 1798598098 1798598105 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:34:58 — P1
```

**Reply, B:8000 → A:**

```
5 …0731 eni-0c255f96b30e0fceb 10.2.0.13 10.1.0.227 8000 33428 6 5 720 1798597279 1798597280 ACCEPT OK 10.2.0.13 10.1.0.227 egress    # 02:21:19 — E0
```

| Flow | When | Ingress | Egress |
|---|---|---|---|
| E0, port 33428 (route back present) | 02:21:19 | 5 packets, 346 B, `ACCEPT` | **5 packets, 720 B, `ACCEPT`** |
| P1, port 41610 (no route back) | 02:34:58–02:35:05 | 3 packets, 180 B, `ACCEPT` | **no record** |
| P1, port 49152 (no route back) | 02:34:58–02:35:05 | 3 packets, 180 B, `ACCEPT` | **no record** |

**What it says.** The request arrived and B's security group admitted it — `ACCEPT`, `ingress`,
on B's interface. That alone separates P1 from E0's A → C, which never reached any VPC this log
watches.

Each P1 flow is 3 packets of 60 bytes: one SYN and its two retransmissions inside curl's 5 s.
The client retransmitted because no SYN-ACK came back.

**Open question 4: answered as an absence, with a control.** No egress record exists for either
P1 flow. The reply never reached the flow log's capture point, so P1's evidence on B's side is
the absence, not a dropped packet. It is a controlled absence: thirteen minutes earlier the same
interface logged E0's reply (`egress`, 5 packets) when the route existed. The instrument does see
B's replies; in P1 there was none to see. Where exactly the SYN-ACK died — before the interface,
or at it without a record — the flow log cannot say, and this record does not claim it.

**Not all P1 attempts appear.** Four (likely five) curls ran from 02:34:35; the log holds two flows,
both in the 02:34:58 window. The earlier attempts were not found in this query, which ran only
minutes after them — likely before their records were delivered. Recorded as observed, not
filled in; a later re-query is recorded below if one was made.

### 5.4 — The route restored

`git checkout lib/config.ts`, `npx cdk deploy Net-M3-BC`, finished **02:40:50 UTC**:

| Region | Destination | Target | State |
|---|---|---|---|
| `us-east-2` (B, C) | `10.2.0.0/16` | `pcx-0ce5773762a531605` | `active` |
| `us-east-2` (B, C) | `10.1.0.0/16` | `pcx-0bf351f647f0f9097` | `active` |
| `us-east-2` (B, C) | `10.3.0.0/16` | `pcx-0ce5773762a531605` | `active` |

From probe A at **02:41:05 UTC**:

```
200 0.024323s
```

Two routes: connected, 15 s after the deploy finished (the first attempt made, not a measured
convergence time). `npm test` result after the revert: not pasted.

### 5.3 (re-query) — the missing P1 attempts arrived

Request query re-run after 02:41 UTC. Three more flows, after the two already recorded:

```
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 60116 8000 6 3 180 1798598134 1798598153 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:35:34
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 58144 8000 6 3 180 1798598134 1798598153 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:35:34
5 …0731 eni-0c255f96b30e0fceb 10.1.0.227 10.2.0.13 41614 8000 6 3 180 1798598134 1798598153 ACCEPT OK 10.1.0.227 10.2.0.13 ingress   # 02:35:34
```

Five P1 flows in all, one per curl attempt — so the fifth attempt ran, though its output line was
not pasted. Every one is 3 packets / 180 B, `ACCEPT`, `ingress`. The first query simply ran before
these records were delivered: **read a flow log at least 10 minutes after the traffic**, as the
runbook says, not 5.

---

## 5. P2 — Non-transitivity (runbook §6)

Raw, one probe per block:

```
[A] 10.2.0.13 200 0.026900s
[A] 10.3.0.253 000 5.002420s
[B] 10.1.0.227 200 0.031063s
[B] 10.3.0.253 200 0.001593s
[C] 10.1.0.227 000 5.002805s
[C] 10.2.0.13 200 0.001328s
```

| From → to | A | B | C |
|---|---|---|---|
| **A** | — | `200` (26.9 ms) | `000` (timeout) |
| **B** | `200` (31.1 ms) | — | `200` (1.6 ms) |
| **C** | `000` (timeout) | `200` (1.3 ms) | — |

Exactly the expected matrix. B is peered with both and is not a transit: A → C and C → A both
time out, and the only thing missing between them is a route — C's and A's security groups admit
each other's range (asserted by `test/module3-probes.test.ts`, A1).

The latencies are a by-product worth keeping: about 1.5 ms across the same-region B ↔ C peering,
about 27–31 ms across the `us-east-1` ↔ `us-east-2` one.

### 5.3 (final reply query) — no P1 reply, ever

Reply query (B:8000 → A) re-run after 02:43 UTC, more than 10 minutes after the P1 attempts:

```
5 …0731 eni-0c255f96b30e0fceb 10.2.0.13 10.1.0.227 8000 33428 6 5 720 1798597279 1798597280 ACCEPT OK 10.2.0.13 10.1.0.227 egress   # 02:21:19 — E0
5 …0731 eni-0c255f96b30e0fceb 10.2.0.13 10.1.0.227 8000 56480 6 5 720 1798598504 1798598505 ACCEPT OK 10.2.0.13 10.1.0.227 egress   # 02:41:44 — P1 step 2
5 …0731 eni-0c255f96b30e0fceb 10.2.0.13 10.1.0.227 8000 43502 6 5 720 1798598582 1798598600 ACCEPT OK 10.2.0.13 10.1.0.227 egress   # 02:43:02 — P2, A → B
```

Three replies, all from connections that succeeded. **None for any of the five P1 ports** (41610,
49152, 60116, 58144, 41614). With the records complete, the absence holds for every P1 attempt.

The flow-log `start` fields run 20–40 s behind the probe's own `date` (P1: curls from 02:34:35,
first flow 02:34:58; restore: curl at 02:41:05, flow 02:41:44). They are aggregation-window
bounds, not packet times, and are recorded as such.

---

## 6. A2 — Private DNS across the peering (runbook 7.1)

`describe-vpc-peering-connections` for `net-m3-pcx-ab`, both sides:

```json
{ "AllowDnsResolutionFromRemoteVpc": false, "AllowEgressFromLocalClassicLinkToRemoteVpc": false,
  "AllowEgressFromLocalVpcToRemoteClassicLink": false, "AllowMultipathResilience": false }
```

From probe A:

```
$ getent hosts ip-10-2-0-13.us-east-2.compute.internal; echo "exit $?"
exit 2
```

**Confirmed.** B's private hostname does not resolve from A — the address works (P2), the name
does not. DNS resolution across the peering is off on both sides by default.

---

## 7. A3 — The MTU across the peering (runbook 7.2)

> **The plan's expectation was wrong.** Plan §5 expected *"1500, not the 9001 an intra-VPC path
> allows"* across the inter-region peering. Measured: **8500**.

A first pass (raw, not repeated here) had two operator-procedure defects, both the runbook's: the
interface query printed the loopback (`mtu 65536`), and the same-region control pinged C from C
itself. It did show 1501 bytes crossing A → B, which is what prompted the measurement below.

From probe A to B (inter-region, `us-east-1` → `us-east-2`), DF set:

```
2: ens5
mtu 9001
== payload 1473 (1501 bytes)   2 transmitted, 2 received, 0% loss   rtt avg 13.781 ms
== payload 4973 (5001 bytes)   2 transmitted, 2 received, 0% loss   rtt avg 11.513 ms
== payload 8473 (8501 bytes)   ping: local error: message too long, mtu=8500   100% loss
== payload 8973 (9001 bytes)   ping: local error: message too long, mtu=8500   100% loss
== payload 8974 (9002 bytes)   ping: local error: message too long, mtu=8500   100% loss
```

From probe B to C (same-region peering, `us-east-2`), DF set:

```
== payload 1472 (1500 bytes)   2 transmitted, 2 received, 0% loss   rtt avg 0.171 ms
== payload 8973 (9001 bytes)   2 transmitted, 2 received, 0% loss   rtt avg 0.185 ms
== payload 8974 (9002 bytes)   ping: local error: message too long, mtu=9001   100% loss
```

| Path | Interface MTU | Largest packet that crossed | Ceiling |
|---|---|---|---|
| A → B, inter-region peering | 9001 | 5001 B | **8500** — learned by path MTU discovery |
| B → C, same-region peering | 9001 | 9001 B | **9001** — the interface's own |

**How the 8500 was learned.** A's interface is 9001, so an 8501-byte packet with DF set leaves the
kernel. The first one came back as "fragmentation needed" from the path; the kernel cached a path
MTU of 8500 for B, and every later attempt to B above that failed locally with `mtu=8500`. The
number is the path's, reported back to the sender — not a guess from a pass/fail boundary.

**The control holds.** 9002 bytes fails locally on both paths at the interface's 9001, so `-M do`
was forbidding fragmentation throughout.

What this is not: a statement about every inter-region peering. It is this pair of regions, on this
date. The plan's 1500 is corrected in `docs/plans/module3-vpc-peering.md`.

---

## 8. Teardown and sweep (runbook §8)

```
npx cdk destroy Net-M3-A-Routes && npx cdk destroy Net-M3-BC && npx cdk destroy Net-M3-A
```

Finished **02:52:49 UTC**. The CLI (2.1141.0) adds every depending stack to a destroy on its own:

| Command | Stacks the CLI included |
|---|---|
| `destroy Net-M3-A-Routes` | `Net-M3-A-Routes` |
| `destroy Net-M3-BC` | `Net-M3-BC`, `Net-M3-A-Routes` |
| `destroy Net-M3-A` | `Net-M3-A`, `Net-M3-BC`, `Net-M3-A-Routes`, **`Net-M4-Provider`, `Net-M4`** |

Already-deleted and never-deployed stacks report `destroyed` as a no-op. The consequence worth
keeping: **`cdk destroy Net-M3-A` alone tears down module 4 too**, because module 4 depends on it.
Harmless here — module 4 was not deployed — and a trap on a day it is.

Every synth printed `aws-cdk-lib.Stack#addDependency is deprecated. Use addStackDependency
instead` (from `bin/app.ts`). Not acted on during the run.

Sweep, unfiltered, both regions — every list empty:

| | `us-east-1` | `us-east-2` |
|---|---|---|
| `Net-M3` stacks | none | none |
| `net-m3-*` instances (not terminated) | none | none |
| Elastic IPs | none | none |
| NAT Gateways (pending/available) | none | none |
| Peerings not `deleted` | none | none |
| `available` EBS volumes | none | none |
| Instance Connect Endpoints | none | none |
| `Net-M3*` log groups | none | none |

`git status --short` after teardown: only `module3/evidence.md` and the untracked `odd/` — no edit
under `lib/` survived P1.

---

## 9. What the run changed in the plan

| Plan item | Expected | Measured |
|---|---|---|
| §11 Q1, weak references across regions | resolve in practice | **resolved** |
| §11 Q2, cross-region peering auto-accept | expected, not verified | **auto-accepts** |
| §11 Q3, a listener with nothing installed | `python3` expected | **`python3` present** |
| §11 Q4, the orphaned reply in B's flow log | unknown | **absent** — a controlled absence (§4) |
| §5 A3, MTU across the inter-region peering | 1500 | **8500** (§7) — the plan was wrong |
