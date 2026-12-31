// Packs thousands of random trees and asserts no two boxes overlap. Needs no data.
// Run: node test_pack.mjs
import { packForest } from "./flexforest/flexforest.js";

const config = {nodeW: 200, hGap: 18, vGap: 34, sideGap: 12, sideVGap: 8};
let seed = 7;
const random = (n) => (seed = seed * 48271 % 2147483647) % n;

for (let tree = 0; tree < 4000; tree++) {
	const children = {}, heights = {}, sidecars = [], size = 2 + random(60);
	for (let i = 0; i < size; i++) {
		children[i] = [];
		heights[i] = 20 + random(400);
		if (i) children[Math.max(0, i - 1 - random(random(3) ? 4 : 40))].push(String(i));
		if (!random(5)) {
			heights["s" + i] = 20 + random(300);
			sidecars.push({key: "s" + i, anchor: String(i), side: random(2) ? "left" : "right"});
		}
	}
	const {pos, sidecarPos} = packForest({nodes: new Set(Object.keys(children)), children, roots: ["0"], crossEdges: [], sidecars}, k => heights[k], config);
	const boxes = Object.entries({...pos, ...sidecarPos}).map(([k, {x, y}]) => ({k, x, y, bottom: y + heights[k]}));
	for (const a of boxes) for (const b of boxes)
		if (a.k < b.k && Math.abs(a.x - b.x) < config.nodeW - 0.1 && a.y < b.bottom - 0.1 && b.y < a.bottom - 0.1)
			throw new Error(`tree ${tree}: ${a.k} overlaps ${b.k}`);
}
console.log("4000 random trees, no overlaps");
