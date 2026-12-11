import path from 'path';
import { fileURLToPath } from 'url';
import { unlink, writeFile, mkdir, chmod, rename, readFile, stat } from 'fs/promises';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import yaml from 'js-yaml';
import { AddonFeature } from '../../src/lib/feature.js';
import {
  KubernetesHelper,
  CommandRunner,
  nlbSourceRangeAnnotations,
} from '../../src/lib/common.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = path.join(__dirname, 'config');

const OSS_VERSION = '0.7.7';
const ENTERPRISE_VERSION = '2026.12.0';

const OSS_REGISTRY = 'oci://ghcr.io/kagent-dev/kagent/helm';
const ENTERPRISE_REGISTRY = 'oci://us-docker.pkg.dev/solo-public/kagent-enterprise-helm/charts';

const CRDS_RELEASE = 'kagent-crds';
const CONTROLLER_RELEASE = 'kagent';

// Agent Substrate (kagent 1.0.0-alpha/rc line). Standalone chart in its own
// namespace, not a subchart on the kagent releases -- substrate.fullname and
// the chart's role.yaml hardcode a release named "substrate" in "ate-system".
// Per docs.solo.io/kagent/1.0.x/setup/installation/, Enterprise installs use Solo's own
// build of the chart (not the public kagent-dev/substrate OSS chart) -- a distinct
// registry from the public one, and it requires its own licensing key. This constant is
// only the fallback default for callers that don't override substrate.version (see
// kagent.version/substrate.version pairing in config/environments/*.yaml for the version
// actually in use).
const SUBSTRATE_VERSION = '1.1.0-alpha2-c5e788ef';
const SUBSTRATE_REGISTRY = 'oci://us-docker.pkg.dev/solo-public/enterprise-substrate-helm';
// Preview gates ate-api-server/ate-controller/atelet/substrate-atelet all require explicitly
// enabled -- must match across the substrate and substrate-atelet releases (the latter's own
// values.yaml says so directly). PerTemplateSnapshotLocation: per-Harness
// snapshotConfig.storageLocation is otherwise rejected (Forbidden). GoldenEgressPolicy: required
// as of kagent v1.0.0-rc3/substrate 1.0.0 GA, or golden egress policies are rejected.
const SUBSTRATE_PREVIEW_GATES = ['PerTemplateSnapshotLocation', 'GoldenEgressPolicy'];
// Worker image tag must match the substrate chart version exactly (same release train) --
// see buildWorkerImage(). Distinct registry path from the chart's own (SUBSTRATE_REGISTRY).
// Image name confirmed live (2026-10-31) via the registry's own tag listing: renamed from
// "ateom-gvisor" (last real tag v0.5.0-alpha5, nothing published since) to "ateworker-gvisor"
// at some point before v0.6.0-alpha3 -- the old name was already stale, independent of any
// version bump.
const SUBSTRATE_WORKER_IMAGE_REGISTRY = 'us-docker.pkg.dev/solo-public/substrate-enterprise';
const SUBSTRATE_RELEASE = 'substrate';
// Separate CRDs chart at the same registry/version as the main substrate chart (confirmed
// live, 2026-10-31) -- the main chart's release manifest includes CRs (e.g. the
// "gvisor-default" SandboxConfig) that fail to apply ("no matches for kind") if its own CRDs
// aren't registered first, mirroring the agentgateway/agentgateway-crds split elsewhere here.
const SUBSTRATE_CRDS_RELEASE = 'substrate-crds';
// Split out of the main substrate chart as of substrate 1.0.0 GA -- the main chart's own
// atelet.enabled is now deprecated-but-still-true-by-default, and new installs are expected to
// set it false and run this chart instead (confirmed from the chart's own values.yaml comment).
const SUBSTRATE_ATELET_RELEASE = 'substrate-atelet';
// Secret holding a per-install generated credential for the bundled RustFS object store
// (main substrate chart's rustfs.accessKey/secretKey), read back by both the substrate
// release itself and the atelet chart's own credentialsSecret -- see _ensureRustfsCredentials.
const RUSTFS_CREDENTIALS_SECRET = 'kagent-rustfs-credentials';
const RUSTFS_DEFAULT_ACCESS_KEY = 'rustfsadmin';
// Secret holding a per-install generated credential for the bundled ClickHouse instance
// (clickhouse.auth.* server-side, enterprise.database.clickhouse.* client-side on the alpha
// chart) -- see _ensureClickhouseCredentials. Same Secret the otel-collector addon reads to
// stay in sync, since it writes telemetry into the same ClickHouse instance.
const CLICKHOUSE_CREDENTIALS_SECRET = 'kagent-clickhouse-credentials';
const CLICKHOUSE_DEFAULT_USERNAME = 'default';
const SUBSTRATE_NAMESPACE = 'ate-system';
const PODCERT_NAMESPACE = 'podcertificate-controller-system';
// Standalone, once-per-cluster release: answers PodCertificateRequests for the
// *.podcert.ate.dev signers substrate pods request, and publishes their ClusterTrustBundles.
// Not part of the substrate/substrate-crds charts -- confirmed live (2026-10-31), substrate
// pods otherwise hang forever on "credential bundle is not issued yet" / "matched zero
// ClusterTrustBundles", since vanilla Kubernetes ships no signer for custom signer names
// (PodCertificateRequest, GA in 1.37, requires cluster admins to bring their own signer).
const PODCERT_RELEASE = 'substrate-podcert';
// kubectl-ate is a separate CLI tool, downloaded from the public kagent-dev/substrate
// GitHub releases regardless of which chart registry is used -- not tied to SUBSTRATE_VERSION,
// but docs.solo.io/kagent/1.0.x/setup/installation/ pairs it with the substrate chart version
// anyway. Its own version string is the GitHub release tag (e.g. v1.0.0), which differs in
// format from the Helm chart's own OCI version (SUBSTRATE_VERSION, e.g. 1.0.0-ff3be686)
// even when they're the same release.
const KUBECTL_ATE_VERSION = 'v1.1.0-alpha2';

// Maps the Workload Identity / IRSA annotation key the infra provisioner's own terraform
// output supplies (see substrate.snapshots.identityAnnotation) to the atelet chart's
// storageBackend enum. Cloud-agnostic by construction -- this addon never checks "which
// cloud" directly, it just reads whichever annotation key the infra layer handed it.
const ANNOTATION_KEY_TO_STORAGE_BACKEND = {
  'iam.gke.io/gcp-service-account': 'gcs',
  'eks.amazonaws.com/role-arn': 's3',
};

// EnterpriseKagentRBACPolicy leaf resource keys that support both view and manage access
// levels (docs.solo.io/kagent/1.0.x/security/policies/). Excludes `traces`/`traces:payloads`,
// which are view-only and granted separately -- see _applyRbacPolicies.
const RBAC_CATALOG_RESOURCES = [
  'agents',
  'agent-templates',
  'harnesses',
  'model-configs',
  'runtimes',
  'egress-policies',
];

/**
 * KagentFeature
 *
 * Installs kagent (OSS) or Solo Enterprise for kagent - Kubernetes-native AI agent platform.
 *
 * Enterprise installs two charts: kagent-enterprise-crds (CRDs) + kagent-enterprise (controller).
 * UI comes from the solo-ui addon; enable the kagent tab via products.kagent.enabled=true.
 *
 * Configuration:
 * {
 *   enterprise: boolean,         // Default: false (OSS)
 *   namespace: string,           // Default: 'kagent-system'
 *   version: string,             // Chart version. Default: OSS_VERSION or ENTERPRISE_VERSION
 *   kubeContext: string,         // Optional: kube context for multi-cluster
 *   clusterName: string,        // Name this install calls its own cluster (alpha chart:
 *                                // global.cluster). Default: 'mgmt-cluster'. Must match the
 *                                // otel-collector addon's own clusterName, or the kagent UI's
 *                                // Traces tab silently shows no rows (client-side cluster filter).
 *   oidc: {
 *     issuer: string,            // Explicit OIDC issuer URL (overrides computed value)
 *     keycloakHostname: string,  // Keycloak hostname — issuer computed from this
 *     keycloakTlsEnabled: bool,  // Whether Keycloak uses HTTPS (default: false)
 *     realm: string,             // Keycloak realm (default: 'kagent')
 *     clientId: string,          // Backend/API OIDC client ID (default: 'kagent-enterprise' on the
 *                                // 1.0.0-alpha chart line, 'kagent-backend' on the old enterprise
 *                                // chart, 'kagent' on OSS)
 *     clientSecret: string,      // OIDC client secret
 *     uiClientId: string,        // Alpha chart only -- the frontend's own public client,
 *                                // distinct from clientId. Default: 'kagent-ui'
 *     // OSS only:
 *     cookieSecret: string,      // oauth2-proxy cookie secret (auto-generated if unset)
 *     redirectUrl: string,       // oauth2-proxy callback URL
 *   },
 *   hostname: string,            // Alpha chart only -- public hostname to expose the UI at over
 *                                // HTTPS via the chart's native ui.httpRoute + a Gateway this addon
 *                                // creates. Omit to skip UI exposure entirely.
 *   tls: {
 *     secretName: string,        // Default: 'kagent-ui-tls'
 *     issuer: string,            // ClusterIssuer name. Default: 'letsencrypt-dns'
 *   },
 *   gatewayClassName: string,    // GatewayClass the UI's Gateway targets. Default: 'enterprise-agentgateway'
 *   gatewaySourceRanges: string[], // Optional -- CIDR allowlist applied to the UI Gateway's
 *                                  // LoadBalancer Service (spec.loadBalancerSourceRanges) via an
 *                                  // EnterpriseAgentgatewayParameters object. Omit to leave the
 *                                  // LoadBalancer open to the internet.
 *   rbac: {                      // Alpha chart only -- drives EnterpriseKagentRBACPolicy CRs
 *                                // (see _applyRbacPolicies), matched against the Keycloak
 *                                // "Groups" token claim. Admins get kagent:* manage; writers
 *                                // (and agentregistryGroup) get manage on the agent catalog;
 *                                // readers get view-only, excluding trace payload content.
 *     adminsGroup: string,       // Default: 'kagent-admins'
 *     writersGroup: string,      // Default: 'kagent-writers'
 *     readersGroup: string,      // Default: 'kagent-readers'
 *     agentregistryGroup: string, // Default: 'agentregistry' -- granted the same access as writers
 *   },
 *   provider: {
 *     type: string,              // LLM provider type (default: 'openAI')
 *     model: string,             // Optional: model override
 *   },
 *   otel: {
 *     endpoint: string,               // OTLP gRPC endpoint for tracing
 *     captureSensitiveContent: bool,  // Capture prompt/response text on chat spans (default: false).
 *                                     // Required for kagent-ui's own tracing page to show anything --
 *                                     // captured content may be sensitive (PII, secrets in prompts).
 *                                     // Also required for evaluations (below) to grade anything --
 *                                     // without it, judge/response metrics report "not evaluated".
 *   },
 *   evaluations: {                // Agent evaluations (agentevals, kagent >= 2026.11.2). Grades
 *                                 // stored traces with a judge model and surfaces run comparisons
 *                                 // in the UI. Alpha chart only. Requires the ClickHouse telemetry
 *                                 // backend (the chart's own default -- this addon never sets
 *                                 // global.telemetry.backend) and otel.captureSensitiveContent.
 *     enabled: boolean,           // Default: false
 *     judge: {
 *       defaultModelConfig: string, // ModelConfig (name or namespace/name) LLM-judged metrics use
 *                                   // when an evaluator doesn't name its own. Required when
 *                                   // evaluations.enabled is true.
 *       namespace: string,          // Namespace of judge ModelConfigs named without one. Default:
 *                                   // release namespace.
 *       secretNames: string[],      // Secrets in the judge namespace holding judge model API keys
 *                                   // -- agentevals is granted read access to these only. Required
 *                                   // (non-empty) when evaluations.enabled is true.
 *     },
 *   },
 *   database: {
 *     bundled: boolean,          // Use bundled postgres (default: true)
 *     url: string,               // External postgres URL (when bundled: false)
 *     storageClass: string,      // Storage class for bundled postgres PVC
 *   },
 *   registerClusters: string[],  // Register clusters in the shared UI via platform.solo.io/v1alpha1
 *                                // KubernetesCluster CRs (applied against kubeContext). List this
 *                                // cluster plus relay-connected workload clusters (e.g. ['east','west'])
 *                                // so they show as registered, not just tunneled. Requires solo-ui's
 *                                // management-crds on this cluster. Default: [].
 *   ambient: boolean,            // Label namespace istio.io/dataplane-mode=ambient. Needed for
 *                                // kagent-controller to be reachable cross-cluster via
 *                                // *.mesh.internal (e.g. remote AgentRegistry registering it as a
 *                                // Runtime); outside the mesh that suffix is NXDOMAIN. Default: false.
 *   globalServices: string[],    // Services here to label solo.io/service-scope=global (e.g.
 *                                // ['kagent-controller']) for *.mesh.internal reach from other
 *                                // clusters. Applied post-install; only meaningful with ambient.
 *                                // Default: [].
 *   waypointTrustDomain: {
 *     skipValidate: boolean,     // Default: false -- sets SKIP_VALIDATE_TRUST_DOMAIN=true on
 *                                // every kagent-created waypoint on this cluster. Enterprise
 *                                // only. kagent gives no per-agent hook for this (each Agent's
 *                                // waypoint Gateway carries no infrastructure.parametersRef of
 *                                // its own -- confirmed in kagent-enterprise's
 *                                // translateWaypointGateway()), so this is necessarily
 *                                // cluster-wide: applied via an EnterpriseAgentgatewayParameters
 *                                // object referenced from the shared
 *                                // enterprise-agentgateway-waypoint GatewayClass's own
 *                                // parametersRef. Needed for multi-cluster A2A: a waypoint's
 *                                // own TrustDomainVerifier only trusts its own cluster's trust
 *                                // domain by default and rejects any cross-cluster caller's
 *                                // mTLS identity even though the underlying cert chain
 *                                // validates fine -- confirmed live and against
 *                                // agentgateway-enterprise's own source
 *                                // (crates/agentgateway/src/transport/tls.rs). Unrelated to,
 *                                // and not fixable via, istiod's PILOT_SKIP_VALIDATE_TRUST_DOMAIN
 *                                // -- agentgateway-enterprise doesn't consume istiod's xDS at
 *                                // all for this check, it has its own separate control plane.
 *   },
 *   substrate: {                  // Agent Substrate (gVisor actor/worker sandbox runtime).
 *                                 // Requires kagent-enterprise >= 1.0.0-alpha3 and a Kubernetes
 *                                 // cluster serving certificates.k8s.io/v1beta1 with
 *                                 // PodCertificateRequest/ClusterTrustBundle enabled (GKE 1.37+
 *                                 // RAPID channel; EKS cannot enable these on the managed control
 *                                 // plane). Installs a standalone "substrate" Helm release into its
 *                                 // own "ate-system" namespace (fixed by the chart), separate from
 *                                 // the two kagent releases this addon already manages.
 *     enabled: boolean,           // Default: false
 *     version: string,           // Substrate chart version. Default: SUBSTRATE_VERSION (see top of file)
 *     registry: string,          // Substrate chart OCI registry (no trailing /substrate).
 *                                // Default: SUBSTRATE_REGISTRY (see top of file)
 *     namespace: string,         // Default: 'ate-system' (effectively fixed by the chart)
 *     kubectlAteVersion: string, // kubectl-ate CLI + release-asset version. Default:
 *                                // KUBECTL_ATE_VERSION (see top of file)
 *     workerPool: {
 *       name: string,            // Default: 'kagent-default'
 *       replicas: number,        // Default: 1
 *       workerImage: string,     // Optional -- defaults to SUBSTRATE_WORKER_IMAGE_REGISTRY
 *                                // tagged with this substrate.version (ate-controller starts a
 *                                // Worker with the flags of its own version, so the two must
 *                                // match). Only set this to pin a custom build.
 *       sandboxClass: string,    // Default: 'gvisor' -- the only sandbox class substrate
 *                                // currently supports for kagent-generated ActorTemplates
 *     },
 *     snapshots: {
 *       identityAnnotation: {     // Cloud identity bound to the atelet worker's storage, as a
 *                                 // ready-to-apply KSA annotation. Sourced from the infra
 *                                 // provisioner's own terraform output (gke/eks modules in
 *                                 // cloud-provisioner/terraform-cloud-provisioner), normally
 *                                 // templated in as infra.clusters.<name>.storage.* -- never
 *                                 // hand-typed. Omit (or leave unresolved) to stay on the
 *                                 // bundled RustFS default with no external creds.
 *         key: string,            // e.g. 'iam.gke.io/gcp-service-account' or
 *                                  // 'eks.amazonaws.com/role-arn'
 *         value: string,          // e.g. a GSA email or an IRSA role ARN
 *       },
 *                                 // The atelet chart's storageBackend ('s3' bundled default |
 *                                 // 'gcs') is derived from identityAnnotation.key, not
 *                                 // separately configured -- see
 *                                 // ANNOTATION_KEY_TO_STORAGE_BACKEND. The bucket and path stay
 *                                 // per-Harness (substrate-agent feature's own
 *                                 // snapshots.bucket), never configured globally here.
 *     },
 *     onBehalfOf: {                // Optional. On-behalf-of token exchange: adds
 *                                  // atenetEgress.extraCredentialProviders/entTokenExchanges to
 *                                  // the substrate release and, on the alpha chart, sets
 *                                  // enterprise.tokenPropagation.enabled and
 *                                  // enterprise.onBehalfOf.tokenExchangeName on the controller.
 *       tokenExchangeName: string, // Required. entTokenExchanges entry name.
 *       stsHost: string,           // Required. STS host (plain in-cluster http, no TLS).
 *       stsPort: number,           // Default: 7777
 *       callerTokenProviderAddress: string, // Default:
 *                                  // 'kagent-credential-provider.<namespace>.svc:8086'
 *       actorAudiences: string[],  // 1-16 entries. Default:
 *                                  // ['http://<stsHost>:<stsPort>/oauth2/token']
 *       actorTokenExpirationSeconds: number, // 300-3600. Default: 900
 *     },
 *   },
 * }
 *
 * Environment variables:
 *   ENTERPRISE_KAGENT_LICENSE      - required for enterprise mode
 *   ENTERPRISE_AGENTGATEWAY_LICENSE - required when substrate.enabled is true (licenses
 *                                     atenet-egress/atenet-router, which run
 *                                     agentgateway-enterprise -- a different product from
 *                                     kagent-enterprise, same env var the agentgateway addon
 *                                     itself uses)
 *   OPENAI_API_KEY      - required when provider.type is 'openAI'
 *   ANTHROPIC_API_KEY   - required when provider.type is 'anthropic'
 */
