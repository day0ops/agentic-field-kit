// Values in the loaded environment that belong to whoever configured it (their DNS zone,
// email, VPN egress ranges). A runbook is read by someone else, so they are replaced by
// references to variables the reader sets in the environment variable lab.

/** Variables the reader supplies themselves, with the description shown in the env var table. */
export const READER_VARS = {
  DNS_PARENT_DOMAIN: 'Parent DNS zone domain (e.g. your Route53 hosted zone)',
  DNS_CHILD_ZONE_NAME: 'Child DNS zone/subdomain name for this environment',
  DNS_HOSTED_ZONE_ID: 'Route53 hosted zone ID for the parent DNS zone',
  ACME_EMAIL: 'ACME/LetsEncrypt email for certificate issuance',
  VPN_SOURCE_RANGES: 'CIDR(s) allowed to reach the public gateways, e.g. your VPN egress range',
};

const _escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Replaces the environment owner's personal values in generated markdown with
 * "${VAR}" references. Shell code blocks are rewritten so the reference still
 * expands where it lands (single-quoted strings, quoted heredocs).
 */
export class PersonalValues {
  /** @param {{spec?: object}} environment */
  constructor(environment) {
    this.rules = _rules(environment?.spec || {});
  }

  /**
   * @param {string} markdown
   * @returns {string}
   */
  apply(markdown) {
    if (this.rules.length === 0) return markdown;
    const parts = markdown.split(/(^```[^\n]*\n[\s\S]*?^```$)/m);
    return parts
      .map(part => {
        const fence = part.match(/^```([^\n]*)\n([\s\S]*?)\n?```$/);
        if (!fence) return this._replacePlain(part);
        const [, lang, code] = fence;
        const rewritten =
          lang.trim() === 'bash' ? this._applyShell(code) : this._replacePlain(code);
        return '```' + lang + '\n' + rewritten + '\n```';
      })
      .join('');
  }

  // First rule matching at `index`, or null.
  _matchAt(text, index) {
    for (const rule of this.rules) {
      rule.pattern.lastIndex = index;
      const match = rule.pattern.exec(text);
      if (match) return { rule, length: match[0].length };
    }
    return null;
  }

  _replacePlain(text) {
    let out = '';
    for (let i = 0; i < text.length;) {
      const hit = this._matchAt(text, i);
      if (hit) {
        out += hit.rule.expression;
        i += hit.length;
      } else {
        out += text[i++];
      }
    }
    return out;
  }

  _applyShell(code) {
    const lines = code.split('\n');
    const out = [];
    let quote = null; // "'" or '"' while inside a quoted string spanning lines
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const heredoc = quote ? null : line.match(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/);
      if (!heredoc) {
        const result = this._shellLine(line, quote);
        out.push(result.text);
        quote = result.quote;
        continue;
      }
      let end = i + 1;
      while (end < lines.length && lines[end].trim() !== heredoc[2]) end++;
      const body = lines.slice(i + 1, end);
      const quoted = heredoc[1] !== '';
      const touched = body.some(l => this._replacePlain(l) !== l);
      const opener = this._shellLine(line, null).text;
      if (quoted && touched) {
        // A quoted heredoc never expands, so unquote it and escape what it would now expand.
        out.push(opener.replace(/<<(-?)\s*(['"])([A-Za-z_]\w*)\2/, '<<$1$3'));
        out.push(...body.map(l => this._replacePlain(l.replace(/[\\$`]/g, '\\$&'))));
      } else {
        out.push(opener);
        out.push(...body.map(l => (quoted ? l : this._replacePlain(l))));
      }
      if (end < lines.length) out.push(lines[end]);
      i = end;
    }
    return out.join('\n');
  }

  _shellLine(line, quote) {
    let text = '';
    for (let i = 0; i < line.length;) {
      const ch = line[i];
      if (!quote && ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        text += this._replacePlain(line.slice(i));
        break;
      }
      if (ch === '\\' && quote !== "'" && i + 1 < line.length) {
        text += ch + line[i + 1];
        i += 2;
        continue;
      }
      if (quote === null && (ch === "'" || ch === '"')) quote = ch;
      else if (quote === ch) quote = null;
      const hit = this._matchAt(line, i);
      if (hit) {
        const expression = hit.rule.expression;
        text += quote === "'" ? `'"${expression}"'` : expression;
        i += hit.length;
        continue;
      }
      text += ch;
      i++;
    }
    return { text, quote };
  }
}

function _rules(spec) {
  const rules = [];
  const add = (value, expression) => {
    if (typeof value !== 'string' || value.length < 4) return;
    rules.push({
      pattern: new RegExp(_escapeRegExp(value), 'y'),
      expression,
      length: value.length,
    });
  };
  const parent = spec.dns?.parentZone?.domain;
  const child = spec.dns?.childZone;
  if (parent && child) {
    add(`${child}.${parent}`, '${DNS_CHILD_ZONE_NAME}.${DNS_PARENT_DOMAIN}');
  }
  add(parent, '${DNS_PARENT_DOMAIN}');
  add(spec.dns?.parentZone?.hostedZoneId, '${DNS_HOSTED_ZONE_ID}');
  add(spec.acme?.email, '${ACME_EMAIL}');

  // A list of ranges collapses to one reference, however it is joined.
  const ranges = spec.security?.vpnSourceRanges;
  if (Array.isArray(ranges) && ranges.length > 0) {
    const cidr = ranges.map(_escapeRegExp).join('|');
    rules.push({
      pattern: new RegExp(`(?:${cidr})(?:,(?:${cidr}))*`, 'y'),
      expression: '${VPN_SOURCE_RANGES}',
      length: 0,
    });
  }

  // Longest literal first, so an FQDN wins over the parent domain inside it.
  return rules.sort((a, b) => b.length - a.length);
}
