import { listenExisting } from 'lucos_pubsub';
import { put, del } from './manager.js';
import localDevice from './local-device.js';
import { spawn } from 'child_process';
import { parseLine } from './mplayer-parse.js';
import { decideVolumeWrite } from './volume-state.js';


const status = {
	url: null, // The URL of the track playing
	currentTime: 0, // How far the current track has progressed
	isPlaying: false, // Whether mplayer is current playing a track
	volume: null, // Value between 0 and 100 represent the volume mplayer has CONFIRMED applying (see audioReady) — not merely requested
	desiredVolume: null, // Most recently requested volume (0-100) from the server, re-applied once audioReady flips true
	audioReady: false, // Whether mplayer has emitted a `time` event for the current track — before this, a `volume` write may be silently dropped
	lastCodecError: null, // { message, timestamp } — set when mpg123 emits a stream error; used to distinguish codec aborts from natural EOF
	playStartTime: null, // Date.now() when mplayer starts playing the current track
};

// Tracks how many consecutive track errors have occurred without a successful completion.
// Used to compute exponential backoff delays before reporting errors to the server,
// preventing rapid-fire error storms when the audio driver or network is broken.
let consecutiveErrors = 0;

// UUIDs for which an error report is currently in-flight (sleeping through backoff or awaiting the
// DELETE response).  New calls for the same UUID return early rather than queuing up, preventing
// the trickle→burst cascade that occurs when mplayer emits many error lines in rapid succession.
const pendingErrorUuids = new Set();

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Report a track error to the server with exponential backoff.
 *
 * First error in a sequence is reported immediately; subsequent consecutive errors
 * are delayed by 2^(n-1) seconds (1 s, 2 s, 4 s, … capped at 30 s).
 * The counter resets when a track completes successfully.
 *
 * De-duplication: if a report for this UUID is already in-flight, the call returns
 * immediately.  This collapses the burst of error callbacks mplayer emits for a
 * broken stream into a single DELETE, preventing the trickle→burst cascade.
 *
 * Track-advance guard: if the track advances before the backoff sleep expires, the
 * pending report is silently dropped — the UUID is no longer the current track and
 * there is nothing meaningful to report.
 */
async function reportTrackError(playlist, uuid, reason) {
	if (pendingErrorUuids.has(uuid)) return;
	pendingErrorUuids.add(uuid);
	try {
		consecutiveErrors++;
		const backoffMs = consecutiveErrors > 1
			? Math.min(Math.pow(2, consecutiveErrors - 2) * 1000, 30000)
			: 0;
		if (backoffMs > 0) {
			console.warn(`Backing off ${backoffMs}ms before reporting track error (${consecutiveErrors} consecutive errors)`);
			await sleep(backoffMs);
			if (status.uuid !== uuid) {
				console.debug(`Skipping error report for ${uuid} — track has advanced`);
				return;
			}
		}
		await del(`v3/playlist/${playlist}/${uuid}?action=error`, reason);
	} catch (error) {
		console.error(`Failed to report track error to server: ${error}`);
	} finally {
		pendingErrorUuids.delete(uuid);
	}
}

function processTerminated(code, signal) {
	if (code) {
		console.error(`mplayer quit with error code ${code} / ${signal}`);
	} else {
		console.error(`mplayer quit without error / ${signal}`);
	}
	process.exit(1);
}

function onStdout(buffer) {
	processData(buffer, false);
}
function onStderr(buffer) {
	processData(buffer, true);
}

