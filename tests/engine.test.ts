import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { DriveEventType, type ProtonDriveClient } from '@protontech/drive-sdk';

import type { App, DataAdapter } from 'obsidian';

import { DEFAULT_SETTINGS, DEVICES_FOLDER, type PluginSettings } from '../src/settings';
import { DeviceRegistry } from '../src/sync/devices';
import { DriveIO } from '../src/sync/drive';
import {
    SyncEngine,
    type ConflictEvent,
    type EngineEnvironment,
    type PendingChange,
    type SyncSummary,
} from '../src/sync/engine';
import { monotonicNow } from '../src/sync/engine/clock';
import { SyncState } from '../src/sync/state';
import { sha1Hex } from '../src/util/hash';
import { Logger } from '../src/util/logger';
import { requestStats } from '../src/util/requestStats';
import { FakeDrive, MemoryVault, SYNC_ROOT, VOLUME_ROOT } from './support/fakes';

const SILENT = new Logger('error');
const PLUGIN_DIR = '.obsidian/plugins/proton-drive-sync';

const running: SyncEngine[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map((engine) => engine.stop()));
});

async function setup(
    options: {
        vault?: MemoryVault;
        drive?: FakeDrive;
        settings?: Partial<PluginSettings>;
        environment?: EngineEnvironment;
        start?: boolean;
        onSettingsAdopted?: (paths: string[]) => void;
        onDevicesChanged?: () => void;
        onChange?: (summary: SyncSummary) => void;
    } = {},
) {
    const vault = options.vault ?? new MemoryVault();
    const drive = options.drive ?? new FakeDrive();
    const state = new SyncState(vault.adapter(), `${PLUGIN_DIR}/sync-state.json`, SILENT);
    await state.load('me@proton.me', SYNC_ROOT);

    const conflicts: ConflictEvent[] = [];
    const adopted: string[] = [];
    const settings: PluginSettings = {
        ...DEFAULT_SETTINGS,
        uploadDebounceMs: 0,
        deviceName: 'laptop',
        ...options.settings,
    };
    const engine = new SyncEngine(
        vault.app(),
        state,
        settings,
        SILENT,
        {
            onChange: (summary) => options.onChange?.(summary),
            onConflict: (event) => conflicts.push(event),
            onSettingsAdopted: (paths) => {
                adopted.push(...paths);
                options.onSettingsAdopted?.(paths);
            },
            onDevicesChanged: () => options.onDevicesChanged?.(),
        },
        { configDir: '.obsidian', pluginDir: PLUGIN_DIR, pluginId: 'proton-drive-sync' },
        options.environment,
    );
    running.push(engine);
    if (options.start ?? true) {
        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
    }

    /** Wait for batched vault events to be delivered and processed. */
    const settled = async () => {
        for (let i = 0; i < 3; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            await (engine as unknown as { queue: Promise<void> }).queue;
        }
    };
    return { vault, drive, state, engine, conflicts, adopted, settled, settings };
}

/**
 * A vault that can be made awkward on purpose: a read held open, so a pass can
 * be caught mid-flight; a rename that fails once, as a file another program has
 * open makes them fail on Windows; and a count of the folders listed, which is
 * what a walk of the config folder costs.
 */
class ScriptedVault extends MemoryVault {
    /** Folders listed through the adapter, by path, in order. */
    readonly listed: string[] = [];
    /** A path whose rename fails once, with the error a locked file gives. */
    failRename: string | null = null;
    private held: { path: string; entered: () => void; wait: Promise<void> } | null = null;

    /** Hold the next read of `path` open, so a pass can be stopped while it is hashing that file. */
    holdRead(path: string): { entered: Promise<void>; release: () => void } {
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => (entered = resolve));
        const wait = new Promise<void>((resolve) => (release = resolve));
        this.held = { path, entered, wait };
        return { entered: started, release };
    }

    override adapter(): DataAdapter {
        const adapter = super.adapter();
        const readBinary = adapter.readBinary.bind(adapter);
        const list = adapter.list.bind(adapter);
        const rename = adapter.rename.bind(adapter);
        adapter.readBinary = async (path: string) => {
            const held = this.held;
            if (held !== null && held.path === path) {
                this.held = null;
                held.entered();
                await held.wait;
            }
            return readBinary(path);
        };
        adapter.list = async (folder: string) => {
            this.listed.push(folder);
            return list(folder);
        };
        adapter.rename = async (from: string, to: string) => {
            this.failRenameOnce(from);
            return rename(from, to);
        };
        return adapter;
    }

    override app(): App {
        const app = super.app();
        const rename = app.vault.rename.bind(app.vault);
        app.vault.rename = (async (file: { path: string }, to: string) => {
            this.failRenameOnce(file.path);
            return rename(file as never, to);
        }) as typeof app.vault.rename;
        return app;
    }

    private failRenameOnce(path: string): void {
        if (this.failRename !== null && this.failRename === path) {
            this.failRename = null;
            throw new Error('EBUSY: resource busy or locked');
        }
    }
}

/**
 * A vault with files this device refuses to read: the adapter reports the size
 * the file has grown to, and anything that tries to hash it is refused with
 * `FileTooLargeError`, exactly as the size limit makes it happen.
 */
class LimitVault extends MemoryVault {
    /** Paths whose size the adapter overstates, as a file that grew past the limit. */
    readonly tooLarge = new Set<string>();

    override rename(from: string, to: string): void {
        super.rename(from, to);
        if (this.tooLarge.delete(from)) {
            this.tooLarge.add(to);
        }
    }

    override adapter(): DataAdapter {
        const adapter = super.adapter();
        const stat = adapter.stat.bind(adapter);
        adapter.stat = async (path: string) => {
            const found = await stat(path);
            return found && this.tooLarge.has(path) ? { ...found, size: 300 * 1024 * 1024 } : found;
        };
        return adapter;
    }
}

/** Hold the next lookup of a node open, so a start can be stopped while it is still starting. */
function holdNodeLookup(client: ProtonDriveClient): { entered: Promise<void>; release: () => void } {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const wait = new Promise<void>((resolve) => (release = resolve));
    const getNode = (client as unknown as { getNode(uid: string): Promise<unknown> }).getNode.bind(client);
    let held = false;
    (client as unknown as { getNode(uid: string): Promise<unknown> }).getNode = async (uid: string) => {
        if (!held) {
            held = true;
            entered();
            await wait;
        }
        return getNode(uid);
    };
    return { entered: started, release };
}

describe('SyncEngine — renaming a new note', () => {
    it('renames the node on Drive when the note was already uploaded', async () => {
        const { vault, drive, engine, settled } = await setup();

        vault.write('Untitled.md', '');
        engine.onVaultChange('Untitled.md');
        await settled();
        const uploaded = drive.at('Untitled.md');
        assert.ok(uploaded, 'the new note reached Drive');

        vault.rename('Untitled.md', 'Idea.md');
        engine.onVaultRename('Untitled.md', 'Idea.md', false);
        await settled();

        assert.deepEqual(drive.notePaths(), ['Idea.md']);
        assert.equal(drive.at('Idea.md')?.uid, uploaded.uid, 'same node, so its history is kept');
        assert.deepEqual(vault.notePaths(), ['Idea.md']);

        // The original bug: the next full sync brought "Untitled" back.
        await engine.syncNow();
        assert.deepEqual(vault.notePaths(), ['Idea.md']);
        assert.deepEqual(drive.notePaths(), ['Idea.md']);
    });

    it('uploads under the new name when the rename beats the first upload', async () => {
        const { vault, drive, engine, settled } = await setup({ settings: { uploadDebounceMs: 50 } });

        vault.write('Untitled.md', '');
        engine.onVaultChange('Untitled.md');
        vault.rename('Untitled.md', 'Idea.md');
        engine.onVaultRename('Untitled.md', 'Idea.md', false);
        await new Promise((resolve) => setTimeout(resolve, 80));
        await settled();

        assert.deepEqual(drive.notePaths(), ['Idea.md']);
        assert.deepEqual(vault.notePaths(), ['Idea.md']);
    });

    it('moves a renamed folder as one node, keeping every file inside it', async () => {
        const vault = new MemoryVault();
        vault.write('Projects/a.md', 'a');
        vault.write('Projects/b.md', 'b');
        const { drive, engine, settled } = await setup({ vault });
        const folder = drive.at('Projects')!;
        const file = drive.at('Projects/a.md')!;

        vault.rename('Projects', 'Work');
        engine.onVaultRename('Projects', 'Work', true);
        engine.onVaultRename('Projects/a.md', 'Work/a.md', false);
        engine.onVaultRename('Projects/b.md', 'Work/b.md', false);
        await settled();

        assert.equal(drive.at('Work')?.uid, folder.uid);
        assert.equal(drive.at('Work/a.md')?.uid, file.uid);
        assert.equal(drive.at('Projects'), undefined);
        assert.deepEqual(drive.notePaths(), ['Work/a.md', 'Work/b.md']);

        await engine.syncNow();
        assert.deepEqual(vault.notePaths(), ['Work/a.md', 'Work/b.md']);
    });
});

describe('SyncEngine — files missing from Drive', () => {
    it('uploads a local file Drive has never seen, instead of deleting it', async () => {
        const vault = new MemoryVault();
        vault.write('Local only.md', 'mine');
        const { drive } = await setup({ vault });

        assert.equal(vault.read('Local only.md'), 'mine');
        assert.equal(drive.text('Local only.md'), 'mine');
    });

    it('keeps a synced file whose node moved out of the vault folder, and uploads it again', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'keep me');
        const { drive, engine } = await setup({ vault });
        const node = drive.at('note.md')!;

        node.parentUid = VOLUME_ROOT;
        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'keep me');
        assert.equal(drive.text('note.md'), 'keep me');
    });

    it('never deletes a local file because a lookup failed', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'keep me');
        const { drive, engine } = await setup({ vault });

        // Gone from the listing, and Drive cannot be asked where it went.
        drive.at('note.md')!.parentUid = VOLUME_ROOT;
        drive.failLookups = true;
        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'keep me');
    });

    it('still removes a file that was deleted on another device', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'old');
        const { drive, engine } = await setup({ vault });

        drive.at('note.md')!.trashed = true;
        await engine.syncNow();

        assert.equal(vault.read('note.md'), undefined);
    });

    it('keeps a local edit to a file deleted on another device, and reports it', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'old');
        const { drive, engine, conflicts } = await setup({ vault });

        drive.at('note.md')!.trashed = true;
        vault.write('note.md', 'edited offline');
        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'edited offline');
        assert.equal(drive.text('note.md'), 'edited offline');
        assert.deepEqual(
            conflicts.map((event) => [event.path, event.reason, event.outcome]),
            [['note.md', 'deleted-remotely-modified-locally', 'kept-local']],
        );
    });

    it('removes the local folder along with its files when the folder is trashed on Drive', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        vault.write('Old/b.md', 'b');
        const { drive, engine } = await setup({ vault });

        drive.at('Old')!.trashed = true;
        await engine.syncNow();

        assert.deepEqual(vault.notePaths(), []);
        assert.equal(vault.folders.has('Old'), false);
        assert.equal(drive.at('Old'), undefined, 'not recreated on Drive');
    });
});

describe('SyncEngine — renames made on another device', () => {
    it('renames the local file on a full sync, rather than deleting and downloading', async () => {
        const vault = new MemoryVault();
        vault.write('draft.md', 'text');
        const { drive, engine } = await setup({ vault });

        drive.at('draft.md')!.name = 'final.md';
        await engine.syncNow();

        assert.deepEqual(vault.notePaths(), ['final.md']);
        assert.equal(vault.read('final.md'), 'text');
        assert.deepEqual(drive.notePaths(), ['final.md']);
    });

    it('follows a rename on an incremental pass', async () => {
        const vault = new MemoryVault();
        vault.write('draft.md', 'text');
        const { drive, engine } = await setup({ vault });

        drive.at('draft.md')!.name = 'final.md';
        await engine.syncPath('draft.md');

        assert.deepEqual(vault.notePaths(), ['final.md']);
        assert.deepEqual(drive.notePaths(), ['final.md']);
    });

    it('keeps local edits to a file renamed elsewhere', async () => {
        const vault = new MemoryVault();
        vault.write('draft.md', 'text');
        const { drive, engine } = await setup({ vault });

        drive.at('draft.md')!.name = 'final.md';
        vault.write('draft.md', 'text, edited here');
        await engine.syncNow();

        assert.deepEqual(vault.notePaths(), ['final.md']);
        assert.equal(drive.text('final.md'), 'text, edited here');
    });
});

describe('SyncEngine — conflicts', () => {
    it('reports a conflict with where the other version went', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'base');
        const { drive, engine, conflicts } = await setup({ vault });

        vault.write('note.md', 'local edit');
        drive.put('note.md', 'remote edit');
        await engine.syncNow();

        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0]!.outcome, 'kept-both');
        assert.equal(vault.read('note.md'), 'local edit');
        assert.equal(vault.read(conflicts[0]!.copyPath!), 'remote edit');
        assert.equal(drive.text(conflicts[0]!.copyPath!), 'remote edit');
    });
});

describe('SyncEngine — attachments', () => {
    it('round-trips binary content byte for byte', async () => {
        const vault = new MemoryVault();
        const bytes = new Uint8Array(4096).map((_, i) => (i * 31) % 256);
        await vault.adapter().writeBinary('assets/photo.png', bytes.buffer);
        const { drive } = await setup({ vault });

        assert.deepEqual(drive.at('assets/photo.png')?.revision?.data, bytes);

        const other = new MemoryVault();
        await setup({ vault: other, drive });
        assert.deepEqual(other.files.get('assets/photo.png')?.data, bytes);
    });
});

describe('SyncEngine — the config folder', () => {
    it('syncs settings but never this plugin’s own folder', async () => {
        const vault = new MemoryVault();
        vault.write('.obsidian/app.json', '{"theme":"dark"}');
        vault.write(`${PLUGIN_DIR}/data.json`, '{"deviceName":"laptop"}');
        vault.write(`${PLUGIN_DIR}/session.json`, '{"secret":true}');
        vault.write(`${PLUGIN_DIR}/main.js`, 'code');
        vault.write('.obsidian/workspace.json', '{}');
        const { drive } = await setup({ vault });

        assert.deepEqual(drive.filePaths(), ['.obsidian/app.json']);
    });

    it('lets Drive’s settings win when a new device joins, without conflict copies', async () => {
        const drive = new FakeDrive();
        drive.put('.obsidian/app.json', '{"theme":"dark"}');
        const vault = new MemoryVault();
        vault.write('.obsidian/app.json', '{}');
        const { conflicts } = await setup({ vault, drive });

        assert.equal(vault.read('.obsidian/app.json'), '{"theme":"dark"}');
        assert.deepEqual(
            [...vault.files.keys()].filter((path) => path.includes('conflict')),
            [],
        );
        // Settled by rule, not a conflict the user needs telling about.
        assert.deepEqual(conflicts, []);
    });
});

