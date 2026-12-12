import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    canPickFolder,
    describeSkipped,
    excludedTotals,
    FolderSelection,
    folderTotals,
    formatBytes,
    matchFolders,
    patternFolder,
    splitExcludePatterns,
    withExcludedFolders,
} from '../src/sync/folderSelection';
import { PathFilter } from '../src/sync/paths';

const FOLDERS = ['Archive', 'Archive/2023', 'Archive/2024', 'Archive/2024/Q1', 'Daily', 'Work', 'Work/Clients'];

describe('folder picker — reading the exclusion list', () => {
    it('reads a plain folder line as a folder', () => {
        assert.equal(patternFolder('Archive/'), 'Archive');
        assert.equal(patternFolder('  Work/Clients/  '), 'Work/Clients');
        assert.equal(patternFolder('notes (old)/'), 'notes (old)');
    });

    it('leaves every other pattern to the text box', () => {
        for (const pattern of ['Archive/**', '**/*.pdf', 'Private/*.tmp', '*.md', 'Arch*/', 'Archive', '/Archive/', './Archive/', 'A//', '/', '**', 'a\\b/', 'What?/']) {
            assert.equal(patternFolder(pattern), null, pattern);
        }
    });

    it('splits a list into folders and hand-written patterns, dropping blanks and repeats', () => {
        assert.deepEqual(splitExcludePatterns(['Archive/', '**/*.pdf', '', 'Archive/', 'Work/Clients/', 'Old/**']), {
            folders: ['Archive', 'Work/Clients'],
            advanced: ['**/*.pdf', 'Old/**'],
        });
    });

    it('refuses a folder name no line can mean exactly', () => {
        assert.equal(canPickFolder('Archive'), true);
        assert.equal(canPickFolder('Why?'), false);
        assert.equal(canPickFolder('Star*'), false);
        assert.equal(canPickFolder(' leading space'), false);
        assert.equal(canPickFolder(''), false);
    });
});

describe('folder picker — writing the exclusion list', () => {
    it('keeps hand-written patterns exactly, in place, and adds new folders at the end', () => {
        const before = ['**/*.pdf', 'Archive/', 'Private/*.tmp'];
        assert.deepEqual(withExcludedFolders(before, ['Archive', 'Work/Clients', 'Daily']), [
            '**/*.pdf',
            'Archive/',
            'Private/*.tmp',
            'Daily/',
            'Work/Clients/',
        ]);
    });

    it('removes the line of a folder that is ticked again, and only that line', () => {
        assert.deepEqual(withExcludedFolders(['Archive/', '**/*.pdf', 'Daily/'], ['Daily']), ['**/*.pdf', 'Daily/']);
    });

    it('never removes a folder the user left out with a pattern of their own', () => {
        assert.deepEqual(withExcludedFolders(['Archive/**', 'Old/*'], []), ['Archive/**', 'Old/*']);
    });

    it('changes nothing when nothing changed', () => {
        const before = ['Archive/', '**/*.pdf', 'Daily/**'];
        const { folders } = splitExcludePatterns(before);
        assert.deepEqual(withExcludedFolders(before, folders), before);
    });

    it('writes lines the sync filter reads as exactly those folders', () => {
        const selection = new FolderSelection(FOLDERS, []);
        selection.toggle('Archive/2024');
        selection.toggle('Work');
        const filter = new PathFilter(withExcludedFolders([], selection.excludedFolders()), true, '.obsidian');
        const out = (path: string) => filter.isExcludedWithAncestors(path);

        assert.equal(out('Archive/2024/Q1/report.md'), true);
        assert.equal(out('Archive/2024'), true);
        assert.equal(out('Work/Clients/acme.md'), true);
        assert.equal(out('Archive/2023/old.md'), false);
        assert.equal(out('Archive/2024b/x.md'), false, 'a folder that only starts the same is not caught');
        assert.equal(out('Workshop/x.md'), false);
        assert.equal(out('Daily/today.md'), false);
    });

    it('writes a folder with brackets and dots so that it matches itself only', () => {
        const filter = new PathFilter(withExcludedFolders([], ['notes (v1.2) [old]']), true, '.obsidian');
        assert.equal(filter.isExcludedWithAncestors('notes (v1.2) [old]/a.md'), true);
        assert.equal(filter.isExcludedWithAncestors('notes (v1x2) [old]/a.md'), false);
    });
});