function processData(buffer, isError) {
	const allData = buffer.toString();
	// data may contain multiple lines at once, so split them and process line-by-line
	allData.split("\n").forEach(singleLine => {
		// mplayer echoes the authenticated media URL, so strip credentials before anything logs or forwards it
		const data = singleLine.trim().replace(/(\bhttps?:\/\/)[^\/\s]*@/g, '$1');
		if (!data) return;
		const event = parseLine(data, isError);
		if (event.type === 'playing') {
			status.isPlaying = true;
			status.url = event.url;
			status.lastCodecError = null;
			status.playStartTime = Date.now();
			console.info(`Playing track ${status.url}`);
		} else if (event.type === 'time') {
			const newTime = event.seconds;
			const prevTime = parseFloat(status.currentTime);
			if (!isNaN(prevTime) && newTime < prevTime) {
				console.warn(`live-position regression: ${prevTime} → ${newTime} uuid=${status.uuid}`);
			}
			status.currentTime = event.raw;
			// First time event since changeTrack() means mplayer's audio chain is
			// now genuinely up — reassert the last-requested volume so it isn't
			// stuck on whatever the ALSA mixer was last left at (see #139).
			if (!status.audioReady) {
				status.audioReady = true;
				if (status.desiredVolume !== null) {
					setVolume(status.desiredVolume).catch(error => console.error("Failed to reassert volume once audio was ready", error));
				}
			}
		} else if (event.type === 'eof') {
			const durationMs = status.playStartTime ? Date.now() - status.playStartTime : null;
			const durationStr = durationMs !== null ? `${Math.round(durationMs / 1000)}s` : 'unknown duration';
			status.isPlaying = false;
			if (event.code == "4") {
				// Don't take action in response to a proactive stop command
				console.debug("Taking no action as track was proactively stopped");
			} else {
				const recentCodecError = status.lastCodecError
					&& (Date.now() - status.lastCodecError.timestamp) < 2000;
				const playlist = 'null'; // For now, the playlist slug isn't used (but needs to be part of the url).  Set it to null until there's an easier way to derive it.
				if (recentCodecError) {
					console.warn(`Track aborted after ${durationStr} (EOF code ${event.code}) due to codec error: ${status.lastCodecError.message}  [uuid: ${status.uuid}]`);
					reportTrackError(playlist, status.uuid, status.lastCodecError.message);
				} else {
					console.info(`Track Finished ${status.url} after ${durationStr} with status ${event.code} (end-of-stream).  [uuid: ${status.uuid}]`);
					consecutiveErrors = 0;
					del(`v3/playlist/${playlist}/${status.uuid}?action=complete`)
						.catch(error => console.error("Failed to report track completion to server", error));
				}
				status.lastCodecError = null;
			}
		} else if (event.type === 'audio') {
			if (event.format === "no sound") {
				console.error("mplayer can't output any sound.  Exiting...");
				process.exit(2);
			}
			console.log(`Type of audio: ${event.format}`);
		} else if (event.type === 'stream_error') {
			console.warn(`Track errored with "${event.reason}"`);
			const playlist = 'null'; // For now, the playlist slug isn't used (but needs to be part of the url).  Set it to null until there's an easier way to derive it.
			reportTrackError(playlist, status.uuid, event.reason);
		} else if (event.type === 'http_error') {
			console.warn(`Track errored with "${event.reason}"`);
			const playlist = 'null'; // For now, the playlist slug isn't used (but needs to be part of the url).  Set it to null until there's an easier way to derive it.
			reportTrackError(playlist, status.uuid, event.reason);
		} else if (event.type === 'fatal_error') {
			console.warn(`Track errored with fatal mplayer error: "${event.reason}"`);
			const playlist = 'null'; // For now, the playlist slug isn't used (but needs to be part of the url).  Set it to null until there's an easier way to derive it.
			reportTrackError(playlist, status.uuid, event.reason);
		} else if (event.type === 'codec_error') {
			status.lastCodecError = { message: event.message, timestamp: Date.now() };
			console.warn(`Codec error: ${event.message}`);
		} else {
			// unknown — log at the appropriate level
			if (isError) console.warn(data);
			else console.debug(data);
		}
	});
}

// mplayer logs some errors when these aren't set.  (Not sure it make much functional difference, but nice for clearer logs)
const mplayerEnv = {
	TERM: 'vt100',
	HOME: process.env.HOME,
};
const mplayerArgs = [
	'-msglevel', 'global=6', '-msglevel', 'cplayer=4', // Set the verbosity of mplayer logging
	'-slave', '-idle', // Tell mplayer to read commands from stdin, rather than keyboard events.  Also, don't quit while waiting for new commands
	'-nolirc', // Disable infrared remote control support to avoid warnings in logs
	'-cache', '16384', // 16 MB cache — largest track on the estate is ~12 MB, so this covers the whole file in RAM
	'-cache-min', '80', // Start playback once cache is 80% full — eliminates mid-playback Range requests and the cache-pointer mishap that causes mpg123 failures
]

