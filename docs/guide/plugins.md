# 插件开发

如需安装或删除套餐、支付、运维看板、工单等官方模块，请查看[应用中心与轻量模式](./apps.md)。

ForwardX 插件用于给面板增加可选能力。插件可以声明设置项、说明页、数据资产、扩展点、受控动作、主机使用页和 Agent 动态资源，面板负责安装、更新、权限校验、任务调度、状态保存和通用界面渲染。

插件入口默认隐藏，管理员可在「系统设置 -> 左侧导航栏菜单展示设置 -> 管理菜单开关」中开启"插件"。开启后左侧会显示「插件」菜单。

## 安装方式

管理员可以通过三种方式安装插件：

- 官方插件：面板从 ForwardX GitHub 仓库读取 `plugins/official-store.json`，页面中可一键安装。
- 第三方商店：添加一个或多个 GitHub 商店仓库，面板读取其中的 `forwardx-store.json` 并把插件合并到商店。
- 上传插件包：上传 `.zip`、`.tar.gz` 或 `.tgz` 插件包。

官方插件列表本身也在 GitHub 上维护，所以新增官方插件不需要用户手动输入仓库地址。

面板安装本身不会自动安装任何插件。插件入口默认隐藏，管理员开启后再到插件商店手动安装。

## 官方 BBR 管理

在官方商店安装并启用「ForwardX BBR 管理」，授权后进入使用页，选择在线主机读取参数。点击编辑可在图形化与高级 sysctl 文本间切换，自定义参数和注释不会因切换丢失；保存并确认后才会下发。也可直接应用两项 `BBR + FQ` 预设。

支持拥塞控制、默认队列、TCP 缓冲、MTU 探测、Fast Open 等字段；高级文本支持 `net.ipv4.tcp_*` 及插件说明中列出的 `net.core` 参数。每台主机独立管理，普通用户无权操作。

Agent 需要 Linux 和 root。插件 1.0.1 起使用 Agent 内置 Go 管理，无需 Python 或 sysctl 命令；先升级支持内置 BBR 管理的 Agent，再更新插件，旧参数备份仍可还原。可选 `tc` 用于显示现有队列。插件只加载系统已有模块，不安装内核、不重启；不支持所选算法时返回错误。默认 FQ 与现有网卡队列分开展示，插件不会强制重建队列；BBR 主要作用于新 TCP 连接，不直接优化 UDP。

配置保存在 `/etc/sysctl.d/90-forwardx-bbr.conf`，原参数保存在 `/var/lib/forwardx-agent/plugin-state/bbr-manager/original.json`。应用失败时尝试回滚，可通过「还原原参数」恢复插件修改前的状态。停用/卸载前如需恢复，应先执行还原；其他 sysctl 配置文件不会被修改。完整说明可在插件详情的「使用说明」页查看。

## Manifest

插件仓库推荐在根目录提供 `forwardx-plugin.json`。面板也会尝试读取 `plugin.json` 和 `.forwardx/plugin.json`。

```json
{
  "schemaVersion": 1,
  "id": "demo-tools",
  "name": "演示插件",
  "version": "0.1.0",
  "description": "一个声明式插件示例",
  "detailsMarkdown": "这里可以写更完整的插件介绍，支持 **Markdown**。\n\n- 说明插件解决什么问题\n- 说明安装后在哪里使用\n- 说明是否会同步文件、调用动作或展示页面",
  "author": "ForwardX",
  "logo": "https://example.com/plugin-logo.png",
  "releaseDate": "2026-07-09",
  "updatedAt": "2026-07-09",
  "changelog": "初始版本，提供说明页和设置项。",
  "tags": ["demo", "page"],
  "license": "MIT",
  "repository": "https://github.com/example/demo-tools",
  "features": [
    {
      "title": "说明页",
      "description": "在插件详情内展示 Markdown 页面。"
    },
    {
      "title": "设置项",
      "description": "提供可保存的插件配置。"
    }
  ],
  "permissions": ["ui:page"],
  "extensionPoints": ["sidebar.page"],
  "settingsSchema": [
    {
      "key": "title",
      "label": "展示标题",
      "type": "text",
      "defaultValue": "Hello ForwardX"
    }
  ],
  "pages": [
    {
      "id": "home",
      "title": "说明页",
      "contentType": "markdown",
      "assetPath": "README.md"
    }
  ],
  "actions": [
    {
      "id": "ping",
      "label": "运行测试动作",
      "type": "noop"
    }
  ],
  "assets": [
    {
      "path": "README.md",
      "label": "说明文档",
      "contentType": "text/markdown"
    }
  ]
}
```

