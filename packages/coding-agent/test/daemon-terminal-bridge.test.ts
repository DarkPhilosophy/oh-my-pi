import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { ClientTerminalBridge, HostedTerminal } from "../src/session-daemon/terminal-bridge";

class FakeTerminal extends EventEmitter {
	readonly isTTY = true;
	isRaw = false;
	readonly writes: string[] = [];
	columns = 120;
	rows = 40;
	setRawMode(active: boolean): void {
		this.isRaw = active;
	}
	resume(): void {}
	pause(): void {}
	write(data: string): void {
		this.writes.push(data);
		let reply = "";
		if (data.includes("\x1b]11;?")) reply += "\x1b]11;rgb:ffff/ffff/ffff\x1b\\";
		for (const _query of data.matchAll(/\x1b\[c/g)) reply += "\x1b[?62c";
		if (data.includes("\x1b[6n")) reply += "\x1b[1;1R";
		if (reply) queueMicrotask(() => this.emit("data", Buffer.from(reply)));
	}
	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		this.emit("resize");
	}
}

describe("daemon terminal bridge", () => {
	test("probes, resizes and decodes input over the attached client's bytes, then restores raw mode", async () => {
		const physical = new FakeTerminal();
		const hosted = new HostedTerminal({
			columns: physical.columns,
			rows: physical.rows,
			rawInput: true,
			kittyProtocolActive: false,
			kittyEnableSequence: null,
		});
		const client = new ClientTerminalBridge(
			{
				onInput: data => hosted.input(data),
				onResize: size => hosted.resize(size),
				onDisconnect: () => {},
			},
			physical,
			physical,
		);
		const driver = createTerminalDriver(hosted.driverOptions);
		hosted.setOutput(data => client.output(data));
		client.start();
		try {
			await driver.start();
			expect(physical.isRaw).toBe(true);
			expect(driver.capabilities.dark).toBe(false);
			const keys: string[] = [];
			const focus: boolean[] = [];
			driver.onInput(event => {
				if (event.type === "key" && event.key.text) keys.push(event.key.text);
				if (event.type === "focus") focus.push(event.focused);
			});
			const bytes = Buffer.from("é");
			physical.emit("data", bytes.subarray(0, 1));
			physical.emit("data", bytes.subarray(1));
			physical.emit("data", Buffer.from("\x1b[O\x1b[I"));
			expect(keys).toEqual(["é"]);
			expect(focus).toEqual([false, true]);
			physical.resize(160, 50);
			expect([driver.columns, driver.rows]).toEqual([160, 50]);
		} finally {
			await driver.stop();
			hosted.setOutput(undefined);
			client.stop();
		}
		expect(physical.isRaw).toBe(false);
		expect(physical.writes.join("")).toContain("\x1b[?25h");
	});
	test("coalesces synchronous hosted output without losing pending bytes on detach", async () => {
		const hosted = new HostedTerminal({
			columns: 120,
			rows: 40,
			kittyProtocolActive: false,
			kittyEnableSequence: null,
		});
		const chunks: string[] = [];
		hosted.setOutput(data => chunks.push(data));

		hosted.write("a");
		hosted.write("b");
		hosted.write("c");
		expect(chunks).toEqual([]);
		await Promise.resolve();
		expect(chunks).toEqual(["abc"]);

		hosted.write("d");
		hosted.setOutput(undefined);
		expect(chunks).toEqual(["abc", "d"]);
		await Promise.resolve();
		expect(chunks).toEqual(["abc", "d"]);
	});
});
