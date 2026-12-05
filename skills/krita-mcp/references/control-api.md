# Krita control API, revision 2

## Coordinates and observation

All native paint, selection, image placement, and sampling coordinates are document pixels. Layer IDs are UUIDs from `list_layers`; names are accepted only when unambiguous. Most document tools accept `document_id` as an active-document guard and will reject a different active document rather than silently switch it.

`canvas_preview` returns the composited document or a selected RGBA/U8 standard-sRGB layer. Optional x/y/width/height crop in document pixels, max_size limits the output's longest edge. Metadata includes crop bounds and scale factors. A preview pixel maps back to document x = crop.x + pixel_x / scale_x (likewise y).

UI `click` and `drag` use logical pixels relative to the active window reported by `capture`: a Krita modal/popup if open, otherwise the main window. Screenshot pixel dimensions can be logical dimensions multiplied by device_pixel_ratio. `get_view` exposes the active canvas rectangle and affine image_to_canvas `[m11,m12,m21,m22,dx,dy]`. A document point maps to canvas x=m11*x+m21*y+dx, y=m12*x+m22*y+dy, then add canvas_widget.x/y for main-window coordinates.

## Painting

1. Search `list_resources` for an installed preset and pass its returned ID/exact name to `set_brush`.
2. Set size (document pixels), foreground/background (#RRGGBB), opacity/flow (0..1), eraser, and pressure_enabled explicitly as needed. Settings can be read back with `get_brush`.
3. Choose a stroke mode:
   - `paint_path`: one native brush path. Commands M/L/Q/C/Z; quadratic uses cx/cy, cubic c1x/c1y/c2x/c2y. Stroke styles None/ForegroundColor/BackgroundColor and fill None/ForegroundColor/BackgroundColor/Pattern. Independent of the viewport, uniform pressure.
   - `paint_stroke` with uniform: points with x/y; pressure must be 1. Catmull-Rom smoothing converts the whole stroke to one native Bézier path. Use none for intentional polyline corners. Catmull-Rom can overshoot, so use explicit paint_path curves for precise contours.
   - line_endpoints: exactly two points with independent start/end pressure. This is one native line, not a general continuous freehand stroke.
   - tablet: one real Press/Move/Release sequence through Krita's current brush tool, with pressure, tilt_x/tilt_y, rotation, and actual duration_ms. All points must fit inside the current visible canvas. Set the view first; inspect a calibration stroke with the selected preset. It does not use path smoothing; supply sufficiently dense curve samples.
4. Native strokes obey the active selection and layer alpha lock. Locked/hidden targets or parents are rejected.

On the verified local build 5.3.3 (git 858d352), Krita's raw disablePressure flag has inverted painting behavior; the bridge maps pressure_enabled to the observed behavior and exposes raw_pressure_flag for diagnostics. Do not manually toggle that raw flag based on its name.

## Layers, shapes, and selections

Layer order is bottom_to_top. New layers attach above all siblings by default; `above` places them immediately above that sibling. parent='root' targets the document root. Group parenting is validated, cycles and ambiguous names are rejected.

Direct layers: paintlayer, grouplayer, vectorlayer, transparencymask. A transparency mask attaches to its target layer via parent. `add_vector_layer` preserves editable shapes and supports self-contained SVG (no external images/scripts/resources); use `list_shapes` and `set_shape` for shape position/name/visibility. Shape geometry is reported in document pixels, converted from Krita's point units. Whole-layer scaling/rotation uses transform_layer, not set_shape. Raster SVG is explicitly a paint layer.

Rectangle/ellipse/polygon selections support replace/add/subtract/intersect and feather. Whole-canvas/all and none are also supported. Modify operations include grow/shrink/feather/invert/clear. Empty or nonexistent selection combinations are rejected where their meaning is ambiguous.

`list_filters` returns native filter IDs and scalar default properties. apply_filter accepts only known settings on paint layers and rectangular regions. It rejects an active selection, because this API does not mask the operation with that selection. For selective destructive filtering, duplicate/copy the desired pixels first, or operate the appropriate native UI.

## UI, batching, and recovery

`resize_document` distinguishes canvas resizing, destructive crop, and image resampling; width/height are pixels and optional resolution is DPI. `set_guides` changes horizontal/vertical positions, visibility and locking while preserving omitted settings. `set_brush` also selects patterns/gradients and brush blend mode/global alpha lock. New transparency masks initialize white (fully visible); paint black to hide local regions.

Use list_actions to discover Krita action IDs and enabled states. UI actions return dispatched, then `capture`/`status` verifies what happened. Modal actions run after the request is answered, allowing further calls to operate the dialog. `type_text` targets the focused Krita field; press_key supports Ctrl/Alt/Shift and common navigation/function keys, not Windows/Meta. Captures of OS-native file choosers may be limited; prefer open_document/save_as/export_as for files.

`batch` handles up to 32 native operations in order, pre-validates their basic parameters, stops on the first runtime error, and returns completed results/failed_index. It is not a transaction and does not roll back. UI actions, document opening/closing/switching, images, and file writes are excluded. Inspect any failure before continuing, and never automatically replay a timed-out mutation.

Direct layer and pixel API calls are not all undoable. Save a new `.kra` checkpoint before a destructive phase. close_document rejects unsaved changes unless discard=true was actually authorized. Save/export reject existing destinations unless overwrite=true is authorized. Verify files and reopening of an editable master when editability matters.

## Dialog controls

`list_dialogs` lists visible Qt dialogs/popups and identifies the active modal by window UUID. `inspect_ui` reads a bounded native QWidget tree (max_depth/max_nodes), including labels/object names, actual numeric values and ranges, combo options, button/check states, geometry, and unique widget IDs. Password text is redacted. Inspect the current dialog instead of targeting an old main-window control.

`set_ui_value` supports editable text, spin boxes, sliders, combo choices, checkable buttons, tabs and lists, within their actual valid ranges. `click_ui` clicks a real native button. Both dispatch asynchronously and must be followed by inspection; controls are checked again when the queued action executes. Test final business results: changing displayed dimensions alone does not prove that a new document has those dimensions.

`close_dialog` defaults to cancel. It refuses main windows/floating dockers; with a modal active, targets must belong to it. accept finds and clicks the one real enabled Accept/Yes button, preserving its normal validation. Multiple candidates require selecting an explicit button ID via click_ui. Global trigger_action calls are rejected while a modal is open; work through that dialog first. Dialog inspection and cancellation stay reachable through nested Qt event loops while document mutations remain serialized. Native OS file choosers may not expose the same Qt child controls; prefer the direct file tools.

## Tool discovery after upgrades

The MCP server is `scripts/server.mjs`. `scripts/mcp-client.mjs` is a dependency-free stdio MCP client. `createMcpClient()` returns initialized/listTools/call/close. Calls return MCP content. By default, previews are written to a local PNG and the text result includes `image_path`; read that file instead of printing base64. Set `KRITA_MCP_IMAGE=inline` when the client should also receive an MCP image block. The fixed CLI is `server.mjs --call TOOL --args-file absolute.json --image-out new_absolute.png`. Both paths use the same tool schemas and authenticated bridge. Restart Krita after installing updated Python files, and preserve unsaved artwork first.

Upstream references for the tested build: [View coordinates and brush parameters](https://raw.githubusercontent.com/KDE/krita/858d352/libs/libkis/View.cpp), [native Node painting](https://raw.githubusercontent.com/KDE/krita/858d352/libs/libkis/Node.cpp), [tablet event routing](https://raw.githubusercontent.com/KDE/krita/858d352/libs/ui/input/kis_input_manager.cpp), [painting information and pressure](https://raw.githubusercontent.com/KDE/krita/858d352/libs/ui/tool/kis_painting_information_builder.cpp).


## 0.3.0 additions

- `select_by {method: layer_alpha|color_range|magic_wand, layer?, sample: layer|image, color?, x?, y?, tolerance=32, threshold=1, soft=false, mode, grow (+/-), feather}`. color_range/magic_wand take `color` or the pixel at x/y; magic_wand requires x/y and selects the contiguous region only. tolerance is per RGB channel (0..255).
- `fill_selection {layer?, source: foreground|background|color|pattern|clear, color?}` uses Krita's native fill actions; with no selection it fills the whole layer. The foreground color is restored after a `color` fill.
- `create_layer` types: `filllayer` (fill_color | pattern), `filterlayer` (filter, filter_configuration), `clonelayer` (source), `filtermask` and `selectionmask` (parent = target layer). `use_selection=true` limits fill/filter layers to the active selection. `set_layer` updates fill_color/pattern/filter/filter_configuration in place.
- `merge_layers {operation: merge_down|flatten_layer|flatten_image, layer?}`.
- `export_as` extensions: .png .jpg .jpeg .psd .tif .tiff .webp .ora. `export_layers {folder, layers?, format: png|tif, trim=false, include_hidden=false, overwrite=false}` writes `NN_<layer name>.<ext>` per top-level layer (or the listed ones); not allowed inside `batch`.
- `set_shape` style: `fill`/`stroke` (#RRGGBB or none), `stroke_width` (document pixels). Returns the new `shape_id`.
- `create_document {color_model: RGBA|CMYKA|GRAYA, color_depth: U8|U16|F16|F32, profile?}`.
