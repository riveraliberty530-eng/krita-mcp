"""Authenticated Krita-only bridge: no eval, shell, or arbitrary Python endpoint."""
import base64
import json
import math
import os
import re
import secrets
import time
import uuid
import xml.etree.ElementTree as ET
from krita import Extension, Krita, ManagedColor, Selection, Node, View, InfoObject
from PyQt5.QtCore import QByteArray, QBuffer, QEvent, QEventLoop, QIODevice, QPoint, QPointF, QRect, QRectF, Qt, QTimer
from PyQt5.QtGui import QColor, QImage, QInputMethodEvent, QKeyEvent, QMouseEvent, QPainter, QPainterPath, QTabletEvent
from PyQt5.QtNetwork import QHostAddress, QTcpServer
from PyQt5.QtSvg import QSvgRenderer
from PyQt5.QtWidgets import (QApplication, QMessageBox, QWidget, QMdiArea, QDialog, QDialogButtonBox,
    QAbstractButton, QCheckBox, QLineEdit, QSpinBox, QDoubleSpinBox, QComboBox,
    QPlainTextEdit, QTextEdit, QAbstractSlider, QTabWidget, QTabBar, QListWidget)

VERSION, PORT = "0.4.0", 43177
MAX_BODY, MAX_PIXELS = 4 * 1024 * 1024, 64 * 1024 * 1024
with open(os.path.join(os.path.dirname(__file__), "tool-schemas.json"), encoding="utf-8") as handle:
    SCHEMAS = {t["name"]: t["inputSchema"] for t in json.load(handle)}


def validate(value, rule, where="arguments"):
    if isinstance(rule.get("type"), list):
        for kind in rule["type"]:
            try:
                validate(value, {**rule, "type": kind}, where)
                return
            except ValueError:
                pass
        raise ValueError(where + " has an invalid type")
    if "anyOf" in rule:
        for choice in rule["anyOf"]:
            try:
                validate(value, choice, where)
                break
            except ValueError:
                pass
        else:
            raise ValueError(where + " has an invalid value")
    kind = rule.get("type")
    if kind == "object":
        if not isinstance(value, dict): raise ValueError(where + " must be an object")
        if len(value) > rule.get("maxProperties", MAX_BODY): raise ValueError(where + " has too many properties")
        props = rule.get("properties", {})
        for key in rule.get("required", []):
            if key not in value: raise ValueError(where + "." + key + " is required")
        for key, item in value.items():
            if key in props: validate(item, props[key], where + "." + key)
            elif rule.get("additionalProperties") is False: raise ValueError(where + "." + key + " is unsupported")
            elif isinstance(rule.get("additionalProperties"), dict): validate(item, rule["additionalProperties"], where + "." + key)
    elif kind == "array":
        if not isinstance(value, list) or not rule.get("minItems", 0) <= len(value) <= rule.get("maxItems", MAX_BODY): raise ValueError(where + " has an invalid array length")
        for i, item in enumerate(value): validate(item, rule.get("items", {}), "{}[{}]".format(where, i))
    elif kind in ("number", "integer"):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value): raise ValueError(where + " must be a finite number")
        if kind == "integer" and int(value) != value: raise ValueError(where + " must be an integer")
        if not rule.get("minimum", -float("inf")) <= value <= rule.get("maximum", float("inf")): raise ValueError(where + " is out of range")
    elif kind == "boolean" and not isinstance(value, bool): raise ValueError(where + " must be boolean")
    elif kind == "string":
        if not isinstance(value, str) or not rule.get("minLength", 0) <= len(value) <= rule.get("maxLength", MAX_BODY): raise ValueError(where + " has an invalid string length")
        if "pattern" in rule and not re.search(rule["pattern"], value): raise ValueError(where + " has an invalid format")
    if "enum" in rule and value not in rule["enum"]: raise ValueError(where + " is not an allowed value")


def rect_data(r): return {"x": r.x(), "y": r.y(), "width": r.width(), "height": r.height()}


def image_bytes(image):
    image = image.convertToFormat(QImage.Format_ARGB32)
    bits = image.bits()
    bits.setsize(image.byteCount())
    return QByteArray(bytes(bits))


def png_data(image):
    if image.isNull(): raise ValueError("The image is empty")
    data = QByteArray()
    buffer = QBuffer(data)
    buffer.open(QIODevice.WriteOnly)
    if not image.save(buffer, "PNG"): raise RuntimeError("PNG encoding failed")
    return base64.b64encode(bytes(data)).decode("ascii")


