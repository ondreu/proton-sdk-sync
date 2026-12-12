import { App, debounce, Notice, Platform, PluginSettingTab, type Setting, type SettingDefinitionItem } from 'obsidian';

import type ProtonDriveSyncPlugin from '../main';
import { MIN_POLL_SECONDS } from '../settings';
import { MAX_SHARE_EXPIRY_DAYS } from '../sync/pdfShare';
import { describeSkipped, excludedTotals, folderTotals, splitExcludePatterns } from '../sync/folderSelection';
import { checkExcludePatterns, conflictCopyInfo, PathFilter } from '../sync/paths';
import type { ConflictPolicy } from '../sync/types';
import { setLogShowsNames, type LogLevel } from '../util/logger';
import { ConflictsModal } from './conflictsModal';
import { ConfirmModal } from './confirmModal';
import { FolderPickerModal } from './folderPickerModal';
import { SignInModal } from './signInModal';
import { VaultFolderModal } from './vaultFolderModal';
import { getRuntime } from '../runtime';

export const CONFLICT_POLICIES: Record<ConflictPolicy, string> = {
    'keep-both': 'Keep both versions',
    merge: 'Merge the changes, keep both if they overlap (recommended)',
    'prefer-newest': 'Keep whichever was edited last',
    'prefer-local': 'Keep this device’s version',
    'prefer-remote': 'Keep the Drive version',
    manual: 'Ask me each time',
};

const CONFLICT_POLICY_HELP: Record<ConflictPolicy, string> = {
    'keep-both':
        'This device’s version keeps its filename; the other is saved beside it as a conflict copy. ' +
        'Both are synced everywhere, so nothing is lost.',
    merge:
        'Combines edits made to different parts of a note, even different words of the same line, the usual ' +
        'case when a device has been offline. ' +
        'Needs the previous version, which is fetched from Drive’s revision history. ' +
        'Falls back to keeping both when the edits overlap, when the file is not text, or when the ' +
        'previous revision is no longer available.',
    'prefer-newest':
        'Uses the modification times. Files uploaded by clients that recorded no modification time fall ' +
        'back to keeping both.',
    'prefer-local': 'The Drive version is saved as a conflict copy unless you turn copies off below.',
    'prefer-remote': 'This device’s version is saved as a conflict copy unless you turn copies off below.',
    manual: 'Nothing is written until you choose. Conflicted files are skipped by the sync in the meantime.',
};

const PIN_LOCK_OPTIONS: Record<string, string> = {
    '0': 'Every time Obsidian opens',
    '1': 'After 1 minute away',
    '5': 'After 5 minutes away',
    '10': 'After 10 minutes away',
    '30': 'After 30 minutes away',
    '60': 'After 1 hour away',
};

const LOG_LEVELS: Record<LogLevel, string> = {
    debug: 'Debug (verbose)',
    info: 'Info',
    warn: 'Warnings',
    error: 'Errors only',
};

export class ProtonDriveSyncSettingsTab extends PluginSettingTab {
    constructor(
        app: App,
        private readonly plugin: ProtonDriveSyncPlugin,
    ) {
        super(app, plugin);
    }

    /**
     * Declarative, so every setting is reachable from Obsidian's settings
     * search. Rebuilt on each open and on `update()`, which is why values that
     * only feed a description (sign-in state, folder, conflict count) are read
     * here rather than cached.
     */
    override getSettingDefinitions(): SettingDefinitionItem[] {
        return [
            this.accountGroup(),
            this.folderGroup(),
            this.syncingGroup(),
            this.devicesGroup(),
            this.conflictsGroup(),
            this.scopeGroup(),
            this.exportGroup(),
            this.mobileGroup(),
            this.advancedGroup(),
            this.logGroup(),
            this.maintenanceGroup(),
        ];
    }

    override getControlValue(key: string): unknown {
        if (key === 'excludePatterns') {
            return this.plugin.settings.excludePatterns.join('\n');
        }
        if (key === 'uploadDebounceMs') {
            // Seconds read better than milliseconds; the setting keeps
            // milliseconds, so saved values carry over unchanged.
            return this.plugin.settings.uploadDebounceMs / 1000;
        }
        if (key === 'pinLockAfterMinutes') {
            // Dropdown values are strings.
            return String(this.plugin.settings.pinLockAfterMinutes);
        }
        return (this.plugin.settings as Record<string, unknown>)[key];
    }

