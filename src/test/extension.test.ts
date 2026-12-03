import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExtensionApi, linkBadge, LinkStore } from '../extension';

const LINK_COMMAND = 'editor-group-file-links.linkOpenedFiles';

function activeUriIn(viewColumn: vscode.ViewColumn): string | undefined {
	const group = vscode.window.tabGroups.all.find(g => g.viewColumn === viewColumn);
	const input = group?.activeTab?.input;
	return input instanceof vscode.TabInputText ? input.uri.fsPath : undefined;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) {
			return false;
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	return true;
}

// Shows a document like a user clicking its tab.
async function click(document: vscode.Uri | vscode.TextDocument, viewColumn: vscode.ViewColumn) {
	const options = { viewColumn, preview: false };
	const editor =
		document instanceof vscode.Uri
			? await vscode.window.showTextDocument(document, options)
			: await vscode.window.showTextDocument(document, options);
	return editor;
}

// Short pause so the extension has a chance to react to an event it should ignore.
const settle = () => new Promise(resolve => setTimeout(resolve, 500));

// Closes every editor group, then waits out the time after a close in which the extension
// ignores tab switches.
const closeAll = async () => {
	await vscode.commands.executeCommand('workbench.action.closeAllGroups');
	await new Promise(resolve => setTimeout(resolve, 700));
};

suite('Editor Group File Links', () => {
	const files: Record<string, vscode.Uri> = {};

	const show = (name: string, viewColumn: vscode.ViewColumn) =>
		click(files[name], viewColumn);

	suiteSetup(async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egfl-'));
		for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
			const file = path.join(dir, `${name}.txt`);
			fs.writeFileSync(file, name);
			files[name] = vscode.Uri.file(file);
		}
		await closeAll();

		// Link a-b, then c-d, then e-f, each pair split across groups 1 and 2.
		for (const [left, right] of [['a', 'b'], ['c', 'd'], ['e', 'f']]) {
			await show(left, vscode.ViewColumn.One);
			await show(right, vscode.ViewColumn.Two);
			await vscode.commands.executeCommand(LINK_COMMAND);
		}
	});

	test('each link opens only its own partner', async () => {
		for (const [left, right] of [['a', 'b'], ['c', 'd'], ['e', 'f'], ['a', 'b']]) {
			await show(left, vscode.ViewColumn.One);
			assert.ok(
				await waitFor(() => activeUriIn(vscode.ViewColumn.Two) === files[right].fsPath),
				`switching to ${left} should open ${right} in group 2, got ${activeUriIn(vscode.ViewColumn.Two)}`,
			);
		}
	});

	test('links work from either side', async () => {
		await show('d', vscode.ViewColumn.Two);
		assert.ok(await waitFor(() => activeUriIn(vscode.ViewColumn.One) === files.c.fsPath));
	});

	test('switching to an unlinked file changes nothing else, but focusing a linked tab does', async () => {
		await show('e', vscode.ViewColumn.One);
		assert.ok(await waitFor(() => activeUriIn(vscode.ViewColumn.Two) === files.f.fsPath));

		await show('g', vscode.ViewColumn.One);
		await settle();
		assert.strictEqual(activeUriIn(vscode.ViewColumn.Two), files.f.fsPath);

		// Focus group 2, where f is still the active tab: its partner e comes back in group 1.
		await show('f', vscode.ViewColumn.Two);
		assert.ok(await waitFor(() => activeUriIn(vscode.ViewColumn.One) === files.e.fsPath));
	});
});

