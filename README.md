# AI 辅助（Page Auto Bottom）

当前版本：2.0.25.13 · Chrome Manifest V3 · MIT

面向 ChatGPT 对话的本地浏览器辅助工具，支持按窗口启停、自动滚动、可调心跳、异常恢复和上下文接续。仅在获得用户授权的任务范围内使用。

## 安装与使用

1. 下载或克隆仓库。
2. 打开 chrome://extensions/，启用开发者模式。
3. 加载已解压的扩展程序，选择仓库根目录。
4. 打开 ChatGPT，通过扩展弹窗设置功能、心跳和提示词。默认不开启全部窗口。

可选本地桥接：使用 Node.js 22 或更新版本，在仓库根目录执行 `node bridge/server.mjs`，然后使用 `node bridge/cli.mjs` 查看命令。桥接仅监听本机，配置及令牌不得上传或共享。无需桥接时不要启动服务。

## 权限与数据

扩展使用 storage、unlimitedStorage、alarms、tabs、scripting，以及 chatgpt.com 和 127.0.0.1 的访问权限。上下文接续可能在本地保存对话文本，并向 ChatGPT 提交接续内容；可选桥接可在本机传递任务数据。详见 [隐私政策](PRIVACY.md)。

## 开发

无需构建扩展。修改后在扩展管理页重新加载。使用 Node.js 的 --check 检查 JS/MJS 文件语法。

[English](README_EN.md) · [更新记录](CHANGELOG.md) · [许可证](LICENSE)
