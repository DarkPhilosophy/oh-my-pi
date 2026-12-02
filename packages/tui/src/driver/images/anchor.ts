/**
 * Rows for images drawn by one escape sequence at their top-left cell
 * (SIXEL, iTerm2, kitty without ids).
 *
 * The sequence rides on the image's last row: by the time that row is
 * written, the rows above exist on screen (and any scrolling they caused
 * has happened), so the row saves the cursor, moves up to the image's first
 * row, draws, and restores the cursor. The other rows are reserved: empty
 * but not blank (a reset), so nothing treats them as trimmable padding.
 */

/** A reserved image row. */
export const RESERVED_ROW = "\x1b[0m";

/** Reserved pixels still being encoded; both SGR sequences are resets if written live. */
export const PENDING_SIXEL_ROW = `\x1b[00m${RESERVED_ROW}`;

/** `rows` rows drawing `sequence` from the first one. A single row is the bare sequence. */
export function anchoredRows(sequence: string, rows: number): string[] {
	const height = Math.max(1, rows);
	const out: string[] = Array.from({ length: height - 1 }, () => RESERVED_ROW);
	out.push(height === 1 ? sequence : `\x1b7\x1b[${height - 1}A${sequence}\x1b8`);
	return out;
}

/** `rows` reserved rows (an image whose pixels are not ready yet). */
export function reservedRows(rows: number, row = RESERVED_ROW): string[] {
	return Array.from({ length: Math.max(1, rows) }, () => row);
}

// Only the driver's anchored image envelopes (including their multiplexer wrapper).
const ANCHORED_IMAGE =
	/\x1b7\x1b\[(\d+)A(?=(?:\x1bP(?:tmux;\x1b)?)?(?:\x1b\]1337;File=|\x1b_Ga=T,)|\x1bP[\x30-\x3f]*q)[\s\S]*?\x1b8/;

/** An indivisible image whose anchor was clipped must not draw over preceding content. */
export function withoutClippedAnchor(row: string, index: number): string {
	if (!row.includes("\x1b7")) return row;
	return row.replace(ANCHORED_IMAGE, (sequence: string, lift: string) =>
		Number(lift) > index ? RESERVED_ROW : sequence,
	);
}

/** A history cut must put an anchored image entirely on one side of the seam. */
export function cutBelowAnchoredImage(rows: readonly string[], cut: number, stable: number): number {
	for (let end = cut; end < rows.length; end++) {
		const row = rows[end]!;
		const lift = row.includes("\x1b7") ? ANCHORED_IMAGE.exec(row)?.[1] : undefined;
		if (lift === undefined) continue;
		const start = end - Number(lift);
		if (start >= cut) break;
		return end < stable ? end + 1 : start;
	}
	return cut;
}