suite('Link numbering', () => {
	class MemoryState implements vscode.Memento {
		private values = new Map<string, unknown>();
		keys() {
			return [...this.values.keys()];
		}
		get<T>(key: string, defaultValue?: T): T {
			return (this.values.has(key) ? this.values.get(key) : defaultValue) as T;
		}
		async update(key: string, value: unknown) {
			this.values.set(key, JSON.parse(JSON.stringify(value)));
		}
	}

	const uri = (name: string) => vscode.Uri.file(path.join(os.tmpdir(), `${name}.txt`));
	const pair = (left: string, right: string) => [
		{ uri: uri(left).toString(), viewColumn: 1 },
		{ uri: uri(right).toString(), viewColumn: 2 },
	];
	const decoration = (store: LinkStore, name: string) =>
		store.provideFileDecoration(uri(name)) as vscode.FileDecoration | undefined;
	// The link number, read from the tooltip ("Link 2 with: ...").
	const linkNumber = (store: LinkStore, name: string) =>
		decoration(store, name)?.tooltip?.match(/^Link (\d+) with:/)?.[1];

	test('each link gets its own number, shared by its files', () => {
		const store = new LinkStore(new MemoryState());
		store.add(pair('a', 'b'));
		store.add(pair('c', 'd'));
		store.add(pair('e', 'f'));
		assert.deepStrictEqual(
			['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => linkNumber(store, name)),
			['1', '1', '2', '2', '3', '3', undefined],
		);
	});

	test('linked files show their link number and name their partners in the tooltip', () => {
		const store = new LinkStore(new MemoryState());
		store.add(pair('a', 'b'));
		store.add(pair('c', 'd'));
		assert.strictEqual(decoration(store, 'c')?.badge, '2');
		assert.strictEqual(decoration(store, 'd')?.badge, '2');
		const a = decoration(store, 'a');
		assert.strictEqual(a?.badge, '1');
		assert.ok(a?.tooltip?.includes('b.txt'), a?.tooltip);
		assert.ok(!a?.tooltip?.includes('a.txt'), a?.tooltip);
	});

	test('numbers stay put when a link is removed, and the lowest free number is reused', () => {
		const store = new LinkStore(new MemoryState());
		store.add(pair('a', 'b'));
		store.add(pair('c', 'd'));
		store.add(pair('e', 'f'));
		store.remove([uri('c')]);
		assert.strictEqual(decoration(store, 'd'), undefined);
		assert.strictEqual(linkNumber(store, 'e'), '3');
		store.add(pair('g', 'h'));
		assert.strictEqual(linkNumber(store, 'g'), '2');
	});

	test('every badge fits the two character limit VS Code enforces', () => {
		const segmenter = new Intl.Segmenter();
		for (let id = 1; id <= 150; id++) {
			const badge = linkBadge(id);
			if (id <= 99) {
				assert.strictEqual(badge, `${id}`);
				assert.ok([...segmenter.segment(badge ?? '')].length <= 2, `badge for link ${id} is "${badge}"`);
			} else {
				assert.strictEqual(badge, undefined, `link ${id} should have no badge`);
			}
		}
	});

	test('numbers survive a reload', () => {
		const state = new MemoryState();
		const store = new LinkStore(state);
		store.add(pair('a', 'b'));
		store.add(pair('c', 'd'));
		store.remove([uri('a')]);
		assert.strictEqual(linkNumber(new LinkStore(state), 'c'), '2');
	});
});

suite('File states', () => {
	class MemoryState implements vscode.Memento {
		private values = new Map<string, unknown>();
		keys() {
			return [...this.values.keys()];
		}
		get<T>(key: string, defaultValue?: T): T {
			return (this.values.has(key) ? this.values.get(key) : defaultValue) as T;
		}
		async update(key: string, value: unknown) {
			this.values.set(key, JSON.parse(JSON.stringify(value)));
		}
	}

	const root = vscode.Uri.file(path.join(os.tmpdir(), 'egfl-states'));
	const at = (...parts: string[]) => vscode.Uri.joinPath(root, ...parts);
	const entry = (uri: vscode.Uri, viewColumn: number) => ({ uri: uri.toString(), viewColumn });

	test('a renamed file keeps its link', () => {
		const store = new LinkStore(new MemoryState());
		store.add([entry(at('a.txt'), 1), entry(at('b.txt'), 2)]);
		store.rename([{ oldUri: at('a.txt'), newUri: at('renamed.txt') }]);
		assert.strictEqual(store.linkFor(at('a.txt')), undefined);
		assert.strictEqual(store.linkFor(at('renamed.txt'))?.id, 1);
		assert.ok(store.provideFileDecoration(at('b.txt'))?.tooltip?.includes('renamed.txt'));
	});

	test('files inside a renamed folder keep their links', () => {
		const store = new LinkStore(new MemoryState());
		store.add([entry(at('src', 'a.txt'), 1), entry(at('b.txt'), 2)]);
		store.rename([{ oldUri: at('src'), newUri: at('lib') }]);
		assert.strictEqual(store.linkFor(at('lib', 'a.txt'))?.id, 1);
		// A sibling whose name only starts with the folder's name is not inside it.
		store.add([entry(at('srcx.txt'), 1), entry(at('c.txt'), 2)]);
		store.rename([{ oldUri: at('lib'), newUri: at('other') }]);
		assert.strictEqual(store.linkFor(at('srcx.txt'))?.id, 2);
	});

	test('deleting a folder unlinks the files inside it', () => {
		const store = new LinkStore(new MemoryState());
		store.add([entry(at('src', 'a.txt'), 1), entry(at('b.txt'), 2), entry(at('c.txt'), 3)]);
		store.remove([at('src')]);
		assert.strictEqual(store.linkFor(at('src', 'a.txt')), undefined);
		assert.ok(!store.provideFileDecoration(at('b.txt'))?.tooltip?.includes('a.txt'));
		assert.strictEqual(store.linkFor(at('c.txt'))?.id, 1);
	});
});

suite('File states in the editor', () => {
	let dir: string;
	const file = (name: string) => vscode.Uri.file(path.join(dir, `${name}.txt`));
	const show = (uri: vscode.Uri, viewColumn: vscode.ViewColumn) =>
		click(uri, viewColumn);

	setup(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egfl-'));
		for (const name of ['p', 'q', 'r', 'other']) {
			fs.writeFileSync(path.join(dir, `${name}.txt`), name);
		}
		await closeAll();
	});

	test('a file renamed in VS Code still opens its partner', async () => {
		await show(file('p'), vscode.ViewColumn.One);
		await show(file('q'), vscode.ViewColumn.Two);
		await vscode.commands.executeCommand(LINK_COMMAND);

		const edit = new vscode.WorkspaceEdit();
		edit.renameFile(file('p'), file('p-renamed'));
		assert.ok(await vscode.workspace.applyEdit(edit));
		// Renaming replaces the open tab, which counts as closing it.
		await settle();
		await settle();

		// The open tab is renamed in place, so switch away first to make selecting it a real switch.
		await show(file('other'), vscode.ViewColumn.One);
		await show(file('other'), vscode.ViewColumn.Two);
		await show(file('p-renamed'), vscode.ViewColumn.One);
		assert.ok(await waitFor(() => activeUriIn(vscode.ViewColumn.Two) === file('q').fsPath));
	});

	test('a partner deleted outside VS Code is skipped and the rest still open', async () => {
		await show(file('p'), vscode.ViewColumn.One);
		await show(file('q'), vscode.ViewColumn.Two);
		await show(file('r'), vscode.ViewColumn.Three);
		await vscode.commands.executeCommand(LINK_COMMAND);

		await closeAll();
		fs.unlinkSync(file('q').fsPath);
		await show(file('other'), vscode.ViewColumn.One);
		await show(file('p'), vscode.ViewColumn.One);
		assert.ok(await waitFor(() => activeUriIn(vscode.ViewColumn.Three) === file('r').fsPath));
		assert.notStrictEqual(activeUriIn(vscode.ViewColumn.Two), file('q').fsPath);
	});
});

