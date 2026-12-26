import { Template } from 'aws-cdk-lib/assertions';
import { MODULE_1_NETWORK } from '../lib/config';
import { synth } from './support/synth';

/**
 * `Net-M1`'s interface endpoints for Systems Manager: what makes narrowed egress survivable
 * (docs/adr/0044-net-m1-egress-is-narrowed.md, revisiting docs/adr/0016).
 *
 * Every assertion here guards a failure with no error message. An endpoint without private DNS
 * exists and is never resolved, so the agent keeps going to the public name, which narrowed
 * egress then drops: the session never opens.
 */

type Properties = Record<string, unknown>;

const { template } = synth();

function resources(type: string): Array<{ logicalId: string; properties: Properties }> {
  return Object.entries(template.findResources(type)).map(([logicalId, resource]) => ({
    logicalId,
    properties: ((resource as { Properties?: Properties }).Properties ?? {}) as Properties,
  }));
}

/** The interface endpoints, keyed by the last label of their service name. */
function interfaceEndpoints(): Map<string, Properties> {
  const byService = new Map<string, Properties>();
  for (const { properties } of resources('AWS::EC2::VPCEndpoint')) {
    if (properties.VpcEndpointType !== 'Interface') continue;
    const service = JSON.stringify(properties.ServiceName).replace(/"/g, '').split('.').pop() as string;
    byService.set(service, properties);
  }
  return byService;
}

/** Logical id of the one group whose description contains `fragment`. */
function groupIdFor(t: Template, fragment: string): string {
  const matches = Object.entries(t.findResources('AWS::EC2::SecurityGroup')).filter(([, resource]) =>
    String(resource.Properties.GroupDescription).includes(fragment),
  );
  expect(matches).toHaveLength(1);
  return matches[0][0];
}

function privateSubnetIds(): string[] {
  return resources('AWS::EC2::Subnet')
    .filter(({ properties }) =>
      (properties.Tags as Array<{ Key: string; Value: string }>).some(
        (tag) => tag.Key === 'aws-cdk:subnet-type' && tag.Value === 'Private',
      ),
    )
    .map(({ logicalId }) => logicalId);
}

describe('Net-M1 — Systems Manager interface endpoints', () => {
  test('exist for ssm and ssmmessages, and for nothing else', () => {
    // No ec2messages: SSM Agent 3.3.40.0 and later uses ssmmessages instead (plan §11 Q3).
    expect([...interfaceEndpoints().keys()].sort()).toEqual(['ssm', 'ssmmessages']);
  });

  test('do not include ec2messages', () => {
    // Stated on its own because it is the one a reader would add "to be safe": an hourly line,
    // in two zones, that the current agent never uses.
    expect(interfaceEndpoints().has('ec2messages')).toBe(false);
    expect(interfaceEndpoints().size).toBeGreaterThan(0);
  });

  test.each(['ssm', 'ssmmessages'])('%s has private DNS enabled', (service) => {
    expect(interfaceEndpoints().get(service)?.PrivateDnsEnabled).toBe(true);
  });

  test.each(['ssm', 'ssmmessages'])('%s sits in every private subnet, one per zone', (service) => {
    const subnets = privateSubnetIds();

    expect(subnets).toHaveLength(MODULE_1_NETWORK.azCount);
    expect(interfaceEndpoints().get(service)?.SubnetIds).toEqual(
      expect.arrayContaining(subnets.map((id) => ({ Ref: id }))),
    );
    expect(interfaceEndpoints().get(service)?.SubnetIds).toHaveLength(MODULE_1_NETWORK.azCount);
  });

  test.each(['ssm', 'ssmmessages'])('%s wears the endpoints group and no other', (service) => {
    const endpoints = groupIdFor(template, 'Systems Manager interface endpoints');

    expect(interfaceEndpoints().get(service)?.SecurityGroupIds).toEqual([
      { 'Fn::GetAtt': [endpoints, 'GroupId'] },
    ]);
  });
});

describe('Net-M1 — the S3 gateway endpoint policy', () => {
  /**
   * docs/adr/0045-the-s3-endpoint-policy-admits-the-package-repositories.md, as corrected on
   * 2026-12-26: there is no demonstration bucket. The policy admits the one bucket the instances
   * depend on — Amazon Linux 2023's package repository — and everything else is denied by
   * omission, which is the `AccessDenied` the N2 run measures.
   */
  function s3PolicyOf(t: Template): { Statement: Array<Record<string, unknown>> } {
    const gateways = Object.values(t.findResources('AWS::EC2::VPCEndpoint')).filter(
      (endpoint) => endpoint.Properties.VpcEndpointType === 'Gateway',
    );
    expect(gateways).toHaveLength(1);
    return gateways[0].Properties.PolicyDocument;
  }

  const repositoryBucket = (region: string) => `al2023-repos-${region}-de612dc2`;

  test('has exactly one statement, an allow', () => {
    const { Statement } = s3PolicyOf(template);

    expect(Statement).toHaveLength(1);
    expect(Statement[0].Effect).toBe('Allow');
  });

  test('allows reading the Amazon Linux repository bucket, the bucket and its objects', () => {
    // Without it every boot hangs in `dnf install -y nodejs`, silently (N2's trap).
    const [statement] = s3PolicyOf(template).Statement;
    const resources = JSON.stringify(statement.Resource);

    expect([statement.Action].flat().sort()).toEqual(['s3:GetObject', 's3:ListBucket']);
    expect(resources).toContain(`:s3:::${repositoryBucket('us-east-1')}"`);
    expect(resources).toContain(`:s3:::${repositoryBucket('us-east-1')}/*"`);
    expect([statement.Resource].flat()).toHaveLength(2);
  });

  test('admits any principal, because dnf reads the repository anonymously', () => {
    const [statement] = s3PolicyOf(template).Statement;

    expect(JSON.stringify(statement.Principal)).toMatch(/^("\*"|\{"AWS":"\*"\})$/);
  });

  test('builds the repository bucket name from the stack region, never a literal', () => {
    // `Net-M1` follows the CLI region. A literal `us-east-1` would work here and break every
    // boot anywhere else.
    const elsewhere = synth({ env: { account: '123456789012', region: 'eu-west-1' } }).template;
    const resources = JSON.stringify(s3PolicyOf(elsewhere).Statement[0].Resource);

    expect(resources).toContain(repositoryBucket('eu-west-1'));
    expect(resources).not.toContain('us-east-1');
  });
});
