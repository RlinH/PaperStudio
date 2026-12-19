# PaperStudio 本地接口

服务监听 `127.0.0.1:17890`，所有数据接口使用 `/api/v1` 前缀及 `Authorization: Bearer <token>`。桌面会话使用启动时生成的临时令牌。外部 Agent 使用单独配置的 `PAPERSTUDIO_AGENT_TOKEN`（至少 32 字符），允许查询与提交候选。应用由桌面会话确认。

| 方法与路径 | 请求及返回 |
| --- | --- |
| GET /projects | 项目数组 |
| POST /projects/import | `{path, main?, engine?, trusted:true}` → 项目 |
| POST /projects/import-zip?name=…&trusted=true | 原始 ZIP 字节 → 项目 |
| POST /projects/example | 创建双栏示例副本 |
| POST /projects/showcase | 桌面会话创建独立的教学项目，含预编译 PDF、段落译文、候选、同行和两轮教学评议 |
| POST /projects/create | `{path,title,engine?}` → 项目 |
| GET /projects/:id | 项目详细信息、当前 revision、PDF build、编译结果、files、blocks |
| GET /projects/:id/files | 文件数组 |
| GET /projects/:id/blocks | 内容块数组 |
| GET /projects/:id/structure | 论文结构块数组 |
| GET /projects/:id/context | 论文标题、主文件、结构及已确认的项目简介 |
| GET/PUT /projects/:id/profile | 读取或编辑项目档案。写入接受 `expectedRevision` |
| GET /projects/:id/file?path=… | `{path,text,hash}` |
| PUT /projects/:id/file?path=… | `{text,hash}` → 保存结果 |
| POST /projects/:id/compile | 编译结果（含 status、durationMs、diagnostics、log、build） |
| GET /projects/:id/pdf?build=… | 本地编译 PDF |
| GET /projects/:id/sync/forward?file=…&line=…&column=… | 检索 PDF 坐标数组 |
| POST /projects/:id/sync/reverse | `{page,x,y,text?}` → 源文件、行、置信度、块、可选精确范围 |
| GET /projects/:id/history | 历史版本数组 |
| POST /projects/:id/history | `{summary}` → 命名快照 |
| GET /projects/:id/history/:version | 历史版本与源码差异 |
| POST /projects/:id/history/:version/restore | `{expectedRevision}` → 历史及编译结果 |
| GET /blocks/:id?projectId=… | 论文内容块 |
| GET /blocks/:id/translation?projectId=…&providerId=… | 缓存结果（`null` 表示无缓存） |
| POST /translations | `{projectId,blockId,providerId,allowRemote?}` → 本地缓存或真实请求结果 |
| GET/PUT /glossary | 按 `projectId` 读取术语表，或写入 `{projectId?,entries}` |
| GET /providers | Provider 配置列表及凭据存在状态 |
| PUT /providers/:id | `{kind,label,baseUrl,model,apiKey?,allowRemote?,temperature?,maxTokens?,timeoutMs?}` |
| POST /providers/:id/test | 检测已保存配置 |
| GET /providers/:id/models | 读取已保存配置的模型目录，服务不支持时可手填模型 ID |
| DELETE /providers/:id | 桌面会话删除以 `custom-` 开头的自定义连接 |
| POST /rewrite-jobs | `{projectId,blockId,baseRevision,scope,range?,providerIds,modelOverrides?,prompt,variants?,references?,allowRemote?,includePdfContext?,pdfBuildId?,pdfContextModes?}` → 任务 |
| POST /rewrite-jobs（多章节） | `scope: "section"` 下以 `sections: [{blockId,prompt}]` 指定范围。重叠校验通过后返回 `{jobs}`，每章独立。 |
| GET /reviews?projectId=… | 桌面会话读取该项目最近一次成功审稿 |
| GET /reviews/history?projectId=… | 桌面会话列出该项目的已保存审稿版本，包含每轮的模型 ID 列表 `models` |
| GET /reviews/:reviewId?projectId=… | 桌面会话读取指定审稿版本 |
| POST /reviews/:reviewId/peer-conclusion | 桌面确认后提交 `{projectId,reportId,confirmed:true,allowRemote,providerBinding,peerSelections}`。沿用指定整篇报告的模型，以当前报告对应的 PDF 文本和本稿已绑定同行摘录生成公平性及实验覆盖结论。返回更新后的同一轮报告。 |
| DELETE /reviews/:reviewId?projectId=…&reportId=… | 桌面会话确认后发送 `{confirmed:true}`。提供 `reportId` 时删除该轮的一条结果，省略时删除整轮。返回 `{review}`，整轮删除后返回最新剩余报告或 `null`。 |
| POST /reviews | 桌面确认后提交 `{projectId,baseRevision,buildId,scope:"paper"\|"section",blockId?,providerIds,modelOverrides?,allowRemote?,pdfContextModes?,includePeers?,reviewFormat?,reviewProfile?,peerSelections?}`。整篇使用 `reviewFormat:"conference"` 按类别返回经过定位校验的 `findings`、`coverage` 和批次状态。模板标识随报告保留。桌面可选择 `iclr-comprehensive`、`iclr-rebuttal` 或 `general`，API 也兼容旧标识 `iclr-evidence`、`iclr-method` 和 `iclr-experiments`。`includePeers` 启用时，`peerSelections` 可传本稿已绑定的 `{paperId,page?,chunkId?,method?}` 摘录范围。粘贴外部意见时提供 `externalText` 与可选 `externalSource`，选择一个整理模型。 |
| POST /reviews（91 项弱点核查） | 为整篇选择 `reviewProfile:"iclr-checklist-91"`。每份模型报告返回 `checklistResults`、`checklistCoverage` 与已定位的弱点 `findings`。已选同行文献仍用于同行对照。 |
| POST /reviews 或 /review-jobs 的每个 items 元素 | 通过 `reviewPrompt` 补充最多 2000 字的审稿偏好，保留证据定位要求。桌面默认使用 91 项模板，直接调用时须显式传入 `reviewProfile`。 |
| GET /review-baselines?projectId=…&buildId=… | 桌面会话识别当前 PDF 对比表的方法和原表页，并在可解析时返回正文引文页、参考文献页、完整检索词及已核实的公开出处。 |
| POST /review-baselines/search | 桌面用户主动请求 `{query}` 后，完整题名命中时直接返回已核实的出处，其他查询检索 Crossref 和 arXiv 公开书目。支持完整题名、DOI 和 arXiv 标识，合并重复项。 |
| GET /review-baselines/peers?projectId=… | 桌面读取本稿已持久化的同行绑定，返回 `{peers,saved}`。 |
| PUT /review-baselines/peers?projectId=… | 桌面以 `{peers:[{paperId,page?,chunkId?,method?}],ifUnsaved?}` 更新本稿绑定，校验已导入的 PDF 和摘录位置。旧浏览器关联迁移可设置 `ifUnsaved:true`，仅在此前从未保存时写入。 |
| POST /review-jobs | 桌面确认后提交 `{items}`，数组元素使用 `POST /reviews` 的输入，可附 `providerBindings` 锁定确认时所选端点和模型。返回包含 `completedUnits`、`totalUnits` 和各项目状态的队列任务。 |
| GET /review-jobs | 返回最近的审稿任务及真实批次进度。 |
| GET /review-jobs/:id | 返回指定任务的状态、失败信息和可用报告标识。 |
| GET /project-library | 返回分类文件夹和项目归档状态 `{folders,placements}`。 |
| POST /project-library/folders | 用 `{name}` 新建分类文件夹。 |
| PUT /project-library/folders/:id | 用 `{name}` 重命名分类文件夹。 |
| PUT /project-library/placements | 批量设置 `{projectIds,folderId?,archived?}`。`folderId:null` 移到未分类。 |
| POST /projects/import-pdf?name=… | 桌面上传 PDF 字节，返回 `kind:"pdf"` 的独立审稿项目。审稿范围为 `paper`，相同 PDF 复用项目。 |
| POST /targets/preview | 以同一范围合同读取实际发送给模型的 LaTeX |
| POST /exchange/tasks | 桌面按同一范围导出不可变文件任务 |
| GET /jobs/:id | 任务及分项状态 |
| POST /jobs/:id/cancel | `{itemId?}` |
| POST /jobs/:id/retry | 重试失败分项 |
| GET /candidates?projectId=…&blockId=… | 候选数组 |
| POST /candidates | `{projectId,blockId,baseRevision,scope?,replacementLatex,chineseTranslation?,changeSummary?}` |
| GET /candidates/:id | Invariant target、模型结果和校验信息 |
| DELETE /candidates/:id | 桌面会话提交 `{confirmed:true}` 删除一条候选，返回 `{deleted:true}` |
| POST /candidates/:id/preview | 生成隔离编译候选 |
| GET /candidates/:id/preview | 获取候选 PDF |
| POST /candidates/:id/request-apply | 提交桌面批准请求 |
| POST /candidates/:id/approval | 桌面确认后提交 `{confirmed:true}` 获取 60 秒一次性令牌。有 `protectedRemovals` 的候选须展示具体删项，并额外提交 `confirmProtectedRemovals: true`。 |
| POST /candidates/:id/apply | 桌面提交 `{approvalToken}` → 应用状态和编译结果 |
| GET /knowledge?q=… | 全文检索结果 |
| POST /knowledge/import?name=… | 上传 PDF 或支持的文本字节 → 索引结果 |
| POST /knowledge/search | `{query,limit?,mode?}` → 全文结果；`mode:"hybrid"` 同时返回向量覆盖 |
| GET /knowledge/embedding | 是否已配置本地 Embedding |
| GET /knowledge/:id?page=… | 知识库摘录与原文页码 |
| GET /knowledge/:id/document | 已索引原文 PDF |
| POST /knowledge/:id/translation | `{page,providerId,allowRemote?}` |
| GET /events | SSE 任务事件 |
| GET /openapi.json | 路径和请求安全元数据 |
| GET /contracts.schema.json | 范围、候选与提交的 JSON Schema |
| POST /tables/layouts | 在当前表格块上生成两种本地排版候选 |
| POST /figures/data | 读取项目 CSV 的列、行数与源码 hash |
| POST /figures/render 或 /figures/export | 提交 `{projectId,file,hash,options:{label,metric,kind,title?}}`，返回 SVG 图表或来源 ZIP |