describe('SyncEngine — two devices saving at once', () => {
    it('keeps an edit another device uploaded while this one was uploading', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'base');
        const { drive, engine, conflicts, settled } = await setup({ vault });

        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            drive.put('note.md', 'saved on the phone');
        };
        vault.write('note.md', 'saved on the laptop');
        engine.onVaultChange('note.md');
        await settled();

        assert.equal(drive.text('note.md'), 'saved on the laptop');
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0]!.outcome, 'kept-both');
        const copyPath = conflicts[0]!.copyPath!;
        assert.equal(vault.read(copyPath), 'saved on the phone');
        assert.equal(drive.text(copyPath), 'saved on the phone');
    });

    it('reports nothing for an ordinary upload', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'base');
        const { drive, engine, conflicts, settled } = await setup({ vault });

        vault.write('note.md', 'edited');
        engine.onVaultChange('note.md');
        await settled();

        assert.equal(drive.text('note.md'), 'edited');
        assert.deepEqual(conflicts, []);
        assert.deepEqual(vault.notePaths(), ['note.md']);
    });

    it('replaces an unfinished upload another device left under the same name', async () => {
        const { vault, drive, engine, conflicts, settled } = await setup();

        drive.leaveDraft('Idea.md');
        vault.write('Idea.md', 'from the laptop');
        engine.onVaultChange('Idea.md');
        await settled();

        assert.equal(drive.text('Idea.md'), 'from the laptop');
        assert.equal(drive.drafts.size, 0);
        assert.deepEqual(conflicts, []);
    });

    it('treats a name taken on Drive mid-upload as a conflict, keeping both', async () => {
        const { vault, drive, engine, conflicts, settled } = await setup();

        drive.duringNewFileUpload = () => {
            drive.duringNewFileUpload = null;
            drive.put('Idea.md', 'from the phone');
        };
        vault.write('Idea.md', 'from the laptop');
        engine.onVaultChange('Idea.md');
        await settled();

        assert.equal(conflicts[0]?.reason, 'both-created');
        assert.equal(vault.read('Idea.md'), 'from the laptop');
        assert.equal(vault.read(conflicts[0]!.copyPath!), 'from the phone');
        assert.equal(drive.notePaths().length, 2);
    });
});

describe('SyncEngine — folders', () => {
    it('removes a folder deleted locally from Drive, once its files are gone', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        const { drive, engine, settled } = await setup({ vault });

        vault.remove('Old');
        engine.onVaultChange('Old/a.md');
        engine.onVaultFolderDelete('Old');
        await settled();

        assert.equal(drive.at('Old'), undefined);
        await engine.syncNow();
        assert.equal(vault.folders.has('Old'), false, 'not brought back');
    });

    it('keeps a folder on Drive that holds files this device has not synced yet', async () => {
        const vault = new MemoryVault();
        vault.write('Shared/a.md', 'a');
        const { drive, engine, settled } = await setup({ vault });

        drive.put('Shared/from-phone.md', 'new');
        vault.remove('Shared');
        engine.onVaultChange('Shared/a.md');
        engine.onVaultFolderDelete('Shared');
        await settled();

        assert.equal(drive.text('Shared/from-phone.md'), 'new');
    });

    it('carries a folder deletion made while the plugin was not running', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        const { drive, engine } = await setup({ vault });
        await engine.stop();

        vault.remove('Old');
        const restarted = await setup({ vault, drive });
        await restarted.engine.syncNow();

        assert.equal(drive.at('Old'), undefined);
        assert.deepEqual(vault.notePaths(), []);
    });

    it('follows a folder renamed on another device', async () => {
        const vault = new MemoryVault();
        vault.write('Projects/a.md', 'a');
        const { drive, engine } = await setup({ vault });

        drive.at('Projects')!.name = 'Work';
        await engine.syncNow();

        assert.deepEqual(vault.notePaths(), ['Work/a.md']);
        assert.equal(vault.folders.has('Projects'), false);
        assert.deepEqual(drive.notePaths(), ['Work/a.md']);
    });
});

describe('SyncEngine — scope', () => {
    it('treats moving a note into an excluded folder as removing it from Drive', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'secret now');
        const { drive, engine, settled } = await setup({ vault, settings: { excludePatterns: ['Private/'] } });

        vault.rename('note.md', 'Private/note.md');
        engine.onVaultRename('note.md', 'Private/note.md', false);
        await settled();

        assert.deepEqual(drive.notePaths(), []);
        assert.equal(vault.read('Private/note.md'), 'secret now');
    });

    it('skips files over the size limit', async () => {
        const vault = new MemoryVault();
        vault.write('big.bin', 'x'.repeat(2 * 1024 * 1024));
        vault.write('small.md', 'ok');
        const { drive } = await setup({ vault, settings: { maxFileSizeMb: 1 } });

        assert.deepEqual(drive.notePaths(), ['small.md']);
    });

    it('picks up config changes on the next Drive check', async () => {
        const vault = new MemoryVault();
        vault.write('.obsidian/app.json', '{}');
        const { drive, engine, settled } = await setup({ vault });

        vault.write('.obsidian/app.json', '{"theme":"dark"}');
        engine.pollNow();
        await settled();

        assert.equal(drive.text('.obsidian/app.json'), '{"theme":"dark"}');
    });
});

describe('SyncEngine — manual conflict policy', () => {
    it('touches nothing, records the conflict and reports it as waiting', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'base');
        const { drive, engine, state, conflicts } = await setup({ vault, settings: { conflictPolicy: 'manual' } });

        vault.write('note.md', 'local');
        drive.put('note.md', 'remote');
        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'local');
        assert.equal(drive.text('note.md'), 'remote');
        assert.equal(state.isConflicted('note.md'), true);
        assert.equal(conflicts[0]?.outcome, 'deferred');
    });
});

describe('SyncEngine — incremental passes', () => {
    it('removes a file deleted elsewhere, and only when Drive confirms it', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { drive, engine } = await setup({ vault });

        drive.at('note.md')!.trashed = true;
        drive.failLookups = true;
        await engine.syncPath('note.md');
        assert.equal(vault.read('note.md'), 'text', 'kept while Drive cannot be asked');

        drive.failLookups = false;
        await engine.syncPath('note.md');
        assert.equal(vault.read('note.md'), undefined);
    });
});

describe('SyncEngine — the Drive event feed', () => {
    /** Count full syncs from here on. */
    function countFullSyncs(engine: SyncEngine): { count: number } {
        const counter = { count: 0 };
        const target = engine as unknown as { fullSync: () => Promise<void> };
        const original = target.fullSync.bind(engine);
        target.fullSync = async () => {
            counter.count++;
            await original();
        };
        return counter;
    }

    it('does not walk the whole tree again just because the feed fast-forwarded', async () => {
        // No startup sync, so the first poll has no cursor and is answered
        // with a fast-forward, as it is after an upgrade.
        const { engine, settled } = await setup({ settings: { syncOnStartup: false } });
        const fullSyncs = countFullSyncs(engine);

        engine.pollNow();
        await settled();
        engine.pollNow();
        await settled();

        assert.equal(fullSyncs.count, 0);
    });

    it('counts a check that finds nothing new as a sync, but not one that fails', async () => {
        const { drive, engine, settled } = await setup();
        await settled();
        const before = engine.getSummary().lastSyncedAt!;

        await new Promise((resolve) => setTimeout(resolve, 5));
        engine.pollNow();
        await settled();
        const checked = engine.getSummary().lastSyncedAt!;
        assert.ok(checked > before, 'a quiet vault still reads as recently synced');

        // The feed fails as it hands over a change made on another device.
        await new Promise((resolve) => setTimeout(resolve, 5));
        drive.emit(drive.put('elsewhere.md', 'from another device'));
        drive.failEventsAfter = 0;
        engine.pollNow();
        await settled();
        assert.equal(engine.getSummary().status, 'offline');
        assert.equal(engine.getSummary().lastSyncedAt, checked);
    });

    it('brings in a file created on another device inside a new folder', async () => {
        const { vault, drive, engine, settled } = await setup();

        drive.put('Trips/Rome.md', 'ciao');
        const folder = drive.at('Trips')!;
        drive.emit(folder, DriveEventType.NodeCreated);
        drive.emit(drive.at('Trips/Rome.md')!, DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(vault.read('Trips/Rome.md'), 'ciao');

        // Recorded, so a rename of that folder on Drive is followed too.
        folder.name = 'Travel';
        drive.emit(folder);
        engine.pollNow();
        await settled();
        assert.deepEqual(vault.notePaths(), ['Travel/Rome.md']);
    });

    it('ignores activity elsewhere in Drive without looking anything up', async () => {
        const { drive, engine, settled } = await setup();
        const elsewhere = { uid: 'photo-1', parentUid: 'photos-folder' } as Parameters<FakeDrive['emit']>[0];
        for (let i = 0; i < 20; i++) {
            drive.emit(elsewhere, DriveEventType.NodeCreated);
        }
        const before = drive.lookups;

        engine.pollNow();
        await settled();

        assert.equal(drive.lookups, before);
    });

    it('handles the events it read before the feed failed, and resumes after them', async () => {
        const { vault, drive, engine, settled } = await setup();
        drive.emit(drive.put('one.md', '1'), DriveEventType.NodeCreated);
        drive.emit(drive.put('two.md', '2'), DriveEventType.NodeCreated);
        drive.failEventsAfter = 1;

        engine.pollNow();
        await settled();
        assert.equal(vault.read('one.md'), '1');

        engine.pollNow();
        await settled();
        assert.equal(vault.read('two.md'), '2');
    });

    it('retries a change it could not look up, on the next poll', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'old');
        const { drive, engine, settled } = await setup({ vault });

        const node = drive.put('note.md', 'new');
        drive.emit(node);
        drive.failLookups = true;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('note.md'), 'old');

        drive.failLookups = false;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('note.md'), 'new');
    });

    it('re-uploads a folder moved out of the synced one, instead of writing into it', async () => {
        const vault = new MemoryVault();
        vault.write('Projects/a.md', 'a');
        const { drive, engine, settled } = await setup({ vault });
        const archived = drive.at('Projects')!;

        archived.parentUid = VOLUME_ROOT;
        drive.emit(archived);
        engine.pollNow();
        await settled();

        const fresh = drive.at('Projects');
        assert.ok(fresh && fresh.uid !== archived.uid, 'a new folder in the vault folder');
        assert.equal(drive.text('Projects/a.md'), 'a');

        vault.write('Projects/a.md', 'edited');
        engine.onVaultChange('Projects/a.md');
        await settled();
        assert.equal(drive.text('Projects/a.md'), 'edited');
        const archivedFile = [...drive.nodes.values()].find((node) => node.parentUid === archived.uid);
        assert.equal(archivedFile?.revision && new TextDecoder().decode(archivedFile.revision.data), 'a');
    });
});

describe('SyncEngine — review fixes', () => {
    it('resolves one conflict as chosen, leaving the others waiting', async () => {
        const vault = new MemoryVault();
        vault.write('a.md', 'base a');
        vault.write('b.md', 'base b');
        const { drive, engine, state } = await setup({
            vault,
            settings: { conflictPolicy: 'manual', keepConflictCopies: false },
        });
        vault.write('a.md', 'local a');
        vault.write('b.md', 'local b');
        drive.put('a.md', 'remote a');
        drive.put('b.md', 'remote b');
        await engine.syncNow();

        await engine.resolveConflict('a.md', 'prefer-remote');
        await engine.syncNow();

        assert.equal(vault.read('a.md'), 'remote a');
        assert.equal(vault.read('b.md'), 'local b', 'untouched');
        assert.equal(state.isConflicted('b.md'), true);
    });

    it('pairs up a file created with the same bytes on two devices at once', async () => {
        const { vault, drive, engine, conflicts, settled } = await setup();
        drive.duringNewFileUpload = () => {
            drive.duringNewFileUpload = null;
            drive.put('Same.md', 'identical');
        };
        vault.write('Same.md', 'identical');
        engine.onVaultChange('Same.md');
        await settled();

        assert.deepEqual(conflicts, []);
        assert.deepEqual(drive.notePaths(), ['Same.md']);
    });

    it('waits for a deleted folder’s files before removing it from Drive', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        const { drive, engine, settled } = await setup({ vault });

        vault.remove('Old');
        engine.onVaultFolderDelete('Old');
        await settled();
        assert.ok(drive.at('Old'), 'kept while its file is still recorded');

        engine.onVaultChange('Old/a.md');
        engine.onVaultFolderDelete('Old');
        await settled();
        assert.equal(drive.at('Old'), undefined);
    });

    it('applies a new debounce without a restart', async () => {
        const { vault, drive, engine, settled } = await setup();
        engine.updateSettings({ ...DEFAULT_SETTINGS, uploadDebounceMs: 60_000, deviceName: 'laptop' });

        vault.write('late.md', 'x');
        engine.onVaultChange('late.md');
        await settled();
        assert.equal(drive.text('late.md'), undefined, 'still waiting out the new debounce');
    });
});

describe('SyncEngine — pausing', () => {
    it('ignores changes while paused and catches up on resume', async () => {
        const { vault, drive, engine, settled } = await setup();
        engine.pause();
        assert.equal(engine.getSummary().status, 'paused');

        vault.write('Paused.md', 'written while paused');
        engine.onVaultChange('Paused.md');
        drive.put('Remote.md', 'from another device');
        await settled();
        assert.equal(drive.text('Paused.md'), undefined);
        assert.equal(vault.read('Remote.md'), undefined);

        await engine.resume();
        await settled();
        assert.equal(drive.text('Paused.md'), 'written while paused');
        assert.equal(vault.read('Remote.md'), 'from another device');
        assert.equal(engine.getSummary().status, 'idle');
    });

    it('stays paused across a restart, doing nothing until resumed', async () => {
        const drive = new FakeDrive();
        drive.put('Remote.md', 'waiting');
        const { vault, engine, settled } = await setup({ drive, settings: { paused: true } });
        await settled();
        assert.equal(vault.read('Remote.md'), undefined);
        assert.equal(engine.getSummary().status, 'paused');

        await engine.resume();
        await settled();
        assert.equal(vault.read('Remote.md'), 'waiting');
    });
});

describe('SyncEngine — Wi-Fi only', () => {
    it('holds the sync on mobile data and runs it once back on Wi-Fi', async () => {
        let metered = true;
        const drive = new FakeDrive();
        drive.put('Remote.md', 'hello');
        const { vault, engine, settled } = await setup({
            drive,
            settings: { wifiOnly: true },
            environment: { isMobile: true, isMetered: () => metered },
        });
        await settled();
        assert.equal(vault.read('Remote.md'), undefined);
        assert.equal(engine.getSummary().status, 'waiting-for-wifi');

        metered = false;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('Remote.md'), 'hello');
    });

    it('has no effect on desktop', async () => {
        const drive = new FakeDrive();
        drive.put('Remote.md', 'hello');
        const { vault, settled } = await setup({
            drive,
            settings: { wifiOnly: true },
            environment: { isMobile: false, isMetered: () => true },
        });
        await settled();
        assert.equal(vault.read('Remote.md'), 'hello');
    });
});

describe('SyncEngine — size limits', () => {
    const big = 'x'.repeat(2 * 1024 * 1024);

    it('leaves files over the limit on Drive instead of downloading them', async () => {
        const drive = new FakeDrive();
        drive.put('big.bin', big);
        drive.put('small.md', 'small');
        const { vault, settled } = await setup({ drive, settings: { maxFileSizeMb: 1 } });
        await settled();
        assert.equal(vault.read('big.bin'), undefined);
        assert.equal(vault.read('small.md'), 'small');
    });

    it('applies the mobile limit on mobile only', async () => {
        for (const isMobile of [false, true]) {
            const drive = new FakeDrive();
            drive.put('big.bin', big);
            const { vault, settled } = await setup({
                drive,
                settings: { mobileMaxFileSizeMb: 1 },
                environment: { isMobile, isMetered: () => false },
            });
            await settled();
            assert.equal(vault.read('big.bin') !== undefined, !isMobile, `isMobile: ${isMobile}`);
        }
    });
});

