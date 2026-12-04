# koishi-plugin-chatluna-request-meter

观测 ChatLuna 每次模型请求的**请求体字节数**，在接近供应商上限时告警，实现了适配器不再以base64内联图片发送请求，支持改为公网链接或Files API方式上传图片；可选在请求体达到 `abortMiB` 的 80% 时自动压缩当前会话（默认关）。覆盖 OpenAI 风格 `post`、Claude/Ollama 路径，以及 Gemini/Dify/Spark 的自定义 fetch 出口。

## 为什么需要它

ChatLuna 会把历史里的图片转成 base64 并**每轮重发**，而图片在本地 token 统计里几乎不计费
（`getMessageContent` 只拼 text 块），所以 token 一直"正常"，请求体却可能已经接近供应商上限
（DeepSeek 为 48 MiB）。等撞到 413 时，重试会把同一个超大请求反复发出去。

本插件挂在两个出口上：`ModelRequester.prototype.post`（DeepSeek / 千问 / OpenAI 等）和 Gemini 适配器的 `ChatLunaPlugin.fetch`（`:generateContent` / `:streamGenerateContent`），因此**一处配置、覆盖两类请求结构**。

## 安装

```bash
yarn add koishi-plugin-chatluna-request-meter
# 或 npm i koishi-plugin-chatluna-request-meter
```

在 Koishi 控制台启用「chatluna-request-meter」即可，默认配置就能工作。

## 配置

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `warnMiB` | `24` | warning 阈值（上限的 50%） |
| `errorMiB` | `38` | error 阈值（上限的 80%） |
| `abortMiB` | `45` | 拦截阈值（仅在 `abortEnabled` 时生效）；自动压缩按它的 80% 触发 |
| `abortEnabled` | `false` | 超限直接拦截，避免重试风暴 |
| `autoCompress` | `false` | 请求体达到 `abortMiB` 的 80% 时自动压缩当前会话（本次响应后执行） |
| `logEveryRequest` | `false` | 每次请求打 debug 日志 |
| `onlyChat` | `true` | 只观测对话类请求（OpenAI/Gemini/Claude/Ollama/Dify/Spark） |
| `breakdownTop` | `3` | 日志里列出最大的前 N 张图片 |
| `cooldownSeconds` | `30` | 同级别告警去重冷却 |

## 图片格式兼容

不同供应商接受的图片格式并不一致——实测 DeepSeek 收到 GIF 会整条请求
`400 The image or video format is not supported`，一张动图就能让整个会话失败。
这个功能在**请求出站前**把不被允许的格式统一转成 JPEG，覆盖所有插件产生的图片。

| 项 | 默认 | 说明 |
|---|---|---|
| `imageFormatMode` | `off` | `off` 关闭 / `safe` 放行 JPEG·PNG·WebP / `custom` 按 `imageFormatAllow` |
| `imageFormatAllow` | `['jpeg','png','webp']` | `custom` 模式的允许列表（子类型即可） |
| `imageFormatQuality` | `85` | 转 JPEG 的质量 |
| `imageFormatMaxMb` | `16` | 单张超过该体积就不转（原样保留） |
| `imageFormatUnsupported` | `keep` | 转不动时 `keep` 原样保留 / `placeholder` 换成文字占位 |
| `imageFormatRoles` | `[]` | 只处理这些角色；留空 = 全部 |

要点：

- **独立于 `enabled`**：关掉体积观测，格式兼容仍会生效（它有自己的 `imageFormatMode` 开关）。
- 只处理 **data URL**；http(s) 外链不下载、不转换。
- 需要 `jimp` 才能转码（已列为可选依赖）。没装时只能放行/保留，不会报错。
- **GIF 建议查证对应平台后加入列表**：除了部分供应商直接拒收，有些提供商会将传入的GIF只处理首帧。默认配置会把 GIF 转成 JPEG 首帧。
- 转码结果按内容 hash 缓存（32 条 / 64MB / 10 分钟），历史里重复出现的图不会反复解码。

```yaml
imageFormatMode: safe
imageFormatQuality: 85
imageFormatMaxMb: 16
imageFormatUnsupported: keep
```

## 日志示例

```
[request-meter] 请求体超过 24MiB 提示线：body 45.80MiB, inline 3, inline 41.90MiB, text 3.90MiB, model deepseek-flash, top #12 human(qzone_post_detail) 16.40MiB; #18 human 11.40MiB
```

开启 `abortEnabled` 后，超过 `abortMiB` 的请求会在发送前被拦截，并抛出 `ChatLunaError(ABORTED)`。

## 图片发送模式

`imageMode` 三选一：