## 设置项

`settingsSchema` 会在插件详情页渲染成表单。支持字段：

| 类型 | 用途 |
| --- | --- |
| `text` | 单行文本 |
| `textarea` | 多行文本 |
| `password` | 密钥类输入 |
| `number` | 数字 |
| `boolean` | 开关 |
| `select` | 下拉选择 |
| `multi-select` | 多选 |
| `url` | HTTP/HTTPS 地址或面板内路径 |

设置值会保存在插件 manifest 的 `settingsValues` 中，由面板校验类型后写入数据库。

## 页面和资产

`pages` 可以声明插件内页面。页面内容可以直接写在 `content`，也可以通过 `assetPath` 引用上传包里的资产。

上传包示例：

```json
{
  "manifest": {
    "id": "hello-panel",
    "name": "Hello Panel",
    "version": "0.1.0",
    "author": "ForwardX",
    "updatedAt": "2026-07-09",
    "features": [
      {
        "title": "插件页面",
        "description": "展示一个 Markdown 页面。"
      }
    ],
    "permissions": ["ui:page"],
    "extensionPoints": ["sidebar.page"],
    "sidebar": {
      "label": "Hello Panel",
      "target": "page",
      "pageId": "home"
    },
    "pages": [
      {
        "id": "home",
        "title": "首页",
        "contentType": "markdown",
        "assetPath": "README.md"
      }
    ]
  },
  "assets": {
    "README.md": "# Hello Panel\n这是一个插件页面。"
  }
}
```

资产会存入数据库，不会写入服务器任意目录。

插件需要左侧菜单入口时，必须同时声明 `ui:page` 权限、`sidebar.page` 扩展点和 `sidebar` 配置，并提供对应的使用界面、设置表单或声明式页面。只有目标界面有效时，插件详情才会出现"菜单入口"开关；插件不能通过清单自行开启入口。`sidebar` 支持以下字段：

| 字段 | 说明 |
| --- | --- |
| `label` | 侧边栏显示名称，未填写时使用插件名称 |
| `icon` | 可选的图片 URL 或 Base64 图片，未填写时使用插件 Logo |
| `target` | `usage` 打开插件使用界面，`settings` 打开设置表单，`page` 打开声明式页面 |
| `pageId` | `target` 为 `page` 时指定 `pages` 中的页面 ID |

入口在管理员打开"菜单入口"开关且目标界面存在时显示。插件停用不会隐藏入口，进入页面后会展示当前停用状态；卸载或声明不完整后入口会自动移除，插件升级会保留管理员的开关选择。

压缩包插件需要在包内包含 `forwardx-plugin.json`、`plugin.json` 或 `.forwardx/plugin.json`。压缩包内的文本资产会被读取到数据库。插件不会执行任意面板后端代码；声明 `agent:read`、`agent:write` 或 `agent:execute` 后，可以让 Agent 在独立任务队列中执行插件包内固定脚本入口。

## 动作

`actions` 用来声明插件按钮。当前支持：

| 类型 | 说明 |
| --- | --- |
| `noop` | 测试动作 |
| `http.request` | 由面板后端按 manifest 声明发起受控 HTTP/HTTPS API 请求 |
| `agent.request` | 在使用页已选主机上执行插件包内固定脚本，并回传文本或 JSON 结果 |
| `panel.request` | 仅限管理员手动信任的插件调用固定面板 API 操作 |
| `data.asset.refresh` | 刷新 GitHub 来源插件资产 |
| `data.whitelist.refresh` | 刷新白名单类插件数据 |

`http.request` 需要插件同时声明 `net:http` 权限。它不会执行插件后端代码，只会按 manifest 中声明的 `request` 发起 HTTP/HTTPS 请求，并限制超时和响应体大小。请求中的字符串支持模板变量：

- <code v-pre>{{settings.xxx}}</code>：引用插件设置项，例如 `baseUrl`、`apiToken`。
- <code v-pre>{{input.xxx}}</code>：引用动作执行前让管理员填写的输入项。
- <code v-pre>{{plugin.id}}</code>、<code v-pre>{{plugin.name}}</code>、<code v-pre>{{plugin.version}}</code>：引用当前插件信息。

