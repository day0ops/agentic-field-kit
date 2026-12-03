import { test, expect, afterEach } from 'bun:test';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { load } from 'js-yaml';

afterEach(() => {
  delete process.env.CAPTURE_TEST_SECRET;
});

test('capture never includes the real value of an env-sourced secret', async () => {
  process.env.CAPTURE_TEST_SECRET = 'super-secret-value';
  const ops = await FeatureManager.capture('env-secret', {
    secretName: 's',
    namespace: 'n',
    envVar: 'CAPTURE_TEST_SECRET',
  });
  expect(ops[0].yaml).toContain('<set CAPTURE_TEST_SECRET>');
  expect(ops[0].yaml).not.toContain('super-secret-value');
});

test('capture resolves AgentRegistry backend names through a shell lookup, not the cluster', async () => {
  const ops = await FeatureManager.capture('mcp-tool-policy', {
    policyName: 'p',
    namespace: 'n',
    mcpServerName: 'order-db',
    matchExpressions: ['true'],
  });
  expect(ops[0].kind).toBe('shell');
  expect(ops[0].command).toContain(
    'export ORDER_DB_BACKEND=$(kubectl get enterpriseagentgatewaybackend'
  );
  expect(ops[1].yaml).toContain('<set ORDER_DB_BACKEND>');
});

test('capture includes the operations of a composed feature', async () => {
  const ops = await FeatureManager.capture('mcp-codemode-route', {
    serverName: 'order-db-codemode',
    namespace: 'kagent-system',
    gatewayName: 'gw',
    gatewayNamespace: 'gw-ns',
    pathPrefix: '/codemode',
    backendName: 'order-db-codemode',
    mcpTargetHost: 'x.svc',
  });
  const kinds = ops.map(o => load(o.yaml).kind);
  expect(kinds).toContain('EnterpriseAgentgatewayPolicy');
});
