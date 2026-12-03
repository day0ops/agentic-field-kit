// Generates a runbook for every real profile and asserts cross-cutting quality rules.
import { test, expect, beforeAll } from 'bun:test';
import { Logger } from '../../src/lib/common.js';
import { RunbookPicker, RunbookBuilder, inferUsecaseScope } from '../../src/lib/runbook.js';

const runbooks = new Map();
const environments = new Map();
const warnings = [];

beforeAll(async () => {
  const picker = new RunbookPicker();
  const profiles = (await picker.listProfiles()).filter(p => p.spec?.infra && p.spec?.environment);
  const logs = console.log;
  console.log = () => {};
  const warn = Logger.warn;
  Logger.warn = message => warnings.push(String(message));
  try {
    for (const profile of profiles) {
      const infraProfile = await picker.loadInfraProfile(profile.spec.infra);
      const environment = await picker.loadEnvironment(profile.spec.environment);
      const scope = inferUsecaseScope(infraProfile);
      const usecases = (await picker.listUsecases(infraProfile)).filter(
        u => u._filePath.split('/')[2] === scope
      );
      const builder = new RunbookBuilder({
        profile,
        infraProfile,
        environment,
        usecases,
        outputDir: '/nonexistent',
        filename: profile.metadata.name,
      });
      const { content } = await builder._assemble();
      runbooks.set(profile.metadata.name, content);
      environments.set(profile.metadata.name, environment);
    }
  } finally {
    Logger.warn = warn;
    console.log = logs;
  }
}, 120_000);

const STRUCTURAL = /^(#|\||<|- |\* |\d+\. |>|---|!\[|_)/;

test('runbooks do not hard-wrap prose paragraphs', () => {
  const wrapped = new Set();
  for (const [name, content] of runbooks) {
    let fenced = false;
    let prev = null;
    for (const line of content.split('\n')) {
      if (line.startsWith('```')) {
        fenced = !fenced;
        prev = null;
        continue;
      }
      if (fenced) continue;
      const prose = line.trim() !== '' && !STRUCTURAL.test(line.trim());
      if (prose && prev !== null) wrapped.add(`${name}: ${prev.slice(0, 80)}`);
      prev = prose ? line : null;
    }
  }
  expect([...wrapped]).toEqual([]);
});

test('runbooks leave no unresolved template variables', () => {
  expect(warnings.filter(w => w.includes('Unresolved template variable'))).toEqual([]);
  const leaked = new Set();
  for (const [name, content] of runbooks) {
    for (const [token] of content.matchAll(/\{\{\s*(?:env|infra|cluster)\.[^}]*\}\}/g)) {
      leaked.add(`${name}: ${token}`);
    }
  }
  expect([...leaked]).toEqual([]);
});

test("runbooks do not leak the environment owner's DNS zone, email or VPN ranges", () => {
  const leaked = [];
  for (const [name, content] of runbooks) {
    const spec = environments.get(name).spec;
    const personal = [
      spec.dns?.parentZone?.domain,
      spec.dns?.parentZone?.hostedZoneId,
      spec.acme?.email,
      ...(spec.security?.vpnSourceRanges || []),
    ].filter(Boolean);
    for (const value of personal) {
      if (content.includes(value)) leaked.push(`${name}: ${value}`);
    }
  }
  expect(leaked).toEqual([]);
});
