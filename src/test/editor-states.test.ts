import * as assert from 'assert';
import * as vscode from 'vscode';
import { LinkStore } from '../extension';
import { activeUriIn, closeAll, getStore, LINK_COMMAND, makeFiles, pause, snapshot, waitFor } from './helpers';

// A 1x1 PNG, so VS Code opens it in its image preview rather than a text editor.
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64',
);

suite('Editor states', () => {
	let store: LinkStore;
	let file: (name: string) => vscode.Uri;

	// Opens a file the way clicking it does. vscode.open handles images too, where
	// showTextDocument would refuse a binary file.
	const show = (name: string, viewColumn: number) =>
		vscode.commands.executeCommand('vscode.open', file(name), { viewColumn, preview: false });
	const activeIs = (viewColumn: number, name: string) => activeUriIn(viewColumn) === file(name).fsPath;
	const groupIn = (viewColumn: number) => vscode.window.tabGroups.all.find(g => g.viewColumn === viewColumn);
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
		file = makeFiles(['a', 'b', 'c', 'x', 'y', 'img.png'], name => (name === 'img.png' ? PNG : name));
	});

	test('closing a group does not reopen it for the files linked there', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		const third = groupIn(3);
		assert.ok(third);
		await vscode.window.tabGroups.close(third);
		await pause(1000);
		assert.strictEqual(vscode.window.tabGroups.all.length, 2, `groups show ${snapshot()}`);
		assert.ok(activeIs(1, 'a') && activeIs(2, 'b'), `groups show ${snapshot()}`);
	});

	test('closing a tab that reveals a linked tab does not open its partners', async () => {
		await linkAcrossGroups('a', 'b');
		// Cover a with x in group 1, and move group 2 off b.
		await show('x', 1);
		await show('y', 2);
		await pause(300);

		const xTab = groupIn(1)?.tabs.find(tab => tab.isActive);
		assert.ok(xTab && activeIs(1, 'x'));
		await vscode.window.tabGroups.close(xTab);
		await pause(1000);
		assert.ok(activeIs(1, 'a'), `group 1 should reveal a, groups show ${snapshot()}`);
		assert.ok(activeIs(2, 'y'), `group 2 should keep y, groups show ${snapshot()}`);
	});

	// Known limitation: for half a second after any tab or group closes, the extension ignores all
	// switches, so a click on a linked tab in that time is lost. Enable this when that is fixed.
	test.skip('a click on a linked tab right after closing another tab still counts', async () => {
		await linkAcrossGroups('a', 'b');
		await show('x', 1);
		await show('y', 2);
		await show('c', 1);
		await pause(300);

		const cTab = groupIn(1)?.tabs.find(tab => tab.isActive);
		assert.ok(cTab);
		await vscode.window.tabGroups.close(cTab);
		await show('a', 1);
		assert.ok(await waitFor(() => activeIs(2, 'b')), `groups show ${snapshot()}`);
	});

	test('an image can be linked and followed in both directions', async () => {
		await linkAcrossGroups('a', 'img.png');
		assert.strictEqual(store.linkFor(file('img.png')), store.linkFor(file('a')));
		assert.ok(store.linkFor(file('a')));

		await show('y', 2);
		await show('x', 1);
		await show('a', 1);
		assert.ok(await waitFor(() => activeIs(2, 'img.png')), `groups show ${snapshot()}`);

		// Switch group 2 away and back so choosing the image is a tab switch. Clicking an image tab
		// that is already active in another group only moves focus, which the extension sees only
		// for text editors. The pause also clears the time in which the extension ignores
		// switches to the image it just opened.
		await show('x', 1);
		await show('y', 2);
		await pause(400);
		await show('img.png', 2);
		assert.ok(await waitFor(() => activeIs(1, 'a')), `groups show ${snapshot()}`);
	});

	test('a diff view of a linked file does not open its partners', async () => {
		await linkAcrossGroups('a', 'b');
		await show('y', 2);
		await pause(300);

		await vscode.commands.executeCommand('vscode.diff', file('x'), file('a'), 'x ↔ a', { viewColumn: 1 });
		await pause(1000);
		assert.ok(activeIs(2, 'y'), `group 2 should keep y, groups show ${snapshot()}`);
	});

	test('a group showing a diff view is left out when linking', async () => {
		await vscode.commands.executeCommand('vscode.diff', file('x'), file('a'), 'x ↔ a', { viewColumn: 1 });
		await show('b', 2);
		await show('c', 3);
		await vscode.commands.executeCommand(LINK_COMMAND);

		assert.strictEqual(store.linkFor(file('a')), undefined);
		assert.strictEqual(store.linkFor(file('x')), undefined);
		assert.deepStrictEqual(
			store.linkFor(file('b'))?.files.map(f => f.viewColumn),
			[2, 3],
		);
	});

	test('a partner whose group was closed opens in a new group', async () => {
		await linkAcrossGroups('a', 'b', 'c');
		const third = groupIn(3);
		assert.ok(third);
		await vscode.window.tabGroups.close(third);
		await pause(700);

		await show('x', 1);
		await show('a', 1);
		assert.ok(await waitFor(() => activeIs(3, 'c')), `groups show ${snapshot()}`);
		assert.ok(activeIs(2, 'b'));
	});
});
