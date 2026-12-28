# pump.fun live

A small Node.js service that streams pump.fun launches, trades, and migrations into a live browser dashboard.

## Run

```bash
npm install
npm run dev
```

Then open `http://localhost:3000`.

The event pipeline depends on the `PumpFunSource` interface, so PumpPortal can later be replaced with a direct Solana RPC source without changing the server or frontend.
