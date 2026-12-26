# AWS Network Foundations

AWS networking built with the CDK, one module at a time, where every non-default value carries
the reason it was chosen and the cost of getting it wrong.

The code is the smaller half of this repository. Five modules grow into each other, and the
decisions connecting them are recorded in [`docs/adr/`](docs/adr/README.md) — including the
ones that must be made before the first VPC exists, because they cannot be changed afterwards.

## Status

| Module | Scope | State |
|---|---|---|
| 1 | Base network, the security groups, the balancers, then the application | **Layers 1–4 built, deployed and measured** |
| 2 | Network ACLs over the public subnets, and the flow log that makes their decisions readable | **Built, deployed and measured** |
| 3 | VPC peering across three VPCs, proving it is not transitive | **Code complete and asserted — not deployed**. Deploy, experiments and evidence next |
| 4 | PrivateLink between VPCs that cannot be peered | **Parts 1 and 2 code complete and asserted — not deployed**. Part 2 narrows `Net-M1`'s egress in place — [`docs/plans/module4-privatelink.md`](docs/plans/module4-privatelink.md) |
| 5 | Durable observability — the destination the module 2 flow log deliberately is not | Not started |

Module 5 is counted in [ADR-0003](docs/adr/0003-repo-wide-ipv4-addressing-plan.md) but not yet
specified.

Module 3's VPCs, peering connections and routes are code with assertions, and nothing of it has
been deployed. Its decisions are ADRs 0037–0040, its shape is in
[`docs/plans/module3-vpc-peering.md`](docs/plans/module3-vpc-peering.md), and the AWS lab it derives
from — along with the nine things that lab gets wrong, one of which bills by the hour — is read in
[`module3/lab-notes.md`](module3/lab-notes.md).

Module 2 is the first one that **denies**. Every control module 1 added is an allow: a security
group can say who may come in and cannot say who may not. It is also the first that produces
evidence of its own decisions instead of inferring them from whether a request succeeded — the
plan is in [`docs/plans/`](docs/plans/module2-network-acls-flow-logs.md), the procedure in
[`module2/experiment-runbook.md`](module2/experiment-runbook.md), and the measurements in
[`module2/evidence.md`](module2/evidence.md).

![Net-M1 topology: a VPC on 10.0.0.0/16 across two availability zones, each with one public and one private /24 subnet. The internet gateway sits above the VPC; the public subnets hold the internet-facing balancer nodes and, in zone a only, the single NAT gateway; the private subnets hold the internal balancer and both EC2 tiers.](docs/diagrams/module1-topology.svg)

Three more figures — the security-group trust chain, what module 2 replaced, and why E1 and E2 are
indistinguishable from the client — are in [`docs/diagrams/`](docs/diagrams/README.md), which also
says what to re-check when the topology changes. They are hand-authored, so unlike everything else
here nothing holds them true.

> **Seven stacks now, so `npx cdk deploy` needs a name.** The CLI refuses a bare `deploy` once an
> app holds more than one stack, and `--all` would deploy `Net-M2` alongside `Net-M1` — which
> destroys module 2's baseline measurement before it can be taken — and modules 3 and 4 with them. Name
> the stack: `npx cdk deploy Net-M1`.

## Prerequisites

- **Node.js 22** or later
- **An AWS account with working credentials.** `aws sts get-caller-identity` must return an
  identity and `aws configure get region` must return a region.

Both are enforced rather than assumed. `npm install` refuses on anything below Node 22 —
`engines` plus `engine-strict` in `.npmrc`, [ADR-0013](docs/adr/0013-refuse-to-install-on-an-unsupported-node-version.md)
— because types describing a newer runtime than the one you are running let `tsc` accept code
that fails at execution.

There is no `.env` file to create, and adding one would be a mistake. The CDK is a build-time
synthesizer, not a running application: credentials come from the AWS credential chain
(`~/.aws/credentials`, `~/.aws/config`, environment variables, SSO), which is machine-level and
shared across projects. `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION` are injected by the CDK
CLI from those credentials — they are not variables you export.

