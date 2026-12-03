// src/lib/runbook-adapters/usecase.js
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { dump as yamlDump, loadAll as yamlLoadAll } from 'js-yaml';
import { AgentgatewayBackendFeature } from '../../../features/traffic-management/agentgateway-backend/index.js';
import { IngressHttpRouteFeature } from '../../../features/traffic-management/ingress-httproute/index.js';
import { codifyProse } from './codify.js';
import { FeatureManager } from '../feature.js';
import '../../../features/index.js';
import { UseCaseTestRunner } from '../usecase-tests.js';
import {
  resolveRunbookTemplates,
  resolveRunbookTemplatesForCapture,
  resolveRunbookTemplatesLiteral,
} from './template-vars.js';
import { manifestBlock, shellCommand } from './manifest.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

// Features whose deploy() reads cluster state (e.g. a Gateway's class) cannot run in capture
// mode; they build their manifests statically instead.
const FEATURE_BUILDERS = {
  'agentgateway-backend': AgentgatewayBackendFeature,
  'ingress-httproute': IngressHttpRouteFeature,
};

export class UseCaseAdapter {
  /** Env vars the selected usecases' features read, via each Feature's envVars(). */
  envVars(selection) {
    const options = _runbookOptions(selection);
    const byName = new Map();
    for (const usecase of selection.usecases || []) {
      for (const feature of usecase.spec?.features || []) {
        const config = resolveRunbookTemplates(feature.config || {}, { env: options.env });
        for (const v of FeatureManager.envVars(feature.name, config)) {
          // Required wins when any usecase requires the var.
          if (!byName.has(v.name) || (v.required && !byName.get(v.name).required)) {
            byName.set(v.name, v);
          }
        }
      }
    }
    return [...byName.values()];
  }
  envExports(_selection) {
    return [];
  }

  async generate(labNum, selection) {
    const { usecases = [] } = selection;
    if (usecases.length === 0) return '';

    const options = _runbookOptions(selection);
    const usecaseBlocks = [];
    let subIndex = 1;

    for (const usecase of usecases) {
      const heading = `### Lab ${labNum}.${subIndex} — ${usecaseName(usecase)}`;
      subIndex++;

      const sections = [`#### Deploy\n\n${await this._renderDeploy(usecase, options)}`];

      // Literal, never a "$VAR" reference -- a send-request step's body is embedded in a
      // single-quoted `-d '...'` shell arg below, where the shell never expands one.
      const tests = (usecase.spec?.tests || []).map(t =>
        resolveRunbookTemplatesLiteral(t, { env: options.env })
      );
      const commonNote = _commonClusterNote(tests);
      tests.forEach((test, i) => {
        const content = this._renderSingleTest(test, usecase, i === 0 ? commonNote : '');
        sections.push(`#### ${_testSentence(test)}\n\n${content}`);
      });

      usecaseBlocks.push(`${heading}\n\n${sections.join('\n\n')}`);
    }

    return `## Lab ${labNum} — Use Cases\n\n${usecaseBlocks.join('\n\n---\n\n')}`;
  }

  async generateCleanupSections(labNum, selection, startIndex) {
    const { usecases = [] } = selection;
    if (usecases.length === 0) return [];

    const options = _runbookOptions(selection);
    return Promise.all(
      usecases.map(async (usecase, i) => {
        const heading = `### Lab ${labNum}.${startIndex + i} — ${usecaseName(usecase)} Cleanup`;
        return `${heading}\n\n${await this._renderCleanupSteps(usecase, options)}`;
      })
    );
  }

