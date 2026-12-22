# 项目开发指引

本项目是采用 AI 和 BYOK 模式的 Chrome 网页翻译扩展。

开始与扩展开发相关的任务前，阅读 [项目架构](.codex/architecture.md)，了解产品目标、技术栈、模块边界及实施路线。后续设计和实现以该文档为基础，按用户的最新要求和实际技术验证结果更新架构。

同时阅读 [智能体分工与协作规范](.codex/collaboration.md)。用户授权主智能体根据当前任务主动选择单智能体、定向委派、并行、串行或混合协作，并按需创建 `.codex/agents/` 中相应的专业智能体。主智能体负责公共架构、Background 开发、跨模块协调、最终集成与验收。

实际工程目录、模块接口和开发命令见 [开发指南](DEVELOPMENT.md)。公共契约位于 `src/shared/contracts/`，WXT 运行入口位于 `src/entrypoints/`。跨模块开发以约定的公共接口为准；完成代码变更后执行与变更对应的验证，集成阶段执行 `npm run typecheck`、`npm test` 与 `npm run build`。变更 DeepAgent、浏览器兼容适配及核心翻译链路时，在 Chrome 可用的环境中运行 `npm run test:chrome`，验证真实 Service Worker 与 DOM 回填。
