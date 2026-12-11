// Pump.fun 6h Paper Sprint entrypoint. The harness speaks agent-fun/replay/v2:
// a hello line, then one batch per slot, each answered with orders for that
// slot. All strategy logic lives in strategy.ts; this file only wires the
// vendored shim to it. Paper money only — no wallet, no network, no clock.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
