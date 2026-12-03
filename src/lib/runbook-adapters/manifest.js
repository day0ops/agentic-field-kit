import { loadAll, dump } from 'js-yaml';

// `<set VAR>`: a value the reader's shell supplies (a credential from an env var, or a name
// resolved by an earlier command). Features emit it in dry runs, templates resolve to it.
const PLACEHOLDER = /<set ([A-Z][A-Z0-9_]*)>/g;

// Placeholder boundaries inside text that is escaped for an unquoted heredoc.
const OPEN = '\u0000';
const CLOSE = '\u0001';

/**
 * Replace `<set VAR>` in a shell command with "${VAR}" (the command is not a heredoc body, so
 * the shell expands it as written).
 * @param {string} command
 * @returns {string}
 */
export function shellCommand(command) {
  return command.replace(PLACEHOLDER, '${$1}');
}

/**
 * Render manifests as a runnable heredoc. Placeholders become "${VAR}" so the reader's shell
 * fills them in, always as a double-quoted YAML scalar so values containing `:` or `#` stay
 * valid. Manifests without placeholders use a quoted heredoc and are applied verbatim.
 * @param {string} yamlText - one or more YAML documents
 * @param {string} [command] - command that reads the manifest from stdin
 * @returns {string[]} markdown lines, ending with a blank line
 */
export function manifestBlock(yamlText, command = 'kubectl apply -f -') {
  const tokens = [];
  const docs = loadAll(yamlText)
    .filter(doc => doc !== null && doc !== undefined)
    .map(doc => _tokenize(doc, tokens));
  let body = docs.map(doc => dump(doc, { lineWidth: -1, indent: 2, noRefs: true }).trimEnd());
  body = body.join('\n---\n');

  if (tokens.length === 0) {
    return ['```bash', `${command} <<'EOF'`, body, 'EOF', '```', ''];
  }

  // Unquoted heredoc: escape everything the shell would otherwise expand, then restore the
  // intended substitutions.
  const quoted = tokens.map(({ value }) => value.replace(PLACEHOLDER, `${OPEN}$1${CLOSE}`));
  const withValues = body.replace(/__RUNBOOK_VAR_(\d+)__/g, (_, i) => quoted[Number(i)]);
  const escaped = withValues
    .replace(/[\\$`]/g, '\\$&')
    .replace(new RegExp(`${OPEN}([A-Z][A-Z0-9_]*)${CLOSE}`, 'g'), '${$1}');
  return ['```bash', `${command} <<EOF`, escaped, 'EOF', '```', ''];
}

// Strings holding placeholders are swapped for a plain token so dump() leaves them alone;
// manifestBlock then writes each back as a JSON (double-quoted YAML) string.
function _tokenize(node, tokens) {
  if (typeof node === 'string') {
    PLACEHOLDER.lastIndex = 0;
    if (!PLACEHOLDER.test(node)) return node;
    tokens.push({ value: JSON.stringify(node) });
    return `__RUNBOOK_VAR_${tokens.length - 1}__`;
  }
  if (Array.isArray(node)) return node.map(item => _tokenize(item, tokens));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, _tokenize(v, tokens)]));
  }
  return node;
}
