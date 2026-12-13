import { Player } from './Player.js'
import { BASE_TICK_MS } from './levels.js'
import { Game } from './Game.js'
import { penaltyRows, penaltyToSend, spectrum } from './board.js'
import { PieceSequence } from './PieceSequence.js'
import { randomInt, randomBytes, createHash, timingSafeEqual } from 'node:crypto'

/** Function that does nothing (default callbacks). */
const noop = () => {};
/** Current score of a player (0 without a game). */
const scoreOf = (player) => player.game?.score ?? 0;

/** Room error; `code` is sent to the client with room:error (e.g. room_full). */
export class RoomError extends Error {
	/** @param {string} code error code */
	constructor(code) {
		super(code);
		this.code = code;
	}
}

const COUNTDOWN_SECONDS = 3;
const COUNTDOWN_STEP_MS = 1000;
const ACTIONS = new Set(['left', 'right', 'rotate', 'softDrop', 'hardDrop']);
const MAX_PLAYERS = 10;
// Spectators: arrived during a multiplayer game, they watch the grids of the best players. They
// stay spectators between rounds until they take a seat themselves (promoteSpectator).
const MAX_SPECTATORS = 20;
const WATCHED_PLAYERS = 4;
// A multiplayer game needs at least 2 players (otherwise it would be saved as a solo game)
const MIN_MULTI_PLAYERS = 2;
// Lobby chat: kept in memory with the room (gone with it), last 50 messages
export const ROOM_CHAT_HISTORY = 50;
export const ROOM_CHAT_MAX_LENGTH = 300;

// Password of a private lobby: kept in memory as a salted hash, compared in constant time.
function hashPassword(password, salt) {
	return createHash('sha256').update(salt).update(password).digest();
}

/** One game room: players, spectators, leader, countdown, game loop and lobby chat. */
export class Room {
	#timer = null;
	#password = null; // { salt, hash } if the lobby is private
	// onFinished({ mode, startedAt, results }): called at the normal end of a game (not on
	// error), to save it. results: one item per starting player, even those who left.
	// onSoloScore(player): the score of a solo game may have changed (achievements, see game/achievements.js)
	constructor(name, { broadcast = noop, sendTo = noop, maxPlayers = MAX_PLAYERS, onFinished = noop, onSoloScore = noop } = {}) {
		this.name = name;
		this.players = new Map();
		this.state = 'lobby';
		this.leader = null;
		this.maxPlayers = maxPlayers;
		this.broadcast = broadcast;
		this.roundSize = 0;
		this.sendTo = sendTo;
		this.onFinished = onFinished;
		this.onSoloScore = onSoloScore;
		this.round = null; // { participants, startedAt } during a game
		this.spectators = new Map(); // socketId -> { name, userId }: arrived during a multiplayer game
		this.watchedKey = ''; // last ranking sent to the spectators (to only send the changes)
		this.chat = []; // last messages of the lobby chat: { id, name, userId, content, at }
		this.chatId = 0;
		// Accounts invited by the leader: userId -> end of validity (ms). They get in without the
		// password until then (see RoomManager.join), once: the invitation is used when they enter.
		this.invited = new Map();
	}

	// Account already in the room (player or spectator)
	hasUser(userId) {
		if (userId == null) return false;
		for (const player of this.players.values()) if (player.userId === userId) return true;
		for (const spectator of this.spectators.values()) if (spectator.userId === userId) return true;
		return false;
	}

	/** Invites this account until `expiresAt` (ms). */
	invite(userId, expiresAt) {
		this.invited.set(userId, expiresAt);
	}

	/** True if this account has a valid invitation at `now` (an expired one is forgotten). */
	isInvited(userId, now) {
		if (userId == null || !this.invited.has(userId)) return false;
		if (this.invited.get(userId) > now) return true;
		this.invited.delete(userId);
		return false;
	}

	/** Name of the seat of this account among the players, or null. */
	playerNameOf(userId) {
		if (userId == null) return null;
		for (const player of this.players.values()) if (player.userId === userId) return player.name;
		return null;
	}

