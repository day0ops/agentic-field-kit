import { Feature } from '../../../src/lib/feature.js';

const DIGEST_PIN_PATTERN = /^[^\s@]+@sha256:[a-f0-9]{64}$/;

/**
 * SubstrateAgentFeature
 *
 * Applies a kagent `Harness` + one `AgentTemplate` + one `Agent` per swarm
 * entry (api.kagent.dev/v1alpha3, kagent 1.0.0-alpha12's architecture
 * generation) that run as Actors on Agent Substrate. Assumes the kagent addon
 * already created and owns `namespace` -- this feature does not create or
 * Ambient-label it.
 *
 * This generation has no Harness-level allow-list: a prior generation
 * (1.0.0-alpha5) admitted any AgentTemplate matching
 * `Harness.spec.allowedAgentTemplates.selector`, a label selector; that field
 * was removed in alpha12. Each AgentTemplate is now explicitly paired to a
 * Harness via a separate `Agent` CRD (`spec.harnessRef` + `spec.template.ref`)
 * -- this feature creates one `Agent` per swarm entry, named after its
 * AgentTemplate, so invocation (`CreateAgentInstance`) has a real pairing
 * resource to resolve against instead of a selector match. See
 * features/agentic/fraud-ops-console for a caller driven by its own
 * `FRAUD_SWARM_HARNESS`/`FRAUD_LEAD_AGENT_TEMPLATE` env vars.
 *
 * Backward-compatible: with no `agents` list it builds a single AgentTemplate
 * (+ matching Agent) named after `config.name` (the original single-agent
 * behavior). With an `agents` list it builds one AgentTemplate + one Agent per
 * entry, all sharing one Harness + WorkerPool -- the swarm case, where entries
 * can bind each other as tools (sub-agent delegation) and/or bind MCP servers.
 *
 * `Harness.spec.workload.image` must be a real, digest-pinned image `ate-api`
 * can pull (CRD-enforced pattern name@sha256:<64 hex>); if it can't, the golden
 * actor fails at CallAteletRestore. References an existing ModelConfig rather
 * than creating one -- kagent-enterprise auto-generates a `default-model-config`
 * ModelConfig from `providers.default`. The WorkerPool referenced by
 * `workerPoolName` defaults to `kagent-default`, created by the kagent addon's
 * own `substrateWorkerPool.create` Helm value -- that mechanism only ever
 * creates that one pool, so a custom `workerPoolName` (e.g. a swarm's own
 * small pool) is only created if `workerImage` is also set (see
 * `buildWorkerPool`); live-confirmed (2026-09-28) that a Harness pointed at a
 * WorkerPool nobody created just sits on `ResolvedRefs: WorkerPoolNotFound`.
 *
 * Configuration:
 * {
 *   name: string,               // Harness resource name. Default: 'substrate-demo'
 *   namespace: string,          // Required -- must match the kagent addon's namespace
 *   image: string,              // Required -- digest-pinned Harness workload image
 *   env: [{ name, value }],     // Optional -- passed through unchanged to Harness.spec.env
 *                                // (RuntimeEnvVar). e.g. set OTEL_PROPAGATORS to
 *                                // 'tracecontext,baggage' so the runtime's W3C baggage
 *                                // (gen_ai.conversation.id/a2a.task.id/gen_ai.tool.call.id)
 *                                // actually leaves the process on outbound MCP calls --
 *                                // the default is 'tracecontext' only.
 *   modelConfigRef: string,     // Default: 'default-model-config' (single-agent mode)
 *   workerPoolName: string,     // Default: 'kagent-default'
 *   workerImage: string,        // Optional -- if set, this feature also creates its own WorkerPool named workerPoolName
 *   workerPoolReplicas: number, // Default: 1 (only used when workerImage is set)
 *   sandboxClass: string,       // Default: 'gvisor' (only used when workerImage is set) -- built into
 *                                // WorkerPool.spec.sandboxClasses (a single-entry list; the CRD itself
 *                                // supports more than one, this feature only ever needs one)
 *   snapshots: {                 // Harness snapshotPolicy.location. Both this and the kagent addon's
 *                                 // own substrate.snapshots should read the same infra-provisioned
 *                                 // value, so a Harness's snapshot location always agrees with the
 *                                 // worker's storage backend/credentials.
 *     bucket: string,            // Full bucket URI with scheme (e.g. 'gs://my-bucket' or
 *                                 // 's3://my-bucket'), normally templated in as
 *                                 // infra.clusters.<name>.storage.snapshotBucket -- never hand-typed.
 *                                 // Omit to fall back to the bundled RustFS default.
 *     location: string,          // Explicit full override; wins over bucket when set.
 *   },
 *   modelConfig: {              // Optional -- if set, this feature also creates its own ModelConfig
 *     name: string,             // Default: '<name>-model-config'
 *     provider: string,         // Required, e.g. 'OpenAI'
 *     model: string,            // Required, e.g. 'gpt-4.1-mini'
 *     apiKeySecret: string,     // Required -- Secret name holding the provider API key
 *     apiKeySecretKey: string,  // Required -- key within apiKeySecret
 *     defaultHeaders: object,   // Optional -- extra HTTP headers on every provider request.
 *                               // `{ Connection: 'close' }` disables client-side connection
 *                               // reuse -- live-confirmed (2026-09-28) as the workaround for
 *                               // a real kagent/go bug: Agent Substrate checkpoints an actor
 *                               // immediately after a turn ends, freezing the model client's
 *                               // pooled keep-alive connections; on the next resume the process
 *                               // reuses one whose remote end died while frozen, surfacing as
 *                               // "read: connection reset by peer" on the next real request.
 *   },
 *   description: string,      // AgentTemplate description (single-agent mode)
 *   systemPrompt: string,     // AgentTemplate system prompt (single-agent mode)
 *   agents: [{                // Swarm mode: one AgentTemplate + one Agent per entry, all admitted onto
 *                               // the same Harness. By convention agents[0] is the entry point a
 *                               // caller names in CreateAgentInstance; agents[1:] are specialists
 *                               // only reachable via another agent's `agent` tool binding -- there
 *                               // is no CRD-level distinction between them in this architecture.
 *     name: string,
 *     description: string,
 *     systemPrompt: string,
 *     modelConfigRef: string, // Default: config.modelConfigRef
 *     tools: [
 *       { agent: string, description: string }, // delegate to another agent in this list (-> CRD's subAgent tool)
 *       { mcp: string, tools: string[], onBehalfOf: boolean }, // bind a RemoteMCPServer named `mcp`;
 *                               // `tools` optionally limits exposed tools; `onBehalfOf: true` binds the
 *                               // EnterpriseRemoteMCPServer kagent-mcp-server creates with the same flag
 *     ],
 *     skills: [{ name: string, oci: string }], // optional -- AgentTemplate.spec.skills; oci must be
 *                                                // digest-pinned (name@sha256:<64 hex>), same CRD-enforced
 *                                                // pattern as Harness.spec.workload.image
 *     egressPolicyRefs: string[], // optional -- names of EgressPolicy objects (api.kagent.dev/v1alpha3,
 *                                   // same namespace) this Agent references for extra network access
 *                                   // beyond the auto-granted model/MCP-server base. A ref to a policy
 *                                   // that doesn't exist yet is fine -- it just sets the Agent's
 *                                   // EgressPoliciesApplied condition to EgressPolicyNotFound without
 *                                   // blocking readiness, so the policy itself can be created/deleted
 *                                   // later at runtime (e.g. by a console's own grant/revoke action)
 *                                   // without redeploying this Agent.
 *   }],
 * }
 */
