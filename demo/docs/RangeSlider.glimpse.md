---
title: Range Slider
description:
  Pointer-draggable and keyboard-accessible range selector showcasing Glimpse drag replay and CSS
  custom property tokens.
group: Inputs
category: Selection
tags: [pointer, drag, keyboard, tokens]
---

# Range Slider

Drag across the track or use arrow keys to adjust the selected range. Declared `drag:` steps replay
pointer gestures deterministically in both the workbench and headless visual diffs.

```glimpse
src: ./examples/RangeSlider
title: Budget range
height: 190
states:
  Select middle half:
    - drag:
        target: '[data-slider-track]'
        from: [25%, 50%]
        to: [75%, 50%]
    - waitFor: 'Selected 25 to 75'
```
