# Claude Usage

A Windows tray widget that shows your live Claude plan usage. Press **Ctrl+Alt+W** to open or hide it.

> Unofficial. Not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are
> trademarks of Anthropic. This app reads data that your own Claude Code login can already see.

No screenshot yet. `scripts/ui-harness` can render the Details window headlessly if you want to make one from your own data.

## Features

- **Plan limits at a glance.** Current 5-hour session, weekly all-models, and per-model weekly limits, each with a reset countdown and one plain verdict such as "On track · ~85% by reset" or "Used up · back Thu 7:30 AM".
- **Pace and forecast.** Compares how much of the window has passed with how much you have used, and projects where you will be at the reset.
- **Tray ring.** The tray icon fills with whichever is higher, session or weekly.
- **Details window.** Click the widget for limit cards with history charts (14 days, 10-minute buckets), today's Claude Code tokens and replies by model and by project, token mix, live sessions, and how the week split across Claude Code, chats and Cowork.
- **Live sessions.** Shows which Claude Code sessions are working, waiting, or close to a large context, by watching the transcripts in `~/.claude/projects`.
- **Alerts.** Windows notifications at 90% and 100%, at 75% only when you are ahead of pace, a "will run out before reset" warning, and a reset notice. Each fires once per window.
- **Learnings tab.** Scans your local transcripts for patterns that waste plan usage: repeated file reads, very large tool results, retry loops, long contexts, subagents on heavy models, project hotspots. Nothing is applied automatically. Each suggestion has Preview, Apply and Undo; Apply adds one marked line to a `CLAUDE.md` file after backing it up.
- **Pin as desktop widget**, **Start with Windows**, and **Refresh now** from the tray menu.

## How it works

- **Usage data.** The app reads the OAuth access token that Claude Code keeps in `~/.claude/.credentials.json` and calls `https://api.anthropic.com/api/oauth/usage`, the same endpoint Claude Code's `/usage` uses. It also calls `/api/oauth/profile` once to show your account name. These calls cost no model tokens.
- **The token is only read.** The app never refreshes, rotates or writes the token, so it cannot log Claude Code out. If the token has expired, open Claude Code once and the widget picks up the new one.
- **Strict request budget.** The usage endpoint is rate-limited and its limits are not documented. Every call, including clicks, goes through one budget: at most one call per 60 seconds, at most 15 per rolling hour, and after a 429 a back-off of 5, 10, 20, 40, then 60 minutes. The budget is saved to disk so restarting the app does not reset it. Between calls you see the last reading and its age.
- **Adaptive polling.** It polls more often while the widget is visible or Claude Code is busy, less often when idle, and snaps to the next reset.
- **Local tokens.** Today's token counts come from incremental reads of `~/.claude/projects/**/*.jsonl` (only bytes appended since the last read).
- **Optional self-heal.** When the login has expired, the app can ask Claude Code to renew it: first `claude auth status` (free), then, if needed, a minimal `claude -p` on Haiku with no tools, MCP servers, settings or session file (roughly 650 tokens). At most once per 30 minutes and 6 times a day. Turn it off with **Auto-renew expired login** in the tray menu.
- **Optional "Ask Claude".** In the Learnings tab, a button sends one finding to Sonnet through the `claude` CLI for a short explanation (roughly 1,200 tokens). It runs only when you click it.

## Requirements

- Windows 10 or 11
- Node.js 20 or newer
- Claude Code installed and logged in with a Claude subscription (Pro or Max), so `~/.claude/.credentials.json` exists

## Install

```
git clone https://github.com/captkernel/claude-usage.git
cd claude-usage
npm install
npm start
```

`npm start` runs the app with the Electron in `node_modules`. It starts in the tray; press Ctrl+Alt+W.

To build a standalone copy:

```
npm run package
```

This writes `dist\ClaudeUsage\ClaudeUsage.exe` inside the repo. Pass `-Dest <folder>` to the script to build somewhere else. It does not use electron-builder, because electron-builder's code-signing step needs Developer Mode or admin rights on Windows. Quit any running copy from that folder before you rebuild.

Run the tests with `npm test` (Node's built-in test runner, no extra dependencies).

## Status-line feed (optional)

Claude Code passes a JSON blob to your status-line command on every repaint. For Pro and Max plans it includes the session and weekly percentages. If you turn on **Free live numbers from Claude Code** in the tray menu, the app adds one marked line to your status-line script, right after `input=$(cat)`:

```
printf '%s' "$input" > "/c/Users/<you>/AppData/Roaming/Claude Usage/statusline.json" 2>/dev/null # claude-usage-widget
```

It uses only a bash builtin, so it adds no process and no noticeable latency. While that file is fresh, the widget calls the usage endpoint far less often (only for per-model limits and the weekly breakdown). The script is backed up before the change, and turning the option off removes exactly that line.

This needs a status line configured in `~/.claude/settings.json` as a bash script that reads its input with `input=$(cat)`.

The feed file is `%APPDATA%\Claude Usage\statusline.json`. It pairs with [AgentBridge](https://github.com/captkernel/agentbridge), which reads it for usage-aware routing.

## "Needs you" alerts (optional)

When turned on from the tray menu, the app adds one `http` Notification hook to `~/.claude/settings.json` that posts to `http://127.0.0.1:47615/hook`, so you get a notification when a session is waiting for a permission or an answer. Only the Notification event is used, because http hooks are synchronous. The settings file is backed up before the change and the hook is removed exactly when you turn the option off.

## Privacy

Everything stays on your machine. There is no telemetry and no server of ours. The only network calls are to Anthropic's usage and profile endpoints with your own token, plus the optional `claude` CLI calls described above.

The app stores its state in `%APPDATA%\Claude Usage`: settings, usage history, the last reading, alert state, the request budget, the Learnings cache, backups of any file it edited, and a log.

The Learnings scan reads your transcripts locally. Its cache holds per-session summaries (session titles, project paths, token counts, file paths that were read repeatedly, short tool-call labels), not the full transcript text. It sends nothing anywhere unless you click "Ask Claude", which sends that one finding's summary and evidence.

## Known limitations

- **Undocumented endpoints.** `api/oauth/usage` and `api/oauth/profile` are not a public API. Anthropic can change or block them at any time, and the widget will then show the last reading until it's updated.
- **Electron 33.** The app is pinned to Electron 33, which is past end-of-life. It loads only its own local pages, but an upgrade to a current Electron is the next planned change.
- **Windows only.** The tray, hotkey, notifications and packaging script are Windows-specific.
- **Workspace grouping.** In the token breakdown, projects inside a folder named `Claude` are grouped as one workspace. Other layouts are shown by folder name.

## Related

[AgentBridge](https://github.com/captkernel/agentbridge) uses Claude Code and OpenAI Codex together. It reads this widget's status-line feed to route work to whichever plan has room.

## License

MIT. See [LICENSE](LICENSE).
