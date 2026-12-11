import { Feature } from '../../../src/lib/feature.js';

/**
 * KagentMcpServerFeature
 *
 * By default, deploys a containerised MCP server (Deployment + Service) plus
 * a `RemoteMCPServer` (api.kagent.dev/v1alpha3) pointing at it, so a Substrate
 * AgentTemplate (substrate-agent's `tools: [{ mcp: serverName }]`) can bind
 * its tools -- CEL-validated to require `kind: RemoteMCPServer` with
 * `apiGroup` entirely absent; binding anything else is rejected at admission.
 *
 * kagent no longer ships a native `MCPServer` CRD on the 1.0.0-alpha12+ chart
 * line (removed -- confirmed by its absence from both the CRD template set
 * and the Go API packages at alpha12's pinned kagent commit; upstream's own
 * examples, e.g. contrib/tools/k8sgpt-mcp-server/, now deploy a plain
 * Deployment/Service and point a RemoteMCPServer at it). This feature
 * therefore deploys and owns the backing pod itself by default, the same way
 * this repo's own `mcp-server` feature already does, rather than asking
 * kagent to deploy it from an MCPServer spec.
 *
 * `legacyNativeMcpServer: true` restores the pre-alpha12 behavior (a native
 * `MCPServer` CR at `kagent.dev/v1alpha1`, with the `kagent.solo.io/waypoint`
 * label kagent needs to provision the Istio ambient waypoint an AccessPolicy
 * attaches to, plus a `RemoteMCPServer` at the matching `kagent.dev/v1alpha3`)
 * for usecases still pinned to an older kagent chart -- e.g.
 * retail-returns-demo.yaml targets aws-dev's kagent 0.5.6, a different
 * environment/cloud than the alpha12 GKE substrate profiles, and its Stage 11
 * AccessPolicy only resolves a `targetRef.kind: MCPServer` against a real
 * `MCPServer.kagent.dev` object -- there is no equivalent targeting for a
 * plain Deployment.
 *
 * Configuration:
 * {
 *   serverName: string,      // Required -- resource name (Deployment/Service or MCPServer, + RemoteMCPServer)
 *   namespace: string,       // Default: 'kagent-system'
 *   image: string,           // Required -- container image
 *   port: number,            // Default: 8080 -- container + Service + MCP path port
 *   path: string,            // Default: '/mcp' -- HTTP transport mount path
 *   description: string,     // Default: `MCP server '<serverName>'` -- RemoteMCPServer.spec.description (required by its CRD)
 *   legacyNativeMcpServer: boolean, // Default: false -- true targets kagent < 1.0.0-alpha12's native MCPServer CRD instead
 *   env: [{name: string, value: string}], // Optional -- extra container env vars, e.g. CATALOG_API_URL.
 *                                          // Only applies to the default (non-legacy) Deployment path -
 *                                          // ignored when legacyNativeMcpServer is true.
 *   tokenPassthrough: boolean, // Default: false -- sets RemoteMCPServer.spec.tokenPassthrough.
 *                              // Without it, kagent-controller calls this server anonymously
 *                              // (confirmed live: no Authorization header reaches it at all).
 *                              // true forwards the end user's own validated token instead - only
 *                              // meaningful when gatewayUrl is also set, since the plain
 *                              // ClusterIP Service has nothing to validate or exchange a
 *                              // forwarded token against.
 *   onBehalfOf: boolean,       // Default: false -- emits an EnterpriseRemoteMCPServer
 *                              // (kagent-enterprise.solo.io/v1alpha1) with spec.onBehalfOf: {}
 *                              // instead of a RemoteMCPServer. Mutually exclusive with
 *                              // tokenPassthrough (the CRD enforces AtMostOneOf).
 *   gatewayUrl: string,        // Optional -- overrides RemoteMCPServer.spec.url with an
 *                              // agentgateway-fronted hostname (e.g. a mcp-gateway-route
 *                              // feature step's route) instead of this server's own bare
 *                              // ClusterIP Service URL. Needed for tokenPassthrough to reach
 *                              // anything that actually validates/exchanges the forwarded
 *                              // token - the bare Service has no such enforcement at all.
 * }
 */
export class KagentMcpServerFeature extends Feature {
  constructor(name, config = {}) {
    super(name, config);
    this.serverName = config.serverName;
    this.namespace = config.namespace || 'kagent-system';
    this.image = config.image;
    this.port = config.port || 8080;
    this.path = config.path || '/mcp';
    this.description = config.description || `MCP server '${this.serverName}'`;
    this.legacyNativeMcpServer = config.legacyNativeMcpServer === true;
    this.env = config.env || [];
    this.tokenPassthrough = config.tokenPassthrough === true;
    this.onBehalfOf = config.onBehalfOf === true;
    this.gatewayUrl = config.gatewayUrl || null;
  }

  validate() {
    if (!this.serverName) throw new Error('kagent-mcp-server: serverName is required');
    if (!this.image) throw new Error('kagent-mcp-server: image is required');
    if (this.onBehalfOf && this.tokenPassthrough)
      throw new Error('kagent-mcp-server: onBehalfOf and tokenPassthrough are mutually exclusive');
    return true;
  }

