// Generates a runbook for every real profile and asserts cross-cutting quality rules.
import { test, expect, beforeAll } from 'bun:test';
import { RunbookPicker, RunbookBuilder, inferUsecaseScope } from '../../src/lib/runbook.js';

const runbooks = new Map();

beforeAll(async () => {
  const picker = new RunbookPicker();
  const profiles = (await picker.listProfiles()).filter(p => p.spec?.infra && p.spec?.environment);
  const logs = console.log;
  console.log = () => {};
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
    }
  } finally {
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
