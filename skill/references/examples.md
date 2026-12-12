# Examples

## Example 1 — Simple tweet reading

**Situation**
The agent is researching public reaction to a product launch and needs accurate reading of several key tweets.

**Delegation Request**

```json
{
  "delegation_id": "del-2026-12-12-001",
  "parent_goal": "Summarize public reaction to the new product launch on X",
  "task_type": "tweet_reading",
  "targets": [
    {
      "url_or_id": "https://x.com/user1/status/123456789",
      "why_needed": "High-engagement critical take"
    },
    {
      "url_or_id": "https://x.com/user2/status/987654321",
      "why_needed": "Appears to be an influential positive reaction"
    }
  ],
  "requested_output": {
    "summary": true,
    "key_claims": true,
    "sentiment": true,
    "nuance_flags": true,
    "confidence_notes": true
  },
  "response_format": "json"
}
```

**Human Response (abridged)**

```json
{
  "delegation_id": "del-2026-12-12-001",
  "reader": "alice",
  "timestamp": "2026-12-12T20:15:00Z",
  "readings": [
    {
      "target": "https://x.com/user1/status/123456789",
      "summary": "Strongly critical of the pricing and feature set. Claims the product is overpromised.",
      "key_claims": [
        "Pricing is 2x competitors for less functionality",
        "Key feature advertised is missing in the actual release"
      ],
      "sentiment": {"label": "negative", "confidence": 0.92},
      "nuance_notes": ["sarcasm in the last paragraph"],
      "raw_notes": "Author is a known competitor employee — treat with some caution."
    }
  ],
  "overall_confidence": 0.85,
  "ambiguities": []
}
```

**After codification**
The agent injects a clean summary of the readings into its context and continues writing the reaction report. A training episode is logged.

## Example 2 — Low-confidence cultural check

The agent encounters a phrase that may be an inside joke or rapidly evolving slang. It delegates a short cultural-check task instead of guessing.
