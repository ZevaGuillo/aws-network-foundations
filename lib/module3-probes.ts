import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { IPV4_ADDRESS_PLAN, MODULE_3_NAME_PREFIX, MODULE_3_PROBE } from './config';
import { Module3Vpc, Module3VpcName } from './module3-vpcs';

/** systemd unit name, shared by the unit file and the command that starts it. */
const SERVICE_NAME = 'module3-probe';

/** An empty directory for the server to list, so it serves nothing but its own existence. */
const PROBE_DIR = '/srv/probe';

export interface Module3ProbeProps {
  /** The VPC the probe lives in; it takes that VPC's single isolated subnet. */
  readonly vpc: Module3Vpc;

  /** Which VPC that is, so the probe admits the other two and not its own range. */
  readonly name: Module3VpcName;
}

/**
 * The boot script: write a systemd unit, start it, exit — the shape module 1 settled on
 * (docs/adr/0027-user-data-terminates-systemd-owns-the-process.md).
 *
 * The listener is `python3 -m http.server`, because a TCP connect is all peering has to prove and
 * this answers one with nothing installed. Nothing can be installed: there is no path out
 * (docs/adr/0038-no-nat-gateway-in-module-3.md). Whether AL2023 ships `python3` in the image this
 * stack launches is expected and not yet confirmed (plan §11, question 3); if it does not, the
 * unit fails, the instance still boots, and the first probe of E0 is what says so.
 */
function bootScript(port: number): string {
  return [
    '#!/bin/bash',
    'set -euxo pipefail',
    '',
    `mkdir -p ${PROBE_DIR}`,
    '',
    `cat > /etc/systemd/system/${SERVICE_NAME}.service <<'MODULE3_UNIT'`,
    '[Unit]',
    'Description=Module 3 probe listener',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    // Every interface, never the loopback address: the probe is reached from another VPC, and a
    // loopback bind answers a local check while every peering probe times out.
    `ExecStart=/usr/bin/python3 -m http.server ${port} --bind 0.0.0.0 --directory ${PROBE_DIR}`,
    'Restart=always',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'MODULE3_UNIT',
    '',
    'systemctl daemon-reload',
    `systemctl enable --now ${SERVICE_NAME}.service`,
  ].join('\n');
}

/**
 * One probe: the smallest instance, in the VPC's isolated subnet, answering one TCP port.
 *
 * Its security group admits that port, and ICMP echo for the MTU measurement, from **both other
 * module 3 ranges, by CIDR**. Both other ranges, because the experiments read a probe's silence
 * as a routing fact: if C did not admit A, the A→C failure P2 measures would have two causes. By
 * CIDR, because a security group cannot be referenced across an inter-region peering — and the
 * CDK would synthesize such a reference without complaint, leaving the failure for the deploy
 * (experiment A1, guarded in test/module3-probes.test.ts).
 */
export class Module3Probe extends Construct {
  public readonly instance: ec2.Instance;
  public readonly securityGroup: ec2.SecurityGroup;

  /** The only way in. No L2 construct exists for it. */
  public readonly instanceConnectEndpoint: ec2.CfnInstanceConnectEndpoint;
  public readonly endpointSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: Module3ProbeProps) {
    super(scope, id);

    const { vpc, name } = props;
    const others = (Object.keys(IPV4_ADDRESS_PLAN.module3) as Module3VpcName[]).filter((l) => l !== name);

    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: vpc.vpc,
      description: `Module 3 probe ${name}: the probe port and ICMP echo from the other module 3 VPCs`,
      // Egress stays open on the reasoning module 1 recorded
      // (docs/adr/0016-ingress-only-while-egress-stays-open.md). It reaches nothing outside the
      // module: the route tables hold only the peering routes.
      allowAllOutbound: true,
    });

    for (const other of others) {
      const range = IPV4_ADDRESS_PLAN.module3[other];
      this.securityGroup.addIngressRule(
        ec2.Peer.ipv4(range),
        ec2.Port.tcp(MODULE_3_PROBE.port),
        `Probe port from VPC ${other}`,
      );
      this.securityGroup.addIngressRule(ec2.Peer.ipv4(range), ec2.Port.icmpPing(), `ICMP echo from VPC ${other}`);
    }

    this.instance = new ec2.Instance(this, 'Instance', {
      vpc: vpc.vpc,
      vpcSubnets: { subnets: [vpc.subnet] },
      instanceType: new ec2.InstanceType(MODULE_3_PROBE.instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: this.securityGroup,
      userData: ec2.UserData.custom(bootScript(MODULE_3_PROBE.port)),

      // docs/adr/0028-require-imdsv2.md.
      requireImdsv2: true,

      // No Session Manager permissions: its agent needs the SSM endpoints and there is no path to
      // them (ADR-0038). The role the CDK creates for every instance stays empty, and the
      // Instance Connect Endpoint is the only way in.
      ssmSessionPermissions: false,
    });

    cdk.Tags.of(this.instance).add('Name', `${MODULE_3_NAME_PREFIX}-probe-${name}`);

    /**
     * The Instance Connect Endpoint, and the one rule in module 3 that names a group.
     *
     * Its group accepts nothing; it is a source for SSH, as in module 1. The probe admits SSH from
     * that group by identity (docs/adr/0015-reference-security-groups-by-identity.md), which is
     * safe here and would not be between VPCs: both groups are in this VPC and this stack, so the
     * reference never crosses the region seam A1 is about.
     */
    this.endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc: vpc.vpc,
      description: `Module 3 Instance Connect Endpoint ${name}: a source for SSH, accepts nothing itself`,
      allowAllOutbound: true,
    });

    this.securityGroup.addIngressRule(this.endpointSecurityGroup, ec2.Port.SSH, 'Instance Connect');

    this.instanceConnectEndpoint = new ec2.CfnInstanceConnectEndpoint(this, 'Endpoint', {
      subnetId: vpc.subnet.subnetId,
      securityGroupIds: [this.endpointSecurityGroup.securityGroupId],

      // Declared, not inherited, on module 1's reasoning: the probe's logs would show the
      // endpoint's address either way, and the choice should be visible
      // (docs/adr/0030-instance-connect-endpoint-keeps-the-client-ip-off.md; plan §11, question 5).
      preserveClientIp: false,

      tags: [{ key: 'Name', value: `${MODULE_3_NAME_PREFIX}-eice-${name}` }],
    });
  }
}
