// flexforest-view -- the retained-mode forest view. Owns the node/edge DOM, height
// measurement, the reconcile (keep / move / create / destroy), the camera, and pointer
// interaction. It knows nothing about posts or quotes: the app hands it a forest
// description plus, per key, a builder for the finished card element and a class string;
// the library builds each card once, measures it, adopts it, and packs (via flexforest),
// draws, and animates the diff.
//
// Two timelines, exactly as the page always did them -- only the scheduling moved into CSS:
//   - position (node transform + edge `d`) is written in one synchronous pass and glides
//     in one shot (no delay) -- survivors and their lines flow to their final places
//     together, anchored on a chosen survivor so unchanged subtrees don't move at all;
//   - presence (opacity) ripples outward from the wave origin -- each node/edge carries a
//     per-element --ff-d (its scene-px distance from the origin) and CSS turns that into
//     its opacity delay. Entry is declarative (@starting-style fades a fresh element in by
//     itself); exit is .leave, on lines and nodes alike, and what left is removed once the
//     view rests. No timers: the cascade is the schedule, and the view asks the browser
//     when its transitions have finished.
//     Durations/easing/rate live in flexforest.css and are the source of truth.
//
// Nodes are HTML (absolutely positioned boxes holding the app's card), and only the edges
// are SVG -- one overlay layer beneath them, in the same scene coordinates. Both sit inside
// one HTML camera element. HTML is the point: a transform transition on an HTML box runs on
// the compositor, so the reflow glide and the camera move pixels instead of repainting
// every card per frame (SVG transforms repaint on the main thread), and the cards escape
// foreignObject, the browsers' slow and (in Safari) misplaced path for HTML-in-SVG.
import { packForest } from "./flexforest.js";

const SVGNS = "http://www.w3.org/2000/svg";

export class FlexForest {
	// root: the container element (a sized block; the view fills it). opts:
	//   config:     {nodeW, hGap, vGap, sideGap, sideVGap}
	//   renderNode: key -> {content, className, contentKey, downFold?, upFold?}
	//               content = () => Element, the finished card; called once per card life.
	//               The node box (div.node + className) is styled by the app -- fill, ring,
	//               radius -- and sizes to the card. className = classes for the node box;
	//               contentKey = measure/skip-rebuild cache key (it must cover everything that
	//               changes the box's height, class-driven content included); downFold/upFold =
	//               fold tags, {text, name}: what the pill shows and what it does, in words
	//               (omit for no tag).
	//   nodeClass:  key -> string   (the node box class only; refresh() uses it and edgeClass to restyle
	//               on focus/search changes without rebuilding content)
	//   edgeClass:  ({from,to,kind}) -> string   (kind: "child"|"cross"|"sidecar")
	//   onActivate: (key, ev)        a node was tapped, or Enter pressed on it (ev may be {longPress:true})
	//   onFold:     (key, dir)       a fold tag was clicked, or Space (down) / Shift+Space (up) pressed
	constructor(root, opts) {
		this.root = root;
		this.opts = opts;
		this.config = opts.config;
		root.classList.add("ff-graph");
		root.style.setProperty("--ff-node-w", `${this.config.nodeW}px`);   // the box width the packer assumed
		this.scene = this._div("ff-scene", root);
		this.edgeLayer = this._el("svg", {class: "ff-edges"}, this.scene);
		this.nodeLayer = this._div("ff-nodes", this.scene);
		this.nodeEls = {};       // what the scene shows; what is fading out waits in _leaving, by the same
		this.edgeEls = {};       // keys, so a node wanted again mid-fade comes back as itself
		this._leaving = {nodes: {}, edges: {}};
		this._run = null;        // the update in motion; null at rest. Gates the resize refit
		this._current = null;    // the one node in the tab order
		this._lastScene = null;
		this.lastPos = null; this.lastH = null; this.lastBounds = null;

		// camera. Its tuning lives in flexforest.css; read once here (deferred module scripts run
		// after the stylesheet lands), so no wheel tick or pinch frame pays a style read.
		this.cam = {margin: this._cssNum("--ff-margin"), zoomMin: this._cssNum("--ff-zoom-min"),
			zoomMax: this._cssNum("--ff-zoom-max"), fitMax: this._cssNum("--ff-fit-max"),
			wheel: this._cssNum("--ff-wheel"), pinch: this._cssNum("--ff-pinch"), hold: this._cssTime("--ff-hold"), slop: this._cssNum("--ff-slop")};
		// The viewport rect, re-read only when the root's box changes (the ResizeObserver below,
		// whose callback runs after layout, so the read is free) -- never forced mid-reconcile.
		this.rect = root.getBoundingClientRect();
		this.tx = 0; this.ty = 0; this.scale = 1;
		this.userMoved = false;
		this.applyTransform();   // resting pose, so stopCam's matrix read-back always parses

		// Offscreen staging ground for NEW node boxes: built whole (class, card, tags) and parked
		// here (all writes), read in one flush (all reads), then moved into the node layer. Inside
		// the root, so the app's cascade styles a parked box exactly as a placed one. The move is
		// a remove+insert, so the box enters the layer style-fresh and @starting-style fades it in.
		this.measurer = this._div("ff-measurer", root);
		this._hcache = {};

		// a node's height can change after layout (a card expands); reflow when it does.
		// Dormant where content is immutable -- the observed size simply never changes.
		this._ro = new ResizeObserver((entries) => this._onResize(entries));

		this._bindPointers();
		this._bindKeys();
	}

