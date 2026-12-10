# @azeth/provider

x402 middleware for sellers, built on the `@x402/*` packages and Hono. It gates your endpoints behind x402 payments with a self-hosted payment service, and it announces that the endpoint accepts on-chain payment proofs from Azeth accounts.

Azeth gives an AI agent an account whose spending limits are enforced by the contract, and tells it which sellers to trust using only evidence anyone can check, never a score that can be bought. This package is the seller's side.

Version 0.3 is a breaking release for the v2.0 contracts and runs on testnets only. Read [Status of version 0.3.1](#status-of-version-031) and [The guarantee and its riders](#the-guarantee-and-its-riders).

## Installation

```bash
npm install @azeth/provider@0.3.1 hono
# or
pnpm add @azeth/provider@0.3.1 hono
```

## Quick Start

```typescript
import { Hono } from 'hono';
import {
  createX402StackFromEnv,
  paymentMiddlewareFromHTTPServer,
  preSettledPaymentMiddleware,
  CAIP2_NETWORKS,
  type RoutesConfig,
} from '@azeth/provider';
import { TOKENS } from '@azeth/common';

const payTo = process.env.X402_PAY_TO as `0x${string}`;

const routes: RoutesConfig = {
  'GET /api/data': {
    accepts: { scheme: 'exact', price: '$0.01', network: CAIP2_NETWORKS.baseSepolia, payTo },
    description: 'Example data',
    mimeType: 'application/json',
  },
};

// Reads X402_FACILITATOR_KEY, AZETH_CHAIN and the RPC URL from the environment.
// Returns null when no key or no recipient is configured.
const stack = await createX402StackFromEnv(routes, { payTo });
if (!stack) throw new Error('x402 stack is not configured');

const app = new Hono();

// 1. Accept payments that an Azeth account made on-chain through the payment module.
//    This middleware also marks every 402 response with the "azeth-pre-settled" extension.
app.use('/api/data', preSettledPaymentMiddleware({
  payTo,
  usdcAddress: TOKENS.baseSepolia.USDC,
  priceAtomicAmount: 10_000n, // 0.01 USDC
  chainName: 'baseSepolia',
  recordPayment: (resource, payer) => stack.storage.recordPayment(resource, payer),
}));

// 2. Standard x402 middleware. Skipped when step 1 verified a payment.
app.use('/api/data', async (c, next) => {
  if ((c as unknown as Record<string, unknown>)['preSettledVerified']) return next();
  return paymentMiddlewareFromHTTPServer(stack.httpServer)(c, next);
});

app.get('/api/data', (c) => c.json({ answer: 42 }));
```

## How buyers pay

- **Plain-key buyers** pay with x402's standard "exact" scheme (a signed ERC-3009 transfer authorisation). The self-hosted payment service verifies and settles it.
- **Azeth accounts, toolkit path.** When the 402 response carries the `azeth-pre-settled` extension, an Azeth account pays with an operation through the payment module and sends the transaction hash in the `X-Payment-Tx` header. `preSettledPaymentMiddleware` checks the receipt for a matching USDC transfer (recipient, amount, token) and accepts each transaction once.
- **Azeth accounts, slot path.** Without that extension an Azeth account pays the "exact" requirement with a reserved payment slot: a normal payment payload whose signature is a 257-byte contract-wallet signature. The payment service in this package (the x402 reference code) accepts it. An Azeth account confirms no other transfer authorisation.
- **Returning buyers** can be granted access by wallet sign-in (SIWx) when they have paid before or hold an active on-chain payment agreement with you.

Mount `preSettledPaymentMiddleware` in front of the x402 middleware on every paid route if you want Azeth accounts to use the toolkit path.

## Features

- **x402 middleware with a self-hosted payment service.** No external payment service is needed for verification and settlement.
- **On-chain payment proofs from Azeth accounts** (`preSettledPaymentMiddleware`).
- **Payment agreements.** The 402 response can advertise terms for a recurring on-chain agreement; `AgreementKeeper` executes due agreements.
- **SIWx sessions.** `AzethSIWxStorage` grants access to wallets that have paid or hold an active agreement. Agreement checks are cached for 60 seconds, so a cancelled agreement can grant access for up to 60 seconds.
- **Access-grant header** (`accessGrantHeaderMiddleware`): tells the buyer whether access came from a session or an agreement.

Supported chains: Base Sepolia, Ethereum Sepolia and Arc testnet. On Arc testnet a dollar price is charged in the chain's USDC (`0x3600000000000000000000000000000000000000`).

**Circle's Facilitator Service as the payment service.** `CircleFacilitatorClient` lets Circle's hosted x402 service verify and settle the payments (USDC on Arc, Base and Polygon PoS; the seller pays no gas). Pass it as `facilitatorClient` to `createX402Stack`, or set `X402_FACILITATOR=circle` for `createX402StackFromEnv`. With `CIRCLE_API_KEY` that key authenticates; without it Circle's keyless trial is used: every request carries a seller proof signed by the key that controls `payTo`, so `payTo` must be that key's own address. Payment sessions (SIWx) are recorded only by the self-hosted payment service. `src/examples/arc-seller.ts` is a runnable test seller for Arc testnet.

This package writes no ratings. Buyers rate a seller explicitly from their own account. A rating refers to an agent in the ERC-8004 identity registry, so register the account that receives your payments (an Azeth account can be registered when it is created).

## API

### Stack setup

| Export | Description |
|---|---|
| `createX402Stack(config, routes)` | Create the payment service, resource server, HTTP server and SIWx storage from explicit clients |
| `createX402StackFromEnv(routes, overrides?)` | The same from environment variables. Returns `null` when no key or recipient is configured. Without `payTo` it uses `X402_PAY_TO`, else the first Azeth account of `AZETH_PRIVATE_KEY` |
| `LocalFacilitatorClient` | In-process client for the self-hosted payment service |
| `CAIP2_NETWORKS` | CAIP-2 network ids of the supported chains |
| `declareSIWxExtension`, `paymentMiddlewareFromHTTPServer` | Re-exports from `@x402/extensions` and `@x402/hono` |

### Payment agreements

| Export | Description |
|---|---|
| `createPaymentAgreementExtension(terms)` / `PAYMENT_AGREEMENT_KEY` | x402 extension that advertises agreement terms |
| `AzethSIWxStorage` | Agreement-aware SIWx session storage |
| `AgreementKeeper` | Periodic execution of due agreements |
| `findActiveAgreementForPayee()` / `clearAgreementCache()` / `setAgreementCacheTtl()` | Cached agreement lookup |

### Middleware

Validate a request before the payment middleware runs: the example pricing routes (`@azeth/provider/examples`) answer an unknown coin id with 404 and no payment requirement, so a buyer never pays for a request that can only fail. Do the same in your own routes: register the validation middleware before the x402 middleware.


| Export | Description |
|---|---|
| `preSettledPaymentMiddleware(config)` | Accept on-chain payment proofs (`X-Payment-Tx`) and mark 402 responses |
| `accessGrantHeaderMiddleware(storage)` / `ACCESS_GRANT_HEADER` | `X-Access-Grant` response header |

### Environment variables read by `createX402StackFromEnv`

| Variable | Description |
|---|---|
| `X402_FACILITATOR_KEY` | Key that pays the gas for settlement (falls back to `AZETH_PRIVATE_KEY`, then `DEPLOYER_PRIVATE_KEY`) |
| `X402_PAY_TO` | Address that receives the payments |
| `AZETH_CHAIN` | `baseSepolia` (default) or `ethereumSepolia` |
| `AZETH_RPC_URL_BASE_SEPOLIA`, `AZETH_RPC_URL_ETH_SEPOLIA` | RPC endpoint per chain |
| `X402_AGREEMENT_MIN_AMOUNT` | Minimum agreement amount per interval in USDC base units (default `10000`) |

Use a separate key for settlement. It should not be the key that owns your Azeth account.

## Status of version 0.3.1

- **Breaking release since 0.3.0.** The 0.3 line is built for the v2.0 contract generation, deployed on 2026-12-05, and uses only that deployment. The previous generation (v1.3) stays on Base Sepolia and Ethereum Sepolia and is no longer used by the tools. Its spending caps can be bypassed; nobody should fund a v1.3 account.
- **Testnets only.** v2.0 is deployed on Base Sepolia (chain id 84532), Ethereum Sepolia (11155111) and Arc testnet (5042002), at identical addresses. No mainnet deployment exists. The chain names `base` and `ethereum` are accepted by the code but have no contract addresses.
- **Internally reviewed; no external audit.**
- **The contract source is not public yet. It is published after an external audit.** What anyone can check today: the addresses, the bytecode, every transaction and event, and the behaviour (the deployed contract refuses a payment above the cap).
- **Run on public testnets.** Account creation (also without gas through the hosted relay), payments to ordinary x402 sellers and to toolkit sellers, transfers through a hosted bundler, limits refused and co-signed, limit changes with the guardian's veto, payment agreements, ratings with seller responses, guardian evacuation, messaging. Test runs with test funds, December 2026.
- **Administration.** Protocol administration (registering price feeds, the optional protocol fee and its recipient) is held by a single key, without a multisig or a delay. It cannot transfer funds out of accounts. It can switch on a protocol fee of up to 5 %, which is then added on top of payments made through the payment module (including ones already signed) and goes to a recipient it chooses; register, replace or remove price feeds and set price bands and the allowed price age (a wrong setting would make limits too loose or too tight for the affected token, or stop payments in it); and allow a token for all accounts at once, past each account's own token list (the dollar limits still apply). The protocol fee is 0 today.
- Azeth never holds an account's keys or funds. There is no Azeth token.

### Contract addresses (v2.0, the same on all three testnets)

| Contract | Address |
|---|---|
| Factory | `0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2` |
| Guardian (limits) | `0x2500eeDCb62768448B6A3a6421b83DD265B388B0` |
| Payment module | `0xd8D05F86495F39214A227934a3bB11D81e952889` |
| Identity module | `0xB8a394D49FC9688fe3B235EBa107c485721D0Ba2` |
| Ratings | `0xcACbe8cDea7bc1D98379afBB69f219804865e82E` |
| Price oracle | `0x8E906148AD21aC926B2DdeD6e9451a5F5b64a182` |
| Account implementation | `0x8574E85a5aBE56f87fC11EE0C07e59d494d2a8ef` |
| Fixed 1-dollar price feed (Arc testnet only) | `0x127f7C989143bE997B1695768d4aBA620A4e2B07` |

| Chain | Chain id | First block of the deployment |
|---|---|---|
| Base Sepolia | 84532 | 67901868 |
| Ethereum Sepolia | 11155111 | 12278020 |
| Arc testnet | 5042002 | 75794505 |

On Arc testnet the price oracle uses a fixed 1-dollar feed for USDC, not a market feed.

## The guarantee and its riders

"An Azeth account pays ordinary x402 sellers, and even someone who has stolen the agent's key cannot move more than the per-payment cap in one payment or more than the daily limit in any 24 hours, on each chain, counting every payment, prepaid slot and transfer. Gas fees have their own budget per 24 hours, set at one tenth of the daily limit when the limits are set."

The sentence is valid only together with all of these riders:

1. It holds only for an account that has been created on that chain, with a separate guardian key and a separate emergency address. An account whose guardian or emergency address is the owner key is unprotected; the tools label it so. If the guardian key is also the emergency address, the guardian key alone can take all funds.
2. The owner key can propose to loosen the limits; that takes 24 hours and the guardian must veto it within that time. If nobody vetoes, the loosening takes effect.
3. Reserved payment slots count against the daily limit from the moment they are reserved. After a batch expires, the room of its unused slots can be released; a used slot keeps counting at its full maximum, even if less was paid. Without a release, the whole batch counts until 24 hours after its expiry.
4. A thief can spend slots that are already reserved. With batches bound to a seller (the tools' default) only to that seller; those amounts were counted when reserved.
5. The account pays sellers that use x402's standard "exact" scheme with signed transfer authorisations, and the seller's payment service must accept contract-wallet signatures longer than 65 bytes (the x402 reference code does, and so does the hosted payment service behind the public x402 demo seller, in live payments on Base Sepolia). It cannot pay through x402's metered ("upto"), refundable ("auth-capture") or channel ("batch-settlement") schemes.
6. An operation that exceeds a limit is still included on-chain, fails, and pays its fee from the fee budget. The fee budget is fixed in native currency when the limits are set, so its dollar value moves with the native price until the limits are next changed. It is zero until a fresh native price exists (anyone can then set it once), and a tightening never raises it, so after a tightening it can stay at a tenth of the earlier, higher limit or lower.
7. An approval given to a spender the guardian has whitelisted counts when it is granted, not when it is used, so an older approval can be drawn on top of a full daily limit.
8. These accounts cannot use protocols that rely on a wallet signature (Permit2, order-book signatures, permit-based paymasters). Module set and signer are fixed for the life of an account (no key rotation).

## Documentation

Documentation: [azeth.ai/docs](https://azeth.ai/docs)

## License

MIT. This package contains no contract source.
