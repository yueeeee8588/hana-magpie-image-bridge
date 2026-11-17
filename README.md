# Magpie 3425 生图桥接

将本机 Magpie 网关中的生图能力接入 Hana，统一发现模型、提交生图任务并保存生成图片。

## 功能

* 自动通过 Magpie `/v1/models` 获取全量标记为 `kind: "image"` 的生图模型，发送 `X-Magpie-Drawers: 1` 以发现网关提供的各类生图入口。
* 可接入 Magpie 提供的 GPT Image、Gemini、混元等模型；具体可用模型、名称及参考图能力由网关返回，仍取决于 Magpie 已配置的上游服务与访问权限。
* 文生图使用统一 Images API；Gemini 等兼容模型的参考图请求使用 `generateContent`，其他模型的参考图请求使用 Images API。
* 参考图支持本地绝对路径、图片 data URL、inlineData 和本机 HTTP(S) 图片地址。拒绝远程图片 URL 及自动重定向。
* 生成图片保存到宿主提供的生成目录，支持 PNG、JPEG、WebP、GIF、AVIF 格式的 Gemini 图片数据；Images API 的 `b64_json` 结果按 PNG 保存。不下载仅含 URL 的生图结果。
* 发生上游错误时保留诊断信息，并对响应正文中的当前请求密钥进行替换。

## 安装与配置

1. 启动 Magpie，并启用本地网关，确认已配置可用的生图模型。
2. 将本目录作为本地 App 导入 Hana；宿主最低版本由 `manifest.json` 的 `minAppVersion` 指定。
3. 打开 App 设置中的「Magpie 3425 生图桥接」。
4. 「Magpie 本地网关地址」默认为 `http://127.0.0.1:3425`。可按需修改端口，或将主机名改为 `localhost`。也兼容末尾带 `/v1beta` 或 `/v1` 的地址，桥接会自动剥离该后缀。
5. 在 Magpie 设置中复制网关访问密钥，填入「Magpie API Key」。发布包中的密钥默认值为空，不包含可用密钥。
6. 在 Hana 刷新该提供商的模型列表，然后选择模型进行生图。

留空 API Key 时，仅尝试使用宿主随任务提供的凭据；若两者均无可用密钥，会明确报错。桥接不读取全局凭据文件。地址仅允许 `localhost` 或 `127.0.0.1`，支持 HTTP(S)，不允许 URL 用户名、密码、查询参数或片段。不支持直接填写远程网关地址。

## 权限与数据流

| 声明 | 用途 |
| --- | --- |
| `app/media.provide` | 向 Hana 注册生图适配器和动态模型发现能力。 |
| `network.allowLocalhost: true` | 允许访问本机网关。 |
| 网络主机 `localhost`、`127.0.0.1` | 仅向声明的回环地址发送 GET / POST 请求，用于查询模型、提交图片生成及读取本机图片 URL。 |

提示词、选用模型、参考图片和访问密钥会发送至配置的本机 Magpie 网关。Magpie 后续是否向外部服务发送数据，由 Magpie 自身配置决定。桥接不直接访问外部模型域名。请求通过宿主 SDK 的网络接口发出，响应上限为 32 MiB，生图请求超时为 120 秒。

本地参考图按用户传入的绝对路径读取，生成图片写入宿主指定的输出目录；实际文件访问仍受宿主运行环境约束。不要提交真实密钥或包含隐私的配置文件。

## 开发与验收

需要支持 ES Module、内置 `fetch`、`node:test` 和 `import.meta.dirname` 的 Node.js，建议 Node.js 22 或更高版本。测试不需要连接真实 Magpie，不需要真实 API Key，也不依赖本机已安装的 Hana 服务端文件。

```sh
npm run check
node --test test/bridge.test.js
```

测试覆盖发布默认值、设置标签、资源路径、静态提供商结构、动态模型发现、统一 Images API、Gemini 参考图、URL 后缀兼容、凭据优先级、错误处理、SDK 网络调用及递归隐私扫描。静态结构测试不等同于宿主内部校验器或真实宿主加载验收。隐私扫描也不能替代人工安全审阅。

## 目录与第三方说明

* `index.js`：桥接运行逻辑。
* `manifest.json`：App 声明、权限和设置 schema。
* `assets/icon.svg`：随包图标。
* `sdk/`：随包 SDK 及第三方声明。
* `test/bridge.test.js`：可移植的离线回归测试，使用本机模拟 HTTP 服务。

第三方许可声明保留在 `sdk/THIRD_PARTY_NOTICES.txt`，其中原作者署名与联系方式属于第三方法律归属信息。当前工程未新增项目级许可证；正式公开分发前，维护者需确认项目许可证及随包 SDK 的再分发条件。
