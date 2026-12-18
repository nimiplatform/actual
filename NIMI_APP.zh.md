# Actual 预算记账

Actual 预算记账是一款面向 Nimi 桌面端与 Hosted Web 的本地优先个人财务与信封预算法工具，基于浏览器内 SQLite WebAssembly 运行。冷启动即可在访客预览模式下直接使用全部核心记账能力——创建本地账本、信封预算或追踪预算、多账户流水、日程与自动规则、收支与净资产报表、CSV/OFX/QFX/CAMT 导入以及 `.zip` 导出，无需远程同步服务器或先登录。AI 预算洞察、票据 OCR 识别与 Nimi PC 托管备份归档均按需通过你的 Nimi PC 执行。

## 快速上手

1. 打开 Actual 预算记账，选择 **Start budgeting** 新建本地账本、**Try the demo** 体验示例账本，或 **Import my budget** 导入已有的 Actual `.zip` 账本文件，无需配置远程同步服务器。
2. 在本地 SQLite 账本中管理账户、录入或导入交易流水、分配月度信封预算并查看财务报表。
3. 在侧边栏点击 **Nimi AI & Backup**（或在欢迎页点击从 Nimi PC 恢复）按需使用 Nimi 能力：
   - **预算与现金流洞察（`advisor`）：** 基于经你确认的当月分类预算与收支摘要，流式生成支出分析、超支提醒与未分类交易的分类建议。
   - **交易与票据解析（`advisor` + 可选 `ocr`）：** 粘贴收据、短信或银行账单文本，或上传本地票据图片运行文档 OCR 提取文字，随后在预览表单中核对并编辑商户、日期、金额与分类，确认后再显式点击写入指定账户。
   - **Nimi PC 账本归档备份：** 将当前账本的 `.zip` 完整归档显式备份至 Nimi PC 托管存储（附带 SHA-256 校验），随时一键校验并恢复。

## 模型配置

所有模型路由与服务凭据均由你 Nimi PC 上的 Nimi Center 统一管理，Actual 预算记账不会索取或保存任何外部 API Key：

- **AI 预算与消费顾问（`advisor`，AI 必选）：** 用于月度预算与现金流分析、未分类流水分类建议以及票据/账单文本的结构化交易解析。
- **票据 OCR 扫描（`ocr`，可选）：** 用于通过 `document.ocr` 从本地票据图片中提取文字。未配置该槽位时，纯文本票据解析与预算洞察功能仍可正常使用。

> AI 分析与分类建议仅供参考，**不构成**持牌财务、税务或投资建议。应用绝不会静默修改你的账本，所有交易写入与分类操作均需你明确确认。

## 数据处理与存储

- **本地优先 SQLite 账本（访客预览）：** 你的账本、账户、交易、规则与偏好设置保存在本地浏览器的 OPFS / IndexedDB 存储中，**不会**自动上传到 Nimi PC 或任何第三方服务器。
- **Nimi PC 账本备份归档（按需保存）：** 当你显式点击 **Save Backup to Nimi PC** 时，应用会导出标准 Actual `.zip` 归档（含 `db.sqlite` 与 `metadata.json`）、计算 SHA-256 摘要，并将二进制归档写入 Nimi PC Runtime 托管资源存储（`assets`）同时更新轻量索引；恢复前会严格校验 SHA-256 完整性。
- **访客草稿隔离与退出清理：** 连接 Nimi PC 绝不会静默合并或覆盖你的本地账本；你可以自主决定何时将本地账本备份至 Nimi PC。退出登录、切换账号或撤销授权时，在途 AI 流式分析与 OCR 任务会立即取消，并清空内存中的 Nimi PC 备份列表缓存。

## 已知限制

- **前台会话执行：** AI 流式分析与票据 OCR 任务在当前页面打开期间运行，关闭或刷新页面会干净中止在途请求。
- **桌面端与网页端分区独立：** Nimi Desktop（`managed-web`）与 Hosted Web（`web`）在 Runtime 中拥有独立存储分区，跨端迁移账本请使用 `.zip` 文件显式导出与导入。
- **可选自建同步服务器：** Actual 原生自建同步服务器选项仍保留在服务器设置中但完全可选，使用 Nimi PC 托管备份无需额外部署同步服务器。

## 帮助与源码

- 适配仓库：https://github.com/nimiplatform/actual
- 问题反馈与支持：https://github.com/nimiplatform/actual/issues
- 上游 Actual Budget 项目（MIT）：https://github.com/actualbudget/actual
- Actual Budget 官方文档：https://actualbudget.org/docs/
