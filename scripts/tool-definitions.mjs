// Schemas are also installed in the in-process bridge; keep the contract in one place.
export const objectSchema = (properties = {}, required = [], extra = {}) => ({ type: "object", properties, required, additionalProperties: false, ...extra });
const string = (maxLength = 200) => ({ type: "string", minLength: 1, maxLength });
const number = (minimum = -1000000, maximum = 1000000) => ({ type: "number", minimum, maximum });
const integer = (minimum = -1000000, maximum = 1000000) => ({ type: "integer", minimum, maximum });
const boolean = { type: "boolean" };
const choice = (values, defaultValue) => ({ type: "string", enum: values, ...(defaultValue === undefined ? {} : { default: defaultValue }) });
const array = (items, minItems = 0, maxItems = 2048) => ({ type: "array", items, minItems, maxItems });
const defaulted = (definition, value) => ({ ...definition, default: value });
const path = string(1000), ref = string(300), document_id = string(100);
const opacity = number(0, 1), dimension = integer(1, 20000);
const position = { x: number(), y: number() };
const pixelPosition = { x: integer(), y: integer() };
const point = objectSchema(position, ["x", "y"]);
const rect = { ...pixelPosition, width: dimension, height: dimension };
const doc = { document_id };
const hex = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const colorOrNone = { type: "string", pattern: "^(#[0-9a-fA-F]{6}|none)$" };
const filterConfig = { type: "object", maxProperties: 100, additionalProperties: { type: ["string", "number", "boolean"] } };
const styles = {
  stroke: choice(["None", "ForegroundColor", "BackgroundColor"], "ForegroundColor"),
  fill: choice(["None", "ForegroundColor", "BackgroundColor", "Pattern"], "None"),
};
const readOnly = new Set(["status", "capabilities", "list_documents", "capture", "canvas_preview", "list_layers", "list_resources", "get_brush", "get_view", "sample_color", "list_shapes", "list_filters", "list_actions", "list_dialogs", "inspect_ui"]);
function tool(name, description, properties = {}, required = []) {
  return { name, description, inputSchema: objectSchema(properties, required), annotations: { readOnlyHint: readOnly.has(name), destructiveHint: ["close_document", "remove_layer", "apply_filter", "merge_layers"].includes(name), idempotentHint: readOnly.has(name), openWorldHint: false } };
}