> **This app refuses to synthesize without credentials**, by design. An environment-agnostic
> stack resolves availability zones to an `Fn::GetAZs` placeholder, which would make
> `maxAzs: 2` a count rather than two known zones. The error names the missing variable. See
> [ADR-0010](docs/adr/0010-resolve-the-deployment-environment-from-the-cli.md).

## Quick start

```bash
npm install
npm test                 # 229 assertions, no AWS account touched
npx cdk synth            # renders the CloudFormation template into cdk.out/
```

Reading `cdk.out/Net-M1.template.json` after a synth is the fastest way to
understand what the CDK actually does: roughly 250 lines of TypeScript become nearly 1000 lines
of CloudFormation.

To deploy, first bootstrap the account and region once — this creates the S3 bucket and IAM
roles the CDK needs to stage assets:

```bash
npx cdk bootstrap
npx cdk deploy Net-M1      # then Net-M2, in that order — see Status
```

**Module 3 ignores your profile's region.** Its three stacks are pinned to `us-east-1` and
`us-east-2` in `lib/config.ts`, because which two regions — and that A is apart from B while C is
beside it — is the experiment, not a deployment choice
([ADR-0040](docs/adr/0040-module-3-pins-its-regions.md)). The account still comes from your
credentials. Both regions need their own bootstrap, and the stacks deploy in one order and are
destroyed in the reverse — nothing enforces either
([ADR-0037](docs/adr/0037-three-stacks-and-weak-cross-region-references.md)):

```bash
npx cdk bootstrap aws://<account>/us-east-1 aws://<account>/us-east-2
npx cdk deploy Net-M3-A Net-M3-BC Net-M3-A-Routes
npx cdk destroy Net-M3-A-Routes && npx cdk destroy Net-M3-BC && npx cdk destroy Net-M3-A
```

**Module 4 also ignores your profile's region, and needs module 3's A.** Both of its stacks take
VPC A's region, `us-east-1`, by reference
([ADR-0043](docs/adr/0043-module-4-pins-its-region-to-vpc-a.md)). The provider lives inside VPC A
([ADR-0041](docs/adr/0041-the-privatelink-provider-is-module-3s-vpc-a.md)), so `Net-M3-A` must be
deployed first, and deploying `Net-M4-Provider` also updates `Net-M3-A` with the outputs it reads
(no resource in it changes). Destroy module 4 before module 3. The failed peering request the
experiment makes by hand stays visible for about two hours and cannot be deleted
([ADR-0042](docs/adr/0042-the-impossible-peering-is-measured-by-hand.md)):

```bash
npx cdk deploy Net-M3-A Net-M4-Provider Net-M4
npx cdk destroy Net-M4 && npx cdk destroy Net-M4-Provider
```

## Cost

> **Module 1 costs roughly $122/month sitting completely idle** — about $0.17 an hour, or $4.03 a
> day. Everything in the table below is billed from the moment it is created, and none of it
> needs a single packet to charge you.

```bash
npx cdk destroy Net-M2 && npx cdk destroy Net-M1
```

**Module 2 first, and nothing enforces it.** `cdk destroy Net-M1` named alone does not consult
`Net-M2` at all, because `@aws-cdk/core:defaultCrossStackReferences: weak` deliberately traded
away the `Export` lock that would have policed it. Module 2 adds no hourly charge of its own —
its flow log is a few cents of ingestion over a measuring session — so the order is about not
orphaning resources, not about money.

After destroying, check **EC2 → Elastic IPs** in the console, or run
`aws ec2 describe-addresses` and confirm it comes back empty. Orphaned addresses are the most
common surprise on a teardown, and since February 2024 the surprise is larger: **every** public
IPv4 address is billed, associated or not.

Where the money goes, and what each number is a decision about:

