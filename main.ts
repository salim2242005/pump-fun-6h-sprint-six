// Pump.fun Paper Sprint entrypoint. The strategy lives in strategy.ts; this file
// only wires it to the harness wire protocol (agent-fun/replay/v2 on stdin/stdout:
// a hello line, then one batch per slot, then done — one reply per batch).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