`request` 支持 `method`、`url` 或 `baseUrlSetting + path`、`headers`、`query`、`body`、`timeoutMs`、`responseType` 和 `auth`。`auth` 可选 `bearer`、`header`、`cookie`，也可以直接通过 `headers` 声明认证头。

对接 3x-ui 这类提供 Swagger/OpenAPI 的面板时，可以把面板地址和 API Token 放到 `settingsSchema`，再把具体接口做成动作。示例：

```json
{
  "permissions": ["net:http"],
  "settingsSchema": [
    {
      "key": "baseUrl",
      "label": "3x-ui 面板地址",
      "type": "url",
      "placeholder": "https://xui.example.com"
    },
    {
      "key": "apiToken",
      "label": "API Token",
      "type": "password"
    }
  ],
  "actions": [
    {
      "id": "list-inbounds",
      "label": "读取入站列表",
      "type": "http.request",
      "request": {
        "method": "GET",
        "baseUrlSetting": "baseUrl",
        "path": "/panel/api/inbounds/list",
        "headers": {
          "Authorization": "Bearer {{settings.apiToken}}"
        },
        "responseType": "json",
        "timeoutMs": 10000
      }
    },
    {
      "id": "get-inbound",
      "label": "读取指定入站",
      "type": "http.request",
      "inputSchema": [
        {
          "key": "inboundId",
          "label": "入站 ID",
          "type": "number",
          "required": true
        }
      ],
      "request": {
        "method": "GET",
        "baseUrlSetting": "baseUrl",
        "path": "/panel/api/inbounds/get/{{input.inboundId}}",
        "headers": {
          "Authorization": "Bearer {{settings.apiToken}}"
        },
        "responseType": "json"
      }
    }
  ]
}
```

具体 3x-ui 路径、请求体和认证方式以 3x-ui 自身 OpenAPI 为准。ForwardX 插件层只负责保存配置、渲染输入表单、发起声明式请求和展示响应结果。

### 信任插件与面板 API

`panel.request` 用于需要直接管理 ForwardX 数据的插件。信任状态保存在当前面板的插件实例中，默认关闭，不能由 manifest 声明，也不会在插件安装或更新时自动开启。

执行一个面板动作必须同时满足：

1. 当前插件已启用。
2. 插件包含有效的 `panel.request` 高权限动作，详情页才会显示"插件信任"开关，并由管理员手动确认开启。
3. manifest 声明了该操作要求的细分权限。
4. `panel.operation` 位于 ForwardX 固定操作白名单中。

```json
{
  "permissions": ["read:users", "write:rules", "telegram:send"],
  "actions": [
    {
      "id": "list-users",
      "label": "读取用户",
      "type": "panel.request",
      "intent": "read",
      "panel": { "operation": "users.list" }
    },
    {
      "id": "toggle-rule",
      "label": "切换规则状态",
      "type": "panel.request",
      "intent": "write",
      "inputSchema": [
        { "key": "id", "label": "规则 ID", "type": "number", "required": true },
        { "key": "isEnabled", "label": "启用", "type": "boolean", "defaultValue": true }
      ],
      "panel": { "operation": "rules.toggle" }
    }
  ]
}
```

不包含 `panel.request` 的普通插件不会显示信任开关。插件升级新增或改变高权限操作时，面板会撤销旧授权并要求管理员重新确认。

高权限操作按资源拆分权限：`read:users`、`write:users`、`write:hosts`、`write:rules`、`write:tunnels`、`read:forward-groups`、`write:forward-groups` 和 `telegram:send`。已有的 `read:system`、`read:hosts`、`read:rules`、`read:tunnels`、`read:traffic` 继续用于只读操作。

当前操作覆盖系统摘要、用户及用户授权、主机、规则、隧道、转发组、流量摘要和 Telegram 消息发送。可用操作及其权限映射可以从插件开发能力接口的 `panelOperations` 查看。插件不能提交任意 tRPC 路径、SQL 或后端代码。写操作复用面板已有业务校验；返回结果会递归移除密码、2FA Secret、会话 Token、Agent Token、隧道 Secret 和证书私钥。所有允许、拒绝和失败的高权限动作都会写入面板审计日志，但不会记录动作参数。

### Agent 操作

`agent.request` 需要关联一个 `host-asset-sync` 使用页。目标主机来自该使用页已经保存的生效主机，不接受插件自行指定任意主机。

动作通过 `intent` 声明用途并使用对应权限：
