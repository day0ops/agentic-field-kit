import { test, expect } from 'bun:test';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import '../../features/index.js';

test('Feature.envVars defaults to none', () => {
  expect(new Feature('x').envVars()).toEqual([]);
});

test('FeatureManager.envVars returns [] for an unregistered feature', () => {
  expect(FeatureManager.envVars('no-such-feature')).toEqual([]);
});

test('env-secret declares its source env var', () => {
  const vars = FeatureManager.envVars('env-secret', {
    secretName: 's',
    namespace: 'n',
    envVar: 'RETAIL_RETURNS_CUSTOMER_PASSWORD',
  });
  expect(vars).toEqual([
    expect.objectContaining({ name: 'RETAIL_RETURNS_CUSTOMER_PASSWORD', required: true }),
  ]);
});

test('mcp-elicitation-policy declares its client secret env var unless a literal is given', () => {
  const base = { policyName: 'p', clientSecretEnvVar: 'BRAND_REGISTRY_API_KEY' };
  expect(FeatureManager.envVars('mcp-elicitation-policy', base)[0]).toMatchObject({
    name: 'BRAND_REGISTRY_API_KEY',
    required: true,
  });
  expect(
    FeatureManager.envVars('mcp-elicitation-policy', { ...base, clientSecret: 'x' })[0].required
  ).toBe(false);
});

test('providers declares provider-specific env vars', () => {
  const vars = FeatureManager.envVars('providers', {
    providers: [
      { name: 'openai' },
      { name: 'anthropic' },
      { name: 'azure-openai' },
      { name: 'vertex-ai' },
      { name: 'bedrock', authMode: 'credentials' },
      { name: 'bedrock-key', providerName: 'bedrock' },
    ],
  });
  const byName = Object.fromEntries(vars.map(v => [v.name, v.required]));
  expect(byName).toMatchObject({
    OPENAI_API_KEY: true,
    ANTHROPIC_API_KEY: true,
    AZURE_OPENAI_API_KEY: true,
    AZURE_OPENAI_ENDPOINT: true,
    GOOGLE_APPLICATION_CREDENTIALS: true,
    GCP_PROJECT: true,
    GCP_LOCATION: false,
    AWS_ACCESS_KEY_ID: true,
    AWS_SECRET_ACCESS_KEY: true,
    AWS_SESSION_TOKEN: false,
    AWS_BEDROCK_API_KEY: true,
  });
});

test('providers declares env vars in groups mode', () => {
  const vars = FeatureManager.envVars('providers', {
    groups: [{ name: 'g', providers: ['openai', { name: 'gemini' }] }],
  });
  expect(vars.map(v => v.name).sort()).toEqual(['GEMINI_API_KEY', 'OPENAI_API_KEY']);
});
