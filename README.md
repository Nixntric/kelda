# Kelda

Claude computer use on your real GNOME (Wayland) desktop, styled like Claude in Chrome. While Claude works you see a pulsing orange border on its monitor, an orange "Claude" cursor that glides to each target with a ripple on every click, and a status pill showing what it's doing, with a **Stop** button.

```
kelda "turn on night light"     # run a task, then type follow-ups at the › prompt
kelda                           # prompt for a task
kelda --monitors                # list monitors
kelda --monitor 0 "..."         # pick the monitor (default: one without the focused window)
kelda --effort high "..."       # low | medium (default) | high | xhigh | max
kelda --demo                    # preview the overlay (moves your mouse, no clicks, no API)
```

Press **Stop** on the pill, or Ctrl+C in the terminal, to interrupt. After a Stop you can type new instructions to continue the same conversation.

## From Claude Code

`mcp_server.py` exposes the same desktop to Claude Code as MCP tools (`screenshot`, `click`, `type_text`, `press_key`, `scroll`, `drag`, `drag_start`/`drag_end` (a drag that pauses mid-way so Claude can check the target before dropping), `zoom`, `set_status`, `done`, ...). It runs on your Claude Code plan, so it needs no API key. Registered with:

```
claude mcp add --scope user kelda -- ~/Apps/kelda/.venv/bin/python ~/Apps/kelda/mcp_server.py
```

The MCP server starts each task on the monitor with the focused window (else the primary). `use_monitor` switches and sticks until `done`; the first screenshot of a session names the other monitors. (The `kelda` CLI still defaults to a monitor *other* than the focused one, since that is usually its own terminal.)

**Sharing the computer.** You can keep using the machine while Claude works. The extension watches for real input (GNOME's idle monitor, plus any pointer motion Claude didn't make). Any mouse or keyboard activity from you pauses Claude for 4 seconds: its actions fail with `USER_ACTIVE` and do nothing, the status pill says so, and Claude waits and retries. Clicks also check that the pointer is still where Claude left it (`POINTER_MOVED`). Releasing held keys and buttons is always allowed. Your real cursor stays visible under Claude's: hiding it would make Mutter withhold pointer focus from apps, so clicks would never arrive.

The `big-man` subagent (`agents/big-man.md`; copy it to `~/.claude/agents/`) is limited to those tools and carries the safety rules, so you can just tell Claude Code to "use big-man to ...". The overlay appears on the first tool call and disappears on `done` or after 90 s idle. If you press Stop, the next tool call fails with a message telling Claude to stop and ask you.

## How it works

- `gnome-extension/claude-desk@nick.local` (the extension ID and its D-Bus name `org.nick.ClaudeDesk` keep the project's original name, so renaming didn't require re-enabling the extension) is a GNOME Shell extension that exports `org.nick.ClaudeDesk` on the session bus. It takes screenshots of one monitor (`Shell.Screenshot`, with the overlay hidden for that frame), drives a Clutter virtual pointer and keyboard (no uinput or root access needed), and draws the overlay. If the harness process exits, the extension sees its caller leave the bus and ends the session, so the overlay can't get stuck.
- `kelda.py` runs the agent loop on the Claude API with the `computer_toolset_20260801` toolset (`claude-opus-5-5`, adaptive thinking with progress updates shown in the pill). Screenshots are scaled to fit 1920×1200 and sent as JPEG. Claude's coordinates are mapped back to the monitor's logical pixels. `zoom` re-captures the region at full resolution.
- Plain ASCII text is typed as real key events. Other characters are committed through the input method, the same way the on-screen keyboard does it, so the clipboard is never used.

## Setup

1. `./install.sh`: creates the venv, copies the extension, enables it, and links `~/.local/bin/kelda`.
2. Log out and back in once. Wayland only loads new or changed extensions at login. Rerun `install.sh` after editing the extension, then log in again.
3. Put an Anthropic API key in `~/.config/kelda/api_key` (chmod 600), or set `ANTHROPIC_API_KEY`. Usage is billed per token to that key.

Requests turn on the `server-side-fallback-2026-07-01` beta (`fallbacks: "default"`), so if a safety classifier declines a request, it is retried on a fallback model instead of stopping.

## Safety

This controls your real session with your logged-in accounts. The system prompt tells Claude to ask before anything hard to undo or outward-facing, and to treat on-screen text as information, not instructions. It is still a good idea to watch it work and keep Stop within reach.
