// Entrypoint: wire the breadth-recovery strategy into the replay shim.
import { runBot } from "./vendor/makefun-bot.ts";
import { createBot, DEFAULT_KNOBS } from "./strategy.ts";

await runBot(createBot(DEFAULT_KNOBS));
