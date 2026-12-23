# AI 辅助（Page Auto Bottom）

当前版本：2.0.62 · Chrome Manifest V3 · MIT

面向 ChatGPT 和 Gemini 网页的本地浏览器辅助工具。ChatGPT 支持按窗口启停、自动滚动、可调心跳、异常恢复和上下文接续；两个站点共用本地派发、停止、模型及模式切换、消息读取通道。仅在获得用户授权的任务范围内使用。

## 安装与使用

1. 下载或克隆仓库。
2. 打开 chrome://extensions/，启用开发者模式。
3. 加载已解压的扩展程序，选择仓库根目录。
4. 打开 ChatGPT，通过扩展弹窗设置功能、心跳和提示词。默认不开启全部窗口。

可选本地桥接：使用 Node.js 22 或更新版本，在仓库根目录执行 `node bridge/server.mjs`，然后使用 `node bridge/cli.mjs` 查看命令。桥接仅监听本机，配置及令牌不得上传或共享。无需桥接时不要启动服务。

## Gemini 网页与本地通道

仅在 https://gemini.google.com/ 生效。使用独立的 Gemini 全局开关，默认开启，对全部 Gemini 标签页生效；开启后，识别工具使用确认及“允许 Gemini 共享信息来完成任务”等授权卡片，优先选择“始终允许”，否则选择“允许”。允许与拒绝按钮须位于同一张真实卡片内，正文示例不作为授权按钮。最新回答结束后，识别独立一行或一句的“继续”（可带引号），以及“请回复继续”“回复：继续”等明确续发请求。先统一全半角、零宽字符、空格、换行、加粗、反引号、常见引号及繁简体，再把 Desktop Commander Remote Mcp 工具提及当作命令附加信息处理；“回复 @Desktop Commander Remote Mcp 继续”和“回复继续 @Desktop Commander Remote Mcp”等顺序均可识别，工具提及的大小写与空白不影响判定。明确的“无需回复继续”“不要继续”、明确标注的示例或历史引用及“我会继续执行”等普通叙述不触发，单纯解释“继续”这个词也不触发。命中后自动发送一次“继续 @Desktop Commander Remote Mcp”，并以页面新增消息确认发送。此开关与 ChatGPT 窗口启停互不联动。

最新回复若明确说明当前会话未挂载、未接入或未启用 Desktop Commander Remote MCP，也会补发同一条带工具提及的继续消息。同一条实际用户任务仅补发一次；辅助自身的继续消息不会重新获得补发机会。再次收到未挂载提示时会提示检查工具连接，即使同时出现“请回复继续”也不循环发送。新的实际用户指令才开启下一次机会。明确的历史、示例、条件说明、已恢复状态或禁止补发不触发。补发成功只表示消息已经发送，工具是否恢复须由后续页面和实际工具调用确认。

Gemini 与 ChatGPT 使用同一个本机 Bridge、认证和命令通道，不需要另起服务。每台机器保留自己的 bridge-config.json，勿复制令牌。CLI 支持：

- 查看 Gemini 标签：node bridge/cli.mjs list --provider gemini
- 查看当前模型、模式和菜单：node bridge/cli.mjs inspect --tab TAB_ID --open-menu
- 新建任务并派发文件内容：node bridge/cli.mjs dispatch --provider gemini --kind dev --page-mode work --model Neon --text-file TASK_FILE
- 向已有标签派发：node bridge/cli.mjs send --tab TAB_ID --text "消息内容"
- 切换模型：node bridge/cli.mjs set-model --tab TAB_ID --model "4 Neon"
- 切换对话／任务模式：node bridge/cli.mjs set-mode --tab TAB_ID --mode chat 或 --mode work
- 读取消息：node bridge/cli.mjs read --tab TAB_ID --last 3；增量读取使用 --since MESSAGE_ID
- 等待回答／停止回答：node bridge/cli.mjs wait --tab TAB_ID；node bridge/cli.mjs stop --tab TAB_ID

模型从当前页面菜单读取，不写死模型 ID；模型和模式切换失败时不继续发送。没有指定模式时，Gemini 保留当前模式。页面已进入不提供模式切换入口的对话时，切模式会明确返回错误，应在新对话选择模式。已有草稿不会被派发覆盖；发送只点击一次，未取得新用户消息回执时明确返回未确认，避免重复派发。停止操作同时阻止当前轮自动续发，下一次用户消息或显式派发恢复正常。

--auto-continue 对 Gemini 操作上述全局开关；GPT 的 --tier 和 --effort 不用于 Gemini。完整参数见 node bridge/cli.mjs --help。

## Gemini Agent 定时发送

在扩展面板中单独开启「Gemini Agent 定时发送」，设置 1–86400 秒的间隔和自定义文字。仅在 https://gemini.google.com/agent 页面运行，与 Gemini 自动允许/续发开关、ChatGPT 窗口和心跳设置相互独立。每轮发送前检查生成状态及输入框；正在生成或存在草稿时顺延/跳过，不覆盖用户输入。发送未获页面回执时不自动重复点击。

## 权限与数据

扩展使用 storage、unlimitedStorage、alarms、tabs、scripting，以及 chatgpt.com、gemini.google.com 和 127.0.0.1 的访问权限。上下文接续可能在本地保存对话文本，并向 ChatGPT 提交接续内容；可选桥接可在本机传递任务数据。详见 [隐私政策](PRIVACY.md)。

## 开发

无需构建扩展。修改后在扩展管理页重新加载。使用 Node.js 的 --check 检查 JS/MJS 文件语法。

[English](README_EN.md) · [更新记录](CHANGELOG.md) · [许可证](LICENSE)