export class KagentFeature extends AddonFeature {
  constructor(name, config = {}) {
    super(name, config);
    this.enterprise = config.enterprise === true;
    this.namespace = config.namespace || 'kagent-system';
    this.version = config.version || (this.enterprise ? ENTERPRISE_VERSION : OSS_VERSION);
    this.kubeContext = config.kubeContext || null;
    // Name this installation calls its own cluster (alpha chart: global.cluster).
    // Stamped into LOCAL_CLUSTER_NAME/EXTENSION_LOCAL_CLUSTER_NAME for the controller
    // and UI, and must match whatever tags the same value onto exported OTel spans
    // (see the otel-collector addon's own clusterName) -- the UI's Traces tab filters
    // rows client-side by this exact string, so a mismatch here silently empties it.
    this.clusterName = config.clusterName || 'mgmt-cluster';
    // The 1.0.0-alpha line absorbed the management/UI chart and moved OIDC to
    // enterprise.oidc.*/enterprise.rbac.roleMappings.*/enterprise.ui.frontend.oidc.clientId
    // (see _deployEnterprise). Gated on version so existing profiles on the old chart
    // (0.x) keep their exact prior behavior. The chart switched from semver to CalVer at
    // 2026.11.0 (same scheme change agentgateway-enterprise already made) -- matching only
    // `^1\.` would silently fall back to the old pre-alpha code path the moment a profile's
    // version becomes e.g. "2026.11.1", with no error.
    this.isAlphaChart = this.enterprise && /^1\.\d|^\d{4}\./.test(this.version);
    // otel's Helm value path changed between 1.0.0-alpha5 and -alpha6: alpha5 nests tracing
    // under otel.tracing.enabled/otel.tracing.exporter.otlp.endpoint, alpha6 moved it to
    // otel.traces.enabled/otel.traces.endpoint. Helm silently drops unknown keys rather than
    // erroring, so sending the wrong one leaves tracing disabled with no feedback -- live-
    // confirmed (2026-10-04) as the reason ClickHouse's genai_spans/kagent_chat_spans stayed
    // empty on alpha5 despite real chat activity and a healthy otel-collector pipeline (confirmed
    // by substrate's own spans landing fine in the same otel_traces_json table).
    const alphaGen = /^1\.0\.0-alpha(\d+)/.exec(this.version);
    this.usesLegacyOtelSchema = !!alphaGen && Number(alphaGen[1]) <= 5;

    this.crdsOci = this.enterprise
      ? `${ENTERPRISE_REGISTRY}/kagent-enterprise-crds`
      : `${OSS_REGISTRY}/kagent-crds`;
    this.controllerOci = this.enterprise
      ? `${ENTERPRISE_REGISTRY}/kagent-enterprise`
      : `${OSS_REGISTRY}/kagent`;

    // OIDC: compute issuer from keycloakHostname if not explicit
    const oidc = config.oidc || {};
    if (oidc.issuer) {
      this.oidcIssuer = oidc.issuer;
    } else if (oidc.keycloakHostname) {
      const scheme = oidc.keycloakTlsEnabled ? 'https' : 'http';
      const realm = oidc.realm || 'kagent';
      this.oidcIssuer = `${scheme}://${oidc.keycloakHostname}/realms/${realm}`;
    } else {
      this.oidcIssuer = null;
    }

    // Backend/API client (old chart: kagent-backend, alpha chart: kagent-enterprise)
    this.oidcClientId =
      oidc.clientId ||
      (this.isAlphaChart ? 'kagent-enterprise' : this.enterprise ? 'kagent-backend' : 'kagent');
    this.oidcClientSecret = oidc.clientSecret || null;
    // Alpha chart only: the frontend's own public client, distinct from the backend's.
    this.oidcUiClientId = oidc.uiClientId || 'kagent-ui';

    // OSS-only: oauth2-proxy
    this.oidcCookieSecret = oidc.cookieSecret || null;
    this.oidcRedirectUrl = oidc.redirectUrl || null;

    // HTTPS UI exposure (alpha chart only -- see _applyAlphaUiExposure)
    this.hostname = config.hostname || null;
    const tls = config.tls || {};
    this.tlsSecretName = tls.secretName || 'kagent-ui-tls';
    this.tlsIssuer = tls.issuer || 'letsencrypt-dns';
    this.gatewayClassName = config.gatewayClassName || 'enterprise-agentgateway';
    // Profile YAML may mix a whole-list template token (resolves to an array) with
    // individual CIDR tokens in the same list -- .flat() collapses that one level so this
    // is always a flat string[], never a jagged array (the Gateway controller rejects a
    // nested array for the native k8s loadBalancerSourceRanges field; confirmed live).
    this.gatewaySourceRanges = Array.isArray(config.gatewaySourceRanges)
      ? config.gatewaySourceRanges.flat().filter(Boolean)
      : config.gatewaySourceRanges || null;

    // RBAC group -> kagent role mappings (enterprise)
    const rbac = config.rbac || {};
    this.rbacAdminsGroup = rbac.adminsGroup || 'kagent-admins';
    this.rbacWritersGroup = rbac.writersGroup || 'kagent-writers';
    this.rbacReadersGroup = rbac.readersGroup || 'kagent-readers';
    this.rbacAgentregistryGroup = rbac.agentregistryGroup || 'agentregistry';

    // LLM provider
    const provider = config.provider || {};
    this.providerType = provider.type || 'openAI';
    this.providerModel = provider.model || null;

    // OTel tracing
    const otel = config.otel || {};
    this.otlpEndpoint = otel.endpoint || null;
    // OTEL_EXPORTER_OTLP_TRACES_ENDPOINT must be a full URL - a bare host:port is misparsed by
    // Go's url.Parse (host read as scheme), leaving an empty target and the runtime error
    // "delegating_resolver: invalid target address \"\": missing address".
    if (this.otlpEndpoint && !/^https?:\/\//.test(this.otlpEndpoint)) {
      this.otlpEndpoint = `http://${this.otlpEndpoint}`;
    }
    // Off by default upstream (OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=NO_CONTENT):
    // without it, chat spans carry no prompt/response text (source-confirmed, 2026-09-28,
    // github.com/kagent-dev/kagent/go core/internal/translator/otel.go). Suspected -- not yet
    // reproduced end to end -- as the reason kagent-ui's own tracing page renders no traces
    // even though real spans and trace groups already exist in ClickHouse.
    this.captureSensitiveContent = !!otel.captureSensitiveContent;

    // Agent evaluations (agentevals) -- alpha chart only, see validate() and
    // _appendEvaluationsArgs
    const evaluations = config.evaluations || {};
    const evaluationsJudge = evaluations.judge || {};
    this.evaluations = {
      enabled: evaluations.enabled === true,
      judge: {
        defaultModelConfig: evaluationsJudge.defaultModelConfig || null,
        namespace: evaluationsJudge.namespace || null,
        secretNames: Array.isArray(evaluationsJudge.secretNames)
          ? evaluationsJudge.secretNames
          : [],
      },
    };

    // Database
    const database = config.database || {};
    this.databaseBundled = database.bundled !== false;
    this.databaseUrl = database.url || null;
    this.databaseStorageClass = database.storageClass || null;

    // Fleet registration: announces clusters to the shared UI's Connected Clusters list
    this.registerClusters = Array.isArray(config.registerClusters) ? config.registerClusters : [];

    // Cross-cluster mesh visibility
    this.ambient = config.ambient === true;
    this.globalServices = Array.isArray(config.globalServices) ? config.globalServices : [];

    // Waypoint cross-cluster trust domain (enterprise only)
    const waypointTrustDomain = config.waypointTrustDomain || {};
    this.waypointSkipValidateTrustDomain = waypointTrustDomain.skipValidate === true;
    this.waypointTrustDomainParamsName = 'kagent-waypoint-trust-domain-params';

    // Agent Substrate (kagent 1.0.0-alpha line; standalone chart in ate-system)
    const substrate = config.substrate || {};
    const substrateWorkerPool = substrate.workerPool || {};
    const substrateSnapshots = substrate.snapshots || {};
    const substrateVersion = substrate.version || SUBSTRATE_VERSION;
    this.substrate = {
      enabled: substrate.enabled === true,
      version: substrateVersion,
      registry: substrate.registry || SUBSTRATE_REGISTRY,
      namespace: substrate.namespace || SUBSTRATE_NAMESPACE,
      kubectlAteVersion: substrate.kubectlAteVersion || KUBECTL_ATE_VERSION,
      workerPool: {
        name: substrateWorkerPool.name || 'kagent-default',
        replicas: substrateWorkerPool.replicas || 1,
        // Must match the substrate chart version exactly (ate-controller starts a Worker
        // with the flags of its own version) -- derived from it rather than independently
        // configured, so the two can never drift apart. Override only for a custom build.
        workerImage:
          substrateWorkerPool.workerImage ||
          `${SUBSTRATE_WORKER_IMAGE_REGISTRY}/ateworker-gvisor:v${substrateVersion}`,
        sandboxClass: substrateWorkerPool.sandboxClass || 'gvisor',
      },
      snapshots: {
        // Ready-to-apply KSA annotation (kubectl annotate key=value) identifying the
        // cloud identity bound to the atelet worker's storage -- sourced from the infra
        // provisioner's own terraform output (see TemplateResolver's
        // infra.clusters.<name>.storage.* and terraform-cloud.js's extractStorageInfo).
        // Null when substrate snapshot storage wasn't provisioned for this cluster, which
        // leaves the atelet worker on its bundled RustFS default (no external creds).
        identityAnnotationKey: substrateSnapshots.identityAnnotation?.key || null,
        identityAnnotationValue: substrateSnapshots.identityAnnotation?.value || null,
        // Selects the atelet worker's storage client -- derived from the annotation key
        // rather than separately configured, so it can never drift out of sync with it.
        // The bucket and path stay per-Harness (substrate-agent feature's own
        // snapshots.bucket), never configured globally on the worker.
        backend:
          ANNOTATION_KEY_TO_STORAGE_BACKEND[substrateSnapshots.identityAnnotation?.key] || 's3',
      },
      onBehalfOf: null,
    };
    const onBehalfOf = substrate.onBehalfOf;
    if (onBehalfOf) {
      const stsPort = onBehalfOf.stsPort || 7777;
      this.substrate.onBehalfOf = {
        tokenExchangeName: onBehalfOf.tokenExchangeName,
        stsHost: onBehalfOf.stsHost,
        stsPort,
        callerTokenProviderAddress:
          onBehalfOf.callerTokenProviderAddress ||
          `kagent-credential-provider.${this.namespace}.svc:8086`,
        // atenet-egress requires 1-16 audiences; the OBO docs use the STS token endpoint URL.
        actorAudiences: onBehalfOf.actorAudiences || [
          `http://${onBehalfOf.stsHost}:${stsPort}/oauth2/token`,
        ],
        actorTokenExpirationSeconds: onBehalfOf.actorTokenExpirationSeconds || 900,
      };
    }
  }