describe('folder picker — ticks', () => {
    it('starts from the folder lines of the list', () => {
        const selection = new FolderSelection(FOLDERS, ['Archive/2024']);
        assert.equal(selection.check('Archive/2024'), 'off');
        assert.equal(selection.check('Archive/2024/Q1'), 'off', 'everything below goes with it');
        assert.equal(selection.check('Archive'), 'mixed');
        assert.equal(selection.check('Archive/2023'), 'on');
        assert.equal(selection.check('Daily'), 'on');
    });

    it('unticking a folder leaves it and everything below out, as one line', () => {
        const selection = new FolderSelection(FOLDERS, []);
        selection.toggle('Archive');
        assert.deepEqual(selection.excludedFolders(), ['Archive']);
        assert.equal(selection.check('Archive/2023'), 'off');
    });

    it('ticking a left-out folder syncs it whole again', () => {
        const selection = new FolderSelection(FOLDERS, ['Archive']);
        selection.toggle('Archive');
        assert.deepEqual(selection.excludedFolders(), []);
        assert.equal(selection.check('Archive/2024/Q1'), 'on');
    });

    it('ticking a partly synced folder syncs all of it', () => {
        const selection = new FolderSelection(FOLDERS, ['Archive/2023', 'Archive/2024/Q1']);
        assert.equal(selection.check('Archive'), 'mixed');
        selection.toggle('Archive');
        assert.equal(selection.check('Archive'), 'on');
        assert.deepEqual(selection.excludedFolders(), []);
    });

    it('ticking one folder inside a left-out folder keeps the rest of it out', () => {
        const selection = new FolderSelection(FOLDERS, ['Archive']);
        selection.toggle('Archive/2024/Q1');
        assert.equal(selection.check('Archive/2024/Q1'), 'on');
        assert.equal(selection.check('Archive/2023'), 'off');
        assert.equal(selection.check('Archive/2024'), 'on', 'its only subfolder is synced');
        assert.equal(selection.check('Archive'), 'mixed');
        assert.deepEqual(selection.excludedFolders(), ['Archive/2023']);
    });

    it('toggling twice returns to where it started', () => {
        for (const folder of FOLDERS) {
            const selection = new FolderSelection(FOLDERS, []);
            selection.toggle(folder);
            selection.toggle(folder);
            assert.deepEqual(selection.excludedFolders(), [], folder);
        }
    });

    it('never holds a folder inside one that is already left out', () => {
        const selection = new FolderSelection(FOLDERS, []);
        selection.toggle('Archive/2024');
        selection.set('Archive', false);
        selection.set('Archive/2023', false);
        assert.deepEqual(selection.excludedFolders(), ['Archive']);
    });

    it('shows a folder left out by a hand-written pattern as locked, and does not touch it', () => {
        const selection = new FolderSelection(FOLDERS, [], ['Work/Clients']);
        assert.equal(selection.isLocked('Work/Clients'), true);
        assert.equal(selection.check('Work/Clients'), 'off');
        assert.equal(selection.check('Work'), 'mixed');
        selection.toggle('Work/Clients');
        selection.toggle('Work');
        assert.deepEqual(selection.excludedFolders(), ['Work'], 'the parent can still be left out');
        selection.toggle('Work');
        assert.deepEqual(selection.excludedFolders(), []);
        assert.equal(selection.check('Work/Clients'), 'off', 'the pattern still applies');
    });

    it('shows a folder whose name cannot be written as a plain line as synced, and cannot untick it', () => {
        const selection = new FolderSelection(['Why?', 'Why?/Sub', 'Fine'], []);
        assert.equal(selection.canToggle('Why?'), false);
        assert.equal(selection.canToggle('Why?/Sub'), false);
        assert.equal(selection.canToggle('Fine'), true);
        assert.equal(selection.check('Why?'), 'on', 'it syncs: nothing leaves it out');
        selection.toggle('Why?');
        selection.set('Why?/Sub', false);
        assert.deepEqual(selection.excludedFolders(), []);
    });

    it('never writes a line for an unpickable folder when ticking beside it', () => {
        const selection = new FolderSelection(['Top', 'Top/Star*', 'Top/Keep', 'Top/Other'], ['Top']);
        selection.toggle('Top/Keep');
        assert.deepEqual(selection.excludedFolders(), ['Top/Other']);
    });

    it('shows a left-out folder that is not on this device, so it can be ticked again', () => {
        const selection = new FolderSelection(['Daily'], ['Photos/2019']);
        assert.deepEqual(selection.childrenOf(''), ['Daily', 'Photos']);
        assert.deepEqual(selection.childrenOf('Photos'), ['Photos/2019']);
        selection.toggle('Photos/2019');
        assert.deepEqual(selection.excludedFolders(), []);
    });

    it('lists folders by name, numbers in order, whatever their letter case', () => {
        const selection = new FolderSelection(['b', 'A', 'Note 10', 'Note 2', 'c'], []);
        assert.deepEqual(selection.childrenOf(''), ['A', 'b', 'c', 'Note 2', 'Note 10']);
    });

    it('syncs everything again in one step', () => {
        const selection = new FolderSelection(FOLDERS, ['Archive', 'Daily']);
        selection.syncAll();
        assert.deepEqual(selection.excludedFolders(), []);
    });
});

