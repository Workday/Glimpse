---
title: Action Button
description:
  Multi-framework trigger button demonstrating React, Web Component, and HTML variants with zero-DSL
  controls.
group: Actions
category: Triggers
tags: [interactive, multi-framework, controls]
---

# Action Button

Switch between **React**, **Web Components**, and **HTML** above the preview. Controls are inferred
automatically from default props (React) or `observedAttributes` (Web Components) without any story
DSL or Glimpse imports.

```glimpse
src: ./examples/ActionButton
title: Multi-framework button
height: 150
states:
  Clicked:
    - click: 'Save changes'
    - waitFor: 'Save changes (1)'
```
