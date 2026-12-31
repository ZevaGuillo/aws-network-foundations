# Experiment runbook — Module 4: PrivateLink between VPCs that cannot be peered

**What this file is:** the procedure, the commands and the expected values for module 4's
experiments, Part 1 (L0–L5) and Part 2 (N0–N2). Measurements do not go here: they go to
`evidence.md` in this directory, created from the first run's output.

**What it is not:** the design. That lives in
[`docs/plans/module4-privatelink.md`](../docs/plans/module4-privatelink.md) and ADRs 0041–0045.

**Shell:** macOS `zsh`, as in [`module3/experiment-runbook.md`](../module3/experiment-runbook.md).
Run this once per terminal before pasting any block:

```bash
setopt interactivecomments
```

**Machine preparation** (tools, Node ≥ 22, credentials, clone, `npm ci`, `npm test`, bootstrap) is
module 3's §1, unchanged. Do it first if this machine has not run module 3. Part 2 needs one more
tool, in §8.1.

---

## 0. Two sessions, and what each costs

The parts are independent and run as **two separate sessions**, each with its own deploy and
teardown. Neither leaves anything running for the other.

| Session | Stacks | Approx. time | Hourly cost, priced on the day |
|---|---|---|---|
| **Part 1** — L0–L5 | `Net-M3-A`, `Net-M4-Provider`, `Net-M4` (all `us-east-1`) | 60–75 min, plus 20 min for L5 | NLB (hourly + capacity units), one interface endpoint in one zone, two `t3.micro`. Roughly **$0.06/h**. No NAT |
| **Part 2** — N0–N2 | `Net-M1` (profile region, `us-east-1` here) | 60–75 min | Module 1's own ~$0.13/h at N0 (the NAT Gateway dominates), ~$0.17/h after Part 2 adds four endpoint-zone pairs |

**Order inside each session is not negotiable.** Each step's result is only readable because of
the one before it.

---

# Part 1 — PrivateLink across the overlap

## 1. Variables

```bash
cd ~/projects/AWS/aws-network-foundations
git checkout main && git pull
npm test 2>&1 | rg '^Tests:'          # 229 passed, 229 total

export ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export REGION_A=us-east-1
```

`us-east-1` must be bootstrapped (module 3 §1.5 did it). `Net-M3-BC` is **not** needed: module 4
uses only VPC A.

## 2. Deploy

```bash
npx cdk synth --strict > /dev/null && echo SYNTH_OK
npx cdk deploy Net-M3-A Net-M4-Provider Net-M4
date -u +%H:%M:%S
```

Approve the security-group and IAM changes (`y`) for each stack. Deploying `Net-M4-Provider`
**updates** `Net-M3-A` with the outputs it reads; no resource in it changes. If anything fails,
do not retry: copy the error and the `CREATE_FAILED` event.

Then resolve everything the runbook reads:

```bash
inst() {   # Name tag → instance id, private IP
  aws ec2 describe-instances --region $REGION_A \
    --filters "Name=tag:Name,Values=$1" "Name=instance-state-name,Values=running" \
    --query 'Reservations[0].Instances[0].[InstanceId,PrivateIpAddress,Placement.AvailabilityZone]' --output text
}
read -r ID_A IP_A AZ_A <<< "$(inst net-m3-probe-a)"
read -r ID_CLIENT IP_CLIENT AZ_CLIENT <<< "$(inst net-m4-client)"

vpc() { aws ec2 describe-vpcs --region $REGION_A --filters "Name=tag:Name,Values=$1" --query 'Vpcs[0].[VpcId,CidrBlock]' --output text; }
read -r VPC_A CIDR_A <<< "$(vpc net-m3-vpc-a)"
read -r VPC_CONSUMER CIDR_CONSUMER <<< "$(vpc net-m4-vpc-consumer)"

export VPCE_DNS=$(aws ec2 describe-vpc-endpoints --region $REGION_A \
  --filters "Name=vpc-id,Values=$VPC_CONSUMER" --query 'VpcEndpoints[0].DnsEntries[0].DnsName' --output text)

read -r NLB_ARN NLB_DNS <<< "$(aws elbv2 describe-load-balancers --region $REGION_A \
  --query "LoadBalancers[?VpcId=='$VPC_A' && Type=='network'] | [0].[LoadBalancerArn,DNSName]" --output text)"
export NLB_IPS=$(aws ec2 describe-network-interfaces --region $REGION_A \
  --filters "Name=vpc-id,Values=$VPC_A" "Name=description,Values=ELB net/*" \
  --query 'NetworkInterfaces[].PrivateIpAddress' --output text)

export ID_A IP_A AZ_A ID_CLIENT IP_CLIENT AZ_CLIENT VPC_A CIDR_A VPC_CONSUMER CIDR_CONSUMER NLB_ARN NLB_DNS
env | rg '^(ID|IP|AZ|VPC|CIDR|VPCE|NLB)_' | sort
```

