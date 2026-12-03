// src/lib/runbook-adapters/template-vars.js
import { TemplateResolver } from '../template-resolver.js';

// env.spec path -> the env var already exported for it (see addons/*/runbook.js,
// src/lib/runbook-adapters/{env,infra}.js). Substituting these keeps generated commands
// portable across environments; every other {{env.*}}/{{cluster.*}} template resolves to
// its real configured value (e.g. an internal mesh.internal DNS name), since there is no
// dedicated env var for it.
const ENV_VAR_PATHS = {
  'domains.app.main': 'AGENTGATEWAY_HOSTNAME',
  'domains.core.grafana': 'GRAFANA_HOSTNAME',
  'domains.core.keycloak': 'KEYCLOAK_HOSTNAME',
  'domains.core.soloUi': 'SOLO_UI_HOSTNAME',
  'domains.core.agentregistryUi': 'AGENTREGISTRY_HOSTNAME',
  'aws.region': 'AWS_REGION',
  'acme.email': 'ACME_EMAIL',
  'dns.parentZone.hostedZoneId': 'DNS_HOSTED_ZONE_ID',
  'dns.parentZone.domain': 'DNS_PARENT_DOMAIN',
  'dns.childZone': 'DNS_CHILD_ZONE_NAME',
  'security.vpnSourceRanges': 'VPN_SOURCE_RANGES',
};

// infra.clusters.<name>.<path> template -> the terraform output (a per-cluster list) it comes
// from and the shell variable the runbook uses for it. Mirrors TerraformCloudRunner.extract*Info().
const INFRA_FIELDS = {
  'network.vpcId': { varSuffix: 'VPC_ID', output: 'vpc_ids', jq: i => `.[${i}]` },
  'network.privateSubnetIds': {
    varSuffix: 'PRIVATE_SUBNET_ID',
    output: 'private_subnet_ids',
    jq: i => `.[${i}][0]`,
    asList: true,
  },
  'network.workerSgId': {
    varSuffix: 'WORKER_SG_ID',
    output: 'worker_security_group_ids',
    jq: i => `.[${i}]`,
  },
  'network.natGatewayIp': {
    varSuffix: 'NAT_GATEWAY_IP',
    output: 'nat_gateway_public_ips',
    jq: i => `.[${i}]`,
  },
  'storage.bucket': {
    varSuffix: 'STORAGE_BUCKET',
    output: 'workload_storage_bucket',
    jq: i => `.[${i}]`,
  },
  'storage.identityAnnotationKey': {
    varSuffix: 'STORAGE_IDENTITY_ANNOTATION_KEY',
    output: 'workload_storage_identity_annotation_key',
    jq: i => `.[${i}]`,
  },
  'storage.identityAnnotationValue': {
    varSuffix: 'STORAGE_IDENTITY_ANNOTATION_VALUE',
    output: 'workload_storage_identity_annotation_value',
    jq: i => `.[${i}]`,
  },
};

const INFRA_TOKEN =
  /\{\{\s*infra\.clusters\.([\w-]+)\.((?:network|storage)\.\w+)(?:\[\d+\])?\s*\}\}/g;

const SHELL_REF = name => '$' + name;
const PLACEHOLDER_REF = name => `<set ${name}>`;

const _infraVarName = (cluster, field) =>
  `${cluster.toUpperCase().replace(/-/g, '_')}_${INFRA_FIELDS[field].varSuffix}`;

// Infra state only exists after provisioning, so the runbook references shell variables that
// the provisioning lab fills from terraform outputs instead.
function _infraPlaceholders(ref) {
  const clusters = new Proxy(
    {},
    {
      get(_, cluster) {
        if (typeof cluster !== 'string') return undefined;
        const tree = {};
        for (const [field, { asList }] of Object.entries(INFRA_FIELDS)) {
          const [section, key] = field.split('.');
          tree[section] ??= {};
          const value = ref(_infraVarName(cluster, field));
          tree[section][key] = asList ? [value] : value;
        }
        return tree;
      },
    }
  );
  return { clusters };
}

/**
 * The infra-output shell variables a selection's profile and usecases reference via
 * {{infra.clusters.<name>.*}} templates, with the terraform output each is read from.
 * @param {object} selection - runbook selection (profile, usecases)
 * @returns {Array<{name: string, cluster: string, output: string, jq: function(number): string}>}
 */
export function referencedInfraOutputs(selection) {
  const haystack = JSON.stringify([selection.profile?.spec, ...(selection.usecases || [])]);
  const found = new Map();
  for (const [, cluster, field] of haystack.matchAll(INFRA_TOKEN)) {
    const name = _infraVarName(cluster, field);
    if (!found.has(name)) found.set(name, { name, cluster, ...INFRA_FIELDS[field] });
  }
  return [...found.values()];
}

/**
 * Resolve every {{env.*}} / {{cluster.name}} template in a profile/usecase config
 * fragment, the same way the real installer does via TemplateResolver — except paths
 * with a known exported env var resolve to a "$VAR" reference instead of the literal
 * value, so the generated runbook is portable across environments.
 */
export function resolveRunbookTemplates(obj, { env, clusterName, ref = SHELL_REF } = {}) {
  if (!obj) return obj;
  const context = TemplateResolver.buildContext({ name: clusterName || '' }, env);
  context.env = _applyVarOverrides(context.env, ref);
  context.infra = _infraPlaceholders(ref);
  return TemplateResolver.resolveValues(obj, context);
}

/**
 * Same as resolveRunbookTemplates, but references render as `<set VAR>` placeholders, which
 * the manifest renderer (manifestBlock) turns into shell substitution only where a manifest
 * is applied. Use this for feature config that a feature turns into manifests or commands.
 */
export function resolveRunbookTemplatesForCapture(obj, { env, clusterName } = {}) {
  return resolveRunbookTemplates(obj, { env, clusterName, ref: PLACEHOLDER_REF });
}

/**
 * Same as resolveRunbookTemplates, but always resolves to the real configured value --
 * never a "$VAR" reference. Use this for content embedded in a single-quoted heredoc
 * (e.g. `<<'EOF'`), where the shell never expands `$VAR`, so a reference would be baked
 * in literally instead of substituting the real value.
 */
export function resolveRunbookTemplatesLiteral(obj, { env, clusterName } = {}) {
  if (!obj) return obj;
  const context = TemplateResolver.buildContext({ name: clusterName || '' }, env);
  return TemplateResolver.resolveValues(obj, context);
}

// Force each known path to its "$VAR" reference, creating intermediate objects as needed —
// applies regardless of whether the loaded environment actually has that section, so the
// override always wins over a real value.
function _applyVarOverrides(envSpec, ref) {
  const result = envSpec ? JSON.parse(JSON.stringify(envSpec)) : {};
  for (const [path, varName] of Object.entries(ENV_VAR_PATHS)) {
    const parts = path.split('.');
    const last = parts.pop();
    let node = result;
    for (const part of parts) {
      if (node[part] === undefined || node[part] === null || typeof node[part] !== 'object') {
        node[part] = {};
      }
      node = node[part];
    }
    node[last] = ref(varName);
  }
  return result;
}
