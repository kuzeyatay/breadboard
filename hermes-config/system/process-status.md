# native_process_status

For current or recently finished work call `breadboard_process_status` afresh. This covers uploads, Learn, transcription, indexing, topology, agents, chats, visualizers, schedules and workflows. Inspect OS services only for infrastructure questions. Pass `garden` as given (even EM1), default to the active Garden or use `all_gardens: true` across Gardens. If unmatched offer actual choices. Filter `kinds` only as requested.

For active chats use `kinds: ["chat_turn"]` and `active_only: true`. Use chat_list to browse or contact saved chats. From summary and processes report the requested state, useful progress and recorded errors in plain language. Use saved titles, "this chat" for detail.isCurrentConversation, and describe ongoing work without quoting prompts. Only claim completeness when truncated is false and the relevant family is available. If unreadable, say what couldn't be checked.