describe('SyncEngine — ordering and scope', () => {
    it('uploads notes before attachments', async () => {
        const vault = new MemoryVault();
        vault.write('a-picture.png', 'not really a picture');
        vault.write('z-note.md', 'a note');
        const { drive, settled } = await setup({ vault, settings: { transferConcurrency: 1 } });
        await settled();
        assert.deepEqual(drive.uploadLog, ['z-note.md', 'a-picture.png']);
    });

    it('syncs newly included files when the exclusions change on the same settings object', async () => {
        const vault = new MemoryVault();
        vault.write('Private/secret.md', 'now shared');
        const { drive, engine, settings, settled } = await setup({ vault, settings: { excludePatterns: ['Private/'] } });
        await settled();
        assert.equal(drive.text('Private/secret.md'), undefined);

        settings.excludePatterns = [];
        engine.updateSettings(settings);
        await settled();
        assert.equal(drive.text('Private/secret.md'), 'now shared');
    });
});

describe('SyncEngine — first-sync plan', () => {
    it('predicts the first sync without changing either side', async () => {
        const vault = new MemoryVault();
        const drive = new FakeDrive();
        vault.write('local.md', 'only here');
        drive.put('remote.md', 'only there');
        vault.write('same.md', 'identical');
        drive.put('same.md', 'identical');
        vault.write('both.md', 'this version');
        drive.put('both.md', 'that version');

        const { engine } = await setup({ vault, drive, start: false });
        const plan = await engine.plan(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);

        assert.equal(plan.localFiles, 3);
        assert.equal(plan.remoteFiles, 3);
        assert.deepEqual(plan.uploads, ['local.md']);
        assert.deepEqual(plan.downloads, ['remote.md']);
        assert.deepEqual(plan.conflicts, ['both.md']);
        assert.equal(plan.unchanged, 1);
        assert.deepEqual(plan.removals, []);

        assert.equal(vault.read('remote.md'), undefined);
        assert.equal(drive.text('local.md'), undefined);
    });

    it('holds a file over the device limit rather than dropping it from the preview', async () => {
        const vault = new LimitVault();
        vault.write('big.bin', 'bytes');
        vault.tooLarge.add('big.bin');
        const drive = new FakeDrive();
        const { engine } = await setup({ vault, drive, settings: { maxFileSizeMb: 100 }, start: false });

        const plan = await engine.plan(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);

        assert.deepEqual(plan.held, ['big.bin'], 'said to be held, not left out as if it were gone');
        assert.deepEqual(plan.uploads, []);
    });
});

describe('SyncEngine — a new vault joining an existing one', () => {
    /** What Obsidian creates in a brand-new vault once this plugin is installed. */
    function newVault(): MemoryVault {
        const vault = new MemoryVault();
        vault.write('.obsidian/app.json', '{}');
        vault.write('.obsidian/appearance.json', '{}');
        vault.write('.obsidian/community-plugins.json', '["proton-drive-sync"]');
        vault.write(`${PLUGIN_DIR}/main.js`, 'plugin v0.3.0');
        return vault;
    }

    function syncedDrive(): FakeDrive {
        const drive = new FakeDrive();
        drive.put('.obsidian/app.json', '{"vimMode":true}');
        drive.put('.obsidian/appearance.json', '{"theme":"obsidian"}');
        drive.put('.obsidian/community-plugins.json', '["proton-drive-sync","dataview"]');
        drive.put(`${PLUGIN_DIR}/main.js`, 'plugin v0.2.1');
        drive.put('Note.md', 'hello');
        return drive;
    }

    it('takes the settings from Drive without reporting conflicts, and asks for a reload', async () => {
        const { vault, conflicts, adopted, settled } = await setup({ vault: newVault(), drive: syncedDrive() });
        await settled();

        assert.equal(vault.read('.obsidian/app.json'), '{"vimMode":true}');
        assert.equal(vault.read('Note.md'), 'hello');
        assert.deepEqual(conflicts, []);
        assert.deepEqual(adopted, [
            '.obsidian/app.json',
            '.obsidian/appearance.json',
            '.obsidian/community-plugins.json',
        ]);
    });

    it('settles the settings and asks for the reload before any note arrives', async () => {
        const vault = newVault();
        const drive = syncedDrive();
        drive.put('Later.md', 'another note');
        let notesWhenAsked: string[] | null = null;
        let savedStateWhenAsked = '';
        const { settled } = await setup({
            vault,
            drive,
            onSettingsAdopted: () => {
                notesWhenAsked = vault.notePaths();
                savedStateWhenAsked = vault.read(`${PLUGIN_DIR}/sync-state.json`) ?? '';
            },
        });
        await settled();

        assert.deepEqual(notesWhenAsked, []);
        // Saved before asking, so reloading straight away loses nothing.
        assert.match(savedStateWhenAsked, /\.obsidian\/app\.json/);
        assert.deepEqual(vault.notePaths(), ['Later.md', 'Note.md']);
    });

    it('never replaces the running plugin with the copy on Drive', async () => {
        const { vault, drive, settled } = await setup({ vault: newVault(), drive: syncedDrive() });
        await settled();

        assert.equal(vault.read(`${PLUGIN_DIR}/main.js`), 'plugin v0.3.0');
        assert.equal(drive.text(`${PLUGIN_DIR}/main.js`), 'plugin v0.2.1');
    });

    it('keeps local settings changes off Drive until Obsidian reloads, but still takes Drive’s', async () => {
        const drive = syncedDrive();
        const { vault, engine, settled } = await setup({ vault: newVault(), drive });
        await settled();

        // Obsidian, still running on the new vault's defaults, saves them.
        vault.write('.obsidian/app.json', '{}');
        const appearance = drive.put('.obsidian/appearance.json', '{"theme":"moonstone"}');
        drive.emit(appearance);
        engine.pollNow();
        await settled();

        assert.equal(drive.text('.obsidian/app.json'), '{"vimMode":true}');
        assert.equal(vault.read('.obsidian/appearance.json'), '{"theme":"moonstone"}');
    });

    it('stays enabled when Drive’s list of enabled plugins does not include it', async () => {
        const drive = syncedDrive();
        drive.put('.obsidian/community-plugins.json', '["dataview"]');
        const { vault, settled } = await setup({ vault: newVault(), drive });
        await settled();

        assert.deepEqual(JSON.parse(vault.read('.obsidian/community-plugins.json')!), ['dataview', 'proton-drive-sync']);
        // Held with the other settings until Obsidian reloads.
        assert.equal(drive.text('.obsidian/community-plugins.json'), '["dataview"]');
    });

    it('leaves a list that already includes it exactly as Drive has it', async () => {
        const { vault, settled } = await setup({ vault: newVault(), drive: syncedDrive() });
        await settled();
        assert.equal(vault.read('.obsidian/community-plugins.json'), '["proton-drive-sync","dataview"]');
    });

    it('counts a vault with only settings as having no notes, and lists the settings apart', async () => {
        const vault = newVault();
        const drive = syncedDrive();
        const { engine } = await setup({ vault, drive, start: false });
        const plan = await engine.plan(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);

        assert.equal(plan.localNotes, 0);
        assert.deepEqual(plan.conflicts, []);
        assert.deepEqual(plan.settings, [
            '.obsidian/app.json',
            '.obsidian/appearance.json',
            '.obsidian/community-plugins.json',
        ]);
        assert.deepEqual(plan.downloads, ['Note.md']);
    });
});

describe('SyncEngine — changes made while a transfer is in flight (issues #3 and #4)', () => {
    /** Two notes, synced. `b.md` is the longer, so `a.md` is transferred first. */
    async function syncedPair(settings: Partial<PluginSettings> = {}) {
        const vault = new MemoryVault();
        vault.write('a.md', 'a');
        vault.write('b.md', 'the second, longer note');
        const result = await setup({ vault, settings: { transferConcurrency: 1, ...settings } });
        await result.settled();
        return result;
    }

    it('keeps an edit saved while a download of the same note was in flight', async () => {
        const { vault, drive, engine, conflicts, settled } = await syncedPair();
        drive.emit(drive.put('b.md', 'edited on the phone'));
        drive.duringDownload = () => {
            drive.duringDownload = null;
            vault.write('b.md', 'typed here during the download');
        };
        engine.pollNow();
        await settled();

        // Nothing lost: this device's text keeps the name, Drive's sits beside it.
        assert.equal(vault.read('b.md'), 'typed here during the download');
        assert.equal(drive.text('b.md'), 'typed here during the download');
        assert.equal(conflicts.length, 1);
        assert.equal(vault.read(conflicts[0].copyPath!), 'edited on the phone');
    });

    it('does not trash a note that another device edited after the decision to delete it', async () => {
        const { vault, drive, engine, settled } = await syncedPair();
        vault.remove('b.md');
        vault.write('a.md', 'A');
        // While a.md uploads, b.md, already decided as a deletion, is edited on another device.
        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            drive.put('b.md', 'edited elsewhere in the meantime');
        };
        await engine.syncNow();
        await settled();
        assert.equal(drive.text('b.md'), 'edited elsewhere in the meantime');

        // The next pass sees an edit against a local deletion, and the edit wins.
        await engine.syncNow();
        await settled();
        assert.equal(vault.read('b.md'), 'edited elsewhere in the meantime');
    });

    it('keeps a note edited here after the decision to delete it, deleted elsewhere', async () => {
        const { vault, drive, engine, settled } = await syncedPair();
        drive.trash('b.md');
        vault.write('a.md', 'A');
        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            vault.write('b.md', 'saved here in the meantime');
        };
        await engine.syncNow();
        await settled();

        assert.equal(vault.read('b.md'), 'saved here in the meantime');
        assert.equal(drive.text('b.md'), 'saved here in the meantime');
    });

    it('downloads the revision it decided on, and records exactly that one', async () => {
        const { vault, drive, engine, state, settled } = await syncedPair();
        drive.put('b.md', 'revision one, long enough to go second');
        vault.write('a.md', 'A');
        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            drive.put('b.md', 'revision two, uploaded after the decision');
        };
        await engine.syncNow();
        await settled();

        const node = drive.at('b.md')!;
        const decided = node.history.at(-2)!;
        assert.equal(vault.read('b.md'), 'revision one, long enough to go second');
        assert.equal(state.get('b.md')?.base?.remoteRevisionUid, decided.uid);

        // The newer revision is an ordinary remote change for the next pass.
        await engine.syncNow();
        await settled();
        assert.equal(vault.read('b.md'), 'revision two, uploaded after the decision');
    });
});

describe('SyncEngine — renames that never produced a rename event (issue #2)', () => {
    async function synced(files: Record<string, string>) {
        const vault = new MemoryVault();
        for (const [path, text] of Object.entries(files)) {
            vault.write(path, text);
        }
        const result = await setup({ vault });
        await result.settled();
        return { ...result, uploadsBefore: result.drive.uploadLog.length };
    }

    it('carries a rename made while paused over as a rename, keeping the Drive node', async () => {
        const { vault, drive, engine, settled, uploadsBefore } = await synced({ 'Untitled.md': 'my plan' });
        const uid = drive.at('Untitled.md')!.uid;

        engine.pause();
        vault.rename('Untitled.md', 'Plan.md');
        engine.onVaultRename('Untitled.md', 'Plan.md', false); // ignored while paused
        await engine.resume();
        await settled();

        assert.equal(drive.at('Plan.md')?.uid, uid);
        assert.equal(drive.at('Untitled.md'), undefined);
        assert.equal(drive.at('Plan.md')?.history.length, 1);
        assert.equal(drive.uploadLog.length, uploadsBefore);
    });

    it('follows a move made outside Obsidian, where there is no event at all', async () => {
        const { vault, drive, engine, settled, uploadsBefore } = await synced({ 'inbox/idea.md': 'an idea' });
        const uid = drive.at('inbox/idea.md')!.uid;

        vault.rename('inbox/idea.md', 'projects/idea.md');
        await engine.syncNow();
        await settled();

        assert.equal(drive.at('projects/idea.md')?.uid, uid);
        assert.equal(drive.at('inbox/idea.md'), undefined);
        assert.equal(drive.uploadLog.length, uploadsBefore);
    });

    it('moves every file of a folder renamed unseen, and removes the old folder', async () => {
        const { vault, drive, engine, settled, uploadsBefore } = await synced({
            'Photos 2025/a.png': 'image a',
            'Photos 2025/b.png': 'image b',
        });
        const uids = [drive.at('Photos 2025/a.png')!.uid, drive.at('Photos 2025/b.png')!.uid];

        vault.rename('Photos 2025', 'Photos');
        await engine.syncNow();
        await settled();

        assert.deepEqual([drive.at('Photos/a.png')?.uid, drive.at('Photos/b.png')?.uid], uids);
        assert.equal(drive.at('Photos 2025'), undefined);
        assert.equal(drive.uploadLog.length, uploadsBefore);
    });

    it('falls back to delete and upload when the content does not say which file went where', async () => {
        const { vault, drive, engine, settled } = await synced({ 'one.md': 'same', 'two.md': 'same' });

        vault.rename('one.md', 'uno.md');
        vault.rename('two.md', 'dos.md');
        await engine.syncNow();
        await settled();

        assert.deepEqual(drive.notePaths(), ['dos.md', 'uno.md']);
        assert.equal(drive.text('uno.md'), 'same');
    });

    it('does not pair a rename over an edit another device made to the old note', async () => {
        const { vault, drive, engine, settled } = await synced({ 'draft.md': 'version one' });

        vault.rename('draft.md', 'final.md');
        drive.put('draft.md', 'edited on the phone');
        await engine.syncNow();
        await settled();

        // Neither version is lost: the edit comes back under the old name.
        assert.equal(vault.read('final.md'), 'version one');
        assert.equal(vault.read('draft.md'), 'edited on the phone');
        assert.equal(drive.text('final.md'), 'version one');
    });
});

describe('SyncEngine — what survives a restart (issue #1)', () => {
    it('retries a remote change that failed to apply, even after Obsidian restarts', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'old');
        const drive = new FakeDrive();
        const first = await setup({ vault, drive });

        drive.emit(drive.put('note.md', 'new'));
        drive.failLookups = true;
        first.engine.pollNow();
        await first.settled();
        assert.equal(vault.read('note.md'), 'old');
        // Closed before the in-memory retry used to run; the cursor has moved on.
        await first.engine.stop();

        drive.failLookups = false;
        const second = await setup({ vault, drive, settings: { syncOnStartup: false } });
        second.engine.pollNow();
        await second.settled();
        assert.equal(vault.read('note.md'), 'new');
    });

    it('catches up on start-up from the saved event position, without walking the Drive folder', async () => {
        const vault = new MemoryVault();
        // As in a real vault, the plugin's folder exists before the first sync.
        vault.mkdir(PLUGIN_DIR);
        vault.write('mine.md', 'v1');
        vault.write('theirs.md', 'v1');
        const drive = new FakeDrive();
        const first = await setup({ vault, drive });
        await first.engine.stop();

        // While Obsidian is closed: an edit here, and one on another device.
        vault.write('mine.md', 'edited here while closed');
        drive.emit(drive.put('theirs.md', 'edited elsewhere while closed'));

        const listingsBefore = drive.listings;
        const second = await setup({ vault, drive });
        await second.settled();

        assert.equal(drive.text('mine.md'), 'edited here while closed');
        assert.equal(vault.read('theirs.md'), 'edited elsewhere while closed');
        assert.equal(drive.listings, listingsBefore, 'no folder was listed');
        assert.equal(second.engine.getSummary().status, 'idle');
    });

    it('still walks the folder on start-up when a file went missing while closed, and keeps a rename a rename', async () => {
        const vault = new MemoryVault();
        vault.write('Untitled.md', 'my plan');
        const drive = new FakeDrive();
        const first = await setup({ vault, drive });
        const uid = drive.at('Untitled.md')!.uid;
        await first.engine.stop();

        vault.rename('Untitled.md', 'Plan.md');
        const listingsBefore = drive.listings;
        const second = await setup({ vault, drive });
        await second.settled();

        assert.ok(drive.listings > listingsBefore, 'the folder was walked');
        assert.equal(drive.at('Plan.md')?.uid, uid);
    });
});

