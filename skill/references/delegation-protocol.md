# Delegation Protocol

This document defines the canonical request and response schemas for task delegation.
Agents and humans should follow these shapes so results can be reliably codified and logged for training.

## Request Schema (agent → human)

```json
{
  "delegation_id": "string (uuid preferred)",
  "parent_goal": "string — what the larger agent is trying to achieve",
  "task_type": "tweet_reading | document_judgment | cultural_check | other",
  "targets": [
    {
      "url_or_id": "string",
      "why_needed": "string — short justification"
    }
  ],
  "requested_output": {
    "summary": true,
    "key_claims": true,
    "sentiment": true,
    "nuance_flags": true,
    "confidence_notes": true
  },
  "response_format": "json | markdown_with_sections",
  "notes_for_reader": "optional free-text guidance"
}
```

## Response Schema (human → agent)

```json
{
  "delegation_id": "string (must match request)",
  "reader": "string — human name, handle, or id",
  "timestamp": "ISO-8601 string",
  "readings": [
    {
      "target": "string — matches a target from the request",
      "summary": "string",
      "key_claims": ["string"],
      "sentiment": {
        "label": "positive | negative | neutral | mixed | unclear",
        "confidence": 0.0
      },
      "nuance_notes": ["string — e.g. sarcasm, inside_joke, missing_context, propaganda"],
      "raw_notes": "optional free text from the reader"
    }
  ],
  "overall_confidence": 0.0,
  "ambiguities": ["string"],
  "additional_context": "optional free text"
}
```

## Closing the Loop

1. Validate that `delegation_id` matches and required fields are present.
2. Convert the response into a clean, injectable form for the agent's working memory.
3. Emit a training episode record (see `scripts/log_delegation.py`).
4. Continue the original task with the new information.

## Design Principles

- Prefer structured over free-form when possible.
- Always record confidence and ambiguity — these are high-value training signals.
- Keep the hand-off packet focused. Do not dump the entire conversation history.