	// ---------- small helpers ----------
	_el(tag, attrs, parent) {
		const n = document.createElementNS(SVGNS, tag);
		for (const k in attrs) n.setAttribute(k, attrs[k]);
		if (parent) parent.appendChild(n);
		return n;
	}
	_div(cls, parent) {
		const n = document.createElement("div");
		n.className = cls;
		parent.appendChild(n);
		return n;
	}
	_css(name) { return getComputedStyle(this.root).getPropertyValue(name).trim(); }
	_cssNum(name) { return parseFloat(this._css(name)); }
	_cssTime(name) { const v = this._css(name); return v.endsWith("ms") ? parseFloat(v) : parseFloat(v) * 1000; }

	getElement(key) { return this.nodeEls[key]; }

	// ---------- the one entry point ----------
	// scene = { nodes:Set, children:key->[key], roots:[key], crossEdges:[{from,to}],
	//           sidecars:[{key,anchor,side}], sidecarEdges:[{anchor,key,side}],
	//           origin, anchorKeys:[key], fit?:bool (default true), collapseFirst?:bool,
	//           fitKeys?:[key] (when autofit is engaged, frame just these -- e.g. an opened node
	//           plus its new children -- instead of the whole forest) }
	// Returns a Promise that settles when the animation is done, or a newer update takes over.
	async update(scene) {
		const run = this._run = {};
		this._lastScene = scene;
		const {nodes, sidecars, origin, anchorKeys, fit = true, collapseFirst} = scene;

		// Per-key spec (only the keys actually shown), filled into its box now: a survivor's box
		// in place, a new key's box built whole and parked in the measurer (it joins nodeEls at
		// the reconcile). All writes first, then one flush serves every offsetHeight read --
		// only for content the height cache hasn't seen.
		this.measurer.replaceChildren();   // orphans from an interrupted collapse cycle
		const specs = {}, H = {};
		const spec = (k) => {
			if (k in specs) return;
			const s = specs[k] = this.opts.renderNode(k);
			s.box = this.nodeEls[k] || this._revive(k) || this.measurer.appendChild(this._makeNode(k));
			this._fillNode(s.box, k, s);
		};
		for (const k of nodes) spec(k);
		for (const s of sidecars) spec(s.key);
		for (const k in specs) {
			const s = specs[k];
			H[k] = this._hcache[s.contentKey] ??= s.box.offsetHeight;
		}

		// pack, then fold node + sidecar positions into one geometry map
		const {pos, sidecarPos, bounds} = packForest(
			{nodes, children: scene.children, roots: scene.roots, crossEdges: scene.crossEdges, sidecars},
			(k) => H[k], this.config);
		const geo = {};
		for (const k of nodes) geo[k] = pos[k];
		for (const s of sidecars) geo[s.key] = sidecarPos[s.key];

		// anchor: shift the whole layout so a chosen survivor keeps its scene pose, so
		// unchanged subtrees don't move and the view stays nailed to what the user acted on
		const ref = (anchorKeys || []).find(k => this.nodeEls[k] && geo[k]);
		if (ref) {
			const g = this.nodeEls[ref], dx = g.__x - geo[ref].x, dy = g.__y - geo[ref].y;
			if (dx || dy) {
				for (const k in geo) { geo[k].x += dx; geo[k].y += dy; }
				bounds[0] += dx; bounds[1] += dy; bounds[2] += dx; bounds[3] += dy;
			}
		}

		// collapse choreography: fade the leavers out as a wave FIRST, then close the gap
		// in one reflow -- survivors never glide through still-visible fading nodes.
		if (collapseFirst) {
			const leavers = Object.keys(this.nodeEls).filter(k => !geo[k]);
			if (leavers.length) {
				const from = this._distance(origin), far = Math.max(...leavers.map(from));
				const delay = {};
				for (const k of leavers) delay[k] = far - from(k);
				for (const e of Object.values(this.edgeEls)) {
					const k = e.__a in delay ? e.__a : e.__b;
					if (k in delay) this._leaveEdge(e, delay[k]);
				}
				for (const k of leavers) this._leaveNode(k, delay[k]);
				await this._still();
				if (run !== this._run) return;
			}
		}
		this._applyReconcile(scene, specs, H, geo, bounds);
		await this._still();
		if (run !== this._run) return;
		this._sweep();
		this._run = null;
	}