Expected:

- `CIDR_A` and `CIDR_CONSUMER` **both `10.1.0.0/16`** — the overlap, deliberate (ADR-0004).
- `AZ_A` equal to `AZ_CLIENT`: the endpoint can only sit where the NLB has a node (plan §3).
- `VPCE_DNS` of the form `vpce-….vpce-svc-….us-east-1.vpce.amazonaws.com`.
- one `NLB_IPS` address inside A's subnet.

Record the zone **ID**, not only its name — names are mapped per account:

```bash
aws ec2 describe-availability-zones --region $REGION_A --zone-names $AZ_A \
  --query 'AvailabilityZones[0].[ZoneName,ZoneId]' --output text
```

### Getting onto the two instances

```bash
# Tab "A" — module 3's probe, the provider's service
aws ec2-instance-connect ssh --region us-east-1 --instance-id <ID_A> --connection-type eice
# Tab "CLIENT" — module 4's consumer
aws ec2-instance-connect ssh --region us-east-1 --instance-id <ID_CLIENT> --connection-type eice
```

Print the values each session needs and paste the line into both:

```bash
echo "IP_A=$IP_A IP_CLIENT=$IP_CLIENT VPCE_DNS=$VPCE_DNS NLB_DNS=$NLB_DNS"
```

---

## 3. L0 — Baseline

On **A**:

```bash
systemctl is-active module3-probe                                        # active
curl -s -m 3 http://127.0.0.1:8000/ | head -5                            # the probe's directory listing
```

Record the body's first lines: L2 compares against them.

On **CLIENT** — the consumer reaches nothing outside its own VPC:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_A:8000/; echo "exit $?"
```

Expected: `000` after 5 s, exit 28. `IP_A` is inside the consumer's own range, so the packet never
leaves the consumer VPC: it is delivered locally, to nobody. **This is the overlap, seen from the
consumer**; from the client it looks the same as every timeout in module 3.

---

## 4. L1 — Peering is impossible

A CLI step, never a CDK resource (ADR-0042). On your machine:

```bash
export PCX_L1=$(aws ec2 create-vpc-peering-connection --region $REGION_A \
  --vpc-id $VPC_CONSUMER --peer-vpc-id $VPC_A \
  --query 'VpcPeeringConnection.VpcPeeringConnectionId' --output text)
echo $PCX_L1
sleep 10
aws ec2 describe-vpc-peering-connections --region $REGION_A --vpc-peering-connection-ids $PCX_L1 \
  --query 'VpcPeeringConnections[0].Status' --output json
