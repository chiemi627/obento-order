---
name: LINE SDK update policy
description: User's decision to prioritize uninterrupted vendor orders over removing the remaining moderate dependency alert.
---

Keep the current LINE SDK version until an upgrade is verified against the vendor-order flow.

**Why:** The user said LINE ordering to the vendor is critical and asked not to update the SDK without confidence it will keep working.

**How to apply:** Do not upgrade the LINE SDK directly in production. If the user later wants the remaining alert removed, verify compatibility in a non-production environment first.
