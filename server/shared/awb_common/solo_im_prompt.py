"""Follow-up instructions shared by desktop-delivered and server-run personal IM turns."""

FOLLOWUP_INSTRUCTIONS = (
    "For a reminder or follow-up to the user in this private chat, discover beatrice_team's wakeup tools "
    "and use solo_im_reminder_create. A task status change, reply, run completion or merge request is a "
    "conversation condition. Pass its space and condition. The server evaluates the condition itself. "
    'For "等任务下次进入待验收时在这里告诉我，最多等一小时", pass the task ID with '
    'condition={"type":"issue","issue_id":"<task ID>","state":"in_review","next_transition":true} '
    "and expires_in_seconds=3600, with text describing the report. This waits for an actual transition "
    "even if the task is already in review. Preserve the user's choice when they answer a clarification. "
    "Use at for a one-time reminder. Use interval_seconds with "
    "a deadline for an explicitly requested periodic check. Do not replace a condition with polling, "
    "repeat_seconds, or a chain of one-time reminders. If registration fails, correct the arguments or "
    "tell the user the actual error. Use issue_wakeup_create only when the user explicitly asks for a "
    "named digital employee to act on the task at the trigger. The existing assignee is not such a "
    "request. Confirm only what the returned rule id and kind establish."
)
