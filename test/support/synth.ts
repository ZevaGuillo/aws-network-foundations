import * as cdk from 'aws-cdk-lib/core';
import { Template } from 'aws-cdk-lib/assertions';
import { Module1Stack, Module1StackProps } from '../../lib/module1-stack';
import { Module2Stack, Module2StackProps } from '../../lib/module2-stack';
import { Module3ARoutesStack, Module3AStack, Module3BcStack } from '../../lib/module3-stack';
import { Module4ConsumerStack, Module4ProviderStack } from '../../lib/module4-stack';
import { MODULE_3_REGIONS } from '../../lib/config';

export interface Synthesized {
  /** Needed for annotation assertions, which read the construct tree rather than the template. */
  readonly stack: Module1Stack;
  readonly template: Template;
}

/**
 * Synthesizes the stack **environment-agnostic**, which is the mode
 * docs/adr/0010-resolve-the-deployment-environment-from-the-cli.md exists to prevent. The
 * deliberate exception is worth stating, because it is the first thing to look wrong here.
 *
 * No `env` is passed, so `resolveEnvironment` is never called and availability zones render as
 * `Fn::Select[n, Fn::GetAZs '']` rather than `us-east-1a` and `us-east-1b`. That is on purpose:
 * a test suite that required credentials would be a test suite most readers cannot run, and
 * ADR-0010's argument is about what gets *deployed*, not about what gets asserted.
 *
 * It is safe only because no assertion depends on a concrete zone. They count subnets, match
 * CIDR masks, follow route tables, walk the security group chain and compare configuration
 * values — all of which are identical in both modes.
 *
 * **The day one does depend on a zone, this helper has to take a fixed test environment**
 * (`env: { account: '123456789012', region: 'us-east-1' }`), because an `Fn::GetAZs` token
 * cannot be asserted against. The same applies to anything region-dependent: see the service
 * name in the S3 endpoint test, which is an `Fn::Join` here and a plain string once an
 * environment is pinned.
 *
 * Returns the stack alongside the template because `Annotations.fromStack` needs the construct
 * tree — the security group suite asserts on warnings, which never reach the template.
 */
export function synth(props?: Module1StackProps): Synthesized {
  const app = new cdk.App();
  const stack = new Module1Stack(app, 'TestStack', props);

  return { stack, template: Template.fromStack(stack) };
}

export interface SynthesizedModule2 {
  /** For "module 1 is untouched" assertions — compared against `synth()`'s own template. */
  readonly module1: Module1Stack;
  readonly stack: Module2Stack;
  readonly template: Template;
}

/**
 * Module 2 cannot be synthesized alone: its required props, `vpc` and `publicPort`, are object
 * references into a real `Module1Stack`. A generic `synth<T>(ctor, props)` is not a
 * generalisation of `synth()` above — it would push this two-stack wiring into every module 2
 * test file, the exact duplication this helper exists to prevent. `synth()` keeps its name,
 * signature and return type; this is an addition, not a rename.
 *
 * The default wiring — `vpc: module1.vpc`, `publicPort: module1.publicPort` — is the production
 * wiring from `bin/app.ts`, so a test exercising the real seam needs no `props` at all. `props`
 * stays a `Partial<Module2StackProps>` so a test can override `publicPort` on its own without
 * touching module 1 — the shape a future mutation test (certificate set, port left at 80) needs
 * to exist and be shown to turn a NACL suite red.
 *
 * Both stacks stay environment-agnostic, on the same exception `synth()` documents above.
 * **Open question, carried from design**: whether CDK permits a cross-stack reference between
 * two environment-agnostic stacks in one `App` is expected to work and is exercised the moment
 * a later construct reads a token off `vpc` (e.g. `vpc.vpcId`) into a resource property. If
 * that ever throws, the fix is a fixed test environment on both stacks —
 * `env: { account: '123456789012', region: 'us-east-1' }` — the same fallback `synth()` already
 * documents for a zone-dependent assertion.
 */
export function synthModule2(
  props?: Partial<Module2StackProps>,
  module1Props?: Module1StackProps,
): SynthesizedModule2 {
  const app = new cdk.App({
    /**
     * Mirrors `cdk.json`'s `@aws-cdk/core:defaultCrossStackReferences: "weak"` (ADR-0014).
     * `jest` never loads `cdk.json` — only the real `cdk` CLI does — so without this, resolving
     * `vpc.vpcId`/`subnetId` across the `Net-M1`/`Net-M2` seam hits CDK's own unconfigured-
     * strength warning (`crossStackReferencesDefaultStrong`) on every test that touches it. That
     * warning is a test-harness artifact, not a real one: the production `cdk synth` this app
     * mirrors already has the flag from `cdk.json`. Omitting it here would make
     * `Annotations.fromStack(Net-M2)` fail for a reason that cannot happen in the real deploy.
     */
    context: { '@aws-cdk/core:defaultCrossStackReferences': 'weak' },
  });
  const module1 = new Module1Stack(app, 'TestStackM1', module1Props);
  const stack = new Module2Stack(app, 'TestStackM2', {
    vpc: module1.vpc,
    publicPort: module1.publicPort,
    ...props,
  });

  return { module1, stack, template: Template.fromStack(stack) };
}