	// Resolves when nothing is gliding or fading. The browser knows what it started, waiting
	// delays included, so nothing here restates a duration; a cancelled transition counts too.
	_still() {
		return Promise.allSettled(this.scene.getAnimations({subtree: true})
			.filter(a => a.transitionProperty && a.effect.target.matches(".node, .edge")).map(a => a.finished));
	}

	// Leaving: out of the scene at once (no clicks, no focus, not found by key), faded by the
	// cascade, removed by the sweep once the view rests.
	_leaveNode(k, delay) {
		const g = this._leaving.nodes[k] = this.nodeEls[k];
		delete this.nodeEls[k];
		this._ro.unobserve(g);
		g.inert = true;
		g.style.setProperty("--ff-d", delay);
		g.classList.add("leave");
	}
	_leaveEdge(e, delay) {
		const id = `${e.__a}|${e.__b}`;
		this._leaving.edges[id] = e;
		delete this.edgeEls[id];
		e.style.setProperty("--ff-d", delay);
		e.classList.add("leave");
	}
	// Wanted again before the sweep: the same box, its card intact, fades back in where it is.
	_revive(k) {
		const g = this._leaving.nodes[k];
		if (!g) return;
		delete this._leaving.nodes[k];
		g.inert = false;
		g.style.setProperty("--ff-d", 0);
		this._ro.observe(g);
		return this.nodeEls[k] = g;
	}
	_sweep() {
		for (const gone of Object.values(this._leaving)) for (const id in gone) { gone[id].remove(); delete gone[id]; }
	}
	// Scene distance from the middle of a node, as key -> px: the radius of the presence wave.
	_distance(origin) {
		const mid = (k) => { const g = this.nodeEls[k]; return [g.__x + this.config.nodeW / 2, g.__y + g.__h / 2]; };
		const [cx, cy] = mid(origin);
		return (k) => { const [x, y] = mid(k); return Math.hypot(x - cx, y - cy); };
	}

	// Recompute the class string for every painted node and edge -- focus/search highlight changes --
	// with no relayout, no measure, no content rebuild. Uses the cheap nodeClass callback
	// rather than renderNode (whose card builder we don't need here).
	refresh() {
		for (const k in this.nodeEls) this._setClass(this.nodeEls[k], "node " + (this.opts.nodeClass(k) || ""));
		for (const e of Object.values(this.edgeEls)) this._setClass(e, this.opts.edgeClass({from: e.__a, to: e.__b, kind: e.__kind}));
	}
	// Write-if-changed: re-setting an identical class or d still invalidates style (and a d
	// re-parses its path), so a reconcile touches only what actually moved or restyled.
	_setClass(el, cls) { if (el.getAttribute("class") !== cls) el.setAttribute("class", cls); }

	fit() { if (this.lastBounds) this.fitTo(this.lastBounds, this._cssTime("--ff-glide")); }

