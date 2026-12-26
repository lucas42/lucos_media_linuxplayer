import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

// Stand in for the mplayer binary, and stop mplayer.js's status interval holding the test run open
const fakeMplayer = Object.assign(new EventEmitter(), {
	stdout: new EventEmitter(),
	stderr: new EventEmitter(),
	stdin: { write: () => true },
});
mock.method(childProcess, 'spawn', () => fakeMplayer);
syncBuiltinESMExports();
mock.timers.enable({ apis: ['setInterval'] });
await import('../src/mplayer.js');

function captureOutput(t) {
	const output = [];
	for (const method of ['debug', 'log', 'info', 'warn', 'error']) {
		t.mock.method(console, method, (...args) => output.push(args.join(' ')));
	}
	return () => output.join('\n');
}

test('"Playing" and "Track Finished" log the URL without credentials', t => {
	const output = captureOutput(t);
	fakeMplayer.stdout.emit('data', Buffer.from('Playing https://user:secret@host/path.\nEOF code: 1\n'));
	assert.match(output(), /Playing track https:\/\/host\/path/);
	assert.match(output(), /Track Finished https:\/\/host\/path/);
	assert.doesNotMatch(output(), /user|secret/);
});

test('unrecognised stderr line is logged without credentials', t => {
	const output = captureOutput(t);
	fakeMplayer.stderr.emit('data', Buffer.from('Failed to open https://user:secret@host/path\n'));
	assert.match(output(), /Failed to open https:\/\/host\/path/);
	assert.doesNotMatch(output(), /user|secret/);
});
