import { IPV4_ADDRESS_PLAN, MODULE_3_PROBE, MODULE_4_CLIENT } from '../lib/config';
import { synthModule4 } from './support/synth';

/**
 * `Net-M4`: the consumer VPC that collides with VPC A, and the interface endpoint that reaches A's
 * probe anyway (docs/adr/0004-intentional-cidr-overlap.md, docs/plans/module4-privatelink.md §8).
 */

const synthesized = synthModule4();
const { consumer: template } = synthesized.templates;
const providerStackName = synthesized.provider.stackName;

type Properties = Record<string, unknown>;

function all(type: string): Array<{ logicalId: string; properties: Properties }> {
  return Object.entries(template.findResources(type)).map(([logicalId, resource]) => ({
    logicalId,
    properties: ((resource as { Properties?: Properties }).Properties ?? {}) as Properties,
  }));
}

function only(type: string): { logicalId: string; properties: Properties } {
  const resources = all(type);
  expect(resources).toHaveLength(1);
  return resources[0];
}

/** The logical id of the security group whose construct path contains `fragment`. */
function groupId(fragment: string): string {
  const ids = all('AWS::EC2::SecurityGroup')
    .map((g) => g.logicalId)
    .filter((id) => id.includes(fragment));
  expect(ids).toHaveLength(1);
  return ids[0];
}

/** Ingress rules on a group, whether inline or declared as separate resources. */
function ingressOn(logicalId: string): Properties[] {
  const group = all('AWS::EC2::SecurityGroup').find((g) => g.logicalId === logicalId);
  const inline = (group?.properties.SecurityGroupIngress as Properties[] | undefined) ?? [];
  const separate = all('AWS::EC2::SecurityGroupIngress')
    .map((r) => r.properties)
    .filter((p) => JSON.stringify(p.GroupId).includes(logicalId));
  return [...inline, ...separate];
}

describe('Net-M4 — the VPC that cannot be peered with A', () => {
  test('synthesizes VPC A’s range, byte for byte', () => {
    // The config-level guard is in test/module1-base-network.test.ts; this one catches the
    // collision being "fixed" in the construct instead.
    const vpc = only('AWS::EC2::VPC');
    const vpcA = Object.values(synthesized.module3.templates.a.findResources('AWS::EC2::VPC'))[0] as {
      Properties: Properties;
    };

    expect(vpc.properties.CidrBlock).toBe(IPV4_ADDRESS_PLAN.module4.deliberatelyOverlappingConsumer);
    expect(vpc.properties.CidrBlock).toBe(vpcA.Properties.CidrBlock);
  });

  test('has one subnet, in the same zone as A’s, so the endpoint lands where the NLB has a node', () => {
    // Zone names are mapped per account; the run records the zone ID (plan §3).
    const subnet = only('AWS::EC2::Subnet');
    const subnetsA = Object.values(synthesized.module3.templates.a.findResources('AWS::EC2::Subnet')) as Array<{
      Properties: Properties;
    }>;

    expect(subnetsA).toHaveLength(1);
    expect(subnet.properties.AvailabilityZone).toEqual(subnetsA[0].Properties.AvailabilityZone);
  });

  test('declares DNS support and hostnames explicitly', () => {
    const vpc = only('AWS::EC2::VPC');

    expect(vpc.properties.EnableDnsSupport).toBe(true);
    expect(vpc.properties.EnableDnsHostnames).toBe(true);
  });
});

