# Propose a page revision

Internal first-party workflow. This is an agent-profile instruction, not a
public skills.sh catalog entry or an installable slash command.

Use this workflow for a requested page edit or preview.

1. Confirm the issue: retrieve the page with `garden_get_page` and trace the
   questionable claim to its source using the internal source-tracing workflow.
2. Validate the target with `garden_run_proposal_validation` to confirm the page
   exists and a revision (rather than a new note) is appropriate.
3. Draft the revision. Prepare:
   - `pageSlug`: the page to revise
   - `originalText`: an exact, unique passage from the current page
   - `patchOrReplacement`: the replacement Markdown for that passage
   - `rationale`: why the change is warranted, referencing evidence
   - `evidenceAnchorIds`: the source anchors that support the change
4. Submit with `garden_propose_page_revision`. Set `reviewOnly` to true only
   when the user explicitly asks for a preview. YOLO saves an owner's edit
   immediately. Report `applied` as saved and `pending` as awaiting review.
