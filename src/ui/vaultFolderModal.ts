import { type App, Modal, Notice, setIcon, Setting } from 'obsidian';

import {
    describeSkipped,
    excludedTotals,
    FolderSelection,
    folderTotals,
    formatBytes,
    matchFolders,
    splitExcludePatterns,
    withExcludedFolders,
    type FolderTotals,
} from '../sync/folderSelection';
import { basename, checkExcludePatterns } from '../sync/paths';

export type VaultFolderOptions = {
    /** Every folder in the vault, as vault paths. */
    folders: string[];
    /** Every file in the vault with its size, for the counts beside each folder. */
    files: { path: string; size: number }[];
    /** The exclusion list as it is now. */
    patterns: string[];
    /** Folders a hand-written pattern or a built-in rule already leaves out. */
    locked: string[];
    /** Whether local copies can be removed right now: the sync has to be running to do it safely. */
    canRemove: boolean;
    /** Store the new exclusion list. */
    save: (patterns: string[]) => Promise<void>;
    /** Remove this device's copies of these newly left-out folders; see `SyncEngine.removeLocalCopies`. */
    removeLocalCopies: (folders: string[]) => Promise<{ removed: number; kept: number }>;
};

/** Search results drawn at once; a vault with more matches is asked to narrow the search. */
const MAX_SEARCH_ROWS = 200;

/**
 * Choose which vault folders this device syncs, by ticking them in a tree.
 *
 * It edits the same exclusion list as the text box in settings: an unticked
 * folder is the line `Folder/`. Hand-written patterns are kept as they are,
 * and a folder one of them leaves out is shown locked.
 *
 * Leaving a folder out never deletes it anywhere else. When the folder has
 * files on this device, the user is asked whether to keep them here unsynced
 * or to remove this device's copies.
 */
export class VaultFolderModal extends Modal {
    // Not `selection`: Obsidian's Modal keeps the editor selection under that
    // name and overwrites it when the dialog opens.
    private readonly ticks: FolderSelection;
    private readonly ticksBefore: FolderSelection;
    private readonly totals: Map<string, FolderTotals>;
    private readonly expanded = new Set<string>();
    private readonly checkboxes = new Map<string, HTMLInputElement>();
    private query = '';
    private busy = false;
    private treeEl!: HTMLElement;
    private summaryEl!: HTMLElement;
    private saveButton: { setDisabled(disabled: boolean): unknown } | null = null;
    private resetButton: { setDisabled(disabled: boolean): unknown } | null = null;

    constructor(
        app: App,
        private readonly options: VaultFolderOptions,
    ) {
        super(app);
        const { folders } = splitExcludePatterns(options.patterns);
        this.ticks = new FolderSelection(options.folders, folders, options.locked);
        this.ticksBefore = new FolderSelection(options.folders, folders, options.locked);
        this.totals = folderTotals(options.files);
        // Open on what is already left out, so it does not have to be hunted for.
        for (const folder of [...this.ticks.excludedFolders(), ...options.locked]) {
            let parent = folder;
            while (parent.includes('/')) {
                parent = parent.slice(0, parent.lastIndexOf('/'));
                this.expanded.add(parent);
            }
        }
    }

    override onOpen(): void {
        this.modalEl.addClass('proton-sdk-sync-folders-modal');
        this.showPicker();
    }

    override onClose(): void {
        this.contentEl.empty();
    }

    // -- step one: the tree ------------------------------------------------

