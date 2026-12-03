import { test, expect, describe } from 'bun:test';
import { codifyProse, inlineCode } from '../../../src/lib/runbook-adapters/codify.js';

describe('codifyProse', () => {
  test.each([
    ['Route /openai (path rewrite to /)', 'Route `/openai` (path rewrite to /)'],
    ['calls /v1/check on every request', 'calls `/v1/check` on every request'],
    ['BUY/SELL and email/phone stay prose', 'BUY/SELL and email/phone stay prose'],
  ])('absolute paths: %s', (input, expected) => {
    expect(codifyProse(input)).toBe(expected);
  });

  test.each([
    ['Set F5_AISEC_URL first.', 'Set `F5_AISEC_URL` first.'],
    ['Uses AGW_GATEWAY_HOST/AGW_GATEWAY_URL.', 'Uses `AGW_GATEWAY_HOST`/`AGW_GATEWAY_URL`.'],
    ['With failureMode:FailClosed set', 'With `failureMode:FailClosed` set'],
    ['Run with MCP_AUTH_MODE=propagate, then', 'Run with `MCP_AUTH_MODE=propagate`, then'],
    ['See features/f5-guardrail/index.js.', 'See `features/f5-guardrail/index.js`.'],
    ['Edit ~/.claude/settings.json', 'Edit `~/.claude/settings.json`'],
    ['Open http://localhost:4000 now', 'Open `http://localhost:4000` now'],
    ['Claims org_id and team_id', 'Claims `org_id` and `team_id`'],
    [
      'Set sharedExtensions.waf.enabled: true first',
      'Set `sharedExtensions.waf.enabled: true` first',
    ],
    ['Uses --reuse-values via deployPostgres().', 'Uses `--reuse-values` via `deployPostgres()`.'],
  ])('%p', (input, expected) => {
    expect(codifyProse(input)).toBe(expected);
  });

  test.each([
    'Plain prose, a.k.a. nothing to wrap - bare/local clusters.',
    'Already `F5_AISEC_URL` coded.',
    'A [link](https://example.com/a_b) stays a link.',
    '```bash\nexport FOO_BAR=1\n```',
  ])('leaves %p untouched', input => {
    expect(codifyProse(input)).toBe(input);
  });
});

describe('inlineCode', () => {
  test('wraps plain values in single backticks', () => {
    expect(inlineCode('status=error')).toBe('`status=error`');
  });

  test('uses a longer fence when the value has backticks', () => {
    expect(inlineCode('a `b` c')).toBe('``a `b` c``');
  });
});
