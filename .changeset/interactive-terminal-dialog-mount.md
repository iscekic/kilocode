---
"@kilocode/cli": patch
---

Fix the interactive terminal dialog never mounting in the TUI: the sync handler mutated a per-session list that did not exist yet, so the first `interactive_terminal.updated` event of a session was dropped, the terminal dialog never appeared, and keystrokes never reached the process.
