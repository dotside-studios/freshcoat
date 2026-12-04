import { existsSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Renderer } from "@freshcoat-js/engine";
import { createRenderer } from "@freshcoat-js/engine";
import { loadCanvasKit, testFontBytes } from "@freshcoat-js/test-utils";
import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packWorkspace, WorkspaceReadError } from "./archive";
import { exportWorkspace, findPreset, REPORT_FILE_NAME } from "./export";
import { fileOutput, readWorkspaceFile } from "./node";
import { planExport } from "./plan";
import { preset, workspace } from "./test-fixtures";
import type { ExportPreset, Workspace } from "./types";

const fonts = new Map([["Inter", [testFontBytes("Geist-Regular.ttf")]]]);
const small: ExportPreset = { ...preset, scale: 0.25, minImageDpi: 0 };

let dir: string;
let renderer: Renderer;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "freshcoat-export-"));
	renderer = await createRenderer({ ck: await loadCanvasKit() });
});

afterAll(async () => {
	renderer.dispose();
	await rm(dir, { recursive: true, force: true });
});

describe("exportWorkspace with fileOutput", () => {
	it("discarding one output preserves another output's staged bytes", async () => {
		const out = join(dir, "isolated.pdf");
		await writeFile(out, "original");
		const first = fileOutput(out);
		const second = fileOutput(out);
		const file = (text: string) => ({
			name: "isolated.pdf",
			mediaType: "application/pdf",
			blob: new Blob([text]),
		});
		await first.save?.(file("first"));
		await second.save?.(file("second"));
		expect(first.temporary).not.toBe(second.temporary);
		await first.discard?.();
		expect(await readFile(out, "utf8")).toBe("original");
		expect(await readFile(second.temporary, "utf8")).toBe("second");
		await second.commit?.();
		expect(await readFile(out, "utf8")).toBe("second");
		expect(existsSync(first.temporary)).toBe(false);
		expect(existsSync(second.temporary)).toBe(false);
	});

	it("the last successful commit wins without sharing streamed staging", async () => {
		const out = join(dir, "concurrent.zip");
		const first = fileOutput(out);
		const second = fileOutput(out);
		const a = first.sink?.();
		const b = second.sink?.();
		if (!a || !b) throw new Error("missing sink");
		await a.add("first.txt", new TextEncoder().encode("first"));
		await b.add("second.txt", new TextEncoder().encode("second"));
		await a.finish();
		await b.finish();
		await second.commit?.();
		expect(unzipSync(await readFile(out))).toHaveProperty("second.txt");
		await first.commit?.();
		expect(unzipSync(await readFile(out))).toHaveProperty("first.txt");
	});

	it("an exclusive-open failure never removes a file it did not create", async () => {
		const output = fileOutput(join(dir, "collision.pdf"));
		await writeFile(output.temporary, "someone else's bytes");
		await expect(
			output.save?.({
				name: "collision.pdf",
				mediaType: "application/pdf",
				blob: new Blob(["new"]),
			}),
		).rejects.toThrow();
		await output.discard?.();
		expect(await readFile(output.temporary, "utf8")).toBe(
			"someone else's bytes",
		);
		await rm(output.temporary);
	});

	it("streams a zip to disk", async () => {
		const out = join(dir, "club.zip");
		const result = await exportWorkspace(workspace, small, {
			renderer,
			fonts,
			output: fileOutput(out),
		});
		expect(result.items.filter((i) => !i.ok)).toEqual([]);
		expect(result.sink).toMatchObject({ kind: "zip-file" });
		const zip = unzipSync(new Uint8Array(await readFile(out)));
		expect(Object.keys(zip).sort()).toEqual(
			[
				...planExport(workspace, small).map((i) => i.fileName),
				REPORT_FILE_NAME,
			].sort(),
		);
	});

	it("reports records rendered without a required field", async () => {
		const [entry] = workspace.templates;
		if (!entry?.binding) throw new Error("fixture has no binding");
		const { name: _, ...fields } = entry.binding.fields;
		const unbound: Workspace = {
			...workspace,
			templates: [{ ...entry, binding: { ...entry.binding, fields } }],
		};
		const one: ExportPreset = {
			...small,
			records: "selected",
			selected: ["r_00000001"],
		};
		const result = await exportWorkspace(unbound, one, { renderer, fonts });
		expect(result.items.map((i) => [i.ok, i.unfilled])).toEqual([
			[true, ["name"]],
			[true, ["name"]],
		]);
		const blob = result.file?.blob;
		if (!blob) throw new Error("no zip");
		const zip = unzipSync(new Uint8Array(await blob.arrayBuffer()));
		const report = new TextDecoder()
			.decode(zip[REPORT_FILE_NAME])
			.trim()
			.split("\r\n");
		expect(report[0]?.endsWith(",unfilled,warnings")).toBe(true);
		expect(report.slice(1).every((row) => row.endsWith(",name,"))).toBe(true);
	});

	it("writes a PDF to the same kind of path", async () => {
		const out = join(dir, "club.pdf");
		const pdf: ExportPreset = {
			...small,
			format: "pdf",
			records: "selected",
			selected: ["r_00000004"],
		};
		const result = await exportWorkspace(workspace, pdf, {
			renderer,
			fonts,
			output: fileOutput(out),
		});
		expect(result.items.map((i) => i.ok)).toEqual([true, true]);
		const head = new TextDecoder().decode((await readFile(out)).subarray(0, 5));
		expect(head).toBe("%PDF-");
	});

	it("writes record statuses back when the preset marks exports", async () => {
		const now = new Date("2026-10-01T09:00:00Z");
		const selected: ExportPreset = {
			...small,
			records: "selected",
			selected: ["r_00000001", "r_00000005"],
		};
		const result = await exportWorkspace(workspace, selected, {
			renderer,
			fonts,
			output: fileOutput(join(dir, "marked.zip")),
			now,
		});
		const records = result.workspace.datasets[0]?.records ?? [];
		expect(
			records
				.filter((r) => selected.selected?.includes(r.id))
				.map((r) => [r.status, r.exportedAt]),
		).toEqual([
			["exported", now.toISOString()],
			["exported", now.toISOString()],
		]);
		expect(workspace.datasets[0]?.records[0]?.status).toBe("pending");

		const unmarked = await exportWorkspace(
			workspace,
			{ ...selected, markExported: false },
			{ renderer, fonts, output: fileOutput(join(dir, "unmarked.zip")) },
		);
		expect(unmarked.workspace).toBe(workspace);
	});

	it("removes the partial zip when cancelled", async () => {
		const out = join(dir, "cancelled.zip");
		const controller = new AbortController();
		const result = await exportWorkspace(workspace, small, {
			renderer,
			fonts,
			output: fileOutput(out),
			signal: controller.signal,
			onProgress: (p) => {
				if (p.bytes) controller.abort();
			},
		});
		expect(controller.signal.aborted).toBe(true);
		expect(result.cancelled).toBe(true);
		expect(existsSync(out)).toBe(false);
	});

	it("keeps an existing zip when cancelled", async () => {
		const out = join(dir, "kept.zip");
		await writeFile(out, "old");
		const controller = new AbortController();
		const output = fileOutput(out);
		const result = await exportWorkspace(workspace, small, {
			renderer,
			fonts,
			output,
			signal: controller.signal,
			onProgress: (p) => {
				if (p.bytes) controller.abort();
			},
		});
		expect(result.cancelled).toBe(true);
		expect(await readFile(out, "utf8")).toBe("old");
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("settles an empty selection without replacing the existing file", async () => {
		const out = join(dir, "empty.zip");
		await writeFile(out, "old");
		const output = fileOutput(out);
		const empty: ExportPreset = {
			...small,
			records: "selected",
			selected: [],
		};
		const result = await exportWorkspace(workspace, empty, {
			renderer,
			fonts,
			output,
		});
		expect(result).toMatchObject({ items: [], cancelled: false });
		expect(await readFile(out, "utf8")).toBe("old");
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("settles an empty selection aborted before it starts", async () => {
		const out = join(dir, "empty-cancelled.zip");
		await writeFile(out, "old");
		const output = fileOutput(out);
		const controller = new AbortController();
		controller.abort();
		const result = await exportWorkspace(
			workspace,
			{ ...small, records: "selected", selected: [] },
			{ renderer, fonts, output, signal: controller.signal },
		);
		expect(result).toMatchObject({ items: [], cancelled: true });
		expect(await readFile(out, "utf8")).toBe("old");
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("settles an empty selection without a file in memory", async () => {
		const result = await exportWorkspace(
			workspace,
			{ ...small, records: "selected", selected: [] },
			{ renderer, fonts },
		);
		expect(result).toMatchObject({ items: [], cancelled: false });
		expect(result.file).toBeUndefined();
	});

	it("keeps an existing PDF when cancelled", async () => {
		const out = join(dir, "kept.pdf");
		await writeFile(out, "old");
		const controller = new AbortController();
		controller.abort();
		const output = fileOutput(out);
		const result = await exportWorkspace(
			workspace,
			{ ...small, format: "pdf" },
			{ renderer, fonts, output, signal: controller.signal },
		);
		expect(result.cancelled).toBe(true);
		expect(await readFile(out, "utf8")).toBe("old");
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("replaces an existing file once the export succeeds", async () => {
		const out = join(dir, "replaced.zip");
		await writeFile(out, "old");
		const output = fileOutput(out);
		await exportWorkspace(workspace, small, { renderer, fonts, output });
		expect(unzipSync(new Uint8Array(await readFile(out)))).toHaveProperty(
			REPORT_FILE_NAME,
		);
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("replaces the file a symlinked output points to and keeps the link", async () => {
		const real = join(dir, "real.zip");
		const link = join(dir, "link.zip");
		await writeFile(real, "old");
		await symlink(real, link);
		const output = fileOutput(link);
		expect(output.temporary.startsWith(`${await realpath(real)}.`)).toBe(true);
		await exportWorkspace(workspace, small, { renderer, fonts, output });
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await readlink(link)).toBe(real);
		expect(unzipSync(new Uint8Array(await readFile(real)))).toHaveProperty(
			REPORT_FILE_NAME,
		);
		expect(existsSync(output.temporary)).toBe(false);
	});

	it("writes the target of a dangling symlink and keeps the link", async () => {
		const link = join(dir, "dangling.zip");
		await symlink("dangling-target.zip", link);
		const real = join(dir, "dangling-target.zip");
		const output = fileOutput(link);
		expect(output.temporary.startsWith(`${real}.`)).toBe(true);
		await exportWorkspace(workspace, small, { renderer, fonts, output });
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await readlink(link)).toBe("dangling-target.zip");
		expect(unzipSync(new Uint8Array(await readFile(real)))).toHaveProperty(
			REPORT_FILE_NAME,
		);
	});

	it("follows a chain of links to a missing target", async () => {
		await mkdir(join(dir, "sub"), { recursive: true });
		const first = join(dir, "chain.zip");
		await symlink(join("sub", "middle.zip"), first);
		await symlink("end.zip", join(dir, "sub", "middle.zip"));
		const output = fileOutput(first);
		expect(output.temporary.startsWith(`${join(dir, "sub", "end.zip")}.`)).toBe(
			true,
		);
	});

	it("refuses a symlink loop", async () => {
		const a = join(dir, "loop-a.zip");
		const b = join(dir, "loop-b.zip");
		await symlink(b, a);
		await symlink(a, b);
		expect(() => fileOutput(a)).toThrow(`${a} is a symlink loop`);
		expect((await lstat(a)).isSymbolicLink()).toBe(true);
	});

	it("keeps the mode of the file it replaces", async () => {
		const out = join(dir, "mode.zip");
		await writeFile(out, "old");
		await chmod(out, 0o640);
		const output = fileOutput(out);
		await exportWorkspace(workspace, small, { renderer, fonts, output });
		expect((await stat(out)).mode & 0o777).toBe(0o640);
		expect(unzipSync(new Uint8Array(await readFile(out)))).toHaveProperty(
			REPORT_FILE_NAME,
		);
	});

	it("discards nothing it did not write", async () => {
		const out = join(dir, "untouched.pdf");
		await writeFile(out, "old");
		const output = fileOutput(out);
		await output.discard?.();
		expect(await readFile(out, "utf8")).toBe("old");
	});

	it("finds a preset by id", async () => {
		await expect(
			exportWorkspace(workspace, "p_missing", { renderer, fonts }),
		).rejects.toThrow(/no preset "p_missing"/);
	});

	it("finds a preset by a name no other preset has", async () => {
		const named: Workspace = {
			...workspace,
			presets: [
				{ ...small, id: "p_a", name: "Cards" },
				{ ...small, id: "p_b", name: "Twice" },
				{ ...small, id: "p_c", name: "Twice" },
			],
		};
		expect(findPreset(named, "Cards")?.id).toBe("p_a");
		expect(findPreset(named, "p_b")?.id).toBe("p_b");
		expect(findPreset(named, "Twice")).toBeUndefined();
	});
});

describe("readWorkspaceFile", () => {
	it("reads a workspace from a path", async () => {
		const file = join(dir, "club.coatworkspace");
		await writeFile(file, await (await packWorkspace(workspace)).bytes());
		const read = await readWorkspaceFile(file);
		expect(read.workspace.name).toBe(workspace.name);
		expect(read.workspace.datasets[0]?.assets).toHaveLength(1);
	});

	it("throws the unpack code for a file it cannot read", async () => {
		const file = join(dir, "not.coatworkspace");
		await writeFile(file, "not a zip");
		const err = await readWorkspaceFile(file).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(WorkspaceReadError);
		expect((err as WorkspaceReadError).code).toBe("not_a_zip");
	});
});
