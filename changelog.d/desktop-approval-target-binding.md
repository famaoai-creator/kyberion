---
category: Fixed
---

- **Desktop approvals are bound to the action they were asked for** — the system actuator's approvals for agent-desktop AX actions, closing a Chrome tab and emptying the trash were not tied to their target: an approval granted for one action could be handed back for another (a different tab, app or typed text). Each request now carries a digest of the session and the whole action, and an approval is used only for that action. These actions also consult the accountability charter: when the tenant's signed charter names `desktop_destructive_action` and allows the action, it runs without asking, like the procedure dispatcher's destructive steps. Clipboard reads stay with a human because they can expose secrets.
