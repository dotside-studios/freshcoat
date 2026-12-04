// compileScene — the PURE compile: a Node tree → the flat Command IR the painter
// walks. No runtime, no painter, no pixels — painting is the separate
// env.paint(commands, ck) step.
//
// Geometric lowering (rect / ellipse→path / path / image / bitmap / group) plus
// text: a text node's glyphs are baked here via the injected TextEngine
// (bakeText), or taken verbatim from a pre-baked `layout`.
// When a `measure`/`textEngine` is supplied, `layout` (auto-layout) groups are
// resolved to absolute geometry first; otherwise nodes must carry absolute
// pos/size. freshcoat owns text *shaping* (the TextEngine) but knows nothing
// about templates — the caller delivers final resolved values on the nodes.
import { bakeText, resolveLeadingTrim, textClipOutset } from "./bake-text";
import { parseColor } from "./color";
import type { Precision } from "./color-policy";
import { metricsLookup, resolveAutoLineHeights } from "./line-height";
import type {
	EllipseNode,
	GroupNode,
	MaskNode,
	Node,
	RectNode,
	TextNode,
	TextPathNode,
} from "./node";
import { ellipseFromTop, rectShape } from "./outline";
import { strokeInset } from "./paint-helpers";
import { resolveLayout } from "./resolve-layout";
import {
	invert,
	type Matrix,
	multiply,
	rotate,
	scale,
	translate,
} from "./svg/matrix";
import { normalizePath, serializePath, transformPath } from "./svg/path";
import type { TextEngine } from "./text-engine";
import type { MeasureText } from "./text-types";
import { strokeTrim } from "./trim";
import type {
	BakedTextLayout,
	Command,
	DrawCommand,
	FontRequest,
	FontVMetrics,
	FrameFinish,
	ShapeMask,
	Size,
	TextArc,
	TextPath,
} from "./types";

export type CompileSceneOptions = {
	width: number;
	height: number;
	// The text engine used to bake unbaked text nodes AND (via its measureText)
	// to size text during layout resolution. Omit only when every text node is
	// already pre-baked and the tree carries absolute geometry.
	textEngine?: TextEngine;
	// Overrides `textEngine.measureText` for layout resolution (rarely needed).
	// If neither this nor `textEngine` is set, `layout` groups are left as-is
	// (the tree must already be absolute).
	measure?: MeasureText;
	// Figma "Cap height to baseline" for baked text (default true).
	leadingTrim?: boolean;
	// Per-family vertical metrics for baking (else the global registry).
	fontMetrics?: Record<string, FontVMetrics>;
	// Override the derived setup assets. A bare tree walk can only reconstruct
	// font families (`{ family }`); a caller that carries FontDescriptors (load
	// by URL) supplies them here. Each is used verbatim for its own setup op when
	// set; the other is still derived from the walk.
	fonts?: FontRequest[];
	images?: string[];
	// A whole-frame post-composite output pass (white-clamp / black-extract /
	// dither). Emitted as a trailing `finishFrame` command the painter runs after
	// all drawables. Omit = no finishing.
	finish?: FrameFinish;
	// The tree already went through prepareScene (auto line heights resolved,
	// layout flattened to absolute geometry), so skip that step. Preparation is
	// NOT idempotent — resolveLayout folds each static container's own pos into
	// its children, and a second pass folds it in again — so a caller that needs
	// the absolute tree before compiling (to measure or rewrite it) prepares once
	// and says so here rather than letting this redo it.
	prepared?: boolean;
	// Export density (see ./export-scale). The compile stays in design units at
	// `width`×`height` whatever this is — it rides along on `createCanvas` for the
	// painter to size its surface with. Omit/1 = 1×.
	scale?: number;
	// Render density above the export density (see ./export-scale). Like `scale`
	// it changes nothing here — including the text baking below, which snaps to
	// the grid the export LANDS on, not the denser one it passes through. Omit/1 =
	// render at the export size.
	supersample?: number;
	// Working precision (see ./color-policy). Omit = "u8".
	precision?: Precision;
};

type BakeCtx = {
	textEngine?: TextEngine;
	leadingTrim?: boolean;
	fontMetrics?: Record<string, FontVMetrics>;
	deviceScale?: number;
};