| 模式 | 请求体里的图片 | 依赖 |
|---|---|---|
| `inline`（默认） | base64 字节 | 无 |
| `offload` | 公网 URL | `chatluna_storage` + 公网可达地址 |
| `files` | `file_id`（DeepSeek Files API） | 仅 DeepSeek，不需要公网 IP |

### offload

```yaml
imageMode: offload
offloadMinKb: 64
offloadMaxPerRequest: 8
offloadTtlHours: 720
offloadPlatforms: [deepseek]
offloadAllowLoopback: false
```

使用前提：

1. `chatluna-storage-service` 的 `serverPath` 必须是**供应商能访问的公网地址**（有固定公网 IP
   可反代 `chatluna-storage`），或改用 `s3` / `r2` 后端；
2. 目标模型支持 http(s) 图片输入（DeepSeek 支持，默认白名单 `deepseek`）；
3. 存储配额要够（默认 500MB / 300 个文件），大图建议切 S3/R2 或调大上限。

如果存储返回 `127.0.0.1`/内网地址，插件会跳过转存并保留 base64，同时打一条 warning。

### files（DeepSeek Files API）

把 base64 上传成 `file_id`，请求体里只留一个 id，同一张图多轮复用，**不需要公网 IP**。

```yaml
imageMode: files
filesTtlDays: 30          # 0 = 永久（需自行清理）
filesMaxPerRequest: 8
filesMinKb: 0
filesRoles: [user, tool]  # tool 已实测可用（未文档化）
filesPlatforms: [deepseek]
filesAccountScoped: true
filesUploadConcurrency: 4
```

说明：

- 首次遇到某张图时上传（8–12MB 约 1–3 秒），之后命中 hash 映射不再上传；
- 映射默认存内存，有 `database` 时写入 `chatluna_request_meter_file` 表，重启后可复用；
- 请求返回 400 时会把本轮用到的映射作废，下一轮自动重传；
- 单文件上限 64 MiB，账号配额 25 GiB / 10000 文件；
- 任何上传失败都会保留 base64，不影响对话。

> 为什么不做"原链接透传"：`fetchImageUrl` 是 shared-adapter 内部的局部函数，运行时替换 exports
> 无效；要透传只能给 node_modules 打补丁，而市场安装形态无法保证这一点。

## 统计内容

- `body`：整个 JSON 请求体（文本 + 工具 schema + 图片）
- `inline`：内联 base64 图片张数与占用
- `remote`：外链图片数量（只计 URL 长度，实际下载体积由服务端决定）
- `fileId`：Files API 引用数量
- `top`：体积最大的 N 张图，附带消息下标、角色、工具名

## 精度

逐节点累加字符串化长度，不分配完整 JSON 字符串；对 base64 内容误差 < 0.5%
（测试用例 48 MiB 请求体实测误差 0.000%）。

## 注意

- 本插件通过 monkey-patch 修改 `ModelRequester.prototype.post` 与 `ChatLunaPlugin.fetch`；若 ChatLuna
  升级后方法签名变化，插件会记录警告并跳过统计，不影响正常对话。
- 外链模式下 body 很小是预期行为，不代表服务端不会因为下载图片而变慢或失败。

## 适配器覆盖

| 适配器 | 请求出口 | 覆盖 |
|---|---|---|
| DeepSeek / Qwen / OpenAI / OpenAI-Like / Azure OpenAI / Hunyuan / Doubao / Wenxin / Zhipu | `ModelRequester.post` | ✅ |
| Claude | `ModelRequester.post`（`/messages`） | ✅ |
| Ollama | `ModelRequester.post`（`/api/chat`） | ✅ |
| Gemini | `ChatLunaPlugin.fetch`（`generateContent`） | ✅ |
| Dify | `ChatLunaPlugin.fetch`（`/chat-messages`） | ✅ |
| Spark | `ChatLunaPlugin.fetch`（`spark-api-open.../chat/completions`） | ✅ |

Claude/Ollama 走原 `ModelRequester.post`，只是 URL 不是 `chat/completions`；本插件已把
`/messages` 与 `/api/chat` 纳入匹配。Claude 的 `image/source.base64` 和 Ollama 的
`messages[].images` 也会计入图片体积。

## 自定义出口（Gemini / Dify / Spark）

Gemini、Dify、Spark 不走 `ModelRequester.prototype.post`，而是各自 `_post` 后直接调用
`ChatLunaPlugin.fetch`。本插件在 fetch 出口识别：

- Gemini：`:generateContent` / `:streamGenerateContent`；
- Dify：`/chat-messages`；
- Spark：`spark-api-open.xf-yun.com` 下的 chat completions。

行为：

