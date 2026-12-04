import { afterEach, describe, expect, test } from "bun:test";
import type { FontFetch } from "@freshcoat-js/engine";
import { clearFontBytesCache } from "@freshcoat-js/engine/internal";
import { fontUsage } from "../src/font-usage";
import { type FontFallback, resolveTemplateFonts } from "../src/fonts";
import type { Template } from "../src/types";

afterEach(() => clearFontBytesCache());

type Answer = { ok: boolean; status?: number; body?: string | number[] };

function fakeFetch(handler: (url: string) => Answer): {
	fetch: FontFetch;
	urls: string[];
} {
	const urls: string[] = [];
	const fetch: FontFetch = async (url) => {
		urls.push(url);
		const { ok, status = ok ? 200 : 404, body = "" } = handler(url);
		return {
			ok,
			status,
			text: async () => String(body),
			arrayBuffer: async () =>
				new Uint8Array(Array.isArray(body) ? body : []).buffer,
		} as Awaited<ReturnType<FontFetch>>;
	};
	return { fetch, urls };
}

const css = (file: string): Answer => ({
	ok: true,
	body: `@font-face { src: url(${file}); }`,
});

const text = (family: string, weight?: number, spans?: unknown[]) => ({
	type: "text",
	properties: {
		font: { family, ...(weight ? { weight } : {}) },
		text: "hi",
		...(spans ? { spans } : {}),
	},
});

function template(
	elements: unknown[],
	extra: Partial<Template> = {},
): Template {
	return {
		format_version: "1.0",
		name: "T",
		width: 100,
		height: 100,
		fields: { properties: {} },
		variants: [],
		template_data: [
			{
				name: "front",
				background: { type: "rect", properties: {} },
				elements,
			},
		],
		...extra,
	} as unknown as Template;
}

const declaredRoboto = {
	fonts: [
		{
			kind: "google",
			family: "Roboto",
			url: "https://css/roboto",
		},
	],
} as Partial<Template>;

