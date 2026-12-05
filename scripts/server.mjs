import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { toolDefinitions, validateArguments } from "./tool-definitions.mjs";
export { toolDefinitions, validateArguments } from "./tool-definitions.mjs";

export const SERVER_INFO = { name: "krita-mcp", version: "0.4.0" };
const PROTOCOL_VERSION = "2025-03-26";
const BRIDGE_URL = "http://127.0.0.1:43177";

export function stateDir() {
  if (process.env.KRITA_MCP_STATE) return process.env.KRITA_MCP_STATE;
  const base = process.env.LOCALAPPDATA || process.env.HOME || os.homedir();
  return path.join(base, "krita-mcp");
}

const tokenPath = path.join(stateDir(), "token.txt");

function imageMode() {
  return (process.env.KRITA_MCP_IMAGE ?? "path").toLowerCase();
}

function kritaCandidates() {
  const found = [];
  if (process.env.KRITA_PATH) found.push(process.env.KRITA_PATH);
  for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
    found.push(path.join(root, "Krita (x64)", "bin", "krita.exe"));
    found.push(path.join(root, "Krita", "bin", "krita.exe"));
  }
  if (process.platform === "win32") {
    try {
      const listed = execFileSync("where.exe", ["krita"], { encoding: "utf8", windowsHide: true });
      for (const line of listed.split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate.toLowerCase().endsWith("krita.exe")) found.push(candidate);
      }
    } catch { /* Krita is not on PATH. */ }
  }
  return found;
}

function writePreview(pngBase64) {
  const dir = path.join(stateDir(), "previews");
  fs.mkdirSync(dir, { recursive: true });
  const destination = path.join(dir, `${Date.now()}-${randomBytes(3).toString("hex")}.png`);
  fs.writeFileSync(destination, Buffer.from(pngBase64, "base64"));
  const names = fs.readdirSync(dir).filter(name => name.endsWith(".png")).sort();
  while (names.length > 30) fs.rmSync(path.join(dir, names.shift()), { force: true });
  return destination;
}

function presentForClient(result) {
  if (imageMode() !== "path" || !result?.content) return result;
  return { ...result, content: result.content.filter(item => item.type !== "image") };
}

const readOnly = new Set(toolDefinitions.filter(t => t.annotations.readOnlyHint).map(t => t.name));
const legacy = new Set(["status", "capture", "click", "drag", "press_key", "type_text", "trigger_action", "create_document", "add_paint_layer", "add_svg_layer", "save_as", "export_as"]);
const MAX_BODY = 4 * 1024 * 1024;

export function resultText(value, isError = false) {
  return { isError, content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

export async function bridgeRequest(route, body = {}) {
  let token;
  try { token = fs.readFileSync(tokenPath, "utf8").trim(); }
  catch { throw new Error("Krita bridge is not ready. Enable Krita MCP Bridge in Krita and restart Krita."); }
  if (!token) throw new Error("Krita bridge authentication is unavailable.");
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > MAX_BODY) throw new Error("Bridge request exceeds the 4 MiB limit.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(`${BRIDGE_URL}/${route}`, { method: "POST", headers: { "content-type": "application/json", "x-krita-mcp-token": token }, body: serialized, signal: controller.signal });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw new Error(data.error ?? `Krita bridge returned HTTP ${response.status}.`);
    return data;
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(readOnly.has(route) ? "Krita bridge read timed out. Check Krita responsiveness." : "Krita command timed out; outcome is unknown. Inspect Krita before doing anything else; do not automatically retry this command.");
    if (/fetch failed/i.test(String(error))) throw new Error("Krita bridge is unreachable. Krita may be closed, starting, or missing its enabled extension.");
    if (!legacy.has(route) && /Unknown bridge route|extension.*not defined/i.test(String(error))) throw new Error("This operation requires the updated Krita bridge. Restart Krita after installing the extension.");
    throw error;
  } finally { clearTimeout(timeout); }
}

function checkedPath(rawPath, allowedExtensions, mustExist = false) {
  if (!path.isAbsolute(rawPath)) throw new Error("An absolute local path is required.");
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) throw new Error("Use a local filesystem path, not a network share.");
  const destination = path.resolve(rawPath);
  if (allowedExtensions && !allowedExtensions.includes(path.extname(destination).toLowerCase())) throw new Error(`Supported extensions: ${allowedExtensions.join(", ")}.`);
  if (mustExist && (!fs.existsSync(destination) || !fs.statSync(destination).isFile())) throw new Error("The source file does not exist or is not a regular file.");
  return destination;
}

