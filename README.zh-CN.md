[English](README.md) | [简体中文](README.zh-CN.md)

# Krita MCP

![Krita MCP 在 Krita 5.3.3 里绘制的画面](docs/screenshot.png)

![同一次调用里继续画出的形状](docs/demo.gif)

https://github.com/riveraliberty530-eng/krita-mcp

English: a local [Model Context Protocol](https://modelcontextprotocol.io) server that lets Grok, and any other MCP client, draw in [Krita](https://krita.org). The server speaks stdio JSON-RPC. A Python extension inside Krita accepts commands only from `127.0.0.1` and checks a random local token. There is no shell, no arbitrary Python endpoint, and no cloud credential in this repository.

Krita MCP 是给 Grok 和其他 MCP 客户端用的本机绘画桥。Agent 可以查看画布、用 Krita 原生笔刷和图层作画、处理选区和对话框，并保存 KRA 或导出图片。控制引擎 0.4.0，桥接协议沿用已在 Krita 5.3 上验收过的工具面。

## 它能做什么

- 原生笔刷贝塞尔路径、平滑线条、形状填色，以及连续数位笔压力、倾斜和旋转。
- 笔刷预设、颜色、大小、流量、不透明度、擦除、图案、渐变和混合模式。
- 文档与图层编号、分组、蒙版、复制、移动、缩放和旋转。
- 选区、填充、填充层、滤镜层、滤镜蒙版、克隆层，以及合并与拼合。
- 可编辑 SVG、栅格导入、画布视图、参考线、裁切和重采样。
- 窗口截图、画布预览、取色、滤镜、动作检索，以及按控件编号操作对话框。
- 保存 KRA，并导出 PNG、JPEG、PSD、TIFF、WebP、ORA 或逐图层文件。

复杂文字、动画和一部分专用工具仍在 Krita 自己的界面里完成。成图质量取决于构图和逐步看图，不取决于工具数量。

## 环境

- Windows，Krita 5，并在 Krita 里启用 Python 插件。验收记录来自 Krita 5.3.3。
- Node.js 18 或更新版本。Grok 直接调用系统里的 `node`，不依赖任何专有运行时。
- 可选环境变量：
  - `KRITA_PATH`：`krita.exe` 的绝对路径。未设置时会查找 Program Files 和 `PATH`。
  - `KRITA_MCP_STATE`：凭证和预览图目录。默认是 `%LOCALAPPDATA%\krita-mcp`。
  - `KRITA_MCP_IMAGE`：默认 `path`。预览写成 PNG，结果里给出 `image_path`，避免把大段 base64 塞进 Grok 的工具回传。设为 `inline` 时同时返回 MCP 图片块。

## 安装 Krita 扩展

先保存作品并关闭 Krita，再在仓库根目录执行：

```powershell
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-krita-extension.ps1
```

安装器只复制 `krita_mcp_bridge`，并在 Krita 未运行时写入 `enable_krita_mcp_bridge=true`。它不会删除或修改其他 Python 插件。

这个扩展监听 `127.0.0.1:43177`。如果 Krita 里还启用了另一个占用同一端口的桥，请在 Python Plugin Manager 里停掉其中一个，再启动 Krita。

## 接到 Grok

在本仓库目录打开 Grok 时，会读取 [`.grok/config.toml`](.grok/config.toml)。也可以把绝对路径写进用户配置：

```powershell
grok mcp add krita-mcp -- powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "$PWD\scripts\launch-server.ps1"
```

服务器名是 `krita-mcp`。Grok 里的工具名是 `krita-mcp__status`、`krita-mcp__canvas_preview` 这种形式。画布预览请读返回的 `image_path`，需要看细节时把 `max_size` 降到约 768，或裁一块局部。

Cursor 使用 [`.cursor/mcp.json`](.cursor/mcp.json)。其他客户端使用仓库根目录的 [`.mcp.json`](.mcp.json)。如果客户端不从仓库目录启动，把 `scripts/server.mjs` 换成克隆后的绝对路径。

自检不需要打开 Krita：

```powershell
node .\scripts\server.mjs --self-test
```

带上正在运行的桥时，可以执行 `node .\scripts\smoke-test.mjs`。集成测试会创建自己的文档；不要在手绘过程中并行运行。

## 使用边界

桥只接受回环地址上的 POST，并要求本地随机凭证。凭证写在状态目录的 `token.txt`，由扩展在首次启动时生成，不会进入 git。来自浏览器的请求带 `Origin` 时会被拒绝。密码框文本在检查界面时会被打码。

保存和导出默认不覆盖已有文件。`overwrite=true` 只是执行参数，不代表已经获得同意。部分脚本修改进不了 Krita 的撤销历史，破坏性操作前先另存一份 KRA。命令超时后结果未知，不要自动重放。批处理遇到错误就停止，也不会回滚已经完成的步骤。

原生路径没有逐点压力。连续压感需要可见画布和支持压力的预设。单图层原始预览和栅格导入限定标准 sRGB 的 RGBA/U8。魔棒限制在 32 Mi 像素以内。

## 仓库里有什么

这个目录只放 Krita MCP。三个客户端配置描述的是同一个服务，因为 Grok、插件和 Cursor 各读各的文件。

| 路径 | 作用 |
| --- | --- |
| `scripts/server.mjs` | MCP 服务，无第三方依赖 |
| `scripts/launch-server.ps1` | Windows 启动器，负责找到 Node.js |
| `scripts/install-krita-extension.ps1` | 只安装本扩展，不改其他 Krita 插件 |
| `krita-extension/krita_mcp_bridge/` | 装进 Krita 的 Python 扩展 |
| `skills/krita-mcp/` | 给 Grok 的绘画流程说明 |
| `.grok/config.toml` | 在本仓库目录打开 Grok 时加载 |
| `.mcp.json` | 插件清单和通用 MCP 客户端 |
| `.cursor/mcp.json` | Cursor |
| `examples/botanical-study.mjs` | 用原生笔刷画一张分层植物习作 |
| `tests/` | 需要本机 Krita 的验收脚本 |

绘画流程和参数说明见 `skills/krita-mcp/references/control-api.md`。

## 许可

[MIT](LICENSE)。
