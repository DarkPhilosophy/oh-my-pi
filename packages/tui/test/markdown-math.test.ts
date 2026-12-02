import { describe, expect, it } from "bun:test";
import { renderMarkdown } from "../src/text/markdown";
import { loadThemeSync } from "../src/theme";

const theme = loadThemeSync("dark");

const render = (source: string, width = 100): string[] => renderMarkdown(source, width, { theme });

/** Render markdown and return non-empty, ANSI-stripped, right-trimmed lines. */
function renderLines(md: string, width = 100): string[] {
	return render(md, width)
		.map(line => Bun.stripANSI(line).trimEnd())
		.filter(line => line !== "");
}

describe("Markdown math rendering", () => {
	it("converts inline $…$ math inside prose", () => {
		const [line] = renderLines("the area is $A = \\pi r^2$ exactly");
		expect(line).toBe("the area is A = π r² exactly");
	});

	it("converts subscripts/superscripts in inline math without markdown mangling", () => {
		// `x_i^2` survives because intraword `_` is not emphasis and `^` is plain.
		const [line] = renderLines("energy $x_i^2 + y_j^2$ done");
		expect(line).toBe("energy xᵢ² + yⱼ² done");
	});

	it("renders an own-line $$…$$ matrix block as a bracketed grid", () => {
		const lines = renderLines("$$\n\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}\n$$");
		// Two content rows around a centering gap row, in stretched brackets.
		expect(lines.length).toBe(3);
		expect(lines[0].startsWith("⎡")).toBe(true);
		expect(lines[lines.length - 1].endsWith("⎦")).toBe(true);
		expect(lines.join("").replace(/[\s⎡⎤⎢⎥⎣⎦]/g, "")).toBe("abcd");
	});

	it("stacks a \\[…\\] display quadratic formula with a drawn radical", () => {
		const lines = renderLines("\\[\nx = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\n\\]");
		const barRow = lines.findIndex(line => line.includes("x ="));
		expect(barRow).toBeGreaterThan(1);
		expect(lines[barRow]).toContain("───");
		expect(lines[barRow - 1]).toContain("-b ± ╲│ b² - 4ac");
		expect(lines[barRow - 2]).toContain("┌");
		expect(lines[barRow + 1]).toContain("2a");
	});

	it("stacks a single-line $$…$$ display fraction in a reply paragraph", () => {
		// Models commonly emit display math on one line; it must still stack.
		const lines = renderLines("Here:\n\n$$\\frac{a+b}{c}$$\n\nDone.");
		const barRow = lines.findIndex(line => line.includes("─"));
		expect(barRow).toBeGreaterThan(0);
		expect(lines[barRow - 1]).toContain("a+b");
		expect(lines[barRow + 1]).toContain("c");
	});

	it("keeps display math inside a list item multi-line", () => {
		const lines = renderLines("- result:\n\n  $$\n  \\begin{bmatrix} a \\\\ b \\end{bmatrix}\n  $$");
		// The matrix rows must land on distinct lines (not flattened to "[a b]").
		const openRow = lines.findIndex(line => line.includes("⎡ a"));
		const closeRow = lines.findIndex(line => line.includes("b ⎦"));
		expect(openRow).toBeGreaterThanOrEqual(0);
		expect(closeRow).toBeGreaterThan(openRow);
	});

	it("leaves math inside an inline code span literal", () => {
		const [line] = renderLines("use `$x^2$` literally and $y^2$ as math");
		expect(line).toBe("use $x^2$ literally and y² as math");
	});

	it("leaves math inside a fenced code block literal", () => {
		const lines = renderLines("```\n$a$ and $b$\n```");
		expect(lines.some(l => l.includes("$a$ and $b$"))).toBe(true);
	});

	it("does not convert currency-style dollars", () => {
		const [line] = renderLines("it costs $5 and $10 total");
		expect(line).toBe("it costs $5 and $10 total");
	});

	it("stops a math span only at an unescaped closing delimiter", () => {
		expect(renderLines(String.raw`prose \(x \\) y\) end`)).toEqual(["prose x  ) y end"]);
		expect(renderLines(String.raw`$$a \$$ + x^2$$`)).toEqual(["a $$ + x²"]);
	});

	it("keeps a display span inline when it shares a paragraph with prose", () => {
		expect(renderLines(String.raw`Here $$\frac{a+b}{c}$$, done.`)).toEqual(["Here (a+b)/c, done."]);
	});

	it("stacks a display $$…$$ fraction across multiple lines", () => {
		const lines = renderLines("$$\n\\frac{a+b}{c}\n$$");
		// numerator / bar / denominator
		const barRow = lines.findIndex(line => line.includes("─"));
		expect(barRow).toBeGreaterThan(0);
		expect(lines[barRow - 1]).toContain("a+b");
		expect(lines[barRow + 1]).toContain("c");
	});

	it("stacks fractions inside a bare \\begin{equation} block (mathEnvBlockExtension)", () => {
		const lines = renderLines("\\begin{equation}\nx = \\frac{a+b}{c}\n\\end{equation}");
		const barRow = lines.findIndex(line => line.includes("─"));
		expect(barRow).toBeGreaterThanOrEqual(0);
		expect(lines[barRow]).toContain("x =");
		expect(lines[barRow - 1]).toContain("a+b");
		expect(lines[barRow + 1]).toContain("c");
	});

	it("lays out bare right-braced cases as a grid", () => {
		const cases = renderLines(String.raw`\begin{drcases} a & x \\ b & y \end{drcases}`);
		expect(cases.map(line => line.at(-1))).toEqual(["⎫", "⎬", "⎭"]);
		expect(cases[0]).toContain("a");
		expect(cases[2]).toContain("b");
	});

	it("omits a column count without swallowing a row that omits it", () => {
		for (const source of [
			String.raw`\begin{alignedat}{2} x &= a \\ y &= b \end{alignedat}`,
			String.raw`\begin{gatheredat} x &= a \\ y &= b \end{gatheredat}`,
		]) {
			expect(renderLines(source)).toEqual(["x = a", "y = b"]);
		}
	});

	it("preserves ANSI styles through Markdown math wrappers", () => {
		// Foreground and font controls must survive the inline and display layouts.
		const markdown = String.raw`$\boxed{\textcolor{red}{x}}+y_{\textit{word}}+\textcolor{red}{\sqrt[n]{x}}$

$$\textbf{\frac{a}{b}}$$`;
		const rendered = render(markdown).join("\n");
		const red = Bun.color("#ff0000", "ansi-16m") ?? "";

		expect(rendered).toContain(`[${red}x\x1b[39m]`);
		expect(rendered).toContain(`y_(\x1b[3mword\x1b[23m)`);
		expect(rendered).toContain(`${red}ⁿ√x\x1b[39m`);
		expect(rendered).toContain("\x1b[1ma\x1b[22m");
		expect(rendered).toContain("\x1b[1mb\x1b[22m");
	});

	it("sized headings draw the same bytes for styled and plain inline math", () => {
		const sized = (source: string) => renderMarkdown(source, 100, { theme, textSizing: true }).join("\n");
		const plain = sized("# x");
		const styled = sized(String.raw`# $\textcolor{red}{x}$`);
		expect(plain).toContain("\x1b]66;");

		expect(styled).toBe(plain);
	});
});
