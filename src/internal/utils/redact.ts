// Keeps secrets out of error messages and debug output. Nothing here changes what is sent to the API
// or what it returned.

const placeholder = '***';

/** Field names in lower case, without underscores or hyphens. */
const sensitiveFields = new Set<string>([
  'accesstoken',
  'apikey',
  'clientsecret',
  'password',
  'refreshtoken',
  'token',
]);

/** The header names that aren't field names, in the same form. */
const sensitiveHeaders = new Set<string>(['authorization', 'cookie', 'setcookie', 'xapikey']);

/**
 * Text that doesn't match has no sensitive name, or an escape that could hide one, so most text is only
 * read once.
 */
const mayHoldSecret = new RegExp(
  [...sensitiveFields, ...sensitiveHeaders]
    .map((name) => Array.from(name, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`).join('[-_]*'))
    .concat('\\\\')
    .join('|'),
  'iu',
);

const normalizeName = (name: string): string => name.toLowerCase().replace(/[-_]/g, '');

const isSensitiveHeader = (name: string): boolean => sensitiveHeaders.has(normalizeName(name));

const isSensitive = (name: string): boolean =>
  mayHoldSecret.test(name) && (sensitiveFields.has(normalizeName(name)) || isSensitiveHeader(name));

/**
 * How many levels of JSON inside JSON strings are read. Each level can double the escapes, so a deeper
 * one is replaced instead.
 */
const maxStringDepth = 4;

/** How many levels of objects and arrays are copied. A deeper one is replaced instead. */
const maxValueDepth = 100;

/**
 * How many times over a text is scanned for quoted and bracketed values. Only text built to be slow needs
 * more, and all of it after that point is redacted.
 */
const maxValueScans = 8;

/** Returns where the run of `chars` that starts at `start` ends. */
const skip = (text: string, start: number, chars: string): number => {
  let index = start;
  while (index < text.length && chars.includes(text[index]!)) index++;
  return index;
};

// Each of these returns where what it reads at `start` ends, or -1 when it isn't there.

/** Reads the colon after a JSON field's name, and the spaces around it. */
const jsonColonEnd = (text: string, start: number): number => {
  const colon = skip(text, start, ' \t\r\n');
  return text[colon] === ':' ? skip(text, colon + 1, ' \t\r\n') : -1;
};

/** Reads a quote, with the backslashes it has when the text is itself an escaped string. */
const openingQuoteEnd = (text: string, start: number): number => {
  const quote = skip(text, start, '\\');
  return text[quote] === '"' || text[quote] === "'" ? quote + 1 : -1;
};

/** Reads what separates a name from its value: `=`, `: ` or `=>`, after any brackets and closing quote. */
const pairSeparatorEnd = (text: string, start: number): number => {
  const brackets = skip(text, start, '[]');
  const separator = skip(text, Math.max(brackets, openingQuoteEnd(text, brackets)), ' \t');
  const end = skip(text, separator, ':=');
  if (end === separator) return -1;
  return skip(text, text[end] === '>' ? end + 1 : end, ' \t');
};

/** Reads the scheme before the credentials in an `Authorization` value. */
const authSchemeEnd = (text: string, start: number): number => {
  for (const scheme of ['basic', 'bearer']) {
    const schemeEnd = start + scheme.length;
    if (text.slice(start, schemeEnd).toLowerCase() !== scheme) continue;
    const end = skip(text, schemeEnd, ' \t');
    if (end > schemeEnd) return end;
  }
  return -1;
};

/** Returns how many backslashes end at `end`, without looking before `start`. */
const countBackslashes = (text: string, start: number, end: number): number => {
  let index = end;
  while (index > start && text[index - 1] === '\\') index--;
  return end - index;
};

/** Returns the quote that closes the JSON string whose text starts at `start`, or -1. */
const closingQuote = (text: string, start: number): number => {
  let index = text.indexOf('"', start);
  while (index >= 0 && countBackslashes(text, start, index) % 2 === 1) index = text.indexOf('"', index + 1);
  return index;
};

/** Returns where the JSON value at `start` ends. */
const jsonValueEnd = (text: string, start: number): number => {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') {
      index = closingQuote(text, index + 1);
      if (index < 0) return text.length;
      if (depth === 0) return index + 1;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      if (depth === 0) return index;
      depth--;
      if (depth === 0) return index + 1;
    } else if (depth === 0 && ', \t\r\n'.includes(char)) {
      return index;
    }
  }
  return text.length;
};

/**
 * Returns where a quoted value that starts at `start` ends. The quote that opened it had `depth`
 * backslashes before it, as it has when the text is itself an escaped string.
 */
const quotedValueEnd = (text: string, start: number, quote: string, depth: number): number => {
  for (let index = text.indexOf(quote, start); index >= 0; index = text.indexOf(quote, index + 1)) {
    const slashes = countBackslashes(text, start, index);
    // Fewer backslashes end the string around this one, and whole escaped backslashes may come before
    // the closing quote.
    if (slashes <= depth || (slashes - depth) % (2 * (depth + 1)) === 0) {
      return index - Math.min(slashes, depth);
    }
  }
  return text.length;
};

const isKey = (key: string): boolean => {
  if (!key.includes('\\')) return isSensitive(key);
  try {
    return isSensitive(JSON.parse(`"${key}"`));
  } catch {
    return isSensitive(key);
  }
};

/** Replaces the values of sensitive JSON fields, in text that may not be valid JSON. */
const redactFields = (text: string): string => {
  let out = '';
  let kept = 0;
  let open = text.indexOf('"');
  while (open >= 0) {
    const close = closingQuote(text, open + 1);
    if (close < 0) break;
    const value = jsonColonEnd(text, close + 1);
    if (value < 0) {
      open = close;
      continue;
    }
    let next = value;
    if (isKey(text.slice(open + 1, close))) {
      next = jsonValueEnd(text, value);
      out += `${text.slice(kept, value)}"${placeholder}"`;
      kept = next;
    }
    open = text.indexOf('"', next);
  }
  return kept === 0 ? text : out + text.slice(kept);
};

/** Reports whether a name is sensitive without the rest of the escape it starts with, as in `\ntoken`. */
const isSensitiveEscaped = (name: string): boolean => {
  let start = 0;
  // An escaped backslash, as in `\u005cntoken`.
  while (/^u005c/i.test(name.slice(start, start + 5))) start += 5;
  return [start, start + 1, start + 5].some((index) => isSensitive(name.slice(index)));
};

/** Reports whether only spaces separate `index` from the start of its line. */
const startsLine = (text: string, index: number): boolean => {
  while (index > 0 && (text[index - 1] === ' ' || text[index - 1] === '\t')) index--;
  return index === 0 || text[index - 1] === '\n' || text[index - 1] === '\r';
};

/** Replaces the values of `key=value` and `key: value` pairs in text that isn't JSON. */
const redactPairs = (text: string): string => {
  const names = /[\w-]+/g;
  const wordStop = /[ \t\r\n&<"]/g;
  const lineStop = /[\r\n]/g;
  // Where the last bare value ended, which is also the end of one that starts inside it.
  let wordEnd = 0;
  let lineEnd = 0;
  let scanned = 0;

  const bareValueEnd = (stop: RegExp, start: number): number => {
    stop.lastIndex = start;
    return stop.exec(text)?.index ?? text.length;
  };

  /**
   * Returns where the value at `start` starts and ends. A quoted value ends at its closing quote. A bare
   * value runs to the end of the line when the name is a header's or starts the line, as a header does, and
   * otherwise to the next space or separator, so that the rest of a sentence is kept.
   */
  const pairValue = (
    nameStart: number,
    nameEnd: number,
    start: number,
    header: boolean,
  ): [number, number] => {
    const quoteEnd = openingQuoteEnd(text, start);
    if (quoteEnd >= 0 || text[start] === '{' || text[start] === '[') {
      const from = quoteEnd >= 0 ? quoteEnd : start;
      if (scanned > maxValueScans * text.length) return [from, text.length];
      const end =
        quoteEnd >= 0 ?
          quotedValueEnd(text, from, text[from - 1]!, from - 1 - start)
        : jsonValueEnd(text, from);
      scanned += end - from;
      return [from, end];
    }
    if (header || (text.slice(nameEnd, start).includes(':') && startsLine(text, nameStart))) {
      if (start >= lineEnd) lineEnd = bareValueEnd(lineStop, start);
      return [start, lineEnd];
    }
    const from = Math.max(start, authSchemeEnd(text, start));
    if (from >= wordEnd) wordEnd = bareValueEnd(wordStop, from);
    return [start, wordEnd];
  };

  let out = '';
  let kept = 0;
  for (let match = names.exec(text); match && kept < text.length; match = names.exec(text)) {
    const [name] = match;
    const nameEnd = match.index + name.length;
    const valueStart = pairSeparatorEnd(text, nameEnd);
    if (valueStart < 0) continue;
    names.lastIndex = valueStart;
    if (!isSensitive(name) && !(text[match.index - 1] === '\\' && isSensitiveEscaped(name))) continue;
    const [start, end] = pairValue(match.index, nameEnd, valueStart, isSensitiveHeader(name));
    if (end <= start || end <= kept) continue;
    // A value that starts inside the previous one extends it.
    if (start >= kept) out += text.slice(kept, start) + placeholder;
    kept = end;
  }
  return kept === 0 ? text : out + text.slice(kept);
};

const isJSON = (text: string): boolean => {
  // Other JSON values can't hold a pair.
  if (!/^[ \t\r\n]*["[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Redacts the text of each string in valid JSON, which may itself be JSON, and keeps the rest as it is. */
const redactStrings = (json: string, depth: number): string => {
  let out = '';
  let kept = 0;
  let open = json.indexOf('"');
  while (open >= 0) {
    const close = closingQuote(json, open + 1);
    const literal = json.slice(open, close + 1);
    if (mayHoldSecret.test(literal)) {
      const text: string = JSON.parse(literal);
      const redacted = redactText(text, depth);
      if (redacted !== text) {
        out += json.slice(kept, open) + JSON.stringify(redacted);
        kept = close + 1;
      }
    }
    open = json.indexOf('"', close + 1);
  }
  return kept === 0 ? json : out + json.slice(kept);
};

/**
 * Returns text with sensitive values replaced: in JSON, the values of sensitive fields at any depth, and in
 * any text, including the strings of a JSON body, the values of `key=value` and `key: value` pairs.
 */
export const redactText = (text: string, depth = 0): string => {
  if (!mayHoldSecret.test(text)) return text;
  const redacted = redactFields(text);
  if (!isJSON(redacted)) return redactPairs(redacted);
  return depth > maxStringDepth ? placeholder : redactStrings(redacted, depth + 1);
};

/** `copies` holds the copy of each object read so far, so one that repeats or holds itself is read once. */
const redactValue = (value: unknown, depth: number, copies: Map<object, unknown>): unknown => {
  if (typeof value === 'string') {
    return redactText(value, 1);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!isArray && prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  if (depth > maxValueDepth) {
    return placeholder;
  }
  if (copies.has(value)) {
    return copies.get(value);
  }
  copies.set(value, placeholder);
  const copy =
    isArray ?
      value.map((item) => redactValue(item, depth + 1, copies))
    : Object.fromEntries(
        Object.entries(value).map(([name, field]) => [
          redactText(name, 1),
          isSensitive(name) ? placeholder : redactValue(field, depth + 1, copies),
        ]),
      );
  copies.set(value, copy);
  return copy;
};

/**
 * Returns a copy of a request or response body with sensitive values replaced, for error messages and debug
 * output only. A string is treated as the text of a body.
 */
export const redactSensitiveFields = (value: unknown): unknown =>
  typeof value === 'string' ? redactText(value) : redactValue(value, 0, new Map());

/** Returns a copy of headers with sensitive values replaced. */
export const redactHeaders = (headers: Iterable<[string, string]>): Record<string, string> =>
  Object.fromEntries(
    Array.from(headers, ([name, value]) => [name, isSensitive(name) ? placeholder : redactText(value)]),
  );

const decodeQuery = (text: string): string => {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
};

/** Reports whether a query parameter's value holds a secret, or any part of a name like `user[token]` does. */
const isSensitiveParam = (key: string, value: string): boolean => {
  const text = decodeQuery(value);
  return (
    decodeQuery(key)
      .split(/[[\].]/)
      .some(isSensitive) || redactText(text) !== text
  );
};

/** Returns a URL or path with the values of sensitive query parameters replaced. */
export const redactURL = (url: string): string => {
  const [, path, query, fragment] = /^([^?#]*\??)([^#]*)([^]*)$/.exec(url)!;
  const params = query!.split('&').map((param) => {
    const [key] = param.split('=', 1) as [string];
    const value = param.slice(key.length + 1);
    return value && isSensitiveParam(key, value) ? `${key}=${placeholder}` : param;
  });
  return path + params.join('&') + fragment;
};
