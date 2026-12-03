import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

// The longest following a link may take, from the user's switch showing in its group to every
// partner showing in its own, before it becomes noticeable.
const LIMIT_MS = 75;

suite('Switching', () => {
	let dir: string;
	const file = (name: string) => vscode.Uri.file(path.join(dir, `${name}.txt`));
	const show = (name: string, viewColumn: number) =>
		vscode.window.showTextDocument(file(name), { viewColumn, preview: false });
	const activeIn = (viewColumn: number) => {
		const input = vscode.window.tabGroups.all.find(g => g.viewColumn === viewColumn)?.activeTab?.input;
		return input instanceof vscode.TabInputText ? input.uri.fsPath : undefined;
	};
	const activeIs = (viewColumn: number, name: string) => activeIn(viewColumn) === file(name).fsPath;
	const snapshot = () => vscode.window.tabGroups.all.map(g => g.activeTab?.label).join(' | ');
	const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

	// Resolves with the time at which the condition first holds, checked on every tab event.
	const whenTabs = (condition: () => boolean, timeoutMs = 2000) =>
		new Promise<number>((resolve, reject) => {
			if (condition()) {
				return resolve(performance.now());
			}
			const timer = setTimeout(() => {
				listener.dispose();
				reject(new Error(`timed out, groups show ${snapshot()}`));
			}, timeoutMs);
			const listener = vscode.window.tabGroups.onDidChangeTabs(() => {
				if (condition()) {
					clearTimeout(timer);
					listener.dispose();
					resolve(performance.now());
				}
			});
		});

	// Counts changes of active tab in any group over the given time, to catch the extension still
	// switching tabs once it should be done.
	const switchesDuring = async (ms: number) => {
		let switches = 0;
		let last = snapshot();
		const listener = vscode.window.tabGroups.onDidChangeTabs(() => {
			const now = snapshot();
			if (now !== last) {
				switches++;
				last = now;
			}
		});
		await pause(ms);
		listener.dispose();
		return switches;
	};

	// Switches every group away from the a-b-c link.
	const showUnlinked = async () => {
		await show('x', 1);
		await show('y', 2);
		await show('z', 3);
	};

	setup(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllGroups');
		// Wait out the time after a close in which the extension ignores tab switches.
		await pause(700);
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egfl-'));
		for (const name of ['a', 'b', 'c', 'x', 'y', 'z']) {
			fs.writeFileSync(file(name).fsPath, name);
		}
		await show('a', 1);
		await show('b', 2);
		await show('c', 3);
		await vscode.commands.executeCommand('editor-group-file-links.linkOpenedFiles');
	});

	test('every switch to a linked file opens its partners', async () => {
		for (let round = 0; round < 8; round++) {
			await showUnlinked();
			await show('a', 1);
			await whenTabs(() => activeIs(2, 'b') && activeIs(3, 'c'));
		}
	});

	test('the clicked group keeps the cursor and nothing else switches afterwards', async () => {
		await showUnlinked();
		await show('a', 1);
		await whenTabs(() => activeIs(2, 'b') && activeIs(3, 'c'));
		assert.strictEqual(await switchesDuring(600), 0, `groups kept switching, now ${snapshot()}`);
		assert.strictEqual(vscode.window.activeTextEditor?.viewColumn, 1);
		assert.strictEqual(vscode.window.activeTextEditor?.document.uri.fsPath, file('a').fsPath);
		// The clicked file is opened last, so VS Code also reports its group as the active one.
		assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, 1);
	});

	test('switching away right after following a link is not undone', async () => {
		for (let round = 0; round < 5; round++) {
			await showUnlinked();
			await pause(50);
			await show('a', 1);
			await whenTabs(() => activeIs(2, 'b') && activeIs(3, 'c'));
			// The user moves on as soon as the partners show.
			await show('x', 1);
			await pause(400);
			assert.ok(activeIs(1, 'x'), `round ${round}: group 1 was switched back, groups show ${snapshot()}`);
		}
	});

	test('a switch made while partners are opening still counts', async () => {
		await showUnlinked();
		await vscode.commands.executeCommand('editor-group-file-links.linkOpenedFiles');
		// a-b-c and x-y-z are linked. Pick one link, then the other before the first has finished.
		void show('a', 1);
		await show('x', 1);
		await whenTabs(() => activeIs(1, 'x') && activeIs(2, 'y') && activeIs(3, 'z'));
		await pause(400);
		assert.ok(activeIs(1, 'x') && activeIs(2, 'y') && activeIs(3, 'z'), `groups show ${snapshot()}`);
	});

	test('switching between two links in the focused group switches every group', async () => {
		await showUnlinked();
		await vscode.commands.executeCommand('editor-group-file-links.linkOpenedFiles');
		// a-b-c and x-y-z are linked, all three groups now show x-y-z.
		for (const [left, middle, right] of [['a', 'b', 'c'], ['x', 'y', 'z'], ['a', 'b', 'c'], ['x', 'y', 'z']]) {
			await pause(400);
			await show(left, 1);
			await whenTabs(() => activeIs(1, left) && activeIs(2, middle) && activeIs(3, right));
			await pause(400);
			assert.ok(
				activeIs(1, left) && activeIs(2, middle) && activeIs(3, right),
				`after choosing ${left} in group 1, groups show ${snapshot()}`,
			);
		}
	});

	test('switching to another link from a different group than the focused one switches every group', async () => {
		await showUnlinked();
		await vscode.commands.executeCommand('editor-group-file-links.linkOpenedFiles');
		// a-b-c and x-y-z are linked, all three groups now show x-y-z.
		await pause(400);
		await show('a', 1);
		await whenTabs(() => activeIs(2, 'b') && activeIs(3, 'c'));
		// Group 1 has the cursor. Choose the other link in group 2.
		await pause(400);
		await show('y', 2);
		await whenTabs(() => activeIs(1, 'x') && activeIs(3, 'z'));
		await pause(400);
		assert.ok(activeIs(1, 'x') && activeIs(2, 'y') && activeIs(3, 'z'), `groups show ${snapshot()}`);
	});

	test('a linked file chosen in a partner group stays there', async () => {
		// a belongs to group 1, but the user opens it in group 2, where its partner b belongs.
		await show('a', 2);
		await pause(400);
		assert.ok(activeIs(2, 'a'), `group 2 was switched to ${activeIn(2)}`);
		assert.ok(activeIs(3, 'c'));
	});

	// Skipped until the speed work: following a link currently takes about 100-200 ms.
	test.skip(`every switch to a linked file opens its partners within ${LIMIT_MS} ms`, async () => {
		const times: number[] = [];
		for (let round = 0; round < 10; round++) {
			await showUnlinked();
			await pause(50);
			const switched = whenTabs(() => activeIs(1, 'a'));
			const followed = whenTabs(() => activeIs(1, 'a') && activeIs(2, 'b') && activeIs(3, 'c'));
			void show('a', 1);
			times.push((await followed) - (await switched));
		}
		const slow = times.filter(t => t > LIMIT_MS);
		assert.strictEqual(slow.length, 0, `over ${LIMIT_MS} ms: ${times.map(t => t.toFixed(1)).join(', ')}`);
	});

	test.skip(`partners without a tab are opened within ${LIMIT_MS} ms`, async () => {
		// Closing the partners' tabs means the extension has to find them on disk first.
		await showUnlinked();
		const partnerTabs = vscode.window.tabGroups.all
			.flatMap(group => group.tabs)
			.filter(tab => tab.label === 'b.txt' || tab.label === 'c.txt');
		await vscode.window.tabGroups.close(partnerTabs);
		await pause(700);

		const switched = whenTabs(() => activeIs(1, 'a'));
		const followed = whenTabs(() => activeIs(2, 'b') && activeIs(3, 'c'));
		void show('a', 1);
		const time = (await followed) - (await switched);
		assert.ok(time < LIMIT_MS, `took ${time.toFixed(1)} ms`);
	});
});
