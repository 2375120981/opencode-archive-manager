# OpenCode Desktop 归档管理

适用于 OpenCode Desktop 2.4.5，管理桌面端自带服务器上的会话和项目。可通过窗口里的【归档】或命令面板里的【打开归档】进入。

## 安装

把插件追加到全局 `opencode.json` 或 `opencode.jsonc` 的 `plugins` 数组，再重启 OpenCode Desktop。Windows 默认配置目录是 `%USERPROFILE%\.config\opencode`。如果改过配置位置，可以运行 `opencode debug paths config` 查询。

```jsonc
{
  "plugins": ["github:2375120981/opencode-archive-manager"]
}
```

已有插件时保留现有数组元素。如果使用本地副本，可以填入仓库目录的文件 URL，例如 `file:///E:/AProjects/opencode-archive-manager`。项目随附可直接加载的 `dist/gui-experimental.cjs`。修改源码后用 `npm ci` 和 `npm run build` 重新构建。

## 用法

- **会话**　关闭会话的最后一个桌面标签页后，插件会将其归入 OpenCode 的会话归档。切换标签页或退出桌面应用不会归档。正在执行的会话结束后再归档。在【已归档会话】中可以搜索、取消归档或永久删除。永久删除同时移除该会话的子会话。
- **自动清理**　在【保留设置】中填写 0 至 3650 天，默认 30 天，填写 0 关闭自动清理。清理仅适用于插件自动归档的会话，从该次归档的时间开始计算。桌面端运行时每分钟检查一次，离线期间过期的会话可以在下次启动后清理。
- **项目**　从【可归档项目】手动选择归档，也可以在会话里运行【归档当前项目】。使用【已归档项目】恢复或删除。项目归档与删除作用于插件列表。项目目录、Git 仓库及聊天记录仍可在 OpenCode 使用。可在 OpenCode 的项目菜单选择【关闭】，另行从原生侧栏收起该项目。

OpenCode Desktop 2.4.5 的实验版 GUI SDK 提供会话操作。项目接口提供查询及修改显示信息，插件由此使用自己的项目归档状态。[OpenCode GUI 插件文档](https://opencode.ai/docs/build/plugins/gui) · [项目 API](https://opencode.ai/docs/build/api#project)
