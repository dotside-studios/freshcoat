// A frame with both a layout and a fill/stroke used to bake its authored size
// into its background and inner layout group, so a parent grid or flex that
// resized the frame left the content at 0×0. These lock the frame box tracking
// the cell/track the parent gives it.

import { beforeAll, describe, expect, test } from "bun:test";
import {
	type Command,
	createRenderer,
	type DrawCommand,
	type DrawGroupCommand,
	decodePixels,
} from "@freshcoat-js/engine";
import { loadCanvasKit } from "@freshcoat-js/test-utils";
import { renderTemplate } from "../src/render";
import type { Element, Layout, Template } from "../src/types";
import { compileToCommands } from "./helpers/compile-commands";

const FILL = { width: "fill", height: "fill" } as const;

function text(id: string, value: string): Element {
	return {
		id,
		type: "text",
		layoutChild: { width: "fill", height: "hug" },
		properties: {
			value,
			font: { family: "Geist", size: 16 },
			color: "#000",
		},
	} as Element;
}

function frame(
	id: string,
	properties: Record<string, unknown>,
	extra: Partial<Element> = {},
): Element {
	return {
		id,
		type: "frame",
		layoutChild: { ...FILL },
		properties: { layout: { direction: "column" }, ...properties },
		...extra,
	} as Element;
}

function template(layout: Layout, children: Element[]): Template {
	return {
		format_version: "1.7",
		id: "frame-layout",
		name: "Frame layout",
		width: 600,
		height: 200,
		fields: { type: "object", properties: {} },
		template_data: [
			{
				name: "front",
				background: {
					id: "bg",
					type: "rect",
					properties: { fill: "#ffffff" },
				},
				elements: [
					{
						id: "grid",
						type: "frame",
						pos: { x: 20, y: 20 },
						size: { width: 560, height: 160 },
						properties: { layout, children },
					} as Element,
				],
			},
		],
	};
}

function draws(commands: Command[]): DrawCommand[] {
	const out: DrawCommand[] = [];
	const walk = (list: Command[]) => {
		for (const c of list) {
			if (!("op" in c)) continue;
			const d = c as DrawCommand;
			out.push(d);
			if (d.op === "drawGroup") walk(d.children);
		}
	};
	walk(commands);
	return out;
}

const byId = (commands: Command[], id: string): DrawCommand | undefined =>
	draws(commands).find((d) => d.id === id);

const groupById = (commands: Command[], id: string): DrawGroupCommand => {
	const group = byId(commands, id);
	if (group?.op !== "drawGroup") throw new Error(`no drawGroup ${id}`);
	return group;
};

const rectsIn = (group: DrawGroupCommand) =>
	group.children.filter((c): c is Extract<DrawCommand, { op: "drawRect" }> =>
		"op" in c ? c.op === "drawRect" : false,
	);

const layouts: [string, Layout, Record<string, unknown>][] = [
	[
		"grid",
		{
			type: "grid",
			columns: ["1fr", "1fr"],
			rows: ["1fr"],
			gap: 20,
		},
		{ ...FILL },
	],
	["flex", { direction: "row", gap: 20 }, { ...FILL, grow: 1 }],
];