  async _renderDeploy(usecase, options) {
    const lines = [];

    const apps = usecase.spec.requires?.applications || [];
    if (apps.length) {
      lines.push('<div class="test-card">');
      lines.push('');
      lines.push('<div class="test-section-label">Prerequisites</div>');
      lines.push('');
      for (const app of apps) {
        lines.push(`**${app.name}**`);
        lines.push('');
        for (const clusterName of _targets(app.clusters)) {
          if (clusterName) lines.push(`Apply on **${clusterName}** cluster:`);
          lines.push(..._applicationDeployBlock(app, clusterName, options));
        }
      }
      lines.push('</div>');
      lines.push('');
    }

    if (usecase.spec.features?.length) {
      lines.push('<div class="test-card">');
      lines.push('');
      lines.push('<div class="test-section-label">Steps</div>');
      lines.push('');
      // One arctl login per phase is enough, however many features apply through it.
      const seenLogins = new Set();
      for (const feature of usecase.spec.features) {
        lines.push(`**${codifyProse(feature.description || feature.name)}**`);
        lines.push('');
        const ops = await _featureOps(feature, 'deploy', options);
        if (ops.length === 0) lines.push('_Nothing to run for this step._', '');
        for (const clusterName of ops.length ? _targets(feature.clusters) : []) {
          if (clusterName) lines.push(`Apply on **${clusterName}** cluster:`);
          lines.push(..._renderOps(ops, clusterName, seenLogins));
        }
      }
      lines.push('</div>');
      lines.push('');
    }

    return lines.join('\n').trimEnd();
  }

  _renderSingleTest(test, usecase, leadingNote) {
    const lines = [];

    if (leadingNote) {
      lines.push(leadingNote);
      lines.push('');
    }

    const state = { sentRequestExplained: false };
    const runLines = [];
    const expectLines = [];

    if (test.setup?.length) {
      runLines.push('_Setup:_');
      runLines.push('');
      for (const step of test.setup) {
        runLines.push(this._renderRunStep(step, test, usecase, state));
      }
    }

    for (const step of test.steps || []) {
      // 'verify' only asserts on the prior step's response (no command of its own);
      // 'verify-resource' both runs a kubectl check and asserts its result, so it
      // contributes to both Run and Expect.
      if (step.action !== 'verify') {
        const run = this._renderRunStep(step, test, usecase, state);
        if (run.trim()) runLines.push(run);
      }
      const bullets = this._renderExpectBullets(step);
      if (bullets) expectLines.push(bullets);
    }

    if (test.teardown?.length) {
      runLines.push('_Teardown:_');
      runLines.push('');
      for (const step of test.teardown) {
        runLines.push(this._renderRunStep(step, test, usecase, state));
      }
    }

    lines.push('<div class="test-card">');
    lines.push('');

    if (test.description) {
      lines.push('<div class="test-section-label">Goal</div>');
      lines.push('');
      lines.push(codifyProse(test.description));
      lines.push('');
    }

    if (runLines.some(l => l.trim())) {
      lines.push('<div class="test-section-label">Run</div>');
      lines.push('');
      lines.push(runLines.join('\n').trim());
      lines.push('');
    }

    if (expectLines.length) {
      lines.push('<div class="test-section-label">Expect</div>');
      lines.push('');
      lines.push(expectLines.join('\n').trim());
      lines.push('');
    }

    lines.push('</div>');

    return lines.join('\n').trimEnd();
  }

