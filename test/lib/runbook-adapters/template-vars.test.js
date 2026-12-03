import { test, expect } from 'bun:test';
import {
  resolveRunbookTemplates,
  referencedInfraOutputs,
} from '../../../src/lib/runbook-adapters/template-vars.js';

test('infra templates resolve to the shell variables set from terraform outputs', () => {
  const out = resolveRunbookTemplates({
    vpc: '{{infra.clusters.east.network.vpcId}}',
    subnet: '{{infra.clusters.east.network.privateSubnetIds[0]}}',
    sg: ['{{infra.clusters.east.network.workerSgId}}'],
    nat: '{{infra.clusters.demo-1.network.natGatewayIp}}/32',
    bucket: '{{infra.clusters.demo.storage.bucket}}',
  });
  expect(out).toEqual({
    vpc: '$EAST_VPC_ID',
    subnet: '$EAST_PRIVATE_SUBNET_ID',
    sg: ['$EAST_WORKER_SG_ID'],
    nat: '$DEMO_1_NAT_GATEWAY_IP/32',
    bucket: '$DEMO_STORAGE_BUCKET',
  });
});

test('referencedInfraOutputs lists only the infra values a selection uses', () => {
  const outputs = referencedInfraOutputs({
    profile: { spec: { x: '{{infra.clusters.east.network.vpcId}}' } },
    usecases: [{ spec: { y: ['{{infra.clusters.west.network.privateSubnetIds[0]}}'] } }],
  });
  expect(outputs.map(o => [o.name, o.cluster, o.output, o.jq(1)])).toEqual([
    ['EAST_VPC_ID', 'east', 'vpc_ids', '.[1]'],
    ['WEST_PRIVATE_SUBNET_ID', 'west', 'private_subnet_ids', '.[1][0]'],
  ]);
});
