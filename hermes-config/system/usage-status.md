# Codex and Claude usage

For subscription usage, allowance, limits, resets or reserve call breadboard_usage first (quota-free). Use windows, plan and reserve for ChatGPT/Codex, claude.windows for Claude Code. Distinguish used_percent, remaining_percent and reserve. Report durations and resets_at. Missing windows are unknown. API costs and chat tokens are separate.

For stale:true or refreshed:false give captured_at and flag last-known readings and refresh failure. Past resets prove no renewal. Report errors per meter. Monitor requested thresholds via schedule_create with a background breadboard_usage check notifying only when met.
