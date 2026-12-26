import { Template } from 'aws-cdk-lib/assertions';

/**
 * What no module 4 stack may contain, asserted the same way in both of them.
 *
 * Each absence is anchored by an existence assertion on `anchorType`, so a stack that synthesized
 * nothing at all cannot pass the list by being empty.
 */
export function describeModule4Absences(stackName: string, template: Template, anchorType: string): void {
  const count = (type: string) => Object.keys(template.findResources(type)).length;

  describe(`${stackName} — what it must not contain`, () => {
    test(`anchors: the stack has a ${anchorType} to be absent around`, () => {
      expect(count(anchorType)).toBe(1);
    });

    test.each([
      ['AWS::EC2::VPCPeeringConnection', 'ADR-0042: the impossible peering is measured by hand'],
      ['AWS::EC2::Route', 'no route can work around the overlap; the endpoint is local to its subnet'],
      ['AWS::EC2::NatGateway', 'no egress'],
      ['AWS::EC2::EIP', 'no egress'],
      ['AWS::EC2::InternetGateway', 'no egress'],
      ['AWS::Lambda::Function', 'no compute beyond the instances; no restrictDefaultSecurityGroup resource'],
    ])('no %s (%s)', (type) => {
      expect(count(type)).toBe(0);
    });
  });
}