	// Bounding box (top-left .. bottom-right, scene coords) of a subset of keys.
	_boundsOf(keys, geo, H) {
		const nodeW = this.config.nodeW;
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const k of keys) {
			const p = geo[k];
			minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
			maxX = Math.max(maxX, p.x + nodeW); maxY = Math.max(maxY, p.y + H[k]);
		}
		return [minX, minY, maxX, maxY];
	}

	// ---------- reconcile (the draw pass) ----------
	_applyReconcile(scene, specs, H, geo, bounds) {
		// Cascade constants, read before any insertion: getComputedStyle flushes style, and
		// a flush between a fresh node's insertion and its --ff-d write would start its
		// @starting-style fade with zero delay. One read here, then hands off the cascade
		// until _stagger has written every delay.
		const css = {rate: this._cssNum("--ff-rate"),
			chase: this._cssNum("--ff-chase"), glide: this._cssTime("--ff-glide")};
		const {nodes, sidecars, origin, fit = true} = scene;
		const hadFocus = this.nodeLayer.contains(document.activeElement);
		const items = [];
		for (const k of nodes) items.push({k, x: geo[k].x, y: geo[k].y, h: H[k], spec: specs[k]});
		for (const s of sidecars) items.push({k: s.key, x: geo[s.key].x, y: geo[s.key].y, h: H[s.key], spec: specs[s.key]});
		const want = new Set(items.map(i => i.k));
		const added = [], removed = [];
		for (const i of items) if (!this.nodeEls[i.k]) added.push(i.k);
		for (const k in this.nodeEls) if (!want.has(k)) removed.push(k);

		// keep / move / create -- every transform is written here, one shot. A new box moves
		// from the measurer into the layer (style-fresh: no transform transition from the
		// parked pose, and @starting-style takes its entry fade once _stagger writes --ff-d).
		for (const i of items) {
			let g = this.nodeEls[i.k];
			if (!g) { g = this.nodeEls[i.k] = this.nodeLayer.appendChild(i.spec.box); this._ro.observe(g); }
			if (g.__x !== i.x || g.__y !== i.y) g.style.transform = `translate(${i.x}px,${i.y}px)`;
			g.__x = i.x; g.__y = i.y; g.__h = i.h;
		}

		const edges = this._reconcileEdges(scene, geo, H);
		this.lastPos = geo; this.lastH = H; this.lastBounds = bounds;
		// when the app names a subset to frame (an expand: the opened node + its new descendants),
		// autofit targets that region instead of the whole tree
		const fitBounds = scene.fitKeys && scene.fitKeys.length ? this._boundsOf(scene.fitKeys, geo, H) : null;

		// A wholly-unrelated swap (everything new) has no framing worth preserving; re-arm
		// autofit and just build the new map, clearing the old at once.
		if (removed.length && added.length === items.length) {
			this.userMoved = false;
			for (const k of removed) this._leaveNode(k, 0);
			for (const e of edges.gone) this._leaveEdge(e, 0);
			this._sweep();
			removed.length = edges.gone.length = 0;
		}
		this._stagger(added, removed, edges, origin, bounds, fit, fitBounds, css);

		// one node is in the tab order; focus lost with a leaver moves to the wave's origin
		const held = document.activeElement;
		if (!this.nodeEls[this._current]) this._setCurrent(this.nodeEls[origin] ? origin : scene.roots[0]);
		if (hadFocus && !(held.isConnected && held.closest(".node") && !held.closest("[inert]"))) this.nodeEls[this._current].focus({preventScroll: true});
	}

	_reconcileEdges(scene, geo, H) {
		const {children, crossEdges, sidecarEdges} = scene;
		const nodeW = this.config.nodeW;
		const old = this.edgeEls, fresh = [];
		this.edgeEls = {};
		// Each path rides its source node's translate (o) and its d is drawn relative to it --
		// a subtree that moves rigidly re-writes no d at all, it just glides (see .edge).
		const setEdge = (a, b, o, d, kind) => {
			const key = `${a}|${b}`, t = `translate(${o.x}px,${o.y}px)`;
			const cls = this.opts.edgeClass({from: a, to: b, kind});
			let p = old[key];
			if (!p && (p = this._leaving.edges[key])) { delete this._leaving.edges[key]; p.style.setProperty("--ff-d", 0); }
			if (!p) fresh.push(p = this._el("path", {d, class: cls}, this.edgeLayer));
			else {
				if (p.getAttribute("d") !== d) p.setAttribute("d", d);
				this._setClass(p, cls);
			}
			if (p.__t !== t) p.style.transform = p.__t = t;   // the expando, not style.transform, which reserializes
			p.__a = a; p.__b = b; p.__kind = kind;
			this.edgeEls[key] = p;
		};
		// rounded, so anchor-shift float noise on a rigid move can't spell the same d differently
		const r2 = (v) => Math.round(v * 100) / 100;
		const rel = (p, o) => ({x: r2(p.x - o.x), y: r2(p.y - o.y)});
		// Structural parent -> child edges run box edge to box edge. A fold tag sits on that
		// edge, opaque and in the layer above, so the line's end tucks beneath it and emerges
		// at the tail's arms -- never butted against the tip, where a rounded corner and
		// antialiasing would leave a seam (Ptree's square-cap-under-the-tile rule).
		for (const k in children) for (const c of children[k]) {
			const pa = geo[k], pb = rel(geo[c], pa);
			const y0 = H[k], y1 = pb.y;
			const x1 = nodeW / 2, x2 = pb.x + nodeW / 2;
			const dy = y1 - y0, co = Math.max(20, Math.abs(dy) * 0.4);
			setEdge(k, c, pa, `M ${x1} ${y0} C ${x1} ${y0 + co}, ${x2} ${y1 - co}, ${x2} ${y1}`, "child");
		}
		const origin = {x: 0, y: 0};
		for (const {from, to} of crossEdges)
			setEdge(from, to, geo[from], this._quoteCurve(origin, rel(geo[to], geo[from]), H[from], H[to]), "cross");
		for (const e of sidecarEdges) {
			const s = e.side === "right" ? e.anchor : e.key, t = e.side === "right" ? e.key : e.anchor;
			setEdge(e.anchor, e.key, geo[s], this._quoteCurve(origin, rel(geo[t], geo[s]), H[s], H[t]), "sidecar");
		}
		return {fresh, gone: Object.keys(old).filter(key => !this.edgeEls[key]).map(key => old[key])};
	}

	// ---------- the presence ripple (CSS-scheduled) ----------
	// Writes a per-element --ff-d (effective scene distance from the origin); the cascade turns
	// it into each element's opacity delay -- fresh elements fade in via @starting-style,
	// leavers fade out via .leave. Removals retract leaves-first, builds grow outward trailing
	// the destroy by --ff-chase; where some nodes replace others, the old clear centre-first.
	_stagger(added, removed, {fresh, gone}, originKey, bounds, fit, fitBounds, css) {
		const delay = {};
		if (added.length || removed.length) {
			const from = this._distance([originKey, added[0], removed[0]].find(k => this.nodeEls[k]));
			const far = Math.max(0, ...removed.map(from));
			for (const k of removed) delay[k] = added.length ? from(k) : far - from(k);
			const chase = removed.length ? css.chase / css.rate : 0;   // expressed in distance units
			for (const k of added) delay[k] = chase + from(k);
			const first = Math.min(...Object.values(delay));           // earliest starts now
			for (const k in delay) delay[k] -= first;
		}
		// a line waits on whichever end is itself arriving or leaving
		const wait = (e) => delay[e.__a] ?? delay[e.__b] ?? 0;
		for (const k of added) this.nodeEls[k].style.setProperty("--ff-d", delay[k]);
		for (const e of fresh) e.style.setProperty("--ff-d", wait(e));
		for (const e of gone) this._leaveEdge(e, wait(e));
		for (const k of removed) this._leaveNode(k, delay[k]);
		if (fit && !this.userMoved) {   // the camera lands with the last fade
			const ms = Math.max(0, ...Object.values(delay)) * css.rate + css.glide;
			if (fitBounds) this.frameRegion(fitBounds, ms);   // frame just the opened subset
			else this.fitTo(bounds, ms);                      // frame the whole forest
		}
	}

	// ---------- node + edge drawing ----------
	// A node's box persists across renders (so survivors glide and adds/removes ripple), so
	// creation (the click handler, once) is split from fill (card + class + tags, every render).
	_makeNode(key) {
		const g = document.createElement("div");
		g.dataset.key = key;
		g.tabIndex = -1;
		g.addEventListener("click", (ev) => {
			if (this._didDrag) return;
			this.opts.onActivate(key, ev);
		});
		return g;
	}

	// A survivor whose card is unchanged keeps its painted DOM -- the DOM is the store (a
	// playing video survives relayout). Identity is contentKey, the same key the height cache
	// trusts. The box sizes to its card, so a height change needs no rebuild; the fold tags
	// are siblings of the card, updated in place.
	_fillNode(g, key, spec) {
		this._setClass(g, "node " + (spec.className || ""));
		if (g.__key !== spec.contentKey) {
			g.__key = spec.contentKey;
			const card = spec.content();
			if (g.__card) g.__card.replaceWith(card); else g.prepend(card);
			g.__card = card;
		}
		this._foldTag(g, key, "down", spec.downFold);
		this._foldTag(g, key, "up", spec.upFold);
		g.__spec = spec;
	}

	// A fold tag: a button, pinned to the midpoint of the node's top/bottom edge; the tail
	// points the way the fold eats the tree (down = subtree below hidden, up = ancestors
	// above). The browser sizes the label and the cascade places it and draws the tail (see
	// .ctoggle in flexforest.css) -- no JS text metrics. Clicking reports to the app, which
	// decides what to hide and re-issues update(). It stays out of the tab order: Space on the
	// node does the same, and a big tree would otherwise put hundreds of stops in Tab's way.
	_foldTag(g, key, dir, tag) {
		const tags = g.__tags ??= {};
		let t = tags[dir];
		if (!tag) { if (t) { t.remove(); delete tags[dir]; } return; }
		if (!t) {
			t = tags[dir] = g.appendChild(document.createElement("button"));
			t.className = "ctoggle " + dir;
			t.tabIndex = -1;
			t.addEventListener("click", (ev) => { ev.stopPropagation(); this.opts.onFold(key, dir); });
		}
		if (t.textContent !== tag.text) t.textContent = tag.text;
		t.ariaLabel = t.title = tag.name;
	}

	// Quote/cross/sidecar edge from box s to box d. Leaves s in any direction, arrives within
	// 30 deg of perpendicular to the face it lands on so the arrowhead reads as aimed.
	_quoteCurve(s, d, hs, hd) {
		const nodeW = this.config.nodeW, EDGE_OFF = 14, STAGGER = 16;
		const scx = s.x + nodeW / 2, scy = s.y + hs / 2;
		const dcx = d.x + nodeW / 2, dcy = d.y + hd / 2;
		const dist = Math.hypot(dcx - scx, dcy - scy) || 1;
		const onFace = (c, half, base, dir) => { const lim = half - 6; return c + Math.max(-lim, Math.min(lim, base + dir)); };
		let p1, p2, into;
		if (Math.abs(dcx - scx) >= Math.abs(dcy - scy)) {
			const o = STAGGER * (dcy - scy) / dist;
			p1 = {x: dcx >= scx ? s.x + nodeW : s.x, y: onFace(scy, hs / 2, EDGE_OFF, o)};
			p2 = {x: dcx >= scx ? d.x : d.x + nodeW, y: onFace(dcy, hd / 2, -EDGE_OFF, -o)};
			into = {x: dcx >= scx ? 1 : -1, y: 0};
		} else {
			const o = STAGGER * (dcx - scx) / dist;
			p1 = {x: onFace(scx, nodeW / 2, EDGE_OFF, o), y: dcy >= scy ? s.y + hs : s.y};
			p2 = {x: onFace(dcx, nodeW / 2, -EDGE_OFF, -o), y: dcy >= scy ? d.y : d.y + hd};
			into = {x: 0, y: dcy >= scy ? 1 : -1};
		}
		const span = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
		const k = Math.min(span * 0.4, 60);
		const intoA = Math.atan2(into.y, into.x);
		let dev = Math.atan2(p2.y - p1.y, p2.x - p1.x) - intoA;
		dev = Math.atan2(Math.sin(dev), Math.cos(dev));
		const depA = intoA + dev * 0.7;
		const c1 = {x: p1.x + Math.cos(depA) * k, y: p1.y + Math.sin(depA) * k};
		const arrA = intoA + Math.max(-Math.PI / 6, Math.min(Math.PI / 6, dev));
		const c2 = {x: p2.x - Math.cos(arrA) * k, y: p2.y - Math.sin(arrA) * k};
		return `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p2.x} ${p2.y}`;
	}

	// ---------- in-place resize ----------
	// Node boxes grew/shrank (a card expanded): take the new heights straight off the observer's
	// entries (no layout read), and re-pack the retained scene ONCE for the whole batch,
	// gliding everything to the new positions in one shot, rippling nothing.
	_onResize(entries) {
		let key = null;
		for (const e of entries) {
			const k = e.target.dataset.key, g = this.nodeEls[k];
			if (g !== e.target) continue;
			const fresh = Math.round(e.borderBoxSize[0].blockSize);   // rounded like the measurer's offsetHeight
			if (fresh === g.__h) continue;
			this._hcache[g.__spec.contentKey] = fresh;
			key ??= k;
		}
		if (key != null) this.update({...this._lastScene, origin: key, anchorKeys: [key], fit: true, collapseFirst: false});
	}

	// ---------- camera ----------
	// The scene transform is a CSS transition (.ff-scene in flexforest.css): JS writes the
	// target pose plus a per-move duration (--ff-cam, ms) and the cascade glides. Duration
	// 0 tracks the pointer; programmatic moves pass the glide/settle time, so the camera
	// and the node reflow start in the same style pass and land together. Freezing a glide
	// mid-flight is the one thing CSS can't hand back declaratively, so stopCam reads the
	// animated matrix and re-writes it as the resting pose (the --lock read-back pattern).
	applyTransform(ms = 0) {
		if (this.scene.style.getPropertyValue("--ff-cam") !== String(ms)) this.scene.style.setProperty("--ff-cam", ms);
		this.scene.style.transform = `translate(${this.tx}px,${this.ty}px) scale(${this.scale})`;
	}
	// --ff-cam 0 means the last pose was written instantly, so tx/ty/scale already ARE the
	// painted pose -- only a glide needs the (style-flushing) matrix read-back.
	stopCam() {
		if (this.scene.style.getPropertyValue("--ff-cam") === "0") return;
		const m = new DOMMatrix(getComputedStyle(this.scene).transform);
		this.tx = m.e; this.ty = m.f; this.scale = m.a;
		this.applyTransform();
	}
	animateTo(nx, ny, ns, ms = this._cssTime("--ff-glide")) {
		this.tx = nx; this.ty = ny; this.scale = ns;
		this.applyTransform(ms);
	}
	fitTo(bounds, ms) {
		const [minX, minY, maxX, maxY] = bounds, {margin, zoomMin, fitMax} = this.cam;
		this.userMoved = false;
		const {width, height} = this.rect;
		const w = maxX - minX, h = maxY - minY;
		const ns = Math.max(zoomMin, Math.min((width - margin) / w, (height - margin) / h, fitMax));
		const nx = (width - w * ns) / 2 - minX * ns;
		const ny = Math.max(margin / 2, (height - h * ns) / 2) - minY * ns;
		this.animateTo(nx, ny, ns, ms);
	}
	// Bring a region (a subset's bounds) into view without refitting the whole forest: zoom out
	// only if it doesn't fit at the current scale (never zoom in), then pan the minimum to seat
	// it inside the margins -- so expanding a node scrolls down to its new children, and a
	// refocus pans just enough to show the post. Leaves userMoved untouched.
	frameRegion(bounds, ms) {
		const [minX, minY, maxX, maxY] = bounds, m = this.cam.margin;
		const {width, height} = this.rect;
		const w = maxX - minX, h = maxY - minY;
		const ns = Math.min(this.scale, (width - 2 * m) / w, (height - 2 * m) / h);
		if (ns < this.scale) {                            // too big at the current zoom: zoom out and centre it
			const nx = (width - w * ns) / 2 - minX * ns;
			const ny = (height - h * ns) / 2 - minY * ns;
			this.animateTo(nx, ny, ns, ms);
			return;
		}
		const x1 = minX * ns + this.tx, y1 = minY * ns + this.ty;   // fits at the current scale: pan minimally
		const x2 = maxX * ns + this.tx, y2 = maxY * ns + this.ty;
		let dx = 0, dy = 0;
		if (x1 < m) dx = m - x1; else if (x2 > width - m) dx = width - m - x2;
		if (y1 < m) dy = m - y1; else if (y2 > height - m) dy = height - m - y2;
		if (dx || dy) this.animateTo(this.tx + dx, this.ty + dy, ns, ms);
	}
	panIntoView(key) { this.frameRegion(this._boundsOf([key], this.lastPos, this.lastH), this._cssTime("--ff-glide")); }
	// Callers settle any glide first (stopCam), once per gesture -- not once per frame.
	zoomAt(factor, px, py) {
		const ns = Math.max(this.cam.zoomMin, Math.min(this.cam.zoomMax, this.scale * factor));
		this.tx = px - (px - this.tx) * (ns / this.scale);
		this.ty = py - (py - this.ty) * (ns / this.scale);
		this.scale = ns;
		this.applyTransform();
		this.userMoved = true;
	}

	// ---------- keyboard ----------
	// Arrows walk the drawn tree: up to the parent, down to the first child, left and right to
	// the nearest box alongside, whether sibling, cousin or sidecar. Enter activates; Space
	// folds below, Shift+Space above.
	_bindKeys() {
		this.root.addEventListener("keydown", (e) => {
			const box = e.target.closest(".node"), key = box?.dataset.key;
			if (!box || e.altKey || e.target.closest("video")) return;
			if (e.key.startsWith("Arrow")) {
				if (e.ctrlKey || e.metaKey || e.shiftKey) return;
				e.preventDefault();
				this.nodeEls[this._beside(key, e.key.slice(5))]?.focus({preventScroll: true});
			} else if (e.target === box && e.key === "Enter") this.opts.onActivate(key, e);
			else if (e.target === box && e.key === " ") {
				e.preventDefault();
				const dir = e.shiftKey ? "up" : "down";
				if (box.__tags[dir]) this.opts.onFold(key, dir);
			}
		});
		// Focus reaching a node by keyboard brings it into view; a click is already there.
		this.root.addEventListener("focusin", (e) => {
			const box = e.target.closest(".node");
			if (!box) return;
			this._setCurrent(box.dataset.key);
			if (e.target.matches(":focus-visible")) this.panIntoView(box.dataset.key);
		});
	}
	_setCurrent(key) {
		if (this.nodeEls[this._current]) this.nodeEls[this._current].tabIndex = -1;
		this._current = key;
		this.nodeEls[key].tabIndex = 0;
	}
	_beside(key, dir) {
		const {children, sidecars} = this._lastScene;
		if (dir === "Up" || dir === "Down") {
			const me = sidecars.find(s => s.key === key);
			if (!me) return dir === "Down" ? children[key][0] : Object.keys(children).find(k => children[k].includes(key));
			const stack = sidecars.filter(s => s.anchor === me.anchor && s.side === me.side);
			return stack[stack.indexOf(me) + (dir === "Down" ? 1 : -1)]?.key;
		}
		const me = this.nodeEls[key], sign = dir === "Right" ? 1 : -1;
		let best, near = Infinity;
		for (const k in this.nodeEls) {
			const g = this.nodeEls[k], dx = (g.__x - me.__x) * sign;
			if (dx > 0 && dx < near && g.__y < me.__y + me.__h && me.__y < g.__y + g.__h) { near = dx; best = k; }
		}
		return best;
	}

	// ---------- pointer interaction (mouse / touch / pen) ----------
	_bindPointers() {
		const root = this.root;
		this._panning = false; this._didDrag = false;
		this._startX = 0; this._startY = 0; this._startTx = 0; this._startTy = 0;
		this._longPress = null;
		this._pointers = new Map();
		this._pinchDist = 0; this._pinchMx = 0; this._pinchMy = 0;
		const cancelLong = () => { if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; } };
		const startPinch = () => {
			const [a, b] = [...this._pointers.values()];
			this._pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
			this._pinchMx = (a.x + b.x) / 2 - this.rect.left;
			this._pinchMy = (a.y + b.y) / 2 - this.rect.top;
		};

		root.addEventListener("pointerdown", (e) => {
			this.stopCam();
			cancelLong();
			this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
			if (this._pointers.size >= 2) { this._panning = false; startPinch(); return; }
			this._didDrag = false;
			this._startX = e.clientX; this._startY = e.clientY; this._startTx = this.tx; this._startTy = this.ty;
			const node = e.target.closest(".node");
			this._panning = !node;
			if (this._panning) root.classList.add("grabbing");
			else if (!(e.ctrlKey || e.metaKey || e.shiftKey) && !e.target.closest("a, button")) {
				const key = node.dataset.key;
				this._longPress = setTimeout(() => { this._longPress = null; this._didDrag = true; this.opts.onActivate(key, {longPress: true}); }, this.cam.hold);
			}
		});
		window.addEventListener("pointermove", (e) => {
			if (!this._pointers.has(e.pointerId)) return;
			this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
			if (this._pointers.size >= 2) {
				const [a, b] = [...this._pointers.values()];
				const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
				const mx = (a.x + b.x) / 2 - this.rect.left, my = (a.y + b.y) / 2 - this.rect.top;
				this.zoomAt(dist / this._pinchDist, mx, my);
				this.tx += mx - this._pinchMx; this.ty += my - this._pinchMy;
				this.applyTransform();
				this._pinchDist = dist; this._pinchMx = mx; this._pinchMy = my;
				this._didDrag = true;
			} else {
				const dx = e.clientX - this._startX, dy = e.clientY - this._startY;
				if (Math.abs(dx) + Math.abs(dy) > this.cam.slop) { this._didDrag = true; cancelLong(); }
				if (this._panning) { this.tx = this._startTx + dx; this.ty = this._startTy + dy; this.applyTransform(); this.userMoved = true; }
			}
		});
		const endPointer = (e) => {
			cancelLong();
			this._pointers.delete(e.pointerId);
			if (this._pointers.size === 1) {
				const [p] = [...this._pointers.values()];
				this._panning = true; this._didDrag = true;
				this._startX = p.x; this._startY = p.y; this._startTx = this.tx; this._startTy = this.ty;
			} else if (this._pointers.size === 0) {
				this._panning = false; root.classList.remove("grabbing");
			}
		};
		window.addEventListener("pointerup", endPointer);
		window.addEventListener("pointercancel", endPointer);
		// Zoom proportional to the wheel's travel, so a trackpad's stream of tiny deltas glides
		// instead of firing a full step per event. Lines/pages normalise to pixels. A trackpad
		// pinch arrives as ctrl+wheel and has its own rate, matched to the OS gesture's scale.
		// (A touchscreen pinch never comes here: it is two pointers, tracked exactly above.)
		root.addEventListener("wheel", (e) => {
			e.preventDefault();
			this.stopCam();
			const px = e.deltaY * [1, 25, 500][e.deltaMode];
			this.zoomAt(Math.exp(-px * (e.ctrlKey ? this.cam.pinch : this.cam.wheel)), e.clientX - this.rect.left, e.clientY - this.rect.top);
		}, {passive: false});

		// Root box changed (resize, sidebar toggle): re-read the viewport rect (layout is clean
		// in an observer callback), then refit unless the user framed something or the ripple
		// is still landing (a snap would cut across the animation).
		new ResizeObserver(() => {
			this.rect = root.getBoundingClientRect();
			if (!this.userMoved && !this._run && this.lastBounds) this.fitTo(this.lastBounds, 0);
		}).observe(root);
	}
}
