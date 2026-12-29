import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface ServiceEndpointsProps {
  readonly vpc: ec2.IVpc;

  /** The group the interface endpoints wear: `SecurityGroups.endpoints`. */
  readonly securityGroup: ec2.ISecurityGroup;
}

/**
 * Module 4 Part 2 — the AWS services `Net-M1` reaches without the internet.
 *
 * Interface endpoints for `ssm` and `ssmmessages`, in every private subnet, with private DNS on.
 * They are what makes narrowed egress survivable: the agent keeps resolving the public service
 * names, private DNS answers with these endpoints' addresses, and the tiers' only HTTPS rule to
 * Systems Manager names this group (docs/adr/0044-net-m1-egress-is-narrowed.md).
 *
 * No `ec2messages`: SSM Agent 3.3.40.0 and later uses `ssmmessages` whenever it is available.
 * An older agent on the AMI would still need it; the N0 run records the agent version.
 *
 * Cost, stated where it is paid: two endpoints in two zones is four endpoint-hours per hour,
 * about $0.04/hour at the date of ADR-0044, plus data processed.
 */
export class ServiceEndpoints extends Construct {
  public readonly ssm: ec2.InterfaceVpcEndpoint;
  public readonly ssmMessages: ec2.InterfaceVpcEndpoint;

  constructor(scope: Construct, id: string, props: ServiceEndpointsProps) {
    super(scope, id);

    const { vpc, securityGroup } = props;

    const common = {
      vpc,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [securityGroup],
      // Without it the endpoints exist and are never resolved: the agent goes to the public
      // name, which narrowed egress drops, and the session never opens.
      privateDnsEnabled: true,
      // The group's own rules decide who reaches the endpoints. The construct's default would
      // add 443 from the whole VPC range, which includes both balancers.
      open: false,
    };

    this.ssm = new ec2.InterfaceVpcEndpoint(this, 'Ssm', {
      ...common,
      service: ec2.InterfaceVpcEndpointAwsService.SSM,
    });

    this.ssmMessages = new ec2.InterfaceVpcEndpoint(this, 'SsmMessages', {
      ...common,
      service: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
    });
  }
}
