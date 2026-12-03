import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { PersonalValues } from '../../../src/lib/runbook-adapters/personal.js';

const environment = {
  spec: {
    dns: {
      parentZone: { domain: 'owner.example.org', hostedZoneId: 'Z0123456789ABC' },
      childZone: 'demo',
    },
    acme: { email: 'owner@example.org' },
    security: { vpnSourceRanges: ['10.1.1.1/32', '10.2.2.2/32'] },
  },
};

const FQDN = '${DNS_CHILD_ZONE_NAME}.${DNS_PARENT_DOMAIN}';
const apply = text => new PersonalValues(environment).apply(text);

test('replaces the environment owner values in prose and tables', () => {
  const md = apply(
    '| `H` | `kc.demo.owner.example.org` |\nZone Z0123456789ABC for owner@example.org via owner.example.org'
  );
  expect(md).toBe(
    `| \`H\` | \`kc.${FQDN}\` |\nZone \${DNS_HOSTED_ZONE_ID} for \${ACME_EMAIL} via \${DNS_PARENT_DOMAIN}`
  );
});

test('collapses a joined list of CIDRs into one reference', () => {
  expect(apply('ranges=10.1.1.1/32,10.2.2.2/32 end')).toBe('ranges=${VPN_SOURCE_RANGES} end');
});

test('leaves markdown without personal values untouched', () => {
  const md = '```bash\nkubectl get pods\n```\n\nnothing here';
  expect(apply(md)).toBe(md);
});

// Runs a shell block with `printf '%s\n'`-style output so substitution can be observed.
function runShell(markdown, env) {
  const code = markdown.replace(/^```bash\n/, '').replace(/\n```$/, '');
  const result = spawnSync('bash', ['-c', code], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

const VARS = { DNS_PARENT_DOMAIN: 'mine.test', DNS_CHILD_ZONE_NAME: 'dev' };

test('shell: double quotes and bare words expand the reference', () => {
  const md = apply('```bash\necho "a.demo.owner.example.org" b.demo.owner.example.org\n```');
  expect(runShell(md, VARS)).toBe('a.dev.mine.test b.dev.mine.test\n');
});

test('shell: single-quoted strings are closed around the reference', () => {
  const md = apply('```bash\necho \'{"h":"a.demo.owner.example.org"}\' \'literal $HOME\'\n```');
  expect(runShell(md, VARS)).toBe('{"h":"a.dev.mine.test"} literal $HOME\n');
});

test('shell: a quoted heredoc is unquoted and its other expansions escaped', () => {
  const md = apply(
    "```bash\ncat <<'EOF'\nhost: a.demo.owner.example.org\ncmd: echo $HOME `date` \\n\nEOF\n```"
  );
  expect(md).toContain('cat <<EOF');
  expect(runShell(md, { ...VARS, HOME: '/nope' })).toBe(
    'host: a.dev.mine.test\ncmd: echo $HOME `date` \\n\n'
  );
});

test('shell: a quoted heredoc without personal values stays quoted', () => {
  const md = apply("```bash\ncat <<'EOF'\nprice: $5\nEOF\n```");
  expect(md).toContain("<<'EOF'");
});

test('shell: an apostrophe in a comment does not confuse quote tracking', () => {
  const md = apply("```bash\n# don't break\necho a.demo.owner.example.org\n```");
  expect(runShell(md, VARS)).toBe('a.dev.mine.test\n');
});
