import { CheckIntegrationResponseEnum, IEmailOptions, VerifyCredentialsStatusEnum } from '@novu/stateless';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SequenzyEmailProvider } from './sequenzy.provider';

const mockConfig = {
  apiKey: 'seq_live_test_key',
  from: 'default@example.com',
  senderName: 'Acme Support',
};

const mockNovuMessage: IEmailOptions = {
  from: 'hello@example.com',
  to: ['user@example.com'],
  html: '<div>Mail Content</div>',
  subject: 'Test subject',
};

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('should POST the mapped email payload to the Sequenzy transactional API', async () => {
  fetchMock.mockResolvedValue(jsonResponse(200, { success: true, emailSendId: 'send_123' }));
  const provider = new SequenzyEmailProvider(mockConfig);

  const result = await provider.sendMessage({
    ...mockNovuMessage,
    cc: ['cc@example.com'],
    bcc: ['bcc@example.com'],
    replyTo: 'reply@example.com',
    headers: { 'X-Entity-ID': 'ord_1' },
    attachments: [
      { file: Buffer.from('hello'), name: 'note.txt', mime: 'text/plain' },
      { file: Buffer.from('img'), name: 'logo.png', mime: 'image/png', cid: 'logo-cid' },
    ],
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.sequenzy.com/api/v1/transactional/send');
  expect(init.method).toBe('POST');
  expect(init.headers).toEqual({
    Authorization: 'Bearer seq_live_test_key',
    Accept: 'application/json',
    'Content-Type': 'application/json',
  });
  expect(init.signal).toBeInstanceOf(AbortSignal);

  expect(JSON.parse(init.body)).toEqual({
    from: 'Acme Support <hello@example.com>',
    to: ['user@example.com'],
    subject: 'Test subject',
    body: '<div>Mail Content</div>',
    cc: ['cc@example.com'],
    bcc: ['bcc@example.com'],
    replyTo: 'reply@example.com',
    headers: { 'X-Entity-ID': 'ord_1' },
    attachments: [
      {
        filename: 'note.txt',
        content: Buffer.from('hello').toString('base64'),
        contentType: 'text/plain',
      },
      {
        filename: 'logo.png',
        content: Buffer.from('img').toString('base64'),
        contentType: 'image/png',
        contentId: 'logo-cid',
      },
    ],
  });

  expect(result.id).toBe('send_123');
  expect(result.date).toBeDefined();
});

test('should fall back to configured from without double-wrapping formatted addresses', async () => {
  fetchMock.mockResolvedValue(jsonResponse(200, { success: true, emailSendId: 'send_456' }));
  const provider = new SequenzyEmailProvider({ apiKey: 'seq_live_key', from: 'default@example.com' });

  await provider.sendMessage({
    to: ['u@example.com'],
    subject: 'Plain from',
    html: '<p>Hello</p>',
  });

  expect(JSON.parse(fetchMock.mock.calls[0][1].body).from).toBe('default@example.com');

  const namedProvider = new SequenzyEmailProvider(mockConfig);
  await namedProvider.sendMessage({
    from: 'Already Named <custom@example.com>',
    to: ['u@example.com'],
    subject: 'Formatted from',
    html: '<p>Hello</p>',
  });

  expect(JSON.parse(fetchMock.mock.calls[1][1].body).from).toBe('Already Named <custom@example.com>');
});

test('should HTML-escape plain text wrapped in <pre> when html is absent', async () => {
  fetchMock.mockResolvedValue(jsonResponse(200, { success: true, emailSendId: 'send_text' }));
  const provider = new SequenzyEmailProvider(mockConfig);

  await provider.sendMessage({
    to: ['u@example.com'],
    subject: 'Text only',
    html: '',
    text: 'Hello <world> & "friends" \'today\'',
  });

  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(body.body).toBe('<pre>Hello &lt;world&gt; &amp; &quot;friends&quot; &#39;today&#39;</pre>');
});

test('should preserve bridge headers casing and apply bridge and _passthrough overrides', async () => {
  fetchMock.mockResolvedValue(jsonResponse(200, { success: true, emailSendId: 'send_bridge' }));
  const provider = new SequenzyEmailProvider(mockConfig);

  await provider.sendMessage(
    { ...mockNovuMessage, headers: { 'X-Trigger-Header': 'trigger' } },
    {
      reply_to: 'bridge@example.com',
      headers: { 'X-Entity-ID': 'ord_2', 'List-Unsubscribe': '<https://example.com/unsub>' },
      _passthrough: {
        body: { trackAs: 'welcome-email' },
        headers: { 'Idempotency-Key': 'idem_123' },
      },
    }
  );

  const [, init] = fetchMock.mock.calls[0];
  expect(init.headers['Idempotency-Key']).toBe('idem_123');
  expect(JSON.parse(init.body)).toMatchObject({
    replyTo: 'bridge@example.com',
    trackAs: 'welcome-email',
    headers: {
      'X-Trigger-Header': 'trigger',
      'X-Entity-ID': 'ord_2',
      'List-Unsubscribe': '<https://example.com/unsub>',
    },
  });
});

test('should throw the API error message when the send request fails', async () => {
  fetchMock.mockResolvedValue(jsonResponse(400, { success: false, error: 'Sending domain is not verified' }));
  const provider = new SequenzyEmailProvider(mockConfig);

  await expect(provider.sendMessage(mockNovuMessage)).rejects.toThrow('Sending domain is not verified');
});

test('should throw when the error response body is not JSON', async () => {
  fetchMock.mockResolvedValue({
    ok: false,
    status: 502,
    json: async () => {
      throw new Error('invalid json');
    },
  } as unknown as Response);
  const provider = new SequenzyEmailProvider(mockConfig);

  await expect(provider.sendMessage(mockNovuMessage)).rejects.toThrow('Sequenzy request failed with status 502');
});

test('should throw when response is 200 but success is not true or emailSendId is missing', async () => {
  const provider = new SequenzyEmailProvider(mockConfig);

  fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: false, error: 'Rejected by policy' }));
  await expect(provider.sendMessage(mockNovuMessage)).rejects.toThrow('Rejected by policy');

  fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
  await expect(provider.sendMessage(mockNovuMessage)).rejects.toThrow('emailSendId');
});

