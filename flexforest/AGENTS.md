# flexforest — agent & style guide

`flexforest` is a retained-mode **forest view** plus a pure **tidy packer**. It draws and animates a forest of keyed nodes of varying height and knows nothing about what the nodes *mean*. The thread browser in this repo is its only user.

## Craft doctrine (shared with the thread browser)

Single-developer craft, not a product built to spec. Lean, modern, no frameworks. The browser and its cascade are powerful engines we **leverage, never steamroll**.

- **CSS is a logic/compute engine, not a paint layer.** Anything the cascade can read and act on — selection, mode, motion — lives in CSS (classes, custom properties); JS writes it. Durations, easings, rates, and geometric constants are CSS custom properties and are the **source of truth**. If `0.3s` lives in `var(--ff-glide)`, JS does not also hold it; JS reads it back only when it must compute something CSS can't (an SVG path `d`), per the `--lock`/`--percent` bidirectional pattern. Never move into JS what CSS can own.
- **The DOM is the state store.** Reconcile retained nodes by stable **key**; never build a parallel JS structure restating what the DOM already knows. The painted DOM is the truth for what's on screen.
- **No speculative error handling. No fallbacks. No feature detection.** Trust invariants; let impossible states crash loudly — a visible crash beats a hidden fallback masking a real bug. Validate only at true boundaries (user input, network, external data). Use the newest JS/CSS available; write no compat shims for cases that can't occur here.
- **Minimal, root-cause, no exceptions.** Do exactly the thing; add no code, counter-hacks, or guards. Fix the underlying cause, never the symptom. If the correct implementation needs a special case, the abstraction is wrong — find the cut where design and code are both simple. Kill dead code; don't fix it.
- **Separate compute from apply.** Pure functions compute and return; they don't also mutate the DOM. The packer is pure and runs under Node; the view does the DOM/animation/IO.
- **Comments explain why, not what.** Dense, load-bearing, recording the non-obvious decision or invariant. Don't annotate the obvious.
- **Conventions.** Tabs, not spaces. Single-statement `if`/`else` without braces; multi-line bodies get braces. Named declarations use `function`; arrows for callbacks and one-liners.  ESM only. **Served `.js`/`.css` stay ASCII** (no charset header ⇒ no browser encoding guessing); non-ASCII lives only in charset-declared HTML or as `\u`/CSS escapes.
- **No build.** Static files are served as they are; nothing comes from npm.

## Library boundary — the one rule that keeps it reusable

The library owns **geometry, the node/edge DOM (HTML node boxes over one SVG edge layer, inside an HTML camera), measurement, the reconcile, the two motion timelines, the camera, and pointer interaction**. It must never learn app vocabulary (posts, quotes) or touch app state, the URL, or data fetching.

The app supplies, per node key: a **content builder** (`content()` returns the finished card element, built once — measured offscreen, then adopted into the node; never markup strings), a **class** string, and intent via callbacks — `renderNode` / `nodeClass` / `edgeClass` / `onActivate` / `onFold` — and hands over a forest **description** (`nodes, children, roots, crossEdges, sidecars, sidecarEdges`) plus hints (`origin`, `anchorKeys`, `fit`, `collapseFirst`). The app owns data, state, hash, and routing; the library reports user intent and otherwise stays a black box. The app reaches into library DOM only via `getElement(key)`.

## Two-timeline animation — the heart of the view

Two independent timelines per render; do not conflate them:

- **Position (reflow): one synchronized shot, no delay.** Every survivor's `transform` and every edge's `d` are written in one pass and glide together via the CSS transitions, anchored on a chosen survivor so unchanged subtrees don't move. This is the continuity. The camera is on this timeline too: the scene transform is a CSS transition (`--ff-cam` carries each move's duration, 0 while a pointer drags), and JS reads the computed matrix back only to freeze a glide mid-flight.
- **Presence (create/destroy): a ripple.** Only opacity is staggered — JS writes a per-node `--ff-d` (scene-px distance from the wave origin) and CSS turns it into the opacity delay. Entry is declarative (`@starting-style`); exit is `.leave`, on lines and nodes alike. A leaver is inert at once, comes back as itself if it's wanted again mid-fade, and is swept out when the view rests.

**The delay lands on opacity only, never on transform.** That split is structural, not stylistic — it's what makes reflow instant-and-together while appearance ripples. All timing (`--ff-glide`, `--ff-fade`, `--ff-rate`, `--ff-chase`) and the camera tuning live in `flexforest.css`. The library never schedules the ripple with timers; the cascade does, and `getAnimations()` says when it's done. Reduced motion shortens the durations to 1 ms and changes no code path.

## Keyboard

One node at a time is in the tab order. Arrows walk the drawn tree, Enter activates, Space folds below and Shift+Space above. Fold tags are buttons kept out of the tab order. The app names each fold in words, since the pill only shows a count.

## Files

- `flexforest.js` — the pure packer. DOM-free, deterministic, Node-testable. Tidy trees, sidecar gutters folded into the footprint, y-binned skyline tuck, bridge alignment. Each child sits a gap below its parent's actual bottom.
- `flexforest-view.js` — the browser view (class `FlexForest`): HTML node boxes over an SVG edge layer; measure, reconcile, the two timelines, camera, pointers, fold tags, a dormant ResizeObserver for in-place resize.
- `flexforest.css` — the separable default stylesheet: motion + structure only, timing as the source of truth. Colours are the app's.
