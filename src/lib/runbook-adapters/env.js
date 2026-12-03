// src/lib/runbook-adapters/env.js
import { READER_VARS } from './personal.js';

const CATEGORY_RULES = [
  { name: 'Licenses', pattern: /LICENSE/ },
  { name: 'Credentials', pattern: /PASSWORD|USERNAME|_USER$|PROFILE/ },
  { name: 'Hostnames & Domains', pattern: /HOSTNAME|DOMAIN/ },
  { name: 'Namespaces', pattern: /NAMESPACE/ },
  { name: 'Versions', pattern: /VERSION/ },
];
const CATEGORY_ORDER = [...CATEGORY_RULES.map(r => r.name), 'Other'];

function _categorize(name) {
  const rule = CATEGORY_RULES.find(r => r.pattern.test(name));
  return rule ? rule.name : 'Other';
}

function _varsTable(vars) {
  return [
    '| Variable | Value | Description |',
    '|----------|-------|-------------|',
    ...vars.map(
      v => `| \`${v.name}\` | ${v.value != null ? `\`${v.value}\`` : ''} | ${v.description} |`
    ),
  ].join('\n');
}

export class EnvAdapter {
  envVars(_selection) {
    return [];
  }

  envExports(_selection) {
    return [];
  }

  // Note: special signature — receives consolidated vars from RunbookBuilder
  generate(labNum, selection, vars = [], exports = []) {
    // Values that belong to whoever configured the environment (their DNS zone, email) are
    // never printed; the reader supplies their own, like any other credential.
    const readerExports = exports.filter(e => e.name in READER_VARS);
    const consolidatedExports = exports.filter(e => !(e.name in READER_VARS));
    const consolidatedVars = [
      ...vars,
      ...readerExports
        .filter(e => !vars.some(v => v.name === e.name))
        .map(e => ({
          name: e.name,
          description: e.comment || READER_VARS[e.name],
          required: true,
        })),
    ];
    // Merge: user-supplied vars first, then computed exports not already listed.
    // Exports marked hideFromTable are fully computed from profile/environment config
    // (nothing for the user to decide) — they still appear in the export block below,
    // just not as a row in the "what do I need to set" table.
    const varNames = new Set(consolidatedVars.map(v => v.name));
    const allTableVars = [
      ...consolidatedVars,
      ...consolidatedExports
        .filter(e => !varNames.has(e.name) && !e.hideFromTable)
        .map(e => ({
          name: e.name,
          value: e.value,
          description: e.comment || '',
          required: false,
        })),
    ];

    const grouped = new Map();
    for (const v of allTableVars) {
      const category = _categorize(v.name);
      if (!grouped.has(category)) grouped.set(category, []);
      grouped.get(category).push(v);
    }

    const table = CATEGORY_ORDER.filter(category => grouped.has(category))
      .map(category => {
        const vars = [...grouped.get(category)].sort((a, b) => a.name.localeCompare(b.name));
        return `#### ${category}\n\n${_varsTable(vars)}`;
      })
      .join('\n\n');

    // Optional credentials stay commented out so pasting doesn't blank a value already set.
    const isRequired = v => v.required === true || v.required === 'true';
    const computedNames = new Set(consolidatedExports.map(e => e.name));
    const credentials = consolidatedVars.filter(v => !computedNames.has(v.name));
    const required = credentials.filter(isRequired);
    const optional = credentials.filter(v => !isRequired(v));
    const credentialLines = [
      ...(required.length ? ['# Credentials', ...required.map(v => `export ${v.name}=""`)] : []),
      ...(optional.length
        ? [
            ...(required.length ? [''] : []),
            '# Optional credentials',
            ...optional.map(v => `# export ${v.name}=""`),
          ]
        : []),
    ];
    const computedLines = consolidatedExports.map(
      e => `${e.comment ? `# ${e.comment}\n` : ''}export ${e.name}="${e.value}"`
    );
    const exportLines = [
      ...credentialLines,
      ...(credentialLines.length && computedLines.length ? [''] : []),
      ...computedLines,
    ].join('\n');

    return `## Lab ${labNum} — Environment Variables

Set all required credentials and computed values before proceeding.

### All Variables

${table}

<details>
<summary>Copy-paste export block</summary>

\`\`\`bash
${exportLines}
\`\`\`

</details>`;
  }

  cleanup(_selection) {
    return '';
  }
}
