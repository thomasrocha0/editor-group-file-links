import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LinkStore } from '../extension';
import { closeAll, getStore, LINK_COMMAND, makeFiles } from './helpers';

const CONTEXT_KEY = 'editorGroupFileLinks.linkedFiles';

suite('Commands and menus', () => {
	let store: LinkStore;
	let file: (name: string) => vscode.Uri;

	const show = (name: string, viewColumn: number) =>
		vscode.window.showTextDocument(file(name), { viewColumn, preview: false });
	const linkAcrossGroups = async (...names: string[]) => {
		for (const [index, name] of names.entries()) {
			await show(name, index + 1);
		}
		await vscode.commands.executeCommand(LINK_COMMAND);
	};

	suiteSetup(async () => {
		store = await getStore();
	});

	setup(async () => {
		await closeAll();
		store.clear();
		file = makeFiles(['a', 'b', 'c', 'd']);
	});

	test('Remove All Links removes every link', async () => {
		await linkAcrossGroups('a', 'b');
		await linkAcrossGroups('c', 'd');
		assert.strictEqual(store.linkedUris().length, 4);

		await vscode.commands.executeCommand('editor-group-file-links.unlinkAll');
		assert.strictEqual(store.linkedUris().length, 0);
		for (const name of ['a', 'b', 'c', 'd']) {
			assert.strictEqual(store.linkFor(file(name)), undefined, `${name} is still linked`);
		}
	});

	// Tests cannot see menus. What decides whether "Unlink File" (tab right-click menu) and the
	// "Open Linked Files" title bar button show is the "when" clause in package.json, which reads
	// a list of linked files the extension hands VS Code through setContext. These two tests
	// cover each half.
	test('the menu entries only show on linked files', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
		const when = `resourcePath in ${CONTEXT_KEY}`;
		assert.deepStrictEqual(
			manifest.contributes.menus['editor/title/context'].map((m: { command: string; when: string }) => [m.command, m.when]),
			[['editor-group-file-links.unlinkFile', when]],
		);
		assert.deepStrictEqual(
			manifest.contributes.menus['editor/title'].map((m: { command: string; when: string }) => [m.command, m.when]),
			[['editor-group-file-links.openLinkedFiles', when]],
		);
	});

	test('VS Code is told which files are linked whenever links change', async () => {
		// Record what the extension hands to setContext. Tests and the extension share the same
		// vscode module, so wrapping executeCommand here sees the extension's calls.
		const sent: string[][] = [];
		const original = vscode.commands.executeCommand;
		vscode.commands.executeCommand = (<T>(command: string, ...rest: unknown[]) => {
			if (command === 'setContext' && rest[0] === CONTEXT_KEY) {
				sent.push(rest[1] as string[]);
			}
			return original(command, ...rest) as Thenable<T>;
		}) as typeof vscode.commands.executeCommand;
		try {
			const latest = () => sent[sent.length - 1]?.slice().sort();

			await linkAcrossGroups('a', 'b');
			assert.deepStrictEqual(latest(), [file('a').fsPath, file('b').fsPath].sort());

			await linkAcrossGroups('c', 'd');
			assert.deepStrictEqual(latest(), ['a', 'b', 'c', 'd'].map(n => file(n).fsPath).sort());

			await vscode.commands.executeCommand('editor-group-file-links.unlinkFile', file('c'));
			assert.deepStrictEqual(latest(), [file('a').fsPath, file('b').fsPath].sort());

			await vscode.commands.executeCommand('editor-group-file-links.unlinkAll');
			assert.deepStrictEqual(latest(), []);
		} finally {
			vscode.commands.executeCommand = original;
		}
	});

	// Tests cannot see what VS Code draws on a tab either. VS Code redraws a file's link number
	// when the extension reports that the file's decoration changed, so this checks those reports.
	test('the link number is refreshed on exactly the files whose link changed', async () => {
		const reported: string[][] = [];
		const listener = store.onDidChangeFileDecorations(uris => reported.push(uris.map(u => u.fsPath).sort()));
		try {
			const entry = (name: string, viewColumn: number) => ({ uri: file(name).toString(), viewColumn });
			store.add([entry('a', 1), entry('b', 2)]);
			assert.deepStrictEqual(reported.pop(), [file('a').fsPath, file('b').fsPath].sort());

			// Moving b into a new link with c changes a (left on its own, so unlinked), b and c.
			reported.length = 0;
			store.add([entry('c', 1), entry('b', 2)]);
			const changed = new Set(reported.flat());
			for (const name of ['a', 'b', 'c']) {
				assert.ok(changed.has(file(name).fsPath), `${name} was not refreshed`);
			}
			assert.ok(!changed.has(file('d').fsPath), 'd was refreshed but never linked');
		} finally {
			listener.dispose();
		}
	});
});
