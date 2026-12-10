/**
 * Test seller on Arc testnet: one x402-gated route, paid in USDC (or another EIP-3009 token such as
 * EURC), settled by Circle's Facilitator Service or by the toolkit's own payment service.
 *
 * It is an ordinary x402 seller ("exact" scheme): it knows nothing about Azeth accounts. An Azeth
 * account pays it with a reserved payment slot.
 *
 * Run:  node dist/examples/arc-seller.js
 *
 * Environment:
 *   X402_SELLER_KEY     key of the seller (receives the payments; signs Circle's seller proof; pays the
 *                       settlement gas with the own payment service). Without it a throwaway key is
 *                       generated in memory and only its address is printed.
 *   X402_FACILITATOR    "circle" (default; USDC only) or "self" (the toolkit's own payment service).
 *   CIRCLE_API_KEY      optional; without it Circle's keyless trial is used.
 *   X402_PRICE          price in dollars, default "$0.01" (USDC).
 *   X402_ASSET          optional token address to charge instead of USDC (needs X402_FACILITATOR=self),
 *                       with X402_ASSET_NAME / X402_ASSET_VERSION (EIP-712 domain) and X402_ASSET_AMOUNT
 *                       (base units, default 10000).
 *   AZETH_CHAIN         default "arcTestnet".    PORT  default 4021.
 */
import { createServer } from 'node:http';
import { Hono } from 'hono';
import { createPublicClient, createWalletClient, http, type Account, type Chain, type PublicClient, type Transport, type WalletClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SUPPORTED_CHAINS, RPC_ENV_KEYS, resolveViemChain } from '@azeth/common';
import { paymentMiddlewareFromHTTPServer } from '@x402/hono';
import { createX402Stack, CAIP2_NETWORKS, type RoutesConfig, type X402ChainName } from '../stack.js';
import { CircleFacilitatorClient } from '../circle-facilitator.js';

const chainName = (process.env['AZETH_CHAIN'] ?? 'arcTestnet') as X402ChainName;
const network = CAIP2_NETWORKS[chainName];
const port = Number(process.env['PORT'] ?? 4021);
const useCircle = (process.env['X402_FACILITATOR'] ?? 'circle').toLowerCase() === 'circle';

const sellerKey = process.env['X402_SELLER_KEY'] as `0x${string}` | undefined;
const account = privateKeyToAccount(sellerKey ?? generatePrivateKey());
const chain = resolveViemChain(chainName);
const rpcUrl = process.env[RPC_ENV_KEYS[chainName]] ?? SUPPORTED_CHAINS[chainName].rpcDefault;
const publicClient = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient<Transport, Chain>;
const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) }) as WalletClient<Transport, Chain, Account>;

const asset = process.env['X402_ASSET'];
const price = asset
  ? {
      amount: process.env['X402_ASSET_AMOUNT'] ?? '10000',
      asset,
      extra: { name: process.env['X402_ASSET_NAME'] ?? 'EURC', version: process.env['X402_ASSET_VERSION'] ?? '2' },
    }
  : (process.env['X402_PRICE'] ?? '$0.01');

const routes: RoutesConfig = {
  'GET /paid/block': {
    accepts: { scheme: 'exact', price, network, payTo: account.address },
    description: 'Latest block of the chain, as seen by the seller',
    mimeType: 'application/json',
  },
};

const stack = createX402Stack(
  {
    chainName,
    network,
    payTo: account.address,
    walletClient,
    publicClient,
    agreementTerms: null,
    ...(useCircle
      ? {
          facilitatorClient: new CircleFacilitatorClient({
            apiKey: process.env['CIRCLE_API_KEY'],
            sellerAccount: account,
            onExchange: (e) => {
              if (e.purpose !== 'supported') console.log(`[circle] /${e.purpose} -> HTTP ${e.status} ${e.body}`);
            },
          }),
        }
      : {}),
  },
  routes,
);

const app = new Hono();
app.get('/', (c) => c.json({ seller: account.address, network, paid: ['GET /paid/block'], facilitator: useCircle ? 'circle' : 'self' }));
app.use('/paid/*', paymentMiddlewareFromHTTPServer(stack.httpServer));
app.get('/paid/block', async (c) => {
  const block = await publicClient.getBlock();
  return c.json({ network, block: block.number.toString(), timestamp: block.timestamp.toString() });
});

// Minimal node:http adapter for the Hono app (keeps the toolkit free of a server dependency).
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const proto = (req.headers['x-forwarded-proto'] as string | undefined) ?? 'http';
  const url = `${proto}://${req.headers['x-forwarded-host'] ?? req.headers.host}${req.url}`;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const response = await app.fetch(new Request(url, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: hasBody ? Buffer.concat(chunks) : undefined,
  }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => {
  console.log(`[seller] ${chainName} (${network}) seller ${account.address} on http://localhost:${port}`);
  console.log(`[seller] payment service: ${useCircle ? "Circle's Facilitator Service" : 'own (seller key pays the gas)'}; price: ${JSON.stringify(price)}`);
  if (!sellerKey) console.log('[seller] throwaway seller key (kept in memory only); set X402_SELLER_KEY to keep the receipts');
});