```

Expected: `Code: failed`, with a message naming overlapping CIDR blocks. **Record the message
verbatim.** The failed request cannot be deleted; it stays visible for about two hours and costs
nothing. §7's sweep expects it.

---

## 5. L2 + L3 — PrivateLink works anyway, and what the provider sees

### 5.1 — L2: through the endpoint

On **CLIENT**:

```bash
date -u +%H:%M:%S
getent hosts $VPCE_DNS                                                   # resolves to an address in the consumer
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$VPCE_DNS:8000/
curl -s -m 5 http://$VPCE_DNS:8000/ | head -5                            # the same body as L0
```

Expected: `getent` returns a `10.1.x.x` address — the endpoint's interface **in the consumer's
subnet**; `200`; the same first lines L0 recorded on A. Same range on both sides, no route
between them, and the request arrives.

### 5.2 — L3: the source address A's probe logs

On **A**, right after 5.1:

```bash
sudo journalctl -u module3-probe --since "5 min ago" --no-pager | tail -5
```

On your machine:

```bash
echo "client: $IP_CLIENT   NLB node(s) in A: $NLB_IPS"
```

Expected: the probe's log lines (`"GET / HTTP/1.1" 200`) start with **an `NLB_IPS` address**,
never `IP_CLIENT`. Record both addresses side by side: they come from the same `10.1.0.0/16` and
name different machines in different VPCs. Client IP preservation does not cross PrivateLink, and
Proxy Protocol v2 — the way a provider reads the consumer's identity — is not enabled.

NLB health checks are TCP connects and do not appear in `http.server`'s log; every logged line is
a real request.

---

## 6. L4 — One direction only

On your machine — A's route table, where a route to the consumer would have to live:

```bash
aws ec2 describe-route-tables --region $REGION_A --filters "Name=vpc-id,Values=$VPC_A" \
  --query 'RouteTables[].Routes[].[DestinationCidrBlock,GatewayId,State]' --output text
```

Expected: only `10.1.0.0/16 local`. Nothing can be added that points the consumer's range
anywhere else: it *is* A's range.

On **A** — try to initiate toward the client:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$IP_CLIENT:8000/; echo "exit $?"
```

Expected: a timeout (or a reset from an unrelated host, if `IP_CLIENT` happens to be taken in A).
The address is delivered **locally inside A**. The endpoint lets the consumer reach the provider;
nothing lets the provider reach back.

---

## 7. L5 — The overlap at the NLB's firewall (optional)

Skip to §7.4 (teardown) if time is short. L5 changes code that is not a config toggle, so it is
done as an explicit edit, measured, and reverted with `git checkout`.

### 7.1 — Enforcement on, no inbound rule

In `lib/module4-stack.ts`:

```ts
      enforceSecurityGroupInboundRulesOnPrivateLinkTraffic: false,   // → true
```

```bash
npx cdk deploy Net-M4-Provider          # tests are not run here: the edit breaks the provider's assertions by design
```

On **CLIENT**, then on **A**:

```bash
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$VPCE_DNS:8000/   # CLIENT, through PrivateLink
curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total}s\n' http://$NLB_DNS:8000/    # A, straight to the NLB
```

Expected: both time out. The NLB's group admits nothing, and with enforcement on it now evaluates
PrivateLink traffic too.

### 7.2 — The only rule that admits the consumer

Below the `addEgressRule` line in the same file, add:

```ts
    this.loadBalancerSecurityGroup.addIngressRule(ec2.Peer.ipv4('10.1.0.0/16'), ec2.Port.tcp(port), 'L5 only');
```

```bash
npx cdk deploy Net-M4-Provider
```

Repeat both `curl`s from 7.1.

