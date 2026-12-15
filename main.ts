// Entrypoint for the Dec 15 crowd-following paper bot.
// The kit shim speaks the replay protocol; strategy.ts makes decisions.
import { runBot } from "./vendor/makefun-bot.ts";
import { createBot } from "./strategy.ts";

await runBot(createBot());
