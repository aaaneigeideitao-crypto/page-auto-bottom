# 隐私政策 / Privacy Policy

更新日期：2026-12-17 · 适用版本：2.0.62

本扩展面向 ChatGPT 和 Gemini 网页，使用 Chrome 本地存储保存设置、窗口及任务状态。ChatGPT 上下文接续和恢复功能可能读取、保存对话文本并将接续内容提交给 ChatGPT。请勿在包含不适合接续的敏感信息的对话中开启这些功能。

Gemini 自动允许与续发使用独立的全局开关，仅在 gemini.google.com 运行，在浏览器本地识别工具使用或信息共享授权卡片并点击“允许”或“始终允许”。最新回答结束后，若出现独立的“继续”（可带引号），或“请回复继续”等明确续发请求（统一常见格式及 Desktop Commander Remote Mcp 工具提及），会向当前 Gemini 对话提交“继续 @Desktop Commander Remote Mcp”；明确否定、明确标注的示例或历史引用不触发。当最新回复明确说明当前会话未挂载 Desktop Commander Remote MCP 时，也会补发上述消息。同一实际用户任务只补发一次；辅助续发不会重新获得补发机会。本地会话存储保存已处理回答和任务的标识及摘要，用于避免重复续发或重复补发。“始终允许”的后续权限范围由 Gemini 页面决定，可关闭此功能停止后续自动操作。

Gemini Agent 定时发送使用另一个独立开关，仅在 gemini.google.com/agent 页面按用户设置的间隔提交用户自定义文字；间隔和文字保存在 Chrome 本地扩展存储。发送前检查生成状态和输入框，存在草稿或正在生成时跳过，不覆盖输入内容；未确认发送时不自动重复点击。\n\n可选桥接通过 127.0.0.1 与本机服务交换任务及结果数据，使用本地令牌认证。对 ChatGPT 和 Gemini 的派发会向指定站点提交用户提供的消息；读取指令会把页面已加载的对话正文、消息标识、模型与状态返回给本机调用方。CLI 归档功能可能将对话和任务记录写入本地文件。桥接配置、令牌及归档数据不应上传到公开仓库。项目不提供云端桥接服务。

关闭相关功能可停止其后续操作；卸载扩展可清除浏览器中的扩展存储。本地桥接配置和归档文件需要另行清理。ChatGPT 和 Gemini 的数据处理分别适用其自身政策。

Gemini Agent scheduled sending uses a separate opt-in switch on gemini.google.com/agent. Its interval and user-authored message are stored in Chrome extension local storage. It skips while Gemini is generating or the composer contains a draft, and does not automatically retry an unconfirmed send.\n\nThe extension stores settings and task state locally. Continuation and recovery may read and retain conversation text and submit continuation content to ChatGPT. The optional authenticated loopback bridge exchanges task data locally; CLI archival may retain local records. Keep configuration, tokens and archives private. Disable features to stop subsequent operations; uninstalling clears extension storage, while bridge files must be managed separately.

Gemini auto-allow and continuation use one independent global switch and run only on gemini.google.com. The extension handles visible tool permission controls, including information-sharing prompts, and submits a fixed continuation prompt when the latest completed response contains a standalone continuation marker (optionally quoted), or an explicit request to reply with it, normalizing common formatting and the bound Desktop Commander Remote Mcp tool mention. Explicitly negated requests and explicitly labeled examples or historical references do not trigger continuation. An explicit current-session notice that Desktop Commander Remote MCP is not attached also triggers the fixed message, at most once per actual user task. Automatic continuation messages do not reset this limit. Session storage retains response and task identifiers and digests to prevent repeated continuation or recovery attempts. Gemini determines the scope of its Always allow option. The authenticated loopback bridge can submit user-provided messages and return the loaded Gemini conversation text, message identifiers, model and state to the local caller, using the same channel as ChatGPT.

请勿在公开 Issue 中提交个人对话、账户凭据或桥接令牌。