export class SubstrateAgentFeature extends Feature {
  constructor(name, config = {}) {
    super(name, config);
    this.harnessName = config.name || 'substrate-demo';
    this.image = config.image;
    this.workerPoolName = config.workerPoolName || 'kagent-default';
    this.workerImage = config.workerImage;
    this.workerPoolReplicas = config.workerPoolReplicas || 1;
    this.sandboxClass = config.sandboxClass || 'gvisor';
    const snapshots = config.snapshots || {};
    this.snapshotBucket = snapshots.bucket || null;
    this.snapshotLocation =
      snapshots.location ||
      (this.snapshotBucket
        ? `${this.snapshotBucket}/${this.namespace}/`
        : `s3://ate-snapshots/${this.namespace}/`);
    this.modelConfig = config.modelConfig || null;
    this.modelConfigName = this.modelConfig
      ? this.modelConfig.name || `${this.harnessName}-model-config`
      : null;
    this.defaultModelConfigRef =
      config.modelConfigRef || this.modelConfigName || 'default-model-config';
    this.env = config.env || null;

    if (Array.isArray(config.agents) && config.agents.length > 0) {
      this.agents = config.agents;
    } else {
      this.agents = [
        {
          name: this.harnessName,
          description: config.description || 'A substrate-backed assistant.',
          systemPrompt:
            config.systemPrompt ||
            'You are a helpful assistant running inside a gVisor-sandboxed actor on Agent Substrate. Answer concisely.',
          modelConfigRef: config.modelConfigRef,
        },
      ];
    }
  }

