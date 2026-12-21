---
title: Contact Form
description:
  Accessible form with inline validation, status announcements, and declared interaction states for
  live WebMCP remixing.
group: Inputs
category: Forms
tags: [forms, validation, a11y, webmcp]
---

# Contact Form

Try replaying **Submit valid form** or **Validation error** from **Workbench → Interactions**, or
open **Live Edit** (or connect an agent via WebMCP) to add a new field and compare changes side by
side in **Diff → Live edits**.

```glimpse
src: ./examples/ContactDetails
title: Contact details
height: 360
states:
  Submit valid form:
    - type: { into: 'Full name', text: 'Ada Lovelace' }
    - type: { into: 'Work email', text: 'ada@example.com' }
    - click: 'Save contact'
    - waitFor: 'Saved contact for Ada Lovelace'
  Validation error:
    - click: 'Save contact'
    - waitFor: 'Enter a name and work email before saving.'
```