const mplayer = spawn('mplayer', mplayerArgs, { env: mplayerEnv });

mplayer.stdout.on('data', onStdout);
mplayer.stderr.on('data', onStderr);
mplayer.on('exit', processTerminated);


async function updateCurrentAudio(data) {
	const now = data.tracks[0];
	// Must have a track before we can play — an empty queue with isPlaying still
	// true (e.g. after it drains, or a restore from mid-queue) falls through to
	// pauseTrack() below instead of throwing on the unguarded dereference (#146).
	const shouldPlay = Boolean(now) && data.isPlaying && localDevice.isCurrent();
	if (shouldPlay) {
		if (status.uuid !== now.uuid) {
			await changeTrack(now);
		}
		if (status.currentTime < now.currentTime) {
			const delta = (now.currentTime - parseFloat(status.currentTime)).toFixed(2);
			console.warn(`catch-up seek: ${status.currentTime} → ${now.currentTime} (Δ${delta}s) uuid=${status.uuid}`);
			await mplayer.stdin.write(`seek ${now.currentTime} 2\n`); // According to docs; "2 is a seek to an absolute position of <value> seconds."
		}
		if (!status.isPlaying) {
			status.isPlaying = true;
			console.info(`Unpausing Track`);
			await mplayer.stdin.write("pause\n");
		}
		await setVolume(data.volume);
	} else {
		await pauseTrack();
	}
}
/**
 * Inserts credentials into a track's url
 */
async function authenticateTrack(href) {
	const url = new URL(href);
	url.username = `lucos_media_linuxplayer-${process.env.ENVIRONMENT}`;
	url.password = process.env.KEY_LUCOS_PRIVATE;
	return url.href;
}
async function changeTrack(track) {
	console.info(`Play track ${track.url} from ${track.currentTime} seconds`);
	await mplayer.stdin.write('stop\n');
	const authenticatedUrl = await authenticateTrack(track.url);
	await mplayer.stdin.write(`loadfile "${authenticatedUrl}" \n`);
	status.isPlaying = true;
	status.uuid = track.uuid;
	status.currentTime = track.currentTime || 0; // Reset so A: updates from the new track don't look like regressions
	status.audioReady = false; // New track — don't trust status.volume as applied until mplayer confirms via a time event
	if (track.currentTime > 0) {
		await mplayer.stdin.write(`seek ${track.currentTime} 2\n`); // According to docs; "2 is a seek to an absolute position of <value> seconds."
	}
}
async function pauseTrack() {
	if (!status.isPlaying) return;
	status.isPlaying = false;
	console.info(`Pausing Track`);
	await mplayer.stdin.write("pause\n");

	// Send the server an update to let it know how far the track progressed
	await updateTrackStatus();
}
async function setVolume(volume) {
	status.desiredVolume = volume;
	const { normalisedVol, skipWrite, confirm } = decideVolumeWrite(status, volume);
	if (skipWrite) return;
	await mplayer.stdin.write(`volume ${normalisedVol} 1\n`); // Final argument here sets volume to absolute number, rather than relative
	// Only trust the write into the cache once mplayer's audio is confirmed up —
	// otherwise this may be the command mplayer silently drops (see #139), and
	// caching it anyway would stop it ever being retried.
	if (confirm) {
		status.volume = normalisedVol;
		console.info(`Volume at ${normalisedVol}%`);
	}
}


async function updateTrackStatus() {
	if (!status.uuid) return;
	const playlist = 'null'; // For now, the playlist slug isn't used (but needs to be part of the url).  Set it to null until there's an easier way to derive it.
	await put(`v3/playlist/${playlist}/${status.uuid}/current-time`, status.currentTime);
}

// Send periodic status updates to keep server-side position fresh
setInterval(() => {
	if (status.isPlaying && localDevice.isCurrent()) {
		updateTrackStatus().catch(error => console.error("Error sending periodic status update", error));
	}
}, 10000);

// Push position immediately when device becomes not-current
listenExisting("device_notcurrent", () => updateTrackStatus().catch(error => console.error("Error sending status on device switch", error)));

listenExisting("managerData", updateCurrentAudio, true);