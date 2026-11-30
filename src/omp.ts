import { getAgentDir, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost } from "./host.js";

/**
 * OMP hands extension input listeners one key's raw bytes; its own decoder names the key in the
 * same canonical chord grammar the configuration uses, except for these two spellings.
 */
const ompKeyNames: Readonly<Record<string, string>> = { pageup: "pageUp", pagedown: "pageDown" };

function decodeKey(data: string) {
  const [event] = decodeInput(data);
  return event?.type === "key" ? event.key : undefined;
}

function matchesKey(data: string, key: string): boolean {
  const decoded = decodeKey(data);
  if (decoded === undefined || decoded.kind === "release") return false;
  const plus = key.lastIndexOf("+", key.length - 2);
  const base = key.slice(plus + 1);
  return decoded.id === key.slice(0, plus + 1) + (ompKeyNames[base] ?? base);
}

export default function ompHunk(omp: ExtensionAPI): void {
  const host = createHost({
    bridge: fileURLToPath(new URL("./pi-hunk-review.js", import.meta.url)),
    configPath: join(getAgentDir(), "pi-hunk.json"),
    matchesKey,
    isKeyRelease: (data) => decodeKey(data)?.kind === "release",
    sendUserMessage: (message, options) => omp.sendUserMessage(message, options),
  });
  omp.registerCommand("hunk", host.command);
  omp.on("session_start", (_event, ctx) => host.start(ctx));
  omp.on("session_switch", (_event, ctx) => host.start(ctx));
  omp.on("session_branch", (_event, ctx) => host.start(ctx));
  omp.on("session_tree", (_event, ctx) => host.start(ctx));
  // OMP emits this only when the session is disposed, i.e. the process is quitting. It restores
  // the terminal only after this handler settles, and exits through the native primitive without
  // an `exit` event, so the recovery notice is written once teardown is done.
  omp.on("session_shutdown", async () => {
    await host.stop(true);
    host.announceAbandoned();
  });
}