结构化异常格式为 `{"error":{"code":"…","message":"…","details":…}}`。源码偏移按 JavaScript UTF-16 代码单元，行为层同时检查文件范围、内容 hash 和 revision。任务的引用条目形如 `{id,page}`，服务端取已索引证据。

启用 `includePdfContext` 时，`pdfBuildId` 必须等于目标源码修订的当前 PDF build ID。`pdfContextModes` 可提供确认时各模型的 `file` 或 `text` 方式，服务端会检查是否仍匹配。任务保存用于重试的编译标识和文件摘要，载入全文附件或文字时使用该编译产物。远程重试仍需确认发送。

`modelOverrides` 用于选中的 Qwen、Gemini API 和 GPT，键为服务 ID，值为模型 ID。型号可以来自当前已保存配置或同一配置最近读取的模型列表。任务及重试沿用这些型号。候选和任务项的 `usage` 返回原始 Token 数，`cachedInputTokens` 为输入中的缓存命中数，缺失字段为 `null`。

以 `scope: "section"` 选中 Abstract 内容块时，替换区间为 `abstract` 环境内的正文。桌面可通过 `POST /targets/preview` 的 `sectionIds` 预检多个章节。批次候选审批同时提交当前显示的 `baseRevision`。

桌面 `POST /external-injections` 接收 `projectId`、`baseRevision`、章节 `blockId`、`externalText` 和确认时的 Qwen `provider`（`kind`、`baseUrl`、`model`）。外部模型还需要 `allowRemote: true` 和已启用的远程配置。响应包含独立候选列表和该批次的 Token 用量。通过 `PUT /projects/{id}/live` 的 `enabled` 字段启停实时编译。

## 文件交换

按 `Ctrl+K` 选择「外部 Agent 文件任务」，确认后把选区导出到数据目录的 `exchange/tasks/<taskId>.json`。在同级 `candidates/` 先写临时文件，关闭文件后原子改名为新的 UUID 加 `.json`。处理回执写入 `reports/<submissionId>.json`。示例提交格式如下。

```json
{
  "taskId": "从任务文件读取的 UUID",
  "replacementLatex": "Revised text for the supplied range.",
  "chineseTranslation": "与候选对应的中文译文",
  "provider": "Local Agent"
}
```

同一提交 UUID 重复出现时复用回执。工具扫描入口只接受候选数据，正式应用仍由桌面确认。REST 调用示例见 `examples/api/client.py` 与 `examples/api/client.mts`。