  // Commands to run for a step — everything except pure assertions (see _renderExpectBullets).
  _renderRunStep(step, test, usecase, state) {
    const lines = [];
    const trailer = _stepTrailerComment(step);

    switch (step.action) {
      case 'exec': {
        const command = step.command || step.cmd || '';
        const clusterName = _stepClusterName(step, test, usecase);
        const ctxFlag = clusterName ? `--context $${clusterName.toUpperCase()}_CONTEXT ` : '';
        const finalCmd =
          clusterName && command.startsWith('kubectl ') && !command.includes('--context')
            ? command.replace('kubectl ', `kubectl ${ctxFlag}`)
            : command;
        lines.push('```bash');
        lines.push(finalCmd + (trailer ? `  ${trailer}` : ''));
        lines.push('```');
        lines.push('');
        break;
      }

      case 'send-request': {
        if (!state.sentRequestExplained) {
          lines.push(
            '_`$GATEWAY_ADDRESS` is auto-detected from the Gateway resource at test runtime; substitute the actual address when running manually._'
          );
          lines.push('');
          state.sentRequestExplained = true;
        }
        const method = (step.method || 'GET').toUpperCase();
        const url = `http://$GATEWAY_ADDRESS${step.path || '/'}`;
        const parts = ['curl', '-X', method, url];
        if (step.hostname) parts.push('-H', `"Host: ${step.hostname}"`);
        for (const [k, v] of Object.entries(step.headers || {})) {
          parts.push('-H', `"${k}: ${v}"`);
        }
        if (step.body) {
          const bodyStr = typeof step.body === 'string' ? step.body : JSON.stringify(step.body);
          parts.push('-d', `'${bodyStr}'`);
        }
        lines.push('```bash');
        lines.push(parts.join(' ') + (trailer ? `  ${trailer}` : ''));
        lines.push('```');
        lines.push('');
        break;
      }

      case 'check-public-endpoint': {
        const protocol = step.protocol || 'https';
        const url = `${protocol}://${step.hostname}${step.path || '/'}`;
        lines.push(
          '_Waits indefinitely for DNS to resolve and the endpoint to respond -- child-zone propagation can lag well past a fixed retry budget._'
        );
        lines.push('');
        lines.push('```bash');
        lines.push(`curl -sI ${url}` + (trailer ? `  ${trailer}` : ''));
        lines.push('```');
        lines.push('');
        break;
      }

      case 'verify-resource': {
        const { kind, name, namespace = 'default', expect: resExpect = [] } = step;
        const clusterName = _stepClusterName(step, test, usecase);
        const ctxFlag = clusterName ? `--context $${clusterName.toUpperCase()}_CONTEXT ` : '';
        for (const check of resExpect) {
          lines.push('```bash');
          lines.push(
            `kubectl ${ctxFlag}get ${kind} ${name} -n ${namespace} -o jsonpath='${check.jsonpath}'`
          );
          lines.push('```');
          lines.push('');
        }
        break;
      }

      case 'wait': {
        const duration = step.duration || 1000;
        lines.push(`_Wait ${duration}ms before continuing._`);
        lines.push('');
        break;
      }

      case 'istioctl-zc-endpoints': {
        const clusterName = _stepClusterName(step, test, usecase);
        const ctxFlag = clusterName ? ` --context $${clusterName.toUpperCase()}_CONTEXT` : '';
        const namespace = step.serviceNamespace || step.namespace;
        lines.push('```bash');
        lines.push(
          `istioctl zc endpoints --service ${step.service} --service-namespace ${namespace}${ctxFlag}` +
            (trailer ? `  ${trailer}` : '')
        );
        lines.push('```');
        lines.push('');
        break;
      }

      case 'verify':
        break;

      default:
        throw new Error(
          `runbook: no renderer for test step action '${step.action}' in usecase '${usecase.metadata.name}'`
        );
    }

    return lines.join('\n');
  }

  // The expected outcome for a step — a bullet list, or '' if this step has no assertion.
  _renderExpectBullets(step) {
    if (step.action === 'verify') {
      const expect = step.expect || {};
      const bullets = [];
      if (expect.statusCode !== undefined) bullets.push(`Status code is \`${expect.statusCode}\``);
      if (expect.status !== undefined) bullets.push(`Status is \`${expect.status}\``);
      if (expect.contains !== undefined) {
        for (const item of Array.isArray(expect.contains) ? expect.contains : [expect.contains]) {
          bullets.push(`Response contains \`${item}\``);
        }
      }
      if (expect.notContains !== undefined) {
        for (const item of Array.isArray(expect.notContains)
          ? expect.notContains
          : [expect.notContains]) {
          bullets.push(`Response does not contain \`${item}\``);
        }
      }
      if (expect.exitCode !== undefined) bullets.push(`Exit code is \`${expect.exitCode}\``);
      if (expect.headers) {
        for (const [k, v] of Object.entries(expect.headers)) {
          bullets.push(`Header \`${k}\` is \`${v}\``);
        }
      }
      return bullets.map(b => `- ${b}`).join('\n');
    }

    if (step.action === 'verify-resource') {
      const { kind, name, namespace = 'default', expect: resExpect = [] } = step;
      return resExpect
        .map(
          check =>
            `- \`${kind}/${name}\` (\`${namespace}\`) at \`${check.jsonpath}\` is \`${check.value}\``
        )
        .join('\n');
    }

    return '';
  }

