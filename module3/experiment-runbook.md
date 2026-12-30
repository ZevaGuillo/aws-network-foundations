# Experiment runbook — Module 3: VPC peering across three VPCs

**What this file is:** the procedure, the commands and the expected values for module 3's
experiments, starting from a machine with nothing installed. Measurements do not go here: they go
to `evidence.md` in this directory, which is created from the first run's output — an empty cell
is information, a cell filled with what should have happened is not.

**What it is not:** an explanation of the design. That lives in
[`docs/plans/module3-vpc-peering.md`](../docs/plans/module3-vpc-peering.md) and the ADRs it links
(0037–0040). This file only executes.

**Shell:** macOS `zsh`. Run this once per terminal before pasting any block, because the blocks
carry `#` comments and interactive `zsh` treats a bare `#` as a command otherwise:

```bash
setopt interactivecomments
```

---

## 0. One session, and what it costs

Everything runs in **one window**: one deploy at the start, one teardown at the end. P1 only
redeploys `Net-M3-BC`.

| Leg | Approx. time |
|---|---|
| §1 Preparation on a new machine | 20–30 min, once |
| §2 Deploy the three stacks + probes booting | 10–12 min |
| §3 First-deploy checks (open questions 1–3) | 5 min |
| §4 E0 — baseline | 3 min |
| §5 P1 + E3 — break the return route, read the flow log, restore it | 25 min (includes the flow-log wait) |
| §6 P2 — non-transitivity | 3 min |
| §7 A2, A3 — DNS and MTU | 5 min |
| §8 Teardown + sweep in both regions | 10 min |

**Cost:** three `t3.micro` (~$0.0104/h each in `us-east-1` and `us-east-2`), their 8 GiB `gp3`
root volumes, a few kilobytes of inter-region transfer and the flow log's ingestion. No NAT
Gateway, no Elastic IP (ADR-0038), no hourly charge for the Instance Connect Endpoints. About
**$0.04/h**, well under $1 for the session. Price it on the day rather than trusting this line.

**Order is not negotiable.** §3 comes before anything else because two of its checks decide
whether the rest of the runbook is valid at all.

---

## 1. Preparation — from scratch

### 1.1 — Tools

```bash
# Homebrew, if `brew --version` fails
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# AWS CLI v2, git and jq. The Session Manager plugin is NOT needed: module 3 has no SSM path.
brew install awscli git jq ripgrep

aws --version      # aws-cli/2.x
git --version
jq --version
rg --version
```

**Node 22 or later.** `npm install` refuses anything older (`engine-strict`, ADR-0013). A
machine's default `node` is often older than it looks — check:

```bash
node --version
```

If it prints below `v22`, pick one route:

```bash
# Route A — nvm is already installed (`command -v nvm` prints something)
nvm install 24
nvm alias default 24

# Route B — no nvm
brew install node@24
echo 'export PATH="/opt/homebrew/opt/node@24/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc

node --version     # v24.x
```

### 1.2 — Credentials

There is no `.env`: the CDK reads the machine's AWS credential chain (README, *Prerequisites*).
Pick one:

```bash
# IAM Identity Center (preferred: short-lived credentials)
aws configure sso          # then `aws sso login` whenever the session expires

# or an IAM user's access key
aws configure              # access key, secret, default region us-east-1, output json
```

The default region only matters for `Net-M1`, which is synthesized with every command; module 3
ignores it and pins `us-east-1` / `us-east-2` (ADR-0040). Verify both before going on:

```bash
aws sts get-caller-identity          # must print an Account and an Arn
aws configure get region             # must print a region
```

If you use a named profile, `export AWS_PROFILE=<name>` in every terminal of this session.

### 1.3 — Clone, build and verify locally, without touching the account

```bash
git clone https://github.com/ZevaGuillo/aws-network-foundations.git
cd aws-network-foundations
npm ci
npx tsc --noEmit                      # clean
npm test                              # 19 suites, 229 tests, 0 failures
npx cdk --version                     # 2.1141.0 — record it
```

### 1.4 — Variables the whole runbook reuses