    override async setControlValue(key: string, value: unknown): Promise<void> {
        if (key === 'uploadDebounceMs') {
            value = Math.round(Number(value) * 1000);
        }
        if (key === 'logShowsNames') {
            const shows = Boolean(value);
            this.plugin.settings.logShowsNames = shows;
            // Applies to the logger already handed out, not only to the next
            // start.
            setLogShowsNames(shows);
            await this.plugin.saveSettings();
            return;
        }
        if (key === 'pinLockAfterMinutes') {
            this.plugin.settings.pinLockAfterMinutes = Number(value);
            await this.plugin.saveSettings();
            await this.plugin.onPinLockAfterChanged();
            return;
        }
        if (key === 'paused') {
            await this.plugin.setPaused(Boolean(value));
            // Resuming can be declined at the first-sync preview, leaving the
            // plugin paused after all; show what actually happened.
            this.update();
            return;
        }
        if (key === 'excludePatterns') {
            this.plugin.settings.excludePatterns = String(value)
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean);
            this.saveExclusions();
            return;
        }
        (this.plugin.settings as Record<string, unknown>)[key] = value;
        // Through the plugin rather than straight to disk, so the engine and
        // the logger pick the change up.
        await this.plugin.saveSettings();
        if (key === 'conflictPolicy' || key === 'syncObsidianConfig') {
            // The policy's description and the copies toggle depend on it, as
            // do the plugin code/settings toggles on the config switch.
            this.update();
        }
    }

    /**
     * Saved once typing pauses. A changed exclusion list starts a full sync,
     * and saving on every keystroke would queue one per character.
     */
    private readonly saveExclusions = debounce(() => void this.plugin.saveSettings(), 1000, true);

    // -- account -----------------------------------------------------------

    private accountGroup(): SettingDefinitionItem {
        const signedIn = getRuntime().session.isSignedIn();
        const locked = this.plugin.locked;
        const email = getRuntime().session.accountEmail;

        return {
            type: 'group',
            heading: 'Account',
            items: [
                {
                    name: 'Proton account',
                    desc: locked
                        ? 'Signed in, and locked with your PIN. Unlock to start syncing.'
                        : signedIn
                          ? `Signed in as ${email ?? 'your Proton account'}.`
                          : 'Sign in through Proton in your browser. This plugin never sees your password.',
                    aliases: ['sign in', 'sign out', 'login', 'logout'],
                    render: (setting) => {
                        setting.addButton((button) => {
                            if (locked) {
                                button
                                    .setButtonText('Unlock')
                                    .setCta()
                                    .onClick(async () => {
                                        await this.plugin.connect();
                                        this.update();
                                    });
                                return;
                            }
                            if (signedIn) {
                                button.setButtonText('Sign out').onClick(async () => {
                                    await this.plugin.signOut();
                                    this.update();
                                });
                                return;
                            }
                            button
                                .setButtonText('Sign in')
                                .setCta()
                                .onClick(() => {
                                    new SignInModal(this.app, this.plugin, () => {
                                        void this.plugin.onSignedIn().then(() => this.update());
                                    }).open();
                                });
                        });
                    },
                },
                {
                    name: 'PIN',
                    desc: this.plugin.pinEnabled
                        ? 'Set. Obsidian asks for it when it starts, and your Proton sign-in is stored encrypted with it.'
                        : 'Not set. Anyone using this device while it is unlocked could copy your Proton sign-in ' +
                          'from Obsidian’s keychain. A PIN stores it encrypted, and is asked for when Obsidian starts.',
                    aliases: ['lock', 'password', 'security', 'passcode'],
                    visible: signedIn && !locked,
                    render: (setting) => {
                        const refresh = () => this.update();
                        if (!this.plugin.pinEnabled) {
                            setting.addButton((button) =>
                                button
                                    .setButtonText('Set up PIN')
                                    .onClick(() => this.plugin.managePin('set', refresh)),
                            );
                            return;
                        }
                        setting
                            .addButton((button) =>
                                button.setButtonText('Change').onClick(() => this.plugin.managePin('change', refresh)),
                            )
                            .addButton((button) =>
                                button
                                    .setButtonText('Remove')
                                    .setDestructive()
                                    .onClick(() => this.plugin.managePin('remove', refresh)),
                            );
                    },
                },
                {
                    name: 'Ask for the PIN',
                    desc:
                        'After a time without using Obsidian, the PIN is asked for again and syncing waits until it is ' +
                        'entered. With a time limit, reopening Obsidian within it does not ask either, which means the ' +
                        'unlocked key is kept in Obsidian’s keychain until the limit runs out. Meanwhile anyone using ' +
                        'this device could take your sign-in as if there were no PIN, and if Obsidian stays closed the key ' +
                        'stays there until it next runs. "Every time Obsidian opens" never keeps it.',
                    aliases: ['lock', 'timeout', 'auto-lock', 'idle'],
                    // Without a keystore there is nowhere encrypted to keep the
                    // unlocked key, so the limit could not be honoured; better
                    // not to offer it than to ask for the PIN every time anyway.
                    visible:
                        signedIn &&
                        !locked &&
                        this.plugin.pinEnabled &&
                        Platform.isDesktopApp &&
                        this.plugin.canRememberPin(),
                    control: { type: 'dropdown', key: 'pinLockAfterMinutes', options: PIN_LOCK_OPTIONS },
                },
            ],
        };
    }

    // -- folder ------------------------------------------------------------

    private folderGroup(): SettingDefinitionItem {
        const { remoteFolderPath, remoteFolderUid, remoteFolderSharedBy } = this.plugin.settings;

        return {
            type: 'group',
            heading: 'Drive folder',
            items: [
                {
                    name: 'Folder for this vault',
                    desc: remoteFolderUid
                        ? `Syncing with "${remoteFolderPath ?? 'a folder in your Drive'}"` +
                          (remoteFolderSharedBy ? `, shared with you by ${remoteFolderSharedBy}. ` : '. ') +
                          'The vault root maps onto this folder.'
                        : 'Choose the folder in your Drive that this vault maps onto. ' +
                          'Use a folder of its own — everything in it is treated as part of the vault.',
                    aliases: ['remote folder'],
                    render: (setting) => {
                        setting.addButton((button) =>
                            button
                                .setButtonText(remoteFolderUid ? 'Change' : 'Choose')
                                .setCta()
                                .setDisabled(!getRuntime().session.isSignedIn())
                                .onClick(() => {
                                    if (!getRuntime().session.isSignedIn()) {
                                        new Notice('Sign in first.');
                                        return;
                                    }
                                    new FolderPickerModal(this.app, getRuntime().session.getClient(), (folder) => {
                                        void this.plugin.setRemoteFolder(folder).then(() => this.update());
                                    }, getRuntime().logger.getLogger('folder-picker')).open();
                                }),
                        );
                    },
                },
            ],
        };
    }

    // -- behaviour ---------------------------------------------------------

    private syncingGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Syncing',
            items: [
                {
                    name: 'Pause syncing',
                    desc:
                        'Hold all syncing on this device. Anything changed in the meantime, here or elsewhere, ' +
                        'is synced when you resume.',
                    aliases: ['resume', 'stop'],
                    control: { type: 'toggle', key: 'paused' },
                },
                {
                    name: 'Sync automatically',
                    desc: 'Upload changes as you make them, and pull in changes from other devices.',
                    control: { type: 'toggle', key: 'autoSync' },
                },
                {
                    name: 'Sync on startup',
                    desc:
                        'When Obsidian opens, catch up with what changed while it was closed, here and on Drive. ' +
                        'Usually from Drive’s list of changes since the last session; the whole folder is compared ' +
                        'when that is not enough, and at least once a day.',
                    control: { type: 'toggle', key: 'syncOnStartup' },
                },
                {
                    name: 'Wait after an edit',
                    desc: 'How long a file must be untouched before it is uploaded, in seconds. Fractions such as 0.5 work.',
                    aliases: ['debounce', 'delay'],
                    control: {
                        // Shown in seconds, stored in milliseconds; see getControlValue.
                        type: 'number',
                        key: 'uploadDebounceMs',
                        min: 0,
                        validate: (value) =>
                            Number.isFinite(value) && value >= 0 ? undefined : 'Enter zero or more seconds.',
                    },
                },
                {
                    name: 'Check Drive every',
                    desc:
                        `Seconds between checks for changes from other devices (minimum ${MIN_POLL_SECONDS}). ` +
                        'Proton Drive has no push channel, so this interval is the delay before a change made ' +
                        'elsewhere appears here. It follows the pace of Proton’s own apps: every 30 seconds for a ' +
                        'few minutes after any change, this often otherwise, and every 10 minutes when nothing has ' +
                        'happened for a while or the window is hidden.',
                    aliases: ['poll', 'interval'],
                    control: {
                        type: 'number',
                        key: 'remotePollSeconds',
                        min: MIN_POLL_SECONDS,
                        validate: (value) =>
                            Number.isFinite(value) && value >= MIN_POLL_SECONDS
                                ? undefined
                                : `Enter at least ${MIN_POLL_SECONDS} seconds.`,
                    },
                },
                {
                    name: 'Sync now',
                    desc: 'Compare everything against Drive right away, and say what it could not do.',
                    render: (setting) => {
                        setting.addButton((button) =>
                            button
                                .setButtonText('Sync now')
                                .onClick(() => void this.plugin.syncNowAndReport()),
                        );
                    },
                },
            ],
        };
    }

    // -- conflicts ---------------------------------------------------------

    private devicesGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Devices',
            items: [
                {
                    name: 'Devices syncing this vault',
                    desc:
                        'Each device that syncs this vault with this version of the plugin or later lists itself, ' +
                        'with when it last synced. Pause, resume or remove the others from the list: each acts on ' +
                        'it the next time it checks Drive, and a removed device signs out. Older versions and ' +
                        'Proton’s own apps neither list themselves nor take requests. Off for a vault shared with ' +
                        'other people.',
                    aliases: ['device list', 'remove device', 'whitelist'],
                    render: (setting) => {
                        setting.addButton((button) =>
                            button.setButtonText('Show devices').onClick(() => this.plugin.showDevices()),
                        );
                    },
                },
            ],
        };
    }

    private conflictsGroup(): SettingDefinitionItem {
        const policy = this.plugin.settings.conflictPolicy;
        const conflicts = getRuntime().state.conflicts().length;
        const copies = this.app.vault.getFiles().filter((file) => conflictCopyInfo(file.path) !== null).length;
        const settled = getRuntime().conflictHistory.entries().length;
        const backlog =
            conflicts > 0 || copies > 0 || settled > 0
                ? `${conflicts} waiting · ${copies} conflict ${copies === 1 ? 'copy' : 'copies'} · ${settled} settled.`
                : 'Waiting files, conflict copies and settled history in one place.';

        return {
            type: 'group',
            heading: 'Conflicts',
            items: [
                {
                    name: 'When a file changes in two places',
                    aliases: ['conflict policy', 'merge'],
                    render: (setting) => {
                        // Stacked on purpose: the explanation is several lines
                        // and a side-by-side dropdown squeezes it into a
                        // narrow column.
                        setting.setClass('pss-stacked-setting');
                        setting.setDesc(CONFLICT_POLICY_HELP[policy]);
                        setting.addDropdown((dropdown) => {
                            for (const [value, label] of Object.entries(CONFLICT_POLICIES)) {
                                dropdown.addOption(value, label);
                            }
                            dropdown.setValue(this.plugin.settings.conflictPolicy);
                            dropdown.onChange((value) => void this.setControlValue('conflictPolicy', value));
                        });
                    },
                },
                {
                    name: 'Review conflicts',
                    desc: backlog,
                    render: (setting) => {
                        setting.addButton((button) =>
                            button
                                .setButtonText('Review')
                                .setIcon('git-compare')
                                .setCta()
                                .onClick(() => new ConflictsModal(this.app, this.plugin).open()),
                        );
                    },
                },
            ],
        };
    }

    // -- scope -------------------------------------------------------------

    private scopeGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'What gets synced',
            items: [
                {
                    name: 'Sync Obsidian settings',
                    desc:
                        `Include the ${this.app.vault.configDir} folder — appearance, hotkeys, installed plugins. ` +
                        'Pane layouts, caches and this plugin’s sign-in are always left out, because they belong ' +
                        'to each device. Changes there are picked up at every check for Drive changes.',
                    aliases: ['config folder'],
                    control: { type: 'toggle', key: 'syncObsidianConfig' },
                },
                {
                    name: 'Sync plugin code',
                    desc:
                        'Code (`main.js`, `styles.css`, `manifest.json`) for installed plugins. ' +
                        'Off keeps each device’s plugin versions independent, so each device updates its own ' +
                        'plugins; settings can still sync. This plugin itself always updates per device through ' +
                        'Obsidian. In a vault shared with other people, plugin code always stays local.',
                    aliases: ['plugin code'],
                    visible: this.plugin.settings.syncObsidianConfig && !this.plugin.settings.remoteFolderSharedBy,
                    control: { type: 'toggle', key: 'syncPluginCode' },
                },
                {
                    name: 'Sync plugin settings',
                    desc: 'Plugin `data.json` files; off keeps each plugin’s settings local.',
                    aliases: ['plugin settings'],
                    visible: this.plugin.settings.syncObsidianConfig && !this.plugin.settings.remoteFolderSharedBy,
                    control: { type: 'toggle', key: 'syncPluginSettings' },
                },
                {
                    name: 'Folders on this device',
                    desc: this.foldersSummary(),
                    aliases: ['selective sync', 'choose folders', 'folder picker', 'exclude folders'],
                    render: (setting) => {
                        setting.addButton((button) =>
                            button.setButtonText('Choose folders').onClick(() => this.chooseFolders()),
                        );
                    },
                },
                {
                    name: 'Exclude',
                    desc:
                        'One glob per line, matched against vault-relative paths. ' +
                        'For example: Private/ or **/*.pdf. Folders left out above are listed here too, ' +
                        'as lines like Archive/.',
                    aliases: ['ignore', 'glob'],
                    control: {
                        type: 'textarea',
                        key: 'excludePatterns',
                        placeholder: 'Private/\n**/*.pdf',
                        validate: (value) => checkExcludePatterns(value.split('\n')),
                    },
                },
                {
                    name: 'Skip files larger than',
                    desc: 'In megabytes, in either direction. 0 means no limit.',
                    aliases: ['max file size'],
                    control: {
                        type: 'number',
                        key: 'maxFileSizeMb',
                        min: 0,
                        validate: (value) =>
                            Number.isFinite(value) && value >= 0 ? undefined : 'Enter zero or more megabytes.',
                    },
                },
                {
                    name: 'Ask before deleting more than',
                    desc:
                        'A sync that would remove more files than this from Drive is held, and you are asked first. ' +
                        'Protects against a vault that lost a folder at once — an unmounted card, a folder a cloud ' +
                        'client evicted — taking the Drive copies with it. 0 means never ask.',
                    aliases: ['mass delete', 'safety', 'trash'],
                    control: {
                        type: 'number',
                        key: 'massDeleteThreshold',
                        min: 0,
                        validate: (value) =>
                            Number.isFinite(value) && value >= 0 ? undefined : 'Enter zero or more files.',
                    },
                },
            ],
        };
    }

    /** Every file in the vault that Obsidian indexes, with its size. */
    private vaultFiles(): { path: string; size: number }[] {
        return this.app.vault.getFiles().map((file) => ({ path: file.path, size: file.stat.size }));
    }

    private foldersSummary(): string {
        const { folders } = splitExcludePatterns(this.plugin.settings.excludePatterns);
        const summary = describeSkipped(excludedTotals(folders, folderTotals(this.vaultFiles())));
        return `${summary} Leaving a folder out here never deletes it on Drive or on your other devices.`;
    }

    /**
     * Open the folder tree. It edits the exclusion list below it, so a typed
     * change still waiting for its pause is saved first, and the tree starts
     * from what the text box shows.
     */
    private chooseFolders(): void {
        const settings = this.plugin.settings;
        const configDir = this.app.vault.configDir;
        const folders = this.app.vault.getAllFolders(false).map((folder) => folder.path);
        // What is left out by anything other than a plain folder line: those
        // folders are shown, but a tick cannot bring them back.
        const others = new PathFilter(
            splitExcludePatterns(settings.excludePatterns).advanced,
            settings.syncObsidianConfig,
            configDir,
            this.plugin.manifest.dir ?? `${configDir}/plugins/${this.plugin.manifest.id}`,
            settings.remoteFolderSharedBy !== null,
            Platform.isWin || Platform.isMacOS || Platform.isIosApp,
            { code: settings.syncPluginCode, settings: settings.syncPluginSettings },
        );
        const engine = getRuntime().engine;
        new VaultFolderModal(this.app, {
            folders,
            files: this.vaultFiles(),
            patterns: settings.excludePatterns,
            locked: folders.filter((folder) => others.isExcluded(folder)),
            canRemove: engine.isConnected(),
            save: async (patterns) => {
                this.plugin.settings.excludePatterns = patterns;
                await this.plugin.saveSettings();
                this.update();
            },
            removeLocalCopies: (leaving) => engine.removeLocalCopies(leaving),
        }).open();
    }

    // -- mobile ------------------------------------------------------------

    private exportGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Sharing',
            items: [
                {
                    name: 'How sharing works',
                    desc: 'Any file in the vault can get a view-only Proton link: notes (shared as the file itself), images, PDFs and other attachments. You pick the link lifetime in the dialog; when it expires the link is removed. The file stays unless you tick “Delete the file when the link expires” there (off by default). Deleting a file yourself removes its link too. “Manage shared files” lists every link, with copy, stop sharing and delete.',
                },
                {
                    name: 'Default link lifetime',
                    desc: 'In days, offered as the preselection when you share. The dialog lets you change it per file, including never. 0 means never.',
                    aliases: ['expiry', 'sharing'],
                    control: {
                        type: 'number',
                        key: 'shareExpiryDays',
                        min: 0,
                        validate: (value) =>
                            Number.isSafeInteger(value) && value >= 0 && value <= MAX_SHARE_EXPIRY_DAYS
                                ? undefined
                                : `Enter a whole number of days from 0 to ${MAX_SHARE_EXPIRY_DAYS} (0 means never).`,
                    },
                },
                {
                    name: 'Manage shared files',
                    desc: 'See every shared file with its link and expiry; copy a link, stop sharing, or delete the file and its link.',
                    aliases: ['links', 'sharing'],
                    action: () => this.plugin.openSharedPdfsModal(),
                },
            ],
        };
    }

    private mobileGroup(): SettingDefinitionItem {
        const note = Platform.isMobileApp ? '' : ' Has no effect on this device, which is not a phone or tablet.';
        return {
            type: 'group',
            heading: 'On phones and tablets',
            items: [
                {
                    name: 'Sync on Wi-Fi only',
                    desc:
                        'Hold syncing while on mobile data and pick up when back on Wi-Fi. Only Android tells ' +
                        'apps which kind of connection they are on; on iOS this has no effect.' +
                        note,
                    aliases: ['cellular', 'mobile data', 'metered'],
                    control: { type: 'toggle', key: 'wifiOnly' },
                },
                {
                    name: 'Leave large files for other devices',
                    desc:
                        'Files larger than this, in megabytes, are neither uploaded nor downloaded here and ' +
                        'stay on whichever side has them, to be synced by a computer. 0 means no limit.' +
                        note,
                    aliases: ['max file size', 'attachments'],
                    control: {
                        type: 'number',
                        key: 'mobileMaxFileSizeMb',
                        min: 0,
                        validate: (value) =>
                            Number.isFinite(value) && value >= 0 ? undefined : 'Enter zero or more megabytes.',
                    },
                },
            ],
        };
    }

    // -- advanced ----------------------------------------------------------

    private advancedGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Advanced',
            items: [
                {
                    name: 'Device name',
                    desc: 'Used in conflict copy filenames, so you can tell which device a version came from.',
                    control: { type: 'text', key: 'deviceName' },
                },
                {
                    name: 'Combine notes created twice',
                    desc:
                        'When both devices create the same note and one version only adds text at the end, keep the longer ' +
                        'version instead of making a conflict copy. Applies to Markdown notes with identical frontmatter ' +
                        'and the merge policy; anything else still waits in the conflict inbox. Off by default.',
                    aliases: ['daily note', 'both created', 'auto merge'],
                    control: { type: 'toggle', key: 'autoMergeBothCreated' },
                },
                {
                    name: 'Simultaneous transfers',
                    desc:
                        'At most this many uploads and downloads at once. The plugin starts at three, goes up while ' +
                        'Proton keeps up, and slows down on its own the moment Proton asks it to.',
                    aliases: ['concurrency'],
                    control: { type: 'slider', key: 'transferConcurrency', min: 1, max: 8, step: 1 },
                },
                {
                    name: 'Log level',
                    control: { type: 'dropdown', key: 'logLevel', options: LOG_LEVELS },
                },
                {
                    name: 'Rebuild sync state',
                    desc:
                        'Forgets what this device knows about the last sync and compares everything from scratch. ' +
                        'Nothing is deleted, but files that differ will be treated as conflicts, because there is ' +
                        'no longer a common version to compare against. Use this only if the sync is stuck.',
                    aliases: ['reset'],
                    render: (setting) => {
                        setting.addButton((button) =>
                            button
                                .setButtonText('Rebuild')
                                .setDestructive()
                                .onClick(() =>
                                    new ConfirmModal(this.app, {
                                        title: 'Rebuild the sync state?',
                                        text:
                                            'This device forgets its record of the last sync: which files and ' +
                                            'folders it has seen, when each was last synced, how far Drive’s list ' +
                                            'of changes had been read, and which files were left waiting for a ' +
                                            'decision. Nothing is deleted here or on Drive. Every file that ' +
                                            'differs on the two sides is then treated as a conflict, so expect ' +
                                            'conflict copies and prompts, and a long first pass.',
                                        action: 'Rebuild',
                                        run: async () => {
                                            await this.plugin.rebuildState();
                                            new Notice(
                                                'Proton-SDK-Sync: sync state rebuilt; comparing everything afresh.',
                                            );
                                        },
                                    }).open(),
                                ),
                        );
                    },
                },
            ],
        };
    }


    /** Housekeeping: the one cache the plugin keeps between starts. */
    private maintenanceGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Maintenance',
            items: [
                {
                    name: 'Clear cached Drive metadata',
                    desc:
                        'The plugin keeps the names and sizes of synced files between starts, encrypted with the ' +
                        'session, so a start does not ask Drive for them again. Clearing it costs one full walk of ' +
                        'the folder on the next sync.',
                    render: (setting) => {
                        setting.addButton((button) =>
                            button.setButtonText('Clear').onClick(async () => {
                                await getRuntime().session.clearCache();
                                new Notice(
                                    'Cached Drive metadata cleared. The next sync walks the folder again, which takes longer.',
                                    10000,
                                );
                                this.update();
                            }),
                        );
                    },
                },
            ],
        };
    }

    /**
     * A place for a status block inside the description column.
     *
     * Obsidian re-renders settings items: appending to the row adds another box
     * each time (and squeezes it into the control column, which is one narrow
     * cell). So the block lives in the description and the previous one is
     * removed first.
     */
    private statusBox(setting: Setting): HTMLElement {
        setting.descEl.querySelectorAll(':scope > .proton-sdk-sync-status').forEach((el) => el.remove());
        return setting.descEl.createDiv({ cls: 'proton-sdk-sync-status' });
    }

    private logGroup(): SettingDefinitionItem {
        return {
            type: 'group',
            heading: 'Recent activity',
            items: [
                {
                    name: 'Log note names',
                    desc:
                        'Write real file and folder names into the log. Off by default, because the log is ' +
                        'copied into bug reports; with it off, names are replaced by a placeholder.',
                    control: { type: 'toggle', key: 'logShowsNames' },
                },
                {
                    name: 'Sync log',
                    desc: 'The last 50 entries, newest at the bottom.',
                    render: (setting) => {
                        setting.addButton((button) =>
                            button
                                .setButtonText('Copy log')
                                .setTooltip('Copy the full recent log, for a bug report')
                                .onClick(() => void this.plugin.copyLog()),
                        );
                        // Stacked, with the log under the name and button, so it
                        // has the card's full width on a narrow screen.
                        setting.settingEl.addClass('proton-sdk-sync-log-setting');
                        const log = setting.settingEl.createEl('pre', { cls: 'proton-sdk-sync-log' });
                        const entries = getRuntime().logger.getEntries().slice(-50);
                        log.setText(
                            entries.length === 0
                                ? 'Nothing logged yet.'
                                : entries
                                      .map(
                                          (entry) =>
                                              `${new Date(entry.time).toLocaleTimeString()} ` +
                                              `${entry.level.toUpperCase().padEnd(5)} ${entry.message}`,
                                      )
                                      .join('\n'),
                        );
                    },
                },
            ],
        };
    }
}