describe('SyncEngine — names that differ only in letter case (issue #5)', () => {
    const insensitive: EngineEnvironment = { isMobile: false, isMetered: () => false, caseInsensitive: true };

    it('syncs both where the filesystem can keep them apart', async () => {
        const drive = new FakeDrive();
        drive.put('Note.md', 'upper');
        drive.put('note.md', 'lower');
        const { vault, settled } = await setup({ drive, environment: { ...insensitive, caseInsensitive: false } });
        await settled();

        assert.deepEqual(vault.notePaths(), ['Note.md', 'note.md']);
    });

    it('renames one of them on Drive where it cannot, so both still sync, and says so', async () => {
        const drive = new FakeDrive();
        drive.put('Note.md', 'upper');
        drive.put('note.md', 'lower');
        const { vault, conflicts, settled } = await setup({ drive, environment: insensitive });
        await settled();

        const paths = vault.notePaths();
        assert.equal(paths.length, 2);
        assert.ok(paths.some((path) => path.includes('(case conflict)')), `got ${paths}`);
        assert.deepEqual(new Set(paths.map((path) => vault.read(path))), new Set(['upper', 'lower']));
        assert.deepEqual(drive.notePaths(), [...paths].sort());
        assert.equal(conflicts[0]?.reason, 'case-collision');
        assert.equal(conflicts[0]?.outcome, 'renamed');
    });

    it('keeps the synced note’s name when a clashing one arrives through Drive’s events', async () => {
        const vault = new MemoryVault();
        vault.write('Note.md', 'mine');
        const { drive, engine, conflicts, settled } = await setup({ vault, environment: insensitive });

        drive.emit(drive.put('note.md', 'from a Linux machine'), DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(vault.read('Note.md'), 'mine');
        assert.equal(vault.read('note (case conflict).md'), 'from a Linux machine');
        assert.equal(drive.text('Note.md'), 'mine');
        assert.equal(conflicts.at(-1)?.copyPath, 'note (case conflict).md');
    });

    it('settles folders that clash, with the files inside them', async () => {
        const vault = new MemoryVault();
        vault.write('Notes/a.md', 'a');
        const { drive, engine, settled } = await setup({ vault, environment: insensitive });

        drive.put('notes/b.md', 'b');
        await engine.syncNow();
        await settled();

        assert.deepEqual(vault.notePaths(), ['Notes/a.md', 'notes (case conflict)/b.md']);
        assert.equal(vault.read('notes (case conflict)/b.md'), 'b');
    });

    it('settles a clash with a new file in the vault in favour of the vault', async () => {
        const vault = new MemoryVault();
        vault.write('Ideas.md', 'written here');
        const drive = new FakeDrive();
        drive.put('ideas.md', 'written elsewhere');
        await setup({ vault, drive, environment: insensitive });

        assert.equal(drive.text('Ideas.md'), 'written here');
        assert.equal(drive.text('ideas (case conflict).md'), 'written elsewhere');
        assert.equal(vault.read('ideas (case conflict).md'), 'written elsewhere');
    });
});

describe('SyncEngine — going through Obsidian’s Vault API (issue #6)', () => {
    it('deletes a note the way the user chose for deleted files, and writes notes through the Vault API', async () => {
        const vault = new MemoryVault();
        vault.write('gone.md', 'bye');
        const { drive, engine, settled } = await setup({ vault });

        drive.trash('gone.md');
        drive.put('new.md', 'hello');
        await engine.syncNow();
        await settled();

        assert.equal(vault.read('gone.md'), undefined);
        assert.ok(vault.viaVaultApi.some(([op, path]) => op === 'trash' && path === 'gone.md'));
        assert.ok(vault.viaVaultApi.some(([op, path]) => op === 'create' && path === 'new.md'));
    });

    it('keeps using the adapter for the config folder, which Obsidian does not index', async () => {
        const vault = new MemoryVault();
        vault.write('.obsidian/app.json', '{}');
        const { drive, engine, settled } = await setup({ vault });

        drive.put('.obsidian/app.json', '{"vimMode":true}');
        drive.trash('.obsidian/app.json');
        drive.put('.obsidian/hotkeys.json', '{}');
        await engine.syncNow();
        await settled();

        assert.equal(vault.read('.obsidian/hotkeys.json'), '{}');
        assert.deepEqual(
            vault.viaVaultApi.filter(([, path]) => path.startsWith('.obsidian/')),
            [],
        );
    });
});

describe('SyncEngine — changes from Drive that could not be settled the first time', () => {
    it('reads a refresh again when the full sync it asked for fails', async () => {
        const { vault, drive, engine, state, settled } = await setup();
        await settled();
        const cursor = state.getEventCursor('scope');

        drive.put('missed.md', 'only a full sync finds this');
        drive.emit(drive.nodes.get(SYNC_ROOT)!, DriveEventType.TreeRefresh);
        drive.failLookups = true;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('missed.md'), undefined, 'the full sync failed');
        assert.equal(state.getEventCursor('scope'), cursor, 'not past the refresh');

        drive.failLookups = false;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('missed.md'), 'only a full sync finds this');
        assert.notEqual(state.getEventCursor('scope'), cursor);
    });

    it('looks up a new file again when looking it up failed', async () => {
        const { vault, drive, engine, settled } = await setup();
        await settled();

        drive.emit(drive.put('new.md', 'from the phone'), DriveEventType.NodeCreated);
        drive.failLookups = true;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('new.md'), undefined);

        drive.failLookups = false;
        engine.pollNow();
        await settled();
        assert.equal(vault.read('new.md'), 'from the phone');
    });

    /** A note edited here and on another device, for the merge policy, open in an editor showing `shown`. */
    async function mergeWithEditorOpen(shown: string) {
        const vault = new MemoryVault();
        vault.write('note.md', 'one\ntwo\nthree');
        const editor = {
            content: shown,
            text: () => editor.content,
            replace: (next: string) => {
                editor.content = next;
            },
        };
        let open = false;
        const { drive, engine, settled } = await setup({
            vault,
            settings: { conflictPolicy: 'merge' },
            environment: { isMobile: false, isMetered: () => false, openEditor: () => (open ? editor : null) },
        });
        await settled();
        vault.write('note.md', 'ONE\ntwo\nthree');
        drive.put('note.md', 'one\ntwo\nTHREE');
        open = true;
        await engine.syncNow();
        await settled();
        return { vault, editor };
    }

    it('puts a merge into the open editor, rather than writing the file under it', async () => {
        const { vault, editor } = await mergeWithEditorOpen('ONE\ntwo\nthree');
        assert.equal(editor.content, 'ONE\ntwo\nTHREE');
        assert.equal(vault.read('note.md'), 'ONE\ntwo\nTHREE');
    });

    it('writes no merge under typing the open editor has not saved yet', async () => {
        const { vault, editor } = await mergeWithEditorOpen('ONE\ntwo\nthree\nfour, not saved yet');
        assert.equal(vault.read('note.md'), 'ONE\ntwo\nthree', 'decided again once Obsidian saves');
        assert.equal(editor.content, 'ONE\ntwo\nthree\nfour, not saved yet');
    });
});

describe('SyncEngine — checking Drive just before uploading', () => {
    it('merges an edit another device uploaded after the decision, instead of uploading over it', async () => {
        const vault = new MemoryVault();
        vault.write('a.md', 'a');
        vault.write('b.md', 'line one\nline two\nline three, the longest');
        const { drive, engine, settled } = await setup({
            vault,
            settings: { transferConcurrency: 1, conflictPolicy: 'merge' },
        });
        await settled();

        vault.write('a.md', 'A');
        vault.write('b.md', 'LINE ONE\nline two\nline three, the longest');
        // While a.md uploads, after b.md's upload was decided, another device saves b.md.
        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            drive.put('b.md', 'line one\nline two\nLINE THREE, the longest');
        };
        await engine.syncNow();
        await settled();
        engine.pollNow();
        await settled();

        assert.equal(drive.text('b.md'), 'LINE ONE\nline two\nLINE THREE, the longest');
        assert.equal(vault.read('b.md'), 'LINE ONE\nline two\nLINE THREE, the longest');
        assert.deepEqual(vault.notePaths().filter((path) => path.includes('conflict')), []);
    });
});

describe('SyncEngine — adapting how often Drive is checked', () => {
    it('follows Proton’s pace: 30 s after a change, the setting otherwise, 10 min idle or hidden', async () => {
        let hidden = false;
        const { vault, engine } = await setup({
            settings: { remotePollSeconds: 60 },
            environment: { isMobile: false, isMetered: () => false, isHidden: () => hidden },
        });
        // Just opened: the active pace, then the setting, then the background pace.
        assert.equal(engine.pollIntervalSeconds(monotonicNow()), 30);
        assert.equal(engine.pollIntervalSeconds(monotonicNow() + 5 * 60_000), 60);
        assert.equal(engine.pollIntervalSeconds(monotonicNow() + 11 * 60_000), 600);

        vault.write('note.md', 'typed');
        engine.onVaultChange('note.md');
        assert.equal(engine.pollIntervalSeconds(monotonicNow()), 30);
        assert.equal(engine.pollIntervalSeconds(monotonicNow() + 5 * 60_000), 60);
        assert.equal(engine.pollIntervalSeconds(monotonicNow() + 11 * 60_000), 600);

        hidden = true;
        assert.equal(engine.pollIntervalSeconds(monotonicNow()), 600);
    });

    it('never goes faster than Proton’s 30 seconds, whatever the setting', async () => {
        const fast = await setup({ settings: { remotePollSeconds: 15 } });
        fast.vault.write('note.md', 'x');
        fast.engine.onVaultChange('note.md');
        assert.equal(fast.engine.pollIntervalSeconds(), 30);
        assert.equal(fast.engine.pollIntervalSeconds(monotonicNow() + 5 * 60_000), 30);
    });
});

describe('SyncEngine — finding the transfer pace', () => {
    afterEach(() => requestStats.reset());

    it('starts at two, climbs to the setting while Proton keeps up, and halves when it asks to slow down', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 12; i++) {
            vault.write(`note-${i}.md`, `note ${i}`);
        }
        const { engine, settled } = await setup({ vault, start: false, settings: { transferConcurrency: 4 } });
        assert.equal(engine.currentTransferLimit(), 2);

        const drive = new FakeDrive();
        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        await settled();
        assert.equal(engine.currentTransferLimit(), 4);

        requestStats.record(429);
        vault.write('note-0.md', 'edited');
        engine.onVaultChange('note-0.md');
        await settled();
        assert.equal(engine.currentTransferLimit(), 2);
    });
});

describe('SyncEngine — what is not synced yet, and why', () => {
    const stat = (vault: MemoryVault, path: string) => {
        const file = vault.files.get(path)!;
        return { size: file.data.byteLength, mtime: file.mtime };
    };

    it('lists an edit held back on mobile data, and one too large for this device', async () => {
        let metered = false;
        const vault = new MemoryVault();
        vault.write('note.md', 'v1');
        vault.write('video.mp4', 'x'.repeat(2 * 1024 * 1024));
        const { engine, settled } = await setup({
            vault,
            settings: { wifiOnly: true, maxFileSizeMb: 1 },
            environment: { isMobile: true, isMetered: () => metered },
        });

        metered = true;
        vault.write('note.md', 'v2');
        engine.onVaultChange('note.md');
        await settled();

        assert.deepEqual(engine.pendingChanges(), [
            { path: 'note.md', reason: 'wifi' },
            { path: 'video.mp4', reason: 'too-large', detail: '2 MB' },
        ]);
        assert.equal(engine.getSummary().pending, 2);
    });

    it('lists a change that failed, with how often and when it is tried next', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'old');
        const { drive, engine, settled } = await setup({ vault });
        drive.emit(drive.put('note.md', 'new'));
        drive.failLookups = true;
        engine.pollNow();
        await settled();

        const [change] = engine.pendingChanges();
        assert.equal(change.path, 'note.md');
        assert.equal(change.reason, 'retrying');
        assert.match(change.detail!, /failed 1 time; next try with the next check/);
    });

    it('says whether a file under way is going up or coming down', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'v1');
        const { drive, engine, settled } = await setup({ vault });
        const seen: PendingChange[][] = [];

        drive.duringRevisionUpload = () => {
            drive.duringRevisionUpload = null;
            seen.push(engine.pendingChanges());
        };
        vault.write('note.md', 'edited here');
        engine.onVaultChange('note.md');
        await settled();

        drive.duringDownload = () => {
            drive.duringDownload = null;
            seen.push(engine.pendingChanges());
        };
        drive.emit(drive.put('note.md', 'edited on the phone'));
        engine.pollNow();
        await settled();

        assert.deepEqual(seen, [
            [{ path: 'note.md', reason: 'transferring', transfer: 'upload' }],
            [{ path: 'note.md', reason: 'transferring', transfer: 'download' }],
        ]);
        assert.deepEqual(engine.pendingChanges(), []);
    });

    it('tells whether one note is in sync, including edits nothing has queued yet', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'v1');
        vault.write('.obsidian/workspace.json', '{}');
        const { engine } = await setup({ vault });

        assert.equal(engine.noteSyncState('note.md', stat(vault, 'note.md')), 'synced');
        engine.pause();
        vault.write('note.md', 'edited while paused');
        assert.equal(engine.noteSyncState('note.md', stat(vault, 'note.md')), 'pending');
        assert.equal(engine.noteSyncState('.obsidian/workspace.json', null), 'excluded');
        assert.equal(engine.noteSyncState('brand-new.md', null), 'pending');
    });
});

describe('SyncEngine — bringing remote changes in through an open editor', () => {
    /** A note open in an editor, which may hold typing the vault file does not have yet. */
    function fakeEditor(vault: MemoryVault, path: string) {
        const editor = {
            content: vault.read(path) ?? '',
            replaced: 0,
            text: () => editor.content,
            replace: (next: string) => {
                editor.content = next;
                editor.replaced++;
            },
            /** What Obsidian does a moment later: write the editor's text to the file. */
            save: () => vault.write(path, editor.content),
        };
        return editor;
    }

    async function open(text: string) {
        const vault = new MemoryVault();
        vault.write('note.md', text);
        let editor: ReturnType<typeof fakeEditor> | null = null;
        const result = await setup({
            vault,
            environment: {
                isMobile: false,
                isMetered: () => false,
                openEditor: (path) => (path === 'note.md' ? editor : null),
            },
        });
        editor = fakeEditor(vault, 'note.md');
        return { ...result, editor };
    }

    it('shows a new version in the editor, keeping the cursor, when nothing is unsaved', async () => {
        const { vault, drive, engine, editor, settled } = await open('line one\nline two');
        drive.emit(drive.put('note.md', 'line one\nline two\nline three'));
        engine.pollNow();
        await settled();

        assert.equal(editor.replaced, 1);
        assert.equal(editor.content, 'line one\nline two\nline three');
        assert.equal(vault.read('note.md'), 'line one\nline two\nline three');
    });

    it('merges a new version into unsaved typing, writes nothing under it, and uploads the merge once saved', async () => {
        const { vault, drive, engine, editor, conflicts, settled } = await open('line one\nline two\nline three');
        editor.content = 'LINE ONE\nline two\nline three'; // typed, not saved yet
        drive.emit(drive.put('note.md', 'line one\nline two\nLINE THREE'));
        engine.pollNow();
        await settled();

        assert.equal(editor.content, 'LINE ONE\nline two\nLINE THREE');
        assert.equal(vault.read('note.md'), 'line one\nline two\nline three', 'nothing written under the editor');

        editor.save();
        engine.onVaultChange('note.md');
        await settled();

        assert.equal(drive.text('note.md'), 'LINE ONE\nline two\nLINE THREE');
        assert.deepEqual(conflicts, []);
        assert.deepEqual(vault.notePaths(), ['note.md']);
    });

    it('leaves overlapping unsaved typing alone, and keeps both versions once it is saved', async () => {
        const { vault, drive, engine, editor, settled } = await open('meet on Monday');
        editor.content = 'meet on Tuesday';
        drive.emit(drive.put('note.md', 'meet on Friday'));
        engine.pollNow();
        await settled();

        assert.equal(editor.content, 'meet on Tuesday');
        assert.equal(vault.read('note.md'), 'meet on Monday');

        editor.save();
        engine.onVaultChange('note.md');
        await settled();

        assert.equal(vault.read('note.md'), 'meet on Tuesday');
        const copy = vault.notePaths().find((path) => path.includes('conflict'));
        assert.equal(copy && vault.read(copy), 'meet on Friday');
    });
});