export interface SynthesizedModule3 {
  readonly a: Module3AStack;
  readonly bc: Module3BcStack;
  readonly aRoutes: Module3ARoutesStack;
  readonly templates: { readonly a: Template; readonly bc: Template; readonly aRoutes: Template };
}

export interface SynthModule3Options {
  /** Passed to `Module3BcStack`; omitted means the stack's own default, as in `bin/app.ts`. */
  readonly declareReturnRoute?: boolean;
}

/**
 * Module 3's stacks, wired as `bin/app.ts` wires them, in their pinned regions.
 *
 * Unlike `synth()` and `synthModule2()`, these stacks are **not** environment-agnostic, and
 * cannot be: a cross-region reference needs both regions resolved at synthesis, which is the
 * whole of docs/adr/0040-module-3-pins-its-regions.md. The account is a fixed placeholder for the
 * same reason `resolveEnvironment`'s tests use one.
 *
 * The app carries the `cdk.json` flags that change what module 3 synthesizes, because `jest`
 * never reads `cdk.json`: `weak` references (ADR-0014, ADR-0037) and the default-security-group
 * restriction whose Lambda the VPCs opt out of (ADR-0037).
 */
export function synthModule3(options: SynthModule3Options = {}): SynthesizedModule3 {
  const app = module3App();
  const stacks = buildModule3(app, options);
  return { ...stacks, templates: module3Templates(stacks) };
}

const TEST_ACCOUNT = '123456789012';

function module3App(): cdk.App {
  return new cdk.App({
    context: {
      '@aws-cdk/core:defaultCrossStackReferences': 'weak',
      '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
    },
  });
}

function module3Templates(stacks: Pick<SynthesizedModule3, 'a' | 'bc' | 'aRoutes'>): SynthesizedModule3['templates'] {
  return {
    a: Template.fromStack(stacks.a),
    bc: Template.fromStack(stacks.bc),
    aRoutes: Template.fromStack(stacks.aRoutes),
  };
}

/**
 * Module 3's stacks under the same ids in every helper, because a weak reference names its
 * producing stack: the module 3 guard compares these templates with and without module 4, and the
 * comparison is only meaningful if the stack names are the same.
 */
function buildModule3(app: cdk.App, options: SynthModule3Options): Pick<SynthesizedModule3, 'a' | 'bc' | 'aRoutes'> {
  const account = TEST_ACCOUNT;
  const a = new Module3AStack(app, 'TestStackM3A', {
    env: { account, region: MODULE_3_REGIONS.a },
  });
  const bc = new Module3BcStack(app, 'TestStackM3BC', {
    env: { account, region: MODULE_3_REGIONS.b },
    vpcA: a.vpcA.vpc,
    ...(options.declareReturnRoute === undefined
      ? {}
      : { declareReturnRoute: options.declareReturnRoute }),
  });
  const aRoutes = new Module3ARoutesStack(app, 'TestStackM3ARoutes', {
    env: { account, region: MODULE_3_REGIONS.a },
    subnetA: a.vpcA.subnet,
    peeringAb: bc.peeringAb.connection,
  });

  return { a, bc, aRoutes };
}

export interface SynthesizedModule4 {
  /** Module 3's stacks as they synthesize with module 4 in the same app — for the guard. */
  readonly module3: SynthesizedModule3;
  readonly provider: Module4ProviderStack;
  readonly consumer: Module4ConsumerStack;
  readonly templates: { readonly provider: Template; readonly consumer: Template };
}

/**
 * Module 4 on top of module 3, wired as `bin/app.ts` wires them, in VPC A's pinned region
 * (docs/adr/0043-module-4-pins-its-region-to-vpc-a.md). Module 3 is built in the same app because
 * the provider references VPC A by object, and because the module 3 guard needs module 3's
 * templates as they are once module 4 exists.
 */
export function synthModule4(): SynthesizedModule4 {
  const app = module3App();
  const m3 = buildModule3(app, {});
  const provider = new Module4ProviderStack(app, 'TestStackM4Provider', {
    env: { account: TEST_ACCOUNT, region: MODULE_3_REGIONS.a },
    vpcA: m3.a.vpcA,
    probeA: m3.a.probeA,
  });
  const consumer = new Module4ConsumerStack(app, 'TestStackM4', {
    env: { account: TEST_ACCOUNT, region: MODULE_3_REGIONS.a },
    endpointService: provider.endpointService,
  });

  return {
    module3: { ...m3, templates: module3Templates(m3) },
    provider,
    consumer,
    templates: { provider: Template.fromStack(provider), consumer: Template.fromStack(consumer) },
  };
}
