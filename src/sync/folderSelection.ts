import { ancestorPaths, isWithin, parentPath } from './paths';

/**
 * The folder picker's model: which vault folders this device leaves out,
 * kept as the plain folder lines of the exclusion list.
 *
 * The picker is another way to edit `excludePatterns`, not a second setting:
 * unticking `Archive` writes the line `Archive/`, and a line the user typed
 * for a folder shows up unticked. Everything else in the list — `**\/*.pdf`,
 * `Private/*.tmp` — is a pattern the picker cannot draw as a tick, and it is
 * carried through untouched.
 */

/** A folder's tick: synced, left out, or synced with something below it left out. */
export type FolderCheck = 'on' | 'off' | 'mixed';

/** The exclusion line the picker writes for a folder. */
export function folderPattern(folder: string): string {
    return `${folder}/`;
}

/**
 * Whether a folder can be named by an exclusion line that means that folder
 * and nothing else. `*` and `?` in a name would be read as wildcards, and a
 * line is trimmed when it is read, so a path that starts with a space would
 * come back as another one.
 */
export function canPickFolder(folder: string): boolean {
    return folder !== '' && !/[*?\\\n\r]/.test(folder) && folder === folder.trim();
}

/**
 * The folder an exclusion line names, when the line is exactly a folder:
 * `Archive/`. Null for any other pattern, `Archive/**` included: it means the
 * same, but it is a spelling the user chose, and the picker only ever removes
 * a line it could have written itself.
 */
export function patternFolder(pattern: string): string | null {
    const trimmed = pattern.trim();
    if (!trimmed.endsWith('/')) {
        return null;
    }
    const folder = trimmed.slice(0, -1);
    if (folder.startsWith('/') || folder.startsWith('./') || folder.endsWith('/')) {
        return null;
    }
    return canPickFolder(folder) ? folder : null;
}

/** An exclusion list split into the folders the picker shows and the patterns it leaves alone. */
export function splitExcludePatterns(patterns: string[]): { folders: string[]; advanced: string[] } {
    const folders: string[] = [];
    const advanced: string[] = [];
    for (const pattern of patterns) {
        if (pattern.trim() === '') {
            continue;
        }
        const folder = patternFolder(pattern);
        if (folder === null) {
            advanced.push(pattern);
        } else if (!folders.includes(folder)) {
            folders.push(folder);
        }
    }
    return { folders, advanced };
}

/**
 * The exclusion list after the picker: every line that is not a plain folder
 * stays where it was, a folder line stays only while its folder is still
 * left out, and newly unticked folders are added at the end.
 */
export function withExcludedFolders(patterns: string[], excluded: Iterable<string>): string[] {
    const wanted = new Set(excluded);
    const written = new Set<string>();
    const next: string[] = [];
    for (const pattern of patterns) {
        if (pattern.trim() === '') {
            continue;
        }
        const folder = patternFolder(pattern);
        if (folder === null) {
            next.push(pattern);
        } else if (wanted.has(folder) && !written.has(folder)) {
            next.push(pattern);
            written.add(folder);
        }
    }
    for (const folder of [...wanted].sort((a, b) => a.localeCompare(b))) {
        if (!written.has(folder)) {
            next.push(folderPattern(folder));
        }
    }
    return next;
}

/**
 * The ticks of a folder tree.
 *
 * `folders` is every folder the tree shows. `locked` are folders something
 * other than a tick leaves out — a hand-written pattern, or a name no plain
 * line can express — which the picker shows but cannot change.
 */
export class FolderSelection {
    private readonly folders: Set<string>;
    private readonly children = new Map<string, string[]>();
    private readonly excluded: Set<string>;
    /** Left out by something other than a tick. */
    private readonly lockedFolders: Set<string>;
    /** Synced, with a name no plain line can mean exactly: a tick cannot leave these out. */
    private readonly unpickable = new Set<string>();

    constructor(folders: Iterable<string>, excluded: Iterable<string>, locked: Iterable<string> = []) {
        this.folders = new Set<string>();
        for (const folder of [...folders, ...excluded]) {
            if (folder === '') {
                continue;
            }
            // A folder is in the tree with every folder above it.
            for (const path of [...ancestorPaths(folder), folder]) {
                this.folders.add(path);
            }
        }
        for (const folder of this.folders) {
            const parent = parentPath(folder);
            const siblings = this.children.get(parent);
            if (siblings) {
                siblings.push(folder);
            } else {
                this.children.set(parent, [folder]);
            }
        }
        for (const list of this.children.values()) {
            list.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
        }
        this.lockedFolders = new Set([...locked].filter((folder) => this.folders.has(folder)));
        for (const folder of this.folders) {
            if (!canPickFolder(folder)) {
                this.unpickable.add(folder);
            }
        }
        this.excluded = new Set([...excluded].filter((folder) => folder !== '' && !this.isLocked(folder)));
    }

    /** Folders directly inside `folder`, by name; `''` is the vault itself. */
    childrenOf(folder: string): string[] {
        return this.children.get(folder) ?? [];
    }

    has(folder: string): boolean {
        return this.folders.has(folder);
    }

    /** Left out by something a tick cannot change, itself or through a folder above it. */
    isLocked(folder: string): boolean {
        return this.lockedFolders.has(folder) || ancestorPaths(folder).some((path) => this.lockedFolders.has(path));
    }

