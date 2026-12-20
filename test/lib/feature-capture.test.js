import { test, expect, afterEach } from 'bun:test';
import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { CommandRunner } from '../../src/lib/common.js';

afterEach(() => {
  delete process.env.CAPTURE_TEST_SECRET;
});

test('CommandRunner.record routes commands to the callback instead of running them', async () => {
  const seen = [];
  const result = await CommandRunner.record(
    cmd => seen.push(cmd),
    () => CommandRunner.exec('exit 1')
  );
  expect(seen).toEqual(['exit 1']);
  expect(result.exitCode).toBe(0);
  expect(CommandRunner.recording).toBe(false);
});

test('capture records manifests without applying them', async () => {
  const ops = await FeatureManager.capture('env-secret', {
    secretName: 's',
    namespace: 'n',
    envVar: 'CAPTURE_TEST_SECRET',
  });
  expect(ops).toHaveLength(1);
  expect(ops[0].kind).toBe('manifest');
  expect(load(ops[0].yaml).kind).toBe('Secret');
});

test('capture records shell commands a feature runs', async () => {
  const ops = await FeatureManager.capture('namespace', { namespace: 'retail-returns' });
  expect(ops.map(o => o.kind)).toEqual(['shell', 'shell']);
  expect(ops[1].command).toContain(
    'label namespace retail-returns istio.io/dataplane-mode=ambient'
  );
});

test('capture turns arctl applies into manifest operations', async () => {
  const spec = load(
    readFileSync(
      'config/usecases/multi-cluster/agentic/retail-returns/retail-returns-demo.yaml',
      'utf8'
    )
  );
  const feature = spec.spec.features.find(f => f.name === 'agentregistry-catalog');
  const ops = await FeatureManager.capture('agentregistry-catalog', feature.config);
  expect(ops.length).toBeGreaterThan(0);
  const apply = ops.find(op => op.kind === 'arctl-apply');
  expect(apply.command).toStartWith('arctl apply');
  expect(apply.yaml).toContain('kind:');
  expect(ops.some(op => op.kind === 'shell' && op.command.includes('arctl user login'))).toBe(true);
});

test('concurrent captures keep their operations apart and restore global state', async () => {
  const kubeconfig = process.env.KUBECONFIG;
  const [a, b] = await Promise.all([
    FeatureManager.capture('namespace', { namespace: 'ns-a' }),
    FeatureManager.capture('namespace', { namespace: 'ns-b' }),
  ]);
  expect(a.every(op => op.command.includes('ns-a'))).toBe(true);
  expect(b.every(op => op.command.includes('ns-b'))).toBe(true);
  expect(CommandRunner.recording).toBe(false);
  expect(process.env.KUBECONFIG).toBe(kubeconfig);
});

test('capture rejects unregistered features', async () => {
  await expect(FeatureManager.capture('nope')).rejects.toThrow('not registered');
});

test('captureCleanup records the commands cleanup() would run', async () => {
  const ops = await FeatureManager.captureCleanup('env-secret', {
    secretName: 's',
    namespace: 'n',
    envVar: 'CAPTURE_TEST_SECRET',
  });
  expect(ops).toEqual([
    expect.objectContaining({
      kind: 'shell',
      command: expect.stringContaining('delete secret s -n n'),
    }),
  ]);
});

test('capture strips output redirection plumbing from recorded arctl commands', async () => {
  const ops = await FeatureManager.captureCleanup('agentregistry-catalog', {
    serverName: 'a',
    url: 'http://a.svc:80/mcp',
    arctl: {
      registryUrl: 'https://r.example.com',
      oidcIssuerUrl: 'https://i.example.com/realms/r',
    },
  });
  expect(ops.map(o => o.command)).toContain(
    'arctl delete mcp a --registry-url https://r.example.com'
  );
});
