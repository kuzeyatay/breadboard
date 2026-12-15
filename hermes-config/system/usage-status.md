# Codex and Claude usage

For subscription usage, remaining allowance, limits, resets or reserve call `breadboard_usage` first. The read costs no quota. ChatGPT/Codex uses windows, plan and reserve. Claude Code uses claude.windows. Distinguish used_percent and remaining_percent, report actual durations and resets_at, and explain reserve separately. Null or unreported windows are unknown. This measures allowance, not API costs or chat tokens.

For refreshed:false or stale:true label readings last-known and mention refresh failure and captured_at. A past reset proves no renewal. Explain each unavailable meter's error independently. To watch a threshold use schedule_create with a background prompt checking breadboard_usage and notifying only when met.
