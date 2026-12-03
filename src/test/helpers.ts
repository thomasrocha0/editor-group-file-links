import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExtensionApi, LinkStore } from '../extension';

export const LINK_COMMAND = 'editor-group-file-links.linkOpenedFiles';

export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The extension's link store, activating the extension if needed.
export async function getStore(): Promise<LinkStore> {
	const extension = vscode.extensions.all.find(e => e.id.endsWith('.editor-group-file-links'));
	assert.ok(extension, 'extension not found');
	return ((await extension.activate()) as ExtensionApi).store;
}

// Closes every editor group, then waits out the time after a close in which the extension
// ignores tab switches.
export async function closeAll() {
	await vscode.commands.executeCommand('workbench.action.closeAllGroups');
	await pause(700);
}

// Writes each named file into a new temporary folder and returns a lookup for their URIs.
// Names without an extension get ".txt".
export function makeFiles(names: string[], contents: (name: string) => string | Uint8Array = name => name) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egfl-'));
	const file = (name: string) => vscode.Uri.file(path.join(dir, path.extname(name) ? name : `${name}.txt`));
	for (const name of names) {
		fs.writeFileSync(file(name).fsPath, contents(name));
	}
	return file;
}

// The file shown by the active tab of a group, for any tab kind backed by a single file.
export function activeUriIn(viewColumn: number): string | undefined {
	const input = vscode.window.tabGroups.all.find(g => g.viewColumn === viewColumn)?.activeTab?.input;
	if (
		input instanceof vscode.TabInputText ||
		input instanceof vscode.TabInputCustom ||
		input instanceof vscode.TabInputNotebook
	) {
		return input.uri.fsPath;
	}
	return undefined;
}

export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) {
			return false;
		}
		await pause(25);
	}
	return true;
}

export const snapshot = () => vscode.window.tabGroups.all.map(g => g.activeTab?.label).join(' | ');