// Everything that has to happen to a tree before it can be lowered: AUTO line
// heights become the font's own line box, then `layout` groups resolve to
// absolute geometry. compileScene runs this itself; a caller that needs the
// absolute tree first (to measure a layer as rendered, or to rewrite it) runs it
// here and compiles with `prepared: true`.
//
// AUTO line heights resolve BEFORE layout: they change how tall a wrapped
// paragraph is, so resolving them after measuring would size every hug box to
// the wrong height.
export function prepareScene(
	root: Node,
	opts: Pick<CompileSceneOptions, "textEngine" | "measure" | "fontMetrics">,
): Node {
	const measure = opts.measure ?? opts.textEngine?.measureText;
	const authored = resolveAutoLineHeights(
		root,
		metricsLookup(opts.fontMetrics, opts.textEngine?.metricsFor),
	);
	return measure ? resolveLayout(authored, { measure }) : authored;
}

export function compileScene(root: Node, opts: CompileSceneOptions): Command[] {
	const scene = opts.prepared ? root : prepareScene(root, opts);

	// A 1× export leaves `scale` off the command entirely — the density is an
	// opt-in, and an absent field keeps the stream identical to what it was before
	// export scaling existed.
	const scale = opts.scale ?? 1;
	const supersample = opts.supersample ?? 1;
	const commands: Command[] = [
		{
			op: "createCanvas",
			width: opts.width,
			height: opts.height,
			...(scale !== 1 ? { scale } : {}),
			...(supersample !== 1 ? { supersample } : {}),
			...(opts.precision && opts.precision !== "u8"
				? { precision: opts.precision }
				: {}),
		},
	];

	// `fonts` and `images` override INDEPENDENTLY: whichever is omitted is still
	// derived from the walk. Treating them as one all-or-nothing switch silently
	// blanked the other list, so a caller declaring only extra font families lost
	// every image src and the painter drew placeholders instead.
	const images = new Set<string>();
	const fonts = new Set<string>();
	collectAssets(scene, images, fonts);
	const fontRequests: FontRequest[] =
		opts.fonts ?? [...fonts].map((family) => ({ family }));
	const imageSrcs: string[] = opts.images ?? [...images];
	if (fontRequests.length > 0) {
		commands.push({ op: "loadFonts", requests: fontRequests });
	}
	if (imageSrcs.length > 0) {
		commands.push({ op: "loadImages", srcs: imageSrcs });
	}

	const ctx: BakeCtx = {
		textEngine: opts.textEngine,
		leadingTrim: opts.leadingTrim,
		fontMetrics: opts.fontMetrics,
		// Text is baked in design units, but its line advances snap to whole
		// pixels — of the surface it will be painted on, not of the design box.
		deviceScale: scale,
	};
	commands.push(lower(scene, ctx));
	// The finish runs on the composited frame, so it goes last.
	if (opts.finish && hasFinishOp(opts.finish)) {
		commands.push({ op: "finishFrame", finish: opts.finish });
	}
	return commands;
}

// True when a finish actually asks for something — an all-undefined finish is a
// no-op and shouldn't emit a command (or spin up the post-pass).
function hasFinishOp(f: FrameFinish): boolean {
	return (
		f.curve !== undefined ||
		f.whiteClamp !== undefined ||
		f.blackExtract !== undefined ||
		(typeof f.dither === "number" ? f.dither > 0 : (f.dither?.amount ?? 0) > 0)
	);
}

function collectAssets(
	node: Node,
	images: Set<string>,
	fonts: Set<string>,
): void {
	switch (node.kind) {
		case "image":
			images.add(node.src);
			break;
		case "text":
			fonts.add(node.font.family);
			break;
		case "group":
			for (const child of node.children) collectAssets(child, images, fonts);
			break;
		case "mask":
			collectAssets(node.mask, images, fonts);
			for (const child of node.children) collectAssets(child, images, fonts);
			break;
	}
}

