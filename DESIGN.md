# GPT-Pro Cloud interface direction

## Product mode

GPT-Pro Cloud is an authenticated browser workbench. The primary task is selecting a browser environment and opening it with the correct account, proxy, location, and persistent profile.

## Visual direction

The interface uses a restrained control-plane style. A cool paper canvas gives the workspace room, white surfaces hold operational groups, and blue is reserved for navigation, primary actions, and links to configuration. Green communicates a live or healthy state. Amber is reserved for incomplete checks. Red is reserved for destructive actions and failures.

The visual signature is the environment card. It presents the environment name, live state, occupancy, and one clear open action in a single scan. Administrative actions stay in the management view so the home page remains task focused.

Each environment is one independent Chromium Profile. ChatGPT is the default site, while the same browser can move to any other URL. The interface does not expose browser-type or Profile-sharing choices.

## Layout rules

- Use a sticky, compact top navigation with the current section visibly selected.
- Use a wide workbench canvas on desktop and a single-column stack below 760px.
- Keep environment cards at a minimum width of 300px and use a 14px grid gap.
- Prefer spacing and surface tone for grouping. Use borders only where a boundary helps scanning.
- Keep dangerous actions away from the primary open action.

## Type and controls

- Use Noto Sans SC for all product UI, with weight and color providing hierarchy.
- Use 11–12px uppercase eyebrow labels only for section context.
- Use 14px body text and a 34px page heading on desktop.
- Use 7–10px control radii. Reserve pill shapes for compact status indicators.
- Every interactive control needs visible focus, disabled, loading, and hover states.

## Accessibility and responsive behavior

- Preserve native buttons, inputs, selects, and form labels.
- Maintain a visible keyboard focus ring.
- Never rely on color alone for environment status. Status text and a dot appear together.
- Collapse the page header and card grids on narrow screens. Keep the desktop browser surface full height.

## Scope decisions

The current implementation is native HTML, CSS, and JavaScript. This direction keeps that architecture and changes tokens, hierarchy, copy, and responsive behavior without adding a frontend framework or a new runtime dependency.