describe("resolveTemplateFonts", () => {
	test("loads a declared family from its descriptor", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url === "https://css/roboto"
				? css("https://f/roboto.ttf")
				: { ok: true, body: [1, 2, 3] },
		);
		const report = await resolveTemplateFonts(
			template([text("Roboto")], declaredRoboto),
			{ fetch },
		);
		expect(report.declared).toEqual(["Roboto"]);
		expect(report.guessed).toEqual([]);
		expect(report.missing).toEqual([]);
		expect(Array.from(report.fonts.get("Roboto")?.[0] ?? [])).toEqual([
			1, 2, 3,
		]);
		expect(urls).toEqual(["https://css/roboto", "https://f/roboto.ttf"]);
	});

	test("loads a local font file the template carries as an asset", async () => {
		const report = await resolveTemplateFonts(
			template([text("Geist")], {
				fonts: [
					{
						kind: "local",
						family: "Geist",
						files: [{ weight: 400, src: "asset:abc" }],
					},
				],
				assets: [{ sha256: "abc", base64: "AQID", contentType: "font/ttf" }],
			}),
			{ fallback: null },
		);
		expect(report.declared).toEqual(["Geist"]);
		expect(report.missing).toEqual([]);
		expect(report.fonts.get("Geist")).toEqual([new Uint8Array([1, 2, 3])]);
	});

	test("reports a carried font asset the template does not have", async () => {
		const report = await resolveTemplateFonts(
			template([text("Geist")], {
				fonts: [
					{
						kind: "local",
						family: "Geist",
						files: [{ weight: 400, src: "asset:missing" }],
					},
				],
				assets: [{ sha256: "abc", base64: "AQID", contentType: "font/ttf" }],
			}),
			{ fallback: null },
		);
		expect(report.declared).toEqual(["Geist"]);
		expect(report.missing).toEqual(["Geist"]);
	});

	test("widens a declared Google stylesheet to the weights used", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [1] },
		);
		const report = await resolveTemplateFonts(
			template([text("Inter", 700), text("Inter", 800), text("Inter", 900)], {
				fonts: [
					{
						kind: "google",
						family: "Inter",
						url: "https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap",
					},
				],
			}),
			{ fetch },
		);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:wght@700;800;900&display=swap",
		);
		expect(report.missing).toEqual([]);
	});

	test("follows 700 -> 800 -> 900 edits on an existing descriptor", async () => {
		const fonts = [
			{
				kind: "google" as const,
				family: "Inter",
				url: "https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap",
			},
		];
		const cases: [number, string][] = [
			[
				700,
				"https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap",
			],
			[
				800,
				"https://fonts.googleapis.com/css2?family=Inter:wght@700;800&display=swap",
			],
			[
				900,
				"https://fonts.googleapis.com/css2?family=Inter:wght@700;900&display=swap",
			],
		];
		for (const [weight, expected] of cases) {
			const { fetch, urls } = fakeFetch((url) =>
				url.startsWith("https://fonts.googleapis.com/")
					? css("https://f/inter.ttf")
					: { ok: true, body: [1] },
			);
			const report = await resolveTemplateFonts(
				template([text("Inter", weight)], { fonts }),
				{ fetch },
			);
			expect(urls[0]).toBe(expected);
			expect(report.missing).toEqual([]);
		}
	});

	test("widens upright weights in an ital,wght stylesheet", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [1] },
		);
		await resolveTemplateFonts(
			template([text("Inter", 800)], {
				fonts: [
					{
						kind: "google",
						family: "Inter",
						url: "https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;1,400&display=swap",
					},
				],
			}),
			{ fetch },
		);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;0,800;1,400&display=swap",
		);
	});

	test("adds requested italic rows only when the stylesheet has italics", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [1] },
		);
		await resolveTemplateFonts(
			template(
				[
					{
						type: "text",
						properties: {
							font: { family: "Inter", weight: 800, style: "italic" },
							text: "hi",
						},
					},
				],
				{
					fonts: [
						{
							kind: "google",
							family: "Inter",
							url: "https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;1,400&display=swap",
						},
					],
				},
			),
			{ fetch },
		);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;0,800;1,400;1,800&display=swap",
		);
	});

	test("does not add an ital axis to a wght-only stylesheet", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [1] },
		);
		await resolveTemplateFonts(
			template(
				[
					{
						type: "text",
						properties: {
							font: { family: "Inter", weight: 800, style: "italic" },
							text: "hi",
						},
					},
				],
				{
					fonts: [
						{
							kind: "google",
							family: "Inter",
							url: "https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap",
						},
					],
				},
			),
			{ fetch },
		);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:wght@400;800&display=swap",
		);
	});

	test("keeps the authored stylesheet when the widened one is rejected", async () => {
		const original =
			"https://fonts.googleapis.com/css2?family=Lobster&display=swap";
		const { fetch, urls } = fakeFetch((url) => {
			if (url.includes("wght@800")) return { ok: false };
			if (url === original) return css("https://f/lobster.ttf");
			return { ok: true, body: [9] };
		});
		const report = await resolveTemplateFonts(
			template([text("Lobster", 800)], {
				fonts: [{ kind: "google", family: "Lobster", url: original }],
			}),
			{ fetch },
		);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Lobster:wght@800&display=swap",
		);
		expect(urls[1]).toBe(original);
		expect(report.missing).toEqual([]);
		expect(Array.from(report.fonts.get("Lobster")?.[0] ?? [])).toEqual([9]);
	});

	test("reports a family missing when the authored stylesheet fails too", async () => {
		const { fetch } = fakeFetch(() => ({ ok: false }));
		const report = await resolveTemplateFonts(
			template([text("Lobster", 800)], {
				fonts: [
					{
						kind: "google",
						family: "Lobster",
						url: "https://fonts.googleapis.com/css2?family=Lobster&display=swap",
					},
				],
			}),
			{ fetch },
		);
		expect(report.missing).toEqual(["Lobster"]);
	});

	test("leaves custom axes and variable ranges untouched", async () => {
		const cases = [
			"https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14,400&display=swap",
			"https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap",
		];
		for (const url of cases) {
			const { fetch, urls } = fakeFetch((request) =>
				request === url ? css("https://f/inter.ttf") : { ok: true, body: [1] },
			);
			const report = await resolveTemplateFonts(
				template([text("Inter", 800)], {
					fonts: [{ kind: "google", family: "Inter", url }],
				}),
				{ fetch },
			);
			expect(urls[0]).toBe(url);
			expect(report.missing).toEqual([]);
		}
	});

	test("does not mutate the template's authored descriptor", async () => {
		const templateWithNarrowDescriptor = template([text("Inter", 800)], {
			fonts: [
				{
					kind: "google",
					family: "Inter",
					url: "https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap",
				},
			],
		});
		const before = JSON.stringify(templateWithNarrowDescriptor.fonts);
		const { fetch } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [1] },
		);
		await resolveTemplateFonts(templateWithNarrowDescriptor, { fetch });
		expect(JSON.stringify(templateWithNarrowDescriptor.fonts)).toBe(before);
	});

	test("leaves a stylesheet that is not Google css2 unchanged", async () => {
		const { fetch, urls } = fakeFetch(() => ({ ok: true, body: [1] }));
		await resolveTemplateFonts(
			template([text("Inter", 800)], {
				fonts: [
					{
						kind: "google",
						family: "Inter",
						url: "https://fonts.example/inter.css?wght@700",
					},
				],
			}),
			{ fetch },
		);
		expect(urls).toEqual(["https://fonts.example/inter.css?wght@700"]);
	});

	test("guesses an undeclared family on Google Fonts at the weights used", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [7] },
		);
		const report = await resolveTemplateFonts(
			template([text("Inter", 700), text("Inter")]),
			{ fetch },
		);
		expect(report.declared).toEqual([]);
		expect(report.guessed).toEqual(["Inter"]);
		expect(report.fonts.has("Inter")).toBe(true);
		expect(urls[0]).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap",
		);
	});

	test("reports a family nothing has as missing", async () => {
		const { fetch } = fakeFetch(() => ({ ok: false }));
		const report = await resolveTemplateFonts(
			template([text("Roboto"), text("Nowhere Sans")], declaredRoboto),
			{ fetch },
		);
		expect(report.fonts.size).toBe(0);
		expect(report.declared).toEqual(["Roboto"]);
		expect(report.missing).toEqual(["Nowhere Sans", "Roboto"]);
	});

	test("looks an undeclared family up on Google by default", async () => {
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [7] },
		);
		const report = await resolveTemplateFonts(template([text("Inter")]), {
			fetch,
		});
		expect(report.guessed).toEqual(["Inter"]);
		expect(urls[0]).toContain("https://fonts.googleapis.com/");
	});

	test("with fallback null, an undeclared family is missing and not fetched", async () => {
		const { fetch, urls } = fakeFetch(() => css("https://f/x.ttf"));
		const report = await resolveTemplateFonts(template([text("Inter")]), {
			fetch,
			fallback: null,
		});
		expect(report.missing).toEqual(["Inter"]);
		expect(report.guessed).toEqual([]);
		expect(urls).toEqual([]);
	});

	test("uses a custom fallback and reports its result as guessed", async () => {
		const { fetch, urls } = fakeFetch(() => ({ ok: false }));
		const calls: [string, number[]][] = [];
		const fallback: FontFallback = {
			id: "mine",
			load: async (family, weights) => {
				calls.push([family, weights]);
				return [new Uint8Array([1])];
			},
		};
		const report = await resolveTemplateFonts(
			template([text("Inter", 700), text("Inter")]),
			{ fetch, fallback },
		);
		expect(calls).toEqual([["Inter", [400, 700]]]);
		expect(report.guessed).toEqual(["Inter"]);
		expect(report.fonts.get("Inter")).toEqual([new Uint8Array([1])]);
		expect(urls).toEqual([]);
	});

	test("fallbacks with different ids do not share cache entries", async () => {
		const cache = new Map<string, Promise<Uint8Array[]>>();
		const make = (id: string, byte: number): FontFallback => ({
			id,
			load: async () => [new Uint8Array([byte])],
		});
		const t = template([text("Inter")]);
		const a = await resolveTemplateFonts(t, { cache, fallback: make("a", 1) });
		const b = await resolveTemplateFonts(t, { cache, fallback: make("b", 2) });
		expect(a.fonts.get("Inter")).toEqual([new Uint8Array([1])]);
		expect(b.fonts.get("Inter")).toEqual([new Uint8Array([2])]);
		expect(cache.size).toBe(2);
	});

	test("an empty result leaves the cache, so the next call retries", async () => {
		let up = false;
		const { fetch, urls } = fakeFetch((url) =>
			!up
				? { ok: false }
				: url.startsWith("https://fonts.googleapis.com/")
					? css("https://f/inter.ttf")
					: { ok: true, body: [5] },
		);
		const cache = new Map<string, Promise<Uint8Array[]>>();
		const t = template([text("Inter")]);

		expect((await resolveTemplateFonts(t, { fetch, cache })).missing).toEqual([
			"Inter",
		]);
		expect(cache.size).toBe(0);

		up = true;
		const second = await resolveTemplateFonts(t, { fetch, cache });
		expect(second.guessed).toEqual(["Inter"]);
		expect(cache.size).toBe(1);

		const fetched = urls.length;
		const third = await resolveTemplateFonts(t, { fetch, cache });
		expect(third.fonts.get("Inter")).toBe(second.fonts.get("Inter"));
		expect(urls.length).toBe(fetched);
	});

	test("an empty result does not delete a newer entry for the same key", async () => {
		const down = fakeFetch(() => ({ ok: false }));
		const { fetch, urls } = fakeFetch((url) =>
			url.startsWith("https://fonts.googleapis.com/")
				? css("https://f/inter.ttf")
				: { ok: true, body: [5] },
		);
		const stale = Promise.reject(new Error("stale"));
		stale.catch(() => {});
		const cache = new Map<string, Promise<Uint8Array[]>>();
		const t = template([text("Inter")]);
		cache.set("g:google:Inter:400", stale);

		const [first, second] = await Promise.all([
			resolveTemplateFonts(t, { fetch: down.fetch, cache }),
			resolveTemplateFonts(t, { fetch, cache }),
		]);
		expect(first.missing).toEqual(["Inter"]);
		expect(second.guessed).toEqual(["Inter"]);
		expect(cache.size).toBe(1);

		const fetched = urls.length;
		const third = await resolveTemplateFonts(t, { fetch, cache });
		expect(third.fonts.get("Inter")).toBe(second.fonts.get("Inter"));
		expect(urls.length).toBe(fetched);
	});
});

