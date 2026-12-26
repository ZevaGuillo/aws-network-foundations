import { Template } from 'aws-cdk-lib/assertions';
import { MODULE_3_NAME_PREFIX, MODULE_3_REGIONS } from '../lib/config';
import { synthModule3 } from './support/synth';

/**
 * These assertions guard module 3's two peering connections. Every one of them catches a change
 * that leaves every stack green and the experiment void.
 *
 * docs/adr/0037-three-stacks-and-weak-cross-region-references.md
 * docs/adr/0039-the-third-vpc-sits-in-b-region.md
 */

type Endpoint = 'A' | 'B' | 'C';

/** The logical id of the one VPC in a template whose id carries the given marker. */
function vpcLogicalId(template: Template, marker: string): string {
  const ids = Object.keys(template.findResources('AWS::EC2::VPC')).filter((id) => id.includes(marker));
  expect(ids).toHaveLength(1);
  return ids[0];
}

/**
 * Which VPC a peering property points at, read from the template rather than trusted from a
 * construct name. B and C are `Ref`s inside the BC stack; A can only arrive across the seam, as a
 * `Fn::GetStackOutput` naming the A stack.
 */
function endpointOf(value: unknown, bcTemplate: Template, aStackName: string): Endpoint | 'unknown' {
  const ref = (value as { Ref?: string })?.Ref;
  if (ref === vpcLogicalId(bcTemplate, 'VpcB')) return 'B';
  if (ref === vpcLogicalId(bcTemplate, 'VpcC')) return 'C';
  const output = (value as { 'Fn::GetStackOutput'?: { StackName?: string } })?.['Fn::GetStackOutput'];
  if (output?.StackName === aStackName) return 'A';
  return 'unknown';
}

function peerings() {
  const synthesized = synthModule3();
  const { templates, a } = synthesized;
  const resources = Object.values(templates.bc.findResources('AWS::EC2::VPCPeeringConnection')) as {
    Properties: Record<string, unknown>;
  }[];

  const pairs = resources.map(({ Properties }) => ({
    properties: Properties,
    requester: endpointOf(Properties.VpcId, templates.bc, a.stackName),
    accepter: endpointOf(Properties.PeerVpcId, templates.bc, a.stackName),
  }));

  return { ...synthesized, pairs };
}

describe('module 3 peering connections', () => {
  test('exactly two exist across the module, both in the BC stack', () => {
    // A third would almost certainly be A↔C, which makes the module transitive by accident and
    // deletes experiment P2 while every stack stays green.
    const { templates, pairs } = peerings();

    templates.a.resourceCountIs('AWS::EC2::VPCPeeringConnection', 0);
    expect(pairs).toHaveLength(2);
  });

  test('the pairs are A↔B and B↔C, both requested from B, and never A↔C', () => {
    const { pairs } = peerings();
    const described = pairs.map(({ requester, accepter }) => `${requester}->${accepter}`).sort();

    expect(described).toEqual(['B->A', 'B->C']);
  });

  test('A↔B names A’s region as the peer region — it is the cross-region pair', () => {
    const { pairs } = peerings();
    const ab = pairs.find(({ accepter }) => accepter === 'A');

    expect(MODULE_3_REGIONS.a).not.toBe(MODULE_3_REGIONS.b);
    expect(ab?.properties.PeerRegion).toBe(MODULE_3_REGIONS.a);
  });

  test('B↔C names no peer region — it is the same-region pair', () => {
    // CloudFormation reads an absent PeerRegion as "this region". Writing B's own region would
    // be equivalent and still wrong to assert on: the absence is what says same-region.
    const { pairs } = peerings();
    const bc = pairs.find(({ accepter }) => accepter === 'C');

    // Existence first: with no B↔C peering at all, the absence below would hold vacuously.
    expect(bc).toBeDefined();
    expect(bc?.properties).not.toHaveProperty('PeerRegion');
  });

  test('A’s VPC id crosses the region seam as a weak reference, not through a Lambda', () => {
    // ADR-0037's whole argument, at the one place it is exercised in synthesized output.
    const { pairs, templates, a } = peerings();
    const ab = pairs.find(({ accepter }) => accepter === 'A');

    expect(ab?.properties.PeerVpcId).toEqual({
      'Fn::GetStackOutput': expect.objectContaining({ StackName: a.stackName, Region: MODULE_3_REGIONS.a }),
    });
    templates.a.resourceCountIs('AWS::Lambda::Function', 0);
    templates.bc.resourceCountIs('AWS::Lambda::Function', 0);
  });

  test.each([
    ['A', 'ab'],
    ['C', 'bc'],
  ])('the peering to %s is named for its pair', (accepter, suffix) => {
    const { pairs } = peerings();
    const pair = pairs.find((p) => p.accepter === accepter);

    expect(pair?.properties.Tags).toEqual(
      expect.arrayContaining([{ Key: 'Name', Value: `${MODULE_3_NAME_PREFIX}-pcx-${suffix}` }]),
    );
  });
});
