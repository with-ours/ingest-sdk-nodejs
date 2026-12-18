import {
  redactHeaders,
  redactSensitiveFields,
  redactText,
  redactURL,
} from '@oursprivacy/server-sdk/internal/utils/redact';

const field = 'token';
const secret = 'SENTINEL_SECRET_DO_NOT_LOG';

describe('redactText', () => {
  for (const [text, expected] of [
    [`Unauthorized: ${field}=${secret}`, `Unauthorized: ${field}=***`],
    [`a=1&${field}=${secret}&b=2`, `a=1&${field}=***&b=2`],
    [`Headers: ${field}: ${secret} rejected`, `Headers: ${field}: *** rejected`],
    [`- ${field}: ${secret}`, `- ${field}: ***`],
    [`{ ${field}: ${secret} }`, `{ ${field}: *** }`],
    [`{"${field}": "${secret} unterminated`, `{"${field}": "***"`],
    [`'${field}': 'two ${secret}', 'b': 1`, `'${field}': '***', 'b': 1`],
    [`${field}="two \\" ${secret}" kept`, `${field}="***" kept`],
    [`\\"${field}\\":\\"two ${secret}\\",\\"b\\":1`, `\\"${field}\\":\\"***\\",\\"b\\":1`],
    [`"${field}"=>"${secret}"`, `"${field}"=>"***"`],
    [`x\\n${field}=${secret}`, `x\\n${field}=***`],
    [`x?a=1\\u0026${field}=${secret}`, `x?a=1\\u0026${field}=***`],
    [`x?a=1\\u005cu0026${field}=${secret}`, `x?a=1\\u005cu0026${field}=***`],
    [`ok\n  ${field}: two ${secret}\nkept`, `ok\n  ${field}: ***\nkept`],
    [`sent Authorization: Bearer ${secret}\r\nkept`, 'sent Authorization: ***\r\nkept'],
    [`sent Cookie: a=b; c=${secret}`, 'sent Cookie: ***'],
    [`X-Api-Key: ${secret}`, 'X-Api-Key: ***'],
    [`bad ${field}: Bearer ${secret} kept`, `bad ${field}: *** kept`],
    [`bad ${field} \t=>\t BASIC \t${secret} kept`, `bad ${field} \t=>\t *** kept`],
    [`bad user[${field}] == ${secret} kept`, `bad user[${field}] == *** kept`],
    [`${field}=password=${secret}`, `${field}=***`],
    [`bad ${field}: password = ${secret}`, `bad ${field}: *** = ***`],
    [`bad ${field}: {a ${secret}} kept`, `bad ${field}: *** kept`],
    [`{"error":"bad ${field}=${secret}","b":"<i>"}`, `{"error":"bad ${field}=***","b":"<i>"}`],
    [`{"error":"a\\n${field}: two ${secret}\\n<b>"}`, `{"error":"a\\n${field}: ***\\n<b>"}`],
    [`{"error":"{\\"${field}\\":\\"${secret}\\"}"}`, `{"error":"{\\"${field}\\":\\"***\\"}"}`],
    [`"bad ${field}=${secret}"`, `"bad ${field}=***"`],
    // Escapes in a field name are read, and the rest of the body is kept as it was sent.
    [
      `{"\\u0070assword":"${secret}", "id": 12345678901234567890}`,
      `{"\\u0070assword":"***", "id": 12345678901234567890}`,
    ],
    [`{"a": [{"${field}" : ["${secret}", {"b": "}"}]}, 1e3]}`, `{"a": [{"${field}" : "***"}, 1e3]}`],
  ] as const) {
    test(`redacts ${JSON.stringify(text)}`, () => {
      expect(redactText(text)).toBe(expected);
    });
  }

  for (const text of [
    '',
    'not json',
    `Invalid ${field}`,
    `The ${field} has expired. Create another one: see the docs.`,
    `x_${field}=kept other-${field}: kept ${field}s=kept`,
    `${field}=&a=1`,
    `{"error":"missing ${field}:","b":"kept"}`,
    '{"event": "x", "id": 12345678901234567890}',
    '<html>\r\n<h1>502: Bad Gateway</h1>\r\n</html>',
  ]) {
    test(`keeps ${JSON.stringify(text)}`, () => {
      expect(redactText(text)).toBe(text);
    });
  }

  test('takes only the next word of a sentence for a value', () => {
    expect(redactText(`Invalid ${field}: the key was revoked`)).toBe(`Invalid ${field}: *** key was revoked`);
  });

  // A body may echo text that repeats a name, so the time must stay linear in its size.
  for (const repeated of [
    `${field}:[`,
    `${field}=`,
    `${field}: `,
    'cookie:a ',
    `${field}: [a `,
    `"${field}":[`,
    `${field}:'"`,
    `${field}:\\`,
    '\\"',
    '"" ',
    '\\u005c',
    `${field}\t`,
    `${field}[]`,
    `${field}:: bearer\t`,
    `"${field}`,
  ]) {
    test(`reads repeated ${JSON.stringify(repeated)} in linear time`, () => {
      const text = repeated.repeat(1 << 17) + ']'.repeat(1 << 17);
      for (const body of [text, JSON.stringify({ message: text }), `{"message":"${text}"}`]) {
        const start = performance.now();
        const redacted = redactText(body);
        expect(performance.now() - start).toBeLessThan(2_000);
        expect(redacted.length).toBeLessThanOrEqual(2 * body.length);
      }
    });
  }

  test('reads values quoted at different depths in linear time', () => {
    let text = '';
    for (let depth = 1; text.length < 1 << 22; depth++) text += `${field}:${'\\'.repeat(depth)}"`;
    const start = performance.now();
    expect(redactText(text).length).toBeLessThan(text.length);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  // Text in a JSON string may be JSON too. Each level can double the escapes, so the depth has a limit,
  // past which a string that holds JSON is replaced.
  for (const [before, after] of [
    ['"', '"'],
    ['{"a":"', '"}'],
    // Not JSON until the bare value is replaced.
    [`{"${field}":x,"a":"`, '"}'],
  ] as const) {
    test(`limits the JSON read inside strings of ${before}${after}`, () => {
      let body = `${field}=${secret} "`;
      for (let level = 1; level <= 100; level++) {
        body = before + body.replace(/["\\]/g, (char) => (char === '"' ? '\\u0022' : '\\u005c')) + after;
        const redacted = redactText(body);
        expect(redacted).not.toContain(secret);
        expect(redacted).toContain('***');
        expect(redacted.length).toBeLessThan(10 * body.length);
      }
    });
  }
});

describe('redactSensitiveFields', () => {
  test('redacts a copy at any depth and keeps the rest', () => {
    const date = new Date(0);
    const body = {
      event: 'still_visible',
      [field]: secret,
      nested: [{ [field]: [secret, { a: secret }] }, `${field}=${secret}`, 1, null],
      date,
    };
    const original = structuredClone(body);
    expect(redactSensitiveFields(body)).toEqual({
      event: 'still_visible',
      [field]: '***',
      nested: [{ [field]: '***' }, `${field}=***`, 1, null],
      date,
    });
    expect(body).toEqual(original);
  });

  test('reads an object that repeats or holds itself once', () => {
    let reads = 0;
    let body: object = {
      get event() {
        reads++;
        return 'still_visible';
      },
      [field]: secret,
    };
    for (let level = 0; level < 10; level++) body = { a: body, b: [body] };
    const redacted = JSON.stringify(redactSensitiveFields(body));
    expect(reads).toBe(1);
    expect(redacted).toContain('still_visible');
    expect(redacted).not.toContain(secret);

    const parent: Record<string, unknown> = { event: 'still_visible' };
    parent['children'] = [{ parent }, { parent }];
    expect(redactSensitiveFields(parent)).toEqual({
      event: 'still_visible',
      children: [{ parent: '***' }, { parent: '***' }],
    });
  });

  test('replaces values nested too deep to copy', () => {
    const body = JSON.parse(`${'[{"a":'.repeat(50_000)}{"${field}":"${secret}"}${'}]'.repeat(50_000)}`);
    const redacted = JSON.stringify(redactSensitiveFields(body));
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('***');
  });
});

test('redactHeaders redacts sensitive headers and pairs in the others', () => {
  const headers = new Headers({
    Authorization: `Bearer ${secret}`,
    'Set-Cookie': `session=${secret}`,
    Location: `/x?${field}=${secret}&a=1`,
    'Content-Type': 'text/plain',
  });
  expect(redactHeaders(headers)).toEqual({
    authorization: '***',
    'set-cookie': '***',
    location: `/x?${field}=***&a=1`,
    'content-type': 'text/plain',
  });
  expect(headers.get('authorization')).toBe(`Bearer ${secret}`);
});

describe('redactURL', () => {
  for (const [query, expected] of [
    [`a=1&${field}=${secret}&b=%20`, `a=1&${field}=***&b=%20`],
    [`user%5B${field}%5D=${secret}`, `user%5B${field}%5D=***`],
    [`next=%2Fx%3F${field}%3D${secret}`, 'next=***'],
    [`${field}=${secret}#${field}`, `${field}=***#${field}`],
    [`${field}=%${secret}`, `${field}=***`],
    [`${field}=&a`, `${field}=&a`],
    ['', ''],
  ] as const) {
    test(`redacts ?${query}`, () => {
      expect(redactURL(`https://example.test/x?${query}`)).toBe(`https://example.test/x?${expected}`);
    });
  }

  test('keeps a URL without a query', () => {
    for (const url of ['', '/x', `https://example.test/${field}=a#?${field}=b`])
      expect(redactURL(url)).toBe(url);
  });
});