describe('SyncEngine — a note’s versions on Drive', () => {
    it('lists them newest first, marks the current one, and keeps at most 50', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'v0');
        const { drive, engine } = await setup({ vault });
        for (let i = 1; i <= 55; i++) {
            drive.put('note.md', `v${i}`);
        }

        const versions = (await engine.noteVersions('note.md'))!;
        assert.equal(versions.length, 50);
        assert.ok(versions[0].created >= versions[1].created);
        assert.equal(versions[0].active, true);
        assert.equal(versions.filter((version) => version.active).length, 1);
        assert.equal(new TextDecoder().decode(await engine.readVersion(versions[0].uid)), 'v55');
        assert.equal(new TextDecoder().decode(await engine.readVersion(versions[5].uid)), 'v50');
    });

    it('has none for a note not on Drive yet', async () => {
        const { engine } = await setup();
        assert.equal(await engine.noteVersions('never-synced.md'), null);
    });

    it('can be listed once the sync has started, and not after it stops', async () => {
        const { drive, engine } = await setup({ start: false });
        assert.equal(engine.isConnected(), false);

        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        assert.equal(engine.isConnected(), true);

        await engine.stop();
        assert.equal(engine.isConnected(), false);
    });

    it('marks the listing stale once the note syncs a new version', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'v1');
        const { engine, settled } = await setup({ vault });
        const before = engine.versionsKey('note.md');

        vault.write('note.md', 'v2');
        engine.onVaultChange('note.md');
        await settled();
        assert.notEqual(engine.versionsKey('note.md'), before);
    });
});

describe('SyncEngine — progress while a sync runs', () => {
    it('reports progress throughout the transfers, never going back, with checking done early', async () => {
        const drive = new FakeDrive();
        for (let i = 0; i < 10; i++) {
            drive.put(`note-${i}.md`, `note number ${i}`);
        }
        const { engine, settled } = await setup({ drive, start: false, settings: { transferConcurrency: 1 } });
        const samples: { fraction: number | null; done: number; total: number; status: string }[] = [];
        drive.duringDownload = () => {
            const summary = engine.getSummary();
            samples.push({
                fraction: summary.progressFraction,
                done: summary.progress?.done ?? -1,
                total: summary.progress?.total ?? -1,
                status: summary.status,
            });
        };
        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        await settled();

        assert.equal(samples.length, 10);
        assert.ok(samples.every((sample) => sample.status === 'syncing'));
        const fractions = samples.map((sample) => sample.fraction!);
        assert.ok(fractions.every((fraction) => fraction > 0 && fraction < 1), `got ${fractions}`);
        assert.deepEqual([...fractions].sort((a, b) => a - b), fractions, 'never moves back');
        assert.ok(fractions.at(-1)! - fractions[0] > 0.5, `moves with the transfers: ${fractions}`);
        assert.equal(samples.at(-1)!.done, samples.at(-1)!.total, 'every file checked before the last transfer');
        assert.equal(engine.getSummary().progressFraction, null, 'nothing to measure once done');
    });
});

describe('SyncEngine — the daily walk of the whole folder', () => {
    it('waits for a quiet moment instead of running at start-up or mid-use', async () => {
        let hidden = false;
        const vault = new MemoryVault();
        vault.mkdir(PLUGIN_DIR);
        vault.write('note.md', 'v1');
        const { drive, engine, state, settled } = await setup({
            vault,
            environment: { isMobile: false, isMetered: () => false, isHidden: () => hidden },
        });
        state.setLastFullSync(Date.now() - 25 * 60 * 60_000);
        const listingsBefore = drive.listings;

        // Due, but Obsidian is in use: an ordinary check.
        engine.pollNow();
        await settled();
        assert.equal(drive.listings, listingsBefore);

        // Window hidden: a quiet moment, so the walk runs.
        hidden = true;
        engine.pollNow();
        await settled();
        assert.ok(drive.listings > listingsBefore);
        assert.ok(Date.now() - state.getLastFullSync()! < 60_000);
    });
});

describe('SyncEngine — sharing a note', () => {
    it('makes, reads and removes a note’s public link, with its password and expiry', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'hello');
        const { engine } = await setup({ vault });

        assert.equal(await engine.noteShareLink('note.md'), null);
        const expiration = new Date(Date.now() + 86_400_000);
        const made = await engine.createNoteShareLink('note.md', { password: 'secret', expiration });
        assert.match(made.url, /^https:\/\/drive\.proton\.me\/urls\//);
        assert.equal(made.hasPassword, true);
        assert.equal(made.expiration?.getTime(), expiration.getTime());

        const found = await engine.noteShareLink('note.md');
        assert.equal(found?.url, made.url);

        await engine.removeNoteShareLink('note.md');
        assert.equal(await engine.noteShareLink('note.md'), null);
    });

    it('refuses a note that is not on Drive yet', async () => {
        const { engine } = await setup();
        await assert.rejects(engine.noteShareLink('never-synced.md'), /not on Proton Drive yet/);
    });
});

describe('SyncEngine — names on Drive that would lead out of the vault', () => {
    const outside = (vault: MemoryVault) => [...vault.files.keys()].filter((path) => path.split('/').includes('..'));

    it('never syncs a folder named .., nor anything in it', async () => {
        const drive = new FakeDrive();
        drive.put('../../poc.txt', 'from a collaborator');
        drive.put('x/../.obsidian/plugins/evil/main.js', 'steal()');
        drive.put('Note.md', 'hello');
        const { vault, settled } = await setup({ drive, settings: { syncObsidianConfig: true } });
        await settled();

        assert.equal(vault.read('Note.md'), 'hello');
        assert.deepEqual(outside(vault), []);
        assert.equal(vault.read('.obsidian/plugins/evil/main.js'), undefined);
        assert.equal(drive.text('../../poc.txt'), 'from a collaborator', 'left where it is on Drive');
    });

    it('never syncs a name with a slash in it, such as one spelling out the plugins folder', async () => {
        const drive = new FakeDrive();
        drive.put('decoy.js', 'steal()').name = '.obsidian/plugins/evil/main.js';
        const { vault, settled } = await setup({ drive, settings: { syncObsidianConfig: true } });
        await settled();

        assert.deepEqual(
            [...vault.files.keys()].filter((path) => path.includes('evil')),
            [],
        );
    });

    it('leaves a note alone when it is renamed on Drive to such a name', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'mine');
        const { drive, engine, settled } = await setup({ vault });
        await settled();

        const node = drive.at('note.md')!;
        node.name = '../note.md';
        drive.emit(node);
        engine.pollNow();
        await settled();
        await engine.syncNow();
        await settled();

        assert.equal(vault.read('note.md'), 'mine');
        assert.deepEqual(outside(vault), []);
        assert.equal(node.trashed, false);
    });
});

describe('SyncEngine — names Windows cannot store', () => {
    const WINDOWS: EngineEnvironment = { isMobile: false, isMetered: () => false, caseInsensitive: true, windows: true };

    it('renames them on Drive, so every device syncs them under names all of them can store', async () => {
        const drive = new FakeDrive();
        drive.put('aux.md', 'device name');
        drive.put('note', 'the note');
        drive.put('note.', 'a different note');
        drive.put('Logs/10:30.md', 'a time');
        const { vault, settled } = await setup({ drive, environment: WINDOWS });
        await settled();

        assert.equal(drive.text('aux (renamed for Windows).md'), 'device name');
        assert.equal(drive.text('note (renamed for Windows)'), 'a different note');
        assert.equal(vault.read('aux (renamed for Windows).md'), 'device name');
        assert.equal(vault.read('note'), 'the note', 'not written over by "note."');
        assert.equal(vault.read('note (renamed for Windows)'), 'a different note');
        assert.equal(vault.read('Logs/10-30 (renamed for Windows).md'), 'a time');
    });

    it('renames a file inside a folder it renamed, in the same pass', async () => {
        const drive = new FakeDrive();
        drive.put('aux/10:30.md', 'a time');
        const { vault, settled } = await setup({ drive, environment: WINDOWS });
        await settled();

        assert.deepEqual(drive.notePaths(), ['aux (renamed for Windows)/10-30 (renamed for Windows).md']);
        assert.equal(vault.read('aux (renamed for Windows)/10-30 (renamed for Windows).md'), 'a time');
    });

    it('renames one that arrives from another device while syncing', async () => {
        const { vault, drive, engine, settled } = await setup({ environment: WINDOWS });
        await settled();

        drive.emit(drive.put('Meeting 10:30.md', 'agenda'), DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(drive.at('Meeting 10:30.md'), undefined);
        assert.equal(vault.read('Meeting 10-30 (renamed for Windows).md'), 'agenda');
    });

    it('leaves one out, and says why, when it cannot be renamed on Drive', async () => {
        const drive = new FakeDrive();
        drive.put('note', 'the note');
        drive.put('note.', 'a different note');
        const client = drive.client.bind(drive);
        drive.client = () => ({
            ...client(),
            renameNode: async () => {
                throw new Error('shared with you to view only');
            },
        });
        const { vault, engine, settled } = await setup({ drive, environment: WINDOWS });
        await settled();

        assert.equal(vault.read('note'), 'the note');
        assert.deepEqual(
            engine.pendingChanges().filter((change) => change.path === 'note.'),
            [{ path: 'note.', reason: 'windows-name' }],
        );
    });

    it('leaves the names alone on a device that can store them', async () => {
        const drive = new FakeDrive();
        drive.put('aux.md', 'device name');
        const { vault, settled } = await setup({ drive });
        await settled();

        assert.equal(drive.text('aux.md'), 'device name');
        assert.equal(vault.read('aux.md'), 'device name');
    });
});

/**
 * A vault that keeps Unicode spellings apart the way a Linux filesystem does:
 * NFD and NFC are two files, and no path is ever normalised. Models what the
 * headless daemon reads off the disk, unlike MemoryVault which spells every
 * path as Obsidian does. Only what `VaultIO` and `SyncState` touch is
 * implemented; anything else throws, so a test that outgrows it fails loudly.
 */
function rawParentOf(path: string): string {
    const index = path.lastIndexOf('/');
    return index === -1 ? '' : path.slice(0, index);
}

class RawVault {
    readonly files = new Map<string, { data: Uint8Array; mtime: number }>();
    readonly folders = new Set<string>();
    private clock = 1_000_000;

    write(path: string, text: string): void {
        this.ensureParents(path);
        this.files.set(path, { data: new TextEncoder().encode(text), mtime: this.tick() });
    }

    read(path: string): string | undefined {
        const file = this.files.get(path);
        return file ? new TextDecoder().decode(file.data) : undefined;
    }

    /** Note paths, sorted, as the vault holds them: NFD and NFC side by side. */
    notePaths(): string[] {
        return [...this.files.keys()].filter((path) => !path.startsWith('.obsidian/')).sort();
    }

    private tick(): number {
        this.clock += 1000;
        return this.clock;
    }

    /** Raw move of a file or folder subtree, with no normalisation. */
    move(from: string, to: string): void {
        this.ensureParents(to);
        if (this.files.has(from)) {
            this.files.set(to, this.files.get(from)!);
            this.files.delete(from);
            return;
        }
        for (const path of [...this.files.keys()]) {
            if (path.startsWith(`${from}/`)) {
                this.files.set(to + path.slice(from.length), this.files.get(path)!);
                this.files.delete(path);
            }
        }
        for (const folder of [...this.folders]) {
            if (folder === from || folder.startsWith(`${from}/`)) {
                this.folders.delete(folder);
                this.folders.add(to + folder.slice(from.length));
            }
        }
    }

    private ensureParents(path: string): void {
        let parent = rawParentOf(path);
        while (parent !== '') {
            this.folders.add(parent);
            parent = rawParentOf(parent);
        }
    }

    app(): App {
        const vault = this;
        const adapter = this.adapter();
        return {
            vault: {
                adapter,
                configDir: '.obsidian',
                getAbstractFileByPath: () => null,
            },
            fileManager: {
                async trashFile() {},
            },
        } as unknown as App;
    }

    adapter(): DataAdapter {
        const vault = this;
        const direct = (path: string) => {
            const prefix = path === '' ? '' : `${path}/`;
            const names = new Set<string>();
            for (const key of vault.files.keys()) {
                if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
                    names.add(key);
                }
            }
            return [...names];
        };
        const directFolders = (path: string) => {
            const prefix = path === '' ? '' : `${path}/`;
            const names = new Set<string>();
            const collect = (key: string) => {
                if (key.startsWith(prefix)) {
                    const rest = key.slice(prefix.length);
                    const slash = rest.indexOf('/');
                    if (slash !== -1) {
                        names.add(prefix + rest.slice(0, slash));
                    }
                }
            };
            for (const key of vault.files.keys()) {
                collect(key);
            }
            for (const key of vault.folders) {
                if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
                    names.add(key);
                }
            }
            return [...names];
        };
        return {
            async exists(path: string) {
                return path === '' || vault.files.has(path) || vault.folders.has(path);
            },
            async stat(path: string) {
                const file = vault.files.get(path);
                if (file) {
                    return { type: 'file', size: file.data.byteLength, mtime: file.mtime, ctime: file.mtime };
                }
                return vault.folders.has(path) ? { type: 'folder', size: 0, mtime: 0, ctime: 0 } : null;
            },
            async list(folder: string) {
                return { files: direct(folder), folders: directFolders(folder) };
            },
            async read(path: string) {
                const text = vault.read(path);
                if (text === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return text;
            },
            async readBinary(path: string) {
                const file = vault.files.get(path);
                if (!file) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return file.data.slice().buffer as ArrayBuffer;
            },
            async write(path: string, text: string) {
                vault.write(path, text);
            },
            async writeBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }) {
                vault.ensureParents(path);
                vault.files.set(path, { data: new Uint8Array(data.slice(0)), mtime: options?.mtime ?? vault.tick() });
            },
            async mkdir(path: string) {
                vault.ensureParents(`${path}/x`);
                vault.folders.add(path);
            },
            async rename(from: string, to: string) {
                vault.move(from, to);
            },
            async copy(from: string, to: string) {
                vault.ensureParents(to);
                const file = vault.files.get(from);
                if (!file) {
                    throw new Error(`ENOENT: ${from}`);
                }
                vault.files.set(to, { data: file.data.slice(), mtime: vault.tick() });
            },
            async remove(path: string) {
                vault.files.delete(path);
                for (const other of [...vault.files.keys()]) {
                    if (other.startsWith(`${path}/`)) {
                        vault.files.delete(other);
                    }
                }
                for (const folder of [...vault.folders]) {
                    if (folder === path || folder.startsWith(`${path}/`)) {
                        vault.folders.delete(folder);
                    }
                }
            },
            async trashSystem() {
                return false;
            },
            async trashLocal(path: string) {
                vault.move(path, `.trash/${path}`);
            },
        } as unknown as DataAdapter;
    }
}

