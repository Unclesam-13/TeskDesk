# 任务台 TaskDesk

一个在自己电脑上运行的任务面板，用来管同时开着的好几个 AI（Claude、ChatGPT、DeepSeek……）和自己手上的事。点鼠标为主，也能直接说话。

![任务台截图](docs/preview.png)

## 能做什么

- **语音**：点麦克风说一句，比如“论文图表做完了，让 Claude 写游戏关卡对话，旧的登录页那个不做了”，它会自动标完成、新增任务、删除任务。不对就点“撤销”。语音转文字用 OpenAI（gpt-transcribe），理解和整理用 DeepSeek。
- **点鼠标**：点圆圈 = 完成；点“交给…” = 选哪个 AI（或自己）在做；点项目标签 = 换项目；点标题 = 改名。
- **AI 排序**：DeepSeek 直接把没做完的任务排好先后。
- **时段记忆**：离开一段时间（默认 3 小时）再回来就算新时段，上次没做完的会列在最上面，一点就能更新。
- **历史**：每个时段新增、完成、删除了什么都有记录，删错的能恢复。

## Windows 下载

到 [Releases](https://github.com/Unclesam-13/TeskDesk/releases/latest) 下载：

- **TaskDesk-Setup.exe**（推荐）：安装版，开始菜单和桌面都有图标，可以选开机自动启动。
- **TaskDesk-portable.exe**：免安装，双击就能用。

都不用装 Python。第一次运行如果提示“Windows 已保护你的电脑”，点 **更多信息 → 仍要运行**（程序没有买代码签名）。运行后右下角托盘有图标：双击打开，右键退出。数据在 `%LOCALAPPDATA%\TaskDesk\data`。

每次往 main 推代码，GitHub Actions 会自动重新打包（见 `.github/workflows/build-windows.yml`）。改版本号就改 `packaging/VERSION`。

## 从源码运行

需要 Python 3.8 或更新，不用装别的库。

- Windows：双击 `start-windows.bat`
- Mac：双击 `start-mac.command`（第一次提示无法打开，就右键 → 打开）
- 也可以运行：`python3 server.py`

浏览器会自动打开 http://127.0.0.1:8765 。弹出来的命令行窗口别关，关了程序就停了。

## 填 Key

右上角“设置”：

- OpenAI API Key：语音转文字
- DeepSeek API Key：整理任务、标完成和删除、AI 排序

填完点“保存并测试”。都不填也能手动加任务。Key 只保存在本机（源码运行时在 `data/settings.json`，安装版在 `%LOCALAPPDATA%\TaskDesk\data`），这个文件夹已经写进 `.gitignore`，不会被传到 GitHub。

## 数据

都在 `data/` 文件夹：`tasks.json` 是任务和历史，`backups/` 里每天自动备份一份，保留 14 天。

## 常见问题

- 麦克风没反应：点浏览器地址栏左边的图标，允许麦克风。推荐 Chrome 或 Edge。
- 连不上 OpenAI 或 DeepSeek：设置 → 高级 → 填代理地址，比如 `http://127.0.0.1:7890`
- Mac 提示证书验证失败：打开“应用程序 / Python 3.x”，双击 `Install Certificates.command`
- 换端口：设置环境变量 `TASKDESK_PORT`，比如 `TASKDESK_PORT=9000`

## 安全

程序只监听本机 `127.0.0.1`，并且只接受自己页面发来的请求，别的网站没法借用你的 Key。