export const toolDefinitions = [
  tool("status", "Read bridge version and the active Krita document, canvas, and layer state."),
  tool("launch", "Launch only the locally installed Krita application. Does not wait for bridge readiness."),
  tool("capture", "Capture the active Krita dialog/popup or main window. Metadata reports logical dimensions/DPR; UI coordinates target that window."),
  tool("list_dialogs", "List Krita's visible dialogs/popups with stable widget IDs, including the active modal window."),
  tool("inspect_ui", "Inspect native Krita controls by widget ID: labels, values, enabled state, geometry, and bounded child tree. Password fields are redacted.", { window_id: ref, max_depth: defaulted(integer(0, 12), 8), max_nodes: defaulted(integer(1, 1500), 500) }),
  tool("set_ui_value", "Set a Krita field by widget ID: text, number, checkbox, combo option, tab/list index. Dispatched asynchronously; inspect_ui verifies the value.", { widget_id: ref, value: { type: ["string", "number", "boolean"], maxLength: 10000, minimum: -1000000, maximum: 1000000 } }, ["widget_id", "value"]),
  tool("click_ui", "Click a visible enabled native Krita button by widget ID. For other controls use set_ui_value or coordinates. Verify with inspect_ui/capture.", { widget_id: ref }, ["widget_id"]),
  tool("close_dialog", "Cancel a Krita dialog/popup by ID or the active modal. accept clicks a real enabled Accept/Yes button; it does not bypass validation.", { window_id: ref, action: choice(["cancel", "accept"], "cancel") }),
  tool("click", "Click window-relative coordinates inside Krita.", { x: number(0), y: number(0), button: choice(["left", "right", "middle"], "left"), count: defaulted(integer(1, 3), 1) }, ["x", "y"]),
  tool("drag", "Drag between two window-relative points inside Krita. Prefer image-space paint_path for drawing.", { from_x: number(0), from_y: number(0), to_x: number(0), to_y: number(0), duration_ms: defaulted(integer(20, 5000), 250) }, ["from_x", "from_y", "to_x", "to_y"]),
  tool("press_key", "Send a key or Ctrl/Alt/Shift chord to Krita; Windows/Meta chords are blocked.", { key: string(100) }, ["key"]),
  tool("type_text", "Enter Unicode text in the currently focused Krita field.", { text: { type: "string", maxLength: 10000 } }, ["text"]),
  tool("trigger_action", "Dispatch a named Krita action, including dialogs. Verify the resulting state with capture/status; use list_actions to discover identifiers.", { action: { ...string(120), pattern: "^[A-Za-z0-9_./-]+$" } }, ["action"]),
  tool("create_document", "Create a new Krita document. Default RGBA U8 sRGB; color_model/color_depth/profile select CMYK, grayscale, 16-bit or float documents.", { width: dimension, height: dimension, name: string(), resolution: defaulted(number(1, 2400), 300), color_model: choice(["RGBA", "CMYKA", "GRAYA"], "RGBA"), color_depth: choice(["U8", "U16", "F16", "F32"], "U8"), profile: string(300) }, ["width", "height", "name"]),
  tool("resize_document", "Resize the canvas, crop, or resample the image in document pixels. Save a KRA checkpoint before destructive changes.", { ...doc, operation: choice(["canvas", "crop", "scale"]), width: dimension, height: dimension, x: integer(), y: integer(), resolution: integer(1, 2400), filter: choice(["Bicubic", "Bilinear", "NearestNeighbor"], "Bicubic") }, ["operation", "width", "height"]),
  tool("set_guides", "Set horizontal/vertical guide positions in document pixels, visibility, and locking. Omitted fields remain unchanged.", { ...doc, horizontal: array(number(), 0, 200), vertical: array(number(), 0, 200), visible: boolean, locked: boolean }),
  tool("add_paint_layer", "Add and activate a named paint layer in the active document.", { name: string() }, ["name"]),
  tool("add_svg_layer", "Rasterize SVG onto a new full-canvas paint layer. Use add_vector_layer for editable shapes.", { name: string(), svg: { ...string(900000), minLength: 20 } }, ["name", "svg"]),
  tool("save_as", "Save the active document to an absolute .kra path. Existing paths require overwrite=true and user authorization.", { path, overwrite: defaulted(boolean, false) }, ["path"]),
  tool("export_as", "Export the active document to an absolute PNG/JPEG/PSD/TIFF/WebP/ORA path. PNG/JPEG are 8-bit renders; PSD/TIFF/ORA keep layers or depth through Krita's native exporters. Existing paths require overwrite=true and user authorization.", { path, overwrite: defaulted(boolean, false) }, ["path"]),
  tool("capabilities", "Read installed Krita API capabilities and bridge limits; unsupported capabilities are reported explicitly."),
  tool("list_documents", "List open Krita documents and stable session IDs. IDs guard document mutations."),
  tool("open_document", "Open an existing local image or Krita document and activate its view.", { path }, ["path"]),
  tool("activate_document", "Activate an already open document by the ID from list_documents.", doc, ["document_id"]),
  tool("close_document", "Close an open document. Modified documents require explicit discard=true; prefer saving them first.", { ...doc, discard: defaulted(boolean, false) }, ["document_id"]),
  tool("list_layers", "Read the full layer/mask hierarchy with UUIDs and properties. A document_id guards the active document.", doc),
  tool("create_layer", "Create and activate a layer/group/mask, optionally inside a parent and above a sibling UUID. filllayer takes fill_color (#RRGGBB) or pattern; filterlayer/filtermask take filter + filter_configuration (non-destructive adjustments); clonelayer takes source; masks attach to their parent layer. use_selection limits fill/filter layers to the active selection.", { ...doc, name: string(), type: choice(["paintlayer", "grouplayer", "vectorlayer", "filllayer", "filterlayer", "clonelayer", "transparencymask", "filtermask", "selectionmask"], "paintlayer"), parent: ref, above: ref, fill_color: hex, pattern: ref, filter: string(100), filter_configuration: filterConfig, source: ref, use_selection: defaulted(boolean, false) }, ["name"]),
  tool("set_layer", "Set layer properties by UUID or unambiguous exact name. Opacity is 0..1. fill_color/pattern recolor a fill layer; filter/filter_configuration update a filter layer or filter mask without touching pixels.", { ...doc, layer: ref, name: string(), visible: boolean, locked: boolean, opacity, blend_mode: string(100), alpha_locked: boolean, inherit_alpha: boolean, color_label: integer(0, 8), fill_color: hex, pattern: ref, filter: string(100), filter_configuration: filterConfig }, ["layer"]),
  tool("duplicate_layer", "Duplicate a layer and activate the copy.", { ...doc, layer: ref, name: string() }, ["layer"]),
  tool("move_layer", "Reparent/reorder a layer. parent='root' targets the document root; above selects a sibling.", { ...doc, layer: ref, parent: ref, above: ref }, ["layer", "parent"]),
  tool("remove_layer", "Remove the selected layer or mask. Save a checkpoint before destructive edits.", { ...doc, layer: ref }, ["layer"]),
  tool("transform_layer", "Move, scale, or rotate a layer using document pixels and rotation in degrees. Destructive raster transform.", { ...doc, layer: ref, ...rect, rotation: number(-360, 360), origin_x: number(), origin_y: number(), filter: choice(["Bicubic", "Bilinear", "NearestNeighbor"], "Bicubic") }, ["layer"]),
  tool("list_resources", "Search installed brush presets, patterns, or gradients. Results are paginated.", { type: choice(["preset", "pattern", "gradient"], "preset"), query: { type: "string", maxLength: 200 }, limit: defaulted(integer(1, 200), 50), offset: defaulted(integer(0, 1000000), 0) }),
  tool("get_brush", "Read current brush preset, size, opacity, flow, colors, eraser, and pressure settings."),
  tool("set_brush", "Set a preset/pattern/gradient by returned ID or exact name and brush parameters. Colors use #RRGGBB; opacity/flow are 0..1.", { ...doc, preset: ref, pattern: ref, gradient: ref, blend_mode: string(100), alpha_lock: boolean, size: number(0.01, 1000), opacity, flow: opacity, rotation: number(-360, 360), eraser: boolean, foreground: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, background: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, pressure_enabled: boolean }),
  tool("paint_path", "Paint one native brush path in document pixels, independent of view zoom. M/L/Q/C/Z support smooth curves; pressure is uniform.", { ...doc, layer: ref, ...styles, commands: array(objectSchema({ op: choice(["M", "L", "Q", "C", "Z"]), ...position, cx: number(), cy: number(), c1x: number(), c1y: number(), c2x: number(), c2y: number() }, ["op"]), 1, 2048) }, ["commands"]),
  tool("paint_stroke", "Draw document-pixel points. uniform paints one native path independent of view (pressure=1 only); line_endpoints takes exactly two pressure endpoints. tablet sends continuous pressure/tilt events and requires all points inside the visible canvas and a pressure-sensitive preset.", { ...doc, layer: ref, points: array(objectSchema({ ...position, pressure: defaulted(opacity, 1), tilt_x: defaulted(number(-60, 60), 0), tilt_y: defaulted(number(-60, 60), 0), rotation: defaulted(number(-360, 360), 0) }, ["x", "y"]), 2, 2048), smoothing: choice(["none", "catmull_rom"], "catmull_rom"), pressure_mode: choice(["uniform", "line_endpoints", "tablet"], "uniform"), duration_ms: defaulted(integer(20, 10000), 500) }, ["points"]),
  tool("paint_shape", "Paint a native brush rectangle, ellipse, or polygon using document pixel coordinates and current brush/colors.", { ...doc, layer: ref, shape: choice(["rectangle", "ellipse", "polygon"]), ...rect, points: array(point, 3, 2048), ...styles }, ["shape"]),
  tool("set_selection", "Create/combine a rectangle, ellipse, polygon, whole-canvas, or empty selection in document pixels.", { ...doc, shape: choice(["rectangle", "ellipse", "polygon", "all", "none"]), ...rect, points: array(point, 3, 2048), mode: choice(["replace", "add", "subtract", "intersect"], "replace"), feather: defaulted(integer(0, 200), 0) }, ["shape"]),
  tool("modify_selection", "Invert, grow, shrink, feather, or clear the active document selection.", { ...doc, operation: choice(["invert", "grow", "shrink", "feather", "clear"]), radius: defaulted(integer(0, 200), 1) }, ["operation"]),
  tool("get_view", "Read canvas zoom, rotation, mirror, and center. Image-space painting is independent of these settings."),
  tool("set_view", "Set canvas zoom, rotation, mirror, center, or fit the document. View changes do not transform artwork.", { ...doc, zoom: number(0.01, 32), rotation: number(-360, 360), mirror: boolean, center_x: number(), center_y: number(), fit: boolean }),
  tool("canvas_preview", "Return a PNG of the actual canvas/layer, optionally cropped in document pixels. max_size limits the preview's longest edge.", { ...doc, ...rect, max_size: defaulted(integer(64, 4096), 1600), layer: ref }),
  tool("sample_color", "Sample 1..64 document-pixel positions from the composited canvas or a selected layer.", { ...doc, layer: ref, points: array(objectSchema(pixelPosition, ["x", "y"]), 1, 64) }, ["points"]),
  tool("import_image", "Import a local raster image as a new paint layer, optionally resizing and positioning it in document pixels.", { ...doc, path, name: string(), ...rect }, ["path"]),
  tool("add_vector_layer", "Import SVG as editable native vector shapes in a new layer. SVG must be self-contained.", { ...doc, name: string(), svg: { ...string(900000), minLength: 20 }, parent: ref }, ["name", "svg"]),
  tool("list_shapes", "List editable shapes in a vector layer with IDs and geometry.", { ...doc, layer: ref }, ["layer"]),
  tool("set_shape", "Edit a native vector shape's position in document pixels, name, visibility, or style (fill/stroke #RRGGBB or 'none', stroke_width in document pixels). Style edits re-create the shape in place and return its new ID. Use transform_layer for scaling and rotation.", { ...doc, layer: ref, shape_id: ref, name: string(), ...position, visible: boolean, fill: colorOrNone, stroke: colorOrNone, stroke_width: number(0, 1000) }, ["layer", "shape_id"]),
  tool("list_filters", "Search the available native filters and their default configuration properties.", { query: { type: "string", maxLength: 200 }, limit: defaulted(integer(1, 200), 100) }),
  tool("apply_filter", "Apply a native filter to a paint layer's rectangular region with scalar configuration. Active selections are rejected because this API does not respect selection masks. Save a checkpoint first.", { ...doc, filter: string(100), layer: ref, configuration: { type: "object", maxProperties: 100, additionalProperties: { type: ["string", "number", "boolean"] } }, ...rect }, ["filter"]),
  tool("list_actions", "Search named Krita actions, including enabled/checked state, for UI features beyond direct tools.", { query: { type: "string", maxLength: 200 }, limit: defaulted(integer(1, 200), 100), offset: defaulted(integer(0, 1000000), 0) }),
  tool("select_by", "Build a selection from pixels: layer_alpha (layer opacity), color_range (all pixels near a color), or magic_wand (contiguous area from a seed point). Color comes from color (#RRGGBB) or the pixel at x/y; tolerance 0..255 per channel. sample='layer' reads one layer, 'image' the composite.", { ...doc, method: choice(["layer_alpha", "color_range", "magic_wand"]), layer: ref, sample: choice(["layer", "image"], "layer"), color: hex, x: integer(), y: integer(), tolerance: defaulted(integer(0, 255), 32), threshold: defaulted(integer(1, 255), 1), soft: defaulted(boolean, false), mode: choice(["replace", "add", "subtract", "intersect"], "replace"), grow: defaulted(integer(-200, 200), 0), feather: defaulted(integer(0, 200), 0) }, ["method"]),
  tool("fill_selection", "Fill the active selection (or the whole layer when nothing is selected) on a paint layer with the foreground, background, a #RRGGBB color, or the current pattern; 'clear' erases it. Uses Krita's native undoable fill.", { ...doc, layer: ref, source: choice(["foreground", "background", "color", "pattern", "clear"], "foreground"), color: hex }, []),
  tool("merge_layers", "merge_down merges a layer into the one below; flatten_layer flattens a group or layer with masks/effects into one paint layer; flatten_image merges everything. Destructive: save a KRA checkpoint first.", { ...doc, operation: choice(["merge_down", "flatten_layer", "flatten_image"]), layer: ref }, ["operation"]),
  tool("export_layers", "Export layers as separate PNG/TIFF files into an absolute folder, named by order and layer name. Defaults to every top-level layer; trim crops each to its own bounds. Existing files require overwrite=true and user authorization.", { ...doc, folder: path, layers: array(ref, 1, 500), format: choice(["png", "tif"], "png"), trim: defaulted(boolean, false), include_hidden: defaulted(boolean, false), overwrite: defaulted(boolean, false) }, ["folder"]),
  tool("undo", "Undo one native Krita undo command. Direct layer/pixel API operations are not all undoable; use saved checkpoints."),
  tool("redo", "Redo one native Krita undo command."),
  tool("batch", "Run up to 32 allowed commands sequentially; stop at first failure and report completed results. Not atomic; no rollback or automatic retries.", { ...doc, commands: array(objectSchema({ tool: string(100), arguments: { type: "object", additionalProperties: true } }, ["tool"]), 1, 32) }, ["commands"]),
];

