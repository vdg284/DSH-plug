# windows-desktop-control

A DSH bundle that connects [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)
to DeepSeek Harness, giving the agent eyes and hands on a Windows desktop.

## What the agent gets

Tools appear as `mcp__windows__<tool>`:

- **Screenshot** / **Snapshot** — screen capture and UI-tree inspection
- **Click**, **Type**, **Move**, **Scroll**, **Shortcut**, **MultiEdit**, **MultiSelect** — input
- **App**, **Wait**, **WaitFor** — window and application control
- **Clipboard**, **Process**, **FileSystem**, **DisplayInventory** — system access
- **Scrape** — web content fetching

`Registry` and `PowerShell` are excluded, so this connection grants no registry
access and no arbitrary shell execution. Windows-MCP does not elevate itself.

## Install

```powershell
dsh plugin install ./packages/windows-desktop-control
```

Before enabling, edit `cordis.patch.yml` and set `command:` to your own
`windows-mcp.exe` path — the shipped value is machine-specific:

```yaml
- insert:
    - id: windows-desktop-control
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: windows
        transport: stdio
        command: 'C:\Users\<you>\.local\bin\windows-mcp.exe'
        args:
          - serve
          - '--exclude-tools'
          - 'Registry,PowerShell'
        startupTimeoutMs: 120000
        failOnStartupError: true
```

Install Windows-MCP itself if you have not already:

```powershell
pip install windows-mcp
```

## Taking control back

While the agent holds the desktop, an on-screen indicator is shown. Move the
mouse substantially, or press <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Backspace</kbd>,
to reclaim control.

## Privacy

Screenshots and UI-tree snapshots are sent to your model provider as images and
text. Whatever is visible on screen reaches that provider. Turning the plugin off
removes all of these tools.
