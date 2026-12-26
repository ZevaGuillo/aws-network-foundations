import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { IPV4_ADDRESS_PLAN, MODULE_3_FLOW_LOGS, MODULE_3_PEERING, MODULE_3_REGIONS } from './config';
import { FlowLogs } from './module2-flow-logs';
import { Module3Peering, PeeringRoute } from './module3-peering';
import { Module3Probe } from './module3-probes';
import { Module3Vpc } from './module3-vpcs';

/**
 * `Net-M3-A`, in `MODULE_3_REGIONS.a`. VPC A alone: it knows nothing about B, which is what lets
 * B's stack reference it without a cycle.
 *
 * See docs/adr/0037-three-stacks-and-weak-cross-region-references.md.
 */
export class Module3AStack extends cdk.Stack {
  public readonly vpcA: Module3Vpc;
  public readonly probeA: Module3Probe;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    this.vpcA = new Module3Vpc(this, 'VpcA', { name: 'a' });
    this.probeA = new Module3Probe(this, 'ProbeA', { vpc: this.vpcA, name: 'a' });
  }
}

export interface Module3BcStackProps extends cdk.StackProps {
  /**
   * VPC A, by object reference from `Net-M3-A`. It lives in another region, so the CDK renders
   * every read of it as a weak `Fn::GetStackOutput` with a `Region` (ADR-0037). Required: this
   * stack requests the A↔B peering and cannot exist without the VPC it peers with.
   */
  readonly vpcA: ec2.IVpc;

  /**
   * Whether B routes back to A. `false` is experiment P1: A's request reaches B and B's reply
   * has no route home. Defaults to `MODULE_3_PEERING.declareReturnRoute`, which is `true` in
   * every committed version (docs/adr/0036-scripted-breakage-toggle.md).
   */
  readonly declareReturnRoute?: boolean;
}

/**
 * `Net-M3-BC`, in `MODULE_3_REGIONS.b`. VPCs B and C, and both peering connections.
 *
 * B requests both. That puts the stack that needs to know everything — A's VPC id, across the
 * region — on the side that can afford it, and leaves A's own route toward B for a third stack
 * in A's region, which is the shape that has no reference cycle (ADR-0037).
 *
 * C shares this stack because it shares B's region and lifecycle
 * (docs/adr/0039-the-third-vpc-sits-in-b-region.md).
 */
export class Module3BcStack extends cdk.Stack {
  public readonly vpcB: Module3Vpc;
  public readonly vpcC: Module3Vpc;
  public readonly peeringAb: Module3Peering;
  public readonly peeringBc: Module3Peering;
  public readonly probeB: Module3Probe;
  public readonly probeC: Module3Probe;
  public readonly flowLogB: FlowLogs;

  /** B↔C, both directions: the control that works in every run. */
  public readonly routeBToC: PeeringRoute;
  public readonly routeCToB: PeeringRoute;

  /** B's half of A↔B. Absent when `declareReturnRoute` is `false` — that absence is P1. */
  public readonly routeBToA?: PeeringRoute;

  constructor(scope: Construct, id: string, props: Module3BcStackProps) {
    super(scope, id, props);

    this.vpcB = new Module3Vpc(this, 'VpcB', { name: 'b' });
    this.vpcC = new Module3Vpc(this, 'VpcC', { name: 'c' });
    this.probeB = new Module3Probe(this, 'ProbeB', { vpc: this.vpcB, name: 'b' });
    this.probeC = new Module3Probe(this, 'ProbeC', { vpc: this.vpcC, name: 'c' });

    /**
     * The instrument of E3, on B because B is where P1's reply is generated and dropped: the log
     * should show A's SYN arriving as ACCEPT and no reply leaving. Module 2's construct, reused
     * with module 3's own evidence window (docs/adr/0035-the-flow-log-is-disposable-evidence.md).
     * Built in this stack, never through `vpc.addFlowLog()`, for the scoping reason that
     * construct's own comment records.
     */
    this.flowLogB = new FlowLogs(this, 'FlowLogB', {
      vpc: this.vpcB.vpc,
      retentionDays: MODULE_3_FLOW_LOGS.retentionDays,
      aggregationIntervalSeconds: MODULE_3_FLOW_LOGS.aggregationIntervalSeconds,
    });

    this.peeringAb = new Module3Peering(this, 'PeeringAb', {
      requester: this.vpcB.vpc,
      accepter: props.vpcA,
      accepterRegion: MODULE_3_REGIONS.a,
      pair: 'ab',
    });

    this.peeringBc = new Module3Peering(this, 'PeeringBc', {
      requester: this.vpcB.vpc,
      accepter: this.vpcC.vpc,
      accepterRegion: MODULE_3_REGIONS.c,
      pair: 'bc',
    });

    const { a, b, c } = IPV4_ADDRESS_PLAN.module3;

    // B↔C, both directions: the control. It works in every run, so a failure elsewhere cannot be
    // blamed on the probes or the security groups.
    this.routeBToC = new PeeringRoute(this, 'RouteBToC', {
      subnet: this.vpcB.subnet,
      destination: c,
      peering: this.peeringBc.connection,
    });
    this.routeCToB = new PeeringRoute(this, 'RouteCToB', {
      subnet: this.vpcC.subnet,
      destination: b,
      peering: this.peeringBc.connection,
    });

    // B's half of A↔B. A's half is in Net-M3-A-Routes, because A's route table is in A's region.
    if (props.declareReturnRoute ?? MODULE_3_PEERING.declareReturnRoute) {
      this.routeBToA = new PeeringRoute(this, 'RouteBToA', {
        subnet: this.vpcB.subnet,
        destination: a,
        peering: this.peeringAb.connection,
      });
    }

    // There is no route from anywhere toward A↔C's ranges through anything else, and there
    // cannot be: there is no A↔C connection to name as a target. That is experiment P2.
  }
}

export interface Module3ARoutesStackProps extends cdk.StackProps {
  /** VPC A's subnet, from `Net-M3-A` — same region, a weak same-region reference. */
  readonly subnetA: ec2.ISubnet;

  /** The A↔B connection, from `Net-M3-BC` — across the region seam (ADR-0037). */
  readonly peeringAb: ec2.CfnVPCPeeringConnection;
}

/**
 * `Net-M3-A-Routes`, in `MODULE_3_REGIONS.a`. One route: A toward B through A↔B.
 *
 * Its own stack because it is the one value that closes the cycle. It needs the peering id, which
 * exists only once `Net-M3-BC` has requested the connection; `Net-M3-BC` needs A's VPC id, which
 * exists only once `Net-M3-A` has created the VPC. Three stacks, deployed A → BC → A-Routes.
 *
 * The peering id is read when this stack deploys and not tracked afterwards. A change to
 * `Net-M3-BC` that replaces the connection is complete only once this stack has been deployed
 * again (docs/adr/0037-three-stacks-and-weak-cross-region-references.md).
 */
export class Module3ARoutesStack extends cdk.Stack {
  public readonly routeAToB: PeeringRoute;

  constructor(scope: Construct, id: string, props: Module3ARoutesStackProps) {
    super(scope, id, props);

    this.routeAToB = new PeeringRoute(this, 'RouteAToB', {
      subnet: props.subnetA,
      destination: IPV4_ADDRESS_PLAN.module3.b,
      peering: props.peeringAb,
    });
  }
}