suite('Linking scenarios', () => {
	const UNLINK_COMMAND = 'editor-group-file-links.unlinkFile';
	const { One, Two, Three } = vscode.ViewColumn;
	let store: LinkStore;
	let dir: string;

	const file = (name: string) => vscode.Uri.file(path.join(dir, `${name}.txt`));
	const show = (name: string, viewColumn: vscode.ViewColumn) =>
		click(file(name), viewColumn);
	const link = () => vscode.commands.executeCommand(LINK_COMMAND);
	const linkOf = (name: string) => store.linkFor(file(name));
	// The files of a link as "name@group", sorted, for easy comparison.
	const members = (name: string) =>
		linkOf(name)
			?.files.map(f => `${path.basename(vscode.Uri.parse(f.uri).fsPath, '.txt')}@${f.viewColumn}`)
			.sort();
	const activeIs = (viewColumn: vscode.ViewColumn, name: string) => activeUriIn(viewColumn) === file(name).fsPath;

	// Shows each file in the group matching its position, then links them.
	const linkAcrossGroups = async (...names: string[]) => {
		for (const [index, name] of names.entries()) {
			await show(name, index + 1);
		}
		await link();
	};

	suiteSetup(async () => {
		const extension = vscode.extensions.all.find(e => e.id.endsWith('.editor-group-file-links'));
		assert.ok(extension, 'extension not found');
		store = ((await extension.activate()) as ExtensionApi).store;
	});

	setup(async () => {
		await closeAll();
		store.clear();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egfl-'));
		for (const name of ['a', 'b', 'c', 'x', 'y', 'z']) {
			fs.writeFileSync(path.join(dir, `${name}.txt`), name);
		}
	});

	test('linking files in 2 editor groups', async () => {
		await linkAcrossGroups('a', 'b');
		assert.strictEqual(vscode.window.tabGroups.all.length, 2);
		assert.deepStrictEqual(members('a'), ['a@1', 'b@2']);
		assert.strictEqual(linkOf('b'), linkOf('a'));
	});

	test('linking files in 3 editor groups', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		assert.strictEqual(vscode.window.tabGroups.all.length, 3);
		assert.deepStrictEqual(members('a'), ['a@1', 'b@2', 'c@3']);
		assert.strictEqual(linkOf('b'), linkOf('a'));
		assert.strictEqual(linkOf('c'), linkOf('a'));
	});

	test('clicking the currently active linked tab opens its linked files in the other groups', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		await show('x', Two);
		await show('y', Three);
		assert.ok(activeIs(One, 'a'), 'a should still be the active tab of group 1');

		// a is already group 1's active tab, so clicking it only moves focus to group 1.
		await show('a', One);
		assert.ok(await waitFor(() => activeIs(Two, 'b') && activeIs(Three, 'c')));
		assert.ok(activeIs(One, 'a'));
	});

	test('clicking a currently inactive linked tab opens its linked files in the other groups', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		await show('x', One);
		await show('y', Two);
		await show('z', Three);

		await show('a', One);
		assert.ok(await waitFor(() => activeIs(Two, 'b') && activeIs(Three, 'c')));
		assert.ok(activeIs(One, 'a'));
	});

	test('the Open Linked Files button reopens partners when the linked tab is already active and focused', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		await click(file('x'), Two);
		await click(file('y'), Three);
		// Focus group 1, then switch groups 2 and 3 away without moving focus. a is now the active
		// tab of the focused group, so clicking its tab would give no event.
		await click(file('a'), One);
		assert.ok(await waitFor(() => activeIs(Two, 'b') && activeIs(Three, 'c')));
		const options = (viewColumn: vscode.ViewColumn) => ({ viewColumn, preview: false, preserveFocus: true });
		await vscode.commands.executeCommand('vscode.open', file('x'), options(Two));
		await vscode.commands.executeCommand('vscode.open', file('y'), options(Three));
		await settle();
		assert.strictEqual(vscode.window.activeTextEditor?.viewColumn, One);
		assert.ok(activeIs(Two, 'x') && activeIs(Three, 'y'));

		await vscode.commands.executeCommand('editor-group-file-links.openLinkedFiles', file('a'));
		assert.ok(await waitFor(() => activeIs(Two, 'b') && activeIs(Three, 'c')));
		assert.strictEqual(vscode.window.activeTextEditor?.viewColumn, One);
	});

	test('unlinking a file from a link of 3 or more keeps the link', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		const id = linkOf('a')?.id;

		await vscode.commands.executeCommand(UNLINK_COMMAND, file('a'));
		assert.strictEqual(linkOf('a'), undefined);
		assert.deepStrictEqual(members('b'), ['b@2', 'c@3']);
		assert.strictEqual(linkOf('b')?.id, id);
	});

	test('unlinking a file from a link of 2 removes the link', async () => {
		await linkAcrossGroups('a', 'b');

		await vscode.commands.executeCommand(UNLINK_COMMAND, file('a'));
		assert.strictEqual(linkOf('a'), undefined);
		assert.strictEqual(linkOf('b'), undefined);
		assert.strictEqual(store.linkedUris().length, 0);
	});

	test('switching to an unlinked file only changes the editor group it is in', async () => {
		await linkAcrossGroups('a', 'b', 'c');

		await show('x', Two);
		await settle();
		assert.ok(activeIs(One, 'a'));
		assert.ok(activeIs(Two, 'x'));
		assert.ok(activeIs(Three, 'c'));
	});

	test('untitled files can be linked', async () => {
		const untitled = await vscode.workspace.openTextDocument({ content: 'draft' });
		await click(untitled, One);
		await show('b', Two);
		await link();
		assert.strictEqual(linkOf('b'), store.linkFor(untitled.uri));

		await show('x', Two);
		await show('x', One);
		await click(untitled, One);
		assert.ok(await waitFor(() => activeIs(Two, 'b')));
		await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
	});

	test('saving an untitled file moves its link to the saved file', async () => {
		// An untitled file with a path saves there without asking where.
		const target = file('saved');
		const untitled = await vscode.workspace.openTextDocument(target.with({ scheme: 'untitled' }));
		const editor = await click(untitled, One);
		await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'draft'));
		await show('b', Two);
		await link();

		assert.ok(await untitled.save());
		assert.ok(await waitFor(() => store.linkFor(target) !== undefined), 'the saved file should be linked');
		assert.strictEqual(store.linkFor(untitled.uri), undefined);
		assert.deepStrictEqual(members('b'), ['b@2', 'saved@1']);
	});

	test('closing an untitled file without saving unlinks it', async () => {
		const untitled = await vscode.workspace.openTextDocument({ content: 'draft' });
		await click(untitled, One);
		await show('b', Two);
		await show('c', Three);
		await link();

		await click(untitled, One);
		await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		assert.ok(await waitFor(() => store.linkFor(untitled.uri) === undefined));
		assert.deepStrictEqual(members('b'), ['b@2', 'c@3']);
	});

	test('linking 3 groups where 2 are already linked links all 3 and leaves no old link behind', async () => {
		await linkAcrossGroups('a', 'b');
		await show('c', Three);
		await link();

		assert.deepStrictEqual(members('a'), ['a@1', 'b@2', 'c@3']);
		assert.strictEqual(linkOf('b'), linkOf('a'));
		assert.strictEqual(linkOf('c'), linkOf('a'));
		// Each file is in exactly one link, so the old link of a and b is gone.
		assert.strictEqual(store.linkedUris().length, 3);
	});
});