  getFeaturePath() {
    return 'agentic/substrate-agent';
  }

  validate() {
    if (!this.image) throw new Error('substrate-agent: image is required');
    if (!DIGEST_PIN_PATTERN.test(this.image)) {
      throw new Error(
        'substrate-agent: image must be digest-pinned (name@sha256:<64 hex>) -- required by the Harness CRD'
      );
    }
    if (!this.workerPoolName) throw new Error('substrate-agent: workerPoolName is required');
    if (this.modelConfig) {
      for (const field of ['provider', 'model', 'apiKeySecret', 'apiKeySecretKey']) {
        if (!this.modelConfig[field]) {
          throw new Error(`substrate-agent: modelConfig.${field} is required`);
        }
      }
    }
    const names = new Set(this.agents.map(a => a.name));
    for (const a of this.agents) {
      if (!a.name) throw new Error('substrate-agent: every agent needs a name');
      for (const t of a.tools || []) {
        if (t.agent && !names.has(t.agent)) {
          throw new Error(
            `substrate-agent: agent tool '${t.agent}' is not one of the agents in this swarm`
          );
        }
        if (t.mcp === '' || (t.mcp === undefined && t.agent === undefined)) {
          throw new Error('substrate-agent: each tool must set either agent or mcp');
        }
      }
      for (const s of a.skills || []) {
        if (!s.name) throw new Error(`substrate-agent: agent '${a.name}' has a skill with no name`);
        if (!DIGEST_PIN_PATTERN.test(s.oci || '')) {
          throw new Error(
            `substrate-agent: agent '${a.name}' skill '${s.name}' oci must be digest-pinned (name@sha256:<64 hex>)`
          );
        }
      }
      for (const ref of a.egressPolicyRefs || []) {
        if (typeof ref !== 'string' || !ref) {
          throw new Error(`substrate-agent: agent '${a.name}' has an empty egressPolicyRefs entry`);
        }
      }
    }
    return true;
  }

