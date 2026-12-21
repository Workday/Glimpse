---
title: Disclosure
description:
  Expandable details card demonstrating simulated demo links and embedded behavioral specs via
  glimpse-spec.
group: Layout
category: Navigation
tags: [disclosure, links, specs, rtl]
---

# Disclosure

Use `links: simulate` on examples with placeholder destinations so visitors can inspect link targets
and screen-reader announcements without leaving the docs page.

```glimpse
src: ./examples/ShippingDetails
title: Shipping details
height: 210
links: simulate
states:
  Expanded:
    - click: 'Shipping details'
    - waitFor: 'View shipping rates'
```

## Behavioral specifications

`glimpse-spec` extracts nested `describe` / `it` trees straight from your test files so
documentation stays synced with real test cases.

```glimpse-spec
from: ./disclosure.spec.ts
title: Disclosure behavior
```