export async function callTool(name, rawArgs = {}) {
  const args = validateArguments(name, rawArgs);
  if (name === "launch") {
    const executable = kritaCandidates().find(candidate => candidate && fs.existsSync(candidate));
    if (!executable) throw new Error("Krita was not found. Set KRITA_PATH to krita.exe, or install Krita in Program Files.");
    await new Promise((resolve, reject) => {
      const child = spawn(executable, [], { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
    return resultText({ launched: true, executable });
  }
  if (["save_as", "export_as"].includes(name)) {
    args.path = checkedPath(args.path, name === "save_as" ? [".kra"] : [".png", ".jpg", ".jpeg", ".psd", ".tif", ".tiff", ".webp", ".ora"]);
    if (fs.existsSync(args.path) && args.overwrite !== true) throw new Error("Destination exists. Obtain user authorization before setting overwrite=true, or choose a new path.");
  }
  if (name === "export_layers") {
    if (!path.isAbsolute(args.folder) || args.folder.startsWith("\\\\") || args.folder.startsWith("//")) throw new Error("export_layers needs an absolute local folder.");
    args.folder = path.resolve(args.folder);
  }
  if (["open_document", "import_image"].includes(name)) args.path = checkedPath(args.path, undefined, true);
  const data = await bridgeRequest(name, args);
  if (["capture", "canvas_preview"].includes(name)) {
    const { png_base64, ...rest } = data;
    const summary = name === "capture" ? { ...(data.metadata ?? rest) } : { ...rest };
    if (png_base64) summary.image_path = writePreview(png_base64);
    const content = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
    if (png_base64) content.push({ type: "image", mimeType: "image/png", data: png_base64 });
    return { isError: false, content };
  }
  return resultText(data);
}

export async function handleRequest(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
  const { id, method, params } = message;
  if (id === undefined) return null;
  if (!((typeof id === "string" && id.length <= 128) || (typeof id === "number" && Number.isSafeInteger(id)))) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request ID." } };
  switch (method) {
    case "initialize": return { jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    case "ping": return { jsonrpc: "2.0", id, result: {} };
    case "tools/list": return { jsonrpc: "2.0", id, result: { tools: toolDefinitions } };
    case "tools/call":
      try { return { jsonrpc: "2.0", id, result: presentForClient(await callTool(params?.name, params?.arguments ?? {})) }; }
      catch (error) { return { jsonrpc: "2.0", id, result: resultText(error instanceof Error ? error.message : String(error), true) }; }
    case "resources/list": return { jsonrpc: "2.0", id, result: { resources: [] } };
    case "prompts/list": return { jsonrpc: "2.0", id, result: { prompts: [] } };
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

async function main() {
  if (process.argv.includes("--write-schemas")) {
    const destination = fileURLToPath(new URL("../krita-extension/krita_mcp_bridge/tool-schemas.json", import.meta.url));
    fs.writeFileSync(destination, JSON.stringify(toolDefinitions, null, 2));
    process.stdout.write(JSON.stringify({ written: destination, tools: toolDefinitions.length }) + "\n");
    return;
  }
  if (process.argv.includes("--self-test")) {
    validateArguments("paint_path", { commands: [{ op: "M", x: 0, y: 0 }, { op: "C", c1x: 1, c1y: 2, c2x: 3, c2y: 4, x: 5, y: 6 }] });
    for (const [name, args] of [["click", { x: NaN, y: 1 }], ["set_brush", { size: -1 }], ["set_layer", { layer: "x", opacity: 2 }], ["paint_stroke", { points: [{ x: 0, y: 0, pressure: 0.5 }, { x: 1, y: 1 }] }], ["batch", { commands: [{ tool: "save_as", arguments: { path: "C:\\x.kra" } }] }], ["status", { surprise: true }]]) {
      let rejected = false; try { validateArguments(name, args); } catch { rejected = true; }
      if (!rejected) throw new Error(`Self-test did not reject invalid ${name} input.`);
    }
    const hidden = presentForClient({ content: [{ type: "text", text: "{\"image_path\":\"preview.png\"}" }, { type: "image", mimeType: "image/png", data: "aaaa" }] });
    if ((process.env.KRITA_MCP_IMAGE ?? "path").toLowerCase() === "path" && hidden.content.some(item => item.type === "image")) throw new Error("Path image mode still returned inline image data.");
    process.stdout.write(JSON.stringify({ ok: true, serverInfo: SERVER_INFO, toolCount: toolDefinitions.length, validationCases: 7, imageMode: imageMode(), tools: toolDefinitions.map(tool => tool.name) }) + "\n");
    return;
  }
  const callIndex = process.argv.indexOf("--call");
  if (callIndex >= 0) {
    const name = process.argv[callIndex + 1];
    const argsIndex = process.argv.indexOf("--args-file");
    const args = argsIndex < 0 ? {} : JSON.parse(fs.readFileSync(checkedPath(process.argv[argsIndex + 1] ?? "", [".json"], true), "utf8").replace(/^\uFEFF/, ""));
    const result = await callTool(name, args);
    const imageIndex = process.argv.indexOf("--image-out");
    const output = [];
    for (const content of result.content) {
      if (content.type === "text") output.push(content.text);
      else if (content.type === "image") {
        if (imageIndex < 0) { output.push(JSON.stringify({ imageAvailable: true, mimeType: content.mimeType, hint: "Use --image-out with a new absolute .png path to save the preview." })); continue; }
        const destination = checkedPath(process.argv[imageIndex + 1] ?? "", [".png"]);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, Buffer.from(content.data, "base64"), { flag: "wx" });
        output.push(JSON.stringify({ imagePath: destination }));
      }
    }
    process.stdout.write(output.join("\n") + "\n");
    return;
  }
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let response;
    try {
      if (Buffer.byteLength(line) > MAX_BODY) throw new Error("MCP request exceeds the 4 MiB limit.");
      response = await handleRequest(JSON.parse(line));
    } catch (error) { response = { jsonrpc: "2.0", id: null, error: { code: -32700, message: error instanceof Error ? error.message : String(error) } }; }
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n"); process.exitCode = 1; });
}
