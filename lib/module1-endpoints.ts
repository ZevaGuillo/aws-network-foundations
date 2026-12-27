import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface ServiceEndpointsProps {
  readonly vpc: ec2.IVpc;

  /** The group the interface endpoints wear: `SecurityGroups.endpoints`. */
  readonly securityGroup: ec2.ISecurityGroup;

  /** The S3 gateway endpoint layer 1 created (docs/adr/0008). This construct gives it a policy. */
  readonly s3Gateway: ec2.GatewayVpcEndpoint;
}

/**
 * The Amazon Linux 2023 package repository bucket of a region. The suffix is fixed by Amazon
 * Linux; the region is the deployment's, which for `Net-M1` is the CLI's.
 */
export function amazonLinuxRepositoryBucket(region: string): string {
  return `al2023-repos-${region}-de612dc2`;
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
 *
 * It also gives the existing S3 gateway endpoint its policy
 * (docs/adr/0045-the-s3-endpoint-policy-admits-the-package-repositories.md).
 */
export class ServiceEndpoints extends Construct {
  public readonly ssm: ec2.InterfaceVpcEndpoint;
  public readonly ssmMessages: ec2.InterfaceVpcEndpoint;

  constructor(scope: Construct, id: string, props: ServiceEndpointsProps) {
    super(scope, id);

    const { vpc, securityGroup, s3Gateway } = props;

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

    /**
     * The S3 endpoint policy: one bucket, read-only, and nothing else.
     *
     * The one bucket is Amazon Linux 2023's package repository, because the instances install
     * their runtime from it at every boot through this endpoint. A policy without it hangs
     * `dnf install -y nodejs` on every new instance, and nothing names the policy. Every other
     * bucket is denied by omission — the `AccessDenied` the N2 run measures. There is no
     * separate demonstration bucket (correction on ADR-0045, 2026-12-26).
     *
     * Any principal, because `dnf` reads the repository anonymously; what the policy limits is
     * the bucket, not the caller. The name is built from the stack's region, never a literal:
     * a literal `us-east-1` would work there and break every boot anywhere else.
     *
     * Static analysis (Sonar S6270) reads `AnyPrincipal` as "public access". That holds for a
     * resource policy such as a bucket policy; a gateway endpoint policy grants nothing. It only
     * narrows what traffic leaving this VPC through the endpoint may reach, on top of IAM and the
     * bucket's own policy. Hence the suppression on the line below.
     */
    const stack = cdk.Stack.of(this);
    const bucketArn = `arn:${stack.partition}:s3:::${amazonLinuxRepositoryBucket(stack.region)}`;
    s3Gateway.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()], // NOSONAR: endpoint policy, not a resource policy (see above)
        actions: ['s3:GetObject', 's3:ListBucket'],
        resources: [bucketArn, `${bucketArn}/*`],
      }),
    );
  }
}