function lower(node: Node, ctx: BakeCtx, siblings: Node[] = []): DrawCommand {
	const base = {
		id: node.id,
		pos: node.pos ?? { x: 0, y: 0 },
		size: node.size ?? { width: 0, height: 0 },
		rotation: node.rotation,
		opacity: node.opacity,
		blendMode: node.blendMode,
		shadow: node.shadow,
		blur: node.blur,
		backdropBlur: node.backdropBlur,
		adjust: node.adjust,
		halftone: node.halftone,
		grain: node.grain,
	};
	switch (node.kind) {
		case "rect":
			return {
				...base,
				op: "drawRect",
				fills: node.fills,
				stroke: node.stroke,
				cornerRadius: node.cornerRadius,
				cornerSmoothing: node.cornerSmoothing,
			};
		case "ellipse":
			return {
				...base,
				op: "drawPath",
				d: ellipseSvg(base.size),
				fills: node.fills,
				stroke: node.stroke,
				...ellipseStroke(node, base.size),
			};
		case "path":
			return {
				...base,
				op: "drawPath",
				d: node.d,
				fills: node.fills,
				stroke: node.stroke,
				...(node.viewBox ? { viewBox: node.viewBox } : {}),
				...(node.fillRule ? { fillRule: node.fillRule } : {}),
			};
		case "image":
			return {
				...base,
				op: "drawImage",
				src: node.src,
				fit: node.fit,
				...(node.focus ? { focus: node.focus } : {}),
				...(node.crop ? { crop: node.crop } : {}),
				stroke: node.stroke,
				clip: node.mask,
			};
		case "group": {
			const children = [
				...groupBackground(node, base),
				...(node.background ? [lower(node.background, ctx)] : []),
				...node.children.map((c) => lower(c, ctx, node.children)),
			];
			const border = node.border ? lower(node.border, ctx) : undefined;
			if (!node.clip)
				return {
					...base,
					op: "drawGroup",
					...backdropClip(node),
					...(node.isolate ? { isolate: true } : {}),
					...(node.snap ? { snap: node.snap } : {}),
					children: border ? [...children, border] : children,
				};
			const clip = groupClip(node);
			if (!border)
				return {
					...base,
					op: "drawGroup",
					clip,
					...(node.isolate ? { isolate: true } : {}),
					...(node.snap ? { snap: node.snap } : {}),
					children,
				};
			// A frame's outside border paints after the clipped content, so the
			// clip does not cut it away and it keeps the old painting order. The
			// composite effects stay on the outer group, as they did before.
			return {
				...base,
				op: "drawGroup",
				...(node.backdropBlur && clip ? { backdropClip: clip } : {}),
				...(node.isolate ? { isolate: true } : {}),
				children: [
					{
						op: "drawGroup",
						pos: base.pos,
						size: base.size,
						...(clip ? { clip } : {}),
						...(node.snap ? { snap: node.snap } : {}),
						children,
					},
					border,
				],
			};
		}
		case "mask":
			return lowerMask(node, base, ctx);
		case "text":
			return lowerText(node, base, ctx, siblings);
		case "bitmap":
			return {
				...base,
				op: "drawBitmap",
				pixels: node.pixels,
				pixelWidth: node.pixelWidth,
				pixelHeight: node.pixelHeight,
				...(node.role ? { role: node.role } : {}),
			};
	}
}

function lowerText(
	node: TextNode,
	base: Omit<DrawCommand, "op">,
	ctx: BakeCtx,
	siblings: Node[],
): DrawCommand {
	// Pre-baked layout wins (the caller already shaped it); otherwise bake now
	// via the injected engine. Only when neither is present is it an error.
	const layout =
		node.layout ??
		(ctx.textEngine
			? bakeText(node.arc || node.path ? arcBakeNode(node) : node, {
					textEngine: ctx.textEngine,
					leadingTrim: ctx.leadingTrim,
					fontMetrics: ctx.fontMetrics,
					deviceScale: ctx.deviceScale,
				})
			: undefined);
	if (!layout) {
		throw new Error(
			"compileScene: text node has no pre-baked `layout` and no `textEngine` was supplied to bake it",
		);
	}
	// fit:"clip" clips overflow to the box, but glyphs legitimately overshoot it
	// (descenders/ascenders); outset the clip so visible glyphs stay whole.
	const clip =
		node.fit === "clip"
			? {
					kind: "rect" as const,
					outset: textClipOutset(
						node.font,
						resolveLeadingTrim(node, ctx.leadingTrim),
						ctx.fontMetrics,
					),
				}
			: undefined;
	return {
		...base,
		op: "drawText",
		clip,
		layout,
		color: node.color ?? "#000000",
		fill: node.fill,
		...(node.stroke && node.stroke.width > 0 ? { stroke: node.stroke } : {}),
		...(node.pdfText ? { pdfText: node.pdfText } : {}),
		...(node.path
			? { path: resolveTextPath(node, node.path, siblings) }
			: node.arc
				? { arc: resolveArc(node, layout) }
				: {}),
	};
}

function resolveTextPath(
	node: TextNode,
	spec: TextPathNode,
	siblings: Node[],
): TextPath {
	const raw = spec.startOffset ?? 0;
	const percent = typeof raw === "string" && raw.trim().endsWith("%");
	const startOffset = typeof raw === "number" ? raw : Number.parseFloat(raw);
	return {
		d: spec.d ?? refPathData(node, spec.ref, siblings),
		startOffset: Number.isFinite(startOffset) ? startOffset : 0,
		...(percent ? { percent: true } : {}),
		side: spec.side ?? "left",
		align: spec.align ?? "start",
	};
}

