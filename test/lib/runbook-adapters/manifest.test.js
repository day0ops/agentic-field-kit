import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { load, loadAll } from 'js-yaml';
import { manifestBlock, shellCommand } from '../../../src/lib/runbook-adapters/manifest.js';

// Runs the block with `kubectl` replaced by `cat`, so the heredoc body is what comes out.
function render(lines, env = {}) {
  const block = lines.filter(l => !l.startsWith('```')).join('\n');
  const result = spawnSync('bash', ['-c', `kubectl() { cat; }\n${block}`], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

test('manifest without placeholders uses a quoted heredoc and is applied verbatim', () => {
  const lines = manifestBlock('apiVersion: v1\nkind: ConfigMap\ndata:\n  cmd: echo $HOME `date`\n');
  expect(lines[1]).toBe("kubectl apply -f - <<'EOF'");
  expect(load(render(lines)).data.cmd).toBe('echo $HOME `date`');
});

test('placeholders become double-quoted shell substitutions that survive : and # in values', () => {
  const lines = manifestBlock(
    'kind: Secret\nstringData:\n  token: <set MY_TOKEN>\n  url: https://<set MY_HOST>/path\n'
  );
  expect(lines[1]).toBe('kubectl apply -f - <<EOF');
  expect(lines.join('\n')).toContain('token: "${MY_TOKEN}"');
  const doc = load(render(lines, { MY_TOKEN: 'a:b #c', MY_HOST: 'host:8080' }));
  expect(doc.stringData).toEqual({ token: 'a:b #c', url: 'https://host:8080/path' });
});

test('unquoted heredoc escapes everything the shell would expand besides the placeholders', () => {
  const lines = manifestBlock(
    'kind: ConfigMap\ndata:\n  script: echo $HOME `date` \\n\n  who: <set WHO>\n'
  );
  const doc = load(render(lines, { WHO: 'me', HOME: '/should-not-appear' }));
  expect(doc.data.script).toBe('echo $HOME `date` \\n');
  expect(doc.data.who).toBe('me');
});

test('multi-document manifests keep every document', () => {
  const lines = manifestBlock('kind: A\n---\nkind: B\nmetadata:\n  name: <set N>\n');
  const docs = loadAll(render(lines, { N: 'x' }));
  expect(docs.map(d => d.kind)).toEqual(['A', 'B']);
});

test('manifestBlock honors a custom command', () => {
  expect(manifestBlock('kind: A\n', 'kubectl delete -f -')[1]).toBe("kubectl delete -f - <<'EOF'");
});

test('shellCommand turns placeholders into ${VAR} references', () => {
  expect(shellCommand('arctl apply --registry-url https://<set REGISTRY> -f -')).toBe(
    'arctl apply --registry-url https://${REGISTRY} -f -'
  );
});