test('checkIntegration succeeds on an authenticated read and accepts send-only keys', async () => {
  const provider = new SequenzyEmailProvider(mockConfig);

  fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true, transactional: [] }));
  const okResult = await provider.checkIntegration(mockNovuMessage);
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.sequenzy.com/api/v1/transactional');
  expect(fetchMock.mock.calls[0][1].method).toBe('GET');
  expect(fetchMock.mock.calls[0][1].headers).toEqual({
    Authorization: 'Bearer seq_live_test_key',
    Accept: 'application/json',
  });
  expect(okResult).toEqual({
    success: true,
    message: 'Integrated successfully!',
    code: CheckIntegrationResponseEnum.SUCCESS,
  });

  fetchMock.mockResolvedValueOnce(
    jsonResponse(403, { success: false, error: 'API key is missing required scope: transactional:read' })
  );
  const sendOnlyResult = await provider.checkIntegration(mockNovuMessage);
  expect(sendOnlyResult.success).toBe(true);
  expect(sendOnlyResult.code).toBe(CheckIntegrationResponseEnum.SUCCESS);
});

test('checkIntegration reports bad credentials on 401 and failure on other 403/500/network errors', async () => {
  const provider = new SequenzyEmailProvider(mockConfig);

  fetchMock.mockResolvedValueOnce(jsonResponse(401, { success: false, error: 'Invalid API key' }));
  expect(await provider.checkIntegration(mockNovuMessage)).toEqual({
    success: false,
    message: 'Invalid API key',
    code: CheckIntegrationResponseEnum.BAD_CREDENTIALS,
  });

  fetchMock.mockResolvedValueOnce(jsonResponse(403, { success: false, error: 'Your account has been suspended' }));
  expect(await provider.checkIntegration(mockNovuMessage)).toEqual({
    success: false,
    message: 'Your account has been suspended',
    code: CheckIntegrationResponseEnum.FAILED,
  });

  fetchMock.mockRejectedValueOnce(new Error('network down'));
  expect(await provider.checkIntegration(mockNovuMessage)).toEqual({
    success: false,
    message: 'network down',
    code: CheckIntegrationResponseEnum.FAILED,
  });
});

test('verifyCredentials classifies valid, send-only, invalid, inconclusive, and unreachable answers', async () => {
  const provider = new SequenzyEmailProvider(mockConfig);

  fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true, transactional: [] }));
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.VALID);

  fetchMock.mockResolvedValueOnce(
    jsonResponse(403, { success: false, error: 'API key is missing required scope: transactional:read' })
  );
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.VALID);

  fetchMock.mockResolvedValueOnce(jsonResponse(401, { success: false, error: 'Invalid API key' }));
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.INVALID);

  fetchMock.mockResolvedValueOnce(jsonResponse(403, { success: false, error: 'Your account has been suspended' }));
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.INCONCLUSIVE);

  fetchMock.mockResolvedValueOnce(jsonResponse(503, { success: false, error: 'Service unavailable' }));
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.UNREACHABLE);

  fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
  expect((await provider.verifyCredentials()).status).toBe(VerifyCredentialsStatusEnum.UNREACHABLE);
});
