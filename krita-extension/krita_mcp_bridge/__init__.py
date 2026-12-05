import os
import traceback

_base = os.environ.get("KRITA_MCP_STATE")
if not _base:
    _base = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "krita-mcp")
os.makedirs(_base, exist_ok=True)
_log_path = os.path.join(_base, "plugin-load.log")

try:
    from krita import Krita
    from .bridge import KritaMcpBridgeExtension
    Krita.instance().addExtension(KritaMcpBridgeExtension(Krita.instance()))
    with open(_log_path, "a", encoding="utf-8") as _handle:
        _handle.write("Krita MCP Bridge loaded.\n")
except Exception:
    with open(_log_path, "a", encoding="utf-8") as _handle:
        _handle.write(traceback.format_exc() + "\n")
    raise