- 解析 JSON 请求体后复用同一套体积估算、`warnMiB` / `errorMiB` 告警和 `abortEnabled` 拦截；
- 默认 `onlyChat: true` 也会覆盖上述出口；
- 能识别 Gemini 的 `contents[].parts[].inline_data` / `inlineData`、`file_data`；
- **不会改写**这些请求体；Gemini File API 上传、`imageMode: files/offload`、图片格式兼容和
  `autoCompress` 目前仍只适用于原 OpenAI 结构请求。

> 对中转站：观测发生在 `fetch` 真正发出之前，所以中转站是否支持 File API 不影响体积观测；
> 只要适配器最终请求的 URL 能匹配上述路径即可。若中转站把 Gemini 暴露成 OpenAI
> `/chat/completions`，则走原来的 `ModelRequester.post` 探测点。

## 自动压缩（请求体达到 80%）

`autoCompress` 默认关闭。开启后，当任意 chat 请求的估算体积达到 `abortMiB` 的 **80%** 时：

1. 立即在控制台打印一条 **warn**（包含当前体积、触发线与会话 ID）；
2. 在**本次响应结束后**排队调用
   `ctx.chatluna.conversationRuntime.compressConversation(conversation, true)`，
   与 `chatluna.compress` 一样强制压缩当前会话；
3. 同一会话 5 分钟内最多触发一次；压缩自身产生的模型请求不会再次触发；
4. 会话已锁定、记录不存在或压缩失败时只记录日志并跳过，不影响正常对话。

> 为什么不在发送前立刻压：当前聊天请求持有会话 + 平台锁，压缩也要拿同一把锁，
> 在 `ModelRequester.post` 里同步压缩会死锁。排到响应结束后执行，压缩结果从**下一轮请求**
> 开始生效；当前这一轮仍可能因为过大而失败（可配合 `abortEnabled` 避免无意义重试）。

配置示例：

```yaml
abortMiB: 45          # 触发线 = 45 × 80% = 36MiB
autoCompress: true
```

日志示例：

```text
[request-meter] 请求体 36.20MiB 达到自动压缩线 36.00MiB（abortMiB 45 的 80%），将在本次响应结束后压缩会话 7d2b4ad6。
[request-meter] 自动压缩完成：深夜猫咪问候 (7d2b4ad6) 12,000 -> 3,400 tokens（-8,600，71.67%）
```

## 指令：`chatluna.compressall`

强制压缩所有 ChatLuna 会话（跳过 token 阈值），需要 **Koishi 权限 3 级及以上**。

```text
chatluna.compressall [instruction:text] [-a|--all]
```

| 参数 | 说明 |
|---|---|
| `instruction` | 可选，追加到摘要 Prompt 的额外要求 |
| `-a, --all` | 连同已归档会话一起压缩 |

行为：

- 按 `lastChatAt` 倒序**串行**压缩（同一平台会争锁，并发没有收益）；
- 压缩前检查 `lockConversation`，锁定的会话直接跳过，不会报错中断；
- 单个会话失败只记录，不影响其余会话；
- 聊天窗口只返回一句摘要（总数、成功/无变化/锁定/失败、减少的 token 比例）。

输出开关（插件配置「批量压缩」分组，默认都关闭）：

| 配置 | 默认 | 说明 |
|---|---|---|
| `compressShowResults` | `false` | 结束时是否在控制台逐条打印每个会话的压缩结果与进度；关闭时只打印合计与耗时 |
| `compressLogEnabled` | `false` | 是否把每次批量压缩的完整过程输出到本地日志文件 |
| `compressLogDir` | `data/chatluna` | 日志目录（仅在 `compressLogEnabled` 打开时显示）；支持相对路径（相对 Koishi 工作目录）与绝对路径，自动创建 |

日志文件名为 `compress-all-<本地时间>.log`，包含开始时间、用时、范围、摘要要求与逐条明细。

> 会话的模型/预设必须仍然可用；预设被删或模型下线时该会话会记失败。
> 同一时间只允许一个批量压缩任务运行。

## 更新日志

### 1.4.0

**修复：Gemini 请求无法被观测 + 官方适配器覆盖补齐**

- 起因：Gemini 适配器使用 `GeminiRequester._post` → `ChatLunaPlugin.fetch`，不走
  `ModelRequester.post`；此前只挂后者，Gemini 请求完全没有日志。
- 新增 `ChatLunaPlugin.fetch` 探测点，解析 JSON 请求体后复用现有的体积估算、
  `warnMiB` / `errorMiB` 告警和 `abortEnabled` 拦截；现已覆盖 Gemini `generateContent`、
  Dify `/chat-messages`、Spark `spark-api-open.../chat/completions`。
- `CHAT_URL` 增加 `generateContent`、`chat-messages`、`/messages`、`api/chat`，默认
  `onlyChat: true` 也能匹配 Claude `/messages` 与 Ollama `/api/chat`。