  // Legacy path (kagent < 1.0.0-alpha12 only): kagent itself deploys and owns the pod
  // from this spec. The 'kagent.solo.io/waypoint' label is required for kagent to
  // provision the Istio ambient waypoint (mcpserver-<name>-waypoint) that AccessPolicy
  // enforcement attaches to -- without it the server deploys fine but no AccessPolicy
  // targeting it can ever attach.
  buildMcpServer() {
    return {
      apiVersion: 'kagent.dev/v1alpha1',
      kind: 'MCPServer',
      metadata: {
        name: this.serverName,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'agentic-demo',
          'kagent.solo.io/waypoint': 'true',
        },
      },
      spec: {
        transportType: 'http',
        deployment: {
          image: this.image,
          port: this.port,
        },
        httpTransport: {
          path: this.path,
          targetPort: this.port,
        },
      },
    };
  }

  buildDeployment() {
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: this.serverName,
        namespace: this.namespace,
        labels: { 'app.kubernetes.io/managed-by': 'agentic-demo', app: this.serverName },
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: this.serverName } },
        template: {
          metadata: { labels: { app: this.serverName } },
          spec: {
            containers: [
              {
                name: this.serverName,
                image: this.image,
                ports: [{ containerPort: this.port }],
                ...(this.env.length > 0 ? { env: this.env } : {}),
                readinessProbe: {
                  tcpSocket: { port: this.port },
                  initialDelaySeconds: 10,
                  periodSeconds: 5,
                },
              },
            ],
          },
        },
      },
    };
  }

  buildService() {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: this.serverName,
        namespace: this.namespace,
        labels: { 'app.kubernetes.io/managed-by': 'agentic-demo', app: this.serverName },
      },
      spec: {
        selector: { app: this.serverName },
        ports: [{ name: 'mcp', protocol: 'TCP', port: this.port, targetPort: this.port }],
        type: 'ClusterIP',
      },
    };
  }

  buildRemoteMcpServer() {
    return {
      apiVersion: this.onBehalfOf
        ? 'kagent-enterprise.solo.io/v1alpha1'
        : this.legacyNativeMcpServer
          ? 'kagent.dev/v1alpha3'
          : 'api.kagent.dev/v1alpha3',
      kind: this.onBehalfOf ? 'EnterpriseRemoteMCPServer' : 'RemoteMCPServer',
      metadata: {
        name: this.serverName,
        namespace: this.namespace,
        labels: { 'app.kubernetes.io/managed-by': 'agentic-demo' },
      },
      spec: {
        description: this.description,
        url:
          this.gatewayUrl ||
          `http://${this.serverName}.${this.namespace}.svc.cluster.local:${this.port}${this.path}`,
        protocol: 'STREAMABLE_HTTP',
        ...(this.onBehalfOf
          ? { onBehalfOf: {} }
          : this.tokenPassthrough && { tokenPassthrough: true }),
      },
    };
  }

  // Fully-qualified: AgentRegistry has its own unrelated ar.dev/v1alpha1 MCPServer
  // kind, so a bare 'mcpserver'/'remotemcpserver' is ambiguous on any cluster
  // running both -- kubectl could resolve to the wrong one and silently no-op
  // (caught by --ignore-not-found), orphaning the kagent-native resource.
  _remoteMcpServerResourceKind() {
    if (this.onBehalfOf) return 'enterpriseremotemcpservers.kagent-enterprise.solo.io';
    return this.legacyNativeMcpServer
      ? 'remotemcpservers.kagent.dev'
      : 'remotemcpservers.api.kagent.dev';
  }

  async deploy() {
    const contextsToDeploy =
      this.clusterContexts?.length > 0 ? this.clusterContexts.map(c => c.context) : [null];
    for (const context of contextsToDeploy) {
      if (this.legacyNativeMcpServer) {
        await this.applyResource(this.buildMcpServer(), context);
      } else {
        await this.applyResource(this.buildDeployment(), context);
        await this.applyResource(this.buildService(), context);
      }
      const remoteMcpServer = this.buildRemoteMcpServer();
      await this.applyResource(remoteMcpServer, context);
      // Toggling onBehalfOf swaps the kind; drop the other one so the old server doesn't linger.
      // Fails harmlessly (swallowed) on clusters without the enterprise CRD.
      const staleKind = this.onBehalfOf
        ? 'remotemcpservers.api.kagent.dev'
        : !this.legacyNativeMcpServer && 'enterpriseremotemcpservers.kagent-enterprise.solo.io';
      if (staleKind) {
        await this.deleteResource(staleKind, this.serverName, this.namespace, context);
      }
      this.log(
        `MCP server '${this.serverName}' (${this.legacyNativeMcpServer ? 'native MCPServer' : 'Deployment + Service'}) + ${remoteMcpServer.kind} applied in namespace '${this.namespace}'`,
        'success'
      );
    }
  }

  async cleanup() {
    const contextsToDeploy =
      this.clusterContexts?.length > 0 ? this.clusterContexts.map(c => c.context) : [null];
    for (const context of contextsToDeploy) {
      await this.deleteResource(
        this._remoteMcpServerResourceKind(),
        this.serverName,
        this.namespace,
        context
      );
      if (this.legacyNativeMcpServer) {
        await this.deleteResource(
          'mcpservers.kagent.dev',
          this.serverName,
          this.namespace,
          context
        );
      } else {
        await this.deleteResource('service', this.serverName, this.namespace, context);
        await this.deleteResource('deployment', this.serverName, this.namespace, context);
      }
    }
    this.log(`kagent-mcp-server '${this.serverName}' cleaned up`, 'success');
  }
}

export function createKagentMcpServerFeature(config) {
  return new KagentMcpServerFeature('kagent-mcp-server', config);
}
