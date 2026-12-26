import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { MODULE_4_CLIENT, MODULE_4_NAME_PREFIX } from './config';

export interface Module4ClientProps {
  readonly vpc: ec2.IVpc;

  /** The subnet the client and its Instance Connect Endpoint live in. */
  readonly subnet: ec2.ISubnet;
}

/**
 * The consumer's client: an instance that runs `curl` against the interface endpoint, and the
 * Instance Connect Endpoint that is the only way in.
 *
 * Module 3's probe minus the server, written as its own construct rather than a generalisation
 * of `Module3Probe`, so module 3 is never edited for module 4 (docs/plans/module4-privatelink.md
 * §11, question 6). The shape — IMDSv2, no Session Manager, SSH only from the endpoint's group —
 * is module 3's, on module 3's reasons.
 */
export class Module4Client extends Construct {
  public readonly instance: ec2.Instance;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly instanceConnectEndpoint: ec2.CfnInstanceConnectEndpoint;
  public readonly endpointSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: Module4ClientProps) {
    super(scope, id);

    const { vpc, subnet } = props;

    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'Module 4 client: SSH from its Instance Connect Endpoint only',
      // Egress stays open on module 1's reasoning
      // (docs/adr/0016-ingress-only-while-egress-stays-open.md). It reaches nothing outside the
      // subnet: the consumer VPC has no route but its own local one.
      allowAllOutbound: true,
    });

    this.instance = new ec2.Instance(this, 'Instance', {
      vpc,
      vpcSubnets: { subnets: [subnet] },
      instanceType: new ec2.InstanceType(MODULE_4_CLIENT.instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: this.securityGroup,

      // docs/adr/0028-require-imdsv2.md.
      requireImdsv2: true,

      // No path to the Systems Manager endpoints, as in module 3 (ADR-0038); the Instance Connect
      // Endpoint is the only way in.
      ssmSessionPermissions: false,
    });

    cdk.Tags.of(this.instance).add('Name', `${MODULE_4_NAME_PREFIX}-client`);

    this.endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc,
      description: 'Module 4 Instance Connect Endpoint: a source for SSH, accepts nothing itself',
      allowAllOutbound: true,
    });

    // By identity: both groups are in this VPC and this stack
    // (docs/adr/0015-reference-security-groups-by-identity.md).
    this.securityGroup.addIngressRule(this.endpointSecurityGroup, ec2.Port.SSH, 'Instance Connect');

    this.instanceConnectEndpoint = new ec2.CfnInstanceConnectEndpoint(this, 'Endpoint', {
      subnetId: subnet.subnetId,
      securityGroupIds: [this.endpointSecurityGroup.securityGroupId],
      // Declared, not inherited (docs/adr/0030-instance-connect-endpoint-keeps-the-client-ip-off.md).
      preserveClientIp: false,
      tags: [{ key: 'Name', value: `${MODULE_4_NAME_PREFIX}-eice` }],
    });
  }
}
