import openrouter from "./openrouter.mjs";
import cloudflare from "./cloudflare.mjs";
import browser from "./browser.mjs";
import liquid from "./liquid.mjs";

// Register a new provider by adding its module here. See docs/EXTENDING.md for
// the adapter interface.
export const providers = { [openrouter.id]: openrouter, [cloudflare.id]: cloudflare, [browser.id]: browser, [liquid.id]: liquid };