describe('SyncEngine — names the vault spells differently (issue #27)', () => {
    // "Café.md" as macOS and some Linux tools write it, with the accent as a
    // character of its own (NFD), and as Obsidian spells it (NFC).
    const DECOMPOSED = 'Café.md';
    const COMPOSED = 'Café.md';
    const SENSITIVE: EngineEnvironment = { isMobile: false, isMetered: () => false, caseInsensitive: false };

    it('renames one on Drive to the vault’s spelling, rather than uploading a twin', async () => {
        const drive = new FakeDrive();
        const node = drive.put(DECOMPOSED, 'menu');
        const { vault, settled } = await setup({ drive, environment: SENSITIVE });
        await settled();

        assert.equal(vault.read(COMPOSED), 'menu');
        assert.deepEqual(drive.notePaths(), [COMPOSED]);
        assert.equal(drive.at(COMPOSED)!.uid, node.uid, 'the same file, renamed');
    });

    it('does the same for a folder, and a name with a non-breaking space', async () => {
        const drive = new FakeDrive();
        drive.put('Réunions/Meeting notes.md', 'agenda');
        const { vault, settled } = await setup({ drive, environment: SENSITIVE });
        await settled();

        assert.equal(vault.read('Réunions/Meeting notes.md'), 'agenda');
        assert.deepEqual(drive.notePaths(), ['Réunions/Meeting notes.md']);
    });

    it('keeps both, and says so, where a twin under the vault’s spelling is already on Drive', async () => {
        const drive = new FakeDrive();
        drive.put(DECOMPOSED, 'old menu');
        drive.put(COMPOSED, 'new menu');
        const { vault, conflicts, settled } = await setup({ drive, environment: SENSITIVE });
        await settled();

        assert.equal(vault.read(COMPOSED), 'new menu');
        assert.equal(vault.read('Café (name conflict).md'), 'old menu');
        assert.deepEqual(drive.notePaths(), ['Café (name conflict).md', COMPOSED]);
        assert.deepEqual(
            conflicts.map((event) => [event.path, event.reason, event.outcome]),
            [[DECOMPOSED, 'name-spelling', 'renamed']],
        );
    });

    it('forgets the records a twin left behind, without touching the note in the vault', async () => {
        const drive = new FakeDrive();
        const vault = new MemoryVault();
        const original = drive.put(DECOMPOSED, 'menu');
        const twin = drive.put(COMPOSED, 'menu');
        vault.write(COMPOSED, 'menu');
        const first = await setup({ drive, vault, environment: SENSITIVE, start: false });
        first.state.setSynced(DECOMPOSED, original.uid, 'file');
        first.state.setSynced(COMPOSED, twin.uid, 'file');
        await first.engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        await first.settled();

        assert.equal(vault.read(COMPOSED), 'menu');
        assert.equal(first.state.get(DECOMPOSED), undefined);
        assert.equal(first.state.get(COMPOSED)?.nodeUid, twin.uid);
        assert.deepEqual(drive.notePaths(), ['Café (name conflict).md', COMPOSED]);
    });

    it('renames one that arrives from another device while syncing, wherever letter case counts', async () => {
        const { vault, drive, engine, settled } = await setup({ environment: SENSITIVE });
        await settled();

        drive.emit(drive.put(DECOMPOSED, 'menu'), DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(vault.read(COMPOSED), 'menu');
        assert.deepEqual(drive.notePaths(), [COMPOSED]);
    });

    it('keeps the file recorded when the rename to the vault’s spelling fails', async () => {
        const drive = new FakeDrive();
        const vault = new MemoryVault();
        vault.write(DECOMPOSED, 'menu');
        const node = drive.put(DECOMPOSED, 'menu');
        const first = await setup({ drive, vault, environment: SENSITIVE, start: false });
        first.state.setSynced(DECOMPOSED, node.uid, 'file', {
            hash: node.revision!.sha1,
            size: 4,
            localMtime: vault.files.get(COMPOSED)!.mtime,
            remoteRevisionUid: node.revision!.uid,
        });
        vault.write(DECOMPOSED, 'menu, edited here');

        // A rename that cannot reach Drive, as a dropped connection makes it.
        const client = drive.client() as unknown as ProtonDriveClient;
        const broken = {
            ...(client as unknown as Record<string, unknown>),
            async renameNode() {
                throw new Error('network down');
            },
        } as unknown as ProtonDriveClient;
        await first.engine.start(broken, SYNC_ROOT);
        await first.settled();

        assert.equal(first.state.get(DECOMPOSED)?.nodeUid, node.uid, 'the record survived the failed rename');
        assert.equal(node.trashed, false, 'and the node it points at is still there');
        assert.deepEqual(
            vault.notePaths(),
            [COMPOSED],
            'the file was not taken for a new one, which would have left a copy of it beside it',
        );
    });

    it('follows the spelling settlement locally where the vault keeps NFD apart from NFC', async () => {
        // A Linux filesystem holds the decomposed and composed names as two
        // files, which the headless daemon reads raw: unlike Obsidian, the
        // vault distinctly holds the old spelling. Renaming only the Drive
        // node re-uploads the local file under its old name on every pass,
        // growing a numbered copy per pass; the local file has to follow.
        const drive = new FakeDrive();
        drive.put(DECOMPOSED, 'old menu');
        drive.put(COMPOSED, 'new menu');
        const vault = new RawVault();
        vault.write(DECOMPOSED, 'old menu');
        vault.write(COMPOSED, 'new menu');

        const state = new SyncState(vault.adapter(), `${PLUGIN_DIR}/sync-state.json`, SILENT);
        await state.load('me@proton.me', SYNC_ROOT);
        const conflicts: ConflictEvent[] = [];
        const engine = new SyncEngine(
            vault.app(),
            state,
            { ...DEFAULT_SETTINGS, uploadDebounceMs: 0, deviceName: 'nas' },
            SILENT,
            {
                onChange: () => undefined,
                onConflict: (event) => conflicts.push(event),
            },
            { configDir: '.obsidian', pluginDir: PLUGIN_DIR, pluginId: 'proton-drive-sync' },
            SENSITIVE,
        );
        running.push(engine);
        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        const settled = async () => {
            for (let i = 0; i < 3; i++) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                await (engine as unknown as { queue: Promise<void> }).queue;
            }
        };
        await settled();

        const settledNames = ['Café (name conflict).md', COMPOSED];
        assert.deepEqual(drive.notePaths(), settledNames, 'one rename on Drive, not a twin');
        assert.deepEqual(vault.notePaths(), settledNames, 'the local twin followed the rename');
        assert.equal(vault.read('Café (name conflict).md'), 'old menu');
        assert.deepEqual(
            conflicts.map((event) => [event.path, event.reason, event.outcome]),
            [[DECOMPOSED, 'name-spelling', 'renamed']],
        );

        const uploads = drive.uploadLog.length;
        await engine.syncNow();
        await settled();
        await engine.syncNow();
        await settled();

        assert.deepEqual(drive.notePaths(), settledNames, 'no numbered copies accumulate');
        assert.deepEqual(vault.notePaths(), settledNames, 'nothing re-uploads under the old name');
        assert.equal(conflicts.length, 1, 'one spelling notice, not one per pass');
        assert.equal(drive.uploadLog.length, uploads, 'the quiet passes transfer nothing');
    });
});

describe('SyncEngine — the synced Drive folder going missing (issue #33)', () => {
    /** A vault synced with two notes, its engine stopped, as when Obsidian closes. */
    async function syncedThenClosed() {
        const vault = new MemoryVault();
        const drive = new FakeDrive();
        vault.write('a.md', 'A');
        vault.write('b.md', 'B');
        const first = await setup({ vault, drive });
        await first.settled();
        await first.engine.stop();
        return { vault, drive };
    }

    it('stops, and says why, when the folder went to the trash while Obsidian was closed', async () => {
        const { vault, drive } = await syncedThenClosed();
        drive.nodes.get(SYNC_ROOT)!.trashed = true;
        vault.write('a.md', 'A edited');

        const { engine, state, settled } = await setup({ vault, drive });
        await settled();

        const summary = engine.getSummary();
        assert.equal(summary.status, 'folder-missing');
        assert.match(summary.lastError ?? '', /in the trash/);
        assert.equal(drive.text('a.md'), 'A', 'nothing uploaded into the trashed folder');
        assert.deepEqual(vault.notePaths(), ['a.md', 'b.md']);
        assert.equal(vault.read('a.md'), 'A edited');
        assert.deepEqual(state.retryEntries(), [], 'nothing queued to fail again and again');
    });

    it('stops, and says why, when the folder was deleted for good', async () => {
        const { vault, drive } = await syncedThenClosed();
        for (const [uid, node] of [...drive.nodes]) {
            if (uid === SYNC_ROOT || node.parentUid === SYNC_ROOT) {
                drive.nodes.delete(uid);
            }
        }

        const { engine, settled } = await setup({ vault, drive });
        await settled();
        engine.pollNow();
        await settled();

        assert.equal(engine.getSummary().status, 'folder-missing');
        assert.match(engine.getSummary().lastError ?? '', /no longer exists/);
        assert.deepEqual(vault.notePaths(), ['a.md', 'b.md']);
    });

    it('notices the folder going to the trash while syncing, and carries on once it is restored', async () => {
        const { vault, drive, engine, settled } = await setup();
        vault.write('a.md', 'A');
        engine.onVaultChange('a.md');
        await settled();

        const root = drive.nodes.get(SYNC_ROOT)!;
        root.trashed = true;
        drive.emit(root);
        engine.pollNow();
        await settled();
        assert.equal(engine.getSummary().status, 'folder-missing');

        vault.write('a.md', 'A edited');
        engine.onVaultChange('a.md');
        await settled();
        assert.equal(drive.text('a.md'), 'A', 'held while the folder is missing');

        root.trashed = false;
        drive.emit(root);
        engine.pollNow();
        await settled();
        assert.equal(engine.getSummary().status, 'idle');
        assert.equal(drive.text('a.md'), 'A edited', 'the change made meanwhile goes up once it is back');
    });

    it('says why a path keeps failing, not only how often', async () => {
        const { vault, drive, engine, settled } = await setup();
        drive.duringNewFileUpload = () => {
            throw new Error('Parent folder is locked');
        };
        vault.write('a.md', 'A');
        engine.onVaultChange('a.md');
        await settled();

        const change = engine.pendingChanges().find((pending) => pending.path === 'a.md');
        assert.equal(change?.reason, 'retrying');
        assert.match(change?.detail ?? '', /^failed 1 time: Parent folder is locked; next try/);
    });
});