```bash
export ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export REGION_A=us-east-1             # VPC A
export REGION_BC=us-east-2            # VPC B and VPC C
```

### 1.5 — Bootstrap, once per account and region

Idempotent: if `us-east-1` was bootstrapped for modules 1 and 2, it reports no changes there.

```bash
npx cdk bootstrap aws://$ACCOUNT/$REGION_A aws://$ACCOUNT/$REGION_BC
```

### 1.6 — If something is already deployed

Module 3 shares no resource with modules 1 and 2, so a running `Net-M1` does not interfere — it
only bills. Check that no module 3 stack survives from an earlier attempt:

```bash
for r in $REGION_A $REGION_BC; do
  aws cloudformation list-stacks --region $r \
    --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE DELETE_FAILED \
    --query "StackSummaries[?starts_with(StackName,'Net-M')].[StackName,StackStatus]" --output text
done
```

Expected: nothing for `Net-M3-*` or `Net-M4*`.

---

## 2. Deploy

```bash
npx cdk synth --strict > /dev/null    # clean; writes cdk.context.json (gitignored, ADR-0010)
npx cdk deploy Net-M3-A Net-M3-BC Net-M3-A-Routes
```

The CLI asks to approve security-group and IAM changes for each stack: answer `y`. The order is
enforced by the stack dependencies; record the wall-clock time of each stack.

Then resolve everything the runbook reads:

```bash
probe() {   # region, name → instance id, private IP, private DNS name
  aws ec2 describe-instances --region "$1" \
    --filters "Name=tag:Name,Values=net-m3-probe-$2" "Name=instance-state-name,Values=running" \
    --query 'Reservations[0].Instances[0].[InstanceId,PrivateIpAddress,PrivateDnsName]' --output text
}
read -r ID_A IP_A DNS_A <<< "$(probe $REGION_A a)"
read -r ID_B IP_B DNS_B <<< "$(probe $REGION_BC b)"
read -r ID_C IP_C DNS_C <<< "$(probe $REGION_BC c)"
export ID_A IP_A DNS_A ID_B IP_B DNS_B ID_C IP_C DNS_C

export LG_B=$(aws cloudformation describe-stack-resources --stack-name Net-M3-BC --region $REGION_BC \
  --query "StackResources[?ResourceType=='AWS::Logs::LogGroup'].PhysicalResourceId" --output text)

env | rg '^(ID|IP|DNS)_|^LG_B' | sort
```

Expected: three `i-…` ids, `IP_A` in `10.1.0.0/16`, `IP_B` in `10.2.0.0/16`, `IP_C` in
`10.3.0.0/16`, and one log group name. **Record all of them.**

### Getting onto a probe

The only way in is each VPC's Instance Connect Endpoint (no SSM, no public address):

```bash
aws ec2-instance-connect ssh --region $REGION_A  --instance-id $ID_A --connection-type eice
aws ec2-instance-connect ssh --region $REGION_BC --instance-id $ID_B --connection-type eice
aws ec2-instance-connect ssh --region $REGION_BC --instance-id $ID_C --connection-type eice
```

Keep one terminal tab per probe. The probes do not know the other addresses, so print this
locally and paste its output into each probe session:

```bash
echo "IP_A=$IP_A IP_B=$IP_B IP_C=$IP_C DNS_B=$DNS_B"
```

Every "on probe X" block below runs inside that session; the rest run on your machine.

---

## 3. First-deploy checks — before anything depends on them

### 3.1 — Question 1: the weak references resolved across regions

`Net-M3-BC` (in `us-east-2`) reads VPC A's id from `Net-M3-A` (in `us-east-1`), and
`Net-M3-A-Routes` reads the peering id back. If the deploy finished, both resolved. Record that
it did, and the time; a failure here names `Fn::GetStackOutput` in the stack events.

### 3.2 — Question 2: the cross-region peering auto-accepted