class KritaMcpBridgeExtension(Extension):
    def __init__(self, parent):
        super().__init__(parent)
        self.buffers, self.documents, self.shape_ids = {}, {}, {}
        self.widgets = {}
        self.busy = False
        self.last_ui_error = None
        # Verified against the painting-information builder and pixel tests of
        # this exact build: its DisablePressure resource has inverted semantics.
        self.pressure_flag_enables = "858d352" in Krita.instance().version()
        token_dir = os.environ.get("KRITA_MCP_STATE") or os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "krita-mcp")
        os.makedirs(token_dir, exist_ok=True)
        token_path = os.path.join(token_dir, "token.txt")
        self.token = ""
        if os.path.isfile(token_path):
            with open(token_path, encoding="utf-8") as handle: self.token = handle.read().strip()
        if not self.token:
            self.token = secrets.token_urlsafe(32)
            with open(token_path, "w", encoding="utf-8") as handle: handle.write(self.token)
        self.server = QTcpServer(self)
        self.server.newConnection.connect(self._accept_connections)
        if not self.server.listen(QHostAddress.LocalHost, PORT): raise RuntimeError("Could not listen on localhost:{}: {}".format(PORT, self.server.errorString()))

    def setup(self): pass

    def createActions(self, window):
        action = window.createAction("krita_mcp_bridge_status", "Krita MCP Bridge Status")
        action.triggered.connect(lambda: QMessageBox.information(window.qwindow(), "Krita MCP Bridge", "Bridge {} ready on localhost:{}".format(VERSION, PORT)))

    def _accept_connections(self):
        while self.server.hasPendingConnections():
            socket = self.server.nextPendingConnection()
            self.buffers[socket] = bytearray()
            socket.readyRead.connect(lambda s=socket: self._read_socket(s))
            socket.disconnected.connect(lambda s=socket: self.buffers.pop(s, None))
            timer = QTimer(socket)
            timer.setSingleShot(True)
            timer.timeout.connect(socket.disconnectFromHost)
            timer.start(60000)

    def _read_socket(self, socket):
        try:
            buf = self.buffers.get(socket)
            if buf is None: return
            buf.extend(bytes(socket.readAll()))
            end = buf.find(b"\r\n\r\n")
            if end < 0:
                if len(buf) > 16384: self._respond(socket, 413, {"ok": False, "error": "Headers too large"})
                return
            lines = bytes(buf[:end]).decode("iso-8859-1").split("\r\n")
            parts = lines[0].split(" ")
            if len(parts) != 3 or parts[0] != "POST": raise ValueError("Only POST requests are supported")
            headers = {}
            for line in lines[1:]:
                if ":" in line:
                    key, value = line.split(":", 1)
                    headers[key.strip().lower()] = value.strip()
            if "origin" in headers or not secrets.compare_digest(headers.get("x-krita-mcp-token", ""), self.token):
                self._respond(socket, 403, {"ok": False, "error": "Bridge authentication failed"})
                return
            length = int(headers.get("content-length", "0"))
            if not 0 <= length <= MAX_BODY or end > 16384:
                self._respond(socket, 413, {"ok": False, "error": "Request too large"})
                return
            if len(buf) < end + 4 + length: return
            route = parts[1].lstrip("/")
            ui_read = {"status", "capabilities", "capture", "list_dialogs", "inspect_ui"}
            ui_write = {"click", "drag", "press_key", "type_text", "trigger_action", "set_ui_value", "click_ui", "close_dialog"}
            # Modal Qt event loops can reenter the socket handler while a capture
            # or native operation is on the stack. Inspection/cancel must remain
            # reachable; only native document operations hold the mutation lock.
            if self.busy and route not in ui_read and not (route in ui_write and QApplication.activeModalWidget()):
                self._respond(socket, 409, {"ok": False, "error": "Krita is processing another operation"})
                return
            payload = json.loads(bytes(buf[end + 4:end + 4 + length]).decode("utf-8") or "{}")
            locked = route not in ui_read and route not in ui_write
            if locked: self.busy = True
            try: self._respond(socket, 200, {"ok": True, **self._dispatch(route, payload)})
            finally:
                if locked: self.busy = False
        except Exception as error:
            self._respond(socket, 400, {"ok": False, "error": "{}: {}".format(type(error).__name__, error)})

    def _respond(self, socket, status, payload):
        self.buffers.pop(socket, None)
        data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        header = "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n".format(status, "OK" if status == 200 else "Error", len(data))
        socket.write(header.encode("ascii") + data)
        socket.disconnectFromHost()

    def _window(self):
        window = Krita.instance().activeWindow()
        if not window: raise ValueError("Krita has no active window")
        return window.qwindow()

    def _ui_window(self):
        # All widgets here belong to the Krita process, including its native dialogs.
        return QApplication.activeModalWidget() or QApplication.activePopupWidget() or self._window()

    def _widget_id(self, widget):
        for key, existing in list(self.widgets.items()):
            try:
                if existing == widget: return key
                existing.objectName()
            except RuntimeError: self.widgets.pop(key, None)
        key = str(uuid.uuid4())
        self.widgets[key] = widget
        widget.destroyed.connect(lambda _=None, key=key: self.widgets.pop(key, None))
        return key

    def _widget(self, key):
        widget = self.widgets.get(key)
        if not widget: raise ValueError("Unknown/stale widget ID; inspect_ui again")
        try: widget.objectName()
        except RuntimeError:
            self.widgets.pop(key, None)
            raise ValueError("Widget no longer exists; inspect_ui again")
        return widget

    def _widget_data(self, widget, window):
        point = widget.mapTo(window, QPoint(0, 0))
        data = {"id": self._widget_id(widget), "class": widget.metaObject().className(), "object_name": widget.objectName(),
                "visible": widget.isVisible(), "enabled": widget.isEnabled(), "geometry": {"x": point.x(), "y": point.y(), "width": widget.width(), "height": widget.height()}}
        if widget.accessibleName(): data["accessible_name"] = widget.accessibleName()
        if widget.toolTip(): data["tooltip"] = widget.toolTip()[:500]
        if isinstance(widget, QLineEdit):
            data["value"] = widget.text()[:1000] if widget.echoMode() == QLineEdit.Normal else "[redacted]"
            data["read_only"] = widget.isReadOnly()
        elif isinstance(widget, (QSpinBox, QDoubleSpinBox, QAbstractSlider)):
            data.update(value=widget.value(), minimum=widget.minimum(), maximum=widget.maximum())
        elif isinstance(widget, QComboBox):
            data.update(value=widget.currentText(), current_index=widget.currentIndex(), options=[widget.itemText(i) for i in range(min(widget.count(), 100))])
        elif isinstance(widget, QAbstractButton):
            data["text"] = widget.text()
            if widget.isCheckable(): data["checked"] = widget.isChecked()
        elif isinstance(widget, (QTabWidget, QTabBar)):
            data.update(current_index=widget.currentIndex(), tabs=[widget.tabText(i) for i in range(widget.count())])
        elif isinstance(widget, QListWidget):
            data.update(current_index=widget.currentRow(), items=[widget.item(i).text() for i in range(min(widget.count(), 100))])
        elif hasattr(widget, "text"):
            try: data["text"] = str(widget.text())[:1000]
            except (TypeError, RuntimeError): pass
        return data

    def _ensure_ui_target(self, widget):
        if not widget.isVisible() or not widget.isEnabled(): raise ValueError("Control must be visible and enabled")
        modal, popup = QApplication.activeModalWidget(), QApplication.activePopupWidget()
        if modal and not (widget == modal or modal.isAncestorOf(widget) or (popup and (widget == popup or popup.isAncestorOf(widget)))):
            raise ValueError("A modal dialog is active; background controls cannot be changed")
        if self.busy and not modal: raise ValueError("A native document operation is running; defer UI edits")

    def _inspect_ui(self, p):
        window = self._widget(p["window_id"]) if p.get("window_id") else self._ui_window()
        if not window.isWindow(): raise ValueError("window_id must identify a top-level Krita window")
        count, truncated = [0], [False]
        def walk(widget, depth):
            if count[0] >= p.get("max_nodes", 500):
                truncated[0] = True
                return None
            count[0] += 1
            data = self._widget_data(widget, window)
            if depth < p.get("max_depth", 8):
                data["children"] = [item for item in (walk(child, depth + 1) for child in widget.children() if isinstance(child, QWidget)) if item]
            elif any(isinstance(child, QWidget) for child in widget.children()): truncated[0] = True
            return data
        return {"window_id": self._widget_id(window), "title": window.windowTitle(), "modal": window == QApplication.activeModalWidget(), "tree": walk(window, 0), "nodes": count[0], "truncated": truncated[0]}

    def _queue_ui(self, callback):
        self.last_ui_error = None
        def run():
            try: callback()
            except Exception as error: self.last_ui_error = str(error)
        QTimer.singleShot(0, run)
        return {"dispatched": True, "verify_with": "inspect_ui/capture/status"}

    def _set_ui_value(self, p):
        w, value = self._widget(p["widget_id"]), p["value"]
        self._ensure_ui_target(w)
        if isinstance(w, QLineEdit):
            if w.isReadOnly(): raise ValueError("The field is read-only")
            if not isinstance(value, str): raise ValueError("A text field requires a string")
            def callback():
                w.setText(value)
                w.textEdited.emit(value)
                w.editingFinished.emit()
        elif isinstance(w, (QSpinBox, QDoubleSpinBox, QAbstractSlider)):
            if isinstance(value, bool) or not isinstance(value, (int, float)): raise ValueError("Numeric field requires a number")
            if value < w.minimum() or value > w.maximum(): raise ValueError("Value is outside this control's range")
            if isinstance(w, (QSpinBox, QAbstractSlider)) and int(value) != value: raise ValueError("Integer control requires an integer")
            def callback():
                w.setValue(value if isinstance(w, QDoubleSpinBox) else int(value))
                if isinstance(w, (QSpinBox, QDoubleSpinBox)): w.editingFinished.emit()
        elif isinstance(w, QComboBox):
            if isinstance(value, str):
                index = w.findText(value, Qt.MatchExactly)
                if index < 0:
                    if not w.isEditable(): raise ValueError("No matching combo option")
                    def edit():
                        self._ensure_ui_target(w)
                        w.setEditText(value)
                    return self._queue_ui(edit)
            elif isinstance(value, (int, float)) and not isinstance(value, bool) and int(value) == value: index = int(value)
            else: raise ValueError("Combo requires an option string or integer index")
            if index < 0 or index >= w.count(): raise ValueError("Combo index out of range")
            def callback():
                w.setCurrentIndex(index)
                w.activated[int].emit(index)
                w.activated[str].emit(w.currentText())
        elif isinstance(w, QAbstractButton) and w.isCheckable():
            if not isinstance(value, bool): raise ValueError("Checkbox requires boolean")
            def callback():
                w.setChecked(value)
                w.clicked.emit(w.isChecked())
        elif isinstance(w, (QPlainTextEdit, QTextEdit)):
            if w.isReadOnly() or not isinstance(value, str): raise ValueError("An editable text field and string are required")
            callback = lambda: w.setPlainText(value)
        elif isinstance(w, (QTabWidget, QTabBar, QListWidget)):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value: raise ValueError("Index must be an integer")
            if value < 0 or value >= w.count(): raise ValueError("Index out of range")
            callback = lambda: w.setCurrentRow(int(value)) if isinstance(w, QListWidget) else w.setCurrentIndex(int(value))
        else: raise ValueError("This widget does not support direct values; use a bounded UI action")
        def run():
            self._ensure_ui_target(w)
            callback()
        return self._queue_ui(run)

    def _document_id(self, doc):
        for key, existing in self.documents.items():
            if existing == doc: return key
        key = str(uuid.uuid4())
        self.documents[key] = doc
        return key

    def _doc(self, p=None):
        doc = Krita.instance().activeDocument()
        if not doc: raise ValueError("No active document")
        expected = (p or {}).get("document_id")
        if expected and self._document_id(doc) != expected: raise ValueError("Active document changed; inspect list_documents and activate the intended document")
        return doc

    def _view(self):
        window = Krita.instance().activeWindow()
        view = window.activeView() if window else None
        if not view: raise ValueError("No active canvas view")
        return view

    def _walk(self, node):
        for child in node.childNodes():
            yield child
            yield from self._walk(child)

    def _node(self, doc, ref=None, root=False):
        if root and (ref == "root" or ref == doc.rootNode().uniqueId().toString().strip("{}")): return doc.rootNode()
        if ref is None:
            if not doc.activeNode(): raise ValueError("No active layer")
            return doc.activeNode()
        nodes = list(self._walk(doc.rootNode()))
        matches = [n for n in nodes if n.uniqueId().toString().strip("{}") == str(ref).strip("{}")]
        if not matches: matches = [n for n in nodes if n.name() == str(ref)]
        if len(matches) != 1: raise ValueError("Layer reference missing or ambiguous; use a unique ID from list_layers")
        return matches[0]

    def _editable(self, node):
        current = node
        while current and current.parentNode():
            if current.locked() or not current.visible(): raise ValueError("Target layer or its parent is locked/hidden")
            current = current.parentNode()

    def _finish(self, doc, pixels=True):
        if pixels:
            doc.waitForDone()
            doc.refreshProjection()
            doc.waitForDone()
        doc.setModified(True)

    def _layer_data(self, node, children=False):
        parent = node.parentNode()
        data = {"id": node.uniqueId().toString().strip("{}"), "name": node.name(), "type": node.type(),
                "parent_id": parent.uniqueId().toString().strip("{}") if parent else None,
                "visible": node.visible(), "locked": node.locked(), "opacity": node.opacity() / 255.0,
                "blend_mode": node.blendingMode(), "alpha_locked": node.alphaLocked(), "inherit_alpha": node.inheritAlpha(),
                "bounds": rect_data(node.bounds()), "position": {"x": node.position().x(), "y": node.position().y()}, "color_label": node.colorLabel()}
        if children: data["children"] = [self._layer_data(n, True) for n in node.childNodes()]
        return data

    def _document_data(self, doc):
        active, sel = doc.activeNode(), doc.selection()
        return {"id": self._document_id(doc), "name": doc.name(), "file_name": doc.fileName(), "width": doc.width(), "height": doc.height(), "resolution": doc.resolution(),
                "color_model": doc.colorModel(), "color_depth": doc.colorDepth(), "color_profile": doc.colorProfile(), "modified": doc.modified(),
                "active_layer": active.name() if active else None, "active_layer_id": active.uniqueId().toString().strip("{}") if active else None,
                "top_level_layers": [n.name() for n in doc.topLevelNodes()], "selection": {"x": sel.x(), "y": sel.y(), "width": sel.width(), "height": sel.height()} if sel else None}

    def _metadata(self):
        app, doc = Krita.instance(), Krita.instance().activeDocument()
        window = self._ui_window() if app.activeWindow() else None
        return {"bridge": "ready", "bridge_version": VERSION, "protocol": 2, "krita_version": app.version(), "port": PORT, "window": bool(app.activeWindow()),
                "ui": {"id": self._widget_id(window), "title": window.windowTitle(), "kind": "main" if window == self._window() else "dialog_or_popup", "width": window.width(), "height": window.height(), "device_pixel_ratio": window.devicePixelRatioF()} if window else None,
                "last_ui_error": self.last_ui_error,
                "document": self._document_data(doc) if doc else None, "document_count": len(app.documents())}

    def _capabilities(self):
        return {"version": VERSION, "protocol": 2, "krita_version": Krita.instance().version(), "tools": sorted(SCHEMAS),
                "native_paint": {name: hasattr(Node, name) for name in ("paintAbility", "paintLine", "paintPath", "paintRectangle", "paintEllipse", "paintPolygon")},
                "view_transform": all(hasattr(View, n) for n in ("flakeToImageTransform", "flakeToCanvasTransform")), "stroke_modes": ["uniform", "line_endpoints", "tablet"],
                "limits": {"request_bytes": MAX_BODY, "document_pixels": MAX_PIXELS},
                "notes": ["Drawing coordinates: document pixels. UI coordinates: window logical pixels.", "uniform uses one native brush path at pressure 1; line_endpoints accepts exactly two points.",
                          "tablet sends a continuous Qt tablet event sequence inside the visible canvas; the preset must support pressure.", "Not every scripting mutation is undoable; save .kra checkpoints before destructive edits.",
                          "batch stops on first error; it does not roll back completed commands."]}

    def _rect(self, doc, p, full=True):
        x, y = int(p.get("x", 0)), int(p.get("y", 0))
        w, h = int(p.get("width", doc.width() - x if full else 0)), int(p.get("height", doc.height() - y if full else 0))
        if x < 0 or y < 0 or w < 1 or h < 1 or x + w > doc.width() or y + h > doc.height() or w * h > MAX_PIXELS: raise ValueError("Rectangle must be inside the document and within pixel limits")
        return QRect(x, y, w, h)

    def _path(self, commands):
        path, started = QPainterPath(), False
        for c in commands:
            op = c["op"]
            if op != "M" and not started: raise ValueError("Path must begin with M")
            needed = {"M": ("x", "y"), "L": ("x", "y"), "Q": ("cx", "cy", "x", "y"), "C": ("c1x", "c1y", "c2x", "c2y", "x", "y"), "Z": ()}[op]
            if any(k not in c for k in needed): raise ValueError("Missing coordinates for path command " + op)
            if op == "M": path.moveTo(c["x"], c["y"]); started = True
            elif op == "L": path.lineTo(c["x"], c["y"])
            elif op == "Q": path.quadTo(c["cx"], c["cy"], c["x"], c["y"])
            elif op == "C": path.cubicTo(c["c1x"], c["c1y"], c["c2x"], c["c2y"], c["x"], c["y"])
            else: path.closeSubpath()
        return path

    def _svg(self, text):
        if re.search(r"<!DOCTYPE|<!ENTITY", text, re.I): raise ValueError("SVG must not contain DTD/entities")
        root = ET.fromstring(text)
        for el in root.iter():
            if el.tag.rsplit("}", 1)[-1].lower() in ("script", "foreignobject", "image"): raise ValueError("SVG scripts/foreign objects/images unsupported; use import_image")
            for key, value in el.attrib.items():
                if key.rsplit("}", 1)[-1].lower() == "href" and not value.startswith("#"): raise ValueError("External SVG references unsupported")
                if any(not v.strip(" '\"").startswith("#") for v in re.findall(r"url\(([^)]*)\)", value, re.I)): raise ValueError("External SVG resources unsupported")
        styles = " ".join(root.itertext())
        if "@import" in styles.lower() or any(not v.strip(" '\"").startswith("#") for v in re.findall(r"url\(([^)]*)\)", styles, re.I)): raise ValueError("External SVG styles unsupported")
        return text

    def _attach(self, doc, node, p):
        parent = self._node(doc, p.get("parent", "root"), True)
        mask = node.type() in ("transparencymask", "filtermask", "selectionmask", "colorizemask", "transformmask")
        if mask and (parent == doc.rootNode() or parent.type().endswith("mask")): raise ValueError("Masks need a layer as parent")
        if not mask and parent != doc.rootNode() and parent.type() != "grouplayer": raise ValueError("Parent must be a group/root")
        self._editable(parent)
        above = self._node(doc, p["above"]) if p.get("above") else None
        if above and above.parentNode() != parent: raise ValueError("above must belong to the destination parent")
        if not parent.addChildNode(node, above): raise RuntimeError("Could not attach layer")
        doc.setActiveNode(node)
        self._finish(doc)
        return self._layer_data(node)

    def _brush(self):
        v = self._view()
        preset = v.currentBrushPreset()
        preset_id = next((str(key) for key, r in Krita.instance().resources("preset").items() if preset and r.name() == preset.name() and r.filename() == preset.filename()), None)
        return {"preset": preset.name() if preset else None, "preset_id": preset_id, "size": v.brushSize(), "opacity": v.paintingOpacity(), "flow": v.paintingFlow(), "rotation": v.brushRotation(), "eraser": v.eraserMode(),
                "pattern": v.currentPattern().name() if v.currentPattern() else None, "gradient": v.currentGradient().name() if v.currentGradient() else None,
                "blend_mode": v.currentBlendingMode(), "alpha_lock": v.globalAlphaLock(),
                "pressure_enabled": bool(v.disablePressure()) if self.pressure_flag_enables else not v.disablePressure(), "raw_pressure_flag": v.disablePressure(),
                "foreground": v.foregroundColor().colorForCanvas(v.canvas()).name(), "background": v.backgroundColor().colorForCanvas(v.canvas()).name()}

    def _canvas_widget(self):
        window = self._window()
        areas = [area for area in window.findChildren(QMdiArea) if area.activeSubWindow()]
        scope = areas[0].activeSubWindow() if len(areas) == 1 else window
        matches = [w for w in scope.findChildren(QWidget) if w.isVisible() and w.metaObject().className() in ("KisOpenGLCanvas2", "KisQPainterCanvas")]
        if len(matches) != 1: raise ValueError("Cannot uniquely locate the active native canvas; activate one document view")
        return matches[0]

    def _view_data(self):
        v = self._view()
        c = v.canvas()
        center = c.preferredCenter()
        data = {"zoom": c.zoomLevel(), "rotation": c.rotation(), "mirror": c.mirror(), "center_x": center.x(), "center_y": center.y(), "coordinate_units": "document pixels"}
        if hasattr(v, "flakeToImageTransform"):
            inv, valid = v.flakeToImageTransform().inverted()
            if valid:
                t = inv * v.flakeToCanvasTransform()
                data["image_to_canvas"] = [t.m11(), t.m12(), t.m21(), t.m22(), t.dx(), t.dy()]
        try:
            w = self._canvas_widget()
            origin = w.mapTo(self._window(), QPoint(0, 0))
            data["canvas_widget"] = {"x": origin.x(), "y": origin.y(), "width": w.width(), "height": w.height(), "device_pixel_ratio": w.devicePixelRatioF()}
        except ValueError: pass
        return data

    def _tablet(self, doc, points, duration):
        v, w = self._view(), self._canvas_widget()
        brush, preset = self._brush(), v.currentBrushPreset()
        foreground, background = v.foregroundColor(), v.backgroundColor()
        pattern, gradient = v.currentPattern(), v.currentGradient()
        inv, valid = v.flakeToImageTransform().inverted()
        if not valid: raise ValueError("Cannot invert the canvas transform")
        transform = inv * v.flakeToCanvasTransform()
        locations = [transform.map(QPointF(p["x"], p["y"])) for p in points]
        if any(not QRectF(w.rect()).adjusted(1, 1, -1, -1).contains(pt) for pt in locations): raise ValueError("Tablet points outside visible canvas; change set_view or use native paint_path")
        action = Krita.instance().action("KritaShape/KisToolBrush")
        if not action: raise ValueError("Freehand brush tool unavailable")
        action.trigger()
        self._window().activateWindow()
        w.setFocus(Qt.OtherFocusReason)
        QApplication.sendEvent(w, QEvent(QEvent.Enter))
        QApplication.processEvents(QEventLoop.ExcludeUserInputEvents)
        def send(kind, pt, p, index, release=False, hover=False):
            event = QTabletEvent(kind, pt, QPointF(w.mapToGlobal(pt.toPoint())), QTabletEvent.Stylus, QTabletEvent.Pen,
                0.0 if release else p.get("pressure", 1.0), int(p.get("tilt_x", 0)), int(p.get("tilt_y", 0)), 0.0, p.get("rotation", 0.0), 0, Qt.NoModifier, 0xC0DE,
                Qt.LeftButton if kind in (QEvent.TabletPress, QEvent.TabletRelease) else Qt.NoButton, Qt.NoButton if release or hover else Qt.LeftButton)
            event.setTimestamp(int(time.monotonic() * 1000))
            QApplication.sendEvent(QApplication.instance() if kind in (QEvent.TabletEnterProximity, QEvent.TabletLeaveProximity) else w, event)
        interval = max(1, round(duration / (len(points) - 1)))
        def tick():
            loop = QEventLoop()
            QTimer.singleShot(interval, loop.quit)
            loop.exec_()
        try:
            send(QEvent.TabletEnterProximity, locations[0], points[0], 0, True, True)
            send(QEvent.TabletMove, locations[0], points[0], 0, True, True)
            tick()
            # Switching to a new virtual pen restores its per-device defaults.
            # Restore the requested preset/settings after the harmless hover.
            action.trigger()
            v.setCurrentBrushPreset(preset)
            if pattern: v.setCurrentPattern(pattern)
            if gradient: v.setCurrentGradient(gradient)
            v.setBrushSize(brush["size"])
            v.setPaintingOpacity(brush["opacity"])
            v.setPaintingFlow(brush["flow"])
            v.setBrushRotation(brush["rotation"])
            v.setEraserMode(brush["eraser"])
            v.setCurrentBlendingMode(brush["blend_mode"])
            v.setGlobalAlphaLock(brush["alpha_lock"])
            v.setDisablePressure(brush["raw_pressure_flag"])
            v.setForeGroundColor(foreground)
            v.setBackGroundColor(background)
            QApplication.processEvents(QEventLoop.ExcludeUserInputEvents)
            send(QEvent.TabletPress, locations[0], points[0], 0)
            if os.name == "nt":
                # Krita on Windows arms eatOneMousePress for the OS-synthesized
                # pen click. sendEvent has no OS companion, so consume that exact
                # suppressed click now, while all mouse events remain blocked.
                self._send_mouse(w, QEvent.MouseButtonPress, locations[0].toPoint(), Qt.LeftButton, Qt.LeftButton)
                self._send_mouse(w, QEvent.MouseButtonRelease, locations[0].toPoint(), Qt.LeftButton, Qt.NoButton)
            for i in range(1, len(points)):
                tick()
                if Krita.instance().activeDocument() != doc: raise ValueError("Active document changed during the pen stroke")
                send(QEvent.TabletMove, locations[i], points[i], i)
        finally:
            send(QEvent.TabletRelease, locations[-1], points[-1], len(points), True)
            send(QEvent.TabletLeaveProximity, locations[-1], points[-1], len(points), True, True)
            QApplication.sendEvent(w, QEvent(QEvent.Leave))
        self._finish(doc)
        return {"painted": True, "mode": "tablet", "points": len(points), "native_brush": True}

    def _node_image(self, node, rect):
        if node.colorModel() != "RGBA" or node.colorDepth() != "U8": raise ValueError("Layer preview requires RGBA/U8; use document preview for other color spaces")
        if node.colorProfile() not in ("sRGB-elle-V2-srgbtrc.icc", "sRGB built-in", "sRGB IEC61966-2.1"): raise ValueError("Raw layer preview requires a standard sRGB profile; use the color-managed document preview")
        data = node.projectionPixelData(rect.x(), rect.y(), rect.width(), rect.height())
        return QImage(bytes(data), rect.width(), rect.height(), rect.width() * 4, QImage.Format_ARGB32).copy()

    def _shapes(self, node):
        if node.type() != "vectorlayer": raise ValueError("Target must be a vector layer")
        def walk(shapes):
            for s in shapes:
                yield s
                if hasattr(s, "children"): yield from walk(s.children())
        result = []
        for s in walk(node.shapes()):
            key = next((k for k, item in self.shape_ids.items() if item == s), None) or str(uuid.uuid4())
            self.shape_ids[key] = s
            result.append((key, s))
        return result

    def _dispatch(self, route, p):
        if route not in SCHEMAS or route == "launch": raise ValueError("Unknown bridge route: " + route)
        validate(p, SCHEMAS[route])
        app = Krita.instance()
        modal_safe = {"status", "capabilities", "capture", "list_dialogs", "inspect_ui", "set_ui_value", "click_ui", "close_dialog", "click", "drag", "press_key", "type_text", "trigger_action", "list_documents", "list_layers", "list_resources", "get_brush", "get_view", "sample_color", "canvas_preview", "list_shapes", "list_filters", "list_actions"}
        if QApplication.activeModalWidget() and route not in modal_safe:
            raise ValueError("A Krita dialog is open; inspect_ui and resolve/cancel it before changing the document")
        if route == "status": return self._metadata()
        if route == "capabilities": return self._capabilities()
        if route == "capture": return {"metadata": self._metadata(), "png_base64": png_data(self._ui_window().grab().toImage())}
        if route == "list_dialogs":
            modal, popup = QApplication.activeModalWidget(), QApplication.activePopupWidget()
            windows = [w for w in QApplication.topLevelWidgets() if w != self._window() and (w.isVisible() or w in (modal, popup)) and (isinstance(w, QDialog) or w == popup)]
            return {"dialogs": [{"id": self._widget_id(w), "title": w.windowTitle(), "class": w.metaObject().className(), "modal": w == modal, "visible": w.isVisible(), "width": w.width(), "height": w.height()} for w in windows], "active_modal_id": self._widget_id(modal) if modal else None}
        if route == "inspect_ui": return self._inspect_ui(p)
        if route == "set_ui_value": return self._set_ui_value(p)
        if route == "click_ui":
            w = self._widget(p["widget_id"])
            self._ensure_ui_target(w)
            if not isinstance(w, QAbstractButton): raise ValueError("click_ui currently targets buttons; use set_ui_value or coordinate click for other widgets")
            def click():
                self._ensure_ui_target(w)
                w.click()
            return self._queue_ui(click)
        if route == "close_dialog":
            w = self._widget(p["window_id"]) if p.get("window_id") else QApplication.activeModalWidget() or QApplication.activePopupWidget()
            if not w or not w.isVisible() or not (isinstance(w, QDialog) or w == QApplication.activePopupWidget()): raise ValueError("Target must be a visible Krita dialog or current popup, never a main window")
            self._ensure_ui_target(w)
            if p.get("action", "cancel") == "cancel":
                def cancel():
                    self._ensure_ui_target(w)
                    (w.reject if isinstance(w, QDialog) else w.close)()
                return self._queue_ui(cancel)
            candidates = []
            for box in w.findChildren(QDialogButtonBox):
                for button in box.buttons():
                    if button.isVisible() and button.isEnabled() and box.buttonRole(button) in (QDialogButtonBox.AcceptRole, QDialogButtonBox.YesRole): candidates.append(button)
            if len(candidates) == 1:
                button = candidates[0]
                def accept():
                    self._ensure_ui_target(button)
                    button.click()
                return self._queue_ui(accept)
            if candidates: raise ValueError("Multiple acceptance buttons; choose click_ui explicitly: " + json.dumps([{"id": self._widget_id(b), "text": b.text()} for b in candidates], ensure_ascii=False))
            raise ValueError("No enabled Accept/Yes button; inspect_ui and click the actual validation button")
        if route == "list_documents":
            live = app.documents()
            self.documents = {k: d for k, d in self.documents.items() if any(d == item for item in live)}
            return {"documents": [self._document_data(d) for d in live], "active_id": self._document_id(app.activeDocument()) if app.activeDocument() else None}
        if route == "open_document":
            src = p["path"]
            if not os.path.isabs(src) or not os.path.isfile(src) or os.path.splitext(src)[1].lower() not in (".kra", ".ora", ".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".psd", ".svg"): raise ValueError("Requires an existing absolute image/document path")
            doc = app.openDocument(src)
            if not doc: raise RuntimeError("Krita could not open the document")
            app.activeWindow().addView(doc)
            doc.waitForDone()
            return {"document": self._document_data(doc)}
        if route in ("activate_document", "close_document"):
            docs = [d for d in app.documents() if self._document_id(d) == p["document_id"]]
            if len(docs) != 1: raise ValueError("Document ID is no longer open")
            doc = docs[0]
            if route == "close_document":
                if doc.modified() and not p.get("discard", False): raise ValueError("Unsaved changes: save first or explicitly request discard=true")
                if p.get("discard", False): doc.setModified(False)
                if not doc.close(): raise RuntimeError("Document did not close")
                return {"closed": True, "document_id": p["document_id"]}
            views = [v for v in app.views() if v.document() == doc]
            if views:
                views[0].window().activate()
                views[0].window().showView(views[0])
            else: app.activeWindow().addView(doc)
            return {"document": self._document_data(doc)}
        if route == "list_resources":
            resources = app.resources(p.get("type", "preset"))
            items = sorted(((str(key), r) for key, r in resources.items() if p.get("query", "").casefold() in r.name().casefold()), key=lambda item: item[1].name().casefold())
            offset, limit = p.get("offset", 0), p.get("limit", 50)
            return {"total": len(items), "offset": offset, "resources": [{"id": key, "name": r.name(), "filename": r.filename()} for key, r in items[offset:offset + limit]]}
        if route == "list_actions":
            query = p.get("query", "").casefold()
            items = sorted((a for a in app.actions() if query in (a.objectName() + " " + a.text()).casefold()), key=lambda a: a.objectName())
            offset, limit = p.get("offset", 0), p.get("limit", 100)
            return {"total": len(items), "actions": [{"id": a.objectName(), "text": a.text(), "enabled": a.isEnabled(), "checked": a.isChecked()} for a in items[offset:offset + limit]]}
        if route == "list_filters":
            names = [n for n in app.filters() if p.get("query", "").casefold() in n.casefold()]
            filters = []
            for name in names[:p.get("limit", 100)]:
                filter_object = app.filter(name)
                config = filter_object.configuration()
                scalar = {key: value for key, value in config.properties().items() if isinstance(value, (str, bool, int, float)) and (not isinstance(value, float) or math.isfinite(value))}
                filters.append({"id": name, "configuration": scalar})
            return {"total": len(names), "filters": filters}
        if route in ("click", "drag", "press_key", "type_text", "trigger_action", "undo", "redo"): return self._ui(route, p)
        if route == "create_document":
            if p["width"] * p["height"] > MAX_PIXELS: raise ValueError("Document exceeds pixel budget")
            doc = app.createDocument(p["width"], p["height"], p["name"], p.get("color_model", "RGBA"), p.get("color_depth", "U8"), p.get("profile", ""), p.get("resolution", 300))
            if not doc: raise RuntimeError("Document creation failed")
            app.activeWindow().addView(doc)
            doc.waitForDone()
            return {"created": True, "document": self._document_data(doc)}
        doc = self._doc(p)
        if route == "resize_document":
            if p["width"] * p["height"] > MAX_PIXELS: raise ValueError("Document exceeds pixel budget")
            op = p["operation"]
            if op == "canvas": doc.resizeImage(p.get("x", 0), p.get("y", 0), p["width"], p["height"])
            elif op == "crop": doc.crop(p.get("x", 0), p.get("y", 0), p["width"], p["height"])
            else:
                strategy = p.get("filter", "Bicubic")
                if strategy not in app.filterStrategies(): raise ValueError("Unsupported resampling filter")
                doc.scaleImage(p["width"], p["height"], p.get("resolution", round(doc.xRes())), p.get("resolution", round(doc.yRes())), strategy)
            if "resolution" in p and op != "scale":
                doc.setXRes(p["resolution"])
                doc.setYRes(p["resolution"])
            self._finish(doc)
            return {"document": self._document_data(doc)}
        if route == "set_guides":
            config = doc.guidesConfig()
            if "horizontal" in p: config.setHorizontalGuides(p["horizontal"])
            if "vertical" in p: config.setVerticalGuides(p["vertical"])
            if "visible" in p: config.setVisible(p["visible"])
            if "locked" in p: config.setLocked(p["locked"])
            doc.setGuidesConfig(config)
            self._finish(doc, False)
            return {"horizontal": config.horizontalGuides(), "vertical": config.verticalGuides(), "visible": config.visible(), "locked": config.locked()}
        if route == "list_layers": return {"document_id": self._document_id(doc), "order": "bottom_to_top", "root_id": doc.rootNode().uniqueId().toString().strip("{}"), "layers": [self._layer_data(n, True) for n in doc.rootNode().childNodes()]}
        if route in ("create_layer", "add_paint_layer"):
            kind = p.get("type", "paintlayer")
            if kind == "transparencymask":
                node = doc.createTransparencyMask(p["name"])
                selection = Selection()
                selection.select(0, 0, doc.width(), doc.height(), 255)
                node.setSelection(selection)
            elif kind in ("filllayer", "filterlayer", "clonelayer", "filtermask", "selectionmask"): node = self._special_layer(doc, kind, p)
            elif kind == "vectorlayer": node = doc.createVectorLayer(p["name"])
            elif kind == "grouplayer": node = doc.createGroupLayer(p["name"])
            else: node = doc.createNode(p["name"], kind)
            return {"created": True, "layer": self._attach(doc, node, p)}
        if route == "set_layer":
            n = self._node(doc, p["layer"])
            for field, setter in {"name": "setName", "visible": "setVisible", "locked": "setLocked", "blend_mode": "setBlendingMode", "alpha_locked": "setAlphaLocked", "inherit_alpha": "setInheritAlpha", "color_label": "setColorLabel"}.items():
                if field in p: getattr(n, setter)(p[field])
            if "opacity" in p: n.setOpacity(round(p["opacity"] * 255))
            if "fill_color" in p or "pattern" in p:
                if n.type() != "filllayer": raise ValueError("fill_color/pattern require a fill layer")
                name, info = self._generator(doc, p)
                n.setGenerator(name, info)
            if "filter" in p or "filter_configuration" in p:
                if n.type() not in ("filterlayer", "filtermask"): raise ValueError("filter settings require a filter layer or filter mask")
                n.setFilter(self._filter(p.get("filter") or n.filter().name(), p.get("filter_configuration", {}), n.filter() if "filter" not in p else None))
            doc.setActiveNode(n)
            self._finish(doc)
            return {"layer": self._layer_data(n)}
        if route == "duplicate_layer":
            n = self._node(doc, p["layer"])
            copy = n.duplicate()
            if not copy: raise RuntimeError("Layer duplication failed")
            if "name" in p: copy.setName(p["name"])
            parent = "root" if n.parentNode() == doc.rootNode() else n.parentNode().uniqueId().toString().strip("{}")
            return {"layer": self._attach(doc, copy, {"parent": parent, "above": n.uniqueId().toString().strip("{}")})}
        if route == "move_layer":
            n = self._node(doc, p["layer"])
            self._editable(n)
            ancestor = self._node(doc, p["parent"], True)
            while ancestor:
                if ancestor == n: raise ValueError("Cannot move a layer inside itself/its descendants")
                ancestor = ancestor.parentNode()
            if p.get("above") and self._node(doc, p["above"]) == n: raise ValueError("Cannot place a layer above itself")
            return {"layer": self._attach(doc, n, p)}
        if route == "remove_layer":
            n = self._node(doc, p["layer"])
            self._editable(n)
            if not n.remove(): raise RuntimeError("Layer removal failed")
            self._finish(doc)
            return {"removed": True}
        if route == "transform_layer":
            n = self._node(doc, p["layer"])
            self._editable(n)
            if "width" in p and n.bounds().isEmpty(): raise ValueError("Cannot scale an empty layer")
            if n.type() not in ("paintlayer", "grouplayer", "vectorlayer"): raise ValueError("Only paint/group/vector layers support this transform endpoint")
            if ("width" in p) != ("height" in p): raise ValueError("Scale requires width and height")
            if "width" in p:
                if p["width"] * p["height"] > MAX_PIXELS: raise ValueError("Scale exceeds pixel budget")
                strategy = p.get("filter", "Bicubic")
                if strategy not in app.filterStrategies(): raise ValueError("Unsupported scaling filter")
                n.scaleNode(QPointF(p.get("origin_x", 0), p.get("origin_y", 0)), p["width"], p["height"], strategy)
                doc.waitForDone()
            if "rotation" in p: n.rotateNode(math.radians(p["rotation"])); doc.waitForDone()
            if "x" in p or "y" in p: n.move(int(p.get("x", n.position().x())), int(p.get("y", n.position().y())))
            self._finish(doc)
            return {"layer": self._layer_data(n)}
        if route == "get_brush": return self._brush()
        if route == "set_brush":
            v, resources, colors = self._view(), {}, {}
            for field in ("preset", "pattern", "gradient"):
                if field in p:
                    matches = [r for key, r in app.resources(field).items() if str(key) == str(p[field]) or r.name() == str(p[field])]
                    if len(matches) != 1: raise ValueError("Resource missing/ambiguous; choose ID/exact name from list_resources")
                    resources[field] = matches[0]
            for field in ("foreground", "background"):
                if field in p:
                    color = QColor(p[field])
                    if not color.isValid(): raise ValueError("Invalid color")
                    colors[field] = ManagedColor.fromQColor(color, v.canvas())
            for field, setter in (("preset", "setCurrentBrushPreset"), ("pattern", "setCurrentPattern"), ("gradient", "setCurrentGradient")):
                if field in resources: getattr(v, setter)(resources[field])
            for field, setter in (("size", "setBrushSize"), ("opacity", "setPaintingOpacity"), ("flow", "setPaintingFlow"), ("rotation", "setBrushRotation"), ("eraser", "setEraserMode")):
                if field in p: getattr(v, setter)(p[field])
            if "pressure_enabled" in p: v.setDisablePressure(p["pressure_enabled"] if self.pressure_flag_enables else not p["pressure_enabled"])
            if "blend_mode" in p: v.setCurrentBlendingMode(p["blend_mode"])
            if "alpha_lock" in p: v.setGlobalAlphaLock(p["alpha_lock"])
            for field, setter in (("foreground", "setForeGroundColor"), ("background", "setBackGroundColor")):
                if field in colors: getattr(v, setter)(colors[field])
            return self._brush()
        if route in ("paint_path", "paint_stroke", "paint_shape"): return self._paint(doc, route, p)
        if route == "set_selection": return self._set_selection(doc, p)
        if route == "modify_selection":
            sel, op, radius = doc.selection(), p["operation"], p.get("radius", 1)
            if op == "clear": doc.setSelection(None)
            else:
                if not sel: raise ValueError("No selection")
                if op == "invert": sel.invert()
                elif op == "grow": sel.grow(radius, radius)
                elif op == "shrink": sel.shrink(radius, radius, False)
                elif op == "feather": sel.feather(radius)
                doc.setSelection(sel)
            self._finish(doc, False)
            return {"selection": self._document_data(doc)["selection"]}
        if route == "get_view": return self._view_data()
        if route == "set_view":
            c = self._view().canvas()
            if ("center_x" in p) != ("center_y" in p): raise ValueError("Center requires both coordinates")
            if p.get("fit"):
                action = app.action("zoom_to_fit")
                if not action: raise ValueError("zoom_to_fit unavailable")
                action.trigger()
            if "zoom" in p: c.setZoomLevel(p["zoom"])
            if "rotation" in p: c.setRotation(p["rotation"])
            if "mirror" in p: c.setMirror(p["mirror"])
            if "center_x" in p: c.setPreferredCenter(QPointF(p["center_x"], p["center_y"]))
            return self._view_data()
        if route in ("canvas_preview", "sample_color"):
            doc.waitForDone()
            if route == "sample_color":
                colors = []
                for point in p["points"]:
                    r = self._rect(doc, {**point, "width": 1, "height": 1})
                    im = self._node_image(self._node(doc, p["layer"]), r) if p.get("layer") else doc.projection(r.x(), r.y(), 1, 1)
                    color = im.pixelColor(0, 0)
                    colors.append({"x": point["x"], "y": point["y"], "color": color.name(), "rgba": [color.red(), color.green(), color.blue(), color.alpha()]})
                return {"colors": colors}
            r = self._rect(doc, p)
            im = self._node_image(self._node(doc, p["layer"]), r) if p.get("layer") else doc.projection(r.x(), r.y(), r.width(), r.height())
            limit = p.get("max_size", 1600)
            if max(im.width(), im.height()) > limit: im = im.scaled(limit, limit, Qt.KeepAspectRatio, Qt.SmoothTransformation)
            return {"metadata": {"document_id": self._document_id(doc), "crop": rect_data(r), "preview_width": im.width(), "preview_height": im.height(), "scale_x": im.width() / r.width(), "scale_y": im.height() / r.height()}, "png_base64": png_data(im)}
        if route in ("add_svg_layer", "add_vector_layer", "import_image"): return self._import(doc, route, p)
        if route == "list_shapes":
            sx, sy = doc.xRes() / 72.0, doc.yRes() / 72.0
            return {"units": "document pixels", "shapes": [{"id": key, "name": s.name(), "type": s.type(), "visible": s.visible(), "x": s.position().x() * sx, "y": s.position().y() * sy,
                "bounds": {"x": s.boundingBox().x() * sx, "y": s.boundingBox().y() * sy, "width": s.boundingBox().width() * sx, "height": s.boundingBox().height() * sy}} for key, s in self._shapes(self._node(doc, p["layer"]))]}
        if route == "set_shape":
            n = self._node(doc, p["layer"])
            self._editable(n)
            shapes = dict(self._shapes(n))
            if p["shape_id"] not in shapes: raise ValueError("Shape ID stale; inspect list_shapes")
            s = shapes[p["shape_id"]]
            if s.geometryProtected(): raise ValueError("Shape geometry is protected")
            if "width" in p or "height" in p or "rotation" in p: raise ValueError("Use transform_layer for vector scaling/rotation on this build")
            if any(k in p for k in ("fill", "stroke", "stroke_width")):
                s, new_id = self._restyle_shape(doc, n, p["shape_id"], s, p)
                p = {**p, "shape_id": new_id}
            if "name" in p: s.setName(p["name"])
            if "visible" in p: s.setVisible(p["visible"])
            if "x" in p or "y" in p: s.setPosition(QPointF(p.get("x", s.position().x() * doc.xRes() / 72) * 72 / doc.xRes(), p.get("y", s.position().y() * doc.yRes() / 72) * 72 / doc.yRes()))
            s.update()
            self._finish(doc)
            return {"updated": True, "shape_id": p["shape_id"]}
        if route == "select_by": return self._select_by(doc, p)
        if route == "fill_selection": return self._fill_selection(doc, p)
        if route == "merge_layers": return self._merge(doc, p)
        if route == "export_layers": return self._export_layers(doc, p)
        if route == "apply_filter":
            n = self._node(doc, p.get("layer"))
            self._editable(n)
            if n.type() != "paintlayer": raise ValueError("Destructive filtering currently requires a paint layer")
            if doc.selection(): raise ValueError("This filter API acts on the rectangular region, not a selection; clear the selection or duplicate the intended pixels first")
            if p["filter"] not in app.filters(): raise ValueError("Unknown filter; inspect list_filters")
            f = app.filter(p["filter"])
            config = f.configuration()
            for key, value in p.get("configuration", {}).items():
                if key not in config.properties(): raise ValueError("Unknown filter setting: " + key)
                config.setProperty(key, value)
            f.setConfiguration(config)
            r = self._rect(doc, p)
            f.apply(n, r.x(), r.y(), r.width(), r.height())
            self._finish(doc)
            return {"applied": True, "filter": p["filter"], "layer": self._layer_data(n)}
        if route in ("save_as", "export_as"): return self._save(doc, route, p)
        if route == "batch":
            forbidden = {"export_layers", "batch", "launch", "open_document", "close_document", "activate_document", "create_document", "save_as", "export_as", "capture", "canvas_preview", "click", "drag", "press_key", "type_text", "trigger_action", "list_dialogs", "inspect_ui", "set_ui_value", "click_ui", "close_dialog"}
            for cmd in p["commands"]:
                if cmd["tool"] in forbidden or cmd["tool"] not in SCHEMAS: raise ValueError("Unsupported tool inside batch: " + cmd["tool"])
                validate(cmd.get("arguments", {}), SCHEMAS[cmd["tool"]])
            results = []
            for index, cmd in enumerate(p["commands"]):
                try:
                    args = dict(cmd.get("arguments", {}))
                    if "document_id" in SCHEMAS[cmd["tool"]].get("properties", {}): args.setdefault("document_id", self._document_id(doc))
                    results.append({"index": index, "tool": cmd["tool"], "result": self._dispatch(cmd["tool"], args)})
                except Exception as error: return {"completed": len(results), "failed_index": index, "error": str(error), "results": results, "rolled_back": False}
            return {"completed": len(results), "results": results, "rolled_back": False}
        raise ValueError("Route not implemented: " + route)

    # ---- 0.3.0 additions -------------------------------------------------
    def _qcolor(self, text):
        color = QColor(text)
        if not color.isValid(): raise ValueError("Invalid color")
        return color

    def _resource(self, kind, ref):
        matches = [r for key, r in Krita.instance().resources(kind).items() if str(key) == str(ref) or r.name() == str(ref)]
        if len(matches) != 1: raise ValueError("Resource missing/ambiguous; choose ID/exact name from list_resources")
        return matches[0]

    def _generator(self, doc, p):
        info = InfoObject()
        if p.get("pattern"):
            info.setProperty("pattern", self._resource("pattern", p["pattern"]).name())
            return "pattern", info
        if not p.get("fill_color"): raise ValueError("Fill layers need fill_color or pattern")
        managed = ManagedColor.fromQColor(self._qcolor(p["fill_color"]))
        info.setProperty("color", managed.toXML())
        return "color", info

    def _filter(self, name, settings, base=None):
        app = Krita.instance()
        if name not in app.filters(): raise ValueError("Unknown filter; inspect list_filters")
        f = base or app.filter(name)
        config = f.configuration()
        for key, value in settings.items():
            if key not in config.properties(): raise ValueError("Unknown filter setting: " + key)
            config.setProperty(key, value)
        f.setConfiguration(config)
        return f

    def _whole_or_active_selection(self, doc, use_selection):
        if use_selection and doc.selection(): return doc.selection().duplicate()
        sel = Selection()
        sel.select(0, 0, doc.width(), doc.height(), 255)
        return sel

    def _special_layer(self, doc, kind, p):
        name = p["name"]
        if kind == "filllayer":
            generator, info = self._generator(doc, p)
            node = doc.createFillLayer(name, generator, info, self._whole_or_active_selection(doc, p.get("use_selection", False)))
        elif kind == "filterlayer":
            if not p.get("filter"): raise ValueError("filterlayer requires filter")
            node = doc.createFilterLayer(name, self._filter(p["filter"], p.get("filter_configuration", {})), self._whole_or_active_selection(doc, p.get("use_selection", False)))
        elif kind == "clonelayer":
            if not p.get("source"): raise ValueError("clonelayer requires source")
            node = doc.createCloneLayer(name, self._node(doc, p["source"]))
        elif kind == "filtermask":
            if not p.get("filter"): raise ValueError("filtermask requires filter")
            if not p.get("parent"): raise ValueError("filtermask requires parent (the layer it adjusts)")
            node = doc.createFilterMask(name, self._filter(p["filter"], p.get("filter_configuration", {})), self._whole_or_active_selection(doc, p.get("use_selection", False)))
        else:
            if not p.get("parent"): raise ValueError("selectionmask requires parent")
            node = doc.createSelectionMask(name)
            node.setSelection(self._whole_or_active_selection(doc, True))
        if not node: raise RuntimeError("Krita could not create " + kind)
        return node

    def _native_export(self, doc, dst):
        app = Krita.instance()
        before_app, before_doc = app.batchmode(), doc.batchmode()
        app.setBatchmode(True); doc.setBatchmode(True)
        try:
            ok = doc.exportImage(dst, InfoObject())
            doc.waitForDone()
        finally:
            app.setBatchmode(before_app); doc.setBatchmode(before_doc)
        if not ok: raise RuntimeError("Krita export failed for " + os.path.splitext(dst)[1])

    def _plain_bytes(self, image, bytes_per_pixel):
        bits = image.constBits()
        bits.setsize(image.byteCount())
        raw, line, width = bytes(bits), image.bytesPerLine(), image.width() * bytes_per_pixel
        if line == width: return raw
        return b"".join(raw[row * line:row * line + width] for row in range(image.height()))

    def _source_image(self, doc, p):
        doc.waitForDone()
        if p.get("sample", "layer") == "image": im = doc.projection(0, 0, doc.width(), doc.height())
        else: im = self._node_image(self._node(doc, p.get("layer")), QRect(0, 0, doc.width(), doc.height()))
        return im.convertToFormat(QImage.Format_ARGB32)

    def _apply_selection(self, doc, sel, p):
        if p.get("grow", 0) > 0: sel.grow(p["grow"], p["grow"])
        elif p.get("grow", 0) < 0: sel.shrink(-p["grow"], -p["grow"], False)
        if p.get("feather", 0): sel.feather(p["feather"])
        mode, existing = p.get("mode", "replace"), doc.selection()
        if existing and mode != "replace":
            {"add": existing.add, "subtract": existing.subtract, "intersect": existing.intersect}[mode](sel)
            sel = existing
        elif not existing and mode in ("subtract", "intersect"): raise ValueError("No existing selection for subtract/intersect")
        doc.setSelection(sel)
        self._finish(doc, False)
        return self._document_data(doc)["selection"]

    def _select_by(self, doc, p):
        w, h, method = doc.width(), doc.height(), p["method"]
        if w * h > MAX_PIXELS: raise ValueError("Document exceeds pixel budget")
        im = self._source_image(doc, p)
        raw = self._plain_bytes(im, 4)
        alpha = raw[3::4]
        if method == "layer_alpha":
            if p.get("soft"): mask = alpha
            else:
                t = p.get("threshold", 1)
                mask = alpha.translate(bytes(255 if v >= t else 0 for v in range(256)))
        else:
            if p.get("color"): target = self._qcolor(p["color"])
            elif "x" in p and "y" in p:
                if not (0 <= p["x"] < w and 0 <= p["y"] < h): raise ValueError("Seed point outside the document")
                target = im.pixelColor(p["x"], p["y"])
            else: raise ValueError("color_range/magic_wand need color or x/y")
            if method == "magic_wand" and not ("x" in p and "y" in p): raise ValueError("magic_wand needs a seed x/y")
            rgb = im.convertToFormat(QImage.Format_RGB32)
            painter = QPainter(rgb)
            painter.setCompositionMode(QPainter.CompositionMode_Difference)
            painter.fillRect(rgb.rect(), QColor(target.red(), target.green(), target.blue()))
            painter.end()
            diff = self._plain_bytes(rgb, 4)
            tol = p.get("tolerance", 32)
            near = bytes(255 if v <= tol else 0 for v in range(256))
            opaque = bytes(255 if v > 0 else 0 for v in range(256)) if target.alpha() > 0 else bytes(255 if v == 0 else 0 for v in range(256))
            n = w * h
            acc = int.from_bytes(alpha.translate(opaque), "little")
            for channel in (0, 1, 2): acc &= int.from_bytes(diff[channel::4].translate(near), "little")
            mask = acc.to_bytes(n, "little")
            if method == "magic_wand":
                if n > 32 * 1024 * 1024: raise ValueError("magic_wand is limited to 32 Mi-pixel documents")
                mask = self._flood(bytearray(mask), w, h, p["x"], p["y"])
        sel = Selection()
        sel.setPixelData(QByteArray(bytes(mask)), 0, 0, w, h)
        if sel.width() == 0 or sel.height() == 0:
            if p.get("mode", "replace") == "replace": raise ValueError("No pixels matched; adjust tolerance/threshold or the source layer")
        return {"selection": self._apply_selection(doc, sel, p), "method": method}

    def _flood(self, mask, w, h, x, y):
        out = bytearray(w * h)
        if not mask[y * w + x]: return bytes(out)
        stack = [(x, y)]
        while stack:
            sx, sy = stack.pop()
            row = sy * w
            if out[row + sx] or not mask[row + sx]: continue
            left = sx
            while left > 0 and mask[row + left - 1] and not out[row + left - 1]: left -= 1
            right = sx
            while right < w - 1 and mask[row + right + 1] and not out[row + right + 1]: right += 1
            out[row + left:row + right + 1] = b"\xff" * (right - left + 1)
            for ny in (sy - 1, sy + 1):
                if 0 <= ny < h:
                    nrow, i, inside = ny * w, left, False
                    while i <= right:
                        ok = mask[nrow + i] and not out[nrow + i]
                        if ok and not inside: stack.append((i, ny))
                        inside = ok
                        i += 1
        return bytes(out)

    def _fill_selection(self, doc, p):
        n = self._node(doc, p.get("layer"))
        self._editable(n)
        if n.type() != "paintlayer": raise ValueError("fill_selection targets a paint layer")
        doc.setActiveNode(n)
        app, v, source = Krita.instance(), self._view(), p.get("source", "foreground")
        action_name = {"foreground": "fill_selection_foreground_color", "color": "fill_selection_foreground_color", "background": "fill_selection_background_color", "pattern": "fill_selection_pattern", "clear": "clear"}[source]
        action = app.action(action_name)
        if not action: raise ValueError("Krita action unavailable: " + action_name)
        previous = v.foregroundColor()
        if source == "color":
            if not p.get("color"): raise ValueError("source=color needs color")
            v.setForeGroundColor(ManagedColor.fromQColor(self._qcolor(p["color"]), v.canvas()))
        try:
            if not action.isEnabled(): raise ValueError("Fill action disabled for this layer/selection")
            action.trigger()
            doc.waitForDone()
        finally:
            if source == "color": v.setForeGroundColor(previous)
        self._finish(doc)
        return {"filled": True, "source": source, "selection": self._document_data(doc)["selection"], "layer": self._layer_data(n)}

    def _merge(self, doc, p):
        op = p["operation"]
        if op == "flatten_image":
            doc.flatten()
            self._finish(doc)
            return {"merged": True, "layers": [self._layer_data(x) for x in doc.topLevelNodes()]}
        n = self._node(doc, p.get("layer"))
        self._editable(n)
        if op == "merge_down":
            parent = n.parentNode()
            ids = [c.uniqueId() for c in parent.childNodes()]
            if n.uniqueId() not in ids or ids.index(n.uniqueId()) == 0: raise ValueError("No layer below to merge into")
            count = len(ids)
            merged = n.mergeDown()
            self._finish(doc)
            if len(parent.childNodes()) >= count: raise RuntimeError("Merge down failed")
            merged = merged or doc.activeNode()
            return {"merged": True, "layer": self._layer_data(merged)}
        doc.setActiveNode(n)
        action = Krita.instance().action("flatten_layer")
        if not action or not action.isEnabled(): raise ValueError("flatten_layer unavailable for this layer")
        action.trigger()
        self._finish(doc)
        active = doc.activeNode()
        return {"merged": True, "layer": self._layer_data(active) if active else None}

    def _export_layers(self, doc, p):
        folder = p["folder"]
        if not os.path.isabs(folder): raise ValueError("folder must be absolute")
        os.makedirs(folder, exist_ok=True)
        nodes = [self._node(doc, r) for r in p["layers"]] if p.get("layers") else list(doc.topLevelNodes())
        ext = "." + p.get("format", "png")
        doc.waitForDone()
        out, used = [], set()
        for index, node in enumerate(nodes, 1):
            if not node.visible() and not p.get("include_hidden") and not p.get("layers"): continue
            safe = re.sub(r'[\\/:*?"<>|\s]+', "_", node.name()).strip("._") or "layer"
            name = "{:02d}_{}{}".format(index, safe, ext)
            dst = os.path.join(folder, name)
            if os.path.exists(dst) and not p.get("overwrite"): raise ValueError("Destination exists; user authorization required before overwrite=true: " + dst)
            if dst in used: raise ValueError("Duplicate output name: " + name)
            used.add(dst)
            bounds = node.bounds() if p.get("trim") else QRect(0, 0, doc.width(), doc.height())
            if bounds.isEmpty():
                out.append({"layer": node.name(), "skipped": "empty"}); continue
            app = Krita.instance()
            before = app.batchmode()
            app.setBatchmode(True)
            try:
                if ext == ".png" and node.colorModel() == "RGBA" and node.colorDepth() == "U8":
                    data = node.projectionPixelData(bounds.x(), bounds.y(), bounds.width(), bounds.height())
                    im = QImage(bytes(data), bounds.width(), bounds.height(), bounds.width() * 4, QImage.Format_ARGB32).copy()
                    im.setDotsPerMeterX(round(doc.xRes() / 0.0254)); im.setDotsPerMeterY(round(doc.yRes() / 0.0254))
                    ok = im.save(dst, "PNG")
                else: ok = node.save(dst, doc.xRes(), doc.yRes(), InfoObject(), bounds)
            finally: app.setBatchmode(before)
            if not ok or not os.path.isfile(dst): raise RuntimeError("Layer export failed: " + node.name())
            out.append({"layer": node.name(), "id": node.uniqueId().toString().strip("{}"), "path": dst, "bounds": rect_data(bounds), "bytes": os.path.getsize(dst)})
        return {"exported": len([o for o in out if "path" in o]), "files": out}

    def _restyle_shape(self, doc, layer, key, shape, p):
        try: svg = shape.toSvg(True, False)
        except TypeError: svg = shape.toSvg()
        if not svg or "<" not in svg: raise RuntimeError("Shape could not be serialized")
        el = ET.fromstring("<g xmlns='http://www.w3.org/2000/svg'>" + svg + "</g>")
        target = next((c for c in el.iter() if c is not el and c.tag.rsplit("}", 1)[-1] in ("path", "rect", "ellipse", "circle", "polygon", "polyline", "line", "text", "g")), None)
        if target is None: raise ValueError("Unsupported shape type for style edits")
        style = dict(item.split(":", 1) for item in target.attrib.get("style", "").split(";") if ":" in item)
        style = {k.strip(): v.strip() for k, v in style.items()}
        pt = 72.0 / doc.xRes()
        for field, attr in (("fill", "fill"), ("stroke", "stroke")):
            if field in p:
                target.set(attr, p[field]); style.pop(attr, None)
        if "stroke_width" in p:
            target.set("stroke-width", repr(p["stroke_width"] * pt)); style.pop("stroke-width", None)
        if style: target.set("style", ";".join(k + ":" + v for k, v in style.items()))
        else: target.attrib.pop("style", None)
        ET.register_namespace("", "http://www.w3.org/2000/svg")
        inner = "".join(re.sub(r'\sxmlns="http://www.w3.org/2000/svg"', "", ET.tostring(c, encoding="unicode")) for c in el)
        wpt, hpt = doc.width() * 72.0 / doc.xRes(), doc.height() * 72.0 / doc.yRes()
        wrapped = "<svg xmlns='http://www.w3.org/2000/svg' width='{0}pt' height='{1}pt' viewBox='0 0 {0} {1}'>{2}</svg>".format(wpt, hpt, inner)
        z = shape.zIndex() if hasattr(shape, "zIndex") else None
        name, visible = shape.name(), shape.visible()
        added = layer.addShapesFromSvg(wrapped)
        if not added: raise RuntimeError("Restyled shape could not be re-imported: " + wrapped[:900])
        new = added[0]
        shape.remove()
        self.shape_ids.pop(key, None)
        new.setName(name or "")
        new.setVisible(visible)
        if z is not None and hasattr(new, "setZIndex"): new.setZIndex(z)
        new_key = str(uuid.uuid4())
        self.shape_ids[new_key] = new
        return new, new_key

    def _paint(self, doc, route, p):
        n = self._node(doc, p.get("layer"))
        self._editable(n)
        doc.setActiveNode(n)
        if not hasattr(n, "paintAbility") or n.paintAbility() != "PAINT": raise ValueError("Layer/preset is not paintable by native brush engine")
        stroke, fill = p.get("stroke", "ForegroundColor"), p.get("fill", "None")
        if route == "paint_path": n.paintPath(self._path(p["commands"]), stroke, fill)
        elif route == "paint_stroke":
            points, mode = p["points"], p.get("pressure_mode", "uniform")
            if mode == "tablet": return self._tablet(doc, points, p.get("duration_ms", 500))
            if mode == "line_endpoints":
                if len(points) != 2: raise ValueError("line_endpoints requires exactly two points; use tablet for continuous pressure")
                n.paintLine(QPoint(round(points[0]["x"]), round(points[0]["y"])), QPoint(round(points[1]["x"]), round(points[1]["y"])), points[0].get("pressure", 1), points[1].get("pressure", 1))
            else:
                if any(pt.get("pressure", 1) != 1 for pt in points): raise ValueError("uniform native path requires pressure=1; use tablet for variable pressure")
                path = QPainterPath(QPointF(points[0]["x"], points[0]["y"]))
                for i in range(len(points) - 1):
                    a, b = points[i], points[i + 1]
                    if p.get("smoothing", "catmull_rom") == "none": path.lineTo(b["x"], b["y"])
                    else:
                        prev, nxt = points[max(0, i - 1)], points[min(len(points) - 1, i + 2)]
                        path.cubicTo(a["x"] + (b["x"] - prev["x"]) / 6, a["y"] + (b["y"] - prev["y"]) / 6, b["x"] - (nxt["x"] - a["x"]) / 6, b["y"] - (nxt["y"] - a["y"]) / 6, b["x"], b["y"])
                n.paintPath(path, "ForegroundColor", "None")
        elif p["shape"] == "polygon":
            if len(p.get("points", [])) < 3: raise ValueError("Polygon requires at least three points")
            n.paintPolygon([QPointF(pt["x"], pt["y"]) for pt in p["points"]], stroke, fill)
        else:
            if not all(key in p for key in ("x", "y", "width", "height")): raise ValueError("Shape requires x/y/width/height")
            r = QRectF(p["x"], p["y"], p["width"], p["height"])
            if p["shape"] == "ellipse": n.paintEllipse(r, stroke, fill)
            else: n.paintRectangle(r, stroke, fill)
        self._finish(doc)
        return {"painted": True, "mode": p.get("pressure_mode", "native"), "layer": self._layer_data(n)}

    def _set_selection(self, doc, p):
        if p["shape"] == "none":
            doc.setSelection(None)
            return {"selection": None}
        sel = Selection()
        if p["shape"] == "all": sel.select(0, 0, doc.width(), doc.height(), 255)
        elif p["shape"] == "rectangle":
            r = self._rect(doc, p, False)
            sel.select(r.x(), r.y(), r.width(), r.height(), 255)
        else:
            path = QPainterPath()
            if p["shape"] == "ellipse": path.addEllipse(QRectF(self._rect(doc, p, False)))
            else:
                points = p.get("points", [])
                if len(points) < 3: raise ValueError("Selection polygon requires at least three points")
                path.moveTo(points[0]["x"], points[0]["y"])
                for pt in points[1:]: path.lineTo(pt["x"], pt["y"])
                path.closeSubpath()
            r = path.boundingRect().toAlignedRect().intersected(doc.bounds())
            if r.isEmpty() or r.width() * r.height() > MAX_PIXELS: raise ValueError("Invalid selection size")
            im = QImage(r.size(), QImage.Format_ARGB32)
            im.fill(Qt.black)
            painter = QPainter(im)
            painter.setRenderHint(QPainter.Antialiasing)
            painter.translate(-r.x(), -r.y())
            painter.fillPath(path, Qt.white)
            painter.end()
            gray = im.convertToFormat(QImage.Format_Grayscale8)
            bits = gray.bits()
            bits.setsize(gray.byteCount())
            raw = bytes(bits)
            packed = b"".join(raw[row * gray.bytesPerLine():row * gray.bytesPerLine() + gray.width()] for row in range(gray.height()))
            sel.setPixelData(QByteArray(packed), r.x(), r.y(), r.width(), r.height())
        if p.get("feather", 0): sel.feather(p["feather"])
        mode, existing = p.get("mode", "replace"), doc.selection()
        if existing and mode != "replace":
            {"add": existing.add, "subtract": existing.subtract, "intersect": existing.intersect}[mode](sel)
            sel = existing
        elif not existing and mode in ("subtract", "intersect"): raise ValueError("No existing selection for subtract/intersect")
        doc.setSelection(sel)
        self._finish(doc, False)
        return {"selection": self._document_data(doc)["selection"]}

    def _import(self, doc, route, p):
        if route == "add_vector_layer":
            svg = self._svg(p["svg"])
            n = doc.createVectorLayer(p["name"])
            self._attach(doc, n, p)
            shapes = n.addShapesFromSvg(svg)
            if not shapes:
                n.remove()
                raise ValueError("SVG contained no importable vector shapes")
            self._finish(doc)
            return {"layer": self._layer_data(n), "shape_count": len(shapes)}
        if doc.colorModel() != "RGBA" or doc.colorDepth() != "U8": raise ValueError("Raster import requires an RGBA/U8 document")
        if doc.colorProfile() not in ("sRGB-elle-V2-srgbtrc.icc", "sRGB built-in", "sRGB IEC61966-2.1"): raise ValueError("Raster import currently requires a standard sRGB profile to preserve imported colors")
        x, y = p.get("x", 0), p.get("y", 0)
        if route == "import_image":
            src = p["path"]
            if not os.path.isabs(src) or not os.path.isfile(src) or os.path.splitext(src)[1].lower() not in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"): raise ValueError("Requires an existing absolute raster image path")
            from PyQt5.QtGui import QColorSpace, QImageReader
            reader = QImageReader(src)
            reader.setAutoTransform(True)
            size = reader.size()
            if size.isValid() and size.width() * size.height() > MAX_PIXELS: raise ValueError("Source image exceeds pixel budget")
            im = reader.read()
            if im.isNull(): raise ValueError("Image decoding failed")
            if im.colorSpace().isValid(): im = im.convertedToColorSpace(QColorSpace(QColorSpace.SRgb))
            if ("width" in p) != ("height" in p): raise ValueError("Import scale requires width and height")
            if "width" in p:
                if p["width"] * p["height"] > MAX_PIXELS: raise ValueError("Import exceeds pixel budget")
                im = im.scaled(p["width"], p["height"], Qt.IgnoreAspectRatio, Qt.SmoothTransformation)
            name = p.get("name", os.path.basename(src))
        else:
            renderer = QSvgRenderer(QByteArray(self._svg(p["svg"]).encode("utf-8")))
            if not renderer.isValid(): raise ValueError("Invalid SVG")
            im = QImage(doc.width(), doc.height(), QImage.Format_ARGB32)
            im.fill(Qt.transparent)
            painter = QPainter(im)
            renderer.render(painter)
            painter.end()
            name = p["name"]
        if im.width() * im.height() > MAX_PIXELS: raise ValueError("Image exceeds pixel budget")
        n = doc.createNode(name, "paintlayer")
        if not n.setPixelData(image_bytes(im), int(x), int(y), im.width(), im.height()): raise RuntimeError("Writing image pixels failed")
        return {"layer": self._attach(doc, n, p)}

    def _save(self, doc, route, p):
        dst, ext = p["path"], os.path.splitext(p["path"])[1].lower()
        if not os.path.isabs(dst) or ext not in ((".kra",) if route == "save_as" else (".png", ".jpg", ".jpeg", ".psd", ".tif", ".tiff", ".webp", ".ora")): raise ValueError("Save/export requires an absolute path with a supported extension")
        if os.path.exists(dst) and not p.get("overwrite", False): raise ValueError("Destination exists; user authorization required before overwrite=true")
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        doc.waitForDone()
        if route == "save_as":
            if not doc.saveAs(dst): raise RuntimeError("Krita saveAs failed")
        elif ext in (".psd", ".tif", ".tiff", ".webp", ".ora"):
            self._native_export(doc, dst)
        else:
            # Rendered 8-bit display export; .kra preserves the original document color space/depth.
            im = doc.projection(0, 0, doc.width(), doc.height())
            if ext in (".jpg", ".jpeg"):
                bg = QImage(im.size(), QImage.Format_RGB32)
                bg.fill(Qt.white)
                painter = QPainter(bg)
                painter.drawImage(0, 0, im)
                painter.end()
                im = bg
            im.setDotsPerMeterX(round(doc.xRes() / 0.0254))
            im.setDotsPerMeterY(round(doc.yRes() / 0.0254))
            if not im.save(dst, "PNG" if ext == ".png" else "JPEG", 95): raise RuntimeError("Image export failed")
        if not os.path.isfile(dst) or os.path.getsize(dst) == 0: raise RuntimeError("Output missing or empty")
        return {"saved" if route == "save_as" else "exported": True, "path": os.path.abspath(dst), "bytes": os.path.getsize(dst)}

    def _target_at(self, x, y):
        window, point = self._ui_window(), QPoint(round(x), round(y))
        if not window.rect().contains(point): raise ValueError("UI coordinates must be inside Krita")
        target = window.childAt(point) or window
        return target, target.mapFrom(window, point)

    def _ui(self, route, p):
        if route not in ("undo", "redo"):
            if route == "trigger_action" and QApplication.activeModalWidget(): raise ValueError("Resolve the current modal with dialog controls before invoking global actions")
            if route == "press_key": self._press_key(p["key"], True)
            if route == "trigger_action":
                action = Krita.instance().action(p["action"])
                if not action or not action.isEnabled(): raise ValueError("Unknown/disabled Krita action: " + p["action"])
            if route == "click": self._target_at(p["x"], p["y"])
            if route == "drag":
                self._target_at(p["from_x"], p["from_y"])
                self._target_at(p["to_x"], p["to_y"])
            # A modal action may enter QDialog.exec(). Reply first so further bridge
            # calls can inspect and operate that dialog through its nested event loop.
            return self._queue_ui(lambda: self._ui_now(route, p))
        return self._ui_now(route, p)

    def _ui_now(self, route, p):
        app = Krita.instance()
        if route in ("trigger_action", "undo", "redo"):
            name = p["action"] if route == "trigger_action" else "edit_" + route
            action = app.action(name)
            if not action or not action.isEnabled(): raise ValueError("Unknown/disabled Krita action: " + name)
            action.trigger()
            if app.activeDocument(): app.activeDocument().waitForDone()
            return {"triggered": True, "action": name}
        if route == "type_text":
            target = QApplication.focusWidget() or self._ui_window()
            self._ensure_ui_target(target)
            if target.window() not in QApplication.topLevelWidgets(): raise ValueError("Focus is outside Krita")
            event = QInputMethodEvent()
            event.setCommitString(p["text"])
            QApplication.sendEvent(target, event)
            return {"typed": True, "characters": len(p["text"])}
        if route == "press_key":
            self._press_key(p["key"])
            return {"pressed": True}
        if route == "click":
            target, point = self._target_at(p["x"], p["y"])
            target.setFocus(Qt.OtherFocusReason)
            QApplication.sendEvent(target, QEvent(QEvent.Enter))
            button = {"left": Qt.LeftButton, "right": Qt.RightButton, "middle": Qt.MiddleButton}[p.get("button", "left")]
            for index in range(p.get("count", 1)):
                self._send_mouse(target, QEvent.MouseButtonDblClick if index == 1 else QEvent.MouseButtonPress, point, button, button)
                self._send_mouse(target, QEvent.MouseButtonRelease, point, button, Qt.NoButton)
            return {"clicked": True}
        if route == "drag":
            target, start = self._target_at(p["from_x"], p["from_y"])
            target.setFocus(Qt.OtherFocusReason)
            QApplication.sendEvent(target, QEvent(QEvent.Enter))
            self._target_at(p["to_x"], p["to_y"])
            end = target.mapFrom(self._ui_window(), QPoint(round(p["to_x"]), round(p["to_y"])))
            self._send_mouse(target, QEvent.MouseButtonPress, start, Qt.LeftButton, Qt.LeftButton)
            try:
                steps = max(2, min(250, p.get("duration_ms", 250) // 10))
                for i in range(1, steps + 1):
                    t = i / steps
                    pt = QPoint(round(start.x() + (end.x() - start.x()) * t), round(start.y() + (end.y() - start.y()) * t))
                    self._send_mouse(target, QEvent.MouseMove, pt, Qt.NoButton, Qt.LeftButton)
            finally: self._send_mouse(target, QEvent.MouseButtonRelease, end, Qt.LeftButton, Qt.NoButton)
            if app.activeDocument(): app.activeDocument().waitForDone()
            return {"dragged": True}
        raise ValueError("Unknown UI route")

    def _press_key(self, chord, dry_run=False):
        parts = [s.strip() for s in chord.split("+") if s.strip()]
        if not parts: raise ValueError("Empty key chord")
        modifiers = Qt.NoModifier
        for part in parts[:-1]:
            modifier = {"ctrl": Qt.ControlModifier, "control": Qt.ControlModifier, "alt": Qt.AltModifier, "shift": Qt.ShiftModifier}.get(part.lower())
            if modifier is None: raise ValueError("Unsupported/system key modifier")
            modifiers |= modifier
        name = parts[-1]
        aliases = {"return": "Return", "enter": "Return", "escape": "Escape", "esc": "Escape", "tab": "Tab", "backspace": "Backspace", "delete": "Delete", "space": "Space", "left": "Left", "right": "Right", "up": "Up", "down": "Down", "home": "Home", "end": "End", "pageup": "PageUp", "pagedown": "PageDown"}
        if name.lower() in aliases: key = getattr(Qt, "Key_" + aliases[name.lower()])
        elif re.fullmatch(r"F(?:[1-9]|1[0-2])", name.upper()): key = getattr(Qt, "Key_" + name.upper())
        elif len(name) == 1: key = ord(name.upper())
        else: raise ValueError("Unsupported/system key")
        target = QApplication.focusWidget() or self._ui_window()
        self._ensure_ui_target(target)
        if target.window() not in QApplication.topLevelWidgets(): raise ValueError("Focus is outside Krita")
        if dry_run: return
        for kind in (QEvent.KeyPress, QEvent.KeyRelease): QApplication.sendEvent(target, QKeyEvent(kind, key, modifiers, name if len(name) == 1 else ""))

    def _send_mouse(self, target, kind, point, button, buttons):
        event = QMouseEvent(kind, QPointF(point), QPointF(target.mapToGlobal(point)), button, buttons, Qt.NoModifier)
        event.setTimestamp(int(time.monotonic() * 1000))
        QApplication.sendEvent(target, event)
