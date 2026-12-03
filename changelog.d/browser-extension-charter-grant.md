---
category: Added
---

- **A charter can name browser-extension operations per site** — a governed Chrome-extension run with high-risk steps used to ask a human every time. A signed charter can now grant `browser:extension_execute` for one https origin and one operation (`submit_form`, `upload_file`, `download_file`, `delete` or `settings_change`); a run proceeds without asking only when every high-risk operation it contains is granted for that origin and the charter names `browser:extension_execute` among its irreversible actions. `purchase` and `credential_submit` cannot be granted and always go to a human.
