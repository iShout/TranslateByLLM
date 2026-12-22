# AI 网页翻译开发指南

## 本地开发

需要 Node.js 22.13+ 和 npm。

```sh
npm ci
npm run dev
```

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 WXT 开发模式 |
| `npm run typecheck` | 生成 WXT 类型声明并执行 TypeScript 类型检查 |
| `npm test` | 执行 Vitest 协议、DOM、模型与集成测试 |
| `npm run test:chrome` | 重新构建，在独立 Chrome 配置中执行端到端回归测试 |
| `npm run build` | 生成 Chrome Manifest V3 扩展，输出至 `.output/chrome-mv3/` |
| `npm run zip` | 打包扩展 |

开发时在 Chrome 的扩展程序管理页面加载 `.output/chrome-mv3-dev/`，保持开发服务运行以使用热更新。

浏览器回归测试使用临时 Chrome 配置和本地模拟模型服务，验证模型连接、空译文重试、动态内容及长文本翻译、同源路由接续、区块缓存、标签页隔离、停止自动翻译、刷新失效、真实网页回填及原文恢复。测试机需要安装 Chrome，可通过 `TRANSLATE_CHROME_PATH` 指定浏览器可执行文件路径。测试只对临时构建副本申请本机模拟服务的主机权限。

## 更新随仓库分发的安装包

运行 `npm run zip`，将本次生成的 `.output/ai-page-translator-<版本号>-chrome.zip` 复制到仓库根目录，命名为 `AI-Page-Translator-Chrome.zip`。发布前解压检查根目录包含 `manifest.json`，并确认安装包与本次发布的源码一致。仅更新源码不会自动刷新 README 中的安装包。

## 工程结构

```text
src/
├── entrypoints/                 # WXT 运行入口
│   ├── background.ts            # Manifest V3 Service Worker
│   ├── page-content.ts          # 由 Background 按需注入的网页脚本
│   ├── popup/                   # 工具栏弹窗
│   └── options/                 # 设置页面
├── modules/
│   ├── background/              # 翻译任务调度、运行状态、消息路由
│   ├── page/                    # DOM 提取、语义分块、渲染和恢复
│   ├── translation/             # AI 模型适配、上下文翻译及输出校验
│   ├── settings/                # 配置存储与密钥管理
│   └── cache/                   # 译文缓存
├── shared/
│   └── contracts/               # Zod 数据结构、消息协议、共享类型
└── ui/                          # 扩展界面共用组件及样式
```

## 模块关系

```mermaid
flowchart LR
    UI[Popup / Options] --> BG[Background Service Worker]
    BG <-->|页面命令 / 翻译批次| PAGE[Content Script]
    PAGE <-->|DOM 提取与回填| WEB[网页]
    BG --> AI[AI 翻译引擎]
    BG --> SETTINGS[配置与密钥]
    BG --> CACHE[翻译缓存]
    AI --> MODELS[DeepAgent + 用户配置的 AI 服务]
```

- 入口负责装配对应模块，运行环境相关逻辑保留在各自的入口和模块内部。
- `shared/contracts` 是跨模块公共契约，包含可序列化的数据、类型和双向占位符解析校验。网页 DOM 元素及占位符映射由 Content Script 持有，凭据由 Background 管理。
- 页面端使用 `activeTab` 和 `scripting` 在用户触发后，通过 `browser.scripting.executeScript` 注入 `page-content.js`。生命周期及重复注入处理留在页面/后台模块。模型服务跨域访问通过按需申请的可选主机权限实现。
- Background 校验消息结构、发送方所属运行环境及任务身份。配置和密钥相关指令只接受来自可信扩展界面的请求，网页翻译消息绑定发送方标签页。
- 翻译结果通过 `jobId`、`pageId`、`batchId` 和 `blockId` 对应当前页面任务；完整段落中的 `<m1>…</m1>`、`<m2/>` 标记支持语序调整、节点映射及安全回填。
- Content Script 分时扫描 DOM、分批回填和恢复，并通过 `MutationObserver` 合并宿主页面变更、只处理受影响的语义容器。已渲染内容进入节点索引，避免被重复提交模型。
- AI 引擎基于用户配置实例化 LangChain ChatOpenAI 兼容模型，由 `deepagents/browser` 的 DeepAgent Harness 生成结构化译文。长区块在模型适配层按句子、词语、Unicode 及标记边界拆分，每批模型输入最多 8 个片段，协议文本合计不超过 6000 字符；全片通过校验后才重组原始 blockId 的译文。模型连接测试执行同一结构化翻译流程；瞬态错误及结构异常采用有限重试。

## 会话、路由与缓存

- 每个标签页需手动启动。Background 按 tabId 保存会话快照。通过 tabs.onUpdated、主文档 documentId 和导航类型识别 SPA、普通导航及刷新，使用现有 activeTab 授权。开启同源续译后，路由稳定 200 ms 再启动新任务。普通锚点不会重启任务，支持 `#/`、`#!` 路由。
- 每次换页替换 jobId 和 pageId，保留 sessionId。配置一致时优先复用仍与 DOM 快照匹配的已译区块。停止和恢复仅停用接续，刷新、跨源或关闭标签页会销毁会话。
- 缓存按会话隔离，使用 chrome.storage.session，所有标签页共享约 6 MiB 的 LRU 预算。键包含原文协议、源语言、模型、翻译偏好及规则版本。正文另区分文章标题和当前章节，导航标签不随文章标题变化。仅存通过协议校验的成功译文，读取时绑定新批次和区块 ID。存储失败时继续请求模型。

## 公共契约与模块分工

| 模块 | 当前入口/接口 | 开发智能体 |
| --- | --- | --- |
| 消息与公共数据结构 | `shared/contracts/messages.ts`、`translation.ts`、`markup.ts`、`settings.ts`、`providers.ts`、`result.ts` | 主智能体 |
| Background | `modules/background/coordinator.ts`、`navigation.ts`、`register-messages.ts` | 主智能体 |
| 配置与密钥 | `modules/settings/storage.ts` | 主智能体 |
| 本地缓存 | `modules/cache/contracts.ts`、`session.ts`、`translate.ts` | 主智能体 |
| 网页 DOM 处理 | `modules/page/extract.ts`、`render.ts`、`controller.ts` | `dom_translation` |
| AI 翻译引擎 | `modules/translation/provider.ts`、`harness.ts`、`chunking.ts` | `ai_translation` |
| 插件界面 | `entrypoints/popup/`、`entrypoints/options/`、`ui/` | `extension_ui` |

基础工程包含 WXT、TypeScript、React、原生 CSS、Zod、LangChain.js、Deep Agents 和 Vitest。Deep Agents 使用经过 Chrome Service Worker 验证的 1.14.1 浏览器入口，在 WXT 构建中将 DeepAgents 的文件匹配依赖定向适配为浏览器兼容的 `picomatch/posix`。

完整技术路线见 [项目架构](.codex/architecture.md)，智能体工作方式见 [协作规范](.codex/collaboration.md)。
