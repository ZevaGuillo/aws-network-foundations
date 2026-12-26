import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { MODULE_3_REGIONS } from './config';
import { Module3Peering } from './module3-peering';
import { Module3Vpc } from './module3-vpcs';

/**
 * `Net-M3-A`, in `MODULE_3_REGIONS.a`. VPC A alone: it knows nothing about B, which is what lets
 * B's stack reference it without a cycle.
 *
 * See docs/adr/0037-three-stacks-and-weak-cross-region-references.md.
 */
export class Module3AStack extends cdk.Stack {
  public readonly vpcA: Module3Vpc;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    this.vpcA = new Module3Vpc(this, 'VpcA', { name: 'a' });
  }
}

export interface Module3BcStackProps extends cdk.StackProps {
  /**
   * VPC A, by object reference from `Net-M3-A`. It lives in another region, so the CDK renders
   * every read of it as a weak `Fn::GetStackOutput` with a `Region` (ADR-0037). Required: this
   * stack requests the A↔B peering and cannot exist without the VPC it peers with.
   */
  readonly vpcA: ec2.IVpc;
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

  constructor(scope: Construct, id: string, props: Module3BcStackProps) {
    super(scope, id, props);

    this.vpcB = new Module3Vpc(this, 'VpcB', { name: 'b' });
    this.vpcC = new Module3Vpc(this, 'VpcC', { name: 'c' });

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
  }
}