  validate() {
    if (this.enterprise && !process.env.ENTERPRISE_KAGENT_LICENSE) {
      throw new Error(
        'ENTERPRISE_KAGENT_LICENSE environment variable is required for kagent Enterprise'
      );
    }
    if (this.substrate.enabled && !process.env.ENTERPRISE_AGENTGATEWAY_LICENSE) {
      throw new Error(
        'ENTERPRISE_AGENTGATEWAY_LICENSE environment variable is required for Agent Substrate (licenses atenet-egress/atenet-router, which run agentgateway-enterprise)'
      );
    }
    if (
      this.substrate.enabled &&
      this.substrate.snapshots.identityAnnotationKey &&
      !this.substrate.snapshots.identityAnnotationValue
    ) {
      throw new Error(
        'substrate.snapshots.identityAnnotation.value is required when identityAnnotation.key is set'
      );
    }
    if (this.substrate.onBehalfOf && !this.substrate.enabled) {
      throw new Error('substrate.onBehalfOf requires substrate.enabled: true');
    }
    if (this.substrate.onBehalfOf && !this.substrate.onBehalfOf.tokenExchangeName) {
      throw new Error(
        'substrate.onBehalfOf.tokenExchangeName is required when substrate.onBehalfOf is set'
      );
    }
    if (this.substrate.onBehalfOf && !this.substrate.onBehalfOf.stsHost) {
      throw new Error('substrate.onBehalfOf.stsHost is required when substrate.onBehalfOf is set');
    }
    if (this.substrate.onBehalfOf) this._stsControllerDeployment();
    if (this.evaluations.enabled && !this.evaluations.judge.defaultModelConfig) {
      throw new Error(
        'evaluations.judge.defaultModelConfig is required when evaluations.enabled is true'
      );
    }
    if (this.evaluations.enabled && this.evaluations.judge.secretNames.length === 0) {
      throw new Error(
        'evaluations.judge.secretNames must list at least one Secret when evaluations.enabled is true'
      );
    }
    return true;
  }

  async deploy() {
    const mode = this.enterprise ? 'Enterprise' : 'OSS';
    this.log(`Installing kagent ${mode} ${this.version}`);
    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner, this.kubeContext);

    if (this.ambient) {
      await KubernetesHelper.kubectl(
        [
          ...(this.kubeContext ? [`--context=${this.kubeContext}`] : []),
          'label',
          'namespace',
          this.namespace,
          'istio.io/dataplane-mode=ambient',
          '--overwrite',
        ],
        { spinner: this.spinner }
      );
    }

    // 1. CRDs
    this.log('Installing kagent CRDs');
    const crdsArgs = [
      'upgrade',
      '-i',
      CRDS_RELEASE,
      this.crdsOci,
      '-n',
      this.namespace,
      '--version',
      this.version,
      '--wait',
      ...helmCtxArgs,
    ];
    // WorkerPool CRD only renders when substrate.enabled=true on this release.
    if (this.enterprise && this.substrate.enabled) {
      crdsArgs.push('--set', 'substrate.enabled=true');
    }
    await KubernetesHelper.helm(crdsArgs, { spinner: this.spinner });

    if (this.enterprise) {
      await this._deployEnterprise(helmCtxArgs);
    } else {
      await this._deployOSS(helmCtxArgs);
    }

    await this._registerClusters();
    await this._labelGlobalServices();
    await this._applyWaypointTrustDomainConfig();

