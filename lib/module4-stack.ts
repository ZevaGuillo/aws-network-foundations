import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { MODULE_3_PROBE, MODULE_4_ENDPOINT_SERVICE, MODULE_4_NAME_PREFIX } from './config';
import { Module3Probe } from './module3-probes';
import { Module3Vpc } from './module3-vpcs';

export interface Module4ProviderStackProps extends cdk.StackProps {
  /** Module 3's VPC A, from `Net-M3-A`. Same region, so every read of it is a weak reference. */
  readonly vpcA: Module3Vpc;

  /** A's probe, from `Net-M3-A`: the service PrivateLink publishes, used unchanged. */
  readonly probeA: Module3Probe;
}

/**
 * `Net-M4-Provider`, in VPC A's region. The provider side of PrivateLink, inside module 3's VPC A
 * and outside module 3's stacks (docs/adr/0041-the-privatelink-provider-is-module-3s-vpc-a.md).
 *
 * The provider has to be A: the consumer reuses A's range byte for byte, and PrivateLink between
 * two ranges that do not overlap would prove nothing about overlap (ADR-0004).
 *
 * Every value read from A is a weak reference, so `Net-M3-A` publishes an Output for each and is
 * updated when this stack is first deployed. Its resources never change; the module 3 guard in
 * test/module4-provider.test.ts holds that (note on ADR-0041).
 */
export class Module4ProviderStack extends cdk.Stack {
  public readonly loadBalancer: elbv2.NetworkLoadBalancer;
  public readonly loadBalancerSecurityGroup: ec2.SecurityGroup;
  public readonly endpointService: ec2.VpcEndpointService;

  constructor(scope: Construct, id: string, props: Module4ProviderStackProps) {
    super(scope, id, props);

    const { vpcA, probeA } = props;
    const port = MODULE_3_PROBE.port;

    /**
     * A's subnet range, where the load balancer's nodes take their addresses. A literal at
     * synthesis (the VPC carves it from the address plan), so rules written with it reference
     * nothing in `Net-M3-A`.
     */
    const subnetACidr = vpcA.subnet.ipv4CidrBlock;

    /**
     * The load balancer's group. It exists because a group can only be attached when the load
     * balancer is created; it filters nothing PrivateLink sends, because enforcement is off below.
     * It accepts nothing, and sends the probe port to A's subnet and nowhere else — the listener's
     * traffic and its health checks both go there.
     */
    this.loadBalancerSecurityGroup = new ec2.SecurityGroup(this, 'LoadBalancerSecurityGroup', {
      vpc: vpcA.vpc,
      description: 'Module 4 provider NLB: sends the probe port to VPC A subnet, accepts nothing',
      allowAllOutbound: false,
    });
    this.loadBalancerSecurityGroup.addEgressRule(ec2.Peer.ipv4(subnetACidr), ec2.Port.tcp(port), 'Probe port to VPC A subnet');

    this.loadBalancer = new elbv2.NetworkLoadBalancer(this, 'LoadBalancer', {
      vpc: vpcA.vpc,
      vpcSubnets: { subnets: [vpcA.subnet] },
      internetFacing: false,
      securityGroups: [this.loadBalancerSecurityGroup],

      /**
       * Off, written out because `on` is the default. With it on, the load balancer evaluates
       * its inbound rules against the consumer's private address — `10.1.0.x`, which no rule can
       * tell apart from A's own hosts. AWS names overlapping consumers as the reason to turn it
       * off. Experiment L5 measures the alternative (ADR-0041).
       */
      enforceSecurityGroupInboundRulesOnPrivateLinkTraffic: false,
    });

    cdk.Tags.of(this.loadBalancer).add('Name', `${MODULE_4_NAME_PREFIX}-nlb`);

    const listener = this.loadBalancer.addListener('Listener', {
      port,
      protocol: elbv2.Protocol.TCP,
    });

    listener.addTargets('Probe', {
      port,
      protocol: elbv2.Protocol.TCP,
      targets: [new targets.InstanceTarget(probeA.instance, port)],
    });

    /**
     * The one rule written into A: the probe admits its port from A's subnet, where the load
     * balancer's nodes live. By CIDR, because with enforcement off AWS's guidance is that the
     * target admits the load balancer's private addresses rather than its group. Declared here,
     * on the imported group, so the rule belongs to this stack and `Net-M3-A`'s resources stay as
     * they are (ADR-0041).
     *
     * It admits A's whole subnet, not only the load balancer: in practice the probe, its Instance
     * Connect Endpoint and the load balancer's nodes. A host added there later would be admitted
     * too — the consequence ADR-0041 records.
     */
    new ec2.CfnSecurityGroupIngress(this, 'ProbeIngressFromLoadBalancer', {
      groupId: probeA.securityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: port,
      toPort: port,
      cidrIp: subnetACidr,
      description: 'Probe port from the module 4 NLB nodes in VPC A subnet',
    });

    /**
     * The service. Who may connect is decided here, by the allowed principals: the deploying
     * account, as a pseudo parameter so no account id is written into the template
     * (docs/adr/0010-resolve-the-deployment-environment-from-the-cli.md).
     */
    this.endpointService = new ec2.VpcEndpointService(this, 'EndpointService', {
      vpcEndpointServiceLoadBalancers: [this.loadBalancer],
      acceptanceRequired: MODULE_4_ENDPOINT_SERVICE.acceptanceRequired,
      allowedPrincipals: [new iam.AccountPrincipal(cdk.Aws.ACCOUNT_ID)],
    });
  }
}
