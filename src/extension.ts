import * as vscode from 'vscode';

// A file that belongs to a link, and the editor group (view column) it should open in.
interface LinkedFile {
	uri: string;
	viewColumn: number;
}

// A set of linked files. The id is shown in the tab tooltip so each link can be told apart, and
// stays the same for the life of the link.
export interface Link {
	id: number;
	files: LinkedFile[];
}

const STORAGE_KEY = 'editorGroupFileLinks.links';
// Tab badges may be at most two characters, so links past 99 get no badge. Their tooltip still
// names the link.
export function linkBadge(id: number): string | undefined {
	return id <= 99 ? `${id}` : undefined;
}
// How long after a tab or group closes that switches are not treated as the user's choice.
const CLOSE_SETTLE_MS = 200;
// How long after this extension opens a partner that switches to it are not treated as the user's.
const OWN_OPEN_SETTLE_MS = 300;

// True when the file is the target itself or inside it, for when the target is a folder.
function isAtOrUnder(file: string, target: string): boolean {
	return file === target || file.startsWith(target.endsWith('/') ? target : `${target}/`);
}

// The editor group the user is working in. VS Code moves tabGroups.activeTabGroup to any group
// an editor is opened in, even with preserveFocus, while the active text editor stays where the
// cursor is. So the active text editor's group is preferred, and the active tab group is only
// used when a non-text editor, such as an image, is focused.
function focusedTabGroup(): vscode.TabGroup {
	const column = vscode.window.activeTextEditor?.viewColumn;
	return vscode.window.tabGroups.all.find(group => group.viewColumn === column) ?? vscode.window.tabGroups.activeTabGroup;
}

// Returns the URI of a tab, for any tab kind that is backed by a single file.
function tabUri(tab: vscode.Tab | undefined): vscode.Uri | undefined {
	const input = tab?.input;
	if (
		input instanceof vscode.TabInputText ||
		input instanceof vscode.TabInputCustom ||
		input instanceof vscode.TabInputNotebook
	) {
		return input.uri;
	}
	return undefined;
}

export class LinkStore implements vscode.FileDecorationProvider {
	private links: Link[];
	private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri[]>();
	readonly onDidChangeFileDecorations = this.onDidChangeEmitter.event;

	constructor(private readonly state: vscode.Memento) {
		// Earlier versions stored each link as a bare array of files, without an id.
		const stored = state.get<(Link | LinkedFile[])[]>(STORAGE_KEY, []);
		this.links = stored
			.map((link, index) => (Array.isArray(link) ? { id: index + 1, files: link } : link))
			.filter(link => link.files.length >= 2);
	}

	// Every linked file, as URIs.
	linkedUris(): vscode.Uri[] {
		return this.links.flatMap(link => link.files).map(file => vscode.Uri.parse(file.uri));
	}

	linkFor(uri: vscode.Uri): Link | undefined {
		const key = uri.toString();
		return this.links.find(link => link.files.some(file => file.uri === key));
	}

	// Creates a new link with the lowest free id. Any file already in another link is moved out of it.
	add(files: LinkedFile[]): Link {
		const changed = this.remove(files.map(f => vscode.Uri.parse(f.uri)), false);
		const used = new Set(this.links.map(link => link.id));
		let id = 1;
		while (used.has(id)) {
			id++;
		}
		const link = { id, files };
		this.links.push(link);
		this.save([...changed, ...files.map(f => vscode.Uri.parse(f.uri))]);
		return link;
	}