    this.log(`kagent ${mode} installed successfully.`, 'success');
  }

  /**
   * Cluster-wide override for every kagent-created waypoint's own
   * TrustDomainVerifier (agentgateway-enterprise) -- see waypointTrustDomain's
   * doc comment above for why this can't be scoped narrower than the shared
   * enterprise-agentgateway-waypoint GatewayClass. Requires that GatewayClass
   * to already exist (created by the kagent-enterprise chart install above).
   */
  async _applyWaypointTrustDomainConfig() {
    if (!this.enterprise || !this.waypointSkipValidateTrustDomain) return;

    await this.applyResource(
      {
        apiVersion: 'enterpriseagentgateway.solo.io/v1alpha1',
        kind: 'EnterpriseAgentgatewayParameters',
        metadata: { name: this.waypointTrustDomainParamsName, namespace: this.namespace },
        spec: {
          env: [{ name: 'SKIP_VALIDATE_TRUST_DOMAIN', value: 'true' }],
        },
      },
      this.kubeContext
    );

    await KubernetesHelper.kubectl(
      [
        ...(this.kubeContext ? [`--context=${this.kubeContext}`] : []),
        'patch',
        'gatewayclass',
        'enterprise-agentgateway-waypoint',
        '--type=merge',
        '-p',
        JSON.stringify({
          spec: {
            parametersRef: {
              group: 'enterpriseagentgateway.solo.io',
              kind: 'EnterpriseAgentgatewayParameters',
              name: this.waypointTrustDomainParamsName,
              namespace: this.namespace,
            },
          },
        }),
      ],
      { spinner: this.spinner }
    );

    this.log(
      "Disabled cross-cluster trust-domain validation on every kagent waypoint (SKIP_VALIDATE_TRUST_DOMAIN=true, via GatewayClass 'enterprise-agentgateway-waypoint')",
      'success'
    );
  }

  /**
   * Label Services for cross-cluster (*.mesh.internal) visibility. Runs post-install -
   * the kagent-controller Service doesn't exist until then.
   */
  async _labelGlobalServices() {
    if (this.globalServices.length === 0) return;

    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    for (const svcName of this.globalServices) {
      this.log(`Labeling service "${svcName}" for global (cross-cluster) visibility`, 'info');
      await KubernetesHelper.kubectl(
        [
          ...ctxArgs,
          'label',
          'service',
          svcName,
          '-n',
          this.namespace,
          'solo.io/service-scope=global',
          '--overwrite',
        ],
        { spinner: this.spinner }
      );
    }
  }

  /**
   * Register clusters with the shared UI's fleet controller so they show in Connected
   * Clusters (not just a tunneled relay). Plain marker (platform.solo.io/v1alpha1
   * KubernetesCluster, spec: {}); doesn't affect telemetry, which flows regardless.
   */
  async _registerClusters() {
    if (this.registerClusters.length === 0) return;

    this.log(
      `Registering clusters with the shared UI: ${this.registerClusters.join(', ')}`,
      'info'
    );
    for (const clusterName of this.registerClusters) {
      await this.applyResource(
        {
          apiVersion: 'platform.solo.io/v1alpha1',
          kind: 'KubernetesCluster',
          metadata: { name: clusterName },
        },
        this.kubeContext
      );
    }
    this.log('Cluster registration complete', 'success');
  }

  async _deployEnterprise(helmCtxArgs) {
    const licenseKey = process.env.ENTERPRISE_KAGENT_LICENSE;

    if (this.substrate.enabled) {
      // The substrate chart bundles atenet-egress/atenet-router, which run the
      // agentgateway-enterprise binary -- a different product from kagent-enterprise, with
      // its own license, strictly validated at startup ("license does not cover the
      // required product", confirmed live). Not ENTERPRISE_KAGENT_LICENSE -- reuse the same
      // env var the agentgateway addon itself already uses successfully.
      const substrateLicenseKey = process.env.ENTERPRISE_AGENTGATEWAY_LICENSE;
      await this._ensureAteSystemNamespace();
      // Generated (or read back) before either install -- both the main release's own
      // rustfs.accessKey/secretKey and the atelet chart's credentialsSecret must agree.
      // Bundle only when there's no cloud identity at all (local/BYO cluster) -- backend
      // is 's3' both for that case and for a real external S3 bucket (EKS's
      // eks.amazonaws.com/role-arn), so it can't drive this decision on its own.
      const rustfsBundled = !this.substrate.snapshots.identityAnnotationKey;
      const rustfsCreds = rustfsBundled ? await this._ensureRustfsCredentials() : null;
      const atePath = await this._ensureKubectlAte();
      // Must exist before any substrate pod is created -- its pods request certificates
      // immediately on creation, even with the first install below's --wait=false.
      await this._installPodCertController(helmCtxArgs, atePath);
      // Same reasoning: ate-api-server reads its connection-string Secrets on every start,
      // so both must exist before its first pod is even created.
      await this._deployBundledPostgres();
      // kagent-controller (below, "Installing kagent controller") shares this same bundled
      // Postgres with its own schema/roles -- must exist before the controller is installed.
      await this._wireKagentControllerPostgres();
      await this._installSubstrateCrds(helmCtxArgs);
      await this._installSubstrateRelease(helmCtxArgs, substrateLicenseKey, { rustfsCreds });
      // Must land after substrate's first pass (its "atelet" ServiceAccount is what gets
      // annotated next) but can run before crypto bootstrap -- atelet only depends on the pod
      // certificate controller (already installed above), not the JWT/CA pools.
      await this._installSubstrateAtelet(helmCtxArgs);
      await this._ensureAteletWorkloadIdentity();
      await this._bootstrapSubstrateCrypto(atePath);
      // Re-apply with the same values now that the crypto pools/authentication ConfigMap
      // exist, so pods that were waiting on that material pick it up -- the first install
      // above runs before any of it exists (--wait=false there; --wait here).
      await this._installSubstrateRelease(helmCtxArgs, substrateLicenseKey, {
        wait: true,
        rustfsCreds,
      });
      await this._waitForSubstrateReady();
      await this._restartStsController();
    }

    // Alpha chart only: bundles its own ClickHouse (see CLICKHOUSE_CREDENTIALS_SECRET).
    const clickhouseCreds = this.isAlphaChart ? await this._ensureClickhouseCredentials() : null;

    // Alpha chart: the OIDC secretRef and the UI's Gateway/Certificate must exist before
    // the controller renders enterprise.oidc.secretRef / ui.httpRoute.parentRefs below.
    await this._ensureKagentEnterpriseOidcSecret();
    await this._ensureUiGateway();

    // 2. Controller
    this.log('Installing kagent controller');
    const controllerArgs = [
      'upgrade',
      '-i',
      CONTROLLER_RELEASE,
      this.controllerOci,
      '-n',
      this.namespace,
      '--version',
      this.version,
      '--wait',
      '--timeout',
      '10m',
      '--set-string',
      `global.licensing.licenseKey=${licenseKey}`,
      ...helmCtxArgs,
    ];

    if (this.isAlphaChart) {
      // 1.0.0-alpha line: OIDC lives under enterprise.oidc.*, and the frontend registers its
      // own public client separately from the backend's. No jwksUrl override and no #1829
      // envFrom workaround here -- both were fixes for the old chart's specific bugs (EKS OIDC
      // discovery trust, a ConfigMap envFrom gap); neither is confirmed to apply to the alpha
      // chart, so they're not carried over speculatively. config/values.yaml is the old chart's
      // schema (rbac.roleMapping.*) and the alpha chart's own validation.yaml fails the render
      // if that key is present at all -- even set to null, since Helm's null-deletes-a-key merge
      // isn't guaranteed across a --values file and a --set override. So skip that file here and
      // re-apply its bundled-postgres setting directly at its new path.
      controllerArgs.push(
        '--set',
        'database.postgres.bundled.enabled=true',
        '--set',
        // Off by default -- without it the controller never mounts its postgres.podcert.ate.dev
        // client-cert volume, which the bundled Postgres's pg_hba.conf requires (cert-only
        // auth). See _wireKagentControllerPostgres.
        'database.postgres.clientCertificate.enabled=true',
        '--set',
        // Off by default -- without it the controller has no podidentity.podcert.ate.dev/
        // servicedns.podcert.ate.dev mTLS client identity, and its substrate gRPC client (used
        // for the Agent Substrate control-plane connection at startup) hangs until it times
        // out: "substrate: dial ate-api ... context deadline exceeded" -- confirmed live,
        // 2026-10-31. Mirrors the postgres client-cert setting just above.
        'controller.substrateClientCertificate.enabled=true',
        // Explicit rather than left to the chart's own platformLocalClusterName fallback
        // (also "mgmt-cluster"), so this value is visible in one place instead of an
        // implicit agreement between this addon's default and the chart's default.
        '--set-string',
        `global.cluster=${this.clusterName}`,
        // Chart default reserves a full 2 CPUs for the bundled ClickHouse -- too much on a
        // single-node demo cluster. Limit stays at the chart default so it can still burst.
        '--set',
        'clickhouse.resources.requests.cpu=300m',
        // Server-side (clickhouse.auth.*), controller-side (enterprise.database.clickhouse.*),
        // and the chart's own bundled telemetry collector (telemetry.clickhouse.*) must all
        // agree -- generated once per install, see _ensureClickhouseCredentials. ent_validation.yaml
        // fails the install otherwise (telemetry.clickhouse.* defaults to the chart's own
        // hardcoded password, which never matches a freshly generated one).
        '--set-string',
        `clickhouse.auth.username=${clickhouseCreds.username}`,
        '--set-string',
        `clickhouse.auth.password=${clickhouseCreds.password}`,
        '--set-string',
        `enterprise.database.clickhouse.username=${clickhouseCreds.username}`,
        '--set-string',
        `enterprise.database.clickhouse.password=${clickhouseCreds.password}`,
        '--set-string',
        `telemetry.clickhouse.username=${clickhouseCreds.username}`,
        '--set-string',
        `telemetry.clickhouse.password=${clickhouseCreds.password}`
      );

      if (this.oidcIssuer) {
        controllerArgs.push(
          '--set',
          `enterprise.oidc.issuer=${this.oidcIssuer}`,
          '--set',
          `enterprise.oidc.clientId=${this.oidcClientId}`,
          '--set',
          // Must match the Keycloak client's own audience mapper value (see this.config's
          // keycloak realm setup) -- confirmed live (2026-10-31) that a client ID here instead
          // of a dedicated audience value makes the controller reject every token with a bare
          // 401. Explicit rather than left to the chart's own default (the same value, as of
          // 1.0.0-alpha12) for the same reason global.cluster is set explicitly above.
          'enterprise.oidc.allowedAudiences[0]=kagent-enterprise-api',
          '--set',
          'enterprise.oidc.secretRef=kagent-enterprise-oidc-secret',
          '--set',
          'enterprise.oidc.secretKey=clientSecret',
          '--set',
          `enterprise.ui.frontend.oidc.clientId=${this.oidcUiClientId}`
        );
      }
    } else {
      controllerArgs.push('--values', path.join(CONFIG_DIR, 'values.yaml'));

      if (this.oidcIssuer) {
        controllerArgs.push(
          '--set',
          `oidc.issuer=${this.oidcIssuer}`,
          '--set',
          `oidc.clientId=${this.oidcClientId}`,
          '--set',
          `rbac.roleMapping.roleMappings.${this.rbacAdminsGroup}=global.Admin`,
          '--set',
          `rbac.roleMapping.roleMappings.${this.rbacWritersGroup}=global.Writer`,
          '--set',
          `rbac.roleMapping.roleMappings.${this.rbacReadersGroup}=global.Reader`,
          '--set',
          `rbac.roleMapping.roleMappings.${this.rbacAgentregistryGroup}=global.Writer`
        );
        if (this.oidcClientSecret) {
          controllerArgs.push('--set-string', `oidc.secret=${this.oidcClientSecret}`);
        }
      }

      // Force in-cluster JWKS URL: EKS OIDC discovery returns an external URL
      // (oidc.eks.*.amazonaws.com) whose cert the rest.Config HTTP client doesn't trust.
      controllerArgs.push(
        '--set',
        'kubernetes.jwksUrl=https://kubernetes.default.svc/openid/v1/jwks'
      );

      // Workaround for kagent-enterprise chart bug: oidc.issuer writes OIDC_ISSUER into the
      // kagent-enterprise-config ConfigMap, but the controller only envFrom-mounts
      // kagent-controller - so OIDC vars never reach the pod, leaving it in auto-auth mode
      // (401 on all /api/proxy/cluster/<cluster>/api/* requests). Mounting the enterprise config
      // fixes it. Ref: https://github.com/solo-io/kagent-enterprise/issues/1829
      controllerArgs.push(
        '--set-json',
        'controller.envFrom=[{"configMapRef":{"name":"kagent-enterprise-config"}}]'
      );
    }

    this._appendProviderArgs(controllerArgs);
    this._appendDatabaseArgs(controllerArgs);

    if (this.otlpEndpoint) {
      controllerArgs.push(
        '--set',
        this.usesLegacyOtelSchema ? 'otel.tracing.enabled=true' : 'otel.traces.enabled=true',
        '--set',
        this.usesLegacyOtelSchema
          ? `otel.tracing.exporter.otlp.endpoint=${this.otlpEndpoint}`
          : `otel.traces.endpoint=${this.otlpEndpoint}`
      );
      if (this.captureSensitiveContent) {
        if (this.isAlphaChart) {
          // global.telemetry.captureContent is the chart's one supported content switch as of
          // 2026.11.2 (confirmed against the published chart's _ent_helpers.tpl/ent_validation.yaml):
          // it fans out to config.telemetry.captureContent (controller) and
          // config.runtimeDefaults.telemetry.captureContent (every Harness workload) on its own,
          // and the chart refuses an install that sets either of those directly. Also required for
          // evaluations (see _appendEvaluationsArgs) to grade anything.
          controllerArgs.push('--set', 'global.telemetry.captureContent=true');
        } else {
          // Pre-alpha chart: no global.telemetry.captureContent key exists, so fall back to the
          // raw OTel env var the controller reads at startup and mirrors onto every Harness
          // workload's own env (core/internal/translator/otel.go TelemetryEnvironment).
          controllerArgs.push(
            '--set-json',
            'controller.env=[{"name":"OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT","value":"SPAN_ONLY"}]'
          );
        }
      }
    }

    for (const flag of this._buildSubstrateControllerArgs()) {
      controllerArgs.push('--set', flag);
    }

    this._appendUiHttpRouteArgs(controllerArgs);
    this._appendEvaluationsArgs(controllerArgs);
    this._appendOnBehalfOfArgs(controllerArgs);

    await KubernetesHelper.helm(controllerArgs, { spinner: this.spinner });
    await KubernetesHelper.assertHelmDeployed(CONTROLLER_RELEASE, this.namespace, this.kubeContext);

    // 3. OBO signing key secret (controller watches secret/jwt)
    await this._ensureOboSigningKey();

    // 4. Catalog RBAC (requires the enterprisekagentrbacpolicies CRD, installed in step 1)
    await this._applyRbacPolicies();
  }

  /**
   * Apply EnterpriseKagentRBACPolicy CRs (alpha chart only) so catalog access is scoped by
   * Keycloak group instead of the chart's own default-allow (every authenticated caller sees
   * and can change every Agent/Harness/etc. once there's zero policies -- confirmed live,
   * 2026-10-31, via docs.solo.io/kagent/1.0.x/security/policies/). Principals match on the
   * `groups` attribute, which reads the token claim enterprise.rbac.groupsClaim names
   * (default, and this chart's default: "Groups") -- the keycloak addon's own group-membership
   * mapper already emits a claim literally named "Groups" (see addGroupsClaimMapper), so no
   * Helm-side override is needed here.
   *
   * Replaced the previous enterprise.rbac.roleMapper/roleMappings.* --set flags this method's
   * call site used to carry: confirmed (2026-10-31) those keys don't exist anywhere in the
   * 1.0.0-alpha12 chart's values.yaml or templates -- Helm silently drops unknown keys, so they
   * were a no-op, which is the real reason every authenticated user had full access until now.
   *
   * Order matters: the docs warn that creating any policy flips the whole cluster to
   * default-deny immediately, including for admins, unless a matching policy already exists --
   * the admin policy is applied first below for that reason.
   */
  async _applyRbacPolicies() {
    if (!this.isAlphaChart || !this.oidcIssuer) return;

    const grant = (name, resource, accessLevel) => ({
      name,
      resource: `kagent:${resource}`,
      accessLevel,
    });

    const policies = [
      {
        name: 'kagent-admins-manage-all',
        groups: [this.rbacAdminsGroup],
        grants: [grant('manage-all', '*', 'manage')],
      },
      {
        name: 'kagent-writers-manage-catalog',
        groups: [this.rbacWritersGroup, this.rbacAgentregistryGroup],
        grants: RBAC_CATALOG_RESOURCES.map(resource =>
          grant(`manage-${resource}`, resource, 'manage')
        ),
      },
      {
        name: 'kagent-readers-view-catalog',
        groups: [this.rbacReadersGroup],
        grants: [
          ...RBAC_CATALOG_RESOURCES.map(resource => grant(`view-${resource}`, resource, 'view')),
          // Trace metadata/graphs only, deliberately not `kagent:traces:payloads` -- that would
          // expose every user's prompt/response/tool text to the readers group.
          grant('view-traces', 'traces', 'view'),
        ],
      },
    ];

    this.log('Applying kagent catalog RBAC policies (EnterpriseKagentRBACPolicy)');
    for (const policy of policies) {
      await this.applyResource(
        {
          apiVersion: 'kagent-enterprise.solo.io/v1alpha1',
          kind: 'EnterpriseKagentRBACPolicy',
          metadata: { name: policy.name, namespace: this.namespace },
          spec: {
            principals: [{ all: [{ attribute: 'groups', values: policy.groups }] }],
            grants: policy.grants,
          },
        },
        this.kubeContext
      );
    }
    this.log(
      'Catalog RBAC applied: admins manage everything, writers/agentregistry manage the agent catalog, readers view only (no trace payload access)',
      'success'
    );
  }

  async _deployOSS(helmCtxArgs) {
    const ossArgs = [
      'upgrade',
      '-i',
      CONTROLLER_RELEASE,
      this.controllerOci,
      '-n',
      this.namespace,
      '--version',
      this.version,
      '--wait',
      '--timeout',
      '10m',
      '--values',
      path.join(CONFIG_DIR, 'values.yaml'),
      ...helmCtxArgs,
    ];

    // OSS: oauth2-proxy sidecar for OIDC
    if (this.oidcIssuer) {
      const cookieSecret = this.oidcCookieSecret || this._randomCookieSecret();
      ossArgs.push(
        '--set',
        'oauth2-proxy.enabled=true',
        '--set',
        'controller.auth.mode=secured',
        '--set',
        `oauth2-proxy.config.clientID=${this.oidcClientId}`,
        '--set-string',
        `oauth2-proxy.config.clientSecret=${this.oidcClientSecret || ''}`,
        '--set-string',
        `oauth2-proxy.config.cookieSecret=${cookieSecret}`,
        '--set',
        'oauth2-proxy.extraEnv[0].name=OIDC_ISSUER_URL',
        '--set',
        `oauth2-proxy.extraEnv[0].value=${this.oidcIssuer}`
      );
      if (this.oidcRedirectUrl) {
        ossArgs.push(
          '--set',
          'oauth2-proxy.extraEnv[1].name=OIDC_REDIRECT_URL',
          '--set',
          `oauth2-proxy.extraEnv[1].value=${this.oidcRedirectUrl}`
        );
      }
    }

    if (this.otlpEndpoint) {
      ossArgs.push(
        '--set',
        'otel.traces.enabled=true',
        '--set',
        `otel.traces.endpoint=${this.otlpEndpoint}`
      );
    }

    this._appendProviderArgs(ossArgs);
    this._appendDatabaseArgs(ossArgs);

    await KubernetesHelper.helm(ossArgs, { spinner: this.spinner });
    await KubernetesHelper.assertHelmDeployed(CONTROLLER_RELEASE, this.namespace, this.kubeContext);
  }

  /**
   * kubectl-ate release asset name matching this platform.
   */
  _kubectlAteAssetName() {
    const osMap = { darwin: 'darwin', linux: 'linux' };
    const archMap = { x64: 'amd64', arm64: 'arm64' };
    const os = osMap[process.platform] || process.platform;
    const arch = archMap[process.arch] || process.arch;
    return `kubectl-ate-${os}-${arch}`;
  }

  /**
   * Download URL for the kubectl-ate CLI release asset matching this platform.
   */
  _kubectlAteDownloadUrl() {
    return `https://github.com/kagent-dev/substrate/releases/download/${this.substrate.kubectlAteVersion}/${this._kubectlAteAssetName()}`;
  }

  /**
   * URL for the per-asset SHA256 checksum file substrate publishes alongside each
   * kubectl-ate binary (confirmed against the v1.0.0 release assets).
   */
  _kubectlAteChecksumUrl() {
    return `${this._kubectlAteDownloadUrl()}.sha256`;
  }

  /**
   * Extracts a SHA256 hex digest from a checksum file's contents. Accepts both the
   * `sha256sum`-style "<hex>  <filename>" format and a bare hex digest, and matches
   * against filename when one is present (a multi-asset checksums.txt would list more
   * than one line).
   */
  _parseSha256Checksum(content, filename) {
    if (!content) return null;
    for (const line of content.split('\n')) {
      const match = line.trim().match(/^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/);
      if (!match) continue;
      if (match[2] && filename && match[2].trim() !== filename) continue;
      return match[1].toLowerCase();
    }
    return null;
  }

  /**
   * Substrate-related --set flags for the kagent controller release (bare
   * key=value strings; caller decides --set vs --set-string). Points the
   * controller at the standalone substrate release (fixed service names --
   * substrate.fullname/role.yaml hardcode "ate-system") and creates a
   * WorkerPool from this release for Harnesses to reference via
   * spec.substrate.workerPoolRef (no controller-level default pool anymore).
   */
  _buildSubstrateControllerArgs() {
    if (!this.substrate.enabled) return [];
    const ateNs = this.substrate.namespace;
    const wp = this.substrate.workerPool;
    return [
      // The substrate release itself (installed separately, see _installSubstrateRelease)
      // is not a subchart of this release, so this stays false here.
      'substrate.enabled=false',
      'controller.substrate.enabled=true',
      `controller.substrate.ateApiEndpoint=dns:///api.${ateNs}.svc:443`,
      `controller.substrate.atenetRouterURL=http://atenet-router.${ateNs}.svc:80`,
      'substrateWorkerPool.create=true',
      `substrateWorkerPool.name=${wp.name}`,
      `substrateWorkerPool.replicas=${wp.replicas}`,
      `substrateWorkerPool.workerImage=${wp.workerImage}`,
      `substrateWorkerPool.sandboxClass=${wp.sandboxClass}`,
    ];
  }

  /**
   * Reconcile the Secret the alpha chart's enterprise.oidc.secretRef points at.
   * Always re-applied (not skip-if-exists) since the client secret can rotate.
   */
  async _ensureKagentEnterpriseOidcSecret() {
    if (!this.isAlphaChart || !this.oidcIssuer || !this.oidcClientSecret) return;

    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';

    this.log('Reconciling kagent-enterprise-oidc-secret');
    const result = await CommandRunner.exec(
      `kubectl ${ctxStr}create secret generic kagent-enterprise-oidc-secret -n ${this.namespace} --from-literal=clientSecret="${this.oidcClientSecret}" --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
      { ignoreError: true }
    );
    if (result.exitCode) {
      throw new Error(
        `Failed to reconcile kagent-enterprise-oidc-secret: ${result.stderr?.trim()}`
      );
    }
  }

  /**
   * Certificate + Gateway for the UI's HTTPS listener (alpha chart only). The chart's own
   * ui.httpRoute.* values (see _appendUiHttpRouteArgs) attach an HTTPRoute to this Gateway --
   * created here rather than by the chart since a Gateway is cluster infrastructure, not a
   * per-release object.
   */
  async _ensureUiGateway() {
    if (!this.isAlphaChart || !this.hostname) return;

    await this.applyResource(
      {
        apiVersion: 'cert-manager.io/v1',
        kind: 'Certificate',
        metadata: { name: this.tlsSecretName, namespace: this.namespace },
        spec: {
          secretName: this.tlsSecretName,
          issuerRef: { name: this.tlsIssuer, kind: 'ClusterIssuer' },
          dnsNames: [this.hostname],
        },
      },
      this.kubeContext
    );

    const spec = {
      gatewayClassName: this.gatewayClassName,
      listeners: [
        {
          name: 'https',
          port: 443,
          protocol: 'HTTPS',
          hostname: this.hostname,
          tls: {
            mode: 'Terminate',
            certificateRefs: [{ name: this.tlsSecretName, kind: 'Secret' }],
          },
          allowedRoutes: { namespaces: { from: 'Same' } },
        },
      ],
    };

    if (this.gatewaySourceRanges) {
      // Native spec.loadBalancerSourceRanges (what GCP's Gateway LB honors directly) plus
      // nlbSourceRangeAnnotations (a no-op on GCP; on AWS it's what selects NLB over the
      // in-tree Classic ELB default once aws-load-balancer-controller is installed).
      const nlbAnnotations = nlbSourceRangeAnnotations(this.gatewaySourceRanges);
      await this.applyResource(
        {
          apiVersion: 'enterpriseagentgateway.solo.io/v1alpha1',
          kind: 'EnterpriseAgentgatewayParameters',
          metadata: { name: 'kagent-ui-https-params', namespace: this.namespace },
          spec: {
            service: {
              ...(nlbAnnotations ? { metadata: { annotations: nlbAnnotations } } : {}),
              spec: { loadBalancerSourceRanges: this.gatewaySourceRanges },
            },
          },
        },
        this.kubeContext
      );
      spec.infrastructure = {
        parametersRef: {
          name: 'kagent-ui-https-params',
          group: 'enterpriseagentgateway.solo.io',
          kind: 'EnterpriseAgentgatewayParameters',
        },
      };
    }

    await this.applyResource(
      {
        apiVersion: 'gateway.networking.k8s.io/v1',
        kind: 'Gateway',
        metadata: { name: 'kagent-ui-https', namespace: this.namespace },
        spec,
      },
      this.kubeContext
    );

    this.log(`UI Gateway 'kagent-ui-https' created for https://${this.hostname}`, 'info');
  }

  /**
   * Turn on the chart's native ui.httpRoute.* values so it renders its own HTTPRoute
   * (kagent-ui-httproute.yaml) attached to the Gateway from _ensureUiGateway.
   */
  _appendUiHttpRouteArgs(args) {
    if (!this.isAlphaChart || !this.hostname) return;

    const parentRefs = [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Gateway',
        name: 'kagent-ui-https',
        namespace: this.namespace,
      },
    ];
    // Explicit backendRefs rather than relying on the chart's own rule-omits-backendRefs
    // default: that default silently failed to apply on a live upgrade (Helm's own recorded
    // manifest showed the correct rendered rules, but the object on the cluster never actually
    // changed), leaving a stale rule with a match but no backend -- "no valid backends" at the
    // gateway. Being explicit here means every apply carries real content, not a diff from
    // empty to empty that a stuck update could silently no-op on.
    const rules = [
      {
        matches: [{ path: { type: 'PathPrefix', value: '/' } }],
        backendRefs: [{ group: '', kind: 'Service', name: `${CONTROLLER_RELEASE}-ui`, port: 8080 }],
      },
    ];
    args.push(
      '--set',
      'ui.httpRoute.enabled=true',
      '--set-json',
      `ui.httpRoute.parentRefs=${JSON.stringify(parentRefs)}`,
      '--set-json',
      `ui.httpRoute.hostnames=${JSON.stringify([this.hostname])}`,
      '--set-json',
      `ui.httpRoute.rules=${JSON.stringify(rules)}`
    );
  }

  /**
   * Turn on agentevals (evaluations) via the chart's own subchart toggle. Alpha chart only --
   * agentevals.* doesn't exist on the pre-alpha chart. Requires the ClickHouse telemetry
   * backend (this addon never sets global.telemetry.backend, so the chart's own default holds)
   * and global.telemetry.captureContent=true (see the otel.captureSensitiveContent branch above)
   * for judge/response metrics to grade anything instead of reporting "not evaluated".
   */
  _appendEvaluationsArgs(args) {
    if (!this.isAlphaChart || !this.evaluations.enabled) return;

    args.push(
      '--set',
      'agentevals.enabled=true',
      '--set-string',
      `agentevals.judge.defaultModelConfig=${this.evaluations.judge.defaultModelConfig}`,
      '--set-json',
      `agentevals.judge.secretNames=${JSON.stringify(this.evaluations.judge.secretNames)}`
    );
    if (this.evaluations.judge.namespace) {
      args.push('--set-string', `agentevals.judge.namespace=${this.evaluations.judge.namespace}`);
    }
  }

  /**
   * Enable on-behalf-of token exchange on the controller. Alpha chart only.
   * enterprise.onBehalfOf.tokenExchangeName must name an atenetEgress.entTokenExchanges entry
   * on the substrate release (see _buildAtenetEgressValues).
   *
   * @param {string[]} args Helm args, mutated in place.
   */
  _appendOnBehalfOfArgs(args) {
    if (!this.isAlphaChart || !this.substrate.onBehalfOf) return;

    args.push(
      '--set',
      'enterprise.tokenPropagation.enabled=true',
      '--set-string',
      `enterprise.onBehalfOf.tokenExchangeName=${this.substrate.onBehalfOf.tokenExchangeName}`
    );
  }

  /**
   * atenet-egress values for on-behalf-of token exchange: the caller-token credential
   * provider (kagent's credential provider service) and the STS token exchange that
   * atenet-egress calls with the caller's token plus a minted actor JWT.
   *
   * @returns {{extraCredentialProviders: object[], entTokenExchanges: object[]} | null}
   *   null when substrate.onBehalfOf is unset.
   */
  _buildAtenetEgressValues() {
    const obo = this.substrate.onBehalfOf;
    if (!obo) return null;

    return {
      extraCredentialProviders: [
        {
          name: 'caller-token.kagent.dev',
          address: obo.callerTokenProviderAddress,
          cacheTtl: '0s',
        },
      ],
      entTokenExchanges: [
        {
          name: obo.tokenExchangeName,
          tokenEndpoint: { host: `${obo.stsHost}:${obo.stsPort}`, path: '/oauth2/token' },
          actorJwt: {
            audiences: obo.actorAudiences,
            expirationSeconds: obo.actorTokenExpirationSeconds,
          },
        },
      ],
    };
  }

  /**
   * Deployment backing substrate.onBehalfOf.stsHost
   * (`<service>.<namespace>.svc[.cluster.local]`); the deployment shares the service's name.
   *
   * @returns {{name: string, namespace: string}}
   */
  _stsControllerDeployment() {
    const [name, namespace, svc] = this.substrate.onBehalfOf.stsHost.split('.');
    if (!name || !namespace || svc !== 'svc') {
      throw new Error(
        `substrate.onBehalfOf.stsHost must be <service>.<namespace>.svc[.cluster.local], got '${this.substrate.onBehalfOf.stsHost}'`
      );
    }
    return { name, namespace };
  }

  /**
   * Restart the STS controller so it trusts Substrate's actor issuer: its podcert
   * ClusterTrustBundle exists only now, and Go reads SSL_CERT_DIR roots once per process.
   */
  async _restartStsController() {
    if (!this.substrate.onBehalfOf) return;

    const { name, namespace } = this._stsControllerDeployment();
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    this.log(`Restarting ${name} to trust the Agent Substrate actor issuer`);
    await KubernetesHelper.kubectl(
      [...ctxArgs, 'rollout', 'restart', `deploy/${name}`, '-n', namespace],
      { spinner: this.spinner }
    );
    await KubernetesHelper.kubectl(
      [...ctxArgs, 'rollout', 'status', `deploy/${name}`, '-n', namespace, '--timeout=300s'],
      { spinner: this.spinner }
    );
  }

  /**
   * Install the Agent Substrate CRDs chart -- must land before the main substrate release,
   * which includes CRs (e.g. the "gvisor-default" SandboxConfig) of kinds it defines.
   */
  async _installSubstrateCrds(helmCtxArgs) {
    this.log(`Installing Agent Substrate CRDs ${this.substrate.version}`);

    await KubernetesHelper.helm(
      [
        'upgrade',
        '-i',
        SUBSTRATE_CRDS_RELEASE,
        `${this.substrate.registry}/substrate-crds`,
        '-n',
        this.substrate.namespace,
        '--version',
        this.substrate.version,
        '--create-namespace',
        '--wait',
        ...helmCtxArgs,
      ],
      { spinner: this.spinner }
    );
  }

  /**
   * Install the standalone Agent Substrate Atelet release -- split out of the main substrate
   * chart as of substrate 1.0.0 GA (see SUBSTRATE_ATELET_RELEASE). Must land after substrate's
   * first pass (needs the namespace + the "atelet" ServiceAccount name the main chart's prior
   * bundled atelet already established) and before _ensureAteletWorkloadIdentity, which
   * annotates that same ServiceAccount. Assumes RUSTFS_CREDENTIALS_SECRET already exists
   * (see _ensureRustfsCredentials, called before this in _deployEnterprise).
   */
  async _installSubstrateAtelet(helmCtxArgs) {
    const ateNs = this.substrate.namespace;
    // Bundle only when there's no cloud identity at all (local/BYO cluster) -- backend is
    // 's3' both for that case and for a real external S3 bucket (EKS's
    // eks.amazonaws.com/role-arn), so it can't drive this decision on its own. A real
    // external backend gets a bare { backend }, leaving endpoint/pathStyle/credentialsSecret
    // at the chart's own defaults (empty/false) so it hits the real AWS endpoint and the
    // SDK's default credential chain (IRSA) instead of the bundled RustFS.
    const bundled = !this.substrate.snapshots.identityAnnotationKey;

    this.log(`Installing Agent Substrate Atelet ${this.substrate.version}`);

    const values = {
      preview: SUBSTRATE_PREVIEW_GATES,
      objectStore: bundled
        ? {
            backend: 's3',
            endpoint: `http://rustfs.${ateNs}.svc:9000`,
            region: 'us-east-1',
            pathStyle: true,
            credentialsSecret: RUSTFS_CREDENTIALS_SECRET,
          }
        : { backend: this.substrate.snapshots.backend },
    };
    if (this.otlpEndpoint) {
      // This chart's own otel.endpoint applies to every signal unless a signal sets its own --
      // its default otherwise points metrics/logs at a collector hostname this repo never
      // deploys (solo-enterprise-telemetry-collector.kagent.svc), with traces off entirely.
      // Mirrors the main substrate release's own otel values below.
      values.otel = { endpoint: this.otlpEndpoint, traces: { enabled: true } };
    }

    const valuesFile = path.join(tmpdir(), `substrate-atelet-values-${Date.now()}.yaml`);
    try {
      await writeFile(valuesFile, yaml.dump(values, { lineWidth: -1 }), 'utf8');
      await KubernetesHelper.helm(
        [
          'upgrade',
          '-i',
          SUBSTRATE_ATELET_RELEASE,
          `${this.substrate.registry}/substrate-atelet`,
          '-n',
          ateNs,
          '--version',
          this.substrate.version,
          '-f',
          valuesFile,
          ...helmCtxArgs,
        ],
        { spinner: this.spinner }
      );
    } finally {
      try {
        await unlink(valuesFile);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Install (or re-apply) the standalone Agent Substrate Helm release into its own
   * namespace (ate-system by convention -- see the substrate config doc comment). Called
   * twice: first with wait=false, since the chart doesn't create the cryptographic Secrets
   * its own pods need to become Ready (see _bootstrapSubstrateCrypto, called right after);
   * then again with wait=true once that material exists, matching
   * docs.solo.io/kagent/1.0.x/setup/installation/'s documented re-rollout step, so pods
   * that were waiting on it pick it up. rustfsCreds (generated by _ensureRustfsCredentials)
   * is null when the snapshot backend is gcs.
   */
  async _installSubstrateRelease(
    helmCtxArgs,
    licenseKey,
    { wait = false, rustfsCreds = null } = {}
  ) {
    this.log(`Installing Agent Substrate ${this.substrate.version}`);

    const values = {
      global: { licensing: { licenseKey } },
      preview: SUBSTRATE_PREVIEW_GATES,
      // Deprecated by the chart itself as of substrate 1.0.0 GA -- see _installSubstrateAtelet,
      // which installs the split-out substrate-atelet chart instead.
      atelet: { enabled: false },
      credentialProvider: {
        namespacePolicies: [{ atespace: this.namespace, allowedNamespaces: [this.namespace] }],
      },
      // Off by default in the chart -- without it, ate-api-server never mounts the
      // postgres.podcert.ate.dev client-cert volume the bundled Postgres's pg_hba.conf
      // requires (cert-only auth, no passwords). See _deployBundledPostgres.
      postgres: { clientCertificates: { enabled: true } },
      // Chart default is only ate-client in this namespace -- kagent-controller (a different
      // namespace/service account) reading Substrate inventory from the UI otherwise fails
      // "ate-api could not read inventory: PermissionDenied", confirmed live (2026-10-31).
      // ate-api-server's OpenFGA authz checks the mTLS SPIFFE principal
      // (spiffe://cluster.local/ns/<ns>/sa/<name>, confirmed from its own request logs), not the
      // "system:serviceaccount:..." Kubernetes identity string the chart's own ate-client default
      // uses -- that format is for a different (non-mTLS) caller kind and doesn't match
      // kagent-controller's. Explicit list, not an append: this key replaces the chart default.
      ateApi: {
        authorization: {
          bootstrapOwners: [
            `system:serviceaccount:${this.substrate.namespace}:ate-client`,
            `spiffe://cluster.local/ns/${this.namespace}/sa/kagent-controller`,
          ],
        },
      },
      // Chart default is an empty list, which renders atenet-router's ingress
      // networkAuthorization rule as `source.spiffeId in []` -- a condition that can
      // never be true, so every A2A SendMessage call is TLS-handshaked and then reset,
      // surfacing as the generic KAGENT_SEND_NOT_ACCEPTED error with no server-side log
      // (confirmed live via packet capture, 2026-11-01). Same SPIFFE principal as
      // ateApi.authorization.bootstrapOwners above -- kagent-controller is the only
      // caller that dials atenet-router anywhere in this stack.
      atenetRouter: {
        ingressAllowedSPIFFEIDs: [
          `spiffe://cluster.local/ns/${this.namespace}/sa/kagent-controller`,
        ],
      },
    };
    const atenetEgress = this._buildAtenetEgressValues();
    if (atenetEgress) values.atenetEgress = atenetEgress;
    if (this.otlpEndpoint) {
      values.otel = { endpoint: this.otlpEndpoint, traces: { enabled: true } };
    }
    if (this.substrate.snapshots.backend === 'gcs') {
      // Merge, don't replace -- values.atelet already carries enabled: false above;
      // overwriting the whole object silently re-enables the deprecated bundled atelet path,
      // conflicting with the separate substrate-atelet release.
      values.atelet.storageBackend = 'gcs';
    } else if (rustfsCreds) {
      // Must match the Secret the atelet chart's own credentialsSecret reads (see
      // _installSubstrateAtelet) -- the bundled RustFS server itself is configured here.
      values.rustfs = { accessKey: rustfsCreds.accessKey, secretKey: rustfsCreds.secretKey };
    } else {
      // Real external S3 (e.g. EKS's IRSA) -- rustfs.enabled defaults to true in the chart,
      // so leaving this unset still deploys a live but unused bundled store, and its
      // rustfs-bucket-init Job falls back to the chart's own default creds, which differ
      // from a prior bundled install's generated ones and fail re-upgrade with "field is
      // immutable" (Jobs can't change spec.template in place). Disabling it outright avoids
      // both: confirmed live (2026-11-24) on eks-single-cluster-substrate.
      values.rustfs = { enabled: false };
    }

    const valuesFile = path.join(tmpdir(), `substrate-values-${Date.now()}.yaml`);
    try {
      await writeFile(valuesFile, yaml.dump(values, { lineWidth: -1 }), 'utf8');
      await KubernetesHelper.helm(
        [
          'upgrade',
          '-i',
          SUBSTRATE_RELEASE,
          `${this.substrate.registry}/substrate`,
          '-n',
          this.substrate.namespace,
          '--version',
          this.substrate.version,
          '--create-namespace',
          wait ? '--wait' : '--wait=false',
          '-f',
          valuesFile,
          ...helmCtxArgs,
        ],
        { spinner: this.spinner }
      );
    } finally {
      try {
        await unlink(valuesFile);
      } catch {
        /* ignore */
      }
    }

    this.log(
      wait
        ? 'Agent Substrate release re-applied'
        : 'Agent Substrate release installed (pods stay unready until the crypto pools are bootstrapped next)',
      'info'
    );
  }

  /**
   * Annotate the atelet worker's and ate-api-server's KSAs with whichever cloud-identity
   * annotation the infra provisioner produced (GCP Workload Identity or AWS IRSA -- see
   * substrate.snapshots.identityAnnotation), so both can reach the snapshot bucket without a
   * key file. Cloud-agnostic: just applies whatever key/value pair it was given. ate-api-server
   * needs this too, not just atelet -- it directly manages "Tags" (durable published golden
   * snapshots) in the bucket itself; live-confirmed (2026-10-04) that without it, the
   * ActorTemplateReconciler's tagGoldenActor step fails forever with "storage.objects.list"
   * 403s, leaving every Agent stuck at Ready: False/ActorTemplatePending even after its golden
   * actor successfully suspends and snapshots. The substrate chart's own ServiceAccount
   * templates (atelet.yaml, ate-api-server's) set no annotations of their own, so this survives
   * future `helm upgrade` runs -- Helm only reconciles fields its rendered manifest actually sets.
   */
  async _ensureAteletWorkloadIdentity() {
    const { identityAnnotationKey, identityAnnotationValue } = this.substrate.snapshots;
    if (!identityAnnotationKey || !identityAnnotationValue) return;

    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    for (const serviceAccount of ['atelet', 'ate-api-server']) {
      this.log(
        `Binding ${serviceAccount} KSA to ${identityAnnotationValue} via ${identityAnnotationKey}`
      );
      await KubernetesHelper.kubectl(
        [
          ...ctxArgs,
          'annotate',
          'serviceaccount',
          serviceAccount,
          '-n',
          this.substrate.namespace,
          `${identityAnnotationKey}=${identityAnnotationValue}`,
          '--overwrite',
        ],
        { spinner: this.spinner }
      );
    }

    // The cloud-identity mutating webhook (IRSA/Workload Identity) only injects credentials
    // at pod admission time. ate-api-server's Deployment and atelet's DaemonSet both already
    // created pods before this annotation landed (the substrate chart's first pass above, and
    // _installSubstrateAtelet), so without a restart those pods run forever with no cloud
    // credentials -- confirmed live (2026-11-24) as an infinite ActorTemplate delete/retry loop
    // ("Invalid region: region was not a valid DNS name") that never clears on its own.
    // _waitForSubstrateReady, called later in _deployEnterprise, already rollout-status-waits
    // on both of these, so no extra wait is needed here.
    this.log('Restarting atelet and ate-api-server to pick up workload identity credentials');
    await KubernetesHelper.kubectl(
      [...ctxArgs, 'rollout', 'restart', 'deploy/ate-api-server', '-n', this.substrate.namespace],
      { spinner: this.spinner }
    );
    await KubernetesHelper.kubectl(
      [...ctxArgs, 'rollout', 'restart', 'ds/atelet', '-n', this.substrate.namespace],
      { spinner: this.spinner }
    );
  }

  /**
   * Download kubectl-ate (idempotent -- reuses a cached, version-named binary
   * across runs) and return its path. Used to bootstrap the cryptographic
   * pools the substrate chart deliberately doesn't create.
   *
   * The cache dir is per-uid and mode 0700 so another local user can't plant a binary
   * at this (otherwise predictable) path ahead of us, and the download is verified
   * against substrate's published per-asset SHA256 before it's ever executed.
   */
  async _ensureKubectlAte() {
    const workDir = path.join(tmpdir(), `agentic-kubectl-ate-${process.getuid()}`);
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const workDirStat = await stat(workDir);
    if (workDirStat.uid !== process.getuid()) {
      throw new Error(
        `Refusing to use kubectl-ate cache dir ${workDir}: owned by a different user`
      );
    }
    await chmod(workDir, 0o700);

    const atePath = path.join(workDir, `kubectl-ate-${this.substrate.kubectlAteVersion}`);

    const check = await CommandRunner.exec(`"${atePath}" --help`, { ignoreError: true });
    if (!check.exitCode) {
      this.log(
        `kubectl-ate ${this.substrate.kubectlAteVersion} already present, skipping download`,
        'info'
      );
      return atePath;
    }

    this.log(`Downloading kubectl-ate ${this.substrate.kubectlAteVersion}`);
    const url = this._kubectlAteDownloadUrl();
    const checksumUrl = this._kubectlAteChecksumUrl();
    const checksumResult = await CommandRunner.exec(`curl -fsSL "${checksumUrl}"`, {
      ignoreError: true,
    });
    if (checksumResult.exitCode) {
      throw new Error(
        `Failed to download kubectl-ate checksum from ${checksumUrl}: ${checksumResult.stderr?.trim()}`
      );
    }
    const expectedHex = this._parseSha256Checksum(
      checksumResult.stdout,
      this._kubectlAteAssetName()
    );
    if (!expectedHex) {
      throw new Error(`No valid SHA256 checksum found at ${checksumUrl}`);
    }

    const downloadPath = `${atePath}.download`;
    const download = await CommandRunner.exec(`curl -fsSL -o "${downloadPath}" "${url}"`, {
      ignoreError: true,
    });
    if (download.exitCode) {
      await unlink(downloadPath).catch(() => {});
      throw new Error(`Failed to download kubectl-ate from ${url}: ${download.stderr?.trim()}`);
    }

    const actualHex = createHash('sha256')
      .update(await readFile(downloadPath))
      .digest('hex');
    if (actualHex !== expectedHex) {
      await unlink(downloadPath).catch(() => {});
      throw new Error(
        `kubectl-ate checksum mismatch for ${url}: expected ${expectedHex}, got ${actualHex}`
      );
    }

    await chmod(downloadPath, 0o700);
    await rename(downloadPath, atePath);
    return atePath;
  }

  /**
   * Ensure the ate-system namespace exists with PodSecurity admission relaxed to "privileged".
   * atelet (the per-node sandbox agent) mounts hostPath volumes (host device/plugin dirs) that
   * any enforcing "baseline" or "restricted" namespace rejects outright -- confirmed live
   * (2026-10-31): a cluster-wide default PodSecurity policy (not something solo-io/substrate's
   * own manifests set either -- their ate-system-namespace.yaml carries no labels at all) left
   * atelet's DaemonSet permanently at 0 pods ("forbidden: violates PodSecurity baseline:latest").
   * A no-op on a cluster with no such default; --create-namespace on a later Helm install would
   * otherwise create this namespace unlabeled.
   */
  async _ensureAteSystemNamespace() {
    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: {
          name: SUBSTRATE_NAMESPACE,
          labels: {
            'pod-security.kubernetes.io/enforce': 'privileged',
            'pod-security.kubernetes.io/audit': 'privileged',
            'pod-security.kubernetes.io/warn': 'privileged',
          },
        },
      },
      this.kubeContext
    );
  }

  /**
   * Install the pod certificate controller (substrate-podcert chart) -- a standalone,
   * once-per-cluster release, with its 3 CA-pool Secrets created first (the chart's pod
   * unconditionally mounts all three, confirmed against its rendered manifest). Must run
   * before any substrate pod is created, not just before they need to be Ready.
   */
  async _installPodCertController(helmCtxArgs, atePath) {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';

    this.log('Installing pod certificate controller');

    await CommandRunner.exec(
      `kubectl ${ctxStr}create namespace ${PODCERT_NAMESPACE} --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
      { ignoreError: true }
    );

    const pools = [
      {
        name: 'service-dns-ca-pool',
        cmd: `admin make-ca-pool --ca-id=1 --name=service-dns-ca-pool --secret-namespace=${PODCERT_NAMESPACE}`,
      },
      {
        name: 'pod-identity-ca-pool',
        cmd: `admin make-ca-pool --ca-id=1 --name=pod-identity-ca-pool --secret-namespace=${PODCERT_NAMESPACE}`,
      },
      {
        name: 'postgres-ca-pool',
        cmd: `admin make-ca-pool --ca-id=1 --name=postgres-ca-pool --secret-namespace=${PODCERT_NAMESPACE}`,
      },
    ];

    for (const pool of pools) {
      const exists = await CommandRunner.exec(
        `kubectl ${ctxStr}get secret ${pool.name} -n ${PODCERT_NAMESPACE} --ignore-not-found`,
        { ignoreError: true }
      );
      if (!exists.exitCode && exists.stdout?.trim()) {
        this.log(`${pool.name} already exists, skipping`, 'info');
        continue;
      }
      const result = await CommandRunner.exec(
        `"${atePath}" ${pool.cmd}${ctxFlag ? ` ${ctxFlag}` : ''}`,
        { ignoreError: true }
      );
      if (result.exitCode) {
        throw new Error(`Failed to create ${pool.name}: ${result.stderr?.trim()}`);
      }
    }

    await KubernetesHelper.helm(
      [
        'upgrade',
        '-i',
        PODCERT_RELEASE,
        `${this.substrate.registry}/substrate-podcert`,
        '-n',
        PODCERT_NAMESPACE,
        '--version',
        this.substrate.version,
        '--create-namespace',
        '--wait',
        '--set',
        // kagent-controller (a different namespace/service account than ate-api-server, the
        // postgresClients default) also needs postgres.podcert.ate.dev client certs for its own
        // bundled-Postgres wiring -- see _wireKagentControllerPostgres. Comma escaped: Helm's
        // --set parser, unlike a values file, splits unescaped commas as separate assignments.
        // Confirmed live (2026-10-31): the alpha chart's controller ServiceAccount is named
        // "kagent-controller", not CONTROLLER_RELEASE ("kagent").
        `postgresClients[0]=${this.namespace}/kagent-controller=kagent_readwrite_user\\,kagent_owner_user`,
        ...helmCtxArgs,
      ],
      { spinner: this.spinner }
    );

    this.log('Pod certificate controller installed', 'success');
  }

  /**
   * Deploy Agent Substrate's bundled, cert-authenticated development PostgreSQL --
   * ate-api-server's state store -- and the two connection-string Secrets its chart reads on
   * every start (postgres.readWriteConnectionStringSecretRef/ownerConnectionStringSecretRef);
   * neither is created by the chart itself. Adapted from solo-io/substrate's own bundled-Postgres
   * path (cmd/ate-setup/internal/steps/postgres.go, pkg/postgressetup) -- see
   * config/postgres.yaml and config/postgres-setup.sql. Auth is TLS client certs from the
   * postgres.podcert.ate.dev signer the pod certificate controller already serves, not
   * passwords -- requires config.postgres.clientCertificates.enabled=true on the substrate
   * release (set in _installSubstrateRelease) so ate-api-server mounts its own client cert.
   */
  async _deployBundledPostgres() {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';
    const kubectlCtxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    const ateNs = this.substrate.namespace;

    this.log('Deploying bundled PostgreSQL for Agent Substrate');

    await KubernetesHelper.kubectl(
      [...kubectlCtxArgs, 'apply', '-f', path.join(CONFIG_DIR, 'postgres.yaml')],
      { spinner: this.spinner }
    );
    await KubernetesHelper.kubectl(
      [
        ...kubectlCtxArgs,
        'rollout',
        'status',
        'statefulset/postgres',
        '-n',
        ateNs,
        '--timeout=300s',
      ],
      { spinner: this.spinner }
    );

    // Passwordless (cert-only) logins, matching pkg/postgressetup.DefaultConfig() -- the SQL's
    // NULLIF(..., '') turns the empty --set values into SQL NULL.
    const psqlArgs = [
      '--no-psqlrc',
      '--set=ON_ERROR_STOP=1',
      '--username',
      'postgres',
      '--dbname',
      'atepg',
      '--set=substrate_schema=substrate',
      '--set=substrate_owner_role=substrate_owner',
      '--set=substrate_owner_user=substrate_owner_user',
      '--set=substrate_owner_password=',
      '--set=substrate_readwrite_role=substrate_readwrite',
      '--set=substrate_readwrite_user=substrate_readwrite_user',
      '--set=substrate_readwrite_password=',
    ].join(' ');
    const sqlPath = path.join(CONFIG_DIR, 'postgres-setup.sql');
    const setup = await CommandRunner.exec(
      `kubectl ${ctxStr}exec -i -n ${ateNs} postgres-0 -c postgres -- psql ${psqlArgs} < "${sqlPath}"`,
      { ignoreError: true }
    );
    if (setup.exitCode) {
      throw new Error(
        `Failed to bootstrap bundled PostgreSQL roles/schema: ${setup.stderr?.trim()}`
      );
    }

    // Matches bundledPostgresDSN() in ate-setup: each login presents its own client cert, named
    // for the credentialBundlePath the substrate chart's ate-api-server.yaml projects it to.
    const dsn = user =>
      `postgresql://${user}@postgres.${ateNs}.svc:5432/atepg?sslmode=verify-full` +
      `&sslrootcert=/run/servicedns.podcert.ate.dev/trust-bundle.pem` +
      `&sslcert=/run/postgres.podcert.ate.dev/${user}.pem` +
      `&sslkey=/run/postgres.podcert.ate.dev/${user}.pem`;

    const secrets = [
      {
        name: 'substrate-postgres-readwrite',
        key: 'readWriteConnectionString',
        value: dsn('substrate_readwrite_user'),
      },
      {
        name: 'substrate-postgres-owner',
        key: 'ownerConnectionString',
        value: dsn('substrate_owner_user'),
      },
    ];
    for (const secret of secrets) {
      const result = await CommandRunner.exec(
        `kubectl ${ctxStr}create secret generic ${secret.name} -n ${ateNs} --from-literal=${secret.key}="${secret.value}" --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
        { ignoreError: true }
      );
      if (result.exitCode) {
        throw new Error(`Failed to reconcile ${secret.name}: ${result.stderr?.trim()}`);
      }
    }

    this.log('Bundled PostgreSQL deployed', 'success');
  }

  /**
   * kagent-controller's own database.postgres.bundled feature (always enabled on the alpha
   * chart, see the database.postgres.bundled.enabled=true --set below) shares this same bundled
   * Postgres instance rather than deploying its own -- confirmed from the chart's own values.yaml
   * comment ("connection strings must reference the files under /run/postgres.podcert.ate.dev").
   * Bootstraps its kagent_owner/kagent_readwrite roles and kagent schema (same generic
   * postgres-setup.sql as _deployBundledPostgres, different --set values -- the chart itself
   * applies migrations into that schema at startup, config.database.skipMigrations=false by
   * default) and creates the two connection-string Secrets the chart reads. The controller's
   * ServiceAccount is authorized for the postgres.podcert.ate.dev signer's client certs via
   * _installPodCertController's postgresClients entry, set before this runs.
   */
  async _wireKagentControllerPostgres() {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';
    const ateNs = this.substrate.namespace;

    this.log('Wiring kagent-controller to the bundled PostgreSQL');

    // Documented (docs.solo.io/kagent/1.0.x/setup/installation/#install-kagent): grants this
    // namespace access through ate-api-server's own NetworkPolicy, which admits only namespaces
    // carrying this label. Separate from -- and not a substitute for -- the postgres-specific
    // NetworkPolicy below, which Solo's own docs don't cover at all.
    await CommandRunner.exec(
      `kubectl ${ctxStr}label namespace ${this.namespace} ate.dev/api-access=true --overwrite`,
      { ignoreError: true }
    );

    // Undocumented gap (confirmed live, 2026-10-31): the substrate chart's own "postgres"
    // NetworkPolicy only admits pods labeled app=ate-api-server, so kagent-controller -- a
    // different namespace and pod identity -- is denied outright without this supplementary
    // policy. Applied here rather than patching the chart-owned policy, which a future
    // `helm upgrade` would just revert.
    await this.applyResource(
      {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata: { name: 'kagent-controller-postgres-access', namespace: ateNs },
        spec: {
          podSelector: { matchLabels: { app: 'postgres' } },
          policyTypes: ['Ingress'],
          ingress: [
            {
              from: [
                {
                  namespaceSelector: {
                    matchLabels: { 'kubernetes.io/metadata.name': this.namespace },
                  },
                  podSelector: {
                    matchLabels: {
                      'app.kubernetes.io/name': 'kagent-enterprise',
                      'app.kubernetes.io/component': 'controller',
                    },
                  },
                },
              ],
              ports: [{ port: 'postgres', protocol: 'TCP' }],
            },
          ],
        },
      },
      this.kubeContext
    );

    const psqlArgs = [
      '--no-psqlrc',
      '--set=ON_ERROR_STOP=1',
      '--username',
      'postgres',
      '--dbname',
      'atepg',
      '--set=substrate_schema=kagent',
      '--set=substrate_owner_role=kagent_owner',
      '--set=substrate_owner_user=kagent_owner_user',
      '--set=substrate_owner_password=',
      '--set=substrate_readwrite_role=kagent_readwrite',
      '--set=substrate_readwrite_user=kagent_readwrite_user',
      '--set=substrate_readwrite_password=',
    ].join(' ');
    const sqlPath = path.join(CONFIG_DIR, 'postgres-setup.sql');
    const setup = await CommandRunner.exec(
      `kubectl ${ctxStr}exec -i -n ${ateNs} postgres-0 -c postgres -- psql ${psqlArgs} < "${sqlPath}"`,
      { ignoreError: true }
    );
    if (setup.exitCode) {
      throw new Error(
        `Failed to bootstrap kagent's PostgreSQL roles/schema: ${setup.stderr?.trim()}`
      );
    }

    // kagent >= 2026.11.2's controller also migrates an "enterprise" schema on startup
    // (enterprise.database.postgres.schema, chart default "enterprise") for eval
    // sets/configs/runs, owned by the same kagent_owner role -- but applies those migrations
    // under that role (not kagent_owner_user directly), and the role deliberately holds no
    // CREATE on the database (see postgres-setup.sql's own REVOKE), so it can't create the
    // schema itself. Pre-create it here the same way kagent-enterprise's own enterprise
    // setup.sql does, or the controller exits on "create schema enterprise: permission denied".
    const entPsqlArgs = [
      '--no-psqlrc',
      '--set=ON_ERROR_STOP=1',
      '--username',
      'postgres',
      '--dbname',
      'atepg',
      '--set=enterprise_schema=enterprise',
      '--set=enterprise_owner_role=kagent_owner',
      '--set=enterprise_readwrite_role=kagent_readwrite',
    ].join(' ');
    const entSqlPath = path.join(CONFIG_DIR, 'enterprise-postgres-setup.sql');
    const entSetup = await CommandRunner.exec(
      `kubectl ${ctxStr}exec -i -n ${ateNs} postgres-0 -c postgres -- psql ${entPsqlArgs} < "${entSqlPath}"`,
      { ignoreError: true }
    );
    if (entSetup.exitCode) {
      throw new Error(
        `Failed to bootstrap kagent's enterprise PostgreSQL schema: ${entSetup.stderr?.trim()}`
      );
    }

    // Unlike substrate's own ate-api-server (separate servicedns/postgres volumes), kagent's
    // chart projects everything -- client certs and the service-dns trust bundle alike -- into
    // one postgres-client-certificate volume at /run/postgres.podcert.ate.dev. Confirmed live
    // (2026-10-31): pointing sslrootcert at substrate's own /run/servicedns.podcert.ate.dev path
    // (never mounted here) makes pgx's ParseConfig fail reading it, surfacing only as the
    // generic "invalid PostgreSQL connection string".
    const dsn = user =>
      `postgresql://${user}@postgres.${ateNs}.svc:5432/atepg?sslmode=verify-full` +
      `&sslrootcert=/run/postgres.podcert.ate.dev/trust-bundle.pem` +
      `&sslcert=/run/postgres.podcert.ate.dev/${user}.pem` +
      `&sslkey=/run/postgres.podcert.ate.dev/${user}.pem`;

    const secrets = [
      {
        name: 'kagent-postgres-readwrite',
        key: 'readWriteConnectionString',
        value: dsn('kagent_readwrite_user'),
      },
      {
        name: 'kagent-postgres-owner',
        key: 'ownerConnectionString',
        value: dsn('kagent_owner_user'),
      },
    ];
    for (const secret of secrets) {
      const result = await CommandRunner.exec(
        `kubectl ${ctxStr}create secret generic ${secret.name} -n ${this.namespace} --from-literal=${secret.key}="${secret.value}" --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
        { ignoreError: true }
      );
      if (result.exitCode) {
        throw new Error(`Failed to reconcile ${secret.name}: ${result.stderr?.trim()}`);
      }
    }

    this.log('kagent-controller PostgreSQL wiring complete', 'success');
  }

  /**
   * Bootstrap the cryptographic material the substrate chart deliberately
   * doesn't create: 3 CA/JWT pools (the pod certificate controller's own 3 are handled by
   * _installPodCertController, earlier), the actor-id CA republished as a plain
   * PEM secret, and the JWT authentication ConfigMap ate-api-server reads.
   * Each step checks before creating so re-deploys are safe.
   */
  async _bootstrapSubstrateCrypto(atePath) {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';
    const ateNs = this.substrate.namespace;

    this.log('Bootstrapping Agent Substrate cryptographic pools');

    const pools = [
      {
        name: 'actor-id-jwt-pool',
        namespace: ateNs,
        cmd: `admin make-jwt-pool --key-id=1 --name=actor-id-jwt-pool --secret-namespace=${ateNs}`,
        // Not bare existence: a pool created by a kubectl-ate older than v0.6.0 (pre-jwks-write)
        // exists but lacks this key, and ate-api-server's "jwks" volume mount hangs forever on
        // it -- confirmed live, 2026-10-31. Re-running make-jwt-pool against an existing pool
        // backfills jwks without rotating the signing key.
        requireKey: 'jwks',
      },
      {
        name: 'actor-id-ca-pool',
        namespace: ateNs,
        cmd: `admin make-ca-pool --ca-id=1 --name=actor-id-ca-pool --secret-namespace=${ateNs}`,
      },
      {
        name: 'egress-mitm-ca-pool',
        namespace: ateNs,
        // ECDSAP256, not the tool's ED25519 default: broader TLS client compatibility for
        // certs the egress proxy mints on the fly when intercepting outbound traffic.
        cmd: `admin make-ca-pool --ca-id=1 --name=egress-mitm-ca-pool --secret-namespace=${ateNs} --key-type=ECDSAP256`,
      },
    ];

    for (const pool of pools) {
      const exists = await CommandRunner.exec(
        `kubectl ${ctxStr}get secret ${pool.name} -n ${pool.namespace} --ignore-not-found`,
        { ignoreError: true }
      );
      const secretExists = !exists.exitCode && exists.stdout?.trim();

      if (secretExists && pool.requireKey) {
        const hasKey = await CommandRunner.exec(
          `kubectl ${ctxStr}get secret ${pool.name} -n ${pool.namespace} -o jsonpath={.data.${pool.requireKey}} --ignore-not-found`,
          { ignoreError: true }
        );
        if (!hasKey.exitCode && hasKey.stdout?.trim()) {
          this.log(`${pool.name} already exists, skipping`, 'info');
          continue;
        }
        // Secret exists but predates this key (e.g. an older kubectl-ate created it) -- nothing
        // has ever successfully consumed its signing key, since every pod reading it has been
        // stuck since creation, so recreating it fresh is safe. make-jwt-pool has no in-place
        // repair path, only create.
        this.log(`${pool.name} exists but is missing ${pool.requireKey}, recreating`, 'info');
        await CommandRunner.exec(
          `kubectl ${ctxStr}delete secret ${pool.name} -n ${pool.namespace}`,
          { ignoreError: true }
        );
      } else if (secretExists) {
        this.log(`${pool.name} already exists, skipping`, 'info');
        continue;
      }

      const result = await CommandRunner.exec(
        `"${atePath}" ${pool.cmd}${ctxFlag ? ` ${ctxFlag}` : ''}`,
        {
          ignoreError: true,
        }
      );
      if (result.exitCode) {
        throw new Error(`Failed to create ${pool.name}: ${result.stderr?.trim()}`);
      }
    }

    // Republish the actor-id CA root as a plain PEM secret for ate-api-server.
    const caCertsExists = await CommandRunner.exec(
      `kubectl ${ctxStr}get secret actor-id-ca-certs -n ${ateNs} --ignore-not-found`,
      { ignoreError: true }
    );
    if (!caCertsExists.exitCode && caCertsExists.stdout?.trim()) {
      this.log('actor-id-ca-certs already exists, skipping', 'info');
    } else {
      const caFile = path.join(tmpdir(), `actor-id-ca-${Date.now()}.crt`);
      try {
        const extract = await CommandRunner.exec(
          `kubectl ${ctxStr}get secret actor-id-ca-pool -n ${ateNs} -o jsonpath='{.data.pool}' | base64 --decode | jq -r '.CAs[0].RootCertificateDER' | base64 --decode | openssl x509 -inform der -outform pem > "${caFile}"`,
          { ignoreError: true }
        );
        if (extract.exitCode) {
          throw new Error(`Failed to extract actor-id CA root: ${extract.stderr?.trim()}`);
        }
        const createSecret = await CommandRunner.exec(
          `kubectl ${ctxStr}create secret generic actor-id-ca-certs -n ${ateNs} --from-file=ca.crt="${caFile}"`,
          { ignoreError: true }
        );
        if (createSecret.exitCode) {
          throw new Error(
            `Failed to create actor-id-ca-certs secret: ${createSecret.stderr?.trim()}`
          );
        }
      } finally {
        try {
          await unlink(caFile);
        } catch {
          /* ignore */
        }
      }
    }

    // JWT authentication config for ate-api-server: which issuer/audience it trusts. The real
    // issuer is a property of this specific cluster (e.g. GKE mints tokens with an external
    // container.googleapis.com issuer, not the classic in-cluster default), so discover it via
    // the standard, unauthenticated OIDC discovery endpoint every conformant cluster serves,
    // rather than assuming one. certificateAuthorityFile/discoveryTokenFile only apply to
    // verifying against the local API server's own JWKS -- an external issuer is verified via
    // public OIDC discovery instead, so they're included only when the issuer is the default.
    const DEFAULT_ISSUER = 'https://kubernetes.default.svc';
    let issuer = DEFAULT_ISSUER;
    const discovery = await CommandRunner.exec(
      `kubectl ${ctxStr}get --raw /.well-known/openid-configuration`,
      { ignoreError: true }
    );
    if (!discovery.exitCode && discovery.stdout?.trim()) {
      try {
        issuer = JSON.parse(discovery.stdout).issuer || DEFAULT_ISSUER;
      } catch {
        /* keep default */
      }
    }
    const inClusterAuthLines =
      issuer === DEFAULT_ISSUER
        ? `  certificateAuthorityFile: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
  discoveryTokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token
`
        : '';
    // Strictly unmarshaled (cmd/ateapi/internal/apiauthn/config.go) -- jwtProviders is the
    // only top-level field the current schema has; confirmed live (2026-10-31) that an
    // actorIdentityJWTProvider field here (an older schema's field, no longer valid) fails
    // ate-api-server startup outright with "unknown field".
    const authYaml = `jwtProviders:
- name: kubernetes
  issuer: ${issuer}
  audiences: [api.${ateNs}.svc]
${inClusterAuthLines}`;
    const authResult = await CommandRunner.exec(
      `kubectl ${ctxStr}create configmap ate-api-authentication -n ${ateNs} --from-literal=authentication.yaml='${authYaml}' --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
      { ignoreError: true }
    );
    if (authResult.exitCode) {
      throw new Error(
        `Failed to create ate-api-authentication ConfigMap: ${authResult.stderr?.trim()}`
      );
    }

    this.log('Agent Substrate cryptographic pools bootstrapped', 'success');
  }

  /**
   * Wait for the substrate control plane to come up, mirroring the upstream
   * workshop's own readiness check. Uses `rollout status` rather than
   * `--for=condition=available` because it also has to cover the atelet
   * DaemonSet, which has no `available` condition.
   */
  async _waitForSubstrateReady() {
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    const ateNs = this.substrate.namespace;

    this.log('Waiting for Agent Substrate control plane to be ready');

    await KubernetesHelper.kubectl(
      [
        ...ctxArgs,
        'rollout',
        'status',
        'deploy/podcertificate-controller',
        '-n',
        PODCERT_NAMESPACE,
        '--timeout=300s',
      ],
      { spinner: this.spinner }
    );

    const ateDeployments = [
      'ate-api-server',
      'ate-controller',
      'atenet-router',
      'atenet-egress',
      'k8s-credential-provider',
    ];
    for (const deployment of ateDeployments) {
      await KubernetesHelper.kubectl(
        [...ctxArgs, 'rollout', 'status', `deploy/${deployment}`, '-n', ateNs, '--timeout=300s'],
        { spinner: this.spinner }
      );
    }

    await KubernetesHelper.kubectl(
      [...ctxArgs, 'rollout', 'status', 'ds/atelet', '-n', ateNs, '--timeout=300s'],
      { spinner: this.spinner }
    );

    this.log('Agent Substrate control plane ready', 'success');
  }

  _appendProviderArgs(args) {
    const providerApiKey =
      this.providerType === 'openAI'
        ? process.env.OPENAI_API_KEY
        : this.providerType === 'anthropic'
          ? process.env.ANTHROPIC_API_KEY
          : null;

    if (providerApiKey) {
      args.push(
        '--set',
        `providers.default=${this.providerType}`,
        '--set-string',
        `providers.${this.providerType}.apiKey=${providerApiKey}`
      );
    }

    if (this.providerModel) {
      args.push('--set', `providers.${this.providerType}.model=${this.providerModel}`);
    }
  }

  _appendDatabaseArgs(args) {
    if (!this.databaseBundled && this.databaseUrl) {
      args.push(
        '--set',
        'database.postgres.bundled.enabled=false',
        '--set-string',
        `database.postgres.url=${this.databaseUrl}`
      );
    } else if (this.databaseStorageClass) {
      args.push('--set', `database.postgres.bundled.storageClassName=${this.databaseStorageClass}`);
    }
  }

  /**
   * RSA signing key secret the controller uses to mint OBO tokens. Idempotent: skips if
   * present to avoid rotating a live key. Docs:
   * https://docs.solo.io/kagent-enterprise/docs/main/security/obo#signing-key
   */
  async _ensureOboSigningKey() {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';

    const check = await CommandRunner.exec(
      `kubectl ${ctxStr}get secret jwt -n ${this.namespace} --ignore-not-found`,
      { ignoreError: true }
    );
    if (!check.exitCode && check.stdout?.trim()) {
      this.log('OBO signing key secret already exists — skipping', 'info');
      return;
    }

    this.log('Creating OBO signing key secret for kagent controller');
    const keyFile = path.join(tmpdir(), `kagent-jwt-key-${Date.now()}.pem`);
    try {
      const genResult = await CommandRunner.exec(
        `openssl genpkey -algorithm RSA -out "${keyFile}" -pkeyopt rsa_keygen_bits:2048`,
        { ignoreError: true }
      );
      if (genResult.exitCode) {
        throw new Error(`openssl genpkey failed: ${genResult.stderr?.trim()}`);
      }

      const createResult = await CommandRunner.exec(
        `kubectl ${ctxStr}create secret generic jwt -n ${this.namespace} --from-file=jwt="${keyFile}" --dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
        { ignoreError: true }
      );
      if (createResult.exitCode) {
        throw new Error(`Failed to create OBO jwt secret: ${createResult.stderr?.trim()}`);
      }
      this.log('OBO signing key secret created', 'success');
    } finally {
      try {
        await unlink(keyFile);
      } catch {
        /* ignore */
      }
    }
  }

  async cleanup() {
    this.log('Removing kagent');
    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    const kubectlCtxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];

    if (this.enterprise && this.waypointSkipValidateTrustDomain) {
      // Unset rather than leave dangling: harmless if the GatewayClass itself gets removed
      // by the chart uninstall below, but avoids a stale parametersRef pointing at a
      // now-deleted object if it doesn't.
      await KubernetesHelper.kubectl(
        [
          ...kubectlCtxArgs,
          'patch',
          'gatewayclass',
          'enterprise-agentgateway-waypoint',
          '--type=merge',
          '-p',
          '{"spec":{"parametersRef":null}}',
        ],
        { spinner: this.spinner, ignoreError: true }
      );
      await this.deleteResource(
        'EnterpriseAgentgatewayParameters',
        this.waypointTrustDomainParamsName,
        this.namespace,
        this.kubeContext
      ).catch(() => {});
    }

    for (const clusterName of this.registerClusters) {
      await this.deleteResource('KubernetesCluster', clusterName, this.namespace, this.kubeContext);
    }

    // Remove OBO signing key secret
    if (this.enterprise) {
      await this.deleteResource('Secret', 'jwt', this.namespace, this.kubeContext).catch(() => {});
    }

    // Alpha chart: UI Gateway/Certificate/OIDC secret (chart uninstall below removes the
    // HTTPRoute itself, since ui.httpRoute is chart-owned)
    if (this.isAlphaChart) {
      if (this.hostname) {
        await this.deleteResource(
          'Gateway',
          'kagent-ui-https',
          this.namespace,
          this.kubeContext
        ).catch(() => {});
        await this.deleteResource(
          'Certificate',
          this.tlsSecretName,
          this.namespace,
          this.kubeContext
        ).catch(() => {});
      }
      if (this.oidcIssuer && this.oidcClientSecret) {
        await this.deleteResource(
          'Secret',
          'kagent-enterprise-oidc-secret',
          this.namespace,
          this.kubeContext
        ).catch(() => {});
      }
      if (this.oidcIssuer) {
        for (const name of [
          'kagent-admins-manage-all',
          'kagent-writers-manage-catalog',
          'kagent-readers-view-catalog',
        ]) {
          await this.deleteResource(
            'EnterpriseKagentRBACPolicy',
            name,
            this.namespace,
            this.kubeContext
          ).catch(() => {});
        }
      }
    }

    for (const release of [CONTROLLER_RELEASE, CRDS_RELEASE]) {
      try {
        await KubernetesHelper.helm(['uninstall', release, '-n', this.namespace, ...helmCtxArgs], {
          spinner: this.spinner,
        });
      } catch (err) {
        if (!/not found|no deployed releases/i.test(err.message)) throw err;
      }
    }

    // Substrate: uninstall after kagent (controller + CRDs), matching upstream's own
    // teardown order. GCS bucket contents (if that backend was used) are deliberately
    // not deleted here -- cross-session data, left for manual cleanup.
    if (this.enterprise && this.substrate.enabled) {
      // Delete chart-bundled SandboxConfig instances while ate-controller is still up --
      // it's the only thing that clears their workerpool-protection finalizer, and the
      // chart uninstall below gives no ordering guarantee between the controller and the CR.
      await KubernetesHelper.kubectl([
        ...kubectlCtxArgs,
        'delete',
        'sandboxconfigs.ate.dev',
        'gvisor-default',
        '--ignore-not-found=true',
        '--timeout=60s',
      ]).catch(err =>
        this.log(`Could not clean up gvisor-default SandboxConfig: ${err.message}`, 'warn')
      );

      for (const release of [SUBSTRATE_ATELET_RELEASE, SUBSTRATE_RELEASE, SUBSTRATE_CRDS_RELEASE]) {
        try {
          await KubernetesHelper.helm(
            ['uninstall', release, '-n', this.substrate.namespace, ...helmCtxArgs],
            { spinner: this.spinner }
          );
        } catch (err) {
          if (!/not found|no deployed releases/i.test(err.message)) throw err;
        }
      }
      try {
        await KubernetesHelper.helm(
          ['uninstall', PODCERT_RELEASE, '-n', PODCERT_NAMESPACE, ...helmCtxArgs],
          { spinner: this.spinner }
        );
      } catch (err) {
        if (!/not found|no deployed releases/i.test(err.message)) throw err;
      }

      await KubernetesHelper.kubectl([
        ...kubectlCtxArgs,
        'delete',
        'namespace',
        this.substrate.namespace,
        '--ignore-not-found=true',
      ]);
      await KubernetesHelper.kubectl([
        ...kubectlCtxArgs,
        'delete',
        'namespace',
        PODCERT_NAMESPACE,
        '--ignore-not-found=true',
      ]);
    }

    await KubernetesHelper.kubectl([
      ...kubectlCtxArgs,
      'delete',
      'namespace',
      this.namespace,
      '--ignore-not-found=true',
    ]);
    this.log('kagent removed', 'success');
  }

  _randomCookieSecret() {
    // oauth2-proxy requires exactly 16, 24, or 32 bytes base64-encoded
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Buffer.from(bytes).toString('base64').slice(0, 32);
  }

  /**
   * Random credential for generated Secrets (RustFS/ClickHouse). base64url rather than
   * plain base64 -- no '/', '+', or padding '=' to collide with shell quoting (these values
   * flow through CommandRunner.exec shell strings) or a clickhouse:// DSN.
   */
  _randomCredential(byteLength = 24) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Buffer.from(bytes).toString('base64url');
  }

  /**
   * Decodes a `kubectl -o jsonpath='{.data.a}|{.data.b}'` result (base64-encoded Secret
   * values, pipe-joined) into [a, b]. Returns null when either half is missing -- the Secret
   * doesn't exist yet, or doesn't carry both keys.
   */
  _decodeSecretPair(stdout) {
    const trimmed = (stdout || '').trim();
    if (!trimmed.includes('|')) return null;
    const [a, b] = trimmed.split('|');
    if (!a || !b) return null;
    return [Buffer.from(a, 'base64').toString('utf8'), Buffer.from(b, 'base64').toString('utf8')];
  }

  /**
   * Generates (once) or reads back the RustFS credential for the bundled snapshot store,
   * so the main substrate release and the atelet client agree on the same non-default
   * secret key -- see RUSTFS_CREDENTIALS_SECRET. Idempotent: an existing Secret is read
   * back rather than regenerated, so a redeploy doesn't rotate a live credential.
   */
  async _ensureRustfsCredentials() {
    const ateNs = this.substrate.namespace;
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';

    const existing = await CommandRunner.exec(
      `kubectl ${ctxStr}get secret ${RUSTFS_CREDENTIALS_SECRET} -n ${ateNs} -o jsonpath="{.data.AWS_ACCESS_KEY_ID}|{.data.AWS_SECRET_ACCESS_KEY}" --ignore-not-found`,
      { ignoreError: true }
    );
    const decoded = !existing.exitCode && this._decodeSecretPair(existing.stdout);
    if (decoded) {
      return { accessKey: decoded[0], secretKey: decoded[1] };
    }

    this.log('Generating RustFS credentials for the bundled snapshot store');
    const accessKey = RUSTFS_DEFAULT_ACCESS_KEY;
    const secretKey = this._randomCredential();
    const createResult = await CommandRunner.exec(
      `kubectl ${ctxStr}create secret generic ${RUSTFS_CREDENTIALS_SECRET} -n ${ateNs} ` +
        `--from-literal=AWS_ACCESS_KEY_ID=${accessKey} --from-literal=AWS_SECRET_ACCESS_KEY="${secretKey}" ` +
        `--dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
      { ignoreError: true }
    );
    if (createResult.exitCode) {
      throw new Error(
        `Failed to create ${RUSTFS_CREDENTIALS_SECRET}: ${createResult.stderr?.trim()}`
      );
    }
    return { accessKey, secretKey };
  }

  /**
   * Generates (once) or reads back the credential for the bundled ClickHouse instance
   * (alpha chart only -- see CLICKHOUSE_CREDENTIALS_SECRET), stored in this release's own
   * namespace so the otel-collector addon can read the same Secret back. Idempotent, same
   * reasoning as _ensureRustfsCredentials.
   */
  async _ensureClickhouseCredentials() {
    const ctxFlag = this.kubeContext ? `--context=${this.kubeContext}` : '';
    const ctxStr = ctxFlag ? `${ctxFlag} ` : '';

    const existing = await CommandRunner.exec(
      `kubectl ${ctxStr}get secret ${CLICKHOUSE_CREDENTIALS_SECRET} -n ${this.namespace} -o jsonpath="{.data.username}|{.data.password}" --ignore-not-found`,
      { ignoreError: true }
    );
    const decoded = !existing.exitCode && this._decodeSecretPair(existing.stdout);
    if (decoded) {
      return { username: decoded[0], password: decoded[1] };
    }

    this.log('Generating ClickHouse credentials for the bundled instance');
    const username = CLICKHOUSE_DEFAULT_USERNAME;
    const password = this._randomCredential();
    const createResult = await CommandRunner.exec(
      `kubectl ${ctxStr}create secret generic ${CLICKHOUSE_CREDENTIALS_SECRET} -n ${this.namespace} ` +
        `--from-literal=username=${username} --from-literal=password="${password}" ` +
        `--dry-run=client -o yaml | kubectl ${ctxStr}apply -f -`,
      { ignoreError: true }
    );
    if (createResult.exitCode) {
      throw new Error(
        `Failed to create ${CLICKHOUSE_CREDENTIALS_SECRET}: ${createResult.stderr?.trim()}`
      );
    }
    return { username, password };
  }
}