```bash
for r in $REGION_A $REGION_BC; do
  echo "== $r"
  aws ec2 describe-vpc-peering-connections --region $r \
    --filters 'Name=tag:Name,Values=net-m3-pcx-*' \
    --query 'VpcPeeringConnections[].[Tags[?Key==`Name`]|[0].Value,VpcPeeringConnectionId,Status.Code,RequesterVpcInfo.CidrBlock,RequesterVpcInfo.Region,AccepterVpcInfo.CidrBlock,AccepterVpcInfo.Region]' \
    --output table
done
```

Expected: `net-m3-pcx-ab` **`active`** between `10.1.0.0/16` (`us-east-1`) and `10.2.0.0/16`
(`us-east-2`); `net-m3-pcx-bc` **`active`** between `10.2.0.0/16` and `10.3.0.0/16`, both
`us-east-2`. The tag may show only in the requester's region.

**If `pcx-ab` sits in `pending-acceptance`, stop.** Cross-region auto-accept is the assumption the
three-stack shape rests on (plan §11 Q2). Record it, tear down (§8), and the design reopens.

### 3.3 — Question 3: the probe listens with nothing installed

On each probe:

```bash
systemctl is-active module3-probe                                 # active
command -v python3                                                # /usr/bin/python3
curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/   # 200
```

**If `python3` is missing or the unit is `failed`, stop**: every later timeout would have two
explanations (plan §11 Q3). Record `journalctl -u module3-probe --no-pager | tail -20`.

### 3.4 — The four routes, as declared

```bash
routes() {
  aws ec2 describe-route-tables --region "$1" \
    --query 'RouteTables[].Routes[?VpcPeeringConnectionId].[DestinationCidrBlock,VpcPeeringConnectionId,State]' \
    --output text
}
echo "== A"; routes $REGION_A
echo "== B, C"; routes $REGION_BC
```

Expected: in `us-east-1`, `10.2.0.0/16 → pcx-ab`; in `us-east-2`, `10.1.0.0/16 → pcx-ab`,
`10.3.0.0/16 → pcx-bc`, `10.2.0.0/16 → pcx-bc`. All `active`. **No `10.3.0.0/16` in A and no
`10.1.0.0/16` in C** — that absence is P2.

---

## 4. E0 — Baseline

The probe on each side answers locally (3.3 already measured it). Now the unpeered gap, A→C, the
one pair with no route in either direction.

On probe A:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_C:8000/
```

Expected: `000` after ~5 s (curl exit 28, timeout). Record it. Then the control, on probe A:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_B:8000/
```

Expected: `200` in milliseconds — the network works across regions with both routes in place.

---

## 5. P1 + E3 — The route in two steps

### 5.1 — Remove B's route back to A

The scripted toggle (ADR-0036 pattern), never a hand edit of a route table. In `lib/config.ts`:

```ts
export const MODULE_3_PEERING = {
  declareReturnRoute: false,   // was true
```

```bash
npm test 2>&1 | rg '^Tests:'   # 5 failed, 224 passed — see below
npx cdk deploy Net-M3-BC
routes $REGION_BC              # 10.1.0.0/16 is gone; the two B↔C routes remain
routes $REGION_A               # unchanged: A still routes 10.2.0.0/16 to pcx-ab
```

Five failures, all recording the same missing route (corrected 2026-12-29, first run): `config.test.ts`
"declareReturnRoute defaults to true" — the guard: a committed `false` would leave every plain
deploy mid-experiment — and four `module3-routes.test.ts` tests that count the default's routes
(4 → 3, `Net-M3-BC` 3 → 2). Any other failure is not P1: stop. **Do not commit this edit.**

### 5.2 — The half-open request

Record the time (`date -u +%H:%M:%S`), then on probe A:

```bash
for i in 1 2 3 4 5; do curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_B:8000/; sleep 2; done
```

Expected: five `000` timeouts. From the client this is indistinguishable from A→C in E0. That is
the point of P1, and the flow log is what separates them.

### 5.3 — E3: read B's flow log

Wait **at least 10 minutes** after 5.2: the aggregation interval is 60 s, and delivery to
CloudWatch Logs adds several minutes. Then the request, arriving at B:

```bash
FIELDS='v, acct, eni, src, dst, srcport, dstport, proto, pkts, bytes, start, end, action, status, psrc, pdst, dir'

aws logs filter-log-events --region $REGION_BC --log-group-name "$LG_B" \
  --start-time $(( ($(date +%s) - 3600) * 1000 )) \
  --filter-pattern "[v, acct, eni, src=\"$IP_A\", dst, srcport, dstport=8000, proto, pkts, bytes, start, end, action, status, psrc, pdst, dir]" \
  --query 'events[].message' --output text | tr '\t' '\n'
```

Expected: lines with `src=$IP_A`, `dst=$IP_B`, `dstport 8000`, `ACCEPT`, `ingress`. The request
arrived and the security group admitted it.

Then the reply, leaving B:

```bash
aws logs filter-log-events --region $REGION_BC --log-group-name "$LG_B" \
  --start-time $(( ($(date +%s) - 3600) * 1000 )) \
  --filter-pattern "[v, acct, eni, src=\"$IP_B\", dst=\"$IP_A\", srcport=8000, dstport, proto, pkts, bytes, start, end, action, status, psrc, pdst, dir]" \
  --query 'events[].message' --output text | tr '\t' '\n'
```

**No expected value: this is open question 4.** Either outcome is a finding — record which:

- **egress lines exist** → B's kernel sent the SYN-ACK and the route table dropped it after the
  capture point. P1's evidence is positive.
- **no lines** → the reply never reached the capture point. P1's evidence is an absence, which is
  weaker, and `evidence.md` must say so rather than reporting the timeout as proof.

The field map is the same as module 2's — see
[`module2/experiment-runbook.md`](../module2/experiment-runbook.md), *The field map*.

### 5.4 — Restore the route

```bash
git checkout lib/config.ts
git status --short             # nothing under lib/
npm test 2>&1 | rg '^Tests:'   # 229 passed
npx cdk deploy Net-M3-BC
routes $REGION_BC              # 10.1.0.0/16 → pcx-ab is back
```

On probe A:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_B:8000/
```

Expected: `200`. Two routes: connected. Record the time between the deploy finishing and the
first `200`.

---

## 6. P2 — Non-transitivity

Three pairs, each from both ends. On probe A:

```bash
for ip in $IP_B $IP_C; do printf '%s ' $ip; curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://$ip:8000/; done
```

On probe B:

```bash
for ip in $IP_A $IP_C; do printf '%s ' $ip; curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://$ip:8000/; done
```

On probe C:

```bash
for ip in $IP_A $IP_B; do printf '%s ' $ip; curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://$ip:8000/; done
```

Expected:

| From → to | A | B | C |
|---|---|---|---|
| **A** | — | `200` | `000` |
| **B** | `200` | — | `200` |
| **C** | `000` | `200` | — |

A→C fails for exactly one reason: C's security group admits `10.1.0.0/16` (the A1 test guards
that), C is in B's region (ADR-0039), and the only thing missing is a route. B being peered to
both does not make it a transit.

**A1 has nothing to run.** No cross-region security group reference exists to try:
`test/module3-probes.test.ts` asserts every module 3 rule is by CIDR, because synth does not fail.

---

## 7. A2, A3 — DNS and MTU

### 7.1 — A2: private DNS does not cross the peering

```bash
aws ec2 describe-vpc-peering-connections --region $REGION_A \
  --filters 'Name=tag:Name,Values=net-m3-pcx-ab' \
  --query 'VpcPeeringConnections[0].[RequesterVpcInfo.PeeringOptions,AccepterVpcInfo.PeeringOptions]' --output json
