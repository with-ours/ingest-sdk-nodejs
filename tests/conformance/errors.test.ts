// File generated from our OpenAPI spec by Stainless. See CONTRIBUTING.md for details.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import OursPrivacy, {
  APIError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
} from '@oursprivacy/server-sdk';

type ErrorCase = {
  respond: { status: number; headers: Record<string, string>; body: string };
  method: 'get';
  errorClass: new (...args: any[]) => APIError;
  status: number;
  body: unknown;
  rawBody: string;
  messageExcludes: string[];
};

const expectStatusError = async (want: ErrorCase) => {
  const server = createServer((_request, response) => {
    response.writeHead(want.respond.status, want.respond.headers).end(want.respond.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const client = new OursPrivacy({ baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 });
    const error: unknown = await client.request({ method: want.method, path: '/conformance' }).then(
      () => undefined,
      (reason) => reason,
    );

    expect(error).toBeInstanceOf(want.errorClass);
    if (!(error instanceof APIError)) return;
    expect(error.status).toBe(want.status);
    // A body that isn't JSON has no parsed value, and is kept in the message.
    expect(error.error).toEqual(want.body ?? undefined);
    if (want.body === null && !want.messageExcludes.length) {
      expect(error.message).toContain(want.rawBody);
    }
    for (const text of want.messageExcludes) {
      for (const output of [error.message, String(error), error.stack, inspect(error, { depth: null })]) {
        expect(output).not.toContain(text);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

it('GC-E5 an HTML 502 raises the server error and keeps its body', async () => {
  await expectStatusError({
    respond: {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
      body: '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><h1>502 Bad Gateway</h1></body>\r\n</html>\r\n',
    },
    method: 'get',
    errorClass: InternalServerError,
    status: 502,
    body: null,
    rawBody:
      '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><h1>502 Bad Gateway</h1></body>\r\n</html>\r\n',
    messageExcludes: [],
  });
});

it('GC-E5 an empty 500 raises the server error', async () => {
  await expectStatusError({
    respond: { status: 500, headers: {}, body: '' },
    method: 'get',
    errorClass: InternalServerError,
    status: 500,
    body: null,
    rawBody: '',
    messageExcludes: [],
  });
});

it('GC-E5 a plain text 401 raises the authentication error without printing its body', async () => {
  await expectStatusError({
    respond: {
      status: 401,
      headers: { 'Content-Type': 'text/plain' },
      body: 'Unauthorized: token=SENTINEL_SECRET_DO_NOT_LOG',
    },
    method: 'get',
    errorClass: AuthenticationError,
    status: 401,
    body: null,
    rawBody: 'Unauthorized: token=SENTINEL_SECRET_DO_NOT_LOG',
    messageExcludes: ['SENTINEL_SECRET_DO_NOT_LOG'],
  });
});

it('GC-E7 a JSON 400 raises the bad request error with its parsed and raw body', async () => {
  await expectStatusError({
    respond: {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
      body: '{"error":"Invalid event","details":"name is required"}',
    },
    method: 'get',
    errorClass: BadRequestError,
    status: 400,
    body: { error: 'Invalid event', details: 'name is required' },
    rawBody: '{"error":"Invalid event","details":"name is required"}',
    messageExcludes: [],
  });
});