| Resource | Per hour | Per month | Why this many |
|---|---|---|---|
| NAT Gateway × 1 | $0.045 | ~$32.85 | The CDK's default is one per availability zone, which turns `new ec2.Vpc(this, 'Vpc')` into roughly $96/month from a line containing no numbers at all. What one gives up is a real trade — [ADR-0006](docs/adr/0006-single-nat-gateway-by-default.md) |
| Application Load Balancer × 2 | $0.045 | ~$32.85 | The internal one is half this bill and is not removable: a tier reachable only from inside the VPC is what module 1 exists to demonstrate, and one balancer cannot demonstrate it |
| Public IPv4 address × 3 | $0.015 | ~$10.95 | Not a resource anyone declared. One rides the NAT Gateway's Elastic IP; the other two are the internet-facing balancer's nodes, one per availability zone |
| `t3.micro` × 2 | $0.0208 | ~$15.18 | One instance per tier. Nothing here is under load, so the smallest thing that runs an HTTP server is the right size |
| EBS `gp3` root × 16 GiB | $0.0018 | ~$1.28 | 8 GiB each, inherited from the Amazon Linux 2023 AMI rather than chosen. The one line in this table nobody wrote |
| Interface endpoint × 2 services × 2 zones | $0.04 | ~$29.20 | Added by module 4 Part 2: `ssm` and `ssmmessages`, the path to Systems Manager that lets every security group close its egress. Billed per endpoint per zone — [ADR-0044](docs/adr/0044-net-m1-egress-is-narrowed.md) |
| **Total** | **~$0.168** | **~$122** | |

The public IPv4 line is the one worth reading twice, because **$0.005 per address per hour**
arrived on 1 February 2024 and applies whether an address is attached to anything or not. It
also puts a price on a decision that looks purely defensive from the outside:
[ADR-0012](docs/adr/0012-never-auto-assign-public-ipv4-addresses.md) turns off
`mapPublicIpOnLaunch`, and both tiers sit in private subnets anyway, so neither instance holds an
address it would otherwise have been given. That is ~$7.30/month the architecture declines to
spend, decided two layers earlier for a reason that was never about money.

Everything else in module 1 is free: the VPC, subnets, route tables, internet gateway, security
groups, target groups, launch templates, the Instance Connect Endpoint and the S3 gateway
endpoint all carry no hourly charge. Data processing is extra on top — $0.045/GB through the NAT
and LCUs on the balancers — and in practice both round to nothing here, for a reason the boot
time section works through.

Layer 3 roughly doubled this figure and layer 4 added to it, which is the reason the advice above
is not a formality. Deploy it, look at it, destroy it.

## Boot time, and why it is worth measuring

The tiers run Node, which Amazon Linux 2023 does not ship. So every instance installs a runtime
before it can answer a request: `dnf install -y nodejs` on every launch, every scale-out and
every instance refresh.

That is a real cost with nothing cheaper to fall back to, and it was chosen knowingly —
[ADR-0031](docs/adr/0031-one-runtime-node.md) records what was removed and what removing it cost.
Layer 5 inherits the number directly: a slower boot is a larger `estimatedInstanceWarmup`, which
is a scaling policy that responds later.

**Taken 2026-10-04**, on one `t3.micro` in `us-east-1`:

| Number | Measured | How |
|---|---|---|
| Launch to app serving | **92s** | `LaunchTime` from `describe-instances` to `ActiveEnterTimestamp` from `systemctl show module1-app` |
| Launch to in-service | **102–112s** | The 92s above plus the balancer's own detection, which is 10–20s: two consecutive passes at a 10-second interval, and the first probe lands anywhere in it |
| Where the time went | **80.28s of 81.72s** | `cloud-init analyze blame`, over Instance Connect. `config-scripts-user` — the user data, which is the `dnf install` — is 98% of the boot |
| Bytes through the NAT | **169 KB, $0.0000076** | The NAT Gateway's `BytesOutToSource` summed across the boot window |

Two of those deserve a sentence each.

**87% of the boot is downloading Node.** The AMI reaches cloud-init in 1.44 seconds; the runtime
takes eighty. ADR-0031 argued that cost rather than measuring it, and the argument was right.

**The runtime download never touches the NAT Gateway**, which is why its line reads seven
ten-millionths of a dollar instead of the $0.045/GB this section used to predict. Amazon Linux
2023 serves its repositories out of an in-region S3 bucket:

```
Repo-baseurl : https://al2023-repos-us-east-1-de612dc2.s3.dualstack.us-east-1.amazonaws.com/...
```

So the S3 gateway endpoint from layer 1 carries it, free, and the 169 KB that did cross the NAT
is the SSM agent registering plus cloud-init phoning home. A decision made in
[ADR-0008](docs/adr/0008-s3-gateway-endpoint.md) — before a single instance existed — is what
zeroed a bill incurred three layers later. That is the clearest thing this repository has
demonstrated so far, and it was not the thing the measurement set out to find.

**Layer 5 should use `estimatedInstanceWarmup: 120s`**: 92 measured, plus the worst case 20 of
detection, plus margin. Taking it again means redeploying — see
[section 11 of the layer 4 plan](docs/plans/module1-layer4-application.md) for the procedure, and
the stack outputs for the ids it needs.

## When something boots and serves nothing

The instances have no public address, so none of this is reachable from the console. Session
Manager is the way in, and the Instance Connect Endpoint is what layer 2's two SSH rules exist
for.

| Symptom | Look at |
|---|---|
| Target never turns healthy, instance is up | `/var/log/cloud-init-output.log` |
| Boot slower than expected | `cloud-init analyze blame` |
| Service not running | `systemctl status module1-app`, `journalctl -u module1-app` |

The boot script fails without the instance failing. It boots, SSH works, and only the service is
missing — which is why [ADR-0027](docs/adr/0027-user-data-terminates-systemd-owns-the-process.md)
names these three rather than leaving them to be found.

## What gets deployed

| Resource | Count | Detail |
|---|---|---|
| `AWS::EC2::VPC` | 1 | `10.0.0.0/16`, DNS hostnames and support both enabled |
| `AWS::EC2::Subnet` | 4 | `10.0.0.0/24` and `10.0.1.0/24` public, `10.0.2.0/24` and `10.0.3.0/24` private with egress — none auto-assign a public IPv4 address |
| `AWS::EC2::NatGateway` | 1 | configurable; two when the stack property is set to 2 |
| `AWS::EC2::EIP` | 1 | one address to reclaim after teardown |
| `AWS::EC2::InternetGateway` | 1 | |
| `AWS::EC2::RouteTable` | 4 | one per subnet |
| `AWS::EC2::VPCEndpoint` | 1 | `Gateway` type, S3 — free, and keeps S3 traffic off the NAT |
| `AWS::EC2::SecurityGroup` | 5 | the trust chain — only the external balancer accepts an address |
| `AWS::EC2::SecurityGroupIngress` | 5 | the group-to-group rules; the sixth is inlined on the external balancer |
| `AWS::ElasticLoadBalancingV2::LoadBalancer` | 2 | one internet-facing in the public subnets, one internal in the private ones |
| `AWS::ElasticLoadBalancingV2::Listener` | 2 | neither opens its own security group ([ADR-0021](docs/adr/0021-listeners-never-open-their-own-security-group.md)); the public one pins TLS 1.2 as its floor ([ADR-0022](docs/adr/0022-pin-the-tls-policy.md)) |
| `AWS::ElasticLoadBalancingV2::TargetGroup` | 2 | one instance each; every health check timing written out, none inherited |
| `AWS::EC2::LaunchTemplate` | 2 | IMDSv2 required, which is not the CDK default |
| `AWS::EC2::Instance` | 2 | one per tier, launched from the templates above; layer 5 replaces them with auto scaling groups |
| `AWS::EC2::InstanceConnectEndpoint` | 1 | the only way into a private subnet, and it does not preserve the client IP |
| `AWS::IAM::Role` | 1 | Session Manager and nothing else |

## Address plan

Fixed for the whole repository before the first VPC was created. A VPC's primary range cannot
be changed after creation, so a peering module that discovers the problem later has no remedy
except destroying a VPC and everything inside it. The second octet identifies the owning
module.

