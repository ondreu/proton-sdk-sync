import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { App } from 'obsidian';

import { VaultFolderModal, type VaultFolderOptions } from '../src/ui/vaultFolderModal';

const FOLDERS = ['Archive', 'Archive/2024', 'Daily', 'Old', 'Work'];
const FILES = [
    { path: 'Archive/a.md', size: 100 },
    { path: 'Archive/2024/b.md', size: 200 },
    { path: 'Daily/d.md', size: 10 },
];

function picker(overrides: Partial<VaultFolderOptions> = {}) {
    const calls: string[] = [];
    const saved: string[][] = [];
    const removed: string[][] = [];
    const modal = new VaultFolderModal({} as App, {
        folders: FOLDERS,
        files: FILES,
        patterns: ['**/*.pdf', 'Work/'],
        locked: [],
        canRemove: true,
        save: async (patterns) => {
            calls.push('save');
            saved.push(patterns);
        },
        removeLocalCopies: async (folders) => {
            calls.push('remove');
            removed.push(folders);
            return { removed: folders.length, kept: 0 };
        },
        ...overrides,
    });
    let closed = false;
    modal.close = () => {
        closed = true;
    };
    return { modal, calls, saved, removed, closed: () => closed };
}

describe('VaultFolderModal — saving the ticks', () => {
    it('writes unticked folders as lines and leaves hand-written patterns where they were', async () => {
        const { modal, saved, closed } = picker();
        modal['ticks'].toggle('Archive');
        await modal['apply']([]);
        assert.deepEqual(saved, [['**/*.pdf', 'Work/', 'Archive/']]);
        assert.equal(closed(), true);
    });

    it('removes the line of a folder that is ticked again', async () => {
        const { modal, saved } = picker();
        modal['ticks'].toggle('Work');
        await modal['apply']([]);
        assert.deepEqual(saved, [['**/*.pdf']]);
    });

    it('shows a folder left out by a pattern of the user’s own as locked, and never rewrites that pattern', async () => {
        const { modal, saved } = picker({ patterns: ['Old/**', 'Work/'], locked: ['Old'] });
        modal['ticks'].toggle('Old');
        modal['ticks'].toggle('Daily');
        await modal['apply']([]);
        assert.deepEqual(saved, [['Old/**', 'Work/', 'Daily/']]);
    });

    it('counts only folders that synced before as newly left out', () => {
        const { modal } = picker();
        modal['ticks'].toggle('Archive');
        assert.deepEqual(modal['newlyExcluded'](), ['Archive']);
        assert.equal(modal['changed'](), true);
    });

    it('reports no change when a tick is put back', () => {
        const { modal } = picker();
        modal['ticks'].toggle('Archive');
        modal['ticks'].toggle('Archive');
        assert.equal(modal['changed'](), false);
    });

    it('stays open and keeps the choice when saving fails', async () => {
        const { modal, closed, removed } = picker({
            save: async () => {
                throw new Error('disk full');
            },
        });
        modal['ticks'].toggle('Archive');
        await modal['apply'](['Archive']);
        assert.equal(closed(), false);
        assert.deepEqual(removed, [], 'nothing is removed when the list was not saved');
        assert.deepEqual(modal['ticks'].excludedFolders(), ['Archive', 'Work']);
    });
});

describe('VaultFolderModal — the copies on this device', () => {
    it('removes nothing unless that was chosen', async () => {
        const { modal, calls } = picker();
        modal['ticks'].toggle('Archive');
        await modal['apply']([]);
        assert.deepEqual(calls, ['save']);
    });

    it('removes local copies only after the folder is saved as left out', async () => {
        const { modal, calls, removed } = picker();
        modal['ticks'].toggle('Archive');
        await modal['apply'](['Archive']);
        assert.deepEqual(calls, ['save', 'remove']);
        assert.deepEqual(removed, [['Archive']]);
    });
});

describe('VaultFolderModal — inside Obsidian', () => {
    it('keeps nothing under a name Obsidian’s own dialog uses', () => {
        // Obsidian's Modal assigns these on the instance, `selection` when it
        // opens, so a field of the same name is silently replaced.
        const taken = ['app', 'scope', 'containerEl', 'modalEl', 'titleEl', 'contentEl', 'selection', 'shouldRestoreSelection', 'win', 'dimBackground'];
        const { modal } = picker();
        assert.deepEqual(Object.keys(modal).filter((key) => taken.includes(key) && key !== 'close'), []);
    });
});
