import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MODULE_3_REGIONS } from '../lib/config';

/**
 * The one suite that runs `bin/app.ts` itself, the way `cdk.json`'s `app` command does, with
 * `cdk.json`'s own context. Every other suite builds stacks in a fresh `App` and has to restate
 * the flags it depends on; this one is what proves the restated flags and the real entry point
 * agree.
 *
 * Synthesis only. The CDK CLI is not involved, so no credentials are resolved and no context
 * lookup reaches AWS: the account is a placeholder, and the availability-zone lookups the VPCs
 * would trigger are recorded as missing in the manifest rather than performed.
 *
 * `CDK_DEFAULT_REGION` is deliberately a region none of the modules is designed for. Modules 1
 * and 2 must follow it (ADR-0010); module 3 must not (ADR-0040).
 */

const ROOT = path.join(__dirname, '..');
const ACCOUNT = '123456789012';
const CLI_REGION = 'eu-west-1';
const MODULE_3_STACKS = ['Net-M3-A', 'Net-M3-BC', 'Net-M3-A-Routes'] as const;

interface Assembly {
  readonly manifest: {
    artifacts: Record<string, { type: string; environment?: string; dependencies?: string[] }>;
  };
  readonly template: (stack: string) => string;
}

let assembly: Assembly;
let outdir: string;

beforeAll(() => {
  outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-app-synth-'));
  const { context } = JSON.parse(fs.readFileSync(path.join(ROOT, 'cdk.json'), 'utf8'));

  const result = spawnSync('npx', ['tsx', 'bin/app.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      CDK_DEFAULT_ACCOUNT: ACCOUNT,
      CDK_DEFAULT_REGION: CLI_REGION,
      CDK_OUTDIR: outdir,
      CDK_CONTEXT_JSON: JSON.stringify(context),
    },
  });
  if (result.status !== 0) {
    throw new Error(`bin/app.ts failed to synthesize:\n${result.stderr}`);
  }

  const read = (file: string) => fs.readFileSync(path.join(outdir, file), 'utf8');
  assembly = {
    manifest: JSON.parse(read('manifest.json')),
    template: (stack) => read(`${stack}.template.json`),
  };
}, 120_000);

afterAll(() => {
  if (outdir) fs.rmSync(outdir, { recursive: true, force: true });
});

describe('bin/app.ts', () => {
  test('module 3 deploys into its pinned regions, whatever region the CLI resolved', () => {
    const environment = (stack: string) => assembly.manifest.artifacts[stack]?.environment;

    expect(environment('Net-M3-A')).toBe(`aws://${ACCOUNT}/${MODULE_3_REGIONS.a}`);
    expect(environment('Net-M3-BC')).toBe(`aws://${ACCOUNT}/${MODULE_3_REGIONS.b}`);
    expect(environment('Net-M3-A-Routes')).toBe(`aws://${ACCOUNT}/${MODULE_3_REGIONS.a}`);
  });

  test('modules 1 and 2 still follow the CLI’s region — ADR-0010 is unchanged for them', () => {
    // The previous behaviour of the entry point, asserted against the real file.
    expect(assembly.manifest.artifacts['Net-M1']?.environment).toBe(`aws://${ACCOUNT}/${CLI_REGION}`);
    expect(assembly.manifest.artifacts['Net-M2']?.environment).toBe(`aws://${ACCOUNT}/${CLI_REGION}`);
  });

  test('the module 3 stacks deploy in the order that has no cycle: A, then BC, then A-Routes', () => {
    // Only stack-on-stack edges. Every stack also depends on its own `<name>.assets` artifact,
    // which is the asset manifest, not an ordering constraint.
    const stacksBefore = (stack: string) =>
      (assembly.manifest.artifacts[stack]?.dependencies ?? [])
        .filter((d) => (MODULE_3_STACKS as readonly string[]).includes(d))
        .sort();

    expect(stacksBefore('Net-M3-A')).toEqual([]);
    expect(stacksBefore('Net-M3-BC')).toEqual(['Net-M3-A']);
    expect(stacksBefore('Net-M3-A-Routes')).toEqual(['Net-M3-A', 'Net-M3-BC']);
  });

  test.each(MODULE_3_STACKS)('%s holds no compute, with cdk.json’s flags in force', (stack) => {
    // ADR-0037. Under the real flags, `strong` references or the default-SG restriction would
    // each add Lambda functions here; this is the assertion that notices either one returning.
    const template = assembly.template(stack);

    expect(template).toContain('"Resources"');
    expect(template).not.toContain('AWS::Lambda::Function');
    expect(template).not.toContain('Custom::CrossRegionExport');
    expect(template).not.toContain('Fn::ImportValue');
  });

  test.each(MODULE_3_STACKS)('%s has no NAT Gateway, Elastic IP or internet gateway', (stack) => {
    // ADR-0038, asserted on every deployed module 3 stack rather than on one construct.
    const template = assembly.template(stack);

    expect(template).toContain('"Resources"');
    for (const type of ['AWS::EC2::NatGateway', 'AWS::EC2::EIP', 'AWS::EC2::InternetGateway']) {
      expect(template).not.toContain(type);
    }
  });

  test('every module 3 value that crosses a stack boundary is a weak reference', () => {
    // Two cross-region (A's VPC id into BC, the peering id into A-Routes) and one same-region
    // (A's route table into A-Routes). All three must be Fn::GetStackOutput.
    const bc = assembly.template('Net-M3-BC');
    const aRoutes = assembly.template('Net-M3-A-Routes');

    expect(bc).toContain(`"Region": "${MODULE_3_REGIONS.a}"`);
    expect(aRoutes).toContain(`"Region": "${MODULE_3_REGIONS.b}"`);
    expect(aRoutes.match(/Fn::GetStackOutput/g) ?? []).toHaveLength(2);
  });
});

