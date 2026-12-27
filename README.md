# P2P Engine — Highscore Tech

Bybit P2P × ALAT settlement engine. Watches our Bybit P2P orders, detects the
buyer's naira landing in our ALAT collection wallet, matches payment to order,
and (when armed) releases crypto from escrow. Runs on a VPS with MongoDB.

**Safety:** escrow release is **disarmed by default**. The engine runs in watch
mode — it confirms payments and says "ready to release" but does nothing until
you arm it in the DB (`config` doc: `autonomous`, `autoReleaseEnabled`,
`maxAutoReleaseNgn`). Releases are unique-per-order — never twice.

## Deploy (Ubuntu VPS)

```bash
ssh root@162.243.223.132
git clone https://github.com/valiant-portfolio/p2p-bot.git p2p-engine
cd p2p-engine
bash setup-vps.sh                 # Node 20 + MongoDB (localhost) + pm2
npm install && npm run build
cp .env.example .env              # paste the real values
npm run once                      # one test tick (watch mode, moves no money)
pm2 start dist/index.js --name p2p-engine && pm2 save && pm2 startup
```

## Config

All via `.env` (see `.env.example`). The Bybit key is IP-locked to the VPS.

## Layout

- `src/config.ts` — env loading
- `src/db.ts` — MongoDB collections + indexes (safety invariants)
- `src/bybit.ts` — Bybit P2P signed client
- `src/alat.ts` — ALATPay transaction-monitoring client
- `src/match.ts` — payment↔order matching rules
- `src/index.ts` — the poll → match → settle loop
