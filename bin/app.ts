#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { Module1Stack } from '../lib/module1-stack';
import { Module2Stack } from '../lib/module2-stack';
import { Module3ARoutesStack, Module3AStack, Module3BcStack } from '../lib/module3-stack';
import { Module4ConsumerStack, Module4ProviderStack } from '../lib/module4-stack';
import { MODULE_2_NACL, MODULE_3_PEERING, MODULE_3_REGIONS } from '../lib/config';
import { resolveEnvironment, resolvePinnedEnvironment } from '../lib/environment';

const app = new cdk.App();

/**
 * The second argument is the construct id, and for a stack directly under the app it becomes
 * the CloudFormation stack name verbatim. It is the one identifier in this file that cannot be
 * changed later: renaming a deployed stack does not rename it, it creates a second one and
 * leaves the first behind holding every resource.
 *
 * `Net-M1` names the module rather than the repository, because the repository will hold five
 * of these and `AwsNetworkFoundationsStack` would not distinguish any of them.
 *
 * The name stops at the module and does not continue into the layer. All five of module 1's
 * layers deploy into this one stack, so a `-Base` suffix would have been false from the moment
 * layer 2 landed — and by then it would have been permanent.
 *
 * See docs/adr/0014-one-stack-per-module.md, and
 * docs/adr/0011-name-stacks-by-module-before-the-first-deploy.md for the deadline itself.
 */
const m1 = new Module1Stack(app, 'Net-M1', {
  /**
   * The account and region this stack is specialized for, read from the credentials the CDK
   * CLI resolved rather than written here.
   *
   * An account id is not a secret, but it is reconnaissance material — enough to enumerate
   * role and bucket names — and this repository is meant to be read publicly. Resolving it
   * keeps it out of the history, and lets the same source deploy from any profile.
   *
   * Specifying `env` at all is what makes `maxAzs: 2` mean two concrete availability zones.
   * Without it the stack is environment-agnostic: zones become an `Fn::GetAZs` placeholder
   * chosen at deploy time and context lookups return dummy values.
   *
   * See docs/adr/0010-resolve-the-deployment-environment-from-the-cli.md.
   */
  env: resolveEnvironment(process.env),
});

/**
 * `Net-M2` — a from-scratch NACL over module 1's public subnets, plus the evidence flow log
 * that makes its ACCEPT/REJECT decisions measurable. Built from `m1`'s VPC and resolved public
 * port **by object reference**, not by a second `certificateArn` or a repeated `publicPort()`
 * call: see `Module2StackProps.publicPort` for what a second, independently-derived answer
 * would cost the moment the two drift. See docs/adr/0014-one-stack-per-module.md and
 * docs/adr/0032-module-2-own-stack.md.
 *
 * `deniedSources` and `openEphemeralEgress` thread `MODULE_2_NACL`'s own defaults through
 * explicitly rather than leaving them to `NetworkAcls`' internal fallback. Both already resolve
 * to the same value either way; writing them here is what makes E1 (editing `deniedSources`)
 * and E2 (`openEphemeralEgress: false`) one-line config edits in `lib/config.ts` instead of a
 * second place to remember this call exists.
 */
new Module2Stack(app, 'Net-M2', {
  vpc: m1.vpc,
  publicPort: m1.publicPort,
  deniedSources: MODULE_2_NACL.deniedSources,
  openEphemeralEgress: MODULE_2_NACL.openEphemeralEgress,
  env: resolveEnvironment(process.env),
});

/**
 * Module 3 — three VPCs in two regions, two peering connections, and the routes whose absence is
 * the experiment. Three stacks, because a stack is one region and the A↔B routes close a
 * reference cycle (docs/adr/0037-three-stacks-and-weak-cross-region-references.md).
 *
 * Each takes its region from `MODULE_3_REGIONS`, not from the CLI: the regions are the experiment,
 * and `CDK_DEFAULT_REGION` is not read for them (docs/adr/0040-module-3-pins-its-regions.md). The
 * account still comes from the CLI, as for modules 1 and 2.
 *
 * Every value passed between them crosses as a weak `Fn::GetStackOutput` — two of them across a
 * region. Nothing stops `Net-M3-A` being destroyed while the others still use it, and the
 * peering id is read by `Net-M3-A-Routes` once, at deploy: the deploy order is A → BC → A-Routes
 * and the destroy order is the reverse, and only the README holds that.
 */
const m3a = new Module3AStack(app, 'Net-M3-A', {
  env: resolvePinnedEnvironment(MODULE_3_REGIONS.a, process.env),
});

/**
 * `declareReturnRoute` threads `MODULE_3_PEERING`'s value through explicitly, for the reason
 * `Net-M2` threads `openEphemeralEgress`: experiment P1 is then a one-line edit in
 * `lib/config.ts`, not a second place to remember this call exists.
 */
const m3bc = new Module3BcStack(app, 'Net-M3-BC', {
  vpcA: m3a.vpcA.vpc,
  declareReturnRoute: MODULE_3_PEERING.declareReturnRoute,
  env: resolvePinnedEnvironment(MODULE_3_REGIONS.b, process.env),
});

const m3aRoutes = new Module3ARoutesStack(app, 'Net-M3-A-Routes', {
  subnetA: m3a.vpcA.subnet,
  peeringAb: m3bc.peeringAb.connection,
  env: resolvePinnedEnvironment(MODULE_3_REGIONS.a, process.env),
});

/**
 * The deploy order, declared rather than left to be inferred from the references above. Today
 * each reference already implies its edge; written out, the order survives a refactor that moves
 * a value and quietly drops the reference that implied it. It orders `cdk deploy` and
 * `cdk destroy` when the stacks are named together; a stack destroyed on its own is not checked
 * against the others, which is the gap ADR-0037 records and the README's order covers.
 */
m3bc.addDependency(m3a);
m3aRoutes.addDependency(m3bc);

/**
 * Module 4 — PrivateLink between two VPCs on the same range, where peering is impossible
 * (docs/adr/0004-intentional-cidr-overlap.md).
 *
 * The provider is module 3's VPC A, in a stack of its own so module 3's resources are never
 * edited (docs/adr/0041-the-privatelink-provider-is-module-3s-vpc-a.md). It reads VPC A, its
 * subnet, and A's probe as weak references, so `Net-M3-A` publishes an Output for each and is
 * updated, outputs only, when module 4 is first deployed.
 *
 * Both stacks take VPC A's region by reference, not the CLI's
 * (docs/adr/0043-module-4-pins-its-region-to-vpc-a.md). Deploy order is Net-M3-A → Net-M4-Provider
 * → Net-M4; destroy module 4 before module 3.
 *
 * Part 2 of module 4 (narrowed `Net-M1` egress, ADR-0044 and ADR-0045) edits `Net-M1` in place —
 * `lib/module1-endpoints.ts` and `lib/module1-security-groups.ts` — and adds no stack here.
 */
const m4Provider = new Module4ProviderStack(app, 'Net-M4-Provider', {
  vpcA: m3a.vpcA,
  probeA: m3a.probeA,
  env: resolvePinnedEnvironment(MODULE_3_REGIONS.a, process.env),
});

const m4 = new Module4ConsumerStack(app, 'Net-M4', {
  endpointService: m4Provider.endpointService,
  env: resolvePinnedEnvironment(MODULE_3_REGIONS.a, process.env),
});

// Declared, on the reasoning above for module 3's order.
m4Provider.addDependency(m3a);
m4.addDependency(m4Provider);
