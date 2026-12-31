// flexforest-view -- the retained-mode forest view. Owns the node/edge DOM, height
// measurement, the reconcile (keep / move / create / destroy), the camera, and pointer
// interaction. It knows nothing about posts, quotes, or clades: the app hands it a forest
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
//     itself); exit is .leave, and a leaver removes itself when its fade's transitionend
//     lands. The library never schedules the ripple with timers; the cascade does.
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
	//               fold-tag label strings (omit for no tag).
	//   nodeClass:  key -> string   (the node box class only; used by refresh() to restyle
	//               on focus/search changes without rebuilding content)
	//   edgeClass:  ({from,to,kind}) -> string   (kind: "child"|"cross"|"sidecar")
	//   onActivate: (key, ev)        a node was tapped (ev may be {longPress:true})
	//   onFold:     (key, dir)       a fold tag was clicked (dir: "down"|"up")
	constructor(root, opts) {
		this.root = root;
		this.opts = opts;
		this.config = opts.config;
		root.classList.add("ff-graph");
		root.style.setProperty("--ff-node-w", `${this.config.nodeW}px`);   // the box width the packer assumed
		this.scene = this._div("ff-scene", root);
		this.edgeLayer = this._el("svg", {class: "ff-edges"}, this.scene);
		this.nodeLayer = this._div("ff-nodes", this.scene);
		this.nodeEls = {};
		this.edgeItems = [];
		this._settleUntil = 0;   // when the in-flight ripple lands; gates the resize refit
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
	// Returns a Promise that settles when the animation is done.
	update(scene) {
		this._finalizeAnim();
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
			s.box = this.nodeEls[k] || this.measurer.appendChild(this._makeNode(k));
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
		// in one reflow -- survivors never glide through still-visible fading nodes. The
		// sweep resolves when the last leaver's fade lands (each removes itself).
		if (collapseFirst) {
			const leavers = Object.keys(this.nodeEls).filter(k => !geo[k]);
			if (leavers.length) {
				this._settleUntil = Infinity;   // hold the refit gate through the sweep; _settle re-arms it
				return this._leaveSweep(leavers, origin).then(() =>
					this._settle(this._applyReconcile(scene, specs, H, geo, bounds)));
			}
		}
		return this._settle(this._applyReconcile(scene, specs, H, geo, bounds));
	}

	// The settle notification: when the slowest delayed fade + glide lands. Derived from
	// the same cascade constants that scheduled it (the sanctioned read-back); nothing
	// destructive hangs on it -- leavers remove themselves on their own transitionend.
	_settle(ms) {
		this._settleUntil = performance.now() + ms;
		return new Promise((res) => setTimeout(res, ms));
	}

	// Recompute the class string for every painted node -- focus/search highlight changes --
	// with no relayout, no measure, no content rebuild. Uses the cheap nodeClass callback
	// rather than renderNode (whose card builder we don't need here).
	refresh() {
		for (const k in this.nodeEls) this._setClass(this.nodeEls[k], "node " + (this.opts.nodeClass(k) || ""));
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

		this._reconcileEdges(scene, geo, H);
		this.lastPos = geo; this.lastH = H; this.lastBounds = bounds;
		// when the app names a subset to frame (an expand: the opened node + its new descendants),
		// autofit targets that region instead of the whole tree
		const fitBounds = scene.fitKeys && scene.fitKeys.length ? this._boundsOf(scene.fitKeys, geo, H) : null;

		// A wholly-unrelated swap (everything new) has no framing worth preserving; re-arm
		// autofit and just build the new map, clearing the old at once.
		const replace = added.length > 0 && removed.length > 0;
		if (replace && added.length === items.length) {
			this.userMoved = false;
			this._dropLeavers(removed);
			return this._stagger(added, [], origin, false, bounds, fit, fitBounds, css);
		}
		return this._stagger(added, removed, origin, replace, bounds, fit, fitBounds, css);
	}

	_reconcileEdges(scene, geo, H) {
		const {children, crossEdges, sidecarEdges} = scene;
		const nodeW = this.config.nodeW;
		const old = {};
		for (const it of this.edgeItems) old[`${it.a}|${it.b}`] = it.el;
		const seen = new Set();
		this.edgeItems = [];
		// Each path rides its source node's translate (o) and its d is drawn relative to it --
		// a subtree that moves rigidly re-writes no d at all, it just glides (see .edge).
		const setEdge = (a, b, o, d, cls) => {
			const key = `${a}|${b}`, t = `translate(${o.x}px,${o.y}px)`;
			seen.add(key);
			let p = old[key];
			const fresh = !p;
			if (fresh) p = this._el("path", {d, class: cls}, this.edgeLayer);
			else {
				if (p.getAttribute("d") !== d) p.setAttribute("d", d);
				this._setClass(p, cls);
			}
			if (p.__t !== t) p.style.transform = p.__t = t;   // the expando, not style.transform, which reserializes
			this.edgeItems.push({el: p, a, b, fresh});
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
			setEdge(k, c, pa, `M ${x1} ${y0} C ${x1} ${y0 + co}, ${x2} ${y1 - co}, ${x2} ${y1}`, this._edgeClass(k, c, "child"));
		}
		const origin = {x: 0, y: 0};
		for (const {from, to} of crossEdges)
			setEdge(from, to, geo[from], this._quoteCurve(origin, rel(geo[to], geo[from]), H[from], H[to]), this._edgeClass(from, to, "cross"));
		for (const e of sidecarEdges) {
			const s = e.side === "right" ? e.anchor : e.key, t = e.side === "right" ? e.key : e.anchor;
			setEdge(e.anchor, e.key, geo[s], this._quoteCurve(origin, rel(geo[t], geo[s]), H[s], H[t]), this._edgeClass(e.anchor, e.key, "sidecar"));
		}
		for (const key in old) if (!seen.has(key)) old[key].remove();
	}
	_edgeClass(from, to, kind) { return this.opts.edgeClass ? this.opts.edgeClass({from, to, kind}) : "edge"; }

	// ---------- the presence ripple (CSS-scheduled) ----------
	// Writes a per-node --ff-d (effective scene distance from the origin); the cascade turns
	// it into each element's opacity delay -- fresh elements fade in via @starting-style,
	// leavers fade out via .leave and remove themselves when the fade lands. Removals
	// retract leaves-first, builds grow outward trailing the destroy by --ff-chase; a full
	// swap clears centre-first. Returns the settle time for the caller's notification.
	_stagger(added, removed, originKey, replace, bounds, fit, fitBounds, css) {
		const nodeW = this.config.nodeW;
		const origin = this.nodeEls[originKey] || this.nodeEls[added[0]] || this.nodeEls[removed[0]];
		const ffd = {};
		if (origin) {
			const cx = origin.__x + nodeW / 2, cy = origin.__y + origin.__h / 2;
			const dist = (k) => { const g = this.nodeEls[k]; return Math.hypot(g.__x + nodeW / 2 - cx, g.__y + g.__h / 2 - cy); };
			const maxRem = removed.reduce((m, k) => Math.max(m, dist(k)), 0);
			for (const k of removed) ffd[k] = replace ? dist(k) : (maxRem - dist(k));
			const buildBase = removed.length ? css.chase / css.rate : 0;   // chase, expressed in distance units
			for (const k of added) ffd[k] = buildBase + dist(k);
			const vals = Object.values(ffd);
			if (vals.length) { const m = vals.reduce((a, b) => Math.min(a, b), Infinity); for (const k in ffd) ffd[k] -= m; }   // earliest starts now
		}
		const addedSet = new Set(added);
		for (const k of added) this.nodeEls[k].style.setProperty("--ff-d", ffd[k] || 0);
		// new edges fade in after whichever endpoint they wait on
		for (const it of this.edgeItems) if (it.fresh) {
			const en = addedSet.has(it.a) ? it.a : (addedSet.has(it.b) ? it.b : null);
			it.el.style.setProperty("--ff-d", en ? (ffd[en] || 0) : 0);
		}
		// all opacity reads (one style flush, after every fresh delay is written), then all writes
		const unseen = removed.map(k => this._unseen(this.nodeEls[k]));
		removed.forEach((k, i) => {
			const g = this.nodeEls[k];
			g.style.setProperty("--ff-d", ffd[k] || 0);
			g.classList.add("leave");
			this._fadeOut(g, k, unseen[i]);
		});
		const maxDelay = Object.values(ffd).reduce((m, v) => Math.max(m, v), 0) * css.rate;
		const settle = maxDelay + css.glide;
		if (fit && !this.userMoved) {
			if (fitBounds) this.frameRegion(fitBounds, settle);   // frame just the opened subset
			else if (bounds) this.fitTo(bounds, settle);          // frame the whole forest
		}
		return settle;
	}

	// Fade a set of nodes (and the edges touching them) out as a wave, outer-first around
	// an origin. Resolves when every leaver's fade has landed (each removes itself); the
	// caller then reflows the survivors. The faded edges sit at opacity 0 until the
	// reconcile's edge diff drops them.
	_leaveSweep(leavers, originKey) {
		const set = new Set(leavers), nodeW = this.config.nodeW;
		const origin = this.nodeEls[originKey];
		const cx = origin.__x + nodeW / 2, cy = origin.__y + origin.__h / 2;
		const dist = (k) => { const g = this.nodeEls[k]; return Math.hypot(g.__x + nodeW / 2 - cx, g.__y + g.__h / 2 - cy); };
		const maxD = leavers.reduce((m, k) => Math.max(m, dist(k)), 0);
		const unseen = leavers.map(k => this._unseen(this.nodeEls[k]));   // every read before any write
		for (const it of this.edgeItems) if (set.has(it.a) || set.has(it.b)) {
			const lk = set.has(it.a) ? it.a : it.b;
			it.el.style.setProperty("--ff-d", maxD - dist(lk));
			it.el.classList.add("leave");
		}
		return Promise.all(leavers.map((k, i) => {
			const g = this.nodeEls[k];
			g.style.setProperty("--ff-d", maxD - dist(k));
			g.classList.add("leave");
			return this._fadeOut(g, k, unseen[i]);
		}));
	}

	// A leaver owns its own exit: it removes itself the moment its opacity fade lands. The
	// cascade is the schedule; no timer re-derives it. An already-invisible leaver (still
	// waiting out its own entry delay) exits at once -- a 0 -> 0 opacity change creates no
	// transition, so there would be no transitionend to wait for.
	// `unseen` is read by the caller for the whole batch before any leaver is written, so N
	// leavers cost one style flush rather than a write/read interleave per node.
	_unseen(g) { return getComputedStyle(g).opacity === "0"; }
	_fadeOut(g, key, unseen) {
		if (unseen) { this._unobserve(g); g.remove(); delete this.nodeEls[key]; return Promise.resolve(); }
		return new Promise((res) => g.addEventListener("transitionend", (e) => {
			if (e.target !== g || e.propertyName !== "opacity") return;
			this._unobserve(g); g.remove(); delete this.nodeEls[key];
			res();
		}));
	}

	_dropLeavers(list) { for (const k of list) { const g = this.nodeEls[k]; if (g) { this._unobserve(g); g.remove(); delete this.nodeEls[k]; } } }

	// Settle any in-flight animation before a new reconcile: in-flight leavers exit now
	// (removal cancels their transitions, so the pending transitionend removals die with
	// them). Entering elements need nothing -- an interrupted fade-in just keeps fading on
	// the surviving element.
	_finalizeAnim() {
		for (const k in this.nodeEls) {
			const g = this.nodeEls[k];
			if (g.classList.contains("leave")) { this._unobserve(g); g.remove(); delete this.nodeEls[k]; }
		}
	}

	// ---------- node + edge drawing ----------
	// A node's box persists across renders (so survivors glide and adds/removes ripple), so
	// creation (the click handler, once) is split from fill (card + class + tags, every render).
	_makeNode(key) {
		const g = document.createElement("div");
		g.dataset.key = key;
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

	_unobserve(g) { this._ro.unobserve(g); }

	// A fold tag: an HTML pill pinned to the midpoint of the node's top/bottom edge; the tail
	// points the way the fold eats the tree (down = subtree below hidden, up = ancestors
	// above). The browser sizes the label and the cascade places it and draws the tail (see
	// .ctoggle in flexforest.css) -- no JS text metrics. Clicking reports to the app, which
	// decides what to hide and re-issues update(). label null/undefined = no tag.
	_foldTag(g, key, dir, label) {
		const tags = g.__tags ??= {};
		let t = tags[dir];
		if (label == null) { if (t) { t.remove(); delete tags[dir]; } return; }
		if (!t) {
			t = tags[dir] = this._div("ctoggle " + dir, g);
			t.addEventListener("click", (ev) => { ev.stopPropagation(); this.opts.onFold(key, dir); });
		}
		if (t.textContent !== label) t.textContent = label;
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
			if (!g || g.classList.contains("leave")) continue;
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
			else if (!(e.ctrlKey || e.metaKey || e.shiftKey) && !e.target.closest("a, button, .ctoggle")) {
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
			if (!this.userMoved && performance.now() >= this._settleUntil && this.lastBounds) this.fitTo(this.lastBounds, 0);
		}).observe(root);
	}
}
