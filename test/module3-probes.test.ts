import { Match, Template } from 'aws-cdk-lib/assertions';
import { IPV4_ADDRESS_PLAN, MODULE_3_NAME_PREFIX, MODULE_3_PROBE } from '../lib/config';
import { synthModule3 } from './support/synth';

/**
 * These assertions guard module 3's probes: one small instance per VPC that answers a TCP port
 * and nothing else. The experiments read their silence as a routing fact, so everything else that
 * could make them silent has to be ruled out here, in the template.
 *
 * docs/plans/module3-vpc-peering.md §5
 * docs/adr/0028-require-imdsv2.md
 * docs/adr/0038-no-nat-gateway-in-module-3.md
 */

type Letter = 'a' | 'b' | 'c';
const RANGES = IPV4_ADDRESS_PLAN.module3;
const LETTERS: readonly Letter[] = ['a', 'b', 'c'];

interface IngressRule {
  readonly owner: string;
  readonly CidrIp?: string;
  readonly SourceSecurityGroupId?: unknown;
  readonly IpProtocol?: string;
  readonly FromPort?: number;
  readonly ToPort?: number;
}

/**
 * Every ingress rule in a template, wherever the CDK put it. A CIDR peer is inlined into the
 * group's own `SecurityGroupIngress`; a group peer becomes a standalone
 * `AWS::EC2::SecurityGroupIngress`. Reading only one shape would miss half the rules, and the
 * half it missed would be the cross-group references A1 is about.
 */
function ingressRules(template: Template): IngressRule[] {
  const inline = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).flatMap(
    ([id, resource]) =>
      ((resource as { Properties: { SecurityGroupIngress?: object[] } }).Properties.SecurityGroupIngress ?? []).map(
        (rule) => ({ owner: id, ...rule }),
      ),
  );
  const standalone = Object.entries(template.findResources('AWS::EC2::SecurityGroupIngress')).map(
    ([id, resource]) => ({ owner: id, ...(resource as { Properties: object }).Properties }),
  );

  return [...inline, ...standalone];
}

function probes() {
  const synthesized = synthModule3();
  const { templates } = synthesized;
  const all = [templates.a, templates.bc];

  return { ...synthesized, all };
}

/** The probe security group of one VPC, found by the construct path in its logical id. */
function probeRules(template: Template, letter: Letter): IngressRule[] {
  return ingressRules(template).filter(({ owner }) => owner.includes(`Probe${letter.toUpperCase()}`));
}

const templateFor = (letter: Letter, t: { a: Template; bc: Template }) => (letter === 'a' ? t.a : t.bc);

describe('module 3 probes', () => {
  test('one instance per VPC: one in Net-M3-A, two in Net-M3-BC', () => {
    const { templates } = probes();

    templates.a.resourceCountIs('AWS::EC2::Instance', 1);
    templates.bc.resourceCountIs('AWS::EC2::Instance', 2);
    templates.aRoutes.resourceCountIs('AWS::EC2::Instance', 0);
  });

  test.each(LETTERS)('probe %s is the smallest instance and requires IMDSv2', (letter) => {
    const template = templateFor(letter, probes().templates);

    template.hasResourceProperties('AWS::EC2::Instance', { InstanceType: MODULE_3_PROBE.instanceType });
    // ADR-0028. An instance that answers IMDSv1 is not broken, only easier to rob.
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    });
  });

  test.each(LETTERS)('probe %s admits the probe port from both other VPCs, by CIDR', (letter) => {
    // The load-bearing assertion of the module's experiments. If C's group did not admit A's
    // range, A→C would fail twice over — no route and no rule — and P2 could not say which.
    // Every probe admits every other module 3 range, so the only thing left to block a probe is
    // routing, which is what is being measured.
    const rules = probeRules(templateFor(letter, probes().templates), letter);
    const others = LETTERS.filter((l) => l !== letter).map((l) => RANGES[l]);

    for (const range of others) {
      expect(rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            CidrIp: range,
            IpProtocol: 'tcp',
            FromPort: MODULE_3_PROBE.port,
            ToPort: MODULE_3_PROBE.port,
          }),
        ]),
      );
    }
  });

  test.each(LETTERS)('probe %s admits ICMP echo from both other VPCs, for the MTU measurement', (letter) => {
    // A3 measures the path MTU with don't-fragment pings; without echo admitted, the measurement
    // reads as a dead path rather than a size.
    const rules = probeRules(templateFor(letter, probes().templates), letter);
    const others = LETTERS.filter((l) => l !== letter).map((l) => RANGES[l]);

    for (const range of others) {
      expect(rules).toEqual(
        expect.arrayContaining([expect.objectContaining({ CidrIp: range, IpProtocol: 'icmp' })]),
      );
    }
  });

  test('no module 3 rule names another security group — A1', () => {
    // A security group cannot be referenced across an inter-region peering. The CDK does not
    // know that: it synthesizes the reference as a weak Fn::GetStackOutput without complaint, and
    // the failure would arrive at deploy. So the guard is here. Existence first: zero rules
    // would satisfy the second assertion vacuously.
    const rules = probes().all.flatMap(ingressRules);

    expect(rules.length).toBeGreaterThanOrEqual(12);
    expect(rules.filter((rule) => rule.SourceSecurityGroupId !== undefined)).toEqual([]);
  });

  test.each(LETTERS)('probe %s serves the probe port on every interface, from what the AMI ships', (letter) => {
    // python3 is expected on AL2023 and has not been confirmed against the image (plan §11,
    // question 3). The bind is the ADR-0026 lesson: on the loopback address, a local check
    // passes while every probe from another VPC fails.
    const template = templateFor(letter, probes().templates);
    const userData = JSON.stringify(
      Object.values(template.findResources('AWS::EC2::LaunchTemplate')).concat(
        Object.values(template.findResources('AWS::EC2::Instance')),
      ),
    );

    expect(userData).toContain(`http.server ${MODULE_3_PROBE.port} --bind 0.0.0.0`);
    expect(userData).not.toContain('127.0.0.1');
    expect(userData).not.toMatch(/dnf|yum|curl|wget/);
  });

  test.each(LETTERS)('probe %s carries no permissions — there is nothing it could reach', (letter) => {
    // No NAT and no endpoints (ADR-0038): a managed policy here would be authority with no path
    // to use it, and the first thing to look like a mistake in a review.
    const template = templateFor(letter, probes().templates);
    const roles = Object.values(template.findResources('AWS::IAM::Role')) as {
      Properties: { ManagedPolicyArns?: unknown[]; Policies?: unknown[] };
    }[];

    expect(roles.length).toBeGreaterThan(0);
    for (const role of roles) {
      expect(role.Properties.ManagedPolicyArns ?? []).toEqual([]);
      expect(role.Properties.Policies ?? []).toEqual([]);
    }
    template.resourceCountIs('AWS::IAM::Policy', 0);
  });

  test.each(LETTERS)('probe %s is named for its module and its letter', (letter) => {
    templateFor(letter, probes().templates).hasResourceProperties('AWS::EC2::Instance', {
      Tags: Match.arrayWith([{ Key: 'Name', Value: `${MODULE_3_NAME_PREFIX}-probe-${letter}` }]),
    });
  });
});
