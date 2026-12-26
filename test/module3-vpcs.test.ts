import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { IPV4_ADDRESS_PLAN, MODULE_3_NAME_PREFIX } from '../lib/config';
import { Module3Vpc, Module3VpcName } from '../lib/module3-vpcs';

/**
 * These assertions guard module 3's three VPCs, and each one catches a change that leaves the
 * template valid and the experiment wrong.
 *
 * docs/adr/0003-repo-wide-ipv4-addressing-plan.md
 * docs/adr/0037-three-stacks-and-weak-cross-region-references.md
 * docs/adr/0038-no-nat-gateway-in-module-3.md
 */

const NAMES: readonly Module3VpcName[] = ['a', 'b', 'c'];

/**
 * One VPC in a bare stack. The app carries the two `cdk.json` flags that change what a VPC
 * synthesizes, because `jest` never reads `cdk.json`: without them, a VPC that would deploy a
 * Lambda under the real CLI synthesizes clean here, and the no-Lambda assertion below would pass
 * for a reason that does not hold in production.
 */
function synthVpc(name: Module3VpcName): Template {
  const app = new cdk.App({
    context: {
      '@aws-cdk/core:defaultCrossStackReferences': 'weak',
      '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
    },
  });
  const stack = new cdk.Stack(app, `Vpc${name.toUpperCase()}`);
  new Module3Vpc(stack, 'Vpc', { name });

  return Template.fromStack(stack);
}

describe('module 3 VPCs', () => {
  test.each(NAMES)('VPC %s takes its range from the address plan', (name) => {
    // A literal at the point of use is a second source of truth, and ADR-0003 forbids it.
    synthVpc(name).hasResourceProperties('AWS::EC2::VPC', {
      CidrBlock: IPV4_ADDRESS_PLAN.module3[name],
    });
  });

  test('no VPC takes module 1’s range', () => {
    // The source lab's backend is on 10.0.0.0/16. Translated literally it collides with Net-M1,
    // and that collision would be read as module 4's deliberate one.
    for (const name of NAMES) {
      expect(IPV4_ADDRESS_PLAN.module3[name]).not.toBe(IPV4_ADDRESS_PLAN.module1.baseNetwork);
    }
  });

  test.each(NAMES)('VPC %s has no path to the internet, and nothing that bills for one', (name) => {
    // ADR-0038. A NAT reappearing is the lab's cost; an EIP reappearing is the lab's leak.
    const template = synthVpc(name);

    for (const type of [
      'AWS::EC2::NatGateway',
      'AWS::EC2::EIP',
      'AWS::EC2::InternetGateway',
      'AWS::EC2::VPCGatewayAttachment',
    ]) {
      template.resourceCountIs(type, 0);
    }
  });

  test.each(NAMES)('VPC %s has one isolated subnet and no routes of its own', (name) => {
    // One subnet, so each VPC has exactly one route table for the peering routes to land in.
    // No route at all yet: every route in module 3 is a peering route, declared deliberately,
    // and a default route here would give P1's orphaned reply somewhere to go.
    const template = synthVpc(name);

    template.resourceCountIs('AWS::EC2::Subnet', 1);
    template.hasResourceProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: false });
    template.resourceCountIs('AWS::EC2::RouteTable', 1);
    template.resourceCountIs('AWS::EC2::Route', 0);
  });

  test.each(NAMES)('VPC %s deploys no Lambda, even with the default-SG restriction flag on', (name) => {
    // `cdk.json` enables `restrictDefaultSecurityGroup`, which backs every VPC with a
    // Lambda-based custom resource. ADR-0037 keeps module 3 free of compute, so the VPC opts
    // out explicitly — and this test runs with the flag on to prove the opt-out wins.
    const template = synthVpc(name);

    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('Custom::VpcRestrictDefaultSG', 0);
  });

  test.each(NAMES)('VPC %s declares DNS support and hostnames rather than inheriting them', (name) => {
    // ADR-0009, and module 3 adds a reason: experiment A2 measures DNS across the peering.
    synthVpc(name).hasResourceProperties('AWS::EC2::VPC', {
      EnableDnsSupport: true,
      EnableDnsHostnames: true,
    });
  });

  test.each(NAMES)('VPC %s is named for its module and its letter', (name) => {
    synthVpc(name).hasResourceProperties('AWS::EC2::VPC', {
      Tags: Match.arrayWith([{ Key: 'Name', Value: `${MODULE_3_NAME_PREFIX}-vpc-${name}` }]),
    });
  });
});