    /**
     * Whether the folder's own tick can be changed. A locked folder's cannot,
     * and neither can that of a folder whose name has `*` or `?` in it: it
     * syncs, or goes with a folder above it, and only a hand-written pattern
     * can leave it out on its own.
     */
    canToggle(folder: string): boolean {
        return this.folders.has(folder) && !this.isLocked(folder) && !this.unpickable.has(folder);
    }

    check(folder: string): FolderCheck {
        if (this.isLocked(folder) || this.isOff(folder)) {
            return 'off';
        }
        for (const other of [...this.excluded, ...this.lockedFolders]) {
            if (other !== folder && isWithin(other, folder)) {
                return 'mixed';
            }
        }
        return 'on';
    }

    private isOff(folder: string): boolean {
        return this.excluded.has(folder) || ancestorPaths(folder).some((path) => this.excluded.has(path));
    }

    /**
     * Tick or untick a folder, with everything below it.
     *
     * A synced folder is left out. A folder that is left out, or partly
     * synced, is synced whole. Ticking a folder inside one that is left out
     * keeps the rest of that folder out: its other subfolders are left out
     * one by one instead, and the files directly in it sync again.
     */
    toggle(folder: string): void {
        if (!this.canToggle(folder)) {
            return;
        }
        const check = this.check(folder);
        if (check === 'mixed') {
            // Partly synced because of ticks below it: sync all of it. Partly
            // synced only because of a locked folder, which no tick changes:
            // the one thing left to do is leave it out.
            const unticked = [...this.excluded].some((other) => isWithin(other, folder));
            this.set(folder, unticked);
            return;
        }
        this.set(folder, check === 'off');
    }

    set(folder: string, synced: boolean): void {
        if (!this.canToggle(folder)) {
            return;
        }
        for (const other of [...this.excluded]) {
            if (isWithin(other, folder)) {
                this.excluded.delete(other);
            }
        }
        if (!synced) {
            if (!this.isOff(folder)) {
                this.excluded.add(folder);
            }
            return;
        }
        const above = ancestorPaths(folder).find((path) => this.excluded.has(path));
        if (above === undefined) {
            return;
        }
        this.excluded.delete(above);
        for (const step of [...ancestorPaths(folder), folder]) {
            if (!isWithin(step, above) || step === above) {
                continue;
            }
            for (const sibling of this.childrenOf(parentPath(step))) {
                if (sibling !== step && this.canToggle(sibling)) {
                    this.excluded.add(sibling);
                }
            }
        }
    }

    /** Sync every folder a tick can reach. */
    syncAll(): void {
        this.excluded.clear();
    }

    /** The folders left out, each standing for everything below it. */
    excludedFolders(): string[] {
        return [...this.excluded].sort((a, b) => a.localeCompare(b));
    }
}

export type FolderTotals = { files: number; bytes: number };

/** How many files, and how many bytes, sit in each folder and below it. `''` is the whole vault. */
export function folderTotals(files: Iterable<{ path: string; size: number }>): Map<string, FolderTotals> {
    const totals = new Map<string, FolderTotals>();
    for (const file of files) {
        for (const folder of ['', ...ancestorPaths(file.path)]) {
            const total = totals.get(folder);
            if (total) {
                total.files++;
                total.bytes += file.size;
            } else {
                totals.set(folder, { files: 1, bytes: file.size });
            }
        }
    }
    return totals;
}

/** What a set of left-out folders adds up to. Folders inside one another are counted once. */
export function excludedTotals(excluded: string[], totals: Map<string, FolderTotals>): FolderTotals & { folders: number } {
    const roots = excluded.filter((folder) => !ancestorPaths(folder).some((path) => excluded.includes(path)));
    let files = 0;
    let bytes = 0;
    for (const folder of roots) {
        files += totals.get(folder)?.files ?? 0;
        bytes += totals.get(folder)?.bytes ?? 0;
    }
    return { folders: roots.length, files, bytes };
}

/** A size for people: `812 KB`, `96 MB`, `1.4 GB`. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The picker's summary line, and the setting's description. */
export function describeSkipped(summary: FolderTotals & { folders: number }): string {
    if (summary.folders === 0) {
        return 'Every folder syncs on this device.';
    }
    const folders = `${summary.folders} folder${summary.folders === 1 ? '' : 's'}`;
    if (summary.files === 0) {
        return `This device will skip ${folders}.`;
    }
    const files = `${summary.files.toLocaleString('en-US')} file${summary.files === 1 ? '' : 's'}`;
    return `This device will skip ${folders}: about ${files}, ${formatBytes(summary.bytes)}.`;
}

/**
 * The folders to show for a search: those whose path contains the query, and
 * the folders above them so each match sits where it belongs in the tree.
 */
export function matchFolders(folders: Iterable<string>, query: string): { matches: Set<string>; shown: Set<string> } {
    const needle = query.trim().toLowerCase();
    const matches = new Set<string>();
    const shown = new Set<string>();
    if (needle === '') {
        return { matches, shown };
    }
    for (const folder of folders) {
        if (folder.toLowerCase().includes(needle)) {
            matches.add(folder);
            shown.add(folder);
            for (const path of ancestorPaths(folder)) {
                shown.add(path);
            }
        }
    }
    return { matches, shown };
}
