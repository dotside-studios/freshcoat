import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Template } from "@freshcoat-js/coatfile";
import { decodePixels } from "@freshcoat-js/engine";
import { loadCanvasKit, testFontBytes } from "@freshcoat-js/test-utils";
import { type Sandbox, sandbox } from "./helpers";

const geist = testFontBytes("Geist-Regular.ttf");
const geistSha = createHash("sha256").update(geist).digest("hex");
const geistBase64 = Buffer.from(geist).toString("base64");

function packaged(fontSrc: string): Template {
	return {
		format_version: "1.6",
		id: "packaged-font",
		name: "Packaged font",
		width: 600,
		height: 250,
		fonts: [
			{
				kind: "local",
				family: "Geist",
				files: [{ weight: 400, src: fontSrc }],
			},
		],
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
							value: "Packaged Geist",
							font: { family: "Geist", size: 58 },
							color: "#111111",
						},
					},
				],
			},
		],
		assets: [
			{ sha256: geistSha, base64: geistBase64, contentType: "font/ttf" },
		],
	} as Template;
}

let box: Sandbox;
let ck: Awaited<ReturnType<typeof loadCanvasKit>>;

beforeAll(async () => {
	box = await sandbox();
	ck = await loadCanvasKit();
});

afterAll(() => box.cleanup());

async function pixels(name: string) {
	const decoded = decodePixels(
		ck,
		new Uint8Array(await readFile(box.path(name))),
	);
	if (!decoded) throw new Error(`${name} did not decode`);
	return decoded;
}

function ink(decoded: Awaited<ReturnType<typeof pixels>>): number {
	let count = 0;
	for (let i = 0; i < decoded.data.length; i += 4) {
		const [r, g, b] = [
			decoded.data[i],
			decoded.data[i + 1],
			decoded.data[i + 2],
		];
		if ((r as number) < 128 && (g as number) < 128 && (b as number) < 128)
			count++;
	}
	return count;
}

describe("a template's carried font asset", () => {
	test("packs and renders through the CLI from the bytes it carries", async () => {
		await box.write(
			"carried.json",
			JSON.stringify(packaged(`asset:${geistSha}`)),
		);
		const packed = await box.run(
			"pack",
			"carried.json",
			"--out",
			"carried.coat",
		);
		expect(packed.code).toBe(0);
		expect(packed.stderr).toBe("");

		const run = await box.run(
			"render",
			"carried.coat",
			"--frame",
			"front",
			"--out",
			"carried",
		);
		expect(run.code).toBe(0);
		expect(run.stderr).not.toContain("no font data");
		expect(run.stderr).not.toContain("Couldn't load font");

		const rendered = await pixels("carried/front.png");
		expect(ink(rendered)).toBeGreaterThan(0);

		// The same bytes as a data URI are the control: if the carried font is
		// really used, both renders rasterize identically.
		await box.write(
			"control.json",
			JSON.stringify(packaged(`data:font/ttf;base64,${geistBase64}`)),
		);
		const control = await box.run(
			"render",
			"control.json",
			"--frame",
			"front",
			"--out",
			"control",
		);
		expect(control.code).toBe(0);
		expect(control.stderr).toBe("");
		const expected = await pixels("control/front.png");
		expect(rendered.data).toEqual(expected.data);
	});

	test("still reports a carried asset the template does not have", async () => {
		const missing = packaged(`asset:${"0".repeat(64)}`);
		await box.write("missing-font.json", JSON.stringify(missing));
		const run = await box.run(
			"render",
			"missing-font.json",
			"--frame",
			"front",
			"--out",
			"missing-font",
		);
		expect(run.code).toBe(0);
		expect(run.stderr).toContain("no font data for Geist");
		expect(run.stderr).toContain("Couldn't load font: Geist");
	});
});
