![Version list with a rollback arrow: current version above, target below](preview.svg)

# dsh-rollback-tool

Back up the DeepSeek Harness installation you are running, list the official versions, download one, and switch back to it after DSH quits — automatically restoring the original if anything fails. Pure JavaScript: no system `7z`, no `tar`, no bundled Python.

## What it does

- **Status** — installation path, version, whether DSH is still running, and which files are writable.
- **Snapshot** — copies the whole installation into the DSH data directory and registers it only after the file count and total byte size match, file by file.
- **Version list** — reads the official stable/beta feeds and GitHub tags, and merges the two. It scrolls inside its own box and folds away, so a long feed never buries the snapshots below it.
- **Download and unpack** — fetches an official installer, locates the embedded 7z container (`37 7A BC AF 27 1C`), and unpacks the installation tree with a built-in LZMA/LZMA2/BCJ decoder. Your current install is untouched.
- **Rollback** — verifies the live installation against the snapshot, backs up, deletes, then swaps in. Any failing step restores the original.
- **Deferred switch** — DSH cannot replace its own installation while running, so the swap is handed to a separate process that waits until you have quit.

## Using it

The panel shows up in two places, with the same content:

- **Settings → Version rollback** — its own page in the settings panel, with a matching icon.
- **The plugin's own detail page**, under its content.

Both show the current version and run state, saved snapshots, the official version list, and any pending rollback plan.

The sidebar entry is off by default. Turn on **Show in the sidebar** under **Settings → Version rollback → Where it shows up**, and a "Version rollback" entry appears in the sidebar opening the same panel; turning the switch off removes it immediately. The choice is persisted in the DSH data directory and survives restarts.

Or ask the assistant to call the tools directly:

| Tool | Purpose |
| --- | --- |
| `dsh_rollback_status` | Current installation, version and snapshots |
| `dsh_rollback_list_versions` | Official downloadable versions |
| `dsh_rollback_download_version` | Download an installer and unpack its payload |
| `dsh_rollback_snapshot` | Snapshot the current installation |
| `dsh_rollback_prepare` | Stage a rollback to a snapshot |
| `dsh_rollback_apply` | Run the staged rollback now |
| `dsh_rollback_schedule` | Hand the staged rollback to a process that waits for DSH to exit |
| `dsh_rollback_cancel` | Discard the staged plan |
| `dsh_rollback_delete_snapshot` | Delete a snapshot |

## Safety

- Snapshots live in the DSH data directory, outside the installation tree, so replacing the install never touches them.
- A rollback refuses to run while DSH holds the installation open, unless you use the deferred switch.
- Before a single file is removed, the live installation and the snapshot are verified against each other.
