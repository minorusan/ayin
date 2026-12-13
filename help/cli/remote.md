`ayin --remote` starts an interactive session with no screen. It is what `ayin serve` runs for each session it starts.

Everything a TUI session does still happens — chat and task turns, slash commands, `/model`, popups — except painting. Input arrives only through the session routes (`ayin session --help`), and every popup waits for SendPromptReply. Overlays (`/summary`, a slash tool's page) arrive as chat lines instead.

It differs from `-p`: headless runs one unattended task, approves everything and exits. A `--remote` session is attended — from wherever its routes are reached — and stays until it is ended.
