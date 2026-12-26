import { Match } from 'aws-cdk-lib/assertions';
import { MODULE_3_FLOW_LOGS } from '../lib/config';
import { synthModule3 } from './support/synth';

/**
 * Guards module 3's instrument: the flow log on VPC B that turns P1's timeout into evidence. An
 * inbound ACCEPT with no reply is "the request arrived and the answer had nowhere to go"; without
 * the log, the same timeout could be any of five causes.
 *
 * docs/plans/module3-vpc-peering.md §5 (E3)
 * docs/adr/0035-the-flow-log-is-disposable-evidence.md
 */
describe('module 3 flow log', () => {
  test('exactly one, on VPC B, and none in the other stacks', () => {
    // B is where P1's orphaned reply is generated and dropped. A log on A would show only the
    // request leaving, which is the half nobody doubts.
    const { templates } = synthModule3();

    templates.a.resourceCountIs('AWS::EC2::FlowLog', 0);
    templates.aRoutes.resourceCountIs('AWS::EC2::FlowLog', 0);
    templates.bc.resourceCountIs('AWS::EC2::FlowLog', 1);
    templates.bc.hasResourceProperties('AWS::EC2::FlowLog', {
      ResourceType: 'VPC',
      ResourceId: { Ref: Match.stringLikeRegexp('^VpcB') },
      TrafficType: 'ALL',
    });
  });

  test('takes module 3’s own evidence window, not module 2’s', () => {
    const { templates } = synthModule3();

    templates.bc.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: MODULE_3_FLOW_LOGS.retentionDays,
    });
    templates.bc.hasResourceProperties('AWS::EC2::FlowLog', {
      MaxAggregationInterval: MODULE_3_FLOW_LOGS.aggregationIntervalSeconds,
    });
  });

  test('its log group goes with the stack — disposable, as in module 2', () => {
    // Plan §7, step 5: verified, not assumed. A retained group outlives `cdk destroy Net-M3-BC`.
    synthModule3().templates.bc.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
    });
  });

  test('records the direction of each flow — what tells a reply from a request', () => {
    // E3 reads an inbound ACCEPT with no outbound record. Without flow-direction, the two halves
    // of a connection are only distinguishable by guessing from the ports.
    synthModule3().templates.bc.hasResourceProperties('AWS::EC2::FlowLog', {
      LogFormat: Match.stringLikeRegexp('\\$\\{flow-direction\\}'),
    });
  });
});
