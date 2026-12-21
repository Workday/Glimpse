---
eyebrow: Live Workbench
title: Glimpse Demo
description:
  Explore live React, Web Components, and HTML examples built from plain Markdown. Switch themes,
  test RTL, edit code live, and run WCAG 2.2 AA audits in your browser.
install: npm i -D @workday/glimpse
heroLayout: split
actions:
  - label: Action Button
    href: './docs/Button.glimpse.md'
  - label: Contact Form
    href: './docs/ContactForm.glimpse.md'
  - label: Copy for agent
    prompt: overview
---

```glimpse
src: ./docs/examples/HeroSpotlight
title: Live preview
chrome: frameless
height: 260
states:
  Show status banner:
    - click: 'Preview status banner'
    - waitFor: 'Simulated status banner active (run Workbench → A11y for a live axe-core audit)'
```

## Components

Every example below is a plain component file with zero Glimpse imports. Open **Workbench** on any
example to edit source or CSS live, replay declared states, or inspect its accessibility tree.

```glimpse-catalog
kind: component
layout: grid
```