describe("frame layout tracks its parent cell", () => {
	for (const [name, layout, childSize] of layouts) {
		test(`${name}: fill/fill resizes background and content`, () => {
			const tpl = template(layout, [
				frame(
					"col_plain",
					{ children: [text("t1", "Wraps normally")] },
					{ layoutChild: childSize },
				),
				frame(
					"col_stroked",
					{
						stroke: {
							color: "#000",
							width: { left: 1 },
							align: "inside",
						},
						layout: {
							direction: "column",
							padding: { left: 12 },
						},
						children: [text("t2", "Collapses to 0px width")],
					},
					{ layoutChild: childSize },
				),
			]);

			const commands = compileToCommands(
				tpl,
				{},
				{ width: 600, height: 200 },
			)[0].commands;
			const plain = groupById(commands, "col_plain");
			const stroked = groupById(commands, "col_stroked");
			expect(plain.size).toEqual({ width: 270, height: 160 });
			expect(stroked.size).toEqual({ width: 270, height: 160 });

			expect(rectsIn(plain)).toHaveLength(0);
			const strokedBg = rectsIn(stroked)[0];
			expect(strokedBg?.size).toEqual({ width: 270, height: 160 });
			expect(strokedBg?.stroke?.align).toBe("inside");

			const plainText = byId(commands, "t1") as Extract<
				DrawCommand,
				{ op: "drawText" }
			>;
			const strokedText = byId(commands, "t2") as Extract<
				DrawCommand,
				{ op: "drawText" }
			>;
			expect(plainText.size.width).toBe(270);
			expect(strokedText.size.width).toBe(258);
			expect(strokedText.layout.lines[0]!.text.length).toBeGreaterThan(1);
			expect(strokedText.layout.lines.length).toBeLessThan(4);
		});
	}

	test("the issue's omitted-size grid repro keeps the text width", () => {
		const tpl = template({ type: "grid", columns: ["1fr", "1fr"], gap: 20 }, [
			frame(
				"col_stroked",
				{
					stroke: { color: "#000", width: { left: 1 }, align: "inside" },
					layout: { direction: "column", padding: { left: 12 } },
					children: [text("t", "Collapses to 0px width")],
				},
				{ layoutChild: { ...FILL } },
			),
		]);
		const commands = compileToCommands(tpl, {}, { width: 600, height: 200 })[0]
			.commands;
		const group = groupById(commands, "col_stroked");
		expect(group.size.width).toBe(270);
		expect(rectsIn(group)[0]?.size.width).toBe(270);
		expect(byId(commands, "t")?.size?.width).toBe(258);
	});

	test("explicit size still follows a parent fill", () => {
		const tpl = template({ type: "grid", columns: ["1fr"], rows: ["1fr"] }, [
			frame(
				"explicit",
				{ fill: "#f00", children: [] },
				{ size: { width: 10, height: 10 } },
			),
		]);
		const group = groupById(
			compileToCommands(tpl, {}, { width: 600, height: 200 })[0].commands,
			"explicit",
		);
		expect(group.size).toEqual({ width: 560, height: 160 });
		expect(rectsIn(group)[0]?.size).toEqual({ width: 560, height: 160 });
	});

	test("hug height follows the content instead of the authored size", () => {
		const tpl = template({ type: "grid", columns: ["1fr"] }, [
			frame(
				"hugging",
				{ fill: "#f00", children: [text("t", "One line")] },
				{
					layoutChild: { width: "fill", height: "hug" },
					size: { width: 10, height: 500 },
				},
			),
		]);
		const group = groupById(
			compileToCommands(tpl, {}, { width: 600, height: 200 })[0].commands,
			"hugging",
		);
		expect(group.size.width).toBe(560);
		expect(group.size.height).toBeGreaterThan(0);
		expect(group.size.height).toBeLessThan(160);
		expect(rectsIn(group)[0]?.size).toEqual(group.size);
	});

	test("a clipped outside stroke keeps its box and stays outside the clip", () => {
		const tpl = template({ type: "grid", columns: ["1fr"], rows: ["1fr"] }, [
			frame(
				"outlined",
				{
					fill: "#f00",
					clipsContent: true,
					stroke: { color: "#000", width: 4, align: "outside" },
					children: [],
				},
				{ layoutChild: { ...FILL } },
			),
		]);
		const commands = compileToCommands(tpl, {}, { width: 600, height: 200 })[0]
			.commands;
		const outer = groupById(commands, "outlined");
		expect(outer.clip).toBeUndefined();
		const content = outer.children.find(
			(c): c is DrawGroupCommand => c.op === "drawGroup",
		);
		expect(content?.clip).toEqual({ kind: "rect" });
		// The fill and the border both take the resolved frame box.
		const bg = content ? rectsIn(content)[0] : undefined;
		const border = rectsIn(outer)[0];
		expect(bg?.size).toEqual({ width: 560, height: 160 });
		expect(border?.size).toEqual({ width: 560, height: 160 });
		expect(border?.stroke?.align).toBe("outside");
	});

	test("a nested layout passes the resolved box down", () => {
		const tpl = template({ type: "grid", columns: ["1fr"], rows: ["1fr"] }, [
			frame(
				"outer",
				{
					fill: "#f00",
					children: [
						frame(
							"inner",
							{ fill: "#0f0", children: [text("t", "Nested text")] },
							{ layoutChild: { ...FILL, grow: 1 } },
						),
					],
				},
				{ layoutChild: { ...FILL } },
			),
		]);
		const commands = compileToCommands(tpl, {}, { width: 600, height: 200 })[0]
			.commands;
		const inner = groupById(commands, "inner");
		expect(inner.size).toEqual({ width: 560, height: 160 });
		expect(rectsIn(inner)[0]?.size).toEqual({ width: 560, height: 160 });
		expect(byId(commands, "t")?.size?.width).toBe(560);
	});

	test("rotation and effects stay on the frame group, not the content", () => {
		const tpl = template({ type: "grid", columns: ["1fr"], rows: ["1fr"] }, [
			frame(
				"turned",
				{
					fill: "#f00",
					clipsContent: true,
					stroke: { color: "#000", width: 4, align: "outside" },
					children: [],
				},
				{
					size: { width: 20, height: 20 },
					rotation: 90,
					opacity: 0.5,
					shadow: { color: "#000", dx: 2, dy: 2, blur: 4 },
				},
			),
		]);
		const commands = compileToCommands(tpl, {}, { width: 600, height: 200 })[0]
			.commands;
		const outer = groupById(commands, "turned");
		expect(outer.size).toEqual({ width: 20, height: 20 });
		expect(outer.rotation).toBe(90);
		expect(outer.opacity).toBe(0.5);
		expect(outer.shadow).toBeDefined();
		const content = outer.children.find(
			(c): c is DrawGroupCommand => c.op === "drawGroup",
		);
		expect(content?.rotation).toBeUndefined();
		expect(content?.opacity).toBeUndefined();
		expect(content?.shadow).toBeUndefined();
		expect(content ? rectsIn(content)[0]?.size : undefined).toEqual({
			width: 20,
			height: 20,
		});
		expect(rectsIn(outer)[0]?.size).toEqual({ width: 20, height: 20 });
	});
});