export const batchForbidden = new Set(["export_layers", "batch", "launch", "open_document", "close_document", "activate_document", "save_as", "export_as", "capture", "canvas_preview", "create_document", "click", "drag", "press_key", "type_text", "trigger_action", "list_dialogs", "inspect_ui", "set_ui_value", "click_ui", "close_dialog"]);
const byName = new Map(toolDefinitions.map(item => [item.name, item]));
function fail(at, text) { throw new Error(`${at}: ${text}`); }
export function validateSchema(schema, value, at = "arguments", depth = 0) {
  if (depth > 24) fail(at, "nested input exceeds limit");
  const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
  const validType = type => {
    if (type === undefined) return true;
    if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
    if (type === "array") return Array.isArray(value);
    if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "null") return value === null;
    return typeof value === type;
  };
  if (!allowedTypes.some(validType)) fail(at, `expected ${allowedTypes.join(" or ")}`);
  if (schema.enum && !schema.enum.includes(value)) fail(at, `must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(at, "must be finite");
    if (schema.minimum !== undefined && value < schema.minimum) fail(at, `minimum is ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(at, `maximum is ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail(at, "string is too short");
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(at, "string is too long");
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail(at, "string has an unsupported format");
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(at, "array has too few items");
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(at, "array has too many items");
    return value.map((item, i) => validateSchema(schema.items ?? {}, item, `${at}[${i}]`, depth + 1));
  }
  if (value && typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail(at, "plain object required");
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) fail(at, "too many properties");
    const output = {};
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail(`${at}.${key}`, "required");
    for (const [key, item] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) fail(at, "reserved property name");
      const property = schema.properties?.[key];
      if (property) output[key] = validateSchema(property, item, `${at}.${key}`, depth + 1);
      else if (schema.additionalProperties === false) fail(`${at}.${key}`, "unknown property");
      else output[key] = validateSchema(typeof schema.additionalProperties === "object" ? schema.additionalProperties : {}, item, `${at}.${key}`, depth + 1);
    }
    for (const [key, definition] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(output, key) && Object.hasOwn(definition, "default")) output[key] = structuredClone(definition.default);
    }
    return output;
  }
  return value;
}

export function validateArguments(name, rawArgs = {}) {
  const definition = byName.get(name);
  if (!definition) throw new Error(`Unknown tool: ${String(name)}`);
  const args = validateSchema(definition.inputSchema, rawArgs, name);
  if (name === "press_key" && /(?:^|\+)(?:super|meta|win|windows|lwin|rwin)(?:\+|$)/i.test(args.key)) throw new Error("Windows/Meta key chords are blocked.");
  if (name === "paint_stroke") {
    if (args.pressure_mode === "line_endpoints" && args.points.length !== 2) throw new Error("line_endpoints requires exactly two points.");
    if (args.pressure_mode === "uniform" && args.points.some(p => p.pressure !== 1)) throw new Error("Uniform paths support pressure=1 only; use exactly two line_endpoints for endpoint pressure, or tablet mode for a visible continuous pressure stroke.");
  }
  if (name === "paint_path") {
    if (args.commands[0].op !== "M") throw new Error("paint_path must begin with M.");
    const required = { M: ["x", "y"], L: ["x", "y"], Q: ["cx", "cy", "x", "y"], C: ["c1x", "c1y", "c2x", "c2y", "x", "y"], Z: [] };
    for (const [i, command] of args.commands.entries()) for (const key of required[command.op]) if (!Object.hasOwn(command, key)) throw new Error(`paint_path.commands[${i}].${key} is required for ${command.op}.`);
  }
  if (["paint_shape", "set_selection"].includes(name) && ["rectangle", "ellipse"].includes(args.shape)) {
    for (const key of ["x", "y", "width", "height"]) if (!Object.hasOwn(args, key)) throw new Error(`${name}.${key} is required for ${args.shape}.`);
  }
  if (["paint_shape", "set_selection"].includes(name) && args.shape === "polygon" && !args.points) throw new Error(`${name}.points is required for polygon.`);
  if (["transform_layer", "set_shape"].includes(name) && ((args.width === undefined) !== (args.height === undefined))) throw new Error(`${name}: supply width and height together.`);
  if (name === "set_view" && ((args.center_x === undefined) !== (args.center_y === undefined))) throw new Error("set_view: supply center_x and center_y together.");
  if (name === "create_document" && args.width * args.height > 64 * 1024 * 1024) throw new Error("Document exceeds the 64 Mi-pixel bridge limit.");
  if (name === "batch") {
    args.commands = args.commands.map((command, i) => {
      if (batchForbidden.has(command.tool)) throw new Error(`batch.commands[${i}]: ${command.tool} is not allowed in a batch.`);
      return { tool: command.tool, arguments: validateArguments(command.tool, command.arguments ?? {}) };
    });
  }
  return args;
}
