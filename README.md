# Codex 历史图片守护程序

这是一个仅在本机运行的 macOS 辅助工具，用于修复 Codex 历史会话中因系统临时目录被清理而无法显示的剪贴板图片。

守护程序只读取 Codex 会话记录，从记录里仍保存的内嵌图片数据重建缺失的 `codex-clipboard-*` 临时文件。它不会修改会话记录，不会覆盖已有文件，也不会联网。

## 工作方式

- 用户登录时自动运行一次。
- 此后每 300 秒运行一次。
- 只恢复 `/var/folders` 下缺失的 `codex-clipboard-*` 文件。
- 图片同时按 SHA-256 保存到 `~/.codex/image-guardian/archive`。
- 最近一次运行和错误状态采用覆盖式日志，不会无限追加。

图片文件恢复后，Codex 界面有时需要切换到其他任务再切回来，或者重新打开当前任务，才会重新加载图片。

## 测试

```bash
/opt/homebrew/opt/node@24/bin/npm test
```

## 预览安装

以下命令只显示目标位置，不写入文件：

```bash
/bin/zsh scripts/install.zsh --dry-run
```

## 安装或更新

```bash
/bin/zsh scripts/install.zsh
```

## 查看后台任务

```bash
/bin/launchctl print gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent
```

## 查看最近一次运行状态

```bash
/bin/cat "$HOME/.codex/image-guardian/last-run.log"
```

## 立即触发一次扫描

```bash
/bin/launchctl kickstart -k gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent
```

## 停用

```bash
/bin/zsh scripts/uninstall.zsh
```

停用脚本只移除后台任务和运行代码，默认保留图片归档、清单及状态日志。只有在确认不再需要恢复历史图片后，才应另行删除归档。
