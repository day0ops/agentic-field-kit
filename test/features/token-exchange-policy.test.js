import { describe, it, expect } from 'bun:test';
import { load } from 'js-yaml';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { TokenExchangePolicyFeature } from '../../features/agentic/token-exchange-policy/index.js';

const BASE_CONFIG = {
  policyName: 'agora-chat-auth',
  namespace: 'kagent-system',
  targetHTTPRoute: 'agora-console',
  staticBackendNames: ['kagent-controller-a2a'],
  jwtIssuer: 'https://keycloak.example.com/realms/agora-customers',
  keycloak: { namespace: 'keycloak' },
  jwksPath: '/realms/agora-customers/protocol/openid-connect/certs',
  exchangePath: '/realms/agora-customers/protocol/openid-connect/token',
  clientId: 'agora-console-ui',
  clientSecret: 'secret',
};

describe('token-exchange-policy extraJwtHTTPRoutes', () => {
  it('defaults to empty: JWT policy only targets targetHTTPRoute', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', BASE_CONFIG);
    const jwt = f.buildJwtPolicy();
    expect(jwt.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'agora-console' },
    ]);
  });

  it('adds extra HTTPRoute targetRefs for JWT enforcement, independently of staticBackendNames', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', {
      ...BASE_CONFIG,
      extraJwtHTTPRoutes: ['shopping-assistant-a2a', 'listing-pricing-assistant-a2a'],
    });
    const jwt = f.buildJwtPolicy();
    expect(jwt.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'agora-console' },
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'shopping-assistant-a2a' },
      {
        group: 'gateway.networking.k8s.io',
        kind: 'HTTPRoute',
        name: 'listing-pricing-assistant-a2a',
      },
    ]);
  });

  it('extraJwtHTTPRoutes does not affect the exchange policy, which still targets staticBackendNames only', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', {
      ...BASE_CONFIG,
      extraJwtHTTPRoutes: ['shopping-assistant-a2a'],
    });
    const exchange = f.buildExchangePolicy(f.staticBackendNames);
    expect(exchange.spec.targetRefs).toEqual([
      {
        group: 'enterpriseagentgateway.solo.io',
        kind: 'EnterpriseAgentgatewayBackend',
        name: 'kagent-controller-a2a',
      },
    ]);
  });

  it('combines with a2aAgentNames without duplication or interference', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', {
      ...BASE_CONFIG,
      a2aAgentNames: ['order-lookup'],
      extraJwtHTTPRoutes: ['shopping-assistant-a2a'],
    });
    const jwt = f.buildJwtPolicy();
    expect(jwt.spec.targetRefs.map(r => r.name)).toEqual([
      'agora-console',
      'order-lookup-a2a',
      'shopping-assistant-a2a',
    ]);
  });
});

