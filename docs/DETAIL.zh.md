![版本列表与回退箭头，上图当前版本、下图回退目标](preview.svg)

# dsh-rollback-tool

把你正在运行的 DeepSeek Harness 安装备份成快照、列出官方可下载版本、下载并解包，在 DSH 退出后切换到目标版本；任何一步失败都会自动恢复原版本。纯 JavaScript 实现，不依赖系统 `7z`、`tar`，也不需要捆绑的 Python。

## 功能

- **状态**：安装路径、版本号、DSH 是否仍在运行、哪些文件可写。
- **快照**：把整个安装目录复制到 DSH 数据目录，逐文件核对文件数与字节总数一致后才登记。
- **版本列表**：解析官方 stable / beta feed 与 GitHub tags，两者互补合并。
- **下载与解包**：下载官方安装包，定位内嵌 7z 容器（`37 7A BC AF 27 1C`），用内置 LZMA/LZMA2/BCJ 解码器解出安装树，不改动当前安装。
- **回退**：先把当前安装与快照互相校验，再备份、删除、换入；任何一步失败都还原。
- **延迟切换**：DSH 运行中无法替换自身安装目录，可交给独立进程，等你退出后再完成交换。

## 使用

打开插件详情页的「版本回退」面板：当前版本与运行状态、已保存快照、官方版本列表、待执行的回退计划。

也可以直接让助手调用工具：

| 工具 | 作用 |
| --- | --- |
| `dsh_rollback_status` | 当前安装、版本与快照 |
| `dsh_rollback_list_versions` | 官方可下载版本 |
| `dsh_rollback_download_version` | 下载安装包并解包载荷 |
| `dsh_rollback_snapshot` | 为当前安装创建快照 |
| `dsh_rollback_prepare` | 暂存一次回退 |
| `dsh_rollback_apply` | 立即执行已暂存的回退 |
| `dsh_rollback_schedule` | 交给等待 DSH 退出的进程执行 |
| `dsh_rollback_cancel` | 放弃已暂存的计划 |
| `dsh_rollback_delete_snapshot` | 删除快照 |

## 安全

- 快照存放在 DSH 数据目录，位于安装树之外，替换安装不会波及。
- DSH 仍占用安装目录时拒绝直接回退，除非改用延迟切换。
- 在删除任何文件之前，当前安装与快照会先互相校验。
