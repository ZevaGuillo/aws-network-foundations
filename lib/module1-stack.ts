import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { MODULE_1_NETWORK } from './config';
import { SecurityGroups, publicPort } from './module1-security-groups';
import { LoadBalancers } from './module1-load-balancers';
import { Compute } from './module1-compute';
import { ServiceEndpoints } from './module1-endpoints';

export interface Module1StackProps extends cdk.StackProps {
  /**
   * Number of NAT Gateways. Defaults to MODULE_1_NETWORK.natGateways.
   *
   * This is the only network value exposed as a property, because it is the only one that
   * changes the bill from one deployment to the next. Everything else stays in config, where
   * it is reviewed once. See docs/adr/0006-single-nat-gateway-by-default.md.
   */
  readonly natGateways?: number;

  /**
   * ACM certificate ARN for the external listener. Absent - the default - means the external
   * balancer listens on plain HTTP.
   *
   * The second property on this stack, and it earns the place on the same rule as the first: a
   * value becomes a property when it changes what a given deployment *is*. This one decides
   * whether the repository can be deployed at all by someone who owns no domain, which is what
   * docs/adr/0002-self-contained-repository.md promised.
   *
   * See docs/adr/0018-the-certificate-is-optional.md.
   */
  readonly certificateArn?: string;
}

/**
 * Module 1 — the whole module, in one stack.
 *
 * Layer 1 is the base network: a VPC across two availability zones with public and private
 * subnets, the private ones carrying egress so instances can install packages at boot.
 * Layer 2 is the trust chain: five security groups naming each other by identity.
 * Layer 3 is the balancers: two Application Load Balancers and the target groups behind them.
 * Layer 4 is the application: two launch templates, one instance per tier, and the way in.
 *
 * Layer 5 — auto scaling — lands here too. One stack per module, decided in
 * docs/adr/0014-one-stack-per-module.md, which is also why the class is
 * named for the module rather than for any one layer inside it.
 *
 * The decisions behind every value here are recorded in docs/adr/. Comments below state the
 * why and the cost at the point of use; the records hold the alternatives and the full
 * argument.
 */
export class Module1Stack extends cdk.Stack {
  /** Consumed by module 1's later layers, and by modules 2 and 5. */
  public readonly vpc: ec2.Vpc;

  /** Consumed by layers 3 through 5, which attach balancers and instances to these groups. */
  public readonly securityGroups: SecurityGroups;

  /** Consumed by layers 4 and 5, which register targets into its target groups. */
  public readonly loadBalancers: LoadBalancers;

  /** Consumed by layer 5, which replaces the fixed instances with auto scaling groups. */
  public readonly compute: Compute;

  /** Module 4 Part 2: the Systems Manager interface endpoints (docs/adr/0044). */
  public readonly serviceEndpoints: ServiceEndpoints;

  /**
   * The port the external listener actually bound: 80 with no certificate, 443 with one.
   *
   * A synth-time TypeScript number, assigned from the exact same `publicPort()` call that
   * feeds `SecurityGroups` below — a third reader of one decision, not a second ternary. It
   * renders as a literal wherever it is read, so it crosses the module 2 stack seam as a plain
   * number and generates no cross-stack reference.
   *
   * Module 2's NACL is that third reader. The cost of a wrong value here is not a CDK error:
   * a NACL ingress rule hardcoded to tcp/80 against a 443 listener still synthesizes, still
   * deploys, and blackholes every request with a stateless REJECT that names neither the
   * listener nor the security group. See docs/adr/0018-the-certificate-is-optional.md.
   */
  public readonly publicPort: number;

