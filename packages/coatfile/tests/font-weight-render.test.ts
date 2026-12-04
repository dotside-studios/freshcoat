import { describe, expect, test } from "bun:test";
import { decodePixels, type FontFetch } from "@freshcoat-js/engine";
import { testFontBytes } from "@freshcoat-js/test-utils";
import { resolveTemplateFonts } from "../src/fonts";
import { createTemplateRenderer } from "../src/node";
import type { Template } from "../src/types";

const static400 = testFontBytes("Geist-Regular.ttf");
const variable = testFontBytes("Inter-Variable-latin.woff2");

const STYLESHEET =
	"https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap";

function template(weight: number): Template {
	return {
		format_version: "1.6",
		id: "weight",
		name: "Weight",
		width: 600,
		height: 250,
		fonts: [{ kind: "google", family: "Inter", url: STYLESHEET }],
		fields: { type: "object", properties: {} },
		template_data: [
			{
				name: "front",
				background: {
					id: "bg",
					type: "rect",
					pos: { x: 0, y: 0 },
					size: { width: 600, height: 250 },
					properties: { fill: "#ffffff" },
				},
				elements: [
					{
						id: "title",
						type: "text",
						pos: { x: 20, y: 20 },
						size: { width: 560, height: 140 },
						properties: {
							value: "Certificate of Appreciation",
							font: { family: "Inter", size: 29, weight },
							color: "#111111",
						},
					},
				],
			},
		],
	} as Template;
}

// A variable family answers every requested weight with one file; a static
// single-weight URL answers with one static face. This fake serves the static
// face for the narrow stylesheet and the variable one once a weight is added.
function fonts(): { fetch: FontFetch; urls: string[] } {
	const urls: string[] = [];
	const fetch: FontFetch = async (url) => {
		urls.push(url);
		const css = url === STYLESHEET || url.includes("wght@400;");
		const body = css
			? url.includes("wght@400;")
				? "@font-face { src: url(https://f/inter.woff2); }"
				: "@font-face { src: url(https://f/static.ttf); }"
			: url.endsWith("inter.woff2")
				? variable
				: static400;
		return {
			ok: true,
			status: 200,
			text: async () => (typeof body === "string" ? body : ""),
			arrayBuffer: async () =>
				(typeof body === "string" ? new Uint8Array() : body).slice()
					.buffer as ArrayBuffer,
		};
	};
	return { fetch, urls };
}

describe("a declared Google family's requested weights", () => {
	test("loads and paints 700, 800 and 900 as different weights", async () => {
		const reports = new Map<number, Map<string, Uint8Array[]>>();
		for (const weight of [700, 800, 900]) {
			const fake = fonts();
			const report = await resolveTemplateFonts(template(weight), {
				fetch: fake.fetch,
			});
			expect(fake.urls[0]).toBe(
				`https://fonts.googleapis.com/css2?family=Inter:wght@400;${weight}&display=swap`,
			);
			expect(report.fonts.get("Inter")?.[0]).toEqual(variable);
			expect(report.missing).toEqual([]);
			reports.set(weight, report.fonts);
		}

		const resolved = await createTemplateRenderer({
			fonts: Object.fromEntries(reports.get(700) ?? new Map()),
		});
		const control = await createTemplateRenderer({
			fonts: { Inter: [variable] },
		});
		try {
			const rasters = new Map<number, Uint8Array>();
			for (const weight of [700, 800, 900]) {
				const [got] = await resolved.render(template(weight), {});
				const [want] = await control.render(template(weight), {});
				const painted = decodePixels(resolved.renderer.ck, got!.bytes);
				const expected = decodePixels(control.renderer.ck, want!.bytes);
				// The resolved face paints each weight as the same variable face
				// does, rather than the static 400 face the narrow URL served.
				expect(painted?.data).toEqual(expected?.data);
				rasters.set(weight, painted?.data ?? new Uint8Array());
			}
			// Instancing the wght axis changes the glyphs and advances, so the
			// three weights must not paint the same raster.
			expect(rasters.get(700)).not.toEqual(rasters.get(800));
			expect(rasters.get(800)).not.toEqual(rasters.get(900));
			expect(rasters.get(700)).not.toEqual(rasters.get(900));
		} finally {
			resolved.dispose();
			control.dispose();
		}
	});
});