describe('Net-M4 — the interface endpoint', () => {
  test('is an interface endpoint whose service name is read from the provider, never a literal', () => {
    const endpoint = only('AWS::EC2::VPCEndpoint');

    expect(endpoint.properties.VpcEndpointType).toBe('Interface');
    expect(typeof endpoint.properties.ServiceName).not.toBe('string');
    // The CDK renders the name as `com.amazonaws.vpce.<region>.<service id>`; the id is the part
    // that identifies the service, and it must come from the provider stack.
    const rendered = JSON.stringify(endpoint.properties.ServiceName);
    expect(endpoint.properties.ServiceName).toEqual({
      'Fn::Join': [
        '.',
        expect.arrayContaining([
          {
            'Fn::GetStackOutput': expect.objectContaining({
              StackName: providerStackName,
              OutputName: expect.stringMatching('EndpointService'),
            }),
          },
        ]),
      ],
    });
    expect(rendered).not.toMatch(/vpce-[0-9a-f]+/);
  });

  test('sits in the consumer’s subnet, behind its own group, with no private DNS', () => {
    // A service published by an NLB has no private DNS name unless one is verified on it; the
    // client uses the endpoint's own DNS name (experiment L2).
    const endpoint = only('AWS::EC2::VPCEndpoint');
    const subnet = only('AWS::EC2::Subnet');

    expect(endpoint.properties.SubnetIds).toEqual([{ Ref: subnet.logicalId }]);
    expect(endpoint.properties.SecurityGroupIds).toEqual([
      { 'Fn::GetAtt': [groupId('InterfaceEndpointSecurityGroup'), 'GroupId'] },
    ]);
    expect(endpoint.properties.PrivateDnsEnabled).toBe(false);
  });

  test('its group admits only the probe port, only from the client’s group', () => {
    const rules = ingressOn(groupId('InterfaceEndpointSecurityGroup'));

    expect(rules).toHaveLength(1);
    expect(rules[0]).toEqual(
      expect.objectContaining({ IpProtocol: 'tcp', FromPort: MODULE_3_PROBE.port, ToPort: MODULE_3_PROBE.port }),
    );
    expect(JSON.stringify(rules[0].SourceSecurityGroupId)).toContain('ClientSecurityGroup');
  });
});

describe('Net-M4 — the client', () => {
  test('is one instance of the configured size, in the consumer’s subnet', () => {
    const instance = only('AWS::EC2::Instance');
    const subnet = only('AWS::EC2::Subnet');

    expect(instance.properties.InstanceType).toBe(MODULE_4_CLIENT.instanceType);
    expect(instance.properties.SubnetId).toEqual({ Ref: subnet.logicalId });
  });

  test('requires IMDSv2', () => {
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    });
  });

  test('admits SSH only from its Instance Connect Endpoint’s group', () => {
    const rules = ingressOn(groupId('ClientSecurityGroup'));

    expect(rules).toHaveLength(1);
    expect(rules[0]).toEqual(expect.objectContaining({ IpProtocol: 'tcp', FromPort: 22, ToPort: 22 }));
    expect(JSON.stringify(rules[0].SourceSecurityGroupId)).toContain('ClientEndpointSecurityGroup');
  });

  test('is reached through an Instance Connect Endpoint that declares PreserveClientIp false', () => {
    const endpoint = only('AWS::EC2::InstanceConnectEndpoint');
    const subnet = only('AWS::EC2::Subnet');

    expect(endpoint.properties.PreserveClientIp).toBe(false);
    expect(endpoint.properties.SubnetId).toEqual({ Ref: subnet.logicalId });
  });
});

describe('Net-M4 — what it must not contain', () => {
  test('anchors: the stack has resources to be absent from', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
  });

  test.each([
    ['AWS::EC2::VPCPeeringConnection', 'ADR-0042: the impossible peering is measured by hand'],
    ['AWS::EC2::Route', 'nothing routes toward A; the endpoint is local to the subnet'],
    ['AWS::EC2::NatGateway', 'no egress'],
    ['AWS::EC2::EIP', 'no egress'],
    ['AWS::EC2::InternetGateway', 'no egress'],
    ['AWS::Lambda::Function', 'no restrictDefaultSecurityGroup custom resource'],
  ])('no %s (%s)', (type) => {
    template.resourceCountIs(type, 0);
  });
});
