# DSH Plugins

Plugins for **DeepSeek Harness (DSH)**.

| Plugin | What it does | Type |
| --- | --- | --- |
| [`windows-desktop-control`](packages/windows-desktop-control) | Lets the agent see and drive your Windows desktop through Windows-MCP | MCP bridge |
| [`one-step-rewind`](packages/one-step-rewind) | `/rewind` rolls the last Turn — conversation *and* the files it changed — back | Host + client bundle |

## Layout

```
packages/
  windows-desktop-control/   DSH bundle that inserts an MCP client
  one-step-rewind/           DSH bundle with host plugin and web client
```

Each directory is a self-contained DSH plugin bundle: `package.json` declares the
bundle through the `dsh` field, and `cordis.patch.yml` holds the patch applied to
the Cordis config when the bundle is enabled.

## Installing

Both plugins install the same way — point DSH at the package directory:

```powershell
dsh plugin install ./packages/one-step-rewind
dsh plugin install ./packages/windows-desktop-control
```

Or link them into a profile manually and enable them in the plugin list:

```powershell
New-Item -ItemType SymbolicLink `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\one-step-rewind" `
  -Target ".\packages\one-step-rewind"
```

## windows-desktop-control

A thin DSH bundle: it inserts a single `@deepseek-ai/dsh-mcp-client` entry that
launches [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) over stdio and
exposes its tools as `mcp__windows__<tool>`.

Prerequisites:

- `windows-mcp` installed, normally at `%USERPROFILE%\.local\bin\windows-mcp.exe`
- Python 3.10+ on the machine that runs the plugin

The `Registry` and `PowerShell` tools are excluded in
[`cordis.patch.yml`](packages/windows-desktop-control/cordis.patch.yml), so this
connection grants no registry access and no arbitrary shell execution. Windows-MCP
does not elevate itself.

> **The binary path is machine-specific.** `cordis.patch.yml` ships with an
> absolute path. Edit `command:` to match your own install before enabling the
> plugin, or the MCP server will fail to start.

While the agent holds the desktop it shows an on-screen indicator. Move the mouse
substantially, or press <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Backspace</kbd>,
to take control back. Screenshots and UI-tree snapshots are sent to your model
provider as images and text, so whatever is on screen reaches that provider.

## one-step-rewind

Run `/rewind`. A confirmation dialog lists every file the Turn changed, warns
about files edited again after the Turn finished, and offers **确认撤回 / 取消**.
On confirmation the window continues in a new conversation that ends where the
rewound Turn began; the old conversation is hidden from the sidebar and deleted
after three days.

The hard one-step limit needs no bookkeeping: a Session may only rewind a Turn it
started itself, and a freshly forked child has no own Turn, so it cannot rewind
again until you send a new message.

Covered: the Turn's conversation history, and the workspace files it changed —
including edits made by shell commands, because the file half is a whole-tree
snapshot rather than a record of file-tool calls.

Not covered, and stated in every confirmation: scheduled tasks, goals created
during the Turn, subagent output, and external side effects such as requests
already sent to a network service.

See [`packages/one-step-rewind/README.md`](packages/one-step-rewind/README.md)
for how the shadow-git snapshot and the window hand-off work, and for the full
list of limits.

## License

MIT