Expected: **both `200`.** The rule that lets the consumer in (`10.1.0.0/16`, because the NLB
evaluates the consumer's own address) lets every host in A in as well. The overlap routing never
sees reappears at the one place the consumer's address is still evaluated.

### 7.3 — Revert

```bash
git checkout lib/module4-stack.ts
git status --short lib/                 # empty
npm test 2>&1 | rg '^Tests:'            # 229 passed
npx cdk deploy Net-M4-Provider
```

On **CLIENT**: the endpoint `curl` gives `200` again. On **A**: the direct NLB `curl` times out
again — with enforcement off and no inbound rule, A's own hosts cannot reach the NLB directly,
while the consumer can through PrivateLink.

---

## 7.4 — Teardown and sweep, Part 1

Exit both instance sessions. Then, in order, one at a time:

```bash
npx cdk destroy Net-M4 && npx cdk destroy Net-M4-Provider && npx cdk destroy Net-M3-A
date -u +%H:%M:%S
```

`Net-M4` first: an endpoint service with an active connection cannot be deleted. The CLI adds
depending stacks by itself, so later commands list stacks already gone (a no-op), and the last one
also lists `Net-M3-BC` and `Net-M3-A-Routes` — not deployed in this session, also a no-op.

```bash
r=$REGION_A
echo "-- stacks";     aws cloudformation list-stacks --region $r --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE DELETE_FAILED --query "StackSummaries[?starts_with(StackName,'Net-M3') || starts_with(StackName,'Net-M4')].StackName" --output text
echo "-- instances";  aws ec2 describe-instances --region $r --filters 'Name=tag:Name,Values=net-m3-*,net-m4-*' 'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[].InstanceId' --output text
echo "-- NLBs";       aws elbv2 describe-load-balancers --region $r --query "LoadBalancers[?Type=='network'].LoadBalancerName" --output text
echo "-- endpoints";  aws ec2 describe-vpc-endpoints --region $r --filters 'Name=vpc-endpoint-type,Values=Interface' --query "VpcEndpoints[?State!='deleted'].[VpcEndpointId,ServiceName]" --output text
echo "-- services";   aws ec2 describe-vpc-endpoint-service-configurations --region $r --query 'ServiceConfigurations[].ServiceId' --output text
echo "-- peerings";   aws ec2 describe-vpc-peering-connections --region $r --query "VpcPeeringConnections[?Status.Code!='deleted'].[VpcPeeringConnectionId,Status.Code]" --output text
echo "-- EIPs";       aws ec2 describe-addresses --region $r --query 'Addresses[].PublicIp' --output text
echo "-- volumes";    aws ec2 describe-volumes --region $r --filters 'Name=status,Values=available' --query 'Volumes[].VolumeId' --output text
echo "-- EICEs";      aws ec2 describe-instance-connect-endpoints --region $r --query "InstanceConnectEndpoints[?State!='delete-complete'].InstanceConnectEndpointId" --output text
git status --short
```

Expected: every list empty, **except `peerings`, which may show `$PCX_L1` as `failed`** for up to
two hours. That one is L1's evidence, not a leak, and cannot be deleted. Anything else that is not
module 3's or 4's: record it, do not delete it.

---

# Part 2 — Net-M1's narrowed egress

## 8. Preparation

### 8.1 — One more tool

Part 2 opens Session Manager sessions, which need the plugin module 3 did not:

```bash
brew install --cask session-manager-plugin
session-manager-plugin --version
```

### 8.2 — The baseline is the code before Part 2

N0 measures `Net-M1` as it was before Part 2: main at **`bc05c03`**, the merge of PR #25. Then N1
updates it to current main. This is also the path an existing `Net-M1` takes to receive Part 2.

What this order does **not** measure: a *fresh* create of the narrowed groups — the case where
CloudFormation would add default allow-all egress to a group with no inline rule (ADR-0044,
*A closed default needs an inline rule*). That case is guarded by
`test/module1-security-groups.test.ts`, not by this run.

```bash
cd ~/projects/AWS/aws-network-foundations
git checkout main && git pull
git checkout bc05c03                    # detached HEAD, on purpose
npm ci
npm test 2>&1 | rg '^Tests:'            # the suite of that commit, all passing
export REGION_M1=$(aws configure get region)   # Net-M1 follows the profile region
echo $REGION_M1                         # us-east-1
```

## 9. N0 — Baseline, before Part 2

### 9.1 — Deploy

```bash
npx cdk deploy Net-M1                   # starts the NAT Gateway charge
date -u +%H:%M:%S
```

```bash
out() { aws cloudformation describe-stacks --region $REGION_M1 --stack-name Net-M1 \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
export ID_FE=$(out FrontendInstanceId) ID_BE=$(out BackendInstanceId)
export TG_FE=$(out FrontendTargetGroupArn) TG_BE=$(out BackendTargetGroupArn)
export URL=$(out ExternalUrl)
env | rg '^(ID_FE|ID_BE|TG_|URL)' | sort
```

### 9.2 — Targets healthy, the application answers

Allow the instances 3–5 minutes to boot and install Node (module 1 recorded the boot time):

```bash
for tg in $TG_FE $TG_BE; do aws elbv2 describe-target-health --region $REGION_M1 --target-group-arn $tg \
  --query 'TargetHealthDescriptions[].[Target.Id,TargetHealth.State]' --output text; done
curl -s -m 10 -o /dev/null -w '%{http_code} %{time_total}s\n' $URL
```

Expected: both targets `healthy`, `200`.

### 9.3 — Session Manager, the agent version, and the open paths

```bash
aws ssm start-session --region $REGION_M1 --target $ID_FE
```

Inside the session (it opens as `ssm-user`):

```bash
rpm -q amazon-ssm-agent                                            # record the version: plan §11 Q3 needs >= 3.3.40.0
getent hosts ssm.us-east-1.amazonaws.com                           # a public address: SSM through the NAT
sudo dnf clean all >/dev/null && sudo dnf makecache 2>&1 | tail -2 # "Metadata cache created."
aws s3 ls s3://noaa-ghcn-pds/ --no-sign-request --region us-east-1 | head -3   # the N2 control: an unrelated public bucket, readable
exit
```

The bucket is any public bucket **in `us-east-1`**, reached anonymously; `noaa-ghcn-pds` is from the
AWS Open Data registry. If it answers `NoSuchBucket`, pick another `us-east-1` bucket from
`registry.opendata.aws` and use the same one in N2. A bucket in another region would not go
through the gateway endpoint and would prove nothing.

Repeat 9.3 for `$ID_BE`. Record every output.

### 9.4 — The egress as it is

```bash
aws ec2 describe-security-groups --region $REGION_M1 \
  --filters "Name=tag:aws:cloudformation:stack-name,Values=Net-M1" \
  --query 'SecurityGroups[].[GroupName,IpPermissionsEgress[].IpRanges[].CidrIp | join(`,`, @)]' --output text
```

Expected at N0: `0.0.0.0/0` on the groups module 1 left open (ADR-0016).

---

## 10. N1 + N2 — Update to Part 2

### 10.1 — Deploy current main over N0

```bash
git checkout main
npm ci
npm test 2>&1 | rg '^Tests:'            # 229 passed
npx cdk diff Net-M1 2>&1 | tail -40     # endpoints and egress rules added, 0.0.0.0/0 egress removed; no instance replaced
npx cdk deploy Net-M1
date -u +%H:%M:%S
```

**Read the diff before deploying.** If it replaces an instance, stop: Part 2 should change only
groups, rules, the endpoint policy and add the endpoints.

### 10.2 — N1: still healthy, and the egress is closed

```bash
for tg in $TG_FE $TG_BE; do aws elbv2 describe-target-health --region $REGION_M1 --target-group-arn $tg \
  --query 'TargetHealthDescriptions[].[Target.Id,TargetHealth.State]' --output text; done
curl -s -m 10 -o /dev/null -w '%{http_code} %{time_total}s\n' $URL

aws ec2 describe-security-groups --region $REGION_M1 \
  --filters "Name=tag:aws:cloudformation:stack-name,Values=Net-M1" \
  --query 'SecurityGroups[].[GroupName,IpPermissionsEgress[].IpRanges[].CidrIp | join(`,`, @), length(IpPermissionsEgress[].UserIdGroupPairs[]), length(IpPermissionsEgress[].PrefixListIds[])]' --output text
```

Expected: both targets `healthy`, `200`. In the groups: **no `0.0.0.0/0` anywhere**; the only
CIDR is the closed placeholder `255.255.255.255/32`; the frontend and backend each show group
references and one prefix list (S3).

### 10.3 — N1: Session Manager through the endpoints

```bash
aws ssm start-session --region $REGION_M1 --target $ID_FE
```

Inside:

```bash
getent hosts ssm.us-east-1.amazonaws.com ssmmessages.us-east-1.amazonaws.com   # 10.0.x.x: the endpoints, private DNS
exit
```

Expected: the session opens at all — egress to the internet is gone, so it can only have come
through the endpoints — and both names resolve to `10.0.x.x`. Repeat for `$ID_BE`.

### 10.4 — N2: the repository passes, everything else is denied

Inside a session on `$ID_FE`:

```bash
sudo dnf clean all >/dev/null && sudo dnf makecache 2>&1 | tail -2               # still "Metadata cache created."
aws s3 ls s3://noaa-ghcn-pds/ --no-sign-request --region us-east-1; echo "exit $?"   # AccessDenied now
getent ahosts al2023-repos-us-east-1-de612dc2.s3.dualstack.us-east-1.amazonaws.com | awk '{print $1}' | sort -u
exit
```

Expected: `dnf` still works — the endpoint policy admits the repository bucket and narrowed egress
admits the S3 prefix list. The same anonymous `ls` that worked at N0 now fails with
**`AccessDenied`**: the bucket was not named in the endpoint policy. Repeat for `$ID_BE`.

The last command answers plan §11 Q4's carried part. Check the addresses it printed against the
prefix list the gateway route uses:

```bash
PL=$(aws ec2 describe-managed-prefix-lists --region $REGION_M1 \
  --filters Name=prefix-list-name,Values=com.amazonaws.$REGION_M1.s3 --query 'PrefixLists[0].PrefixListId' --output text)
aws ec2 get-managed-prefix-list-entries --region $REGION_M1 --prefix-list-id $PL --query 'Entries[].Cidr' --output text
```

Expected: only IPv4 addresses, each inside one of those CIDRs. If `dnf` worked, they must be.

---

## 11. Teardown and sweep, Part 2

```bash
npx cdk destroy Net-M1
date -u +%H:%M:%S
```

```bash
r=$REGION_M1
echo "-- stacks";     aws cloudformation list-stacks --region $r --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE DELETE_FAILED --query "StackSummaries[?starts_with(StackName,'Net-M1')].StackName" --output text
echo "-- instances";  aws ec2 describe-instances --region $r --filters 'Name=tag:aws:cloudformation:stack-name,Values=Net-M1' 'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[].InstanceId' --output text
echo "-- NATs";       aws ec2 describe-nat-gateways --region $r --filter 'Name=state,Values=pending,available' --query 'NatGateways[].NatGatewayId' --output text
echo "-- EIPs";       aws ec2 describe-addresses --region $r --query 'Addresses[].PublicIp' --output text
echo "-- ALBs";       aws elbv2 describe-load-balancers --region $r --query 'LoadBalancers[].LoadBalancerName' --output text
echo "-- endpoints";  aws ec2 describe-vpc-endpoints --region $r --query "VpcEndpoints[?State!='deleted'].[VpcEndpointId,ServiceName]" --output text
echo "-- volumes";    aws ec2 describe-volumes --region $r --filters 'Name=status,Values=available' --query 'Volumes[].VolumeId' --output text
git status --short
```

Expected: every list empty. The NAT Gateway's Elastic IP is the one that bills if it survives
(every allocated IPv4 since 2024-02-01). `git status`: only untracked files you created.

---

## 12. What to bring back

- Part 1: §2's variables and zone ID, every `curl` and `getent` line, L1's status message verbatim,
  L3's log lines with both addresses, L4's route table, L5's four `curl`s (if run), §7.4's sweep.
- Part 2: N0's target health, agent version, `dnf` and S3 outputs, both egress listings, the
  `cdk diff` summary, N1's session and `getent` lines, N2's `dnf`, `AccessDenied` and address
  check, §11's sweep.