// A sibling path's outline in the text node's own unrotated frame, or "" when
// there is no such sibling.
function refPathData(
	node: TextNode,
	ref: string | undefined,
	siblings: Node[],
): string {
	const target = ref
		? siblings.find((n) => n.id === ref && n.kind === "path")
		: undefined;
	if (!target || target.kind !== "path") return "";
	const pos = target.pos ?? { x: 0, y: 0 };
	const size = target.size ?? { width: 0, height: 0 };
	let m: Matrix = translate(pos.x, pos.y);
	const vb = target.viewBox;
	if (vb && vb.width > 0 && vb.height > 0)
		m = multiply(
			m,
			multiply(
				scale(size.width / vb.width, size.height / vb.height),
				translate(-(vb.x ?? 0), -(vb.y ?? 0)),
			),
		);
	m = multiply(aboutCenter(target.rotation, pos, size), m);
	const own = node.pos ?? { x: 0, y: 0 };
	const back = invert(
		multiply(
			aboutCenter(node.rotation, own, node.size ?? { width: 0, height: 0 }),
			translate(own.x, own.y),
		),
	);
	if (!back) return "";
	return serializePath(
		transformPath(normalizePath(target.d), multiply(back, m)),
	);
}

function aboutCenter(
	rotation: number | undefined,
	pos: { x: number; y: number },
	size: Size,
): Matrix {
	if (!rotation) return [1, 0, 0, 1, 0, 0];
	const cx = pos.x + size.width / 2;
	const cy = pos.y + size.height / 2;
	return multiply(
		translate(cx, cy),
		multiply(rotate(rotation), translate(-cx, -cy)),
	);
}

const ARC_LINE_WIDTH = 1e6;

function arcBakeNode(node: TextNode): TextNode {
	return {
		...node,
		size: { width: ARC_LINE_WIDTH, height: node.size?.height ?? 0 },
		align: "left",
		alignLast: undefined,
		verticalAlign: "top",
		fit: undefined,
		maxLines: undefined,
		leadingTrim: false,
	};
}

// Without a radius, the rings sit just inside the box: outside text puts the
// first line's top on the edge, inside text the last line's bottom. The
// innermost ring keeps at least a line height of radius.
function resolveArc(node: TextNode, layout: BakedTextLayout): TextArc {
	const arc = node.arc ?? {};
	const direction = arc.direction ?? "outside";
	let radius = arc.radius;
	if (radius === undefined) {
		const half = Math.min(node.size?.width ?? 0, node.size?.height ?? 0) / 2;
		const first = layout.lines[0];
		const last = layout.lines[layout.lines.length - 1];
		const lineBox = layout.font.size * layout.font.lineHeight;
		const base = first ? (first.baseline ?? first.y) : 0;
		const reach =
			direction === "outside"
				? base - (first?.y ?? 0)
				: (last ? last.y + lineBox : 0) - base;
		const inner =
			direction === "outside" && last && first
				? (last.baseline ?? last.y) - base
				: 0;
		radius = Math.max(half - reach, lineBox + inner);
	}
	return {
		radius,
		startAngle: arc.startAngle ?? 0,
		direction,
		align: arc.align ?? "center",
		...(arc.sweep !== undefined ? { sweep: arc.sweep } : {}),
		...(arc.fit ? { fit: arc.fit } : {}),
	};
}

// A mask node lowers by what its mask IS: a shape whose rendered coverage is
// exactly its geometry → a drawGroup clipped to that shape (one cheap clipPath);
// any other mask → a drawMasked command the painter composites via an offscreen
// coverage layer.
//
// `invert`, `channel` and a backdrop blur, which follows the mask's coverage,
// disqualify the fast path whatever the shape is. A clipPath keeps what the geometry covers, which is the alpha channel,
// uninverted: there is no inverse clip, and an OPAQUE shape's luminance coverage
// is its colour rather than its geometry (a black rect masks everything out
// under `luminance` and nothing out under a clip).
function lowerMask(
	node: MaskNode,
	base: Omit<DrawCommand, "op">,
	ctx: BakeCtx,
): DrawCommand {
	const children = node.children.map((c) => lower(c, ctx, node.children));
	const shape =
		node.invert || node.channel === "luminance" || node.backdropBlur
			? null
			: fastClip(node.mask);
	if (shape) {
		// The outer group keeps the mask node's box, so its rotation pivots where
		// the general path's does; the clip sits inside at the mask shape's box.
		return {
			...base,
			op: "drawGroup",
			children: [
				{
					op: "drawGroup",
					pos: node.mask.pos ?? { x: 0, y: 0 },
					size: node.mask.size ?? { width: 0, height: 0 },
					clip: shape,
					...(children.length > 1 ? { isolate: true } : {}),
					children,
				},
			],
		};
	}
	return {
		...base,
		op: "drawMasked",
		mask: lower(node.mask, ctx),
		children,
		channel: node.channel,
		invert: node.invert,
	};
}