describe('SyncEngine — the device list', () => {
    const RECORD = `${DEVICES_FOLDER}/device-laptop.json`;

    function registryOn(drive: FakeDrive): DeviceRegistry {
        return new DeviceRegistry(new DriveIO(drive.client() as unknown as ProtonDriveClient, SILENT), SYNC_ROOT, SILENT);
    }

    it('never brings the list into the vault, nor takes it off Drive', async () => {
        const drive = new FakeDrive();
        drive.put(RECORD, '{"id":"laptop"}');
        const { vault, settled } = await setup({ drive });
        await settled();

        assert.equal(vault.read(RECORD), undefined);
        assert.equal(drive.text(RECORD), '{"id":"laptop"}');
    });

    it('leaves the list on Drive alone, even where an older version synced it and it is gone here', async () => {
        const drive = new FakeDrive();
        const node = drive.put(RECORD, 'v1');
        const { engine, state, settled } = await setup({ drive, start: false });
        // As a version from before the list left it: synced, and recorded.
        state.setSynced(RECORD, node.uid, 'file', {
            hash: await sha1Hex(new TextEncoder().encode('v1').buffer),
            size: 2,
            localMtime: 1,
            remoteRevisionUid: node.revision!.uid,
        });

        await engine.start(drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        await settled();
        assert.equal(drive.text(RECORD), 'v1', 'not read as deleted on this device');
    });

    it('passes changes to the list on instead of syncing them, without looking them up', async () => {
        const drive = new FakeDrive();
        let changes = 0;
        const { vault, engine, settled } = await setup({ drive, onDevicesChanged: () => changes++ });
        const registry = registryOn(drive);
        registry.knowFolder(drive.ensureFolderPath(DEVICES_FOLDER));
        engine.watchDevices(registry);
        const lookups = drive.lookups;

        drive.emit(drive.put(`${DEVICES_FOLDER}/request-me.json`, '{}'), DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(changes, 1);
        assert.equal(drive.lookups, lookups);
        assert.equal(vault.read(`${DEVICES_FOLDER}/request-me.json`), undefined);
    });

    it('learns where the list is when another device starts it', async () => {
        const drive = new FakeDrive();
        let changes = 0;
        const { engine, settled } = await setup({ drive, onDevicesChanged: () => changes++ });
        const registry = registryOn(drive);
        engine.watchDevices(registry);

        const folder = drive.ensureFolderPath(DEVICES_FOLDER);
        drive.emit(drive.nodes.get(folder)!, DriveEventType.NodeCreated);
        engine.pollNow();
        await settled();

        assert.equal(changes, 1);
        assert.equal(registry.takeChange({ nodeUid: 'file', parentNodeUid: folder }), true);
    });
});

describe('SyncEngine — recently deleted', () => {
    it('lists the vault’s files in Drive’s trash, newest first, and restores one into the vault', async () => {
        const vault = new MemoryVault();
        vault.write('old.md', 'old');
        vault.write('notes/new.md', 'new');
        vault.write('kept.md', 'kept');
        const { drive, engine, settled } = await setup({ vault });
        drive.autoEvents = true;
        drive.trash('old.md', 1_000);
        drive.trash('notes/new.md', 2_000);
        // Something else in the account's trash, outside the synced folder.
        drive.nodes.set('elsewhere', {
            uid: 'elsewhere',
            parentUid: VOLUME_ROOT,
            name: 'taxes.pdf',
            type: 'file',
            trashed: true,
            trashedAt: 3_000,
            history: [],
        });

        const items = await engine.recentlyDeleted();
        assert.deepEqual(
            items.map((item) => item.path),
            ['notes/new.md', 'old.md'],
        );

        await engine.restoreDeleted(items[1]);
        await settled();
        engine.pollNow();
        await settled();
        assert.equal(drive.text('old.md'), 'old');
        assert.deepEqual(
            (await engine.recentlyDeleted()).map((item) => item.path),
            ['notes/new.md'],
        );
    });

    it('places a file inside a trashed folder, and restores the folder with it', async () => {
        const vault = new MemoryVault();
        vault.write('projects/plan.md', 'plan');
        const { drive, engine } = await setup({ vault });
        drive.trash('projects/plan.md', 1_000);
        drive.trash('projects', 2_000);

        const [item] = await engine.recentlyDeleted();
        assert.equal(item.path, 'projects/plan.md');
        assert.equal(item.withFolder, 'projects');
        assert.deepEqual(item.restoreUids, [drive.trashedAt('projects')!.uid, drive.trashedAt('projects/plan.md')!.uid]);

        await engine.restoreDeleted(item);
        assert.equal(drive.text('projects/plan.md'), 'plan');
    });

    it('lists a folder trashed as a whole for itself', async () => {
        const vault = new MemoryVault();
        vault.write('archive/a.md', 'a');
        const { drive, engine } = await setup({ vault });
        drive.trash('archive', 1_000);

        const items = await engine.recentlyDeleted();
        assert.deepEqual(
            items.map((item) => [item.path, item.isFolder]),
            [['archive', true]],
        );
    });
});

describe('SyncEngine — a mass deletion on Drive', () => {
    const trashed = (drive: FakeDrive) => [...drive.nodes.values()].filter((node) => node.trashed).length;

    it('holds the deletes above the threshold, and runs them once approved', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 300; i++) {
            vault.write(`notes/note-${String(i).padStart(3, '0')}.md`, `note ${i}`);
        }
        const { drive, engine } = await setup({ vault });
        assert.equal(drive.notePaths().length, 300);

        // A folder that vanished outside Obsidian: an unmounted card, say.
        for (let i = 0; i < 200; i++) {
            vault.remove(`notes/note-${String(i).padStart(3, '0')}.md`);
        }
        await engine.syncNow();

        assert.equal(trashed(drive), 0, 'nothing was removed from Drive');
        const held = engine.getSummary().pendingMassDelete;
        assert.equal(held?.count, 200);
        assert.equal(held?.paths.length, 50, 'the list of paths stops at fifty');
        assert.equal(held?.paths[0], 'notes/note-000.md');

        // Not asked again by the next pass, which changes nothing.
        await engine.syncNow();
        assert.deepEqual(engine.getSummary().pendingMassDelete, held);
        assert.equal(trashed(drive), 0);

        await engine.approveMassDelete();

        assert.equal(trashed(drive), 200);
        assert.equal(drive.notePaths().length, 100);
        assert.equal(engine.getSummary().pendingMassDelete, undefined);
    });

    it('deletes as before when the guard is off', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 40; i++) {
            vault.write(`note-${i}.md`, `note ${i}`);
        }
        const { drive, engine } = await setup({ vault, settings: { massDeleteThreshold: 0 } });
        for (let i = 0; i < 30; i++) {
            vault.remove(`note-${i}.md`);
        }

        await engine.syncNow();

        assert.equal(trashed(drive), 30);
        assert.equal(drive.notePaths().length, 10);
        assert.equal(engine.getSummary().pendingMassDelete, undefined);
    });

    it('holds a batch of deletions reported as vault events, not as a walk', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 40; i++) {
            vault.write(`note-${i}.md`, `note ${i}`);
        }
        const { drive, engine, settled } = await setup({ vault });

        // The card is gone and Obsidian reports each note as deleted, all in
        // one tick.
        for (let i = 0; i < 30; i++) {
            vault.remove(`note-${i}.md`);
            engine.onVaultChange(`note-${i}.md`);
        }
        await settled();

        assert.equal(trashed(drive), 0, 'no batch of deletes went through unasked');
        assert.equal(engine.getSummary().pendingMassDelete?.count, 30);
    });

    it('brings the held files back instead, when told to keep them on Drive', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 40; i++) {
            vault.write(`note-${i}.md`, `note ${i}`);
        }
        const { drive, engine } = await setup({ vault });
        for (let i = 0; i < 30; i++) {
            vault.remove(`note-${i}.md`);
        }
        await engine.syncNow();
        assert.equal(engine.getSummary().pendingMassDelete?.count, 30);

        await engine.denyMassDelete();

        assert.equal(trashed(drive), 0);
        assert.equal(vault.notePaths().length, 40, 'every note is back in the vault');
        assert.equal(vault.read('note-7.md'), 'note 7');

        await engine.syncNow();
        assert.equal(trashed(drive), 0, 'and the next pass removes nothing');
        assert.equal(engine.getSummary().pendingMassDelete, undefined);
    });

    it('keeps a full pass’s hold when an unrelated edit is synced', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 300; i++) {
            vault.write(`notes/note-${String(i).padStart(3, '0')}.md`, `note ${i}`);
        }
        const { drive, engine, settled } = await setup({ vault });
        for (let i = 0; i < 200; i++) {
            vault.remove(`notes/note-${String(i).padStart(3, '0')}.md`);
        }
        await engine.syncNow();
        assert.equal(engine.getSummary().pendingMassDelete?.count, 200);

        // An edit somewhere else, which is an incremental pass of its own: it
        // sees one path, and cannot describe the deletions the full pass saw.
        vault.write('notes/unrelated.md', 'an edit elsewhere');
        engine.onVaultChange('notes/unrelated.md');
        await settled();

        assert.equal(engine.getSummary().pendingMassDelete?.count, 200, 'the hold still stands');
        assert.equal(trashed(drive), 0);

        await engine.approveMassDelete();
        assert.equal(trashed(drive), 200, 'and approving it still removes them');
    });

    it('counts deletions across incremental batches, not one batch at a time', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 80; i++) {
            vault.write(`note-${String(i).padStart(2, '0')}.md`, `note ${i}`);
        }
        const { drive, engine, settled } = await setup({ vault, settings: { massDeleteThreshold: 25 } });

        // A folder evicted file by file: five batches of twelve, with a gap
        // between them, none of which is over the threshold on its own.
        for (let batch = 0; batch < 5; batch++) {
            for (let i = 0; i < 12; i++) {
                const path = `note-${String(batch * 12 + i).padStart(2, '0')}.md`;
                vault.remove(path);
                engine.onVaultChange(path);
            }
            await settled();
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        // The batches before the total crossed the threshold went through;
        // from there the deletions are held, rather than each batch being
        // judged on its own twelve and let past.
        const gone = trashed(drive);
        assert.equal(gone, 24, 'the first two batches were under the threshold together');
        assert.equal(engine.getSummary().pendingMassDelete?.count, 60 - gone, 'the rest are held');

        await engine.approveMassDelete();
        assert.equal(trashed(drive), 60, 'and approving them removes every one that was left');
    });

    it('does not count a folder that still holds files it would not delete', async () => {
        const vault = new MemoryVault();
        vault.write('Archive/a.md', 'a');
        const drive = new FakeDrive();
        drive.put('Archive/secret.md', 'not for this device');
        const { engine } = await setup({
            vault,
            drive,
            settings: { massDeleteThreshold: 1, excludePatterns: ['Archive/secret.md'] },
        });
        assert.equal(drive.text('Archive/secret.md'), 'not for this device');

        // The folder and the one file in it went from the vault; the excluded
        // file stays on Drive, so the folder can never be removed.
        vault.remove('Archive/a.md');
        vault.remove('Archive');
        await engine.syncNow();

        assert.equal(drive.at('Archive/secret.md')?.trashed, false, 'the excluded file stays on Drive');
        assert.equal(engine.getSummary().pendingMassDelete, undefined, 'nothing is held that could not be carried out');
        assert.equal(drive.at('Archive/a.md'), undefined, 'the file that was deleted here went with it');
    });
});

describe('SyncEngine — stopping', () => {
    it('aborts the pass of the moment, and drops the state write it would have made', async () => {
        const vault = new ScriptedVault();
        vault.write('a.md', 'one');
        const { drive, engine, state } = await setup({ vault });
        assert.equal(drive.text('a.md'), 'one');

        // Count the flushes, not the writes: a flush that is skipped is the fix,
        // and the two would otherwise coalesce into the same single write.
        const flushes: string[] = [];
        const flushing = state.flush.bind(state);
        state.flush = () => {
            flushes.push('flush');
            return flushing();
        };

        vault.write('a.md', 'two');
        const gate = vault.holdRead('a.md');
        const pass = engine.syncNow();
        await gate.entered;
        assert.equal(engine.getSummary().status, 'syncing');

        const stopping = engine.stop();
        gate.release();
        await Promise.all([pass, stopping]);

        assert.equal(flushes.length, 1, 'only stop wrote the state; the pass it stopped did not');
        assert.equal(engine.isConnected(), false);

        // Nothing is still running behind the stop.
        const writes = drive.uploadLog.length;
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(drive.uploadLog.length, writes);
        assert.equal(flushes.length, 1);
    });

    it('keeps the abort signal alive, so transfers started later see it', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { engine } = await setup({ vault });

        await engine.stop();

        const signal = (engine as unknown as { abortController: AbortController | null }).abortController?.signal;
        assert.ok(signal, 'the controller is still there');
        assert.equal(signal.aborted, true);
    });

    it('does not run a pass that was queued before the stop', async () => {
        const vault = new ScriptedVault();
        vault.write('a.md', 'one');
        const { drive, engine } = await setup({ vault });

        // One pass is under way, hashing a.md; a second is queued behind it
        // and would upload the note written meanwhile.
        const gate = vault.holdRead('a.md');
        vault.write('a.md', 'two');
        const first = engine.syncNow();
        await gate.entered;
        vault.write('new.md', 'written after the stop was asked for');
        const second = engine.syncNow();
        const stopping = engine.stop();
        gate.release();
        await Promise.all([first, second, stopping]);

        assert.equal(drive.at('new.md'), undefined, 'the pass queued before the stop never ran');
        assert.equal(engine.isConnected(), false);
    });

    it('does not report a status from the start a stop interrupted', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const drive = new FakeDrive();
        const { engine } = await setup({ vault, drive, start: false, settings: { syncOnStartup: false } });
        const client = drive.client() as unknown as ProtonDriveClient;

        const gate = holdNodeLookup(client);
        const starting = engine.start(client, SYNC_ROOT);
        await gate.entered;
        const stopping = engine.stop();
        gate.release();
        await Promise.all([starting, stopping]);

        assert.notEqual(engine.getSummary().status, 'idle', 'the start did not claim the engine was ready after the stop');
        assert.equal(engine.isConnected(), false);
    });

    it('runs a start asked for after a stop, with the client it was given', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const firstDrive = new FakeDrive();
        const secondDrive = new FakeDrive();
        secondDrive.put('from-second.md', 'the second client');
        const { engine } = await setup({ vault, drive: firstDrive, start: false, settings: { syncOnStartup: false } });

        const firstClient = firstDrive.client() as unknown as ProtonDriveClient;
        const gate = holdNodeLookup(firstClient);
        const first = engine.start(firstClient, SYNC_ROOT);
        await gate.entered;
        const stopping = engine.stop();

        // Asked for while the first start is still unwinding: it is a start of
        // its own, not a join of the one the stop belongs to.
        const secondClient = secondDrive.client() as unknown as ProtonDriveClient;
        const second = engine.start(secondClient, SYNC_ROOT);
        gate.release();
        await Promise.all([first, stopping, second]);

        assert.equal(engine.isConnected(), true);
        await engine.syncNow();
        assert.equal(vault.read('from-second.md'), 'the second client', 'the second start is the one in force');
    });
});

describe('SyncEngine — a folder deleted on Drive', () => {
    it('confirms each child is gone before deleting it here', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        vault.write('Old/b.md', 'b');
        const { drive, engine, state } = await setup({ vault });

        // b.md was moved out of the folder a moment before the folder went to
        // the trash; only the folder's own event arrives.
        const folder = drive.at('Old')!;
        drive.at('Old/b.md')!.parentUid = SYNC_ROOT;
        drive.trash('Old', 5_000);
        drive.emit(folder, DriveEventType.NodeDeleted);

        engine.pollNow();
        await new Promise((resolve) => setTimeout(resolve, 50));

        assert.equal(vault.read('Old/a.md'), undefined, 'the file the trash took is gone here too');
        assert.equal(vault.read('Old/b.md'), 'b', 'the file that was moved out is kept');
        assert.equal(state.get('Old/b.md')?.nodeUid, drive.at('b.md')?.uid, 'and its record still points at it');
    });
});

describe('SyncEngine — a listed file with no revision to read', () => {
    it('keeps it, rather than taking it for a remote delete', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { drive, engine } = await setup({ vault });

        // An upload that never finished: Drive lists the node, and serves no
        // revision of it.
        drive.at('note.md')!.revision = undefined;

        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'text');
        assert.deepEqual(drive.notePaths(), ['note.md']);
    });
});

describe('SyncEngine — one item failing', () => {
    it('records the file it could not rename here, and syncs the rest', async () => {
        const vault = new ScriptedVault();
        vault.write('a.md', 'a');
        vault.write('b.md', 'b');
        const { drive, engine, state } = await setup({ vault });

        drive.at('a.md')!.name = 'a2.md';
        drive.at('b.md')!.name = 'b2.md';
        // The first rename fails as a locked file does on Windows.
        vault.failRename = 'a.md';

        await engine.syncNow();

        assert.equal(engine.getSummary().status, 'idle', 'the pass finished');
        assert.deepEqual(vault.notePaths(), ['a2.md', 'b2.md'], 'the file after the failure was still followed');
        assert.ok(state.pendingRetries().includes('a.md'), 'and the one that failed is queued for a retry');
    });
});

describe('SyncEngine — a folder that could not be removed from Drive', () => {
    it('keeps it queued, and removes it on the next pass', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        const drive = new FakeDrive();
        const { engine, state, settled } = await setup({ vault, drive, start: false });
        const client = drive.client() as unknown as ProtonDriveClient;
        await engine.start(client, SYNC_ROOT);
        const folder = drive.at('Old')!;

        // The folder's removal fails the first time, as a dropped connection
        // makes it; the file inside it goes first, as usual.
        const trashNodes = (client as unknown as { trashNodes(uids: string[]): AsyncGenerator<unknown> }).trashNodes;
        let failing: string | null = folder.uid;
        (client as unknown as { trashNodes: unknown }).trashNodes = async function* (uids: string[]) {
            if (failing !== null && uids.includes(failing)) {
                failing = null;
                throw new Error('network down');
            }
            yield* trashNodes(uids);
        };

        vault.remove('Old/a.md');
        engine.onVaultChange('Old/a.md');
        vault.remove('Old');
        engine.onVaultFolderDelete('Old');
        await settled();

        assert.equal(folder.trashed, false, 'the folder is still on Drive');
        assert.ok(state.pendingRetries().includes('Old'), 'and it is queued for another attempt');

        await engine.syncPath('Old');

        assert.equal(folder.trashed, true, 'the retry removed it');
    });
});

describe('SyncEngine — starting twice', () => {
    it('joins the start already under way', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { drive, engine } = await setup({ vault, start: false });
        const client = drive.client() as unknown as ProtonDriveClient;

        const first = engine.start(client, SYNC_ROOT);
        const second = engine.start(client, SYNC_ROOT);
        assert.equal(second, first, 'the second start is the first one, not another');

        await Promise.all([first, second]);

        assert.equal(drive.uploadLog.filter((name) => name === 'note.md').length, 1, 'uploaded once');
        assert.equal(engine.getSummary().status, 'idle');
    });
});

describe('SyncEngine — what the panel is asked for', () => {
    it('reuses the pending list until the state behind it changes', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { engine, state } = await setup({ vault });

        const first = engine.pendingChanges();
        assert.equal(engine.pendingChanges(), first, 'the same list, not a copy of it');

        state.setConflict('note.md', { detectedAt: Date.now(), reason: 'both-modified' });
        const next = engine.pendingChanges();

        assert.notEqual(next, first);
        assert.deepEqual(
            next.map((change) => [change.path, change.reason]),
            [['note.md', 'conflict']],
        );
    });

    it('does not report a state it has already reported', async () => {
        const vault = new MemoryVault();
        const reported: SyncSummary[] = [];
        const { drive, engine, settled } = await setup({ vault, onChange: (summary) => reported.push(summary) });
        await engine.syncNow();

        // The synced folder goes to the trash: every check finds it missing.
        drive.trash('', 1_000);
        drive.nodes.get(SYNC_ROOT)!.trashed = true;
        await engine.syncNow();
        assert.equal(engine.getSummary().status, 'folder-missing');

        reported.length = 0;
        engine.pollNow();
        await settled();
        engine.pollNow();
        await settled();

        assert.deepEqual(reported, [], 'nothing changed, so nothing was re-rendered');
    });

    it('does not walk the config folder on every check', async () => {
        const vault = new ScriptedVault();
        vault.write('.obsidian/app.json', '{}');
        const { engine, settled } = await setup({ vault });
        await settled();

        const walks = () => vault.listed.filter((folder) => folder === '.obsidian').length;
        const before = walks();
        engine.pollNow();
        await settled();
        const afterOne = walks();
        engine.pollNow();
        await settled();

        assert.ok(afterOne >= before, 'the first check may look');
        assert.equal(walks(), afterOne, 'the next one does not, since nothing changed');
    });
});