describe("fontUsage", () => {
	const bold = (font: Record<string, unknown>) =>
		({
			variants: [
				{
					id: "bold",
					label: "Bold",
					overrides: [
						{ name: "front", elements: [{ id: "a", properties: { font } }] },
					],
				},
			],
		}) as unknown as Partial<Template>;

	test("collects weights from spans, variants and barcodes", () => {
		const t = template(
			[
				{ ...text("Inter", 300, [{ font: { weight: 600 } }]), id: "a" },
				text("Roboto", undefined, [{ font: { family: "Lora", weight: 500 } }]),
				{ type: "barcode", properties: { fontFamily: "Mono" } },
			],
			bold({ family: "Inter", weight: 800 }),
		);
		expect(Object.fromEntries(fontUsage(t))).toEqual({
			Inter: { weights: [300, 600, 800], italic: false },
			Roboto: { weights: [400], italic: false },
			Lora: { weights: [500], italic: false },
			Mono: { weights: [400], italic: false },
		});
	});

	test("includes a family only a variant uses", () => {
		const t = template(
			[{ ...text("Inter"), id: "a" }],
			bold({ family: "Playfair Display", weight: 700 }),
		);
		expect(fontUsage(t).get("Playfair Display")).toEqual({
			weights: [700],
			italic: false,
		});
	});

	test("gives a barcode without a font the default family", () => {
		const t = template([
			text("Inter", 600),
			{ type: "barcode", properties: {} },
		]);
		expect(fontUsage(t).get("Inter")).toEqual({
			weights: [400, 600],
			italic: false,
		});
	});

	test("reports italics, inherited by spans", () => {
		const t = template([
			{
				type: "text",
				properties: {
					font: { family: "Inter", style: "italic" },
					text: "hi",
					spans: [{ font: { family: "Lora" } }],
				},
			},
			text("Roboto", 700, [{ font: { style: "italic" } }]),
			text("Mono"),
		]);
		const usage = fontUsage(t);
		expect(usage.get("Inter")?.italic).toBe(true);
		expect(usage.get("Lora")?.italic).toBe(true);
		expect(usage.get("Roboto")).toEqual({ weights: [700], italic: true });
		expect(usage.get("Mono")?.italic).toBe(false);
	});
});
