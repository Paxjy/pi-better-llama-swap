// Pi/tmux process helpers for the disposable cache-lifecycle test.

import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export function createPiHarness({ repo, agentDir, session }) {
  const tmux = (args) => execFileSync("tmux", args, { encoding: "utf8" });
  const visible = () => tmux(["capture-pane", "-p", "-t", session]);
  const history = () => tmux(["capture-pane", "-p", "-S", "-100", "-t", session]);
  const flatHistory = () => history().replace(/\s+/g, " ");
  const flatVisible = () => visible().replace(/\s+/g, " ");
  const send = (...keys) => tmux(["send-keys", "-t", session, ...keys]);
  let piRunning = false;

  async function waitFor(check, label, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await check()) return;
      } catch {
        // The process may not be ready yet; retry until the deadline.
      }
      await sleep(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async function waitPane(text, timeoutMs = 20_000) {
    await waitFor(() => flatHistory().includes(text), `pane text: ${text}`, timeoutMs);
  }

  async function waitVisible(text, timeoutMs = 20_000) {
    await waitFor(() => flatVisible().includes(text), `visible text: ${text}`, timeoutMs);
  }

  async function chooseOption(label) {
    await waitVisible(label);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const selected = visible().split("\n").some(
        (line) => line.includes("→") && line.includes(label),
      );
      if (selected) {
        send("Enter");
        return;
      }
      send("Down");
      await sleep(100);
    }
    throw new Error(`Could not select ${label}; pane:\n${visible()}`);
  }

  function startPi() {
    const command = `PI_CODING_AGENT_DIR="${agentDir}" pi --agent-dir "${agentDir}" --no-session --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp --no-extensions -e "${repo}" --verbose; exec bash`;
    tmux(["new-session", "-d", "-s", session, "-c", repo, command]);
    piRunning = true;
  }

  function stopPi() {
    if (!piRunning) return;
    try {
      tmux(["kill-session", "-t", session]);
    } catch {
      // The session may already have exited.
    }
    piRunning = false;
  }

  return {
    waitFor,
    waitPane,
    waitVisible,
    chooseOption,
    startPi,
    stopPi,
    visible,
    history,
    flatVisible,
    flatHistory,
    send,
  };
}
