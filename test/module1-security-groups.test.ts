import * as cdk from 'aws-cdk-lib/core';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { PORTS, publicPort } from '../lib/module1-security-groups';
import { synth } from './support/synth';

/** Any syntactically valid ACM ARN; nothing resolves it. See test/module1-load-balancers.test.ts. */
const CERTIFICATE_ARN = 'arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555';

/**
 * These assertions guard the trust chain, and every one of them exists because the thing it
 * checks fails without producing an error.
 *
 * A rule pointed at the wrong group still deploys. A rule that quietly becomes address-based
 * still deploys. A rule dropped in a refactor still deploys, and shows up days later as a
 * health check that never passes. None of that turns a template red on its own.
 *
 * docs/adr/0015-reference-security-groups-by-identity.md
 * docs/adr/0016-ingress-only-while-egress-stays-open.md
 */

/** Logical id of the one group whose description matches, so rules can be traced to a tier. */
function groupIdFor(template: Template, descriptionFragment: string): string {
  const matches = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).filter(
    ([, resource]) => String(resource.Properties.GroupDescription).includes(descriptionFragment),
  );

  expect(matches).toHaveLength(1);
  return matches[0][0];
}

/** The standalone ingress rules landing on a group, as `{ from, port }` pairs. */
function rulesInto(template: Template, groupLogicalId: string) {
  return Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'))
    .filter((rule) => rule.Properties.GroupId?.['Fn::GetAtt']?.[0] === groupLogicalId)
    .map((rule) => ({
      from: rule.Properties.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] as string | undefined,
      port: rule.Properties.FromPort as number,
    }));
}

interface EgressRule {
  /** Logical id of the group the rule leaves from. */
  readonly from: string;
  /** `group:<logical id>`, `prefix-list:<id>`, or `cidr:<block>`. */
  readonly to: string;
  readonly protocol: string;
  readonly port: number;
}

/**
 * Every egress rule in the template, inline or standalone, except the placeholder the CDK writes
 * into a group with `allowAllOutbound: false` and no rule of its own — a rule to
 * `255.255.255.255/32` that matches nothing and means "no egress".
 */
function egressRules(template: Template): EgressRule[] {
  const destination = (properties: Record<string, any>): string =>
    properties.DestinationSecurityGroupId
      ? `group:${properties.DestinationSecurityGroupId['Fn::GetAtt'][0]}`
      : properties.DestinationPrefixListId
        ? `prefix-list:${properties.DestinationPrefixListId}`
        : `cidr:${properties.CidrIp}`;

  const standalone = Object.values(template.findResources('AWS::EC2::SecurityGroupEgress')).map(
    ({ Properties: properties }) => ({
      from: properties.GroupId['Fn::GetAtt'][0] as string,
      to: destination(properties),
      protocol: properties.IpProtocol as string,
      port: properties.FromPort as number,
    }),
  );

  const inline = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).flatMap(
    ([logicalId, group]) =>
      ((group.Properties.SecurityGroupEgress ?? []) as Record<string, any>[])
        .filter((rule) => rule.CidrIp !== '255.255.255.255/32')
        .map((rule) => ({
          from: logicalId,
          to: destination(rule),
          protocol: rule.IpProtocol as string,
          port: rule.FromPort as number,
        })),
  );

  return [...standalone, ...inline];
}