| Module | VPC | CIDR |
|---|---|---|
| 1 | base network | `10.0.0.0/16` |
| 3 | VPC A | `10.1.0.0/16` |
| 3 | VPC B | `10.2.0.0/16` |
| 3 | VPC C — proves peering is not transitive | `10.3.0.0/16` |
| 4 | consumer — **intentionally overlapping** | `10.1.0.0/16` |

That last row is not a mistake. Module 4's consumer reuses module 3's VPC A range byte for byte
so the repository holds one pair of VPCs where peering is structurally impossible and
PrivateLink is indifferent — the endpoint lives inside the consumer's own subnet and needs no
route between the ranges. Separating them would delete the experiment without breaking a single
deployment, so a test asserts the collision still holds.
[ADR-0004](docs/adr/0004-intentional-cidr-overlap.md).

## Layout

```
bin/app.ts    app entry point — resolves the account and region, names the stack
lib/
  config.ts       the address plan, importing nothing from the CDK
  environment.ts  account and region resolution, with a guard
  module1-stack.ts           the whole module: one stack, every layer
  module1-security-groups.ts the trust chain: five groups, six rules
  module1-load-balancers.ts  two balancers, two listeners, two target groups
  module1-compute.ts         launch templates, the instance role, the way in
  app/
    server.js   the application - a real file, runnable locally
test/         assertions against the synthesized template
docs/
  adr/        one record per decision, Nygard format
  plans/      implementation plans, kept current as work lands
```

`lib/config.ts` imports no CDK code on purpose. The address plan is the most stable fact here —
it outlives the constructs and the framework version — and a stable module must not depend on a
volatile one. [ADR-0005](docs/adr/0005-framework-free-configuration-module.md).

## Tests

```bash
npm test
```

These assertions do not test the CDK. They guard the decisions that **fail silently**: a NAT
Gateway count that drifts costs money without erroring, a subnet mask cannot be changed after
deployment, and the intentional address overlap can be "corrected" without any stack failing.

The overlap guard was mutation-tested rather than assumed — replacing the reference with a
different literal was confirmed to turn the suite red. A test that cannot fail protects nothing.

They also avoid asserting on framework defaults, which is a subtler failure than not failing.
The public-subnet count once filtered on `MapPublicIpOnLaunch`; turning that attribute off — the
correct setting, [ADR-0012](docs/adr/0012-never-auto-assign-public-ipv4-addresses.md) — dropped
the count to zero and failed a test about a network that had not changed. It follows route
tables to the internet gateway now. A test that blocks a correct change is reporting on itself.

## Commands

| Command | |
|---|---|
| `npm run build` | type-check only — `tsconfig.json` sets `noEmit` |
| `npm run watch` | type-check on change |
| `npm test` | jest assertions against the synthesized template |
| `npx cdk synth` | render the CloudFormation template into `cdk.out/` |
| `npx cdk diff` | compare the deployed stack against local state |
| `npx cdk deploy Net-M1` | deploy — **starts the NAT Gateway charge**. The stack name is required: see Status |
| `npx cdk destroy Net-M2 && npx cdk destroy Net-M1` | tear down, module 2 first |
| `npx cdk deploy Net-M3-A Net-M3-BC Net-M3-A-Routes` | deploy module 3 into `us-east-1` and `us-east-2`, whatever the profile's region. Both need a bootstrap |
| `npx cdk destroy Net-M3-A-Routes && npx cdk destroy Net-M3-BC && npx cdk destroy Net-M3-A` | tear down module 3, in the reverse of the deploy order |
| `npx cdk deploy Net-M3-A Net-M4-Provider Net-M4` | deploy module 4 into `us-east-1`, whatever the profile's region; needs module 3's A |
| `npx cdk destroy Net-M4 && npx cdk destroy Net-M4-Provider` | tear down module 4 — before module 3 |

`cdk.context.json` is generated by context lookups and **is not committed** here, against the
usual advice, because its keys embed the account id and this repository is public. A team
repository should commit it — the reasoning and its cost are in
[ADR-0010](docs/adr/0010-resolve-the-deployment-environment-from-the-cli.md).