  async _renderCleanupSteps(usecase, options) {
    const lines = [];

    const features = usecase.spec.features || [];
    if (features.length) {
      lines.push('#### Delete Features');
      lines.push('');
      lines.push('<div class="test-card">');
      lines.push('');
      lines.push('<div class="test-section-label">Reverse order of creation</div>');
      lines.push('');
      const seenLogins = new Set();
      for (const feature of [...features].reverse()) {
        lines.push(`**${codifyProse(feature.description || feature.name)}**`);
        lines.push('');
        const ops = await _featureOps(feature, 'cleanup', options);
        if (ops.length === 0) lines.push('_Nothing to undo for this step._', '');
        for (const clusterName of ops.length ? _targets(feature.clusters) : []) {
          if (clusterName) lines.push(`Delete on **${clusterName}** cluster:`);
          lines.push(..._renderOps(ops, clusterName, seenLogins));
        }
      }
      lines.push('</div>');
      lines.push('');
    }

    const apps = usecase.spec.requires?.applications || [];
    if (apps.length) {
      lines.push('#### Delete Prerequisite Applications');
      lines.push('');
      lines.push('<div class="test-card">');
      lines.push('');
      for (const app of [...apps].reverse()) {
        lines.push(`**${app.name}**`);
        lines.push('');

        // Mirrors UseCaseManager.cleanup(): when the usecase pins an explicit namespace for
        // this application, deleting that namespace alone is enough (and is what actually runs).
        if (app.namespace) {
          const cmds = _targets(app.clusters).map(
            clusterName =>
              `kubectl delete ${_ctxFlag(clusterName)}namespace ${app.namespace} --ignore-not-found=true`
          );
          lines.push('```bash', cmds.join('\n'), '```', '');
          continue;
        }

        for (const clusterName of _targets(app.clusters)) {
          if (clusterName) lines.push(`Delete on **${clusterName}** cluster:`);
          lines.push(..._applicationManifestBlock(app, clusterName, options, 'delete'));
        }
      }
      lines.push('</div>');
    }

    return lines.join('\n').trimEnd();
  }

  cleanup(_selection) {
    return '';
  }
}

const _targets = clusters => {
  const names = (clusters || []).map(c => c.name);
  return names.length ? names : [null];
};

const _ctxFlag = clusterName =>
  clusterName ? `--context $${clusterName.toUpperCase()}_CONTEXT ` : '';

// The operations a feature performs (deploy) or reverses (cleanup), as the reader would run them.
async function _featureOps(feature, phase, options) {
  const config = resolveRunbookTemplatesForCapture(feature.config || {}, { env: options.env });
  const FeatureClass = FEATURE_BUILDERS[feature.name];
  try {
    if (FeatureClass?.buildRunbook && phase === 'deploy') {
      return FeatureClass.buildRunbook(config, options).map(resource => ({
        kind: 'manifest',
        yaml: yamlDump(resource, { lineWidth: -1, indent: 2 }),
      }));
    }
    return phase === 'deploy'
      ? await FeatureManager.capture(feature.name, config)
      : await FeatureManager.captureCleanup(feature.name, config);
  } catch (error) {
    throw new Error(`runbook: could not render feature '${feature.name}': ${error.message}`);
  }
}

// Consecutive manifests of one kind share a single apply; every other operation is one command.
function _renderOps(ops, clusterName, seenLogins) {
  const ctx = _ctxFlag(clusterName);
  const lines = [];
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    if (op.kind === 'shell') {
      i++;
      if (ARCTL_LOGIN.test(op.command)) {
        if (seenLogins.has(op.command)) continue;
        seenLogins.add(op.command);
        lines.push('```bash', '# Authenticate once (device flow); skip if already logged in');
      } else {
        lines.push('```bash');
      }
      lines.push(_shellCommand(op.command, ctx), '```', '');
      continue;
    }
    const batch = [];
    while (i < ops.length && ops[i].kind === op.kind && ops[i].command === op.command) {
      batch.push(ops[i++].yaml);
    }
    const command = op.kind === 'arctl-apply' ? `${op.command} -f -` : `kubectl apply ${ctx}-f -`;
    lines.push(...manifestBlock(batch.join('\n---\n'), shellCommand(command)));
  }
  return lines;
}

// `kubectl` commands run against the cluster named by the step, like the real deploy does.
function _shellCommand(command, ctx) {
  const normalized = command.replace(/kubectl +/g, 'kubectl ');
  return shellCommand(
    ctx ? normalized.replace(/kubectl (?!--context)/g, `kubectl ${ctx}`) : normalized
  );
}

