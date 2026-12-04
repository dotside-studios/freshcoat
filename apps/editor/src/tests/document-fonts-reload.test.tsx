import type { Template } from "@freshcoat-js/coatfile";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fontCache } from "~/render/font-cache";
import { useDocumentFonts } from "~/render/use-document-fonts";

const fontBytes = new Uint8Array([1, 2, 3]);
const NARROW =
	"https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap";
const FONT = "https://f/inter.woff2";

function template(weight: 700 | 800 | 900): Template {
	return {
		format_version: "1.6",
		id: "reopened",
		name: "Reopened",
		width: 600,
		height: 250,
		fonts: [{ kind: "google", family: "Inter", url: NARROW }],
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

let requests: string[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fontCache.clear();
	requests = [];
	fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		requests.push(url);
		if (url.startsWith("https://fonts.googleapis.com/css2"))
			return new Response("@font-face { src: url(https://f/inter.woff2); }", {
				status: 200,
			});
		if (url === FONT) return new Response(fontBytes, { status: 200 });
		return new Response("", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	fontCache.clear();
	cleanup();
});

const stylesheets = () =>
	requests.filter((url) => url.startsWith("https://fonts.googleapis.com/"));

describe("useDocumentFonts on a reopened narrow descriptor", () => {
	test("reloads fonts as 700 changes to 800 and 900", async () => {
		const { rerender, result } = renderHook(({ t }) => useDocumentFonts(t), {
			initialProps: { t: template(700) },
		});
		await vi.waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.missing).toEqual([]);
		expect(stylesheets().at(-1)).toBe(NARROW);
		const first = result.current.fonts;
		expect(first?.get("Inter")?.[0]).toEqual(fontBytes);

		rerender({ t: template(800) });
		await vi.waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.missing).toEqual([]);
		expect(stylesheets().at(-1)).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:wght@700;800&display=swap",
		);
		expect(result.current.fonts).not.toBe(first);
		const second = result.current.fonts;

		rerender({ t: template(900) });
		await vi.waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.missing).toEqual([]);
		expect(stylesheets().at(-1)).toBe(
			"https://fonts.googleapis.com/css2?family=Inter:wght@700;900&display=swap",
		);
		expect(result.current.fonts).not.toBe(second);
		expect(result.current.fonts?.get("Inter")?.[0]).toEqual(fontBytes);
	});
});
