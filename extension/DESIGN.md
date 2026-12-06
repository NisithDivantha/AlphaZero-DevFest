---
name: "Meet AI Facilitator — Glassmorphic Chrome Side Panel"
description: "Material 3 Expressive dark-first frosted glass design system inspired by Google Gemini and Google Meet for a 400px Chrome Side Panel."
---

## Overview

Meet AI Facilitator is a real-time Google Meet companion living inside a narrow 400px Chrome Side Panel. The interface blends Google's Material 3 Expressive geometry with refined, low-glare frosted glass surfaces so it sits naturally beside a live video call without competing for attention.

The personality is calm, attentive, and unmistakably capable: deep obsidian canvas depth, soft ambient Google Blue and indigo-cyan radial glows behind translucent glass cards, crisp off-white typography, and airy spacing that guides the eye from the numbered setup checklist down to a single luminous primary action.

## Colors

The palette anchors on a deep obsidian canvas (`#0E1117`) with Google Blue (`#4285F4` to `#1A73E8`) reserved for active states, AI identity, and the primary call to action. Text hierarchy pairs crisp off-white (`#F1F3F4`) for primary headings and labels with cool gray (`#9AA0A6`) for secondary guidance.

- **Google Blue (`google-blue`, `google-blue-deep`):** Core brand and AI facilitator accent, used for the four-node AI mark, active tab indicator, selected language pill, and primary CTA gradient.
- **Obsidian Canvas (`obsidian-canvas`):** Deep neutral backdrop (`#0E1117`) that prevents halation in dark mode and lets subtle ambient glows give depth to frosted glass layers.
- **Semantic Roles:** Derived for both light and dark modes to support theme switching while defaulting to dark mode.

```yaml
colors:
  google-blue: "#4285F4"
  google-blue-deep: "#1A73E8"
  obsidian-canvas: "#0E1117"
  crisp-off-white: "#F1F3F4"
  cool-gray: "#9AA0A6"
  amber-glow: "#FBBF24"
  cyan-glow: "#38BDF8"
  indigo-glow: "#6366F1"
  light:
    primary: "#1A73E8"
    on-primary: "#FFFFFF"
    primary-container: "#D2E3FC"
    on-primary-container: "#001D35"
    secondary: "#495E89"
    on-secondary: "#FFFFFF"
    secondary-container: "#E8F0FE"
    on-secondary-container: "#193057"
    tertiary: "#8F4A00"
    on-tertiary: "#FFFFFF"
    error: "#BA1A1A"
    on-error: "#FFFFFF"
    background: "#F8FAFD"
    on-background: "#191C22"
    surface: "#F8FAFD"
    surface-container-low: "#F1F3F9"
    surface-container: "#E9EDF6"
    surface-container-high: "#E1E6F0"
    on-surface: "#191C22"
    on-surface-variant: "#44474E"
    outline: "#74777F"
    outline-variant: "#C4C6D0"
  dark:
    primary: "#4285F4"
    on-primary: "#212121"
    primary-container: "#1A73E8"
    on-primary-container: "#FFFFFF"
    secondary: "#8AB4F8"
    on-secondary: "#002E69"
    secondary-container: "#1F293D"
    on-secondary-container: "#D2E3FC"
    tertiary: "#FBBF24"
    on-tertiary: "#3F2600"
    error: "#FFB4AB"
    on-error: "#690005"
    background: "#0E1117"
    on-background: "#F1F3F4"
    surface: "#0E1117"
    surface-container-low: "#161B24"
    surface-container: "#1C222E"
    surface-container-high: "#252C3B"
    on-surface: "#F1F3F4"
    on-surface-variant: "#9AA0A6"
    outline: "#5F6368"
    outline-variant: "#2D333F"
```

## Typography

To approximate Google Sans on the web via Google Fonts, headlines and UI titles use **Plus Jakarta Sans** paired with **Instrument Sans** for crisp body copy and **Source Code Pro** for counts and technical metadata. Icons use **Material Symbols Rounded** with uniform optical weight.

Icons: Material Symbols Rounded

```yaml
typography:
  headline-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.25px
  title-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 17px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  title-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: -0.1px
  title-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0px
  body-md:
    fontFamily: "Instrument Sans"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 19px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0.1px
  label-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.2px
  label-sm:
    fontFamily: "Instrument Sans"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.25px
  mono-sm:
    fontFamily: "Source Code Pro"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0px
```

## Layout & Spacing

Designed specifically for a 400px-wide by 820px-tall vertical Chrome Side Panel. Content sits in a single vertical column with 16px horizontal outer padding, a compact frosted header, a full-width 3-tab pill switcher, a centered guided onboarding card, and a sticky frosted bottom action dock. All spacing follows a 4px/8px grid.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  panel-pad: 16px
```

## Elevation & Depth

Hierarchy is conveyed through **Frosted Glassmorphism** over a deep obsidian canvas (`#0E1117`):
- Soft, low-opacity radial background glows in Google Blue (`#4285F4`), indigo, and cyan sit behind the main workspace so translucent cards gain depth without hurting text contrast.
- Glass cards use 6% to 10% white opacity fills, strong backdrop blur (`backdrop-blur-xl`), crisp 1px subtle light hairline borders (`rgba(255, 255, 255, 0.10)`), and a faint top-edge specular highlight (`inset 0 1px 0 rgba(255, 255, 255, 0.14)`).
- Active focus rows add a soft Google Blue / amber accent border tint rather than heavy drop shadows.

## Shapes

Generous Material 3 Expressive corner radii give the narrow panel a soft, tactile feel. Outer cards use 20px to 24px radii, nested rows step down to 16px, and navigation tabs, segmented controls, badges, and primary/secondary buttons use full pill radii (`9999px`).

```yaml
rounded:
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  full: 9999px
```

## Motion & Micro-interaction

Transitions are crisp and unobtrusive so nothing distracts from an active meeting call. Hover and tab-switch states resolve in 150ms using a smooth ease-out curve; panel-level reveals decelerate over 220ms.

```yaml
motion:
  state-change:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

- **Tone:** Concise, helpful, and calm. Every label states its exact action or state without marketing fluff.
- **Capitalisation:** Title Case for product name, tabs, and primary actions ("Start Facilitator", "Enable Mic", "Insight Language"); sentence case for helper copy and subtitles.
- **Clarity:** Prefer clear, scannable checklists and single-line helper text over stacked warning banners.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Tabs** → `@components/tabs.html` — `tabs-horizontal`, `tabs-with-icon`
