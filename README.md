[English](README.md) | [简体中文](README.zh-CN.md)

# Krita MCP

![A painting made in Krita 5.3.3 through Krita MCP](docs/screenshot.png)

![Further shapes drawn in the same Krita session](docs/demo.gif)

Grok can paint inside [Krita](https://krita.org) with the brushes, layers, and selections already on the canvas. Krita MCP is a local [Model Context Protocol](https://modelcontextprotocol.io) server: a Node process speaks stdio JSON-RPC, and a Python extension inside Krita 5 accepts commands only from `127.0.0.1` after checking a random local token.

Flat image generators throw away pressure, presets, and layer structure. This bridge keeps the stroke in Krita. Open the repository in Grok and [`.grok/config.toml`](.grok/config.toml) loads the server.

## Quick start

Windows, Krita 5 with Python plugins enabled, and Node.js 18 or newer. The bridge was checked on Krita 5.3.3. The control engine reports version 0.4.0.

Save your work and quit Krita, then from the repository root:

```powershell
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-krita-extension.ps1
node .\scripts\server.mjs --self-test
grok mcp add krita-mcp -- powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "$PWD\scripts\launch-server.ps1"
```

The installer copies `krita_mcp_bridge` and, when Krita is not running, sets `enable_krita_mcp_bridge=true`. It leaves every other Python plugin alone. Start Krita, open this repository in Grok, and call `status`, then `canvas_preview`. Read the preview from `image_path`.

The self-test does not launch Krita. `node .\scripts\smoke-test.mjs` talks to a running bridge and creates its own document, so keep it away from a drawing you have open.

## What Grok can paint

- Bézier strokes, smooth lines, and filled shapes with Krita's native brushes, including stylus pressure, tilt, and rotation across a stroke.
- Brush preset, color, size, flow, opacity, eraser, pattern, gradient, and blend mode.
- Documents and layers by id: groups, masks, duplicates, moves, scale, and rotation.
- Selections, fills, fill layers, filter layers, filter masks, clone layers, merges, and flattening.
- Editable SVG, raster import, canvas view, guides, crop, and resample.
- Window captures, canvas previews, color picks, filters, action lookup, and dialogs addressed by control id.
- Save `.kra`, or export PNG, JPEG, PSD, TIFF, WebP, ORA, and per-layer files.

Complex typography, animation, and some specialized tools stay in Krita's own UI. Picture quality still depends on looking at the canvas between steps.

The extension listens on `127.0.0.1:43177`. If another bridge already owns that port, disable one of them in Krita's Python Plugin Manager.

## Connect Grok

| Client | Config |
| --- | --- |
| Grok | [`.grok/config.toml`](.grok/config.toml) runs `node scripts/server.mjs` |
| Cursor | [`.cursor/mcp.json`](.cursor/mcp.json) |
| Other MCP clients | [`.mcp.json`](.mcp.json) |

The server name is `krita-mcp`. Grok shows tools as `krita-mcp__status` and `krita-mcp__canvas_preview`. For a tight crop, lower `max_size` to about 768 or request a region. If a client starts outside the clone, point `args` at that clone's `scripts/server.mjs`.

`KRITA_PATH` overrides the search through Program Files and `PATH`. `KRITA_MCP_STATE` is where the token and preview files live, under the user profile unless you move it. `KRITA_MCP_IMAGE=path` is the default, so Grok receives a PNG path instead of a large inline image. Set it to `inline` when the client needs an image block as well.

`examples/botanical-study.mjs` draws a layered botanical study with native brushes. Tool arguments are documented in `skills/krita-mcp/references/control-api.md`.

## Repository

| Path | Role |
| --- | --- |
| `scripts/server.mjs` | MCP server, no third-party runtime dependencies |
| `scripts/launch-server.ps1` | Windows launcher that finds Node.js |
| `scripts/install-krita-extension.ps1` | Installs this extension only |
| `krita-extension/krita_mcp_bridge/` | Python extension loaded by Krita |
| `skills/krita-mcp/` | Painting workflow for Grok |
| `examples/botanical-study.mjs` | Sample layered painting |
| `tests/` | Checks that expect a local Krita |

## Security & Privacy

The extension accepts POST requests from the loopback interface and requires the random token it writes to `token.txt` on first launch. That file stays in the state directory. Browser requests that carry an `Origin` header are rejected, and password fields are masked when the UI is inspected. There is no shell endpoint and no cloud credential in this repository. Save and export leave existing files untouched unless `overwrite=true` is set. Some scripted edits never enter Krita's undo stack, so save a separate `.kra` before a destructive step, and do not replay a command after a timeout.

## License

[MIT](LICENSE).
