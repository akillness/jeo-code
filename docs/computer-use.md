# Desktop computer use

Enable the desktop tool for one interactive session with `/computer on`; `/computer off` disables it again. For CLI use, set `computer.enabled: true` in `~/.jeo/config.json`. This does not grant operating-system permissions. Use an image-capable model to inspect screenshots.

## Requirements

- **macOS:** `screencapture` (built in) for screenshots, `cliclick` for pointer/keyboard input, and built-in `osascript`/Quartz/System Events for scrolling, middle-clicks, single-character modifier chords (`Cmd+C`/`Cmd+V`/`Cmd+A`), display bounds (`NSScreen.frame`), and Secure Input probing. Install `cliclick` yourself if missing (`brew install cliclick`). Grant Screen Recording and Accessibility permission to the terminal/application running jeo in System Settings → Privacy & Security. Relaunch the host after changing permissions if macOS requires it.
- **Linux/X11:** `scrot` for screenshots, `xrandr` (optional) for multi-monitor bounds, and `xdotool` for input with an active X display. Native Wayland sessions without an X11 `DISPLAY` are explicitly rejected with an actionable error.
- **Windows:** this desktop backend is not supported; it returns an explicit error rather than attempting Linux commands.

The configuration gate, tiered risk policy, and fail-closed host supervisor remain in force. jeo does not automatically install tools or change OS privacy settings.

## P0 Core Behavior

- **Cross-provider Pareto capture & HiDPI mapping:** Screenshots are resized aspect-preserving to at most `1280×768` (snapped to multiples of 16) and encoded under a `600 KB` raw ceiling (`≤ 800 KB` base64, leaving `≥ 20%` headroom under sandbox `MAX_FRAME_BYTES = 1_000_000`). Pointer coordinates default to image pixels (`coordSpace: "image"`) and are mapped with center-pixel rounding against full display bounds (`NSScreen.frame` / `xrandr`, avoiding notch/menu-bar offsets and non-integer Retina "More Space" drift). Negative multi-monitor coordinates are formatted with `cliclick`'s `=` prefix (`c:=-400,=200`). Pass `coordSpace: "display"` to supply raw logical OS coordinates.
- **Auto-capture, smart settle & batching:** Mutating actions automatically settle (`settleMs: 120`, `maxSettleMs: 800`) and attach a post-action screenshot unless `captureAfter: false`. `batch` runs sequentially under a single tool call, stops on first failure or abort, checks supervisor state before each mutating sub-action, and captures once at the end.
- **Actions:** `screenshot`, `screen_info`, `click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `move`, `drag` (supports 2-point `fromX`/`fromY` → `x`/`y`), `scroll` (`deltaX`/`deltaY` integers in `-1000..1000`; positive Y scrolls up), `type`, `keypress` (with macOS and Linux alias normalization), `wait` (`0..60 s`, abortable), and `batch`.
- **Epoch screenshot compaction & privacy:** Active epochs stay append-only for provider prompt-cache efficiency; older screenshots batch-downscale to `≤ 448×288` (`detail: "low"`) at epoch transitions and collapse past thumbnail or `12 MB` image byte caps. Session JSONL files omit raw inline screenshot base64 by default (storing metadata references `imageRefs` plus TTL-pruned `~/.jeo/tmp-frames/`; opt in with `computer.persistScreenshots: true` or `JEO_PERSIST_SCREENSHOTS=1`).
- **Safety gates & audit redaction:**
  - Supervisor liveness is owned by the host (`/computer on|off` or CLI runner) via a 500 ms heartbeat timer — tool handlers never self-arm. `Esc`/`Ctrl+C` triggers `computerSupervisor.triggerStop()` and aborts running subprocesses via `AbortSignal` (`SIGKILL`).
  - `computer` is excluded from sandbox guest `DEFAULT_TOOLS` (only host-mediated `__computer` exists) and excluded from `subagentToolset` by default.
  - `CuaRiskPolicy` blocks destructive hotkeys (`Cmd+Q`, `Cmd+Shift+Delete`, `Alt+F4`, `Ctrl+Alt+Del`, etc.), credential/security apps (`Keychain Access`, `1Password`, `SecurityAgent`, etc.), OS Secure Input (`IsSecureEventInputEnabled()`), and cross-step split-payload command smuggling.
  - `.jeo/computer-audit.jsonl` redacts `type` text to `{ redacted, textLen, sha256Prefix }` unless `JEO_COMPUTER_AUDIT_PLAINTEXT=1`. Structured telemetry emits under `ops-log` category `"computer"`.
  - Screen observations returned to the model are wrapped in `<untrusted_screen_observation>` boundaries with floored centisecond elapsed time (`dt`) and tile `diff` percentage.

## Troubleshooting

A missing executable, denied OS permission, or unavailable display is an execution failure, not a successful action. A successful screenshot only proves capture works; macOS without Screen Recording permission can return blank wallpaper instead of throwing. Always verify visible state after input.

## Credits

The Pareto capture sizing, watermarked epoch screenshot compaction, smart settle polling, floored `dt` timing, and green-stripe `(511, 413)` offline virtual-desktop test design were inspired by *FlashCUA: Turning Open-Source VLMs into Real-Time Computer-Use* (Aggarwal & Welleck, 2026, CMU L3 Lab). All code and prompt text in `jeo-code` are clean-room implementations.