  constructor(scope: Construct, id: string, props?: Module1StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(MODULE_1_NETWORK.vpcCidr),

      // Pinned, never inferred. The CDK defaults to three availability zones, and it creates
      // one NAT Gateway per zone — see the next property for what that costs.
      maxAzs: MODULE_1_NETWORK.azCount,

      /**
       * The most expensive line in this module, stated as a number rather than inherited.
       *
       * A NAT Gateway costs $0.045/hour just to exist — about $32/month — plus $0.045/GB
       * processed. The default is one per availability zone, so `new ec2.Vpc(this, 'Vpc')`
       * with no arguments provisions three: roughly $96/month, from a line of code containing
       * no numbers at all. Writing less code is what makes it expensive.
       *
       * What one NAT Gateway gives up, and both are real:
       *
       *   - Availability-zone fault isolation for egress. The NAT sits in one zone. If that
       *     zone fails, the private subnet in the healthy zone also loses outbound internet,
       *     because its route still points at a gateway that is gone. Two AZs with one NAT is
       *     not two-AZ for egress.
       *   - Free intra-AZ egress. Traffic from the zone without the NAT crosses zones to reach
       *     it, adding $0.01/GB in each direction on top of the NAT's own processing charge.
       *     Past enough volume the cheap NAT is the expensive one.
       *
       * One is right for infrastructure that is deployed, measured and destroyed the same day.
       * Production traffic gets one per zone. See
       * docs/adr/0006-single-nat-gateway-by-default.md.
       */
      natGateways: props?.natGateways ?? MODULE_1_NETWORK.natGateways,

      /**
       * Both already default to true, so these two lines change nothing that CloudFormation
       * will see. They are here because a default cannot defend itself.
       *
       * Private DNS on VPC interface endpoints requires both enabled — that mechanism is what
       * lets an endpoint take over a service's normal DNS name inside the VPC, which is the
       * whole premise of module 4. Nothing in this layer depends on them, so they look inert
       * and get switched off by someone tightening configuration. The cost of that is a
       * silent one: the endpoint still creates successfully, resolution simply does not
       * happen, and the symptom shows up modules away from the cause.
       *
       * See docs/adr/0009-declare-dns-support-explicitly.md.
       */
      enableDnsHostnames: true,
      enableDnsSupport: true,

      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,

          /**
           * The CDK defaults this to `true` on public subnets, which means anything launched
           * here receives a public IPv4 address without anyone asking for one.
           *
           * Nothing in this layer changes: every instance in this architecture goes in a
           * private subnet, and neither of the two things that do live out here needs it — a
           * NAT Gateway carries its own Elastic IP, and a load balancer is addressed through
           * its own DNS name. So the value costs nothing today and removes a silent failure
           * later: a compute tier placed in the wrong subnet group reaches the internet by
           * default instead of failing to.
           *
           * What this does not do is close the hole. The subnet still routes to the internet
           * gateway, and a launch template with `associatePublicIpAddress` or an explicitly
           * attached Elastic IP still gets an address. It removes the default, not the
           * capability — the security group is what closes it.
           *
           * Legal only on PUBLIC subnets: the CDK throws `MapPublicIpNotAllowed` if the
           * property appears on any other subnet type.
           *
           * See docs/adr/0012-never-auto-assign-public-ipv4-addresses.md.
           */
          mapPublicIpOnLaunch: false,

          /**
           * A /24 yields 251 usable addresses, not 256. AWS reserves five in every subnet
           * regardless of size: the network address, the VPC router, DNS, one held for future
           * use, and broadcast — reserved even though AWS does not support broadcast. The same
           * five are why a /28 gives 11 usable and not 16.
           *
           * The console wizard defaults to /20, which is 4091 usable addresses for a network
           * running a handful of instances. The waste is not the problem; the problem is that
           * a subnet's CIDR is immutable once created, so the cost of being wrong is
           * recreating the subnet and everything running in it. A /16 cut into /24s leaves 252
           * slots free, which keeps that possibility remote.
           *
           * See docs/adr/0007-slash-24-subnet-mask.md.
           */
          cidrMask: MODULE_1_NETWORK.subnetCidrMask,
        },
        {
          name: 'Private',

          /**
           * WITH_EGRESS, not ISOLATED: instances install packages during user data and need a
           * default route to the NAT.
           *
           * The cost of getting this wrong is paid in diagnosis time. PRIVATE_ISOLATED has no
           * egress at all, so user data hangs, the instance never reports healthy, the auto
           * scaling group loops terminating newborn instances — and nothing in any error
           * message mentions the subnet.
           */
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: MODULE_1_NETWORK.subnetCidrMask,
        },
      ],

      /**
       * Free, and the difference between zero and a real number.
       *
       * Without it, S3 traffic from a private subnet leaves through the NAT Gateway and is
       * billed at $0.045/GB of data processing, in both directions. The endpoint adds a route
       * that reaches S3 over the AWS network instead, with no hourly charge and no per-GB
       * charge:
       *
       *     100 GB to S3    $4.50 through the NAT     $0.00 through the endpoint
       *       1 TB to S3     ~$46 through the NAT     $0.00 through the endpoint
       *
       * The caveat belongs next to the numbers: this removes the data charge, not the NAT's
       * ~$32/month existence charge. The NAT is still required for everything that is not S3
       * or DynamoDB — third-party APIs, anything outside AWS. The endpoint narrows what flows
       * through the NAT; it does not remove it.
       *
       * Corrected in module 4: the package installs were listed here as NAT traffic, but Amazon
       * Linux 2023's repositories are S3 buckets, so `dnf` goes through this endpoint. Module 4
       * gives the endpoint a policy that must admit them (docs/adr/0045).
       *
       * See docs/adr/0008-s3-gateway-endpoint.md.
       */
      gatewayEndpoints: {
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
      },
    });

    /**
     * Layer 2 — the trust chain.
     *
     * Five security groups and nothing attached to them yet. That is deliberate rather than
     * incomplete: a rule names another *group*, never the balancer or instance that will wear
     * it, so the entire chain can be stated now and layers 3 through 5 only have to attach.
     * Defining each rule when its resource appears would make the chain a residue of creation
     * order instead of a policy decided once.
     *
     * See docs/plans/module1-layer2-security-groups.md.
     */
    // One call, assigned once, read twice below — not a repeated ternary in two places. See
    // the field's own comment for what the two readers are and what drift between them costs.
    this.publicPort = publicPort(props?.certificateArn);

    this.securityGroups = new SecurityGroups(this, 'SecurityGroups', {
      vpc: this.vpc,
      publicPort: this.publicPort,
      // CloudFormation cannot resolve a managed prefix list's id, and it differs per region, so
      // the CDK looks it up at synthesis. That needs a concrete region, which `Net-M1` has: the
      // CLI resolves it (docs/adr/0010). The value is cached in cdk.context.json, which this
      // repository ignores because its keys carry the account id.
      s3PrefixList: ec2.PrefixList.fromLookup(this, 'S3PrefixList', {
        prefixListName: `com.amazonaws.${this.region}.s3`,
      }),
    });

    // Module 4 Part 2 — the Systems Manager interface endpoints, and the S3 endpoint's policy
    // (docs/adr/0044, docs/adr/0045). Next to the groups because its group is one of them.
    this.serviceEndpoints = new ServiceEndpoints(this, 'ServiceEndpoints', {
      vpc: this.vpc,
      securityGroup: this.securityGroups.endpoints,
      // Created by the VPC from `gatewayEndpoints` above, under the id `S3`. Read back rather
      // than re-created with `addGatewayEndpoint`, so its logical id and its documented
      // declaration stay where layer 1 put them.
      s3Gateway: this.vpc.node.findChild('S3') as ec2.GatewayVpcEndpoint,
    });

    /**
     * Layer 3 - the balancers.
     *
     * Two Application Load Balancers, and they are the most expensive thing in this module
     * after the NAT Gateway. Roughly $0.0225/hour each, so about $33/month for the pair before
     * a single request is served, on top of the NAT's ~$32.
     *
     * The external one costs more than its hourly rate says. Internet-facing means a node per
     * availability zone, each holding a public IPv4 address, and a public IPv4 address has been
     * billed at $0.005/hour since February 2024 whether anything uses it or not — so this layer
     * adds ~$7.30/month nobody declared. Module 1 sitting idle goes from roughly $36/month to
     * roughly $77/month, and this layer is where that happens. The README's cost table carries
     * the full arithmetic.
     *
     * The internal balancer is half of that and is not removable. A tier reachable only from
     * inside the VPC is the thing module 1 exists to demonstrate, and one balancer cannot
     * demonstrate it. The conclusion is the one the README already draws: deploy, measure,
     * destroy - which this layer makes materially more expensive to ignore.
     *
     * The target groups it creates are empty. Layer 5 registers the auto scaling groups.
     */
    this.loadBalancers = new LoadBalancers(this, 'LoadBalancers', {
      vpc: this.vpc,
      securityGroups: this.securityGroups,
      certificateArn: props?.certificateArn,
    });

    /**
     * Layer 4 — the application.
     *
     * Two launch templates and one instance each, plus the Instance Connect Endpoint whose group
     * layer 2 created two layers before anything wore it. The tiers register into the target
     * groups layer 3 left empty.
     *
     * Two t3.micro instances add roughly $15/month, plus ~$1.28 of EBS nobody chose, to a module
     * already at roughly $77 — about $93 all told. Small next to the balancers, and still a
     * third line that costs money by existing.
     *
     * They add no public IPv4 charge, which is the one line in the bill that
     * docs/adr/0012-never-auto-assign-public-ipv4-addresses.md is quietly responsible for.
     *
     * The tiers run Node, which Amazon Linux 2023 does not ship, so every launch pays for a
     * `dnf install` before it can serve a request. That is the boot time layer 5 has to estimate
     * around, and there is no cheaper path left in the module - see
     * docs/adr/0031-one-runtime-node.md for what was removed and what it cost.
     */
    this.compute = new Compute(this, 'Compute', {
      vpc: this.vpc,
      securityGroups: this.securityGroups,
      loadBalancers: this.loadBalancers,
    });

    this.declareOutputs(props?.certificateArn);
  }

  /**
   * What a reader needs in their hand the moment the deploy finishes.
   *
   * This exists because of how the first deploy actually went. The template carried no outputs,
   * so `cdk deploy` printed a stack name and nothing else — and every step after it started by
   * recovering a physical id the deploy already knew:
   *
   *     aws cloudformation describe-stack-resource --stack-name Net-M1 \
   *       --logical-resource-id LoadBalancersFrontendTargets1600C5DB ...
   *
   * A logical id with a CDK hash in it, typed by hand, to find a target group so its health
   * could be polled. That is the measurement procedure in
   * docs/plans/module1-layer4-application.md section 11 paying a toll on every single step, and
   * section 11's whole claim is that the procedure is repeatable.
   *
   * Outputs are free. They create no resource, cost nothing per hour, and are the only part of
   * a template whose audience is a person rather than CloudFormation. The constraint worth
   * knowing is the one that bites later: an output's name is `Fn::ImportValue`-able once
   * exported, and `export` is deliberately not used here. Nothing cross-stack reads these —
   * module 1 is one stack by docs/adr/0014-one-stack-per-module.md — and an export cannot be
   * removed or renamed while another stack imports it, which turns a convenience into a
   * dependency that blocks deletion.
   *
   * The target group arns earn their place over the balancer DNS names: `describe-target-health`
   * takes an arn and there is no way to look one up by tag, because a target group carries no
   * name of its own here (module1-load-balancers.ts says why).
   */
  private declareOutputs(certificateArn?: string): void {
    const scheme = certificateArn ? 'https' : 'http';

    const outputs: Record<string, { value: string; description: string }> = {
      ExternalUrl: {
        value: `${scheme}://${this.loadBalancers.external.loadBalancerDnsName}`,
        description: 'Public entry point. Routes: / and /health and /health/deep',
      },
      InternalAlbDnsName: {
        value: this.loadBalancers.internal.loadBalancerDnsName,
        description:
          'Reachable only from the web tier. The frontend receives this through its systemd unit',
      },
      FrontendTargetGroupArn: {
        value: this.loadBalancers.frontendTargets.targetGroupArn,
        description: 'For describe-target-health when timing a launch to in-service',
      },
      BackendTargetGroupArn: {
        value: this.loadBalancers.backendTargets.targetGroupArn,
        description: 'For describe-target-health when timing a launch to in-service',
      },
      FrontendInstanceId: {
        value: this.compute.frontend.ref,
        description: 'For ec2-instance-connect ssh and for describe-instances LaunchTime',
      },
      BackendInstanceId: {
        value: this.compute.backend.ref,
        description: 'For ec2-instance-connect ssh and for describe-instances LaunchTime',
      },
    };

    /**
     * Found by walking the tree rather than by path, and conditional rather than assumed.
     *
     * The CDK creates NAT Gateways inside the `Vpc` construct under per-subnet ids, so the path
     * encodes both the subnet group name and its index — `Vpc/PublicSubnet1/NATGateway`. Reading
     * that path literally would couple this output to the string `'Public'` in
     * subnetConfiguration above, which is a rename away from throwing at synthesis.
     *
     * Conditional because `natGateways` is a property: pass 0 and there is no gateway to name.
     * An output whose value is `undefined` fails the synthesis, not the deploy, which is at
     * least loud — but only if someone synthesizes with 0, and nobody does until they do.
     */
    const natGateway = this.node
      .findAll()
      .find((child): child is ec2.CfnNatGateway => child instanceof ec2.CfnNatGateway);

    if (natGateway) {
      outputs.NatGatewayId = {
        value: natGateway.ref,
        description: 'For the BytesOutToSource metric that prices a boot through the NAT',
      };
    }

    for (const [name, { value, description }] of Object.entries(outputs)) {
      new cdk.CfnOutput(this, name, { value, description });
    }
  }
}