// The fast-path predicate: a rect/ellipse whose painted alpha is exactly 1 over
// its geometry and 0 outside it, so clipping to the geometry keeps the same
// pixels. That means one opaque solid fill, no stroke, no adjust and no
// transform effects; the clip is the outline the fill draws. Everything else
// returns null → the offscreen path. It reads the MASK only; the mask node's
// own `invert`/`channel` are the caller's to check.
function fastClip(mask: Node): ShapeMask | null {
	if (
		mask.rotation ||
		(mask.opacity !== undefined && mask.opacity < 1) ||
		mask.blur ||
		mask.backdropBlur ||
		(mask.blendMode && mask.blendMode !== "normal") ||
		mask.shadow ||
		mask.adjust ||
		mask.halftone ||
		mask.grain
	)
		return null;
	if (mask.kind !== "rect" && mask.kind !== "ellipse") return null;
	if (mask.stroke || !opaqueSolid(mask.fills)) return null;
	if (mask.kind === "ellipse") return { kind: "ellipse" };
	return rectShape(mask.cornerRadius, mask.cornerSmoothing);
}

function opaqueSolid(fills: RectNode["fills"]): boolean {
	if (fills?.length !== 1) return false;
	const fill = fills[0];
	if (fill.kind !== "solid") return false;
	const c = parseColor(fill.color);
	return Array.isArray(c) && c[3] >= 1;
}

// A filled group's background, as an ordinary rect drawn first.
//
// Lowering it rather than teaching the painter about group fills keeps one
// implementation of fills, gradients, corner radii and smoothing — the rect's,
// which the parity suites already cover. The group's own composite effects
// (shadow, opacity, blur, adjust) stay on the group, so the fill is inside the
// layer they apply to and the shadow is cast by the filled box.
function groupBackground(
	node: GroupNode,
	base: Omit<DrawCommand, "op">,
): DrawCommand[] {
	if (!node.fills?.length) return [];
	return [
		{
			op: "drawRect",
			pos: base.pos,
			size: base.size,
			fills: node.fills,
			cornerRadius: node.cornerRadius,
			cornerSmoothing: node.cornerSmoothing,
		},
	];
}

function groupClip(node: GroupNode): ShapeMask | undefined {
	if (!node.clip) return undefined;
	return rectShape(node.cornerRadius, node.cornerSmoothing);
}

function backdropClip(node: GroupNode): { backdropClip?: ShapeMask } {
	if (!node.backdropBlur || node.clip || !node.cornerRadius) return {};
	return { backdropClip: rectShape(node.cornerRadius, node.cornerSmoothing) };
}

// Box-relative ellipse as an SVG path (two half-arcs), positioned at the node's
// pos by the painter. CanvasKit's Path.MakeFromSVGString handles arcs — the same
// path shape the painter already uses for circle/ellipse clips.
function ellipseSvg(size: Size): string {
	const rx = size.width / 2;
	const ry = size.height / 2;
	const cy = ry;
	return `M 0 ${cy} A ${rx} ${ry} 0 1 0 ${size.width} ${cy} A ${rx} ${ry} 0 1 0 0 ${cy} Z`;
}

// An inside/outside stroke on an ellipse follows the ellipse inset or outset
// by half the stroke width. A trimmed one starts at the top.
function ellipseStroke(node: EllipseNode, size: Size): { strokeD?: string } {
	const inset = node.stroke ? strokeInset(node.stroke) : 0;
	const trimmed = node.stroke ? strokeTrim(node.stroke) !== null : false;
	if (inset === 0 && !trimmed) return {};
	const cx = size.width / 2;
	const cy = size.height / 2;
	const rx = Math.max(0, cx - inset);
	const ry = Math.max(0, cy - inset);
	if (trimmed) return { strokeD: ellipseFromTop(cx, cy, rx, ry) };
	return {
		strokeD: `M ${cx - rx} ${cy} A ${rx} ${ry} 0 1 0 ${cx + rx} ${cy} A ${rx} ${ry} 0 1 0 ${cx - rx} ${cy} Z`,
	};
}