describe('folder picker — the preview', () => {
    const files = [
        { path: 'root.md', size: 10 },
        { path: 'Archive/a.md', size: 100 },
        { path: 'Archive/2024/b.pdf', size: 1000 },
        { path: 'Archive/2024/Q1/c.png', size: 10_000 },
        { path: 'Daily/d.md', size: 5 },
    ];
    const totals = folderTotals(files);

    it('adds up the files in each folder and below it', () => {
        assert.deepEqual(totals.get(''), { files: 5, bytes: 11_115 });
        assert.deepEqual(totals.get('Archive'), { files: 3, bytes: 11_100 });
        assert.deepEqual(totals.get('Archive/2024'), { files: 2, bytes: 11_000 });
        assert.deepEqual(totals.get('Archive/2024/Q1'), { files: 1, bytes: 10_000 });
        assert.equal(totals.get('Work'), undefined);
    });

    it('counts a folder inside another left-out folder once', () => {
        assert.deepEqual(excludedTotals(['Archive', 'Archive/2024', 'Daily'], totals), {
            folders: 2,
            files: 4,
            bytes: 11_105,
        });
    });

    it('says what the device will skip', () => {
        assert.equal(describeSkipped({ folders: 0, files: 0, bytes: 0 }), 'Every folder syncs on this device.');
        assert.equal(
            describeSkipped({ folders: 1, files: 1, bytes: 2048 }),
            'This device will skip 1 folder: about 1 file, 2 KB.',
        );
        assert.equal(
            describeSkipped({ folders: 3, files: 1412, bytes: 96 * 1024 * 1024 }),
            'This device will skip 3 folders: about 1,412 files, 96 MB.',
        );
        assert.equal(describeSkipped({ folders: 2, files: 0, bytes: 0 }), 'This device will skip 2 folders.');
    });

    it('writes sizes the way people read them', () => {
        assert.equal(formatBytes(0), '0 B');
        assert.equal(formatBytes(1023), '1023 B');
        assert.equal(formatBytes(1024), '1 KB');
        assert.equal(formatBytes(1536), '1.5 KB');
        assert.equal(formatBytes(150 * 1024 * 1024), '150 MB');
        assert.equal(formatBytes(1.4 * 1024 ** 3), '1.4 GB');
    });
});

describe('folder picker — search', () => {
    it('finds folders by any part of their path, with the folders above them', () => {
        const { matches, shown } = matchFolders(FOLDERS, 'q1');
        assert.deepEqual([...matches], ['Archive/2024/Q1']);
        assert.deepEqual([...shown].sort(), ['Archive', 'Archive/2024', 'Archive/2024/Q1']);
    });

    it('shows nothing special for an empty search', () => {
        assert.equal(matchFolders(FOLDERS, '   ').shown.size, 0);
    });
});