- 估算器支持 Gemini `contents[].parts[].inline_data` / `inlineData`、Claude
  `image/source.base64` 与 Ollama `messages[].images`，图片张数与体积可正常统计。
- 只观测/拦截，不改写这些请求体；Gemini/Dify/Spark 的 File API 上传、`imageMode`、
  `imageFormatMode` 与 `autoCompress` 仍未接入。
- 新增 `test/gemini-observe.test.cjs`（含 Dify/Spark），扩展 `test/measure.test.cjs`
  与 `test/meter.test.cjs` 覆盖 Gemini/Claude/Ollama 字段和 URL。

### 1.3.0

**新增：图片格式兼容层**

- 发送前把模型不接受的图片格式统一转成 JPEG（`imageFormatMode`，默认 `off`，独立于 `enabled`）。
  起因是实测 DeepSeek 收到 GIF 会整条请求 `400 The image or video format is not supported`——
  一张图就能让整个会话持续失败，而历史里的图会随每次请求重发。
- 新增 `src/formats.ts`：只处理 data URL，按允许集判断，转不动时默认**原样保留**
  （`imageFormatUnsupported: keep`），也可选文字占位；转码结果按内容 hash 缓存（32 条 / 64MB / 10 分钟）。
- 在挂载点里**先于** `files` / `offload` 执行：转换后的字节才会被上传，避免把不兼容格式传出去。
- `jimp` 列为**可选依赖**，懒加载；没装时退化为放行/保留，不影响其它功能。
- 新增测试 `test/image-format.test.cjs`（允许集 / GIF·BMP 转码 / 体积上限 / keep·placeholder /
  角色过滤 / 外链跳过 / 缓存 / 字符串形式的 image_url）。

**新增：请求体达到 80% 自动压缩当前会话**

- 新增 `autoCompress`（默认 `false`）：chat 请求体估算达到 `abortMiB` 的 80% 时，
  在本次响应结束后后台调用 `conversationRuntime.compressConversation(conversation, true)`，
  等价于对当前会话执行 `chatluna.compress`。
- 触发时打印一条 warn；同一会话 5 分钟冷却，且压缩自身请求不会递归触发。
- 通过 `ChatLunaChatModel._generateWithRetry` 的 AsyncLocalStorage 上下文识别会话，
  请求体里的 `prompt_cache_key` 作为回退；识别不到会话时只告警一次、不猜测。
- 新增测试 `test/auto-compress.test.cjs`，并扩展 `test/meter.test.cjs` 覆盖触发、冷却、默认关闭与缺少会话 ID。

### 1.2.0

- `chatluna.compressall` 新增「批量压缩」配置分组（默认全部关闭，行为更安静）：
  - `compressShowResults`（默认 `false`）：是否在控制台逐条打印每个会话的压缩结果与进度；关闭时只打印合计与耗时；
  - `compressLogEnabled`（默认 `false`）：是否把每次批量压缩的完整过程写入本地日志文件；
  - `compressLogDir`（默认 `data/chatluna`）：日志目录，仅在日志开关打开时显示；支持相对路径（相对 Koishi
    工作目录）与绝对路径，目录不存在时自动创建。
- 日志文件名为 `compress-all-<本地时间>.log`，含开始时间、用时、范围、摘要要求与逐条明细；写入失败只告警，不影响指令返回。
- 配置联动遵循 koishi-schema-config.md 的模式选择式模板（顶层 intersect + union，`const(true).required()` + 空分支兜底），
  运行时对未命中分支的 `compressLogDir` 使用 `?? 'data/chatluna'` 守卫。

### 1.1.0

- 新增 `chatluna.compressall` 指令（authority ≥ 3）：强制压缩所有会话，支持 `-a` 包含归档、可选自定义摘要要求；
  控制台输出逐条明细与合计，聊天窗口返回简短摘要。
- 新增 `compress-all` 模块与单元测试（顺序执行、锁检查、失败隔离、摘要格式、指令装配）。

### 1.0.0

- 请求体体积观测：`warnMiB` / `errorMiB` / `abortMiB` 阈值告警，可选超限拦截（避免重试风暴）。
- 体积估算精度：48 MiB 请求体实测误差 0.000%，日志可列出最大的前 N 张图片。
- `imageMode: offload`：把 base64 图片转存到 `chatluna_storage`，请求体只留公网 URL。
- `imageMode: files`：DeepSeek Files API，上传一次换取 `file_id`，多轮复用；
  支持 hash 去重、内存/数据库映射、400 时自动作废重传。
- 配置按功能分组（基础 / 体积告警 / 观测与日志 / 图片发送模式 + offload / Files API 条件分支）。

## License

MIT