    private showPicker(): void {
        const { contentEl } = this;
        contentEl.empty();
        this.setTitle('Choose folders to sync');
        contentEl.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text:
                'Unticked folders are skipped on this device only. They stay on Proton Drive and on your other ' +
                'devices.',
        });

        const search = contentEl.createEl('input', {
            cls: 'proton-sdk-sync-folders-search',
            type: 'search',
            placeholder: 'Find a folder…',
            attr: { 'aria-label': 'Find a folder' },
        });
        search.value = this.query;
        search.addEventListener('input', () => {
            this.query = search.value;
            this.renderTree();
        });

        this.treeEl = contentEl.createDiv({ cls: 'proton-sdk-sync-folders-tree', attr: { role: 'group' } });
        this.summaryEl = contentEl.createEl('p', {
            cls: 'proton-sdk-sync-folders-summary',
            attr: { 'aria-live': 'polite' },
        });

        new Setting(contentEl)
            .addButton((button) => {
                this.resetButton = button;
                button.setButtonText('Sync everything').onClick(() => {
                    this.ticks.syncAll();
                    this.refresh();
                });
            })
            .addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
            .addButton((button) => {
                this.saveButton = button;
                button
                    .setButtonText('Save')
                    .setCta()
                    .onClick(() => this.onSave());
            });

        this.renderTree();
    }

    private renderTree(): void {
        this.treeEl.empty();
        this.checkboxes.clear();

        if (this.ticks.childrenOf('').length === 0) {
            this.treeEl.createEl('p', {
                cls: 'proton-sdk-sync-folders-empty',
                text: 'This vault has no folders yet. Everything in it syncs.',
            });
            this.refresh();
            return;
        }

        const searching = this.query.trim() !== '';
        const { matches, shown } = matchFolders(this.allFolders(), this.query);
        if (searching && matches.size === 0) {
            this.treeEl.createEl('p', {
                cls: 'proton-sdk-sync-folders-empty',
                text: `No folder matches “${this.query.trim()}”.`,
            });
            this.refresh();
            return;
        }

        let rows = 0;
        const draw = (parent: string, depth: number): void => {
            for (const folder of this.ticks.childrenOf(parent)) {
                if (searching && !shown.has(folder)) {
                    continue;
                }
                if (searching && rows >= MAX_SEARCH_ROWS) {
                    return;
                }
                rows++;
                const open = searching ? shown.has(folder) : this.expanded.has(folder);
                this.drawRow(folder, depth, open, searching, searching && matches.has(folder));
                if (open) {
                    draw(folder, depth + 1);
                }
            }
        };
        draw('', 0);
        if (searching && rows >= MAX_SEARCH_ROWS) {
            this.treeEl.createEl('p', {
                cls: 'proton-sdk-sync-folders-empty',
                text: `Showing the first ${MAX_SEARCH_ROWS} folders. Type more to narrow it down.`,
            });
        }
        this.refresh();
    }

    private allFolders(): string[] {
        const all: string[] = [];
        const walk = (parent: string): void => {
            for (const folder of this.ticks.childrenOf(parent)) {
                all.push(folder);
                walk(folder);
            }
        };
        walk('');
        return all;
    }

    private drawRow(folder: string, depth: number, open: boolean, searching: boolean, match: boolean): void {
        const name = basename(folder);
        const row = this.treeEl.createDiv({ cls: 'proton-sdk-sync-folders-row' });
        row.style.setProperty('--proton-sdk-sync-depth', String(depth));
        row.toggleClass('is-match', match);

        const hasChildren = this.ticks.childrenOf(folder).length > 0;
        if (hasChildren && !searching) {
            const toggle = row.createEl('button', {
                cls: 'proton-sdk-sync-folders-toggle clickable-icon',
                attr: {
                    type: 'button',
                    'aria-expanded': String(open),
                    'aria-label': `${open ? 'Collapse' : 'Expand'} ${name}`,
                },
            });
            setIcon(toggle, open ? 'chevron-down' : 'chevron-right');
            toggle.addEventListener('click', () => {
                if (this.expanded.has(folder)) {
                    this.expanded.delete(folder);
                } else {
                    this.expanded.add(folder);
                }
                this.renderTree();
                this.focusRow(folder, 'button');
            });
        } else {
            row.createSpan({ cls: 'proton-sdk-sync-folders-toggle' });
        }

        const locked = this.ticks.isLocked(folder);
        const label = row.createEl('label', { cls: 'proton-sdk-sync-folders-label' });
        const checkbox = label.createEl('input', { type: 'checkbox' });
        checkbox.dataset.folder = folder;
        checkbox.disabled = !this.ticks.canToggle(folder);
        checkbox.addEventListener('change', () => {
            this.ticks.toggle(folder);
            this.refresh();
        });
        this.checkboxes.set(folder, checkbox);
        label.createSpan({ cls: 'proton-sdk-sync-folders-name', text: name });

        const total = this.totals.get(folder);
        let detail: string;
        if (locked) {
            detail = 'Left out by a pattern';
        } else if (!this.ticks.canToggle(folder)) {
            detail = 'Name has * or ?: use a pattern';
        } else if (!this.options.folders.includes(folder)) {
            detail = 'Not on this device';
        } else if (total === undefined) {
            detail = 'Empty';
        } else {
            detail = `${total.files.toLocaleString('en-US')} file${total.files === 1 ? '' : 's'} · ${formatBytes(total.bytes)}`;
        }
        row.createSpan({ cls: 'proton-sdk-sync-folders-detail', text: detail });
    }

    private focusRow(folder: string, kind: 'button' | 'input'): void {
        for (const element of Array.from(this.treeEl.querySelectorAll<HTMLElement>(kind))) {
            const row = element.closest('.proton-sdk-sync-folders-row');
            if (row?.querySelector<HTMLInputElement>('input')?.dataset.folder === folder) {
                element.focus();
                return;
            }
        }
    }

    /** Bring every tick, the summary and the buttons in line with the selection. */
    private refresh(): void {
        for (const [folder, checkbox] of this.checkboxes) {
            const check = this.ticks.check(folder);
            checkbox.checked = check === 'on';
            checkbox.indeterminate = check === 'mixed';
            checkbox.setAttribute('aria-checked', check === 'mixed' ? 'mixed' : String(check === 'on'));
        }
        const excluded = this.ticks.excludedFolders();
        this.summaryEl.setText(describeSkipped(excludedTotals(excluded, this.totals)));
        this.saveButton?.setDisabled(this.busy || !this.changed());
        this.resetButton?.setDisabled(this.busy || excluded.length === 0);
    }

    private changed(): boolean {
        return this.ticks.excludedFolders().join('\n') !== this.ticksBefore.excludedFolders().join('\n');
    }

    /** Folders that synced when the dialog opened and are left out now. */
    private newlyExcluded(): string[] {
        return this.ticks.excludedFolders().filter((folder) => this.ticksBefore.check(folder) !== 'off');
    }

    private onSave(): void {
        if (this.busy || !this.changed()) {
            return;
        }
        const leaving = this.newlyExcluded();
        const local = excludedTotals(leaving, this.totals);
        if (local.files > 0 && this.options.canRemove) {
            this.showLocalCopies(leaving, local);
            return;
        }
        void this.apply([]);
    }

    // -- step two: what happens to the copies on this device -----------------

    private showLocalCopies(leaving: string[], local: FolderTotals): void {
        const { contentEl } = this;
        contentEl.empty();
        this.saveButton = null;
        this.resetButton = null;
        this.setTitle('Keep the copies on this device?');

        const files = `${local.files.toLocaleString('en-US')} file${local.files === 1 ? '' : 's'}`;
        const names = leaving.length <= 3 ? leaving.join(', ') : `${leaving.slice(0, 3).join(', ')} and ${leaving.length - 3} more`;
        contentEl.createEl('p', {
            text: `${names}: ${files}, ${formatBytes(local.bytes)} on this device. They will stop syncing here.`,
        });
        contentEl.createEl('p', {
            text: 'Either way, nothing is deleted on Proton Drive or on your other devices.',
        });
        contentEl.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text:
                'A file changed here that Drive does not have yet is kept. Removed files go where Obsidian puts ' +
                'deleted files; if that is this vault’s .trash folder, empty it to free the space.',
        });

        new Setting(contentEl)
            .addButton((button) => button.setButtonText('Back').onClick(() => this.showPicker()))
            .addButton((button) =>
                button
                    .setButtonText('Remove from this device')
                    .setDestructive()
                    .onClick(() => void this.apply(leaving)),
            )
            .addButton((button) =>
                button
                    .setButtonText('Keep on this device')
                    .setCta()
                    .onClick(() => void this.apply([])),
            );
    }

    private async apply(removeFrom: string[]): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        this.saveButton?.setDisabled(true);
        const excluded = this.ticks.excludedFolders();
        try {
            const patterns = withExcludedFolders(this.options.patterns, excluded);
            // Only the lines added here are checked: what the user typed is
            // theirs, and the text box has its own say about it.
            const problem = checkExcludePatterns(patterns.filter((line) => !this.options.patterns.includes(line)));
            if (problem !== undefined) {
                throw new Error(problem);
            }
            await this.options.save(patterns);
            let message = describeSkipped(excludedTotals(excluded, this.totals));
            if (removeFrom.length === 0 && excludedTotals(this.newlyExcluded(), this.totals).files > 0) {
                message += ' Files already on this device stay here, unsynced.';
            }
            if (removeFrom.length > 0) {
                const { removed, kept } = await this.options.removeLocalCopies(removeFrom);
                message =
                    `Removed ${removed.toLocaleString('en-US')} file${removed === 1 ? '' : 's'} from this device.` +
                    (kept > 0
                        ? ` Kept ${kept.toLocaleString('en-US')} that ${kept === 1 ? 'is' : 'are'} not on Drive as ${kept === 1 ? 'it is' : 'they are'} here.`
                        : '');
            }
            new Notice(message);
            this.close();
        } catch (error) {
            this.busy = false;
            new Notice(`Could not save the folders: ${error instanceof Error ? error.message : String(error)}`);
            this.saveButton?.setDisabled(false);
        }
    }
}
