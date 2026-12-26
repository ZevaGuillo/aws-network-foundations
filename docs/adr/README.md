# Architecture Decision Records

Every non-obvious decision in this repository is recorded here, in order, with the reasoning
and the cost that were visible at the time. The code shows what was built. These show what was
considered, what was rejected, and what each choice gives up.

Records are never deleted. When a decision changes, the old record stays and is marked
`Superseded`, with a pointer forward. The sequence is the history of the project.

## Format

Each record follows the Nygard structure: **Context** (the forces in play), **Decision** (what
was chosen, in the active voice), **Consequences** (what becomes easier, what becomes harder,
and what it costs). Prices are US East (N. Virginia) list prices at the date of the record.

## Index

| # | Title | Status | Date |
|---|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions in ADRs | Accepted | 2026-09-13 |
| [0002](0002-self-contained-repository.md) | The repository is self-contained | Accepted | 2026-09-13 |
| [0003](0003-repo-wide-ipv4-addressing-plan.md) | Fix the IPv4 addressing plan before the first VPC | Accepted | 2026-09-13 |
| [0004](0004-intentional-cidr-overlap.md) | Reserve an intentional CIDR overlap for the PrivateLink experiment | Accepted | 2026-09-13 |
| [0005](0005-framework-free-configuration-module.md) | Keep the configuration module free of CDK types | Accepted | 2026-09-13 |
| [0006](0006-single-nat-gateway-by-default.md) | One NAT Gateway by default, parameterizable per deployment | Accepted | 2026-09-13 |
| [0007](0007-slash-24-subnet-mask.md) | Split the VPC into /24 subnets | Accepted | 2026-09-13 |
| [0008](0008-s3-gateway-endpoint.md) | Put the S3 gateway endpoint in the base network | Accepted | 2026-09-13 |
| [0009](0009-declare-dns-support-explicitly.md) | Declare DNS support explicitly | Accepted | 2026-09-13 |
| [0010](0010-resolve-the-deployment-environment-from-the-cli.md) | Resolve the deployment environment from the CLI, and fail without it | Accepted | 2026-09-13 |
| [0011](0011-name-stacks-by-module-before-the-first-deploy.md) | Name stacks by module, before the first deploy | Accepted (naming scheme superseded by 0014) | 2026-09-13 |
| [0012](0012-never-auto-assign-public-ipv4-addresses.md) | Never auto-assign public IPv4 addresses | Accepted | 2026-09-13 |
| [0013](0013-refuse-to-install-on-an-unsupported-node-version.md) | Refuse to install on an unsupported Node version | Accepted | 2026-09-13 |
| [0014](0014-one-stack-per-module.md) | One stack per module | Accepted | 2026-09-13 |
| [0015](0015-reference-security-groups-by-identity.md) | Reference security groups by identity, never by address | Accepted (external port parameterized by 0018) | 2026-09-13 |
| [0016](0016-ingress-only-while-egress-stays-open.md) | Ingress-only rules while egress stays open | Accepted | 2026-09-13 |
| [0017](0017-write-health-check-timings-out.md) | Write the health check and deregistration timings out, never inherit them | Accepted | 2026-09-14 |
| [0018](0018-the-certificate-is-optional.md) | The certificate is optional, and the public port is one decision | Accepted | 2026-09-14 |
| [0019](0019-shallow-health-check-at-the-balancer.md) | The balancer's health check is shallow; the dependency check is a separate path | Accepted (amended by 0029) | 2026-09-14 |
| [0020](0020-empty-target-groups-declare-their-target-type.md) | Empty target groups declare their target type | Accepted | 2026-09-14 |
| [0021](0021-listeners-never-open-their-own-security-group.md) | Listeners never open their own security group | Accepted | 2026-09-14 |
| [0022](0022-pin-the-tls-policy.md) | Pin the TLS policy on the public listener | Accepted | 2026-09-14 |
| [0023](0023-no-redirect-listener.md) | Port 80 stays shut when there is a certificate | Accepted | 2026-09-14 |
| [0024](0024-drop-invalid-header-fields.md) | Drop invalid header fields at the edge | Accepted | 2026-09-14 |
| [0025](0025-the-runtime-is-a-deployment-property.md) | The runtime is a deployment property, and the boot path is the measurement | **Superseded by 0031** | 2026-09-14 |
| [0026](0026-the-application-contract.md) | The application contract: no dependencies, bind 0.0.0.0, obey the target group | Accepted (amended by 0031) | 2026-09-14 |
| [0027](0027-user-data-terminates-systemd-owns-the-process.md) | User data terminates; systemd owns the process | Accepted | 2026-09-14 |
| [0028](0028-require-imdsv2.md) | Require IMDSv2, and nothing but Session Manager in the instance role | Accepted | 2026-09-14 |
| [0029](0029-the-deep-check-is-a-reachability-probe.md) | The deep check is a reachability probe, not a health check | Accepted (amends 0019) | 2026-09-14 |
| [0030](0030-instance-connect-endpoint-keeps-the-client-ip-off.md) | The Instance Connect Endpoint keeps the client IP off | Accepted | 2026-09-14 |
| [0031](0031-one-runtime-node.md) | One runtime: Node | Accepted (supersedes 0025) | 2026-09-14 |
| [0032](0032-module-2-own-stack.md) | Module 2 gets its own stack, and what that seam costs | Accepted | 2026-10-07 |
| [0033](0033-rule-number-bands.md) | Rule numbers come from bands and declaration slots, never from a counter | Accepted | 2026-10-07 |
| [0034](0034-ephemeral-range-rationale.md) | The ephemeral range serves the NAT gateway and the balancer, not the client | Accepted | 2026-10-07 |
| [0035](0035-the-flow-log-is-disposable-evidence.md) | The flow log is disposable evidence, not durable observability | Accepted | 2026-10-07 |
| [0036](0036-scripted-breakage-toggle.md) | `openEphemeralEgress` is a scripted-breakage toggle, not a hand edit | Accepted | 2026-10-07 |
| [0037](0037-three-stacks-and-weak-cross-region-references.md) | Module 3 is three stacks, joined by weak cross-region references | Accepted | 2026-12-25 |
| [0038](0038-no-nat-gateway-in-module-3.md) | No NAT Gateway in module 3 | Accepted | 2026-12-25 |
| [0039](0039-the-third-vpc-sits-in-b-region.md) | The third VPC sits in B's region | Accepted | 2026-12-25 |
| [0040](0040-module-3-pins-its-regions.md) | Module 3 pins its regions; the account still comes from the CLI | Accepted (narrows 0010 for module 3) | 2026-12-25 |
| [0041](0041-the-privatelink-provider-is-module-3s-vpc-a.md) | The PrivateLink provider is module 3's VPC A, in a stack of its own | Accepted | 2026-12-26 |
| [0042](0042-the-impossible-peering-is-measured-by-hand.md) | The impossible peering is measured by hand, never declared | Accepted | 2026-12-26 |
| [0043](0043-module-4-pins-its-region-to-vpc-a.md) | Module 4 pins its region to VPC A's, by reference | Accepted (extends 0040) | 2026-12-26 |
| [0044](0044-net-m1-egress-is-narrowed.md) | `Net-M1` egress is narrowed, through Systems Manager endpoints | Accepted — implemented, not yet deployed (revisits 0016) | 2026-12-26 |
| [0045](0045-the-s3-endpoint-policy-admits-the-package-repositories.md) | The S3 endpoint policy admits the package repositories | Accepted, corrected 2026-12-26 — implemented, not yet deployed (revisits 0008) | 2026-12-26 |
