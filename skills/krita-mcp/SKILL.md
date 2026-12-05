---
name: krita-mcp
description: Control the Krita desktop application for drawing, painting, tracing, layout matching, layer editing, and export. Use when the user asks Grok or another MCP client to take over Krita, continue an open artwork, reproduce a reference layout in Krita, or inspect and edit a Krita canvas. Do not use for controlling unrelated applications.
---

# Krita MCP

Use the `krita-mcp` MCP server for live Krita interaction. The authenticated bridge is local to Krita and exposes no arbitrary Python or shell execution. Do not bypass the bridge with general desktop scripts.

In Grok, call tools by the catalog name `krita-mcp__<tool>`, for example `krita-mcp__status` and `krita-mcp__canvas_preview`. `capture` and `canvas_preview` save a PNG and return `image_path` in the text result. Read that file. Prefer `max_size` around 768, and use a crop when a detail needs a closer look. Base64 image content is omitted unless the server is started with `KRITA_MCP_IMAGE=inline`.

## Working loop

1. Read `status` and `capabilities`. Launch Krita if necessary and wait for readiness; do not repeatedly launch it during startup.
2. Inspect the open documents, layer tree, and initial `capture`. Preserve existing unsaved work. Use a `document_id` guard and layer UUIDs for edits, particularly with multiple documents or repeated layer names.
3. Prefer document-pixel drawing tools and native layer/brush operations. Use UI clicks for features outside the direct tools. Read [references/control-api.md](references/control-api.md) for coordinate conventions, strokes, dialogs, batching, and file handling.
4. Inspect `canvas_preview` at composition scale and with cropped details at meaningful stages. Screenshots alone can hide small defects or off-canvas marks.
5. Save an editable `.kra` version and verify exports. A command being dispatched or a Qt event being accepted is not evidence that artwork changed.

Do not capture after every click. Inspect when the state meaningfully changes, for verification, or when an action fails.

## Drawing discipline

- Establish document size, composition guides, and silhouette before decorative details.
- Separate construction, clean line, flat color, texture, highlights, and annotations into named layers when practical.
- Prefer a few intentional strokes over dense repeated marks. For organic linework, vary spacing and curvature slightly; do not introduce random defects merely to imitate a human.
- Match reference layout by relative placement and scale, not by copying watermarks, signatures, or unrelated branding.
- Keep the supplied design identity while adapting it to the requested reference sheet layout.

## Safety and files

- Keep interaction inside Krita. Do not attempt to use these tools for terminals, password managers, security settings, or other applications.
- Saving new versions within the authorized task is allowed. Preserve materially different versions and do not overwrite existing user files without authorization. `overwrite=true` is an execution option, not evidence of human approval.
- Save an editable `.kra` master before exporting PNG/JPEG unless the user requests otherwise.
- Never claim a save or export succeeded without checking the resulting Krita state or file.
- Native scripting mutations do not all enter Krita's undo history. Save a new `.kra` checkpoint before destructive transforms, filtering, deletion, or replacing content. Do not promise that Ctrl+Z will restore everything.
- After a mutation timeout, inspect the current state; the result is unknown and the command must not be automatically replayed. Batch commands stop on first error without rolling back prior commands.

## Tool use

- `paint_path` uses native Bézier paths with the selected brush; `paint_stroke` provides a native smooth path or a continuous visible tablet stroke with pressure. Do not approximate all organic drawing with repeated straight UI drags.
- `list_resources`, `get_brush`, and `set_brush` make color, size, flow, opacity, preset, eraser, and pressure explicit. Choose brushes for the material and verify a test stroke; preset pressure curves differ.
- `create_layer`, `set_layer`, `move_layer`, and `list_layers` support named layers/groups/masks. Use `add_vector_layer` for editable SVG shapes; `add_svg_layer` rasterizes them.
- `set_selection`/`modify_selection` support masks and Boolean combinations. `apply_filter` currently requires a paint layer and no active selection because that native API processes a rectangle, not the selection mask.
- `capture` targets the active Krita dialog/popup or main window; metadata provides logical dimensions and device-pixel ratio. UI actions are dispatched asynchronously so dialogs remain reachable. Inspect the result before the next dependent UI step; `status.last_ui_error` reports dispatch failures.
- For dialogs, use `list_dialogs` and `inspect_ui`, then `set_ui_value`/`click_ui` with the reported widget IDs. `close_dialog` cancels explicitly; accept uses the real acceptance button only when unambiguous. Confirm business results, such as actual document dimensions, rather than field text alone. Background widgets cannot be changed while a modal is active. Resolve the modal before invoking global Krita actions.
- 0.3.0 production tools: `select_by` (layer_alpha / color_range / magic_wand) builds selections from pixels; `fill_selection` fills or clears the selection with foreground, background, a #RRGGBB color or the current pattern (native, undoable). Use these for cutouts and recolors instead of tracing polygons.
- Non-destructive colorways: `create_layer` type `filllayer` (fill_color or pattern), `filterlayer`, `filtermask` (parent = the adjusted layer), `clonelayer`, `selectionmask`; change them later with `set_layer` (fill_color/pattern/filter/filter_configuration). Clip a fill layer to the shape below with `inherit_alpha` and pick a blend mode (e.g. `color`, `multiply`) for material/colorway variants.
- `merge_layers` (merge_down / flatten_layer / flatten_image) is destructive: save a `.kra` checkpoint first.
- `export_as` writes PNG/JPEG (8-bit render) and PSD/TIFF/WebP/ORA via Krita's native exporters (PSD/TIFF keep layers/depth). `export_layers` writes each layer to its own PNG/TIFF (optionally trimmed) for factory part sheets or PS handoff.
- `set_shape` can restyle vector shapes (fill/stroke color, stroke width); the shape is re-created in place and gets a new ID, so re-read `list_shapes`.
- `create_document` accepts color_model RGBA/CMYKA/GRAYA and depth U8/U16/F16/F32. Raw layer previews, `select_by` with sample=layer and `import_image` still require RGBA/U8 sRGB.
- `canvas_preview` reads actual document pixels with crop/scale metadata. Raw single-layer previews/imports are limited to RGBA/U8 standard sRGB; use color-managed document previews for other color spaces. PNG/JPEG exports are rendered 8-bit outputs; `.kra` retains the working document data.
