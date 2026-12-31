// flexforest -- pure forest packer. No DOM, no app vocabulary:
// keys are opaque, heights are handed in, gaps come from config. Deterministic given
// (description, heights, config), so it runs and tests under Node.
//
// It packs a forest of variable-height tidy trees:
//   - each tree is laid out upright, children under their own parent, not in rows;
//   - "sidecars" sit beside a node (left/right gutter) and are folded into that node's
//     reserved footprint (allocW), so the separation of outlines keeps neighbouring
//     subtrees clear of them -- collision avoidance falls out, with no separate pass;
//   - trees are tucked side by side against a y-binned skyline so a short tree nestles
//     into a tall neighbour's vertical gap instead of reserving a bounding-box column;
//   - a cross-link between two trees shifts the newcomer in y so the link runs straight
//     across (bridge alignment), and picks the tuck side from the partner's x.

// An outline is one side of a subtree, top to bottom: [top, bottom, x] runs, x measured
// from the subtree's root. How far right of `right`'s root must `left`'s sit to touch it?
function touching(right, left) {
	let x = -Infinity;
	for (let r = 0, l = 0; r < right.length && l < left.length;) {
		x = Math.max(x, right[r][2] - left[l][2]);
		const rEnd = right[r][1], lEnd = left[l][1];
		if (rEnd <= lEnd) r++;
		if (lEnd <= rEnd) l++;
	}
	return x;
}

// One tidy tree: children side by side as close as their outlines allow, the parent centred
// over them, each child starting where its parent ends. Returns key->{x,y}: centre x from
// the root, top y.
function tidy(root, children, width, height, gap) {
	const outline = (kids, side) => {        // nearest child first; the rest show only below it
		const out = [];
		let seen = -Infinity;
		for (const {dx, [side]: runs} of kids)
			for (const [top, bottom, x] of runs)
				if (bottom > seen) { out.push([Math.max(top, seen), bottom, x + dx]); seen = bottom; }
		return out;
	};
	function place(k, y) {
		const bottom = y + height(k), half = width(k) / 2;
		const kids = children[k].map(c => place(c, bottom));
		kids.forEach((kid, i) => {
			const beside = (j, k) => touching(kids[j].right, kids[k].left) + gap;
			let by = 0;                          // the sibling this one runs into
			kid.dx = 0;
			for (let j = 0; j < i; j++) {
				const x = kids[j].dx + beside(j, i);
				if (j === 0 || x >= kid.dx) { kid.dx = x; by = j; }
			}
			if (by >= i - 1) return;
			// pushed out by a deep sibling further back: share the slack among those between,
			// each moving only as far as the ones to its right leave room
			const slack = kid.dx - kids[i - 1].dx - beside(i - 1, i);
			for (let j = i - 1; j > by; j--) {
				kids[j].dx += slack * (j - by) / (i - by);
				for (let k = j + 1; k <= i; k++) kids[j].dx = Math.min(kids[j].dx, kids[k].dx - beside(j, k));
			}
		});
		const first = kids[0], last = kids.at(-1);
		const mid = first ? (first.dx - first.half + last.dx + last.half) / 2 : 0;
		for (const kid of kids) kid.dx -= mid;
		return {k, y, half, kids, dx: 0,
			left: [[y, bottom, -half], ...outline(kids, "left")],
			right: [[y, bottom, half], ...outline(kids.toReversed(), "right")]};
	}
	const at = {};
	(function settle({k, y, kids, dx}, x) {
		at[k] = {x: x + dx, y};
		for (const kid of kids) settle(kid, x + dx);
	})(place(root, 0), 0);
	return at;
}