describe('token-exchange-policy skipExchange', () => {
  const SKIP_CONFIG = {
    policyName: BASE_CONFIG.policyName,
    namespace: BASE_CONFIG.namespace,
    targetHTTPRoute: BASE_CONFIG.targetHTTPRoute,
    staticBackendNames: BASE_CONFIG.staticBackendNames,
    jwtIssuer: BASE_CONFIG.jwtIssuer,
    keycloak: BASE_CONFIG.keycloak,
    jwksPath: BASE_CONFIG.jwksPath,
  };

  it('validate() does not require exchangePath/clientId/clientSecret when skipExchange is true', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', {
      ...SKIP_CONFIG,
      skipExchange: true,
    });
    expect(() => f.validate()).not.toThrow();
  });

  it('validate() still requires exchangePath/clientId/clientSecret when skipExchange is false', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', SKIP_CONFIG);
    expect(() => f.validate()).toThrow();
  });

  it('deploy() applies no Secret and no exchange policy when skipExchange is true', async () => {
    const ops = await FeatureManager.capture('token-exchange-policy', {
      ...SKIP_CONFIG,
      a2aAgentNames: ['order-lookup'],
      skipExchange: true,
    });
    const manifests = ops.filter(op => op.kind === 'manifest').map(op => load(op.yaml));
    expect(manifests.map(m => `${m.kind}/${m.metadata.name}`)).toEqual([
      'ReferenceGrant/agora-chat-auth-to-keycloak',
      'EnterpriseAgentgatewayPolicy/agora-chat-auth',
    ]);
  });

  it('deploy() deletes stale exchange policies and client Secret when skipExchange is true', async () => {
    const ops = await FeatureManager.capture('token-exchange-policy', {
      ...SKIP_CONFIG,
      a2aAgentNames: ['order-lookup'],
      skipExchange: true,
    });
    const deletes = ops.filter(op => op.kind === 'shell').map(op => op.command);
    expect(deletes).toEqual([
      'kubectl  delete backendtlspolicy agora-chat-auth-keycloak-exchange-tls -n keycloak --ignore-not-found=true',
      'kubectl  delete enterpriseagentgatewaypolicy agora-chat-auth-exchange -n kagent-system --ignore-not-found=true',
      'kubectl  delete enterpriseagentgatewaypolicy agora-chat-auth-exchange-a2a -n kagent-system --ignore-not-found=true',
      'kubectl  delete secret agora-chat-auth-oidc-client -n kagent-system --ignore-not-found=true',
    ]);
  });

  it('trusts only a remote-JWKS issuer and applies no Keycloak resources with skipExchange + jwksRemoteUrl', async () => {
    const STS = 'http://enterprise-agentgateway.agentgateway-system.svc.cluster.local:7777';
    const config = {
      policyName: 'agora-mcp-auth',
      namespace: 'kagent-system',
      targetHTTPRoute: 'bids-mcp-mcp',
      staticBackendNames: ['bids-mcp-mcp-backend'],
      jwtIssuer: STS,
      jwksRemoteUrl: `${STS}/.well-known/jwks.json`,
      skipExchange: true,
    };
    const f = new TokenExchangePolicyFeature('token-exchange-policy', config);
    expect(() => f.validate()).not.toThrow();
    expect(f.buildJwtPolicy().spec.traffic.jwtAuthentication.providers).toEqual([
      { issuer: STS, jwks: { remote: { url: `${STS}/.well-known/jwks.json` } } },
    ]);
    const ops = await FeatureManager.capture('token-exchange-policy', config);
    const manifests = ops.filter(op => op.kind === 'manifest').map(op => load(op.yaml));
    expect(manifests.map(m => `${m.kind}/${m.metadata.name}`)).toEqual([
      'EnterpriseAgentgatewayPolicy/agora-mcp-auth',
    ]);
    expect(ops.some(op => op.kind === 'shell' && op.command.includes(' -n undefined'))).toBe(false);
  });

  it('validate() still requires keycloak.namespace when the JWKS comes from Keycloak', () => {
    const f = new TokenExchangePolicyFeature('token-exchange-policy', {
      ...SKIP_CONFIG,
      keycloak: {},
      skipExchange: true,
    });
    expect(() => f.validate()).toThrow(/keycloak.namespace/);
  });

  it('deploy() deletes nothing when skipExchange is false', async () => {
    const ops = await FeatureManager.capture('token-exchange-policy', {
      ...BASE_CONFIG,
      a2aAgentNames: ['order-lookup'],
    });
    expect(ops.filter(op => op.kind === 'shell' && op.command.includes(' delete '))).toEqual([]);
  });

  it('deploy() still applies the Secret and exchange policies when skipExchange is false', async () => {
    const ops = await FeatureManager.capture('token-exchange-policy', {
      ...BASE_CONFIG,
      a2aAgentNames: ['order-lookup'],
    });
    const manifests = ops.filter(op => op.kind === 'manifest').map(op => load(op.yaml));
    expect(manifests.map(m => `${m.kind}/${m.metadata.name}`)).toEqual([
      'Secret/agora-chat-auth-oidc-client',
      'ReferenceGrant/agora-chat-auth-to-keycloak',
      'BackendTLSPolicy/agora-chat-auth-keycloak-exchange-tls',
      'EnterpriseAgentgatewayPolicy/agora-chat-auth',
      'EnterpriseAgentgatewayPolicy/agora-chat-auth-exchange',
      'EnterpriseAgentgatewayPolicy/agora-chat-auth-exchange-a2a',
    ]);
  });
});