  // Returns a dedicated WorkerPool CR (ate.dev/v1) when workerImage is set, undefined
  // otherwise -- backward-compatible with relying on the kagent addon's own
  // `kagent-default` pool. A custom workerPoolName is never auto-created elsewhere, so
  // callers wanting one must supply workerImage.
  //
  // The kagent.dev/worker-pool-name + -namespace labels must match the chart's own
  // WorkerPool metadata exactly -- every compiled ActorTemplate's worker_selector
  // requires this pair, and a mismatch leaves every worker ineligible (confirmed live).
  buildWorkerPool() {
    if (!this.workerImage) return undefined;
    return {
      apiVersion: 'ate.dev/v1',
      kind: 'WorkerPool',
      metadata: {
        name: this.workerPoolName,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'agentic-demo',
          'kagent.dev/worker-pool-name': this.workerPoolName,
          'kagent.dev/worker-pool-namespace': this.namespace,
        },
      },
      spec: {
        replicas: this.workerPoolReplicas,
        sandboxClasses: [{ name: this.sandboxClass }],
        workerImage: this.workerImage,
        // Worker capacity is reported via its own resources.limits -- an unset budget
        // reports zero room. Sized just above kagent-controller's per-actor default
        // (1 CPU / 1Gi) so each worker can host exactly one actor at a time.
        template: {
          resources: {
            requests: { cpu: '1100m', memory: '1280Mi' },
            limits: { cpu: '1500m', memory: '1536Mi' },
          },
        },
      },
    };
  }

  // buildModelConfig returns a dedicated ModelConfig CR when config.modelConfig is set,
  // or undefined when it isn't -- backward-compatible with the original usage, which
  // relies on the kagent-enterprise chart's own auto-generated 'default-model-config'.
  // A caller wanting its own ModelConfig (e.g. to set defaultHeaders) must supply
  // config.modelConfig explicitly.
  buildModelConfig() {
    if (!this.modelConfig) return undefined;
    return {
      apiVersion: 'api.kagent.dev/v1alpha3',
      kind: 'ModelConfig',
      metadata: {
        name: this.modelConfigName,
        namespace: this.namespace,
        labels: { 'app.kubernetes.io/managed-by': 'agentic-demo' },
      },
      spec: {
        provider: this.modelConfig.provider,
        model: this.modelConfig.model,
        apiKeySecret: this.modelConfig.apiKeySecret,
        apiKeySecretKey: this.modelConfig.apiKeySecretKey,
        ...(this.modelConfig.defaultHeaders
          ? { defaultHeaders: this.modelConfig.defaultHeaders }
          : {}),
      },
    };
  }

  buildHarness() {
    return {
      apiVersion: 'api.kagent.dev/v1alpha3',
      kind: 'Harness',
      metadata: {
        name: this.harnessName,
        namespace: this.namespace,
        labels: { 'app.kubernetes.io/managed-by': 'agentic-demo' },
      },
      spec: {
        kagent: {},
        workload: { image: this.image },
        substrate: {
          workerPoolRef: { name: this.workerPoolName },
          snapshotPolicy: { location: this.snapshotLocation },
        },
        ...(this.env ? { env: this.env } : {}),
      },
    };
  }

  #buildTools(tools) {
    if (!tools || tools.length === 0) return undefined;
    return tools.map(t => {
      if (t.agent) {
        return {
          subAgent: {
            name: t.agent,
            description: t.description || `Delegate to ${t.agent}`,
            templateRef: { name: t.agent },
          },
        };
      }
      return {
        mcp: {
          // AgentTemplate CEL accepts only {kind: RemoteMCPServer, name} with no apiGroup, or
          // {group: kagent-enterprise.solo.io, kind: EnterpriseRemoteMCPServer, name} for OBO.
          server: t.onBehalfOf
            ? {
                group: 'kagent-enterprise.solo.io',
                kind: 'EnterpriseRemoteMCPServer',
                name: t.mcp,
              }
            : {
                kind: 'RemoteMCPServer',
                name: t.mcp,
              },
          ...(t.tools ? { tools: t.tools } : {}),
        },
      };
    });
  }

  buildAgentTemplates() {
    return this.agents.map(a => {
      const tools = this.#buildTools(a.tools);
      const spec = {
        modelConfig: { name: a.modelConfigRef || this.defaultModelConfigRef },
        description: a.description || 'A substrate-backed assistant.',
        systemPrompt: a.systemPrompt || 'You are a helpful assistant. Answer concisely.',
      };
      if (tools) spec.tools = tools;
      if (a.skills?.length) {
        spec.skills = a.skills.map(s => ({ name: s.name, source: { oci: s.oci } }));
      }
      return {
        apiVersion: 'api.kagent.dev/v1alpha3',
        kind: 'AgentTemplate',
        metadata: {
          name: a.name,
          namespace: this.namespace,
          // 'kagent.dev/harness' is grouping/inspection only at this CRD generation --
          // the Harness<->AgentTemplate pairing it used to drive (via
          // Harness.spec.allowedAgentTemplates.selector) was replaced by the explicit
          // Agent CRD built in buildAgents(). Kept for `kubectl get agenttemplates -l
          // kagent.dev/harness=<name>` convenience.
          labels: {
            'app.kubernetes.io/managed-by': 'agentic-demo',
            'kagent.dev/harness': this.harnessName,
          },
        },
        spec,
      };
    });
  }

  // buildAgents returns one Agent CR (api.kagent.dev/v1alpha3) per swarm
  // entry, pairing it to this Harness and its same-named AgentTemplate.
  // Introduced at kagent v1.0.0-alpha12: the prior architecture generation
  // admitted any AgentTemplate matching
  // Harness.spec.allowedAgentTemplates.selector (a label selector, removed in
  // this version); invocation now requires this explicit per-agent pairing
  // resource instead.
  buildAgents() {
    return this.agents.map(a => {
      const spec = {
        template: { ref: { name: a.name } },
        harnessRef: { name: this.harnessName },
      };
      if (a.egressPolicyRefs?.length) {
        spec.egressPolicyRefs = a.egressPolicyRefs.map(name => ({ name }));
      }
      return {
        apiVersion: 'api.kagent.dev/v1alpha3',
        kind: 'Agent',
        metadata: {
          name: a.name,
          namespace: this.namespace,
          labels: { 'app.kubernetes.io/managed-by': 'agentic-demo' },
        },
        spec,
      };
    });
  }

  async deploy() {
    const modelConfig = this.buildModelConfig();
    if (modelConfig) {
      await this.applyResource(modelConfig);
    }
    const workerPool = this.buildWorkerPool();
    if (workerPool) {
      // atelet (the per-node sandbox agent) runs this pool's worker pods with hostPath
      // volumes, AppArmor unconfined, and root -- any enforcing "baseline"/"restricted"
      // PodSecurity default on this namespace silently blocks the WorkerPool controller
      // from ever creating them ("would violate PodSecurity restricted:latest", confirmed
      // live, 2026-10-31), which just leaves the Agent stuck on ActorTemplatePending
      // forever with no further error. The kagent addon only relaxes this for its own
      // ate-system namespace -- this feature's own dedicated WorkerPool can land in any
      // namespace a use case configures (here, kagent-system), so it must ensure its own.
      await this.applyResource({
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: {
          name: this.namespace,
          labels: {
            'pod-security.kubernetes.io/enforce': 'privileged',
            'pod-security.kubernetes.io/audit': 'privileged',
            'pod-security.kubernetes.io/warn': 'privileged',
          },
        },
      });
      await this.applyResource(workerPool);
    }
    await this.applyResource(this.buildHarness());
    for (const tpl of this.buildAgentTemplates()) {
      await this.applyResource(tpl);
    }
    for (const agent of this.buildAgents()) {
      await this.applyResource(agent);
    }
    this.log(
      `Harness '${this.harnessName}' + ${this.agents.length} AgentTemplate(s)/Agent(s) applied in '${this.namespace}'`,
      'success'
    );
  }

  async cleanup() {
    for (const a of this.agents) {
      // Fully-qualified: a bare 'Agent' is ambiguous on any cluster that also runs
      // AgentRegistry, which has its own unrelated ar.dev/v1alpha1 Agent kind --
      // kubectl's discovery could resolve the bare name to that one instead and
      // silently no-op (caught by --ignore-not-found), orphaning this Agent CR.
      await this.deleteResource('agents.api.kagent.dev', a.name, this.namespace);
    }
    for (const a of this.agents) {
      await this.deleteResource('AgentTemplate', a.name, this.namespace);
    }
    await this.deleteResource('Harness', this.harnessName, this.namespace);
    if (this.workerImage) {
      await this.deleteResource('WorkerPool', this.workerPoolName, this.namespace);
    }
    if (this.modelConfig) {
      await this.deleteResource('ModelConfig', this.modelConfigName, this.namespace);
    }
    this.log(`substrate-agent '${this.harnessName}' cleaned up`, 'success');
  }
}
