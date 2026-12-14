# Passage

**GitHub 与 Hugging Face 资源，一步直达。**

粘贴一个链接，浏览公开仓库，或获取资源代理地址。

## 项目介绍

Passage 是一个运行在 Cloudflare Workers 上的轻量资源工具。仓库概览、Releases、文件目录和 README 入口集中在同一个页面；Raw、Blob、Release、Archive 等资源链接则可直接转换为代理地址。

界面采用黑白 Material 3 风格。首页只需输入一个链接，提交后展开结果。默认跟随系统深浅色，点击右上角的主题按钮可切换并记住偏好。点击问号可查看使用帮助。整个应用包含在一个 `worker.js` 中，无需前端框架、安装依赖或构建步骤。

## 主要功能

- **浏览仓库**：查看描述、Stars、Forks、语言、默认分支和更新时间。
- **获取版本**：每个 Release 可独立展开；超过 4 个版本时，仅最新版默认展开。
- **查看文件**：目录按需加载，支持根目录筛选，以及 GitHub、Raw 和代理下载入口。
- **资源代理**：识别 Raw、Blob、Release、Archive、Gist、codeload 和 jsDelivr 链接，支持复制或直接打开生成的地址。
- **Hugging Face 下载**：支持公开模型、数据集和 Space 的单文件下载，保留 Range 分段请求。
- **便捷操作**：复制代理克隆命令，使用 `/` 聚焦输入框、`Esc` 清空输入，可通过浏览器前进和后退切换已提交的链接。
- **减少重复请求**：缓存 GitHub API 数据、合并相同请求，并在限流后暂停访问。

## 使用方法

打开部署后的页面，粘贴链接并点击「浏览仓库」或「生成代理」。

| 输入 | 用途 |
| --- | --- |
| `https://github.com/owner/repository` | 浏览公开仓库 |
| `https://raw.githubusercontent.com/owner/repository/main/file.txt` | 获取源码文件代理地址 |
| `https://github.com/owner/repository/releases/download/v1.0.0/app.zip` | 获取 Release 附件代理地址 |
| `https://huggingface.co/google-bert/bert-base-uncased/blob/main/config.json` | 下载模型配置 |
| `https://huggingface.co/datasets/owner/data/resolve/main/train.csv` | 下载数据集文件 |
| `https://huggingface.co/spaces/owner/demo/raw/main/app.py` | 查看原始文件 |

Hugging Face 支持 `huggingface.co` 和 `hf.co`。文件预览链接中的 `blob` 会自动转换为 `resolve` 下载链接，`raw` 保留原始语义。仅支持无需认证的单文件链接，仓库浏览和克隆功能仅适用于 GitHub。

也可以将完整资源链接直接接在下载域名和路径前缀后。未配置独立下载域名时使用站点地址。

```text
https://dl.he4001.cc/https://raw.githubusercontent.com/owner/repository/main/file.txt
```

仓库浏览页面提供 README 的阅读和下载入口，不直接渲染全文。

## 部署与配置

1. 在 Cloudflare Workers 创建 Worker。
2. 将本仓库的 `worker.js` 作为完整脚本部署。它使用经典 Service Worker 格式，入口为 `addEventListener("fetch", ...)`，替换模板时请替换整个文件。
3. 将 `dl.he4001.cc` 绑定到同一个 Worker，然后通过前端地址访问首页。

文件顶部的配置可以按需修改：

```js
var Config = {
  PREFIX: "/",
  DOWNLOAD_ORIGIN: "https://dl.he4001.cc",
  jsdelivr: 0,
  MAX_REDIRECTS: 4
};
```

| 配置项 | 说明 |
| --- | --- |
| `PREFIX` | 访问路径前缀，默认 `/`，也可设为 `/gh/` |
| `DOWNLOAD_ORIGIN` | 默认使用 `https://dl.he4001.cc`。设为空字符串时使用单域名 |
| `jsdelivr` | 设为 `1` 时，符合条件的 Blob、Raw 请求使用 jsDelivr。双域名模式由 Worker 回源，单域名模式由浏览器跳转 |
| `MAX_REDIRECTS` | 资源代理最多跟随的重定向次数，默认 `4` |

### 分离前端和下载域名

1. 将前端域名（例如 `gh.example.com`）和下载域名 `dl.he4001.cc` 绑定到同一个 Worker。可参考 [Cloudflare 自定义域名文档](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。
2. 使用默认下载域名无需添加环境变量。已有的 Worker 文本变量 `DOWNLOAD_ORIGIN` 会覆盖脚本默认值。更换域名时只填 HTTPS 地址，不加端口、路径、查询参数或片段。
3. 部署后从前端打开首页。仓库浏览和 API 留在前端，代理下载、复制的代理链接和 Git 克隆命令直接使用下载域名。前端的旧代理直链返回 404，下载域名的首页和仓库 API 也返回 404。

两个域名共用 `PREFIX`。例如设为 `/gh/` 时，在 `https://gh.example.com/gh/` 生成的代理地址如下。

```text
https://dl.he4001.cc/gh/https://github.com/owner/repository/releases/download/v1.0.0/app.zip
```

可选配置 `GITHUB_TOKEN` Worker Secret，用于 GitHub API 认证。仅浏览公开仓库时，无需授予私有仓库访问权限；不要将 Token 写入公开代码。

## 缓存与请求

GitHub API 数据默认缓存 5 分钟，过期后通过条件请求检查更新。同一运行实例内的重复请求会被合并，上游请求按顺序执行。

遇到限流时，服务按 GitHub 返回的时间暂停请求；临时故障时，可显示 30 分钟内的缓存数据并给出提示。这些措施能减少 API 消耗，但不能保证所有访问量下都不会触发限流。

## 项目文件

- `worker.js`：完整应用与部署入口。
- `docs/passage-preview.jpg`：首页截图（加入 Hugging Face 前）。
- `DEVELOPMENT.md`：开发结构与接口参考。

本地语法检查：

```sh
node --check worker.js
node --test worker.test.js
```