	// Removes the given files, or every file inside the given folders, from their links, and
	// returns every URI whose decoration changed. That includes the remaining files of a
	// changed link, since their tooltips list their partners.
	remove(uris: vscode.Uri[], save = true): vscode.Uri[] {
		const targets = uris.map(u => u.toString());
		const removed = (file: LinkedFile) => targets.some(target => isAtOrUnder(file.uri, target));
		const changed: vscode.Uri[] = [];
		this.links = this.links
			.map(link => {
				const kept = link.files.filter(file => !removed(file));
				if (kept.length !== link.files.length) {
					changed.push(...link.files.map(file => vscode.Uri.parse(file.uri)));
				}
				return { id: link.id, files: kept };
			})
			// A link with a single remaining file is no longer a link.
			.filter(link => link.files.length >= 2);
		if (save) {
			this.save(changed);
		}
		return changed;
	}

	// Follows files and folders renamed or moved inside VS Code.
	rename(renames: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): void {
		const changed: vscode.Uri[] = [];
		for (const link of this.links) {
			let linkChanged = false;
			for (const file of link.files) {
				const match = renames.find(r => isAtOrUnder(file.uri, r.oldUri.toString()));
				if (match) {
					changed.push(vscode.Uri.parse(file.uri));
					file.uri = match.newUri.toString() + file.uri.slice(match.oldUri.toString().length);
					linkChanged = true;
				}
			}
			if (linkChanged) {
				changed.push(...link.files.map(file => vscode.Uri.parse(file.uri)));
			}
		}
		if (changed.length > 0) {
			this.save(changed);
		}
	}

	clear(): void {
		const all = this.linkedUris();
		this.links = [];
		this.save(all);
	}

	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		const link = this.linkFor(uri);
		if (!link) {
			return undefined;
		}
		const others = link.files
			.filter(file => file.uri !== uri.toString())
			.map(file => vscode.workspace.asRelativePath(vscode.Uri.parse(file.uri)));
		return new vscode.FileDecoration(linkBadge(link.id), `Link ${link.id} with: ${others.join(', ')}`);
	}

	private save(changed: vscode.Uri[]): void {
		void this.state.update(STORAGE_KEY, this.links);
		this.onDidChangeEmitter.fire(changed);
	}
}

// Returned from activate so tests can inspect the links.
export interface ExtensionApi {
	store: LinkStore;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
	const store = new LinkStore(context.workspaceState);

	// Link the active file of every editor group together.
	const linkOpenedFiles = vscode.commands.registerCommand('editor-group-file-links.linkOpenedFiles', () => {
		const files: LinkedFile[] = [];
		const seen = new Set<string>();
		for (const group of vscode.window.tabGroups.all) {
			const uri = tabUri(group.activeTab);
			if (uri && !seen.has(uri.toString())) {
				seen.add(uri.toString());
				files.push({ uri: uri.toString(), viewColumn: group.viewColumn });
			}
		}
		if (files.length < 2) {
			vscode.window.showWarningMessage('Open a file in at least two editor groups to link them.');
			return;
		}
		const link = store.add(files);
		vscode.window.setStatusBarMessage(`Linked ${files.length} files as link ${link.id}`, 3000);
	});

	// Run from a tab's context menu, VS Code passes the URI of the tab that was right-clicked.
	// Run from the command palette, it applies to the active tab.
	const unlinkFile = vscode.commands.registerCommand('editor-group-file-links.unlinkFile', (clicked?: vscode.Uri) => {
		const uri = clicked instanceof vscode.Uri ? clicked : tabUri(focusedTabGroup().activeTab);
		if (uri && store.linkFor(uri)) {
			store.remove([uri]);
		}
	});

	const unlinkAll = vscode.commands.registerCommand('editor-group-file-links.unlinkAll', () => store.clear());

	// The tab context menu only offers "Unlink File" on linked files. Its "when" clause compares
	// against this list with the resourcePath context key, which holds the file's fsPath.
	const updateLinkedContext = () =>
		vscode.commands.executeCommand(
			'setContext',
			'editorGroupFileLinks.linkedFiles',
			store.linkedUris().map(uri => uri.fsPath),
		);
	void updateLinkedContext();