	/** True if the lobby has a password. */
	get isPrivate() {
		return this.#password !== null;
	}

	/** Makes the lobby private: keeps a salted SHA-256 hash of the password. */
	setPassword(password) {
		const salt = randomBytes(16);
		this.#password = { salt, hash: hashPassword(password, salt) };
	}

	/** True if the password matches (always true for a public lobby). */
	checkPassword(password) {
		if (!this.#password) return true;
		if (typeof password !== 'string') return false;
		return timingSafeEqual(hashPassword(password, this.#password.salt), this.#password.hash);
	}

	// Summary shown in the lobby list
	summary() {
		return {
			name: this.name,
			players: this.players.size,
			maxPlayers: this.maxPlayers,
			state: this.state,
			private: this.isPrivate,
		};
	}

	// Nobody left in the room (no player, no spectator): it can be deleted
	get isEmpty() {
		return this.players.size === 0 && this.spectators.size === 0;
	}

	/** True if no player is left (spectators may remain). */
	get hasNoPlayers() {
		return this.players.size === 0;
	}

	// Multiplayer room (solo rooms are created with maxPlayers = 1)
	get isMulti() {
		return this.maxPlayers > 1;
	}

	/** True if the room can start: always in solo, at least 2 players in multiplayer. */
	get hasEnoughPlayers() {
		return !this.isMulti || this.players.size >= MIN_MULTI_PLAYERS;
	}

	/** Adds a player to the lobby; throws if the game has started, the name or the account is already there, or the room is full. */
	addPlayer(socketId, name, userId = null) {
		if (this.state !== 'lobby') throw new RoomError('game_in_progress');
		if (this.players.has(name)) throw new RoomError('name_taken');
		// One account = one seat: otherwise you could win against yourself to inflate your stats
		if (userId !== null && [...this.players.values()].some((p) => p.userId === userId)) {
			throw new RoomError('already_in_room');
		}
		if (this.players.size >= this.maxPlayers) throw new RoomError('room_full');
		const player = new Player(socketId, name, userId);
		this.players.set(name, player);
		this.leader ??= name;
		return player;
	}

	/**
	 * The same account comes back into the room with a new connection (page reloaded, other
	 * tab, network cut): its seat moves to the new socket, it keeps its rank and the leader role.
	 * Without this, when reloading the page, the new socket could arrive before the server
	 * had seen the old one disconnect: name_taken / already_in_room refusal.
	 * Also during a game: the player gets their grid back where they left it (see resync).
	 * Returns the old socket, or null if nothing was taken over.
	 */
	takeOver(socketId, name, userId) {
		if (userId === null) return null;
		const player = this.players.get(name);
		if (!player || player.userId !== userId || player.socketId === socketId) return null;
		const oldSocketId = player.socketId;
		player.moveTo(socketId);
		return oldSocketId;
	}

	// Connection lost in the middle of a game: the player keeps their seat, their grid stops
	// moving (see #tick) until they come back or are removed (RoomManager, after a delay).
	disconnectPlayer(name) {
		const player = this.players.get(name);
		if (!player) return false;
		player.disconnect();
		return true;
	}

	// Player back during a game: they get everything they missed (opponents' grids
	// and scores, eliminated players, their own game).
	resync(name) {
		const player = this.players.get(name);
		if (!player?.game || (this.state !== 'running' && this.state !== 'paused')) return;
		for (const other of this.round?.participants ?? []) {
			if (other === player) continue;
			this.sendTo(player.socketId, 'spectrum', {
				name: other.name, spectrum: other.spectrum, penalty: other.penaltyRows, score: scoreOf(other),
			});
		}
		for (const other of this.round?.participants ?? []) {
			if (!other.alive) this.sendTo(player.socketId, 'player:lost', { name: other.name });
		}
		this.sendTo(player.socketId, 'state', player.game.snapshot());
	}

	/** Removes a player; during a game this is a forfeit. Passes the leader role on if needed. */
	removePlayer(name) {
		const player = this.players.get(name);
		if (!player) return false;
		const wasRunning = this.state === 'running' || this.state === 'paused';
		// Leaving during a game = forfeit: the player can no longer win (see #checkEnd)
		if (wasRunning) player.forfeit = true;
		if (wasRunning && this.#eliminate(player)) this.broadcast('player:lost', { name });
		this.players.delete(name);
		if (this.leader === name) {
			this.leader = this.players.keys().next().value ?? null;
		}
		if (this.hasNoPlayers) {
			// Everybody left before the end: game abandoned, nothing is saved
			this.#stop();
			this.state = 'lobby';
			this.round = null;
		} else if (wasRunning) {
			this.#checkEnd();
			this.#updateSpectators();
		}
		return true;
	}

	// --- Spectators ---

	// Arrival during a multiplayer game (countdown included): they watch, and stay a spectator
	// between rounds until they take a seat themselves (promoteSpectator).
	// stillWatching: a spectator coming back (page reloaded) while the lobby waits between two rounds.
	addSpectator(socketId, name, userId = null, { stillWatching = false } = {}) {
		if (!this.isMulti || (this.state === 'lobby' && !stillWatching)) throw new RoomError('not_in_game');
		if (this.spectators.size >= MAX_SPECTATORS) throw new RoomError('spectators_full');
		// The spectators already there are updated first: the newcomer starts from the same ranking
		this.#updateSpectators();
		this.watchedKey = this.#watchedKeyNow();
		this.spectators.set(socketId, { name, userId });
		this.#sendWatched([socketId], true);
	}

	// The same account is already watching from another connection (page reloaded, other tab):
	// the old one is removed. Returns its socket, or null.
	takeOverSpectator(userId) {
		if (userId === null) return null;
		for (const [socketId, spectator] of this.spectators) {
			if (spectator.userId === userId) {
				this.spectators.delete(socketId);
				return socketId;
			}
		}
		return null;
	}

	/** Removes a spectator; returns false if they were not one. */
	removeSpectator(socketId) {
		return this.spectators.delete(socketId);
	}

	/** True if this account is watching the room. */
	isSpectator(userId) {
		if (userId == null) return false;
		for (const spectator of this.spectators.values()) if (spectator.userId === userId) return true;
		return false;
	}

	// A spectator takes a seat for the next round ("Join the next game" button): only while the
	// lobby waits (not once the countdown has started), and if a seat is free. Same checks as a
	// player arriving (room_full, name_taken, already_in_room).
	promoteSpectator(socketId) {
		const spectator = this.spectators.get(socketId);
		if (!spectator) throw new RoomError('not_spectator');
		if (this.state !== 'lobby') throw new RoomError('game_in_progress');
		const player = this.addPlayer(socketId, spectator.name, spectator.userId);
		this.spectators.delete(socketId);
		return player;
	}

	// Players watched by the spectators: the WATCHED_PLAYERS best scores of the game
	// (still in the room; eliminated players included, with their final score).
	watchedPlayers() {
		return [...this.players.values()]
			.filter((p) => p.game)
			.sort((a, b) => scoreOf(b) - scoreOf(a) || a.name.localeCompare(b.name))
			.slice(0, WATCHED_PLAYERS);
	}

	// Sends the ranking of the watched players, and their grids if withStates
	#sendWatched(socketIds, withStates) {
		if (socketIds.length === 0 || (this.state !== 'running' && this.state !== 'paused')) return;
		const watched = this.watchedPlayers();
		const top = {
			players: watched.map((p) => ({ name: p.name, score: scoreOf(p), alive: p.alive, userId: p.userId })),
			total: this.round?.participants.length ?? this.players.size,
		};
		for (const id of socketIds) {
			this.sendTo(id, 'spectate:top', top);
			if (!withStates) continue;
			for (const p of watched) this.sendTo(id, 'spectate:state', { name: p.name, state: p.game.snapshot() });
		}
	}

	// Ranking, score or elimination changed: sent again to the spectators, with the grids if a
	// player enters the top
	#watchedKeyNow() {
		return this.watchedPlayers().map((p) => `${p.name}:${scoreOf(p)}:${p.alive}`).join('|');
	}

	/** Sends the ranking to the spectators if it changed (grids too if a new player entered it). */
	#updateSpectators() {
		if (this.spectators.size === 0) return;
		const key = this.#watchedKeyNow();
		if (key === this.watchedKey) return;
		/** Names of the watched players in a ranking key, without the scores. */
		const names = (k) => k.split('|').map((entry) => entry.split(':')[0]).join('|');
		const newcomers = names(key) !== names(this.watchedKey);
		this.watchedKey = key;
		this.#sendWatched([...this.spectators.keys()], newcomers);
	}

	/** Lobby state sent with room:state: players, leader, state, seats, spectators and members. */
	publicState() {
		return {
			players: [...this.players.keys()],
			leader: this.leader,
			state: this.state,
			maxPlayers: this.maxPlayers,
			spectators: [...this.spectators.values()].map((s) => s.name),
			// List of members (lobby page): players in order of arrival, then spectators.
			// connected: false during the reconnection delay of a player who left in the middle of a game.
			members: [
				...[...this.players.values()].map((p) => ({
					name: p.name, userId: p.userId, connected: p.connected, spectator: false,
				})),
				...[...this.spectators.values()].map((s) => ({
					name: s.name, userId: s.userId, connected: true, spectator: true,
				})),
			],
		};
	}

	// Lobby chat (multiplayer only): players and spectators. Returns the broadcast message.
	addChatMessage(name, userId, content) {
		if (!this.isMulti) throw new RoomError('chat_unavailable');
		const text = typeof content === 'string' ? content.trim() : '';
		if (text.length === 0) throw new RoomError('chat_empty');
		if (text.length > ROOM_CHAT_MAX_LENGTH) throw new RoomError('chat_too_long');
		const message = { id: ++this.chatId, name, userId, content: text, at: new Date().toISOString() };
		this.chat.push(message);
		if (this.chat.length > ROOM_CHAT_HISTORY) this.chat.shift();
		this.broadcast('room:chat', message);
		return message;
	}

	/** Sends room:state to the whole room. */
	broadcastState() {
		this.broadcast('room:state', this.publicState());
	}

	/** Starts the countdown; leader only, with enough players. */
	start(name) {
		if (name !== this.leader) throw new RoomError('not_leader');
		if (this.state !== 'lobby') throw new RoomError('game_in_progress');
		if (!this.hasEnoughPlayers) throw new RoomError('not_enough_players');
		this.state = 'countdown';
		this.broadcastState();
		this.#countdown(COUNTDOWN_SECONDS);
	}

	/** Countdown step: sends the seconds left, then starts the game at 0. */
	#countdown(seconds) {
		if (this.hasNoPlayers || this.state !== 'countdown') return;
		this.broadcast('countdown', { seconds });
		this.#timer = setTimeout(() => {
			if (this.hasNoPlayers || this.state !== 'countdown') return;
			// Players left during the countdown: not enough for a multiplayer game any more
			if (!this.hasEnoughPlayers) {
				this.#timer = null;
				this.state = 'lobby';
				this.broadcast('room:error', { code: 'not_enough_players' });
				this.broadcastState();
				return;
			}
			if (seconds > 1) this.#countdown(seconds - 1);
			else this.#begin();
		}, COUNTDOWN_STEP_MS);
	}

	/** Stops the game loop timer. */
	#stop() {
		clearTimeout(this.#timer);
		this.#timer = null;
	}

	/** Starts the round: draws the shared seed, creates one Game per player and starts the loop. */
	#begin() {
		const seed = randomInt(0, 2 ** 32);
		const sequence = new PieceSequence(seed);
		this.roundSize = this.players.size;
		this.round = { participants: [...this.players.values()], startedAt: new Date() };
		for (const player of this.players.values()) {
			let index = 0;
			player.startRound(new Game(player.name, {levels: true, nextType: () => sequence.at(index++), onLock: (info) => this.#handleLock(player, info) }));
		}
		this.state = 'running';
		this.broadcast('game:started', {});
		this.broadcastState();
		for (const player of this.players.values()) {
			this.sendTo(player.socketId, 'state', player.game.snapshot());
		}
		this.watchedKey = '';
		this.#updateSpectators();
		this.#schedule();
	}

	/** Plans the next tick after #delay(). */
	#schedule() {
		this.#timer = setTimeout(() => {
			this.#tick();
			if (this.state === 'running') this.#schedule();
		}, this.#delay());
	}

	/** Game loop: makes the piece of every alive and connected player fall, then checks the end. */
	#tick() {
		try {
			for (const player of this.players.values()) {
				// Disconnected: their piece no longer falls while waiting for them to come back
				if (!player.alive || !player.connected) continue;
				player.game.tick();
				this.#settle(player);
			}
			this.#checkEnd();
		} catch (err) {
			console.error(`Room "${this.name}" tick failed:`, err);
			this.#finish(null, { failed: true });
		}
	}

	/** After a lock: sends the spectrum to the room and distributes the garbage to the opponents. */
	#handleLock(player, { cleared, returned = 0 }) {
		player.spectrum = spectrum(player.game.grid);
		player.penaltyRows = penaltyRows(player.game.grid);
		// The score and the garbage lines travel with the spectrum: the opponents show the
		// score during the game, and the garbage in another colour in the mini-grid
		this.broadcast('spectrum', {
			name: player.name, spectrum: player.spectrum, penalty: player.penaltyRows, score: player.game.score,
		});
		// Garbage sent: garbage lines sent back first, combo on the remaining lines
		const penalty = penaltyToSend(cleared, returned);
		if (penalty <= 0) return;
		let sent = false;
		for (const other of this.players.values()) {
			if (other === player || !other.alive) continue;
			other.game.receivePenalty(penalty);
			sent = true;
		}
		if (sent) player.garbageSent += penalty;
	}

	/** Sends the player their state; announces their elimination if they lost; updates the spectators. */
	#settle(player) {
		const snapshot = player.game.snapshot();
		this.sendTo(player.socketId, 'state', snapshot);
		if (this.roundSize === 1) this.onSoloScore(player);
		if (player.game.state === 'over' && this.#eliminate(player)) {
			this.broadcast('player:lost', { name: player.name });
		}
		if (this.spectators.size === 0) return;
		this.#updateSpectators();
		// Live grid for the spectators, if the player is among those they watch
		if (this.watchedPlayers().includes(player)) {
			for (const id of this.spectators.keys()) this.sendTo(id, 'spectate:state', { name: player.name, state: snapshot });
		}
	}

	// End of round. In multiplayer, the SCORE designates the winner, not the last survivor:
	//   - at least 2 players still playing: the game goes on;
	//   - only 1 playing: they win as soon as their score beats everybody else's; otherwise they
	//     keep playing to try (they lose if they are eliminated first);
	//   - nobody playing any more: the best score wins (tie at the top: draw).
	// A player who left the game (forfeit) cannot win and is not a score to beat.
	#checkEnd() {
		const alive = [...this.players.values()].filter((p) => p.alive);
		if (this.roundSize === 1) {
			if (alive.length === 0) this.#finish(null);
			return;
		}
		// Only disconnected players are still alive: their grid is frozen, nobody can play any
		// more. The round ends on the scores instead of waiting for them (RECONNECT_GRACE_MS).
		if (alive.length > 0 && alive.every((p) => !p.connected)) alive.length = 0;
		if (alive.length >= 2) return;
		const contenders = (this.round?.participants ?? []).filter((p) => !p.forfeit);
		if (alive.length === 1) {
			const [last] = alive;
			const best = Math.max(-Infinity, ...contenders.filter((p) => p !== last).map(scoreOf));
			if (scoreOf(last) > best) this.#finish(last.name);
			return;
		}
		if (contenders.length === 0) {
			this.#finish(null);
			return;
		}
		const top = Math.max(...contenders.map(scoreOf));
		const leaders = contenders.filter((p) => scoreOf(p) === top);
		this.#finish(leaders.length === 1 ? leaders[0].name : null);
	}

	// Elimination during a game (false if the player already was)
	#eliminate(player) {
		return player.eliminate();
	}

	/** Ends the round: sends game:ended, goes back to the lobby and saves the game. */
	#finish(winner, { failed = false } = {}) {
		this.#stop();
		this.state = 'lobby';
		const round = this.round;
		this.round = null;
		if (round && !failed) this.#report(round, winner);
		this.broadcast('game:ended', {
			winner,
			// userId: link to the player's profile from the end-of-round ranking (null: guest)
			scores: [...this.players.values()].map((p) => ({ name: p.name, score: p.game?.score ?? 0, userId: p.userId })),
		});
		// Disconnected leader (seat kept while waiting for them): a connected player takes the role,
		// otherwise nobody could start the next round before they come back
		if (this.players.get(this.leader)?.connected === false) {
			const connected = [...this.players.values()].find((p) => p.connected);
			if (connected) this.leader = connected.name;
		}
		// The spectators stay spectators: each one chooses to take a seat for the next round
		this.broadcastState();
	}

	// Results of the game for onFinished. The winner is 1st, then the others by decreasing
	// score (same score = same placement); the players who forfeited are ranked after them.
	// Draw in multiplayer (tie at the top): nobody is 1st, placements start at 2.
	#report({ participants, startedAt }, winner) {
		const mode = participants.length === 1 ? 'solo' : 'multi';
		// Rank of a player: [winner?, did not forfeit?, score] compared in that order
		const rank = (p) => [p.name === winner ? 1 : 0, p.forfeit ? 0 : 1, scoreOf(p)];
		/** True if q is ranked before p. */
		const better = (q, p) => {
			const [a, b] = [rank(q), rank(p)];
			for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
			return false;
		};
		const offset = mode === 'multi' && winner === null ? 1 : 0;
		const results = participants
			.map((p) => ({
				userId: p.userId,
				name: p.name,
				score: p.game?.score ?? 0,
				linesCleared: p.game?.lines ?? 0,
				levelReached: p.game?.level ?? 1,
				garbageSent: p.garbageSent,
				placement: 1 + offset + participants.filter((q) => better(q, p)).length,
			}))
			.sort((x, y) => x.placement - y.placement);
		try {
			const pending = this.onFinished({ mode, startedAt, results });
			pending?.catch?.((err) => console.error(`Room "${this.name}": saving the game failed:`, err));
		} catch (err) {
			console.error(`Room "${this.name}": saving the game failed:`, err);
		}
	}

	// Pause: solo only (in multiplayer, one player would freeze the others' game). An
	// impossible request (not running, already paused, multiplayer, other player) is ignored: returns false.
	pause(name) {
		if (this.state !== 'running' || this.roundSize !== 1 || !this.players.has(name)) return false;
		this.#stop();
		this.state = 'paused';
		this.broadcastState();
		return true;
	}

	/** Resumes a paused solo game; returns false if it was not possible. */
	resume(name) {
		if (this.state !== 'paused' || !this.players.has(name)) return false;
		this.state = 'running';
		this.broadcastState();
		this.#schedule();
		return true;
	}

	/** Applies a key of this player, sends their new state and checks the end of the game. */
	input(name, action) {
		if (this.state !== 'running' || !ACTIONS.has(action)) return;
		const player = this.players.get(name);
		if (!player?.alive) return;
		if (!player.game.handleInput(action)) return;
		this.#settle(player);
		this.#checkEnd();
	}

	/** Delay between two ticks: fixed 500 ms in multiplayer, the level speed in solo. */
	#delay() {
		if (this.roundSize !== 1) return BASE_TICK_MS;
		const [only] = this.players.values();
		return only?.game?.tickMs ?? BASE_TICK_MS;
	}
}