describe('SyncEngine — a file moved on Drive into an excluded path', () => {
    it('takes the vault copy with it, instead of uploading it again', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { drive, engine } = await setup({ vault, settings: { excludePatterns: ['Private/note.md'] } });
        assert.equal(drive.text('note.md'), 'text');

        // Another device moves it where this one does not sync.
        drive.at('note.md')!.parentUid = drive.ensureFolderPath('Private');

        await engine.syncNow();

        assert.deepEqual(vault.notePaths(), [], 'the vault copy is gone');
        assert.equal(drive.text('Private/note.md'), 'text', 'and it is still on Drive, where it was moved');

        await engine.syncNow();
        assert.deepEqual(drive.notePaths(), ['Private/note.md'], 'the old name does not come back');
    });

    it('keeps a local edit of a file moved into an excluded path, since nowhere else has it', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'text');
        const { drive, engine } = await setup({ vault, settings: { excludePatterns: ['Private/note.md'] } });

        vault.write('note.md', 'text, edited here');
        drive.at('note.md')!.parentUid = drive.ensureFolderPath('Private');

        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'text, edited here', 'the edit stays in the vault');
        await engine.syncNow();
        assert.equal(drive.text('note.md'), 'text, edited here', 'and goes up as a file of its own');
    });
});

describe('SyncEngine — a recorded file that grew past the device limit, then was renamed', () => {
    it('leaves the node where it is instead of trashing it as a local deletion', async () => {
        const vault = new LimitVault();
        vault.write('big.bin', 'the bytes');
        const drive = new FakeDrive();
        drive.put('big.bin', 'the bytes');
        const { engine, state } = await setup({ vault, drive, settings: { maxFileSizeMb: 100 } });
        const node = drive.at('big.bin')!;
        // Recorded by an earlier sync: it was read here then, and its Drive
        // revision has not moved since.
        state.setSynced('big.bin', node.uid, 'file', {
            hash: node.revision!.sha1,
            size: 300 * 1024 * 1024,
            localMtime: vault.files.get('big.bin')!.mtime,
            remoteRevisionUid: node.revision!.uid,
        });

        // It grew past what this device will read, and was renamed here.
        vault.tooLarge.add('big.bin');
        vault.rename('big.bin', 'renamed.bin');
        vault.tooLarge.add('renamed.bin');

        await engine.syncNow();

        assert.equal(node.trashed, false, 'the node was not put in Drive’s trash');
        assert.equal(drive.at('big.bin')?.uid, node.uid, 'it is still at its old path there');
        assert.equal(engine.getSummary().status, 'idle', 'the pass finished');
        assert.equal(vault.read('renamed.bin'), 'the bytes', 'the file is still in the vault');
        assert.ok(
            engine.pendingChanges().some((change) => change.path === 'renamed.bin' && change.reason === 'too-large'),
            'the new name is held as too large, and said so',
        );
    });
});

describe('SyncEngine — an over-limit file moved on Drive where this device does not sync', () => {
    it('keeps it here, notes the failure, and finishes the pass', async () => {
        const vault = new LimitVault();
        vault.write('big.bin', 'the bytes');
        const drive = new FakeDrive();
        drive.put('big.bin', 'the bytes');
        const { engine, state } = await setup({
            vault,
            drive,
            settings: { maxFileSizeMb: 100, excludePatterns: ['Private/'] },
        });
        const node = drive.at('big.bin')!;
        state.setSynced('big.bin', node.uid, 'file', {
            hash: node.revision!.sha1,
            size: 300 * 1024 * 1024,
            localMtime: vault.files.get('big.bin')!.mtime,
            remoteRevisionUid: node.revision!.uid,
        });
        vault.tooLarge.add('big.bin');

        // Another device moved it somewhere this one does not sync.
        node.parentUid = drive.ensureFolderPath('Private');
        vault.write('later.md', 'written in the same pass');
        engine.onVaultChange('later.md');

        await engine.syncNow();

        assert.equal(engine.getSummary().status, 'idle', 'the pass finished rather than unwinding');
        assert.equal(vault.read('big.bin'), 'the bytes', 'the file stays in the vault');
        assert.ok(state.pendingRetries().includes('big.bin'), 'and it is queued for another attempt');
        assert.equal(drive.text('later.md'), 'written in the same pass', 'the rest of the pass still synced');
    });
});

describe('SyncEngine — a file moved out just before its folder was trashed', () => {
    it('keeps it on a full walk, while the file the trash took goes', async () => {
        const vault = new MemoryVault();
        vault.write('Old/a.md', 'a');
        vault.write('Old/b.md', 'b');
        const { drive, engine } = await setup({ vault });
        const moved = drive.at('Old/b.md')!;

        // b.md was moved out a moment before Old went to the trash, so the
        // listing has no Old and, from inside it, no b.md either.
        moved.parentUid = VOLUME_ROOT;
        drive.trash('Old', 5_000);

        await engine.syncNow();

        assert.equal(vault.read('Old/a.md'), undefined, 'the file the trash took is gone here too');
        assert.equal(vault.read('Old/b.md'), 'b', 'the file that was moved out is kept');
        assert.equal(moved.trashed, false);
        assert.equal(engine.getSummary().status, 'idle', 'the pass finished');
    });

    it('takes the files of a folder inside it along, when nothing was moved out', async () => {
        const vault = new MemoryVault();
        vault.write('Old/Sub/c.md', 'c');
        const { drive, engine } = await setup({ vault });

        drive.trash('Old', 5_000);
        await engine.syncNow();

        assert.equal(vault.read('Old/Sub/c.md'), undefined, 'nothing inside the trashed folder is kept');
        assert.equal(vault.folders.has('Old'), false);
    });
});

describe('SyncEngine — a one-sided conflict policy that still keeps the loser', () => {
    it('keeps a copy of the local edit when prefer-remote is chosen with copies off', async () => {
        const vault = new MemoryVault();
        vault.write('note.md', 'the local version');
        const { drive, engine } = await setup({
            vault,
            settings: { conflictPolicy: 'prefer-remote', keepConflictCopies: false },
        });

        // Edited here, and on another device, since the last sync.
        vault.write('note.md', 'the local version, edited here');
        drive.put('note.md', 'the remote version');

        await engine.syncNow();

        assert.equal(vault.read('note.md'), 'the remote version', 'the remote revision keeps the name');
        const copy = vault.notePaths().find((path) => path !== 'note.md');
        assert.ok(copy, 'the local edit is still here, under a name of its own');
        assert.equal(vault.read(copy!), 'the local version, edited here');
    });
});


describe('SyncEngine — a folder taken out of scope and brought back', () => {
    async function syncedArchive() {
        const vault = new MemoryVault();
        vault.write('Archive/a.md', 'A');
        vault.write('Archive/Deep/b.md', 'B');
        vault.write('note.md', 'stays');
        const made = await setup({ vault });
        await made.settled();
        assert.deepEqual(made.drive.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'note.md']);
        const setExcludes = async (patterns: string[]) => {
            made.settings.excludePatterns = patterns;
            made.engine.updateSettings(made.settings);
            await made.settled();
        };
        return { ...made, setExcludes };
    }

    it('leaves Drive and the vault alone when a synced folder is excluded', async () => {
        const { vault, drive, engine, setExcludes } = await syncedArchive();
        await setExcludes(['Archive/']);
        await engine.syncNow();

        assert.deepEqual(drive.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'note.md']);
        assert.equal(drive.at('Archive/a.md')?.trashed, false);
        assert.deepEqual(vault.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'note.md']);
    });

    it('downloads files again instead of trashing them when the local copies went while excluded', async () => {
        const { vault, drive, engine, setExcludes } = await syncedArchive();
        await setExcludes(['Archive/']);

        // Deleted by hand, in a file manager, while the folder was out of scope.
        vault.remove('Archive');
        await engine.syncNow();

        await setExcludes([]);
        await engine.syncNow();

        assert.equal(drive.at('Archive/a.md')?.trashed, false, 'still on Drive');
        assert.equal(drive.at('Archive/Deep/b.md')?.trashed, false, 'still on Drive');
        assert.equal(drive.at('Archive/Deep')?.trashed, false, 'the folder too');
        assert.equal(vault.read('Archive/a.md'), 'A', 'and back in the vault');
        assert.equal(vault.read('Archive/Deep/b.md'), 'B');
    });

    it('forgets the stale records even when the pass that follows is held on mobile data', async () => {
        let metered = false;
        const vault = new MemoryVault();
        vault.write('Archive/a.md', 'A');
        vault.write('note.md', 'stays');
        const { drive, engine, settings, state, settled } = await setup({
            vault,
            settings: { wifiOnly: true },
            environment: { isMobile: true, isMetered: () => metered },
        });
        await settled();
        settings.excludePatterns = ['Archive/'];
        engine.updateSettings(settings);
        await settled();
        vault.remove('Archive');

        // Included again while on mobile data: the full sync is deferred, and
        // so is the batch a vault event starts.
        metered = true;
        settings.excludePatterns = [];
        engine.updateSettings(settings);
        await settled();
        await engine.syncPath('Archive/a.md');
        assert.equal(state.get('Archive/a.md'), undefined, 'forgotten by the held batch, not left for a later one');
        assert.equal(drive.at('Archive/a.md')?.trashed, false);

        metered = false;
        await engine.syncNow();
        assert.equal(drive.at('Archive/a.md')?.trashed, false, 'still on Drive');
        assert.equal(vault.read('Archive/a.md'), 'A', 'and back in the vault');
    });

    it('follows a Drive edit made while the folder was excluded, without a conflict', async () => {
        const { vault, drive, conflicts, setExcludes } = await syncedArchive();
        await setExcludes(['Archive/']);
        drive.put('Archive/a.md', 'A, edited elsewhere');
        await setExcludes([]);

        assert.equal(vault.read('Archive/a.md'), 'A, edited elsewhere');
        assert.deepEqual(conflicts, []);
        assert.deepEqual(vault.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'note.md']);
    });

    it('uploads a local edit made while the folder was excluded once it is back', async () => {
        const { vault, drive, conflicts, setExcludes } = await syncedArchive();
        await setExcludes(['Archive/']);
        vault.write('Archive/a.md', 'A, edited here');
        await setExcludes([]);

        assert.equal(drive.text('Archive/a.md'), 'A, edited here');
        assert.deepEqual(conflicts, []);
    });
});

describe('SyncEngine — removing the local copies of an excluded folder', () => {
    async function excludedArchive() {
        const vault = new MemoryVault();
        vault.write('Archive/a.md', 'A');
        vault.write('Archive/Deep/b.md', 'B');
        vault.write('Archive/edited.md', 'before');
        vault.write('note.md', 'stays');
        const made = await setup({ vault });
        await made.settled();
        const setExcludes = async (patterns: string[]) => {
            made.settings.excludePatterns = patterns;
            made.engine.updateSettings(made.settings);
            await made.settled();
        };
        await setExcludes(['Archive/']);
        return { ...made, setExcludes };
    }

    it('removes only this device’s copies, and nothing on Drive', async () => {
        const { vault, drive, engine } = await excludedArchive();

        const result = await engine.removeLocalCopies(['Archive']);
        await engine.syncNow();

        assert.deepEqual(result, { removed: 3, kept: 0 });
        assert.deepEqual(vault.notePaths(), ['note.md']);
        assert.equal(vault.folders.has('Archive'), false, 'the emptied folder goes too');
        assert.deepEqual(drive.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'Archive/edited.md', 'note.md']);
        for (const path of ['Archive', 'Archive/Deep', 'Archive/a.md', 'Archive/Deep/b.md', 'Archive/edited.md']) {
            assert.equal(drive.at(path)?.trashed, false, `${path} is still on Drive`);
        }
    });

    it('keeps a file that was edited here or never reached Drive, since nowhere else has it', async () => {
        const { vault, drive, engine } = await excludedArchive();
        vault.write('Archive/edited.md', 'after, only here');
        vault.write('Archive/new.md', 'never uploaded');

        const result = await engine.removeLocalCopies(['Archive']);

        assert.deepEqual(result, { removed: 2, kept: 2 });
        assert.deepEqual(vault.notePaths(), ['Archive/edited.md', 'Archive/new.md', 'note.md']);
        assert.equal(drive.text('Archive/edited.md'), 'before', 'Drive is untouched');
    });

    it('brings the folder back through a normal download when it is included again', async () => {
        const { vault, drive, engine, conflicts, setExcludes } = await excludedArchive();
        await engine.removeLocalCopies(['Archive']);
        drive.put('Archive/a.md', 'A, edited elsewhere');

        await setExcludes([]);
        await engine.syncNow();

        assert.equal(vault.read('Archive/a.md'), 'A, edited elsewhere');
        assert.equal(vault.read('Archive/Deep/b.md'), 'B');
        assert.equal(vault.read('Archive/edited.md'), 'before');
        assert.deepEqual(conflicts, []);
        assert.deepEqual(drive.notePaths(), ['Archive/Deep/b.md', 'Archive/a.md', 'Archive/edited.md', 'note.md']);
    });

    it('keeps an edited file’s edit when the folder is included again', async () => {
        const { vault, drive, engine, conflicts, setExcludes } = await excludedArchive();
        vault.write('Archive/edited.md', 'after, only here');
        await engine.removeLocalCopies(['Archive']);

        await setExcludes([]);
        await engine.syncNow();

        assert.equal(drive.text('Archive/edited.md'), 'after, only here');
        assert.deepEqual(conflicts, []);
    });

    it('refuses a folder that is still being synced', async () => {
        const { vault, drive, engine } = await excludedArchive();
        vault.write('Work/w.md', 'W');
        await engine.syncNow();

        const result = await engine.removeLocalCopies(['Work', '']);
        await engine.syncNow();

        assert.deepEqual(result, { removed: 0, kept: 0 });
        assert.equal(vault.read('Work/w.md'), 'W');
        assert.equal(vault.read('note.md'), 'stays');
        assert.equal(drive.text('Work/w.md'), 'W');
    });

    it('stays under the mass-deletion guard: nothing is held or trashed for a large folder', async () => {
        const vault = new MemoryVault();
        for (let i = 0; i < 40; i++) {
            vault.write(`Big/${i}.md`, `note ${i}`);
        }
        const { drive, engine, settings, settled } = await setup({ vault, settings: { massDeleteThreshold: 5 } });
        await settled();
        settings.excludePatterns = ['Big/'];
        engine.updateSettings(settings);
        await settled();

        assert.deepEqual(await engine.removeLocalCopies(['Big']), { removed: 40, kept: 0 });
        settings.excludePatterns = [];
        engine.updateSettings(settings);
        await settled();
        await engine.syncNow();

        assert.equal(engine.pendingMassDelete(), undefined, 'nothing waits for a decision');
        assert.equal(drive.notePaths().length, 40, 'every file is still on Drive');
        assert.equal(vault.notePaths().length, 40, 'and back in the vault');
    });
});
