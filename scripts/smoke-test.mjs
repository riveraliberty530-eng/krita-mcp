import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./launch-server.ps1", import.meta.url));
const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, KRITA_MCP_IMAGE: "inline" },
});
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
const pending = new Map();

child.on("exit", (code) => {
  if (code === 0) return;
  for (const waiter of pending.values()) waiter.reject(new Error(`MCP server exited with code ${code}.`));
  pending.clear();
});

lines.on("line", (line) => {
  const message = JSON.parse(line);
  const waiter = pending.get(message.id);
  if (waiter) {
    pending.delete(message.id);
    waiter.resolve(message);
  }
});

function request(id, method, params = {}) {
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "krita-mcp-smoke-test", version: "1" },
  });
  const listed = await request(2, "tools/list", {});
  const status = await request(3, "tools/call", { name: "status", arguments: {} });
  if (initialized.result?.serverInfo?.name !== "krita-mcp") throw new Error("MCP initialize failed.");
  if ((listed.result?.tools?.length ?? 0) < 10) throw new Error("MCP tool listing is incomplete.");
  const bridgeReady = status.result?.isError !== true;
  const detail = status.result?.content?.find((item) => item.type === "text")?.text;
  let imageCount = 0;
  if (bridgeReady) {
    const captured = await request(4, "tools/call", { name: "capture", arguments: {} });
    imageCount = captured.result?.content?.filter((item) => item.type === "image").length ?? 0;
    if (captured.result?.isError || imageCount < 1) throw new Error("Krita capture did not return an image.");
  }
  process.stdout.write(JSON.stringify({ ok: true, bridgeReady, imageCount, toolCount: listed.result.tools.length, status: detail }) + "\n");
} finally {
  child.stdin.end();
}