// desc = { nodes:Set<key>, children:key->[key], roots:[key] (ordered),
//          crossEdges:[{from,to}], sidecars:[{key,anchor,side:"left"|"right"}] }
// heightOf(key) -> px. config = { nodeW, hGap, vGap, sideGap, sideVGap }.
// Each child sits a gap below its parent's actual bottom.
// Returns { pos:key->{x,y} (top-left), sidecarPos:key->{x,y}, bounds:[minX,minY,maxX,maxY] }.
export function packForest(desc, heightOf, config) {
	const {nodes, children, roots, crossEdges, sidecars} = desc;
	const {nodeW, hGap, vGap, sideGap, sideVGap} = config;
	const H = heightOf;

	// Sidecars split by side so a node can use both gutters: a gutter is reserved per
	// populated side, and the node's footprint widens to hold it.
	const sideL = {}, sideR = {};
	for (const s of sidecars) {
		const m = s.side === "left" ? sideL : sideR;
		(m[s.anchor] || (m[s.anchor] = [])).push(s);
	}
	const stackH = (list) => list && list.length ? list.reduce((a, s) => a + H(s.key), 0) + sideVGap * (list.length - 1) : 0;
	const gutterW = (list) => list && list.length ? sideGap + nodeW : 0;
	const leftG = (k) => gutterW(sideL[k]);
	const allocW = (k) => leftG(k) + nodeW + gutterW(sideR[k]);
	const rowH = (k) => Math.max(H(k), stackH(sideL[k]), stackH(sideR[k]));

	// Contour tuck, bidirectional: rightOf / leftOf track the outer edges of everything
	// placed so far, per y-bin. A new tree tucks to the side its bridge partner sits on
	// (partner.x >= 0 -> right, < 0 -> left), then slides only as far as its own contour
	// needs to clear that side's profile by hGap -- so it slips into vertical gaps.
	const BIN = 8;
	const rightOf = new Map(), leftOf = new Map();
	const span = (y, k) => [y, y + rowH(k) + vGap];
	const cxy = {};
	roots.forEach((root, i) => {
		const local = tidy(root, children, allocW, k => rowH(k) + vGap, hGap);

		// vertical: line this tree's bridge node up with its already-placed partner, and
		// use the partner's global x to pick which side to tuck on.
		let dy = 0, side = "right";
		if (i > 0) {
			const link = crossEdges.find(e =>
				(local[e.from] && cxy[e.to]) || (local[e.to] && cxy[e.from]));
			if (link) {
				const mine = local[link.from] ? link.from : link.to;
				const partner = cxy[mine === link.from ? link.to : link.from];
				dy = partner.y - local[mine].y;
				side = partner.x >= 0 ? "right" : "left";
			}
		}

		// horizontal: smallest shift on the chosen side that clears the placed contour
		let dx = 0;
		if (i > 0) {
			if (side === "right") {
				dx = -Infinity;
				for (const k in local) {
					const [lo, hi] = span(local[k].y + dy, k), left = local[k].x - allocW(k) / 2;
					for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++)
						if (rightOf.has(b)) dx = Math.max(dx, rightOf.get(b) + hGap - left);
				}
				if (dx === -Infinity) dx = 0;
			} else {
				dx = Infinity;
				for (const k in local) {
					const [lo, hi] = span(local[k].y + dy, k), right = local[k].x + allocW(k) / 2;
					for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++)
						if (leftOf.has(b)) dx = Math.min(dx, leftOf.get(b) - hGap - right);
				}
				if (dx === Infinity) dx = 0;
			}
		}

		for (const k in local) {
			const x = local[k].x + dx, y = local[k].y + dy;
			cxy[k] = {x, y};
			const [lo, hi] = span(y, k), left = x - allocW(k) / 2, right = x + allocW(k) / 2;
			for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++) {
				rightOf.set(b, Math.max(rightOf.get(b) ?? -Infinity, right));
				leftOf.set(b, Math.min(leftOf.get(b) ?? Infinity, left));
			}
		}
	});

	// Centres -> top-left boxes; drop each sidecar stack into its gutter, vertically
	// centred on the node (left side left, right side right).
	const pos = {}, sidecarPos = {};
	const stackInto = (list, x, topY) => {
		if (!list) return;
		let y = topY;
		for (const s of list) { sidecarPos[s.key] = {x, y}; y += H(s.key) + sideVGap; }
	};
	for (const k of nodes) {
		const c = cxy[k], boxLeft = c.x - allocW(k) / 2, nodeLeft = boxLeft + leftG(k);
		// y is the cell top; centre the content in its row+gap cell.
		const top = c.y + (rowH(k) + vGap) / 2 - H(k) / 2;
		const cy = top + H(k) / 2;                                 // node content centre
		pos[k] = {x: nodeLeft, y: top};
		// Sidecar stacks centre on the post.
		const stackTop = (list) => cy - stackH(list) / 2;
		stackInto(sideL[k], boxLeft, stackTop(sideL[k]));          // left gutter
		stackInto(sideR[k], nodeLeft + nodeW + sideGap, stackTop(sideR[k]));   // right gutter
	}

	// Bounding box over every placed box (nodes + sidecars, which may sit left or below).
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const k of nodes) {
		minX = Math.min(minX, pos[k].x); minY = Math.min(minY, pos[k].y);
		maxX = Math.max(maxX, pos[k].x + nodeW); maxY = Math.max(maxY, pos[k].y + H(k));
	}
	for (const s of sidecars) {
		const p = sidecarPos[s.key];
		minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
		maxX = Math.max(maxX, p.x + nodeW); maxY = Math.max(maxY, p.y + H(s.key));
	}

	return {pos, sidecarPos, bounds: [minX, minY, maxX, maxY]};
}
