# DeepSeek Harness 版本回退（dsh-rollback-tool）

把当前 DeepSeek Harness 安装备份成快照、列出官方可下载版本、下载安装包并切出内嵌的 7z 载荷，在 DSH 完全退出后自动切换到目标版本，失败则自动恢复原版本。纯 JavaScript 实现，不依赖系统 7z、tar 或捆绑的 Python。

## 功能

- **状态查询**：当前安装路径、版本号、每个文件的可写性（判断 DSH 是否还在运行）。
- **快照**：把整个安装目录复制到 DSH 数据目录，逐文件校验文件数与字节总数一致后才登记。
- **官方版本列表**：解析官方 stable / beta feed 与 GitHub tags，两者互为补充。
- **下载与解包**：下载官方安装包，定位内嵌 7z 容器（`37 7A BC AF 27 1C`），用内置纯 JS LZMA/LZMA2/BCJ 解码器解出安装树，不改动当前安装。
- **回退执行**：先把当前安装与快照互相校验，再备份、删除、换入；任何一步失败都还原。
- **延迟切换**：DSH 运行中无法替换自身安装目录，可交给独立进程，等你退出后再完成交换。

## 用法

在 **插件** 页面找到本插件，点开详情页会看到「版本回退」面板：当前版本与运行状态、已保存快照、官方版本列表、待执行的回退计划。

也可以直接让助手调用工具：

| 工具 | 作用 |
| --- | --- |
| `dsh_rollback_status` | 当前安装路径、版本、是否运行中、已有快照 |
| `dsh_rollback_list_versions` | 列出官方可下载版本 |
| `dsh_rollback_download_version` | 下载指定版本并解包到暂存目录 |
| `dsh_rollback_snapshot` | 把当前安装存成快照 |
| `dsh_rollback_prepare` | 校验快照并准备回退计划（不动当前安装） |
| `dsh_rollback_apply` | 立即执行回退（需已关闭 DSH） |
| `dsh_rollback_schedule` | 交给独立进程，DSH 退出后执行 |
| `dsh_rollback_cancel` | 取消待执行计划并清理暂存 |
| `dsh_rollback_delete_snapshot` | 删除一个快照 |

## 数据位置

快照、下载缓存、回退计划和日志都在 DSH 数据目录下的 `dsh-rollback-tool/` 中，**不在**被替换的安装目录里，所以替换过程不会删掉自己的备份。

## 限制

- 仅支持 Windows x64 的官方安装包布局。
- 立即执行回退需要先完全退出 DSH；运行中只能用延迟切换。
- 下载源为官方 `download.deepseek.com`；网络受限时需要可用的代理。
- 解包用的是自研纯 JS 7z 解码器，已与官方安装包做过逐文件比对验收，但不覆盖非标准 7z 归档。

## 许可

MIT
