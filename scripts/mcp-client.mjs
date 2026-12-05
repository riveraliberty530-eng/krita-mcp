// Dependency-free stdio client used for live integration tests and diagnostics.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function createMcpClient({ node = process.execPath, server = fileURLToPath(new URL("./server.mjs", import.meta.url)), timeoutMs = 55000 } = {}) {
  const child = spawn(node, [server], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const pending = new Map();
  let nextId = 1, closed = false, errorText = "";
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  function rejectAll(error) {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  }
  child.stderr.on("data", chunk => { errorText = (errorText + String(chunk)).slice(-2000); });
  child.on("error", error => { closed = true; rejectAll(error); });
  child.on("exit", code => { closed = true; rejectAll(new Error(`MCP server exited (${code}). ${errorText}`)); });
  lines.on("line", line => {
    let message;
    try { message = JSON.parse(line); }
    catch { rejectAll(new Error("MCP server returned invalid JSON.")); return; }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id); clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  function request(method, params = {}) {
    if (closed) return Promise.reject(new Error("MCP client is closed."));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("MCP request timed out; outcome may be unknown. Do not retry mutations automatically.")); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", error => {
        if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    });
  }
  const initialized = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "krita-mcp", version: "0.4.0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    initialized, request,
    listTools: () => request("tools/list"),
    call: (name, args = {}) => request("tools/call", { name, arguments: args }),
    async close() {
      if (closed) return;
      child.stdin.end();
      await new Promise(resolve => { const timer = setTimeout(() => { child.kill(); resolve(); }, 2000); child.once("exit", () => { clearTimeout(timer); resolve(); }); });
      lines.close();
    },
  };
}