// Mirrors UseCaseManager.deployApplication(): the namespace is created and labeled for ambient,
// then the application manifest is applied.
function _applicationDeployBlock(app, clusterName, options) {
  const ctx = _ctxFlag(clusterName);
  const namespace = app.namespace || _applicationDocs(app, options)[0]?.metadata?.namespace;
  const lines = [];
  if (namespace) {
    lines.push(
      '```bash',
      `kubectl create namespace ${namespace} ${ctx}--dry-run=client -o yaml | kubectl apply ${ctx}-f -`,
      `kubectl label namespace ${namespace} ${ctx}istio.io/dataplane-mode=ambient --overwrite`,
      '```',
      ''
    );
  }
  lines.push(..._applicationManifestBlock(app, clusterName, options, 'apply'));
  return lines;
}

function _applicationDocs(app, options) {
  const appPath = join(PROJECT_ROOT, 'extras', 'applications', app.name, `${app.name}.yaml`);
  let content;
  try {
    content = readFileSync(appPath, 'utf8');
  } catch {
    throw new Error(`runbook: application '${app.name}' not found at ${appPath}`);
  }
  const docs = yamlLoadAll(content).filter(Boolean);
  return resolveRunbookTemplatesForCapture(docs, { env: options.env }).map(doc => {
    if (app.namespace && doc.metadata) doc.metadata.namespace = app.namespace;
    return doc;
  });
}

function _applicationManifestBlock(app, clusterName, options, verb) {
  const ctx = _ctxFlag(clusterName);
  const yaml = _applicationDocs(app, options)
    .map(doc => yamlDump(doc, { lineWidth: -1, indent: 2 }))
    .join('\n---\n');
  const command =
    verb === 'delete'
      ? `kubectl delete ${ctx}--ignore-not-found=true -f -`
      : `kubectl apply ${ctx}-f -`;
  return manifestBlock(yaml, command);
}

const ARCTL_LOGIN = /^\S*arctl"? user login /;

export function usecaseTitle(usecase) {
  return usecase.metadata.description
    ? usecase.metadata.description.split('\n')[0].trim().replace(/\.$/, '')
    : usecaseName(usecase);
}

export function usecaseName(usecase) {
  return usecase.metadata.name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function _testSentence(test) {
  const humanized = (test.name || 'unnamed test').replace(/-/g, ' ');
  return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}

function _commonClusterNote(tests) {
  if (tests.length < 2) return '';
  const clusterKeys = tests.map(t => (t.clusters || []).map(c => c.name).join(','));
  if (!clusterKeys[0] || !clusterKeys.every(k => k === clusterKeys[0])) return '';

  const names = tests[0].clusters.map(c => c.name);
  const label =
    names.length === 1
      ? `the **${names[0]}** cluster`
      : `clusters ${names.map(n => `**${n}**`).join(', ')}`;
  return `_All tests in this section run against ${label}._`;
}

function _runbookOptions(selection) {
  const profile = selection.profile || {};
  const allAddons = [
    ...(profile.spec?.addons?.global || []),
    ...(profile.spec?.addons?.clusters || []).flatMap(c => c.addons || []),
  ];
  const agwAddon = allAddons.find(a => (typeof a === 'string' ? a : a.name) === 'agentgateway');
  const enterprise =
    agwAddon && typeof agwAddon !== 'string' && agwAddon.config?.enterprise === true;
  return { enterprise, env: selection.environment };
}

function _stepClusterName(step, test, usecase) {
  const clusters = step.clusters || test.clusters || usecase.spec.clusters;
  return clusters?.[0]?.name || null;
}

function _stepTrailerComment(step) {
  const parts = [];
  if (step.retries !== undefined) parts.push(`retries: ${step.retries}`);
  if (step.retryDelay !== undefined) {
    parts.push(`retryDelay: ${UseCaseTestRunner.parseTimeoutSecs(step.retryDelay)}s`);
  }
  if (step.timeout !== undefined) {
    parts.push(`timeout: ${UseCaseTestRunner.parseTimeoutSecs(step.timeout)}s`);
  }
  return parts.length ? `# ${parts.join(', ')}` : '';
}
