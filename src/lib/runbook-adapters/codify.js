// Tokens that read as code in runbook prose. Order matters: earlier alternatives win at a position.
const CODE_TOKEN = new RegExp(
  [
    String.raw`\$\{[^}\s]+\}`, // ${VAR}
    String.raw`[a-z][a-z0-9+.-]*://[^\s<>()\x60]+`, // URLs (http://, oci://, ...)
    String.raw`~?\.{0,2}/?(?:[\w*.-]+/)+[\w*.-]*\.[a-z]{1,5}\b`, // paths ending in a file extension
    String.raw`(?:~|\.{1,2})/[\w*./-]+`, // ~/ ./ ../ paths
    String.raw`(?<![\w/:.~)\x60-])/[A-Za-z][\w*.-]*(?:/[\w*.-]+)*`, // absolute paths (/openai, /v1/check)
    String.raw`\b(?:features|addons|config|scripts|src|extras|test|docs)/[\w*./-]+`, // repo paths
    String.raw`\blocalhost:\d+\b`,
    String.raw`\b[A-Za-z_][\w.-]*=[^\s,;)\x60]+`, // key=value
    String.raw`\b[a-z]\w*:[A-Z]\w*\b`, // key:Value (e.g. failureMode:FailClosed)
    String.raw`\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b`, // ENV_VAR
    String.raw`\b[a-z][a-z0-9]*_[a-z0-9_]*[a-z0-9]\b`, // snake_case
    String.raw`\b[a-z]\w+(?:\.[a-zA-Z]\w*){2,}(?:: (?:true|false|\d+)\b)?`, // dotted config keys
    String.raw`\b[A-Za-z_][\w.]*\(\)`, // fn()
    String.raw`(?<![\w-])--[a-z][\w-]*`, // --flags
  ].join('|'),
  'g'
);

// Spans left untouched: fenced blocks, inline code, markdown links, HTML tags.
const PROTECTED = /```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]+>/g;

/**
 * Wrap env vars, paths, URLs, key=value pairs and similar code-like tokens in
 * backticks, for free-text prose (usecase YAML descriptions, feature JSDoc)
 * rendered into the runbook. Already-formatted code and links are left as is.
 * @param {string} text
 * @returns {string}
 */
export function codifyProse(text) {
  if (!text) return text;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(PROTECTED)) {
    out += _codifyPlain(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + _codifyPlain(text.slice(last));
}

/**
 * Inline code span for an arbitrary value, using a longer backtick fence when
 * the value itself contains backticks.
 * @param {string} value
 * @returns {string}
 */
export function inlineCode(value) {
  const str = String(value);
  const longestRun = Math.max(0, ...(str.match(/`+/g) || []).map(run => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = str.startsWith('`') || str.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${str}${pad}${fence}`;
}

function _codifyPlain(text) {
  return text.replace(CODE_TOKEN, token => {
    // Trailing sentence punctuation belongs to the prose, not the token.
    const [, core, trail] = token.match(/^(.*?)([.,:;!?]*)$/s);
    return core ? `\`${core}\`${trail}` : token;
  });
}
