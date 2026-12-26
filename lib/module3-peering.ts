import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { MODULE_3_NAME_PREFIX } from './config';

export interface Module3PeeringProps {
  /** The VPC that requests the connection, in this construct's own stack and region. */
  readonly requester: ec2.IVpc;

  /**
   * The VPC that accepts. Taken as an `IVpc` rather than an id so a cross-stack reference is the
   * CDK's to render — across a region, a weak `Fn::GetStackOutput` (ADR-0037).
   */
  readonly accepter: ec2.IVpc;

  /** The region the accepter lives in, from `MODULE_3_REGIONS`. */
  readonly accepterRegion: string;

  /** The pair, in the plan's letters — `ab`, `bc` — for the `Name` tag. */
  readonly pair: string;
}

/**
 * One VPC peering connection, and only the connection: the routes that make it carry traffic are
 * declared where each VPC's route table lives, because for A↔B those are two regions.
 *
 * Within one account CloudFormation accepts the connection itself. That is documented for the
 * same-region case and expected, not yet observed, across regions — the first deploy checks it
 * before anything depends on it (plan §11, question 2).
 */
export class Module3Peering extends Construct {
  public readonly connection: ec2.CfnVPCPeeringConnection;

  constructor(scope: Construct, id: string, props: Module3PeeringProps) {
    super(scope, id);

    const { requester, accepter, accepterRegion, pair } = props;
    const ownRegion = cdk.Stack.of(this).region;

    this.connection = new ec2.CfnVPCPeeringConnection(this, 'Connection', {
      vpcId: requester.vpcId,
      peerVpcId: accepter.vpcId,

      /**
       * Only across a region. CloudFormation reads an absent `PeerRegion` as this region, so
       * writing it for B↔C would change nothing deployed — and would erase, from the template,
       * the one visible difference between the module's two flavours of peering
       * (docs/adr/0039-the-third-vpc-sits-in-b-region.md).
       */
      peerRegion: accepterRegion === ownRegion ? undefined : accepterRegion,

      tags: [{ key: 'Name', value: `${MODULE_3_NAME_PREFIX}-pcx-${pair}` }],
    });
  }
}

export interface PeeringRouteProps {
  /** The subnet whose route table gets the entry — the VPC that sends. */
  readonly subnet: ec2.ISubnet;

  /** The other VPC's range, from `IPV4_ADDRESS_PLAN.module3`. Never the subnet's own VPC. */
  readonly destination: string;

  /** The connection the traffic crosses. */
  readonly peering: ec2.CfnVPCPeeringConnection;
}

/**
 * One direction of one peering. A connection carries nothing until both sides route to it, and
 * each side is a separate entry in a separate route table — for A↔B, in separate regions.
 *
 * That asymmetry is the subject of experiment P1: with only one side declared, a request crosses
 * and its reply cannot. See docs/plans/module3-vpc-peering.md §3 and §5.
 */
export class PeeringRoute extends Construct {
  public readonly route: ec2.CfnRoute;

  constructor(scope: Construct, id: string, props: PeeringRouteProps) {
    super(scope, id);

    this.route = new ec2.CfnRoute(this, 'Route', {
      routeTableId: props.subnet.routeTable.routeTableId,
      destinationCidrBlock: props.destination,
      vpcPeeringConnectionId: props.peering.ref,
    });
  }
}
