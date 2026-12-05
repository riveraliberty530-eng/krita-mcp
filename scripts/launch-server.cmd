@echo off
setlocal
if defined KRITA_MCP_NODE (
  "%KRITA_MCP_NODE%" "%~dp0server.mjs" %*
) else (
  node "%~dp0server.mjs" %*
)
exit /b %ERRORLEVEL%
