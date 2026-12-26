import { Template } from 'aws-cdk-lib/assertions';
import { MODULE_3_PROBE, MODULE_4_ENDPOINT_SERVICE } from '../lib/config';
import { synthModule3, synthModule4 } from './support/synth';

/**
 * `Net-M4-Provider`: the side of PrivateLink that lives in module 3's VPC A
 * (docs/adr/0041-the-privatelink-provider-is-module-3s-vpc-a.md).
 */

const synthesized = synthModule4();
const { provider: template } = synthesized.templates;
const aStackName = synthesized.module3.a.stackName;

/** A value read from `Net-M3-A`: a weak reference whose output name carries the construct path. */
function fromA(constructPath: string) {
  return {
    'Fn::GetStackOutput': expect.objectContaining({
      StackName: aStackName,
      OutputName: expect.stringMatching(constructPath),
    }),
  };
}

function only(type: string): { logicalId: string; properties: Record<string, unknown> } {
  const resources = Object.entries(template.findResources(type));
  expect(resources).toHaveLength(1);
  const [logicalId, resource] = resources[0];
  return { logicalId, properties: (resource as { Properties: Record<string, unknown> }).Properties };
}

const subnetACidr = synthesized.module3.a.vpcA.subnet.ipv4CidrBlock;

describe('Net-M4-Provider — the load balancer', () => {
  test('is one internal network load balancer, in VPC A’s isolated subnet', () => {
    const nlb = only('AWS::ElasticLoadBalancingV2::LoadBalancer');

    expect(nlb.properties.Type).toBe('network');
    expect(nlb.properties.Scheme).toBe('internal');
    expect(nlb.properties.Subnets).toEqual([fromA('VpcAVpcIsolatedSubnet')]);
  });

  test('has a security group, with PrivateLink enforcement written out as off', () => {
    // ADR-0041: with enforcement on, the NLB checks the consumer's address — 10.1.0.x, which no
    // rule can tell from A's own hosts. Explicit, because `on` is the default.
    const nlb = only('AWS::ElasticLoadBalancingV2::LoadBalancer');

    expect(nlb.properties.SecurityGroups).toHaveLength(1);
    expect(nlb.properties.EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic).toBe('off');
  });

  test('its group accepts nothing, and sends only the probe port, only to A’s subnet', () => {
    const group = only('AWS::EC2::SecurityGroup');

    expect(group.properties.SecurityGroupIngress ?? []).toEqual([]);
    expect(group.properties.SecurityGroupEgress).toEqual([
      expect.objectContaining({
        CidrIp: subnetACidr,
        IpProtocol: 'tcp',
        FromPort: MODULE_3_PROBE.port,
        ToPort: MODULE_3_PROBE.port,
      }),
    ]);
  });

  test('listens on the probe’s port and forwards to A’s probe instance on the same port', () => {
    const listener = only('AWS::ElasticLoadBalancingV2::Listener');
    const targetGroup = only('AWS::ElasticLoadBalancingV2::TargetGroup');

    expect(listener.properties.Protocol).toBe('TCP');
    expect(listener.properties.Port).toBe(MODULE_3_PROBE.port);
    expect(targetGroup.properties).toEqual(
      expect.objectContaining({ Protocol: 'TCP', Port: MODULE_3_PROBE.port, TargetType: 'instance' }),
    );
    expect(targetGroup.properties.Targets).toEqual([{ Id: fromA('ProbeAInstance'), Port: MODULE_3_PROBE.port }]);
  });
});

describe('Net-M4-Provider — the endpoint service', () => {
  test('publishes the load balancer, with acceptance as configured', () => {
    const nlb = only('AWS::ElasticLoadBalancingV2::LoadBalancer');
    const service = only('AWS::EC2::VPCEndpointService');

    expect(service.properties.NetworkLoadBalancerArns).toEqual([{ Ref: nlb.logicalId }]);
    expect(service.properties.AcceptanceRequired).toBe(MODULE_4_ENDPOINT_SERVICE.acceptanceRequired);
  });

  test('admits exactly one principal: the deploying account, never a literal id', () => {
    const permissions = only('AWS::EC2::VPCEndpointServicePermissions');
    const principals = permissions.properties.AllowedPrincipals as unknown[];

    expect(principals).toHaveLength(1);
    const rendered = JSON.stringify(principals[0]);
    expect(rendered).toContain('AWS::AccountId');
    expect(rendered).not.toMatch(/\d{12}/);
  });
});

describe('Net-M4-Provider — the one rule written into A', () => {
  test('admits the probe port from A’s subnet CIDR, on A’s probe group, owned by this stack', () => {
    const rule = only('AWS::EC2::SecurityGroupIngress');

    expect(rule.properties).toEqual(
      expect.objectContaining({
        CidrIp: subnetACidr,
        IpProtocol: 'tcp',
        FromPort: MODULE_3_PROBE.port,
        ToPort: MODULE_3_PROBE.port,
      }),
    );
    expect(rule.properties.GroupId).toEqual(fromA('ProbeASecurityGroup'));
  });

  test('A’s subnet CIDR is a literal, so the rule creates no reference of its own', () => {
    expect(subnetACidr).toBe('10.1.0.0/24');
  });
});

describe('Net-M4-Provider — what it must not contain', () => {
  test('anchors: the stack has resources to be absent from', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  });

  test.each([
    ['AWS::EC2::VPCPeeringConnection', 'ADR-0042: the impossible peering is measured by hand'],
    ['AWS::EC2::Route', 'no route can work around the overlap'],
    ['AWS::EC2::NatGateway', 'no egress'],
    ['AWS::EC2::EIP', 'no egress'],
    ['AWS::EC2::InternetGateway', 'no egress'],
    ['AWS::Lambda::Function', 'no compute beyond the probe it borrows'],
  ])('no %s (%s)', (type) => {
    template.resourceCountIs(type, 0);
  });
});

describe('module 3, with module 4 in the same app', () => {
  const alone = synthModule3().templates;
  const withModule4 = synthesized.module3.templates;
  const json = (t: Template) => t.toJSON() as { Resources: unknown; Outputs?: Record<string, unknown> };

  test('Net-M3-A’s resources are byte-identical', () => {
    expect(JSON.stringify(json(withModule4.a).Resources)).toBe(JSON.stringify(json(alone.a).Resources));
  });

  test('Net-M3-A’s outputs only gain keys: every existing one is unchanged', () => {
    // Weak references publish an Output in the producer (note on ADR-0041). Gaining keys is the
    // price; changing one module 3 already published would break module 3's own consumers.
    const before = json(alone.a).Outputs ?? {};
    const after = json(withModule4.a).Outputs ?? {};

    expect(Object.keys(after).length).toBeGreaterThan(Object.keys(before).length);
    for (const [key, value] of Object.entries(before)) {
      expect(after[key]).toEqual(value);
    }
  });

  test.each(['bc', 'aRoutes'] as const)('Net-M3 %s is byte-identical', (stack) => {
    expect(JSON.stringify(withModule4[stack].toJSON())).toBe(JSON.stringify(alone[stack].toJSON()));
  });
});
