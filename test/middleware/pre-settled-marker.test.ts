import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { PRE_SETTLED_EXTENSION_KEY } from '@azeth/common';
import { preSettledPaymentMiddleware, type ProviderEnv } from '../../src/middleware/pre-settled.js';

// C2: routes behind preSettledPaymentMiddleware advertise that they accept the X-Payment-Tx proof.
// No X-Payment-Tx header is sent, so the middleware never makes an RPC call here.
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const decode = (h: string | null) => JSON.parse(Buffer.from(h!, 'base64').toString('utf8'));

function app(downstream: (c: { req: unknown }) => Response) {
  const a = new Hono<ProviderEnv>();
  a.use('/r', preSettledPaymentMiddleware({ payTo: `0x${'22'.repeat(20)}`, usdcAddress: `0x${'33'.repeat(20)}`, priceAtomicAmount: 1n }));
  a.get('/r', (c) => downstream(c));
  return a;
}

describe('preSettledPaymentMiddleware advertises the azeth-pre-settled marker (C2)', () => {
  it('adds the marker to a downstream 402 and keeps its other extensions and body', async () => {
    const required = { x402Version: 2, accepts: [{ scheme: 'exact' }], extensions: { 'sign-in-with-x': { a: 1 } } };
    const res = await app(() => new Response('{"error":"pay"}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(required) } })).request('/r');
    expect(res.status).toBe(402);
    const got = decode(res.headers.get('PAYMENT-REQUIRED'));
    expect(got.extensions).toEqual({ 'sign-in-with-x': { a: 1 }, [PRE_SETTLED_EXTENSION_KEY]: { version: 1 } });
    expect(got.accepts).toEqual(required.accepts);
    expect(await res.text()).toBe('{"error":"pay"}');
  });

  it('leaves non-402 responses and unreadable headers untouched', async () => {
    const ok = await app(() => new Response('ok', { status: 200 })).request('/r');
    expect(ok.headers.get('PAYMENT-REQUIRED')).toBeNull();
    const odd = await app(() => new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': 'not-base64-json' } })).request('/r');
    expect(odd.headers.get('PAYMENT-REQUIRED')).toBe('not-base64-json');
  });
});
