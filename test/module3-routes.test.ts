import { Template } from 'aws-cdk-lib/assertions';
import { IPV4_ADDRESS_PLAN, MODULE_3_REGIONS } from '../lib/config';
import { synthModule3, SynthModule3Options } from './support/synth';

/**
 * These assertions guard module 3's routes — four declared, two refused, and the refusal is the
 * experiment. A fifth route makes the module transitive by accident; a missing one turns P1's
 * deliberate gap into an accidental one. Neither fails a deploy.
 *
 * docs/plans/module3-vpc-peering.md §3
 * docs/adr/0036-scripted-breakage-toggle.md
 * docs/adr/0037-three-stacks-and-weak-cross-region-references.md
 */

type Letter = 'a' | 'b' | 'c';

interface DescribedRoute {
  readonly owner: Letter | 'unknown';
  readonly destination: string;
  readonly through: 'ab' | 'bc' | 'unknown';
  readonly properties: Record<string, unknown>;
}

/** Every `AWS::EC2::Route` in a template, as raw properties. */
function routesOf(template: Template): Record<string, unknown>[] {
  return Object.values(template.findResources('AWS::EC2::Route')).map(
    (resource) => (resource as { Properties: Record<string, unknown> }).Properties,
  );
}

/**
 * Which VPC owns a route table, and which peering a route goes through, read from the template:
 * a `Ref` inside the stack carries the construct path in its logical id, and a value from another
 * stack arrives as a `Fn::GetStackOutput` whose output name carries it.
 */
function referenced(value: unknown): string {
  const ref = (value as { Ref?: string })?.Ref;
  if (ref) return ref;
  const output = (value as { 'Fn::GetStackOutput'?: { OutputName?: string } })?.['Fn::GetStackOutput'];
  return output?.OutputName ?? '';
}

function describe3(properties: Record<string, unknown>): DescribedRoute {
  const table = referenced(properties.RouteTableId);
  const peering = referenced(properties.VpcPeeringConnectionId);
  const owner = (['a', 'b', 'c'] as const).find((l) => table.includes(`Vpc${l.toUpperCase()}`)) ?? 'unknown';
  const through = peering.includes('PeeringAb') ? 'ab' : peering.includes('PeeringBc') ? 'bc' : 'unknown';

  return { owner, destination: properties.DestinationCidrBlock as string, through, properties };
}

function routes(options?: SynthModule3Options) {
  const synthesized = synthModule3(options);
  const { templates } = synthesized;
  const all = [templates.a, templates.bc, templates.aRoutes].flatMap(routesOf).map(describe3);

  return { ...synthesized, all };
}

const summary = (all: readonly DescribedRoute[]) =>
  all.map(({ owner, destination, through }) => `${owner}:${destination}->${through}`).sort();

const { a: A, b: B, c: C } = IPV4_ADDRESS_PLAN.module3;

describe('module 3 routes', () => {
  test('exactly the four routes of plan §3, and no other', () => {
    expect(summary(routes().all)).toEqual(
      [`a:${B}->ab`, `b:${A}->ab`, `b:${C}->bc`, `c:${B}->bc`].sort(),
    );
  });

  test('each stack declares the routes of its own region only', () => {
    // A's route lives in A's region and B's and C's in theirs. A route table in one region
    // cannot be written from another, which is what the third stack exists for (ADR-0037).
    const { templates } = routes();

    templates.a.resourceCountIs('AWS::EC2::Route', 0);
    templates.bc.resourceCountIs('AWS::EC2::Route', 3);
    templates.aRoutes.resourceCountIs('AWS::EC2::Route', 1);
  });

  test('no route points a VPC at its own range', () => {
    // The copy-paste error that produces no error message: a route to yourself through a peering
    // is accepted by CloudFormation and carries nothing.
    const own = { a: A, b: B, c: C } as const;
    const all = routes().all;

    // Existence first, as everywhere an absence is asserted in this module: over zero routes the
    // loop below holds vacuously, which is how this test first went green against an empty stack.
    expect(all).toHaveLength(4);
    for (const route of all) {
      expect(route.owner).not.toBe('unknown');
      expect(route.destination).not.toBe(own[route.owner as Letter]);
    }
  });

  test('nothing routes toward C from A — there is no A↔C peering to route through', () => {
    // P2. Not a missing rule but a missing attachment, which no route can fix.
    const fromA = routes().all.filter(({ owner }) => owner === 'a');

    // A has a route — toward B — so the absence below is about C, not about A having no routes.
    expect(fromA.map(({ destination }) => destination)).toEqual([B]);
    expect(fromA.filter(({ destination }) => destination === C)).toEqual([]);
  });

  test('declareReturnRoute: false removes exactly B’s route back to A — P1', () => {
    // A's request still leaves and still arrives; B's reply has no route home. The other three
    // routes stay, so the failure has one cause and B↔C keeps working as a control.
    expect(summary(routes({ declareReturnRoute: false }).all)).toEqual(
      [`a:${B}->ab`, `b:${C}->bc`, `c:${B}->bc`].sort(),
    );
  });

  test('declareReturnRoute: true declares the same four routes as the default', () => {
    // The previous behaviour, asserted through the explicit value: the toggle adds no route of
    // its own when on.
    const explicit = summary(routes({ declareReturnRoute: true }).all);

    expect(explicit).toHaveLength(4);
    expect(explicit).toEqual(summary(routes().all));
  });

  test('A’s route reads the peering id across the region seam, without a Lambda', () => {
    // The second cross-region value in the module, and the one ADR-0037 warns is read once: if
    // Net-M3-BC replaces the peering, this route keeps the old id until Net-M3-A-Routes redeploys.
    const { all, templates, bc } = routes();
    const aRoute = all.find(({ owner }) => owner === 'a');

    expect(aRoute?.properties.VpcPeeringConnectionId).toEqual({
      'Fn::GetStackOutput': expect.objectContaining({ StackName: bc.stackName, Region: MODULE_3_REGIONS.b }),
    });
    templates.aRoutes.resourceCountIs('AWS::Lambda::Function', 0);
  });
});