const MODULE_4_STACKS = ['Net-M4-Provider', 'Net-M4'] as const;

describe('bin/app.ts — module 4', () => {
  test('both module 4 stacks deploy into VPC A’s region, whatever region the CLI resolved', () => {
    // ADR-0043: by reference to MODULE_3_REGIONS.a, never the CLI's region.
    for (const stack of MODULE_4_STACKS) {
      expect(assembly.manifest.artifacts[stack]?.environment).toBe(`aws://${ACCOUNT}/${MODULE_3_REGIONS.a}`);
    }
  });

  test('deploys after module 3’s A: the provider after Net-M3-A, the consumer after the provider', () => {
    const dependsOn = (stack: string) =>
      (assembly.manifest.artifacts[stack]?.dependencies ?? []).filter((d) => !d.endsWith('.assets')).sort();

    expect(dependsOn('Net-M4-Provider')).toEqual(['Net-M3-A']);
    expect(dependsOn('Net-M4')).toEqual(['Net-M4-Provider']);
  });

  test.each(MODULE_4_STACKS)('%s holds no peering, Lambda, NAT Gateway, Elastic IP or internet gateway', (stack) => {
    const template = assembly.template(stack);

    expect(template).toContain('"Resources"');
    for (const type of [
      'AWS::EC2::VPCPeeringConnection',
      'AWS::Lambda::Function',
      'AWS::EC2::NatGateway',
      'AWS::EC2::EIP',
      'AWS::EC2::InternetGateway',
    ]) {
      expect(template).not.toContain(type);
    }
  });

  test('every value crossing into module 4 is a weak reference to the stack that owns it', () => {
    const provider = assembly.template('Net-M4-Provider');
    const consumer = assembly.template('Net-M4');

    expect(provider).toContain('"StackName": "Net-M3-A"');
    expect(consumer).toContain('"StackName": "Net-M4-Provider"');
    for (const template of [provider, consumer]) {
      expect(template).toContain('Fn::GetStackOutput');
      expect(template).not.toContain('Fn::ImportValue');
    }
  });

  test('no account id is written into either template', () => {
    for (const stack of MODULE_4_STACKS) {
      expect(assembly.template(stack)).toContain('"Resources"');
      expect(assembly.template(stack)).not.toContain(ACCOUNT);
    }
  });
});