	// The active file of each editor group, keyed by view column, as of the last event.
	let activeByGroup = new Map<number, string | undefined>();
	const readActiveByGroup = () => {
		const active = new Map<number, string | undefined>();
		for (const group of vscode.window.tabGroups.all) {
			active.set(group.viewColumn, tabUri(group.activeTab)?.toString());
		}
		return active;
	};
	activeByGroup = readActiveByGroup();

	// An untitled file only exists while a tab shows it. Opening its URI after it is gone would
	// create a new, empty untitled file.
	const isShown = (uri: vscode.Uri) =>
		vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tabUri(tab)?.toString() === uri.toString()));
	const exists = async (uri: vscode.Uri) => {
		if (uri.scheme === 'untitled') {
			return isShown(uri);
		}
		try {
			await vscode.workspace.fs.stat(uri);
			return true;
		} catch {
			return false;
		}
	};

	// VS Code gives no event linking an untitled file to the file it was saved as. Saving writes
	// the new file, then clears and closes the untitled document. So when a file is saved, any
	// linked untitled document with the same text is noted, and if it closes shortly after, its
	// link moves to the saved file. An untitled document that closes otherwise was discarded and
	// leaves its link.
	const savedAs = new Map<string, { uri: vscode.Uri; time: number }>();
	const onSaved = (saved: vscode.TextDocument) => {
		for (const document of vscode.workspace.textDocuments) {
			if (
				document.uri.scheme === 'untitled' &&
				store.linkFor(document.uri) &&
				document.getText() === saved.getText()
			) {
				savedAs.set(document.uri.toString(), { uri: saved.uri, time: Date.now() });
			}
		}
	};
	const onClosed = (document: vscode.TextDocument) => {
		if (document.uri.scheme !== 'untitled' || !store.linkFor(document.uri)) {
			return;
		}
		const save = savedAs.get(document.uri.toString());
		savedAs.delete(document.uri.toString());
		// Two linked untitled files with the same text (both empty, say) both match a save. Only
		// the first to close is taken as the one saved, so a file never appears in a link twice.
		if (save && Date.now() - save.time < 2000 && !store.linkFor(save.uri)) {
			store.rename([{ oldUri: document.uri, newUri: save.uri }]);
		} else {
			store.remove([document.uri]);
		}
	};

	// Opens a partner in its editor group, and reports whether it opened. A partner deleted or
	// moved outside VS Code is skipped but stays linked, since it may come back (a branch switch,
	// for example). It is also skipped when stillWanted says another link has been followed since.
	const openPartner = async (file: LinkedFile, stillWanted: () => boolean): Promise<boolean> => {
		const uri = vscode.Uri.parse(file.uri);
		if (!(await exists(uri))) {
			vscode.window.setStatusBarMessage(`Linked file not found: ${vscode.workspace.asRelativePath(uri)}`, 5000);
			return false;
		}
		if (!stillWanted()) {
			return false;
		}
		try {
			// preserveFocus keeps the clicked tab active.
			await vscode.commands.executeCommand('vscode.open', uri, {
				viewColumn: file.viewColumn,
				preserveFocus: true,
				preview: false,
			});
			return true;
		} catch (error) {
			console.error(`Could not open linked file ${file.uri}`, error);
			return false;
		}
	};

	// The group of the editor with the cursor, as of the last active editor change.
	let editorGroup = vscode.window.activeTextEditor?.viewColumn;
	let lastClose = 0;
	// Counts tab and group closes, so an open can tell whether one happened after it was decided.
	let closes = 0;

	// The partners this extension is opening or has just opened, with the time each stops counting
	// as its own. VS Code reports an open as several tab and active editor events, some after the
	// open has finished. An event showing one of these files is not the user's choice, and
	// treating it as one would open that partner's partners in turn, undoing whatever the user
	// did meanwhile. Unlike a lock, this ignores only those files, so the user's own switches
	// while partners open still count.
	const ownOpens = new Map<string, number>();
	const isOwnOpen = (uri: string) => (ownOpens.get(uri) ?? 0) > Date.now();
	// The same for the groups those partners open in. While opening into a group, VS Code can
	// report that group's current editor, the file being replaced, as the active editor.
	const ownGroups = new Map<number, number>();
	const isOwnGroup = (viewColumn: number) => (ownGroups.get(viewColumn) ?? 0) > Date.now();

	// The partner being opened in each group. Until it shows, the group is about to show it rather
	// than what it shows now. A partner that is no longer the one being opened in its group,
	// because another link was followed since, is not opened.
	const opening = new Map<number, string>();
	const aboutToShow = () => {
		const showing = readActiveByGroup();
		for (const [viewColumn, uri] of opening) {
			showing.set(viewColumn, uri);
		}
		return showing;
	};

	// Opens the partners of a linked file in their editor groups, all at once since each goes to
	// its own group. Partners already showing (or about to) in their group are left alone, as is
	// the group the user chose the file in: it may be a partner's group when the file is open
	// there too, and replacing it would undo the user's choice.
	const openPartners = async (uri: string, chosenIn?: number) => {
		const link = store.linkFor(vscode.Uri.parse(uri));
		if (!link) {
			return;
		}
		// Closing a group can move the cursor to a linked file, and VS Code may report that move
		// before the close. Opening partners then would recreate the closed group, so a partner
		// is not opened if anything closed after this was decided. Each partner is checked for on
		// disk before it opens, by which time the close has been reported.
		const closesBefore = closes;
		const showing = aboutToShow();
		const partners = link.files.filter(
			file => file.uri !== uri && file.viewColumn !== chosenIn && showing.get(file.viewColumn) !== file.uri,
		);
		for (const file of partners) {
			ownOpens.set(file.uri, Infinity);
			ownGroups.set(file.viewColumn, Infinity);
			opening.set(file.viewColumn, file.uri);
		}
		try {
			const opened = await Promise.all(
				partners.map(file =>
					openPartner(file, () => opening.get(file.viewColumn) === file.uri && closes === closesBefore),
				),
			);
			if (opened.includes(true) && chosenIn !== undefined) {
				await reopenChosen(uri, chosenIn, closesBefore);
			}
		} finally {
			const until = Date.now() + OWN_OPEN_SETTLE_MS;
			for (const file of partners) {
				ownOpens.set(file.uri, until);
				ownGroups.set(file.viewColumn, until);
				if (opening.get(file.viewColumn) === file.uri) {
					opening.delete(file.viewColumn);
				}
			}
		}
	};

	// Opens the file the user chose again, after its partners, so it is the last editor opened.
	// VS Code makes the group of the last opened editor the active one, even with preserveFocus,
	// so this leaves the user's group active rather than the last partner's. Skipped if the user
	// has moved on since: the group shows another file, or something was closed.
	const reopenChosen = async (uri: string, viewColumn: number, closesBefore: number) => {
		const tab = vscode.window.tabGroups.all
			.find(group => group.viewColumn === viewColumn)
			?.tabs.find(t => tabUri(t)?.toString() === uri);
		if (!tab?.isActive || closes !== closesBefore) {
			return;
		}
		ownOpens.set(uri, Infinity);
		ownGroups.set(viewColumn, Infinity);
		try {
			await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(uri), {
				viewColumn,
				// Keep a preview tab a preview, as it was before.
				preview: tab.isPreview,
			});
		} catch (error) {
			console.error(`Could not reopen ${uri}`, error);
		} finally {
			const until = Date.now() + OWN_OPEN_SETTLE_MS;
			ownOpens.set(uri, until);
			ownGroups.set(viewColumn, until);
		}
	};

	// Closing a tab or a group reveals another tab or focuses another group. That is not the user
	// choosing a linked file, and reopening partners would undo the close. A close is reported as
	// several events, so everything shortly after a close is ignored too.
	const closedRecently = () => Date.now() - lastClose < CLOSE_SETTLE_MS;

	// When a group switches to a linked file, open its partners in their editor groups. Switching
	// to an unlinked file leaves the other groups alone. Every group is compared rather than just
	// the focused one, because selecting a tab in an unfocused group reports the tab change before
	// the focus change.
	const onTabsChanged = async (event: vscode.TabChangeEvent | vscode.TabGroupChangeEvent) => {
		if (event.closed.length > 0) {
			lastClose = Date.now();
			closes++;
		}
		const previous = activeByGroup;
		activeByGroup = readActiveByGroup();
		if (closedRecently()) {
			return;
		}
		const switched: { viewColumn: number; uri: string }[] = [];
		for (const [viewColumn, uri] of activeByGroup) {
			// Tab change events also fire for things like dirty state, so only act on a real switch.
			if (uri && uri !== previous.get(viewColumn) && !isOwnOpen(uri)) {
				switched.push({ viewColumn, uri });
			}
		}
		const target = switched.find(s => s.viewColumn === editorGroup) ?? switched[0];
		if (target) {
			await openPartners(target.uri, target.viewColumn);
		}
	};

	// When the cursor moves to another group whose active tab is a linked file, open its partners.
	// That is what clicking the already active tab of another group does. Tab events cannot be
	// used for this: they arrive before VS Code updates which editor has the cursor.
	const onActiveEditorChanged = async (editor: vscode.TextEditor | undefined) => {
		const column = editor?.viewColumn;
		const uri = editor?.document.uri.toString();
		// While opening partners, VS Code briefly reports the groups they open in as active: first
		// with the editor being replaced, then with the partner. The cursor never left the user's
		// group, so neither counts as moving it.
		if (column === undefined || !uri || isOwnOpen(uri) || isOwnGroup(column)) {
			return;
		}
		const moved = column !== editorGroup;
		editorGroup = column;
		if (moved && !closedRecently()) {
			await openPartners(uri, column);
		}
	};

	const handleTabsChanged = (event: vscode.TabChangeEvent | vscode.TabGroupChangeEvent) => {
		onTabsChanged(event).catch(error => console.error('Could not follow a linked file', error));
	};

	// Opens the partners of a linked file. Clicking a tab that is already active in the focused
	// group gives no event, so this is how its partners are brought back in that case.
	// Given a URI, it applies to that file. From the command palette, it applies to the active tab.
	const openLinkedFiles = vscode.commands.registerCommand(
		'editor-group-file-links.openLinkedFiles',
		(clicked?: vscode.Uri) => {
			const uri = clicked instanceof vscode.Uri ? clicked : tabUri(focusedTabGroup().activeTab);
			if (!uri) {
				return;
			}
			// The group showing the file, so it is reopened there after its partners.
			const group =
				[focusedTabGroup(), ...vscode.window.tabGroups.all].find(
					g => tabUri(g.activeTab)?.toString() === uri.toString(),
				);
			return openPartners(uri.toString(), group?.viewColumn);
		},
	);

	context.subscriptions.push(
		linkOpenedFiles,
		openLinkedFiles,
		unlinkFile,
		unlinkAll,
		vscode.window.registerFileDecorationProvider(store),
		store.onDidChangeFileDecorations(updateLinkedContext),
		vscode.window.tabGroups.onDidChangeTabs(handleTabsChanged),
		vscode.window.tabGroups.onDidChangeTabGroups(handleTabsChanged),
		vscode.window.onDidChangeActiveTextEditor(editor =>
			onActiveEditorChanged(editor).catch(error => console.error('Could not follow a linked file', error)),
		),
		vscode.workspace.onDidRenameFiles(event => store.rename(event.files)),
		vscode.workspace.onDidDeleteFiles(event => store.remove([...event.files])),
		vscode.workspace.onDidSaveTextDocument(onSaved),
		vscode.workspace.onDidCloseTextDocument(onClosed),
	);

	return { store };
}

export function deactivate() {}