describe('the trust chain', () => {
  test('is six groups', () => {
    // Five since layer 2; the sixth is the Systems Manager endpoints' group, added in module 4
    // Part 2 (docs/adr/0044-net-m1-egress-is-narrowed.md).
    const groups = Object.keys(synth().template.findResources('AWS::EC2::SecurityGroup'));

    expect(groups).toHaveLength(6);
  });

  test('is eight ingress rules, no more and no fewer', () => {
    // One of the eight is the internet rule, which the CDK inlines into the external balancer's
    // own SecurityGroupIngress property because a CIDR peer can be inlined without creating a
    // dependency. The other seven name groups and become standalone resources: the layer 2 five,
    // and the two tiers reaching the Systems Manager endpoints. A rule lost in a refactor leaves a
    // tier unreachable, and the symptom arrives at deploy time as a target that never turns
    // healthy or a session that never opens.
    const { template } = synth();

    expect(Object.keys(template.findResources('AWS::EC2::SecurityGroupIngress'))).toHaveLength(7);
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      SecurityGroupIngress: Match.arrayWith([Match.objectLike({ CidrIp: '0.0.0.0/0' })]),
    });
  });

  test.each([
    ['without a certificate', undefined, PORTS.http],
    ['with a certificate', CERTIFICATE_ARN, PORTS.https],
  ])(
    'lets exactly one group accept an address, %s',
    (_name, certificateArn, expectedPort) => {
      /**
       * This is the premise of the whole layer. A second group accepting a CIDR is the chain
       * quietly becoming address-based, and nothing anywhere fails.
       *
       * It runs in both certificate modes since layer 3, for two reasons. The port is no longer
       * a constant — `publicPort()` derives it, and this rule is one of its two consumers
       * (docs/adr/0018). And this is the assertion that catches a listener opening its own
       * security group: `addListener` defaults `open` to true, which would put a second
       * `0.0.0.0/0` rule on the internal balancer's group (docs/adr/0021).
       */
      const { template } = synth(certificateArn === undefined ? undefined : { certificateArn });

      const withCidr = Object.values(template.findResources('AWS::EC2::SecurityGroup')).filter(
        (group) => group.Properties.SecurityGroupIngress !== undefined,
      );

      expect(withCidr).toHaveLength(1);
      expect(withCidr[0].Properties.GroupDescription).toContain('External load balancer');
      expect(withCidr[0].Properties.SecurityGroupIngress).toEqual([
        expect.objectContaining({
          CidrIp: '0.0.0.0/0',
          IpProtocol: 'tcp',
          FromPort: expectedPort,
          ToPort: expectedPort,
        }),
      ]);
      expect(expectedPort).toBe(publicPort(certificateArn));
    },
  );

  test('wires each tier to its balancer, not to the tier before it', () => {
    // The assertion that carries the reasoning. A backend trusting the frontend would deploy
    // cleanly and fail every health check, because the packets arrive from the balancer's
    // interfaces. See the comment on the rule itself.
    const { template } = synth();

    const externalAlb = groupIdFor(template, 'External load balancer');
    const frontend = groupIdFor(template, 'Web tier');
    const internalAlb = groupIdFor(template, 'Internal load balancer');
    const backend = groupIdFor(template, 'Application tier');
    const eice = groupIdFor(template, 'Instance Connect Endpoint');

    expect(rulesInto(template, frontend)).toEqual(
      expect.arrayContaining([
        { from: externalAlb, port: PORTS.frontend },
        { from: eice, port: PORTS.ssh },
      ]),
    );
    expect(rulesInto(template, internalAlb)).toEqual([{ from: frontend, port: PORTS.internal }]);
    expect(rulesInto(template, backend)).toEqual(
      expect.arrayContaining([
        { from: internalAlb, port: PORTS.backend },
        { from: eice, port: PORTS.ssh },
      ]),
    );

    // The endpoint is a source only. Anything arriving here is a rule pointed the wrong way.
    expect(rulesInto(template, eice)).toEqual([]);

    // The Systems Manager endpoints accept HTTPS from the two tiers that run the agent, and from
    // nothing else — not the balancers, not the Instance Connect Endpoint.
    const endpoints = groupIdFor(template, 'Systems Manager interface endpoints');
    expect(rulesInto(template, endpoints)).toEqual(
      expect.arrayContaining([
        { from: frontend, port: PORTS.https },
        { from: backend, port: PORTS.https },
      ]),
    );
    expect(rulesInto(template, endpoints)).toHaveLength(2);
  });

  test('lets no group allow all outbound traffic', () => {
    // docs/adr/0044-net-m1-egress-is-narrowed.md, revisiting docs/adr/0016. The open egress
    // ADR-0016 recorded is gone; this is the diff that would bring it back.
    //
    // A missing inline `SecurityGroupEgress` is NOT closed. CloudFormation gives a group created
    // with no inline egress the default allow-all, and the standalone egress rules only add to
    // it — while an update that removes inline rules adds nothing back. The same template would
    // be narrowed on update and wide open on a fresh create. So every group must carry inline
    // egress, and none of it may be open.
    const { template } = synth();

    for (const group of Object.values(template.findResources('AWS::EC2::SecurityGroup'))) {
      const inline = group.Properties.SecurityGroupEgress;

      expect(Array.isArray(inline) && inline.length > 0).toBe(true);
      expect(inline).not.toContainEqual(expect.objectContaining({ CidrIp: '0.0.0.0/0' }));
    }
    expect(egressRules(template).length).toBeGreaterThan(0);
  });

  test('names a group or the S3 prefix list, on one TCP port, in every egress rule', () => {
    // An egress rule to a CIDR would be the chain becoming address-based on the way out, which
    // is the same drift ADR-0015 forbids on the way in.
    for (const rule of egressRules(synth().template)) {
      expect(rule.to).toMatch(/^(group:|prefix-list:)/);
      expect(rule.protocol).toBe('tcp');
      expect(typeof rule.port).toBe('number');
    }
  });

  test('writes out egress per tier, exactly', () => {
    /**
     * The whole outbound policy of the module, readable here because it is finally written down.
     *
     * Each balancer reaches its targets, health checks included. Each tier that boots and runs
     * the agent reaches the Systems Manager endpoints and the S3 prefix list on 443 — the
     * package repositories are S3 buckets behind the gateway endpoint (docs/adr/0045). The web
     * tier reaches the internal balancer. The Instance Connect Endpoint reaches the two tiers on
     * SSH. The endpoints' group sends nothing.
     *
     * A destination missing here fails without an error: a target that never turns healthy, a
     * session that never opens, a boot that hangs in `dnf`. The N1 run measures that it does not.
     */
    const { stack, template } = synth();
    const id = (fragment: string) => `group:${groupIdFor(template, fragment)}`;
    const s3 = `prefix-list:${stack.securityGroups.s3PrefixList.prefixListId}`;
    const outOf = (fragment: string) =>
      egressRules(template)
        .filter((rule) => rule.from === groupIdFor(template, fragment))
        .map(({ to, port }) => ({ to, port }));

    expect(outOf('External load balancer')).toEqual([{ to: id('Web tier'), port: PORTS.frontend }]);
    expect(outOf('Web tier')).toEqual(
      expect.arrayContaining([
        { to: id('Internal load balancer'), port: PORTS.internal },
        { to: id('Systems Manager interface endpoints'), port: PORTS.https },
        { to: s3, port: PORTS.https },
      ]),
    );
    expect(outOf('Web tier')).toHaveLength(3);
    expect(outOf('Internal load balancer')).toEqual([{ to: id('Application tier'), port: PORTS.backend }]);
    expect(outOf('Application tier')).toEqual(
      expect.arrayContaining([
        { to: id('Systems Manager interface endpoints'), port: PORTS.https },
        { to: s3, port: PORTS.https },
      ]),
    );
    expect(outOf('Application tier')).toHaveLength(2);
    expect(outOf('Instance Connect Endpoint')).toEqual(
      expect.arrayContaining([
        { to: id('Web tier'), port: PORTS.ssh },
        { to: id('Application tier'), port: PORTS.ssh },
      ]),
    );
    expect(outOf('Instance Connect Endpoint')).toHaveLength(2);
    expect(outOf('Systems Manager interface endpoints')).toEqual([]);
  });

  test('looks the S3 prefix list up by its regional name', () => {
    // Its id differs per region and CloudFormation cannot resolve it, so the CDK looks it up at
    // synthesis and caches it in cdk.context.json, which this repository ignores (ADR-0010).
    // Under jest there is no cache: the lookup is recorded as missing context, by name.
    const { stack } = synth();
    const missing = (stack.node.root as cdk.App).synth().manifest.missing ?? [];

    expect(missing.map((entry) => entry.key)).toContainEqual(
      expect.stringContaining('PrefixListName=com.amazonaws.us-east-1.s3'),
    );
  });

  test('synthesizes without a single warning annotation', () => {
    /**
     * The guard for the trap that cannot be seen in a template.
     *
     * With `allowAllOutbound` true, `addEgressRule` is silently discarded — zero resources are
     * emitted and synthesis succeeds, so the rule sits in the source looking effective while
     * the template has nothing to find. What the CDK does leave behind is an annotation:
     *
     *   Ignoring Egress rule since 'allowAllOutbound' is set to true
     *   [ack: @aws-cdk/aws-ec2:ipv4IgnoreEgressRule]
     *
     * Verified in both directions while egress stayed open: zero as the layer was written,
     * exactly one the moment an `addEgressRule` call was added.
     *
     * Narrowed, not deleted, when module 4 closed egress (docs/adr/0044, as docs/adr/0016 asked).
     * Every group now sets `allowAllOutbound: false`, so the rules are emitted; what this still
     * catches is the flag flipping back to `true` on any group, which would silently discard
     * every egress rule written for it.
     *
     * Deliberately broad — any CDK warning fails this suite, not only that one. For a
     * repository this size that is a feature. If an unrelated warning ever appears and is
     * genuinely acceptable, narrow the matcher to the ack key rather than deleting the test.
     *
     * Note what this does NOT cover: CloudFormation template validation findings travel a
     * separate channel and never reach annotations. Those are caught by `cdk synth`, which
     * fails on them because cdk.json sets `@aws-cdk/core:validateAgainstDefaultRules`.
     */
    const warnings = Annotations.fromStack(synth().stack).findWarning('*', Match.anyValue());

    expect(warnings).toEqual([]);
  });
});
