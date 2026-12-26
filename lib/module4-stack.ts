import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { IPV4_ADDRESS_PLAN, MODULE_3_PROBE, MODULE_4_ENDPOINT_SERVICE, MODULE_4_NAME_PREFIX } from './config';
import { Module3Probe } from './module3-probes';
import { Module3Vpc } from './module3-vpcs';
import { Module4Client } from './module4-client';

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

export interface Module4ConsumerStackProps extends cdk.StackProps {
  /** The provider's endpoint service, from `Net-M4-Provider`: its name is read, never written. */
  readonly endpointService: ec2.IVpcEndpointService;
}

/**
 * `Net-M4`, in VPC A's region. The consumer: a VPC on VPC A's range, byte for byte, and the
 * interface endpoint that reaches A's probe through PrivateLink anyway (ADR-0004).
 *
 * There is no route in this VPC but the local one, and there is no peering anywhere in module 4:
 * the impossible peering is a manual measurement (docs/adr/0042-the-impossible-peering-is-
 * measured-by-hand.md). The endpoint's network interface takes an address from this subnet, so
 * reaching the service needs no route toward A at all — which is the whole finding.
 */
export class Module4ConsumerStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly subnet: ec2.ISubnet;
  public readonly interfaceEndpoint: ec2.InterfaceVpcEndpoint;
  public readonly interfaceEndpointSecurityGroup: ec2.SecurityGroup;
  public readonly client: Module4Client;

  constructor(scope: Construct, id: string, props: Module4ConsumerStackProps) {
    super(scope, id, props);

    const port = MODULE_3_PROBE.port;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      // THE COLLISION IS INTENTIONAL: see IPV4_ADDRESS_PLAN.module4 and ADR-0004.
      ipAddresses: ec2.IpAddresses.cidr(IPV4_ADDRESS_PLAN.module4.deliberatelyOverlappingConsumer),

      /**
       * One zone, picked the way VPC A's was, so both land in the same zone in the same account:
       * an interface endpoint can only be placed where the load balancer has a node. Nothing
       * checks that by name at deploy; the run records the zone ID (plan §3).
       */
      maxAzs: 1,

      // No egress of any kind, as in module 3 (docs/adr/0038-no-nat-gateway-in-module-3.md).
      natGateways: 0,
      createInternetGateway: false,

      subnetConfiguration: [
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],

      // docs/adr/0009-declare-dns-support-explicitly.md. The endpoint's DNS name is how the
      // client reaches the service (experiment L2).
      enableDnsSupport: true,
      enableDnsHostnames: true,

      // Off, on module 3's reasoning: the flag's custom resource is a Lambda function per VPC.
      restrictDefaultSecurityGroup: false,
    });

    cdk.Tags.of(this.vpc).add('Name', `${MODULE_4_NAME_PREFIX}-vpc-consumer`);

    this.subnet = this.vpc.isolatedSubnets[0];

    this.client = new Module4Client(this, 'Client', { vpc: this.vpc, subnet: this.subnet });

    this.interfaceEndpointSecurityGroup = new ec2.SecurityGroup(this, 'InterfaceEndpointSecurityGroup', {
      vpc: this.vpc,
      description: 'Module 4 interface endpoint: the probe port from the client only',
      allowAllOutbound: false,
    });
    this.interfaceEndpointSecurityGroup.addIngressRule(
      this.client.securityGroup,
      ec2.Port.tcp(port),
      'Probe port from the client',
    );

    this.interfaceEndpoint = new ec2.InterfaceVpcEndpoint(this, 'InterfaceEndpoint', {
      vpc: this.vpc,
      // The provider's name, read across the stack boundary — never a written
      // `com.amazonaws.vpce…` string that could silently point at another service.
      service: new ec2.InterfaceVpcEndpointService(props.endpointService.vpcEndpointServiceName, port),
      subnets: { subnets: [this.subnet] },
      securityGroups: [this.interfaceEndpointSecurityGroup],
      // Ours, not the construct's default rule from the VPC range: that would admit all of
      // 10.1.0.0/16, which here means the consumer and nothing else, but says so less plainly.
      open: false,
      // An NLB-backed service has no private DNS name unless one is verified on it.
      privateDnsEnabled: false,
    });
  }
}
