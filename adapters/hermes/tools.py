"""Tool declarations consumed by the Hermes context-engine tool registry."""


def _schema(name, description, properties, required=()):
    return {
        "name": name, "description": description,
        "parameters": {
            "type": "object", "properties": properties,
            "required": list(required), "additionalProperties": False,
        },
    }


def _string(description):
    return {"type": "string", "description": description}


TOOL_SCHEMAS = {
    "memory_view": _schema(
        "memory_view", "Inspect the referenced memories from this response or the previous response.",
        {"turn": {"type": "string", "enum": ["current", "previous"]}},
    ),
    "archive_lookup": _schema(
        "archive_lookup", "Read a redacted original conversation excerpt when its wording or source is needed.",
        {
            "handle": _string("Memory handle such as #a1."),
            "query": _string("Words in the original exchange."),
            "time_range": {
                "type": "object", "additionalProperties": False,
                "properties": {
                    "from": {"type": "integer", "description": "Inclusive Unix seconds."},
                    "to": {"type": "integer", "description": "Inclusive Unix seconds."},
                },
            },
        },
    ),
    "memory_correct": _schema(
        "memory_correct", "Use when the user corrects a memory. A short correction of the one default you just used is long_term when the current user gives no time or task limit. Ask if the target is ambiguous.",
        {
            "target": _string("The memory handle or words identifying the correction target."),
            "mode": {"type": "string", "enum": ["long_term", "temporary", "ambiguous"]},
            "evidence": _string("The exact current user wording containing the instruction."),
            "replacement": _string("Exact replacement wording from the current user message. Omit it for a clear retraction without a replacement."),
            "condition": _string("An explicit condition quoted from the current user message. Omit unless their current words supply one."),
        },
        ("target", "mode", "evidence"),
    ),
    "memory_remember": _schema(
        "memory_remember", "Save enduring information the user explicitly asks to remember. Confirm the save only after a remembered receipt.",
        {
            "evidence": _string("The user's exact current wording containing the explicit remember request."),
            "memory": _string("The exact enduring fact or preference within that evidence."),
            "kind": {"type": "string", "enum": ["preference", "fact", "directive", "boundary", "plan", "procedure", "commitment", "environment"]},
        },
        ("evidence", "memory"),
    ),
    "memory_forget": _schema(
        "memory_forget", "Stop recalling the indicated memory when the user asks to forget it. Preview impact for explicit source deletion and confirm only with their follow-up approval.",
        {
            "target": _string("The handle or words uniquely identifying the memory."),
            "evidence": _string("The exact current user wording requesting that it be forgotten."),
            "mode": {"type": "string", "enum": ["logical", "preview", "confirm"]},
            "confirmation_id": _string("The prior impact preview's confirmation ID, only after explicit user approval."),
        },
        ("target", "evidence"),
    ),
    "schedule": _schema(
        "schedule", "Read dated schedule occurrences or save the user's recurring arrangement, single-date exception or one-off event. Dates refer to the user's Hermes timezone.",
        {
            "action": {"type": "string", "enum": ["list", "history", "set_recurring", "set_override", "add_event"]},
            "title": _string("The event title. For writes use the exact title in the user's wording."),
            "date": _string("The occurrence date or its literal relative date in the current user's wording."),
            "through": _string("The last date for an inclusive read range."),
            "day": _string("The exact weekday phrase for a recurring arrangement."),
            "time": _string("The exact time phrase from the user's wording."),
            "moveTo": _string("A changed date for this one occurrence, from the user's wording."),
            "cancel": {"type": "boolean", "description": "Cancel only the named occurrence."},
            "evidence": _string("The exact current user wording supporting every write."),
            "calendarEvidence": _string("The user's exact explicit instruction to edit the connected calendar, if given."),
            "expectedRevision": _string("The revision returned by a recent schedule read, when available."),
        },
        ("action",),
    ),
}
