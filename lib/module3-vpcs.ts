import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { IPV4_ADDRESS_PLAN, MODULE_3_NAME_PREFIX } from './config';

/** The three VPCs of module 3, by the letter the plan and the ADRs use for them. */
export type Module3VpcName = keyof typeof IPV4_ADDRESS_PLAN.module3;

export interface Module3VpcProps {
  /** Which VPC this is. The range comes from the address plan, never from the caller. */
  readonly name: Module3VpcName;
}

/**
 * One of module 3's VPCs: a range, one isolated subnet, and nothing else.
 *
 * Everything this construct leaves out is a decision. No NAT Gateway, no public subnet and no
 * internet gateway (docs/adr/0038-no-nat-gateway-in-module-3.md), so the only routes that will
 * ever exist in it are the peering routes module 3 declares on purpose — and a reply with no
 * peering route home has nowhere else to go, which is what experiment P1 measures.
 */
export class Module3Vpc extends Construct {
  public readonly vpc: ec2.Vpc;

  /** The single isolated subnet, where the probe and the Instance Connect Endpoint live. */
  public readonly subnet: ec2.ISubnet;

  constructor(scope: Construct, id: string, props: Module3VpcProps) {
    super(scope, id);

    const { name } = props;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(IPV4_ADDRESS_PLAN.module3[name]),

      /**
       * One zone, so one subnet and one route table. Nothing here is about availability: the
       * module proves reachability between VPCs, and a second zone would only double the route
       * tables every peering route has to be written into — six routes per peering instead of
       * one per side, with a missed one indistinguishable from P1's deliberate gap.
       */
      maxAzs: 1,

      // Zero, stated rather than implied by having no public subnet.
      // See docs/adr/0038-no-nat-gateway-in-module-3.md.
      natGateways: 0,
      createInternetGateway: false,

      subnetConfiguration: [
        {
          name: 'Isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          // The same mask module 1 uses (docs/adr/0007-slash-24-subnet-mask.md). The VPC is a
          // /16 holding one /24; the rest of the range stays unallocated rather than spent.
          cidrMask: 24,
        },
      ],

      // Both default to true. Declared because a default cannot defend itself
      // (docs/adr/0009-declare-dns-support-explicitly.md), and because experiment A2 measures
      // whether a private hostname resolves across the peering — with these off, it would fail
      // for a reason that has nothing to do with peering.
      enableDnsSupport: true,
      enableDnsHostnames: true,

      /**
       * Off, against `cdk.json`'s `restrictDefaultSecurityGroup: true`, and the reason is what
       * that flag deploys: a custom resource backed by a Lambda function and its role, in every
       * VPC. Module 3 declares no compute (docs/adr/0037-three-stacks-and-weak-cross-region-
       * references.md), and three VPCs would bring three functions.
       *
       * What is given up: the default security group keeps its stock rules — inbound from
       * itself, outbound to anywhere. Nothing in module 3 is attached to it; every probe and
       * endpoint gets its own group with rules by CIDR. A resource created later without an
       * explicit group would land in it, and that is the risk accepted here.
       */
      restrictDefaultSecurityGroup: false,
    });

    cdk.Tags.of(this.vpc).add('Name', `${MODULE_3_NAME_PREFIX}-vpc-${name}`);

    this.subnet = this.vpc.isolatedSubnets[0];
  }
}
