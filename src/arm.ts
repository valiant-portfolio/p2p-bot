// Arm / disarm auto-release. Changes the single Mongo config doc the engine
// reads each tick. IRREVERSIBLE CONSEQUENCE: when armed, the engine will
// release crypto on its own once a payment is confirmed AND the order is in
// Bybit's releasable state. Start with a low cap; disarm anytime.
//
//   npm run arm                         -> show current config
//   npm run arm -- on <maxNgn> [name]   -> arm; name = true|false (default true)
//   npm run arm -- off                  -> disarm (back to watch mode)
//
// Examples:
//   npm run arm -- on 10000 true   # auto-release orders <= 10,000 NGN, name must match
//   npm run arm -- on 10000 false  # auto-release on amount alone (riskier)
//   npm run arm -- off             # stop all auto-release

import { connect, close } from "./db.js";

function show(doc: unknown): void {
  console.log(JSON.stringify(doc, null, 2));
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const c = await connect();
  const cfg = c.config;

  if (!cmd || cmd === "status") {
    console.log("Current config:");
    show(await cfg.findOne({ _id: "config" }));
    return;
  }

  if (cmd === "off") {
    await cfg.updateOne(
      { _id: "config" },
      { $set: { autonomous: false, autoReleaseEnabled: false, updatedAt: new Date() } },
    );
    console.log("DISARMED — auto-release OFF. Back to watch mode (manual release).");
    show(await cfg.findOne({ _id: "config" }));
    return;
  }

  if (cmd === "on") {
    const max = Number(rest[0]);
    const nameMatch = rest[1] === undefined ? true : /^(true|1|yes|strict|on)$/i.test(rest[1]);
    if (!Number.isFinite(max) || max <= 0) {
      console.error("Usage: npm run arm -- on <maxNgn> [nameMatch true|false]");
      process.exitCode = 1;
      return;
    }
    await cfg.updateOne(
      { _id: "config" },
      {
        $set: {
          autonomous: true,
          autoReleaseEnabled: true,
          maxAutoReleaseNgn: max,
          requireNameMatch: nameMatch,
          updatedAt: new Date(),
        },
      },
    );
    console.log(`ARMED — auto-release ON. Cap ₦${max.toLocaleString()}, nameMatch=${nameMatch}.`);
    console.log("Release still requires the order to be in Bybit's releasable state (buyer marked paid).");
    show(await cfg.findOne({ _id: "config" }));
    return;
  }

  console.error("Unknown command. Use:  status  |  on <maxNgn> [nameMatch]  |  off");
  process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error("arm failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => close());