describe("frame layout paint", () => {
	let ck: Awaited<ReturnType<typeof loadCanvasKit>>;
	beforeAll(async () => {
		ck = await loadCanvasKit();
	});

	test("a filled, clipped frame paints its fill and outside border", async () => {
		const tpl = template(
			{ type: "grid", columns: ["1fr", "1fr"], rows: ["1fr"] },
			[
				frame(
					"left",
					{
						fill: "#ff0000",
						clipsContent: true,
						stroke: { color: "#000000", width: 4, align: "outside" },
						children: [],
					},
					{ layoutChild: { ...FILL } },
				),
				frame(
					"right",
					{ fill: "#0000ff", children: [] },
					{ layoutChild: { ...FILL } },
				),
			],
		);
		const renderer = await createRenderer({ ck, cache: false });
		try {
			const [painted] = await renderTemplate(
				renderer,
				tpl,
				{},
				{ width: 600, height: 200 },
			);
			const pixels = decodePixels(ck, painted.bytes);
			if (!pixels) throw new Error("decode failed");
			const at = (x: number, y: number) =>
				Array.from(
					pixels.data.subarray(
						(y * pixels.width + x) * 4,
						(y * pixels.width + x) * 4 + 3,
					),
				);
			// Frame 20..300 | 320..600, both 20..180.
			expect(at(19, 100)).toEqual([0, 0, 0]);
			expect(at(160, 100)).toEqual([255, 0, 0]);
			expect(at(460, 100)).toEqual([0, 0, 255]);
		} finally {
			renderer.dispose();
		}
	});
});
