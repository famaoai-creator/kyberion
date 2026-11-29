---
category: Fixed
---

- macOS screenshots with an application or window title use a uniquely matched on-screen window. The operation fails when that window cannot be resolved or captured.
- Use `pnpm kyberion capture --window --app <name> [--title <name>]` to select a macOS window by application and optional exact title.
- Add `--list-windows` to see an app's window titles without taking a screenshot.
- `pnpm kyberion permissions status` shows Accessibility and System Events automation alongside the capture permissions.