```

Expected: `AllowDnsResolutionFromRemoteVpc: false` on both sides (or the option absent). Then on
probe A:

```bash
getent hosts $DNS_B; echo "exit $?"     # nothing printed, exit 2
```

Expected: no answer. B's private hostname belongs to `us-east-2`'s internal zone and A's resolver
does not have it. The address works (P2); the name does not.

### 7.2 — A3: the MTU across an inter-region peering

On probe A — the network interface (not the loopback), then across the peering with
fragmentation forbidden, stepping up to the interface's own limit:

```bash
ip -o link | grep -v ' lo:' | grep -o '^[0-9]*: [a-z0-9]*\|mtu [0-9]*'    # ens5, mtu 9001
for s in 1473 4973 8473 8973 8974; do echo "== payload $s ($((s+28)) bytes)"; ping -c 2 -W 2 -M do -s $s $IP_B | tail -2; done
```

The control, **on probe B toward C** (same-region peering — not C toward itself):

```bash
for s in 1472 8973 8974; do echo "== payload $s ($((s+28)) bytes)"; ping -c 2 -W 2 -M do -s $s $IP_C | tail -2; done
```

Expected, from the first run (2026-12-29): A → B caps at **8500** — the first oversize packet
returns "fragmentation needed" and later ones fail locally with `mtu=8500`; B → C carries 9001.
9002 bytes fails locally on both, which shows `-M do` is in force. The plan first expected 1500
here; record what you measure, not either number.

---

## 8. Teardown, in order, and the sweep

### 8.1 — Destroy in the reverse of the deploy order

```bash
npx cdk destroy Net-M3-A-Routes && npx cdk destroy Net-M3-BC && npx cdk destroy Net-M3-A
```

Each one asks for confirmation. Wait for each to finish; never run them in parallel.

The CLI adds every depending stack to a destroy by itself, so the second and third commands
list stacks already gone (a no-op). **`cdk destroy Net-M3-A` also lists `Net-M4-Provider` and
`Net-M4`**, because module 4 depends on it: if module 4 is deployed, this tears it down too.

### 8.2 — Sweep, unfiltered, in both regions

Every list must come back empty (peerings may show `deleted` for a while — that is fine,
`active` is not):

```bash
for r in $REGION_A $REGION_BC; do
  echo "== $r"
  echo "-- stacks";     aws cloudformation list-stacks --region $r --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE DELETE_FAILED --query "StackSummaries[?starts_with(StackName,'Net-M3')].StackName" --output text
  echo "-- instances";  aws ec2 describe-instances --region $r --filters 'Name=tag:Name,Values=net-m3-*' 'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[].InstanceId' --output text
  echo "-- EIPs";       aws ec2 describe-addresses --region $r --query 'Addresses[].PublicIp' --output text
  echo "-- NATs";       aws ec2 describe-nat-gateways --region $r --filter 'Name=state,Values=pending,available' --query 'NatGateways[].NatGatewayId' --output text
  echo "-- peerings";   aws ec2 describe-vpc-peering-connections --region $r --query "VpcPeeringConnections[?Status.Code!='deleted'].[VpcPeeringConnectionId,Status.Code]" --output text
  echo "-- volumes";    aws ec2 describe-volumes --region $r --filters 'Name=status,Values=available' --query 'Volumes[].VolumeId' --output text
  echo "-- EICEs";      aws ec2 describe-instance-connect-endpoints --region $r --query "InstanceConnectEndpoints[?State!='delete-complete'].InstanceConnectEndpointId" --output text
  echo "-- log groups"; aws logs describe-log-groups --region $r --log-group-name-prefix Net-M3 --query 'logGroups[].logGroupName' --output text
done
```

The EIP, NAT and volume lists are unfiltered on purpose: an Elastic IP from anything else in the
account bills just the same (every allocated IPv4 is billed since 2024-02-01). If one shows up and
is not module 3's, record it and decide separately — do not delete what this runbook did not make.

### 8.3 — Leave the repository as it was

```bash
git status --short     # empty: no edit under lib/ survived P1
```

---

## 9. What to bring back

Paste these into the conversation, or straight into `module3/evidence.md`:

- run date, account (last 4), CDK version, `npm test` totals (1.3)
- stack deploy times (§2), the ids and addresses (§2)
- 3.2's table, 3.3's three outputs, 3.4's routes
- every `curl` line from §4–§6, with the time of 5.2
- both flow-log queries from 5.3, raw — including an empty result
- §7's outputs
- §8.2's sweep, raw